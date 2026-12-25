import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { DateTime } from 'luxon';
import {
  completedTenureMonths,
  formatIsoDate,
  generateAccrualPeriods,
  getAnniversaryDateForYear,
  inclusiveDaysBetween,
  parseIsoDate,
  tenureMilestoneDate,
  type IsoDate,
  type LeapYearAnniversaryRule,
} from './dates.js';
import { Hours, type RoundingMode } from './hours.js';
import type {
  AccrualEvent,
  AdjustmentEvent,
  AuditCode,
  AuditEntry,
  EmployeeProfile,
  EvaluatePtoLedgerInput,
  ExpirationEvent,
  LeaveEvent,
  LeaveEventType,
  LedgerEntry,
  LedgerEntryType,
  PtoLedgerResult,
  PtoPolicy,
  TenureTier,
  UsageEvent,
} from './types.js';

const EVENT_PRIORITY: Record<LeaveEventType, number> = {
  CARRYOVER_RESET: 1,
  VESTING: 2,
  ACCRUAL: 3,
  ADJUSTMENT: 4,
  USAGE: 5,
  EXPIRATION: 6,
};

// A new policy governs everything else on its effective date
const POLICY_CHANGE_PRIORITY = -1;
const REHIRE_PRIORITY = 0;
// The final balance is settled after everything else on the termination date
const TERMINATION_PRIORITY = 7;

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalize(v);
    }
  }
  return sorted;
}

function computeLedgerId(input: EvaluatePtoLedgerInput): string {
  const canonicalJson = JSON.stringify(canonicalize(input));
  return createHash('sha256').update(canonicalJson).digest('hex');
}

/**
 * Finds events that repeat an earlier event's id. An exact repeat is a safe
 * retry; the same id on different content is ambiguous, so it throws.
 */
export function findDuplicateEvents(events: readonly LeaveEvent[]): Set<number> {
  const contentById = new Map<string, string>();
  const duplicates = new Set<number>();
  events.forEach((event, index) => {
    if (event.id === undefined) {
      return;
    }
    const content = JSON.stringify(canonicalize(event));
    const existing = contentById.get(event.id);
    if (existing === undefined) {
      contentById.set(event.id, content);
    } else if (existing === content) {
      duplicates.add(index);
    } else {
      throw new RangeError(`Event id "${event.id}" is used by events with different content`);
    }
  });
  return duplicates;
}

function computeEntryId(
  ledgerId: string,
  seq: number,
  date: IsoDate,
  type: LedgerEntryType,
  ruleId: string,
  delta: Hours,
): string {
  const payload = `${ledgerId}:${seq}:${date}:${type}:${ruleId}:${delta.toFixed(4)}`;
  return `le_${createHash('sha256').update(payload).digest('hex').slice(0, 16)}`;
}

function selectTenureTier(sortedTiers: readonly TenureTier[], tenureMonths: number): TenureTier {
  let active = sortedTiers[0]!;
  for (const tier of sortedTiers) {
    if (tenureMonths >= tier.minMonths) {
      active = tier;
    } else {
      break;
    }
  }
  return active;
}

interface FteSpan {
  start: DateTime<true>;
  fteRatio: number;
}

interface FteSegment {
  start: DateTime<true>;
  end: DateTime<true>;
  days: number;
  unpaidLeaveDays: number;
  fteRatio: number;
}

function assertFteRatio(fteRatio: number, fieldName: string): void {
  if (!Number.isFinite(fteRatio) || fteRatio < 0 || fteRatio > 1) {
    throw new RangeError(`${fieldName} must be between 0.0 and 1.0, received: ${fteRatio}`);
  }
}

/** Parses a dated change, which must fall after the hire date and after the change before it. */
function parseChangeDate(
  listName: string,
  effectiveDate: IsoDate,
  hireDate: DateTime<true>,
  previousDate: DateTime<true>,
): DateTime<true> {
  const date = parseIsoDate(effectiveDate, `${listName}.effectiveDate`);
  if (date <= hireDate) {
    throw new RangeError(
      `${listName}.effectiveDate (${effectiveDate}) must be after hireDate (${formatIsoDate(hireDate)})`,
    );
  }
  if (date <= previousDate) {
    throw new RangeError(
      `${listName} must be in strictly ascending date order, received ${effectiveDate} after ${formatIsoDate(previousDate)}`,
    );
  }
  return date;
}

/** Builds the FTE ratio in force from each date, merging changes that keep the same ratio. */
function buildFteTimeline(employee: EmployeeProfile, hireDate: DateTime<true>): FteSpan[] {
  const initialRatio = employee.fteRatio ?? 1.0;
  assertFteRatio(initialRatio, 'fteRatio');

  const timeline: FteSpan[] = [{ start: hireDate, fteRatio: initialRatio }];
  let previousDate = hireDate;
  for (const change of employee.fteChanges ?? []) {
    const start = parseChangeDate('fteChanges', change.effectiveDate, hireDate, previousDate);
    assertFteRatio(change.fteRatio, 'fteChanges.fteRatio');
    previousDate = start;
    if (change.fteRatio !== timeline.at(-1)!.fteRatio) {
      timeline.push({ start, fteRatio: change.fteRatio });
    }
  }
  return timeline;
}

/** Splits the inclusive range [start, end] wherever the FTE ratio changes. */
function splitByFte(
  timeline: readonly FteSpan[],
  leaves: readonly UnpaidLeave[],
  start: DateTime<true>,
  end: DateTime<true>,
): FteSegment[] {
  const segments: FteSegment[] = [];
  timeline.forEach((span, index) => {
    const next = timeline[index + 1];
    const segmentStart = span.start > start ? span.start : start;
    const segmentEnd =
      next && next.start <= end ? (next.start.minus({ days: 1 }) as DateTime<true>) : end;
    if (segmentStart <= segmentEnd) {
      segments.push({
        start: segmentStart,
        end: segmentEnd,
        days: inclusiveDaysBetween(segmentStart, segmentEnd),
        unpaidLeaveDays: countUnpaidLeaveDays(leaves, segmentStart, segmentEnd),
        fteRatio: span.fteRatio,
      });
    }
  });
  return segments;
}

interface AccrualSegment extends FteSegment {
  tier: TenureTier;
}

/** Splits segments on the day a new tenure tier is reached. */
function splitByTier(
  segments: readonly FteSegment[],
  leaves: readonly UnpaidLeave[],
  tierOn: (date: DateTime<true>) => TenureTier,
): AccrualSegment[] {
  const result: AccrualSegment[] = [];
  const pushPart = (
    segment: FteSegment,
    start: DateTime<true>,
    end: DateTime<true>,
    tier: TenureTier,
  ): void => {
    result.push({
      start,
      end,
      days: inclusiveDaysBetween(start, end),
      unpaidLeaveDays: countUnpaidLeaveDays(leaves, start, end),
      fteRatio: segment.fteRatio,
      tier,
    });
  };
  for (const segment of segments) {
    const lastTier = tierOn(segment.end);
    let start = segment.start;
    let tier = tierOn(start);
    // Tenure only grows, so the segment is done once it reaches its last tier
    while (tier !== lastTier) {
      let next = start;
      while (tierOn(next) === tier) {
        next = next.plus({ days: 1 }) as DateTime<true>;
      }
      pushPart(segment, start, next.minus({ days: 1 }) as DateTime<true>, tier);
      start = next;
      tier = tierOn(start);
    }
    pushPart(segment, start, segment.end, tier);
  }
  return result;
}

/** One continuous employment, from hire or rehire to termination. */
interface Employment {
  start: DateTime<true>;
  /** Last day of employment; undefined while employed. */
  end?: DateTime<true>;
  /** Date that tenure and anniversary resets count from. */
  tenureStart: DateTime<true>;
  openingBalanceHours?: number;
}

function buildEmployments(employee: EmployeeProfile, hireDate: DateTime<true>): Employment[] {
  const parseEnd = (
    terminationDate: IsoDate | undefined,
    fieldName: string,
    start: DateTime<true>,
    startName: string,
  ): DateTime<true> | undefined => {
    if (!terminationDate) {
      return undefined;
    }
    const end = parseIsoDate(terminationDate, fieldName);
    if (end < start) {
      throw new RangeError(
        `terminationDate (${terminationDate}) cannot precede ${startName} (${formatIsoDate(start)})`,
      );
    }
    return end;
  };

  const employments: Employment[] = [
    {
      start: hireDate,
      end: parseEnd(employee.terminationDate, 'employee.terminationDate', hireDate, 'hireDate'),
      tenureStart: hireDate,
    },
  ];
  for (const rehire of employee.rehires ?? []) {
    const start = parseIsoDate(rehire.rehireDate, 'rehires.rehireDate');
    const previousEnd = employments.at(-1)!.end;
    if (!previousEnd) {
      throw new RangeError(
        `rehireDate (${rehire.rehireDate}) requires a terminationDate on the employment before it`,
      );
    }
    if (start <= previousEnd) {
      throw new RangeError(
        `rehireDate (${rehire.rehireDate}) must be after the previous terminationDate (${formatIsoDate(previousEnd)})`,
      );
    }
    const tenureStart = rehire.tenureStartDate
      ? parseIsoDate(rehire.tenureStartDate, 'rehires.tenureStartDate')
      : start;
    if (tenureStart > start) {
      throw new RangeError(
        `tenureStartDate (${rehire.tenureStartDate}) cannot be after rehireDate (${rehire.rehireDate})`,
      );
    }
    employments.push({
      start,
      end: parseEnd(rehire.terminationDate, 'rehires.terminationDate', start, 'rehireDate'),
      tenureStart,
      openingBalanceHours: rehire.openingBalanceHours,
    });
  }
  return employments;
}

/** Returns the latest employment that started by `date`, or the first one for earlier dates. */
function employmentOn(employments: readonly Employment[], date: DateTime<true>): Employment {
  return employments.filter((employment) => employment.start <= date).at(-1) ?? employments[0]!;
}

interface UnpaidLeave {
  start: DateTime<true>;
  /** Last day of leave; undefined while the leave is open-ended. */
  end?: DateTime<true>;
}

/** Builds leave periods. Termination ends a leave, so a rehire always starts active. */
function buildUnpaidLeaves(
  employee: EmployeeProfile,
  employments: readonly Employment[],
): UnpaidLeave[] {
  const { start: hireDate } = employments[0]!;
  const leaves: UnpaidLeave[] = [];
  let previousDate = hireDate;
  let current: UnpaidLeave | undefined;
  for (const change of employee.statusChanges ?? []) {
    const start = parseChangeDate('statusChanges', change.effectiveDate, hireDate, previousDate);
    previousDate = start;
    if (current?.end && current.end < start) {
      current = undefined;
    }
    if (change.status === 'UNPAID_LEAVE' && !current) {
      const employment = employmentOn(employments, start);
      if (!employment.end || start <= employment.end) {
        current = { start, end: employment.end };
        leaves.push(current);
      }
    } else if (change.status === 'ACTIVE' && current) {
      current.end = start.minus({ days: 1 }) as DateTime<true>;
      current = undefined;
    }
  }
  return leaves;
}

/** Counts unpaid leave days in the inclusive range [start, end]. */
function countUnpaidLeaveDays(
  leaves: readonly UnpaidLeave[],
  start: DateTime<true>,
  end: DateTime<true>,
): number {
  let days = 0;
  for (const leave of leaves) {
    const from = leave.start > start ? leave.start : start;
    const to = leave.end && leave.end < end ? leave.end : end;
    if (from <= to) {
      days += inclusiveDaysBetween(from, to);
    }
  }
  return days;
}

/**
 * Completed tenure months when unpaid leave does not count: each day of leave
 * taken before a milestone moves that milestone back by one day.
 */
function tenureMonthsExcludingLeave(
  leaves: readonly UnpaidLeave[],
  tenureStart: DateTime<true>,
  date: DateTime<true>,
  leapYearRule: LeapYearAnniversaryRule,
): number {
  const isReached = (months: number): boolean => {
    let milestone = tenureMilestoneDate(tenureStart, months, leapYearRule);
    for (const leave of leaves) {
      if (leave.end && leave.end < tenureStart) {
        continue;
      }
      if (leave.start >= milestone) {
        break;
      }
      if (!leave.end) {
        return false;
      }
      const countedFrom = leave.start > tenureStart ? leave.start : tenureStart;
      const leaveDays = inclusiveDaysBetween(countedFrom, leave.end);
      milestone = milestone.plus({ days: leaveDays }) as DateTime<true>;
    }
    return milestone <= date;
  };

  let months = completedTenureMonths(tenureStart, date, leapYearRule);
  while (months > 0 && !isReached(months)) {
    months -= 1;
  }
  return months;
}

interface ScheduledAccrualItem {
  kind: 'SCHEDULED_ACCRUAL';
  date: DateTime<true>;
  isoDate: IsoDate;
  priority: number;
  order: number;
  periodStart: DateTime<true>;
  periodEnd: DateTime<true>;
  activeDays: number;
  fteSegments: FteSegment[];
  totalPeriodDays: number;
  periodsPerYear: number;
}

interface ScheduledResetItem {
  kind: 'SCHEDULED_RESET';
  date: DateTime<true>;
  isoDate: IsoDate;
  priority: number;
  order: number;
  adjustedForLeapYear: boolean;
}

interface ScheduledVestingItem {
  kind: 'SCHEDULED_VESTING';
  date: DateTime<true>;
  isoDate: IsoDate;
  priority: number;
  order: number;
}

interface PolicyChangeItem {
  kind: 'POLICY_CHANGE';
  date: DateTime<true>;
  isoDate: IsoDate;
  priority: number;
  order: number;
  span: PolicySpan;
}

interface RehireItem {
  kind: 'REHIRE';
  date: DateTime<true>;
  isoDate: IsoDate;
  priority: number;
  order: number;
  employment: Employment;
  previousEnd: DateTime<true>;
}

interface TerminationItem {
  kind: 'TERMINATION';
  date: DateTime<true>;
  isoDate: IsoDate;
  priority: number;
  order: number;
}

interface UserEventItem {
  kind: 'USER_EVENT';
  date: DateTime<true>;
  isoDate: IsoDate;
  priority: number;
  order: number;
  event: LeaveEvent;
}

type TimelineItem =
  | ScheduledAccrualItem
  | ScheduledResetItem
  | ScheduledVestingItem
  | PolicyChangeItem
  | RehireItem
  | TerminationItem
  | UserEventItem;

/** A policy with defaults resolved, in force from `start` until the next span starts. */
interface PolicySpan {
  start: DateTime<true>;
  /** Last day in force; undefined for the final span. */
  end?: DateTime<true>;
  policy: PtoPolicy;
  sortedTiers: TenureTier[];
  roundingMode: RoundingMode;
  leapYearRule: LeapYearAnniversaryRule;
  policyId: string;
}

function resolvePolicy(policy: PtoPolicy, start: DateTime<true>): PolicySpan {
  if (!Number.isInteger(policy.waitingPeriodDays) || policy.waitingPeriodDays < 0) {
    throw new RangeError(
      `waitingPeriodDays must be a non-negative integer, received: ${policy.waitingPeriodDays}`,
    );
  }

  if (!Number.isFinite(policy.maxOverdraftHours) || policy.maxOverdraftHours < 0) {
    throw new RangeError(
      `maxOverdraftHours must be >= 0, received: ${policy.maxOverdraftHours}`,
    );
  }

  if (policy.maxBalanceCapHours !== undefined && policy.maxBalanceCapHours < 0) {
    throw new RangeError(
      `maxBalanceCapHours must be >= 0, received: ${policy.maxBalanceCapHours}`,
    );
  }

  if (policy.carryoverCapHours !== undefined && policy.carryoverCapHours < 0) {
    throw new RangeError(
      `carryoverCapHours must be >= 0, received: ${policy.carryoverCapHours}`,
    );
  }

  if (policy.maxAnnualAccrualHours !== undefined && policy.maxAnnualAccrualHours < 0) {
    throw new RangeError(
      `maxAnnualAccrualHours must be >= 0, received: ${policy.maxAnnualAccrualHours}`,
    );
  }

  if (policy.maxAnnualUsageHours !== undefined && policy.maxAnnualUsageHours < 0) {
    throw new RangeError(
      `maxAnnualUsageHours must be >= 0, received: ${policy.maxAnnualUsageHours}`,
    );
  }

  const { carryoverExpiresAfterMonths } = policy;
  if (
    carryoverExpiresAfterMonths !== undefined &&
    (!Number.isInteger(carryoverExpiresAfterMonths) || carryoverExpiresAfterMonths < 1)
  ) {
    throw new RangeError(
      `carryoverExpiresAfterMonths must be a positive integer, received: ${carryoverExpiresAfterMonths}`,
    );
  }

  if (policy.tenureTiers.length === 0) {
    throw new RangeError('policy.tenureTiers must contain at least one tier');
  }

  const sortedTiers = [...policy.tenureTiers].sort((a, b) => a.minMonths - b.minMonths);
  for (const tier of sortedTiers) {
    if (tier.minMonths < 0 || tier.annualHours < 0) {
      throw new RangeError(
        `Invalid tenure tier: minMonths=${tier.minMonths}, annualHours=${tier.annualHours}`,
      );
    }
  }

  return {
    start,
    policy,
    sortedTiers,
    roundingMode: policy.roundingMode ?? 'HALF_UP',
    leapYearRule: policy.leapYearAnniversaryRule ?? 'FEB_28',
    policyId: policy.policyId ?? 'default-pto-policy',
  };
}

/** Builds the policy in force from each date, merging changes that keep an identical policy. */
function buildPolicyTimeline(input: EvaluatePtoLedgerInput, hireDate: DateTime<true>): PolicySpan[] {
  const timeline: PolicySpan[] = [resolvePolicy(input.policy, hireDate)];
  let previousDate = hireDate;
  for (const change of input.policyChanges ?? []) {
    const start = parseChangeDate('policyChanges', change.effectiveDate, hireDate, previousDate);
    previousDate = start;
    const next = resolvePolicy(change.policy, start);
    const current = timeline.at(-1)!;
    const isUnchanged =
      JSON.stringify(canonicalize(next.policy)) === JSON.stringify(canonicalize(current.policy));
    if (!isUnchanged) {
      current.end = start.minus({ days: 1 }) as DateTime<true>;
      timeline.push(next);
    }
  }
  return timeline;
}

function validateInput(input: EvaluatePtoLedgerInput): {
  hireDate: DateTime<true>;
  asOfDate: DateTime<true>;
  employments: Employment[];
  fteTimeline: FteSpan[];
  unpaidLeaves: UnpaidLeave[];
  policyTimeline: PolicySpan[];
} {
  const { employee } = input;
  const hireDate = parseIsoDate(employee.hireDate, 'employee.hireDate');
  const asOfDate = parseIsoDate(input.asOfDate, 'asOfDate');
  const employments = buildEmployments(employee, hireDate);
  const fteTimeline = buildFteTimeline(employee, hireDate);

  return {
    hireDate,
    asOfDate,
    employments,
    fteTimeline,
    unpaidLeaves: buildUnpaidLeaves(employee, employments),
    policyTimeline: buildPolicyTimeline(input, hireDate),
  };
}

function buildResetDates(
  policy: PtoPolicy,
  hireDate: DateTime<true>,
  effectiveEnd: DateTime<true>,
  leapYearRule: LeapYearAnniversaryRule,
): Array<{ date: DateTime<true>; adjustedForLeapYear: boolean }> {
  const resets: Array<{ date: DateTime<true>; adjustedForLeapYear: boolean }> = [];

  if (policy.resetBasis === 'CALENDAR_YEAR') {
    for (let year = hireDate.year + 1; year <= effectiveEnd.year; year++) {
      const jan1 = parseIsoDate(`${year}-01-01`, 'resetDate');
      if (jan1 > hireDate && jan1 <= effectiveEnd) {
        resets.push({ date: jan1, adjustedForLeapYear: false });
      }
    }
    return resets;
  }

  // HIRE_ANNIVERSARY
  for (let year = hireDate.year + 1; year <= effectiveEnd.year + 1; year++) {
    const anniv = getAnniversaryDateForYear(hireDate, year, leapYearRule);
    if (anniv.date > effectiveEnd) {
      break;
    }
    if (anniv.date > hireDate) {
      resets.push(anniv);
    }
  }

  return resets;
}

/** Returns the first and last day of the policy year that contains `date`. */
function policyYearOn(
  { policy, leapYearRule }: PolicySpan,
  tenureStart: DateTime<true>,
  date: DateTime<true>,
): { start: DateTime<true>; end: DateTime<true> } {
  const yearStart = (year: number): DateTime<true> =>
    policy.resetBasis === 'CALENDAR_YEAR'
      ? parseIsoDate(`${year}-01-01`, 'policyYearStart')
      : getAnniversaryDateForYear(tenureStart, year, leapYearRule).date;
  const year = yearStart(date.year) <= date ? date.year : date.year - 1;
  return {
    start: yearStart(year),
    end: yearStart(year + 1).minus({ days: 1 }) as DateTime<true>,
  };
}

/** Whether a new policy year began after `previousEnd`, up to and including the rehire date. */
function hasNewPolicyYear(
  rules: PolicySpan,
  previousEnd: DateTime<true>,
  { start, tenureStart }: Employment,
): boolean {
  if (rules.policy.resetBasis === 'CALENDAR_YEAR') {
    return start.year > previousEnd.year;
  }
  return (
    tenureStart > previousEnd ||
    buildResetDates(rules.policy, tenureStart, start, rules.leapYearRule).some(
      (reset) => reset.date > previousEnd,
    )
  );
}

/** A usage event that was not deducted, with the audit row that says why. */
export interface RejectedUsage {
  event: UsageEvent;
  audit: AuditEntry;
}

export interface LedgerSimulation {
  result: PtoLedgerResult;
  rejectedUsage: RejectedUsage[];
}

/**
 * Pure, deterministic, zero-I/O PTO ledger evaluator.
 * Simulates scheduled accruals, waiting-period vesting, tenure-tier cliffs,
 * FTE scaling, mid-period pro-ration, balance caps, carryover resets/expirations,
 * and overdraft guardrails up to `asOfDate`.
 */
export function evaluatePtoLedger(input: EvaluatePtoLedgerInput): PtoLedgerResult {
  return simulateLedger(input).result;
}

/** Evaluates a ledger and also reports which usage events were rejected. */
export function simulateLedger(input: EvaluatePtoLedgerInput): LedgerSimulation {
  const {
    hireDate,
    asOfDate,
    employments,
    fteTimeline,
    unpaidLeaves,
    policyTimeline,
  } = validateInput(input);

  const ledgerId = computeLedgerId(input);
  const { employee, events } = input;
  // Policy in force at the current point of the simulation
  let rules = policyTimeline[0]!;
  const duplicateEvents = findDuplicateEvents(events);

  if (asOfDate < hireDate) {
    const zero = Hours.zero();
    const result: PtoLedgerResult = {
      ledgerId,
      employeeId: employee.employeeId,
      ...(input.leaveType !== undefined ? { leaveType: input.leaveType } : {}),
      policyId: rules.policyId,
      asOfDate: input.asOfDate,
      currentBalanceHours: 0,
      pendingVestingHours: 0,
      ytdAccruedHours: 0,
      ytdUsedHours: 0,
      ytdExpiredHours: 0,
      exact: {
        currentBalance: zero,
        pendingVesting: zero,
        ytdAccrued: zero,
        ytdUsed: zero,
        ytdExpired: zero,
      },
      entries: [],
      auditTrail: [],
    };
    return { result, rejectedUsage: [] };
  }

  const startedEmployments = employments.filter(({ start }) => start <= asOfDate);
  const lastEnd = startedEmployments.at(-1)!.end;
  const effectiveEnd = lastEnd && lastEnd < asOfDate ? lastEnd : asOfDate;

  // Waiting period settings always come from the policy in force at hire or rehire
  const waitingPeriodFor = (employment: Employment) => {
    const { policy } = policyTimeline.filter(({ start }) => start <= employment.start).at(-1)!;
    return {
      waitingPeriodDays: policy.waitingPeriodDays,
      waitingPeriodMode: policy.waitingPeriodMode ?? 'PENDING_ACCRUAL',
      vestingDate: employment.start.plus({ days: policy.waitingPeriodDays }) as DateTime<true>,
    };
  };
  // Employment and waiting period at the current point of the simulation
  let employment = employments[0]!;
  let waitingPeriod = waitingPeriodFor(employment);

  const timeline: TimelineItem[] = [];
  let orderCounter = 0;

  // Collect explicit user-supplied event dates for deduplication of auto-resets/auto-vesting
  const explicitResetDates = new Set<IsoDate>();
  const explicitVestingDates = new Set<IsoDate>();

  const auditTrail: AuditEntry[] = [];
  const entries: LedgerEntry[] = [];
  const rejectedUsage: RejectedUsage[] = [];

  const pushAudit = (
    date: IsoDate,
    code: AuditCode,
    ruleId: string,
    message: string,
    details: Record<string, string | number | boolean>,
  ): void => {
    auditTrail.push({ date, code, ruleId, message, details });
  };

  let entrySeq = 0;
  const pushEntry = (
    date: IsoDate,
    type: LedgerEntryType,
    delta: Hours,
    balanceAfter: Hours,
    ruleId: string,
    note?: string,
  ): void => {
    entrySeq += 1;
    const entry: LedgerEntry = {
      entryId: computeEntryId(ledgerId, entrySeq, date, type, ruleId, delta),
      date,
      type,
      deltaHours: delta.toNumber(),
      balanceAfterHours: balanceAfter.toNumber(),
      ruleId,
      ...(note !== undefined ? { note } : {}),
    };
    entries.push(entry);
  };

  // 1. Add user-supplied events up to asOfDate
  for (const [index, event] of events.entries()) {
    const eventDt = parseIsoDate(event.date, 'event.date');
    if (eventDt > asOfDate) {
      continue;
    }
    const employmentEnd = employmentOn(employments, eventDt).end;
    if (employmentEnd && eventDt > employmentEnd) {
      const terminationDate = formatIsoDate(employmentEnd);
      pushAudit(
        event.date,
        'POST_TERMINATION_EVENT_IGNORED',
        'TERMINATION_BOUNDARY',
        `Ignored ${event.type} event on ${event.date} after terminationDate ${terminationDate}`,
        {
          eventType: event.type,
          terminationDate,
        },
      );
      if (event.type === 'USAGE') {
        rejectedUsage.push({ event, audit: auditTrail.at(-1)! });
      }
      continue;
    }
    if (duplicateEvents.has(index)) {
      pushAudit(
        event.date,
        'DUPLICATE_EVENT_IGNORED',
        'EVENT_ID_DEDUPLICATION',
        `Ignored repeated ${event.type} event with id "${event.id}" on ${event.date}`,
        { eventId: event.id!, eventType: event.type },
      );
      continue;
    }
    if (event.type === 'CARRYOVER_RESET') {
      explicitResetDates.add(event.date);
    } else if (event.type === 'VESTING') {
      explicitVestingDates.add(event.date);
    }

    timeline.push({
      kind: 'USER_EVENT',
      date: eventDt,
      isoDate: event.date,
      priority: EVENT_PRIORITY[event.type],
      order: orderCounter++,
      event,
    });
  }

  // 2. Generate policy changes
  for (const span of policyTimeline.slice(1)) {
    if (span.start <= effectiveEnd) {
      timeline.push({
        kind: 'POLICY_CHANGE',
        date: span.start,
        isoDate: formatIsoDate(span.start),
        priority: POLICY_CHANGE_PRIORITY,
        order: orderCounter++,
        span,
      });
    }
  }

  startedEmployments.forEach((current, index) => {
    const currentEnd = current.end && current.end < asOfDate ? current.end : asOfDate;

    // 3. Generate the rehire
    if (index > 0) {
      timeline.push({
        kind: 'REHIRE',
        date: current.start,
        isoDate: formatIsoDate(current.start),
        priority: REHIRE_PRIORITY,
        order: orderCounter++,
        employment: current,
        previousEnd: startedEmployments[index - 1]!.end!,
      });
    }

    // 4. Generate the scheduled vesting event, if there is a waiting period
    const { waitingPeriodDays, waitingPeriodMode, vestingDate } = waitingPeriodFor(current);
    const vestIso = formatIsoDate(vestingDate);
    if (waitingPeriodDays > 0 && vestingDate <= currentEnd && !explicitVestingDates.has(vestIso)) {
      timeline.push({
        kind: 'SCHEDULED_VESTING',
        date: vestingDate,
        isoDate: vestIso,
        priority: EVENT_PRIORITY.VESTING,
        order: orderCounter++,
      });
    }

    // Grants wait for the end of a NO_ACCRUAL waiting period, which would otherwise discard them
    let earliestGrant = current.start;
    if (waitingPeriodDays > 0 && waitingPeriodMode === 'NO_ACCRUAL') {
      const vestingEvents = [...explicitVestingDates]
        .map((date) => parseIsoDate(date, 'event.date'))
        .filter((date) => employmentOn(employments, date) === current);
      const vestsOn = vestingEvents.reduce((a, b) => (b < a ? b : a), vestingDate);
      earliestGrant = vestsOn > current.start ? vestsOn : current.start;
    }
    // Last day of the policy year covered by the latest grant
    let grantedThrough: DateTime<true> | undefined;

    for (const span of policyTimeline) {
      // The part of this employment that the policy covers
      const start = span.start > current.start ? span.start : current.start;
      const closesOn =
        span.end && (!current.end || span.end < current.end) ? span.end : current.end;
      const end = closesOn && closesOn < asOfDate ? closesOn : asOfDate;
      if (start > end) {
        continue;
      }

      // 5. Generate carryover resets on the basis in force at the time
      const resets = buildResetDates(span.policy, current.tenureStart, end, span.leapYearRule);
      for (const reset of resets) {
        const iso = formatIsoDate(reset.date);
        const isCovered = reset.date >= start && reset.date > current.start;
        if (isCovered && !explicitResetDates.has(iso)) {
          timeline.push({
            kind: 'SCHEDULED_RESET',
            date: reset.date,
            isoDate: iso,
            priority: EVENT_PRIORITY.CARRYOVER_RESET,
            order: orderCounter++,
            adjustedForLeapYear: reset.adjustedForLeapYear,
          });
        }
      }

      // 6. Generate scheduled periodic accrual events
      if (span.policy.accrualFrequency === 'HOURS_WORKED') {
        continue;
      }
      // Hours for a year that was granted up front are not accrued again under a later policy
      const accrualStart =
        grantedThrough && grantedThrough >= start
          ? (grantedThrough.plus({ days: 1 }) as DateTime<true>)
          : start;

      if (span.policy.accrualFrequency === 'ANNUAL_GRANT') {
        let date = accrualStart > earliestGrant ? accrualStart : earliestGrant;
        while (date <= end) {
          const grantDate = date;
          const leave = unpaidLeaves.find((l) => l.start <= grantDate && (!l.end || l.end >= grantDate));
          if (leave) {
            if (!leave.end) {
              break;
            }
            // Grant on the day the employee returns
            date = leave.end.plus({ days: 1 }) as DateTime<true>;
            continue;
          }
          const [today] = splitByFte(fteTimeline, unpaidLeaves, date, date);
          const year = policyYearOn(span, current.tenureStart, date);
          const activeDays = inclusiveDaysBetween(date, year.end);
          timeline.push({
            kind: 'SCHEDULED_ACCRUAL',
            date,
            isoDate: formatIsoDate(date),
            priority: EVENT_PRIORITY.ACCRUAL,
            order: orderCounter++,
            periodStart: year.start,
            periodEnd: year.end,
            activeDays,
            fteSegments: [{ ...today!, end: year.end, days: activeDays }],
            totalPeriodDays: inclusiveDaysBetween(year.start, year.end),
            periodsPerYear: 1,
          });
          grantedThrough = year.end;
          date = year.end.plus({ days: 1 }) as DateTime<true>;
        }
        continue;
      }

      const anchorDate =
        span.policy.accrualFrequency === 'WEEKLY'
          ? span.policy.weeklyAnchorDate
          : span.policy.biweeklyAnchorDate;
      const periods = generateAccrualPeriods(
        span.policy.accrualFrequency,
        accrualStart,
        end,
        anchorDate ?? `${employee.hireDate.slice(0, 4)}-01-01`,
      );

      for (const period of periods) {
        // A termination or policy change closes the period early, pro-rated to that day
        const activeEnd = closesOn && closesOn < period.end ? closesOn : period.end;
        if (activeEnd > asOfDate) {
          // Incomplete period as of asOfDate
          continue;
        }

        const activeStart = period.start < accrualStart ? accrualStart : period.start;
        if (activeEnd < activeStart) {
          continue;
        }

        timeline.push({
          kind: 'SCHEDULED_ACCRUAL',
          date: activeEnd,
          isoDate: formatIsoDate(activeEnd),
          priority: EVENT_PRIORITY.ACCRUAL,
          order: orderCounter++,
          periodStart: period.start,
          periodEnd: period.end,
          activeDays: inclusiveDaysBetween(activeStart, activeEnd),
          fteSegments: splitByFte(fteTimeline, unpaidLeaves, activeStart, activeEnd),
          totalPeriodDays: inclusiveDaysBetween(period.start, period.end),
          periodsPerYear: period.periodsPerYear,
        });
      }
    }

    // 7. Generate the termination settlement
    if (current.end && current.end <= asOfDate) {
      timeline.push({
        kind: 'TERMINATION',
        date: current.end,
        isoDate: formatIsoDate(current.end),
        priority: TERMINATION_PRIORITY,
        order: orderCounter++,
      });
    }
  });

  // Sort timeline deterministically
  timeline.sort((a, b) => {
    if (a.isoDate !== b.isoDate) {
      return a.isoDate < b.isoDate ? -1 : 1;
    }
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.order - b.order;
  });

  // Simulation state
  let currentBalance = Hours.zero();
  let pendingVesting = Hours.zero();
  // The part of currentBalance that has a use-by date, soonest first
  let carriedLots: Array<{ hours: Hours; expiresOn: DateTime<true> }> = [];
  // The latest ANNUAL_GRANT of this employment, as credited after caps
  let latestGrant: { hours: Hours; days: number; end: DateTime<true> } | undefined;
  let ytdAccrued = Hours.zero();
  let ytdUsed = Hours.zero();
  let ytdExpired = Hours.zero();
  let lastTierMinMonths: number | null = null;
  // Set by the scheduled vesting date or an earlier explicit VESTING event, whichever comes first
  let vested = waitingPeriod.waitingPeriodDays === 0;

  const applyCappedCredit = (
    date: IsoDate,
    intended: Hours,
    baseRuleId: string,
    entryType: LeaveEventType,
    countInYtdAccrued: boolean,
    note?: string,
  ): void => {
    if (rules.policy.maxBalanceCapHours !== undefined) {
      const cap = Hours.from(rules.policy.maxBalanceCapHours, rules.roundingMode);
      const projected = currentBalance.add(intended, rules.roundingMode);
      if (projected.gt(cap)) {
        const allowed = Hours.max(Hours.zero(), cap.sub(currentBalance, rules.roundingMode));
        const clipped = intended.sub(allowed, rules.roundingMode);
        currentBalance = currentBalance.add(allowed, rules.roundingMode);
        if (countInYtdAccrued) {
          ytdAccrued = ytdAccrued.add(allowed, rules.roundingMode);
        }
        pushEntry(date, entryType, allowed, currentBalance, 'MAX_BALANCE_CAP_APPLIED', note);
        pushAudit(
          date,
          'MAX_BALANCE_CAP_CLIPPED',
          'MAX_BALANCE_CAP_APPLIED',
          `Clipped ${clipped.toFixed(4)}h of ${intended.toFixed(4)}h credit to stay within maxBalanceCapHours (${cap.toFixed(4)}h)`,
          {
            intendedHours: intended.toNumber(),
            creditedHours: allowed.toNumber(),
            clippedHours: clipped.toNumber(),
            maxBalanceCapHours: cap.toNumber(),
          },
        );
        return;
      }
    }

    currentBalance = currentBalance.add(intended, rules.roundingMode);
    if (countInYtdAccrued) {
      ytdAccrued = ytdAccrued.add(intended, rules.roundingMode);
    }
    pushEntry(date, entryType, intended, currentBalance, baseRuleId, note);
  };

  /** Takes hours that leave the balance from the carried hours that expire soonest. */
  const drawDownCarryover = (hours: Hours): void => {
    let remaining = hours;
    carriedLots = carriedLots.flatMap((lot) => {
      const taken = Hours.min(lot.hours, remaining);
      remaining = remaining.sub(taken, rules.roundingMode);
      const left = lot.hours.sub(taken, rules.roundingMode);
      return left.isPositive() ? [{ ...lot, hours: left }] : [];
    });
  };

  /** Starts the use-by period of hours carried into a new policy year. */
  const trackCarryover = (resetDate: DateTime<true>): void => {
    const months = rules.policy.carryoverExpiresAfterMonths;
    if (months === undefined) {
      return;
    }
    // Hours carried in an earlier year keep their own date
    const newlyCarried = carriedLots.reduce(
      (sum, lot) => sum.sub(lot.hours, rules.roundingMode),
      currentBalance,
    );
    if (newlyCarried.isPositive()) {
      carriedLots.push({
        hours: newlyCarried,
        expiresOn: resetDate.plus({ months }) as DateTime<true>,
      });
      // A policy change can give newer hours the earlier date
      carriedLots.sort((a, b) => a.expiresOn.toMillis() - b.expiresOn.toMillis());
    }
  };

  /** Expires carried hours that were due by `date`, or by termination if that is earlier. */
  const expireCarryover = (date: DateTime<true>): void => {
    const through = employment.end && employment.end < date ? employment.end : date;
    const due = carriedLots.filter((lot) => lot.expiresOn <= through);
    carriedLots = carriedLots.filter((lot) => lot.expiresOn > through);
    for (const { hours, expiresOn } of due) {
      const isoDate = formatIsoDate(expiresOn);
      const lastDay = formatIsoDate(expiresOn.minus({ days: 1 }) as DateTime<true>);
      currentBalance = currentBalance.sub(hours, rules.roundingMode);
      ytdExpired = ytdExpired.add(hours, rules.roundingMode);
      pushEntry(isoDate, 'EXPIRATION', hours.neg(), currentBalance, 'CARRYOVER_USE_BY_DATE');
      pushAudit(
        isoDate,
        'CARRYOVER_EXPIRED',
        'CARRYOVER_USE_BY_DATE',
        `Expired ${hours.toFixed(4)}h of carryover not used by ${lastDay}`,
        { expiredHours: hours.toNumber(), lastDayToUse: lastDay },
      );
    }
  };

  const handleReset = (date: IsoDate, adjustedForLeapYear: boolean, note?: string): void => {
    // New policy year begins: reset YTD counters before logging rollover expiration
    ytdAccrued = Hours.zero();
    ytdUsed = Hours.zero();
    ytdExpired = Hours.zero();

    if (adjustedForLeapYear) {
      pushAudit(
        date,
        'LEAP_YEAR_ANNIVERSARY_ADJUSTED',
        `LEAP_YEAR_${rules.leapYearRule}`,
        `Adjusted Feb 29 hire anniversary to ${date} in non-leap year using rule ${rules.leapYearRule}`,
        {
          hireDate: formatIsoDate(employment.tenureStart),
          adjustedDate: date,
          rule: rules.leapYearRule,
        },
      );
    }

    const balanceBeforeReset = currentBalance;

    if (rules.policy.carryoverCapHours !== undefined) {
      const cap = Hours.from(rules.policy.carryoverCapHours, rules.roundingMode);
      if (currentBalance.gt(cap)) {
        const excess = currentBalance.sub(cap, rules.roundingMode);
        currentBalance = cap;
        drawDownCarryover(excess);
        ytdExpired = ytdExpired.add(excess, rules.roundingMode);

        pushEntry(
          date,
          'EXPIRATION',
          excess.neg(),
          currentBalance,
          'CARRYOVER_CAP_EXPIRATION',
          `Expired ${excess.toFixed(4)}h exceeding carryover cap of ${cap.toFixed(4)}h`,
        );
        pushAudit(
          date,
          'CARRYOVER_CAP_EXPIRATION',
          'CARRYOVER_CAP_EXPIRATION',
          `Balance ${balanceBeforeReset.toFixed(4)}h exceeded carryoverCapHours (${cap.toFixed(4)}h); expired ${excess.toFixed(4)}h`,
          {
            balanceBeforeResetHours: balanceBeforeReset.toNumber(),
            carryoverCapHours: cap.toNumber(),
            expiredHours: excess.toNumber(),
          },
        );
      }
    }

    trackCarryover(parseIsoDate(date, 'resetDate'));

    const resetRuleId =
      rules.policy.resetBasis === 'CALENDAR_YEAR'
        ? 'RESET_CALENDAR_YEAR'
        : 'RESET_HIRE_ANNIVERSARY';
    pushEntry(date, 'CARRYOVER_RESET', Hours.zero(), currentBalance, resetRuleId, note);
    pushAudit(
      date,
      'CARRYOVER_RESET',
      resetRuleId,
      `Carryover reset (${rules.policy.resetBasis}) completed with ${currentBalance.toFixed(4)}h carried forward`,
      {
        resetBasis: rules.policy.resetBasis,
        carriedOverHours: currentBalance.toNumber(),
      },
    );
  };

  const handleVesting = (date: IsoDate, note?: string): void => {
    const wasVestedEarly = !vested && date < formatIsoDate(waitingPeriod.vestingDate);
    vested = true;
    const pendingBefore = pendingVesting;
    if (pendingBefore.isPositive()) {
      pendingVesting = Hours.zero();
      applyCappedCredit(
        date,
        pendingBefore,
        'PROBATION_VESTING_UNLOCK',
        'VESTING',
        false,
        note ?? `Unlocked ${pendingBefore.toFixed(4)}h from probationary pending balance`,
      );
    } else {
      pushEntry(
        date,
        'VESTING',
        Hours.zero(),
        currentBalance,
        'PROBATION_VESTING_UNLOCK',
        note ?? 'Probationary waiting period completed',
      );
    }

    pushAudit(
      date,
      'VESTING_UNLOCKED',
      'PROBATION_VESTING_UNLOCK',
      `Waiting period (${waitingPeriod.waitingPeriodDays}d) ${wasVestedEarly ? 'ended early' : 'elapsed'} on ${date}; unlocked ${pendingBefore.toFixed(4)}h`,
      {
        waitingPeriodDays: waitingPeriod.waitingPeriodDays,
        unlockedHours: pendingBefore.toNumber(),
      },
    );
  };

  /** Returns the part of an accrual that fits under maxAnnualAccrualHours. */
  const clipToAnnualAccrual = (date: IsoDate, intended: Hours): Hours => {
    if (rules.policy.maxAnnualAccrualHours === undefined) {
      return intended;
    }
    const cap = Hours.from(rules.policy.maxAnnualAccrualHours, rules.roundingMode);
    const remaining = Hours.max(Hours.zero(), cap.sub(ytdAccrued, rules.roundingMode));
    if (!intended.gt(remaining)) {
      return intended;
    }
    const clipped = intended.sub(remaining, rules.roundingMode);
    pushAudit(
      date,
      'ANNUAL_ACCRUAL_CAP_CLIPPED',
      'MAX_ANNUAL_ACCRUAL_APPLIED',
      `Clipped ${clipped.toFixed(4)}h of ${intended.toFixed(4)}h accrual to stay within maxAnnualAccrualHours (${cap.toFixed(4)}h)`,
      {
        intendedHours: intended.toNumber(),
        creditedHours: remaining.toNumber(),
        clippedHours: clipped.toNumber(),
        maxAnnualAccrualHours: cap.toNumber(),
      },
    );
    return remaining;
  };

  const handleAccrualAmount = (
    date: IsoDate,
    intendedHours: Hours,
    baseRuleId: string,
    note?: string,
  ): void => {
    if (!vested && waitingPeriod.waitingPeriodMode === 'NO_ACCRUAL') {
      pushAudit(
        date,
        'WAITING_PERIOD_NO_ACCRUAL',
        'WAITING_PERIOD_NO_ACCRUAL',
        `Skipped ${intendedHours.toFixed(4)}h accrual on ${date} during probationary waiting period (vests ${formatIsoDate(waitingPeriod.vestingDate)})`,
        {
          skippedHours: intendedHours.toNumber(),
          vestingDate: formatIsoDate(waitingPeriod.vestingDate),
        },
      );
      return;
    }

    const accrualHours = clipToAnnualAccrual(date, intendedHours);

    if (!vested) {
      // PENDING_ACCRUAL
      pendingVesting = pendingVesting.add(accrualHours, rules.roundingMode);
      ytdAccrued = ytdAccrued.add(accrualHours, rules.roundingMode);
      pushEntry(
        date,
        'ACCRUAL',
        accrualHours,
        currentBalance,
        'WAITING_PERIOD_PENDING',
        note ?? `Held in pending vesting balance until ${formatIsoDate(waitingPeriod.vestingDate)}`,
      );
      pushAudit(
        date,
        'WAITING_PERIOD_PENDING',
        'WAITING_PERIOD_PENDING',
        `Accrued ${accrualHours.toFixed(4)}h into pendingVestingHours (total pending: ${pendingVesting.toFixed(4)}h) until ${formatIsoDate(waitingPeriod.vestingDate)}`,
        {
          accruedHours: accrualHours.toNumber(),
          pendingVestingHours: pendingVesting.toNumber(),
          vestingDate: formatIsoDate(waitingPeriod.vestingDate),
        },
      );
      return;
    }

    const ruleId = accrualHours.lt(intendedHours) ? 'MAX_ANNUAL_ACCRUAL_APPLIED' : baseRuleId;
    applyCappedCredit(date, accrualHours, ruleId, 'ACCRUAL', true, note);
  };

  const tenureMonthsOn = (date: DateTime<true>): number =>
    rules.policy.excludeUnpaidLeaveFromTenure
      ? tenureMonthsExcludingLeave(unpaidLeaves, employment.tenureStart, date, rules.leapYearRule)
      : completedTenureMonths(employment.tenureStart, date, rules.leapYearRule);

  const tierOn = (date: DateTime<true>): TenureTier =>
    selectTenureTier(rules.sortedTiers, tenureMonthsOn(date));

  const evaluateTierForDate = (dateDt: DateTime<true>, dateIso: IsoDate): TenureTier => {
    const months = tenureMonthsOn(dateDt);
    const tier = selectTenureTier(rules.sortedTiers, months);
    if (lastTierMinMonths !== null && tier.minMonths !== lastTierMinMonths) {
      const prevTier = rules.sortedTiers.find((t) => t.minMonths === lastTierMinMonths);
      pushAudit(
        dateIso,
        'TENURE_TIER_CHANGE',
        `TENURE_TIER_${tier.minMonths}M`,
        `Tenure reached ${months} months; tier upgraded from ${prevTier?.annualHours ?? 0}h/yr (${lastTierMinMonths}m) to ${tier.annualHours}h/yr (${tier.minMonths}m)`,
        {
          tenureMonths: months,
          previousMinMonths: lastTierMinMonths,
          previousAnnualHours: prevTier?.annualHours ?? 0,
          newMinMonths: tier.minMonths,
          newAnnualHours: tier.annualHours,
        },
      );
    }
    lastTierMinMonths = tier.minMonths;
    return tier;
  };

  /** Deducts usage. If it is rejected, adds an audit row that says why and returns false. */
  const handleUsage = (date: DateTime<true>, event: UsageEvent): boolean => {
    if (event.hours < 0) {
      throw new RangeError(`USAGE event hours must be >= 0, received: ${event.hours}`);
    }
    const requested = Hours.from(event.hours, rules.roundingMode);

    if (!vested) {
      pushAudit(
        event.date,
        'WAITING_PERIOD_USAGE_BLOCKED',
        'WAITING_PERIOD_GUARD',
        `Blocked usage of ${requested.toFixed(4)}h on ${event.date}: employee is in ${waitingPeriod.waitingPeriodDays}-day waiting period until ${formatIsoDate(waitingPeriod.vestingDate)}`,
        {
          requestedHours: requested.toNumber(),
          vestingDate: formatIsoDate(waitingPeriod.vestingDate),
          waitingPeriodDays: waitingPeriod.waitingPeriodDays,
        },
      );
      return false;
    }

    if (countUnpaidLeaveDays(unpaidLeaves, date, date) > 0) {
      pushAudit(
        event.date,
        'UNPAID_LEAVE_USAGE_BLOCKED',
        'UNPAID_LEAVE',
        `Blocked usage of ${requested.toFixed(4)}h on ${event.date}: employee is on unpaid leave`,
        { requestedHours: requested.toNumber() },
      );
      return false;
    }

    if (rules.policy.maxAnnualUsageHours !== undefined) {
      const cap = Hours.from(rules.policy.maxAnnualUsageHours, rules.roundingMode);
      const remaining = Hours.max(Hours.zero(), cap.sub(ytdUsed, rules.roundingMode));
      if (requested.gt(remaining)) {
        pushAudit(
          event.date,
          'ANNUAL_USAGE_CAP_REJECTED',
          'MAX_ANNUAL_USAGE_GUARD',
          `Rejected usage of ${requested.toFixed(4)}h on ${event.date}: ${remaining.toFixed(4)}h left of maxAnnualUsageHours (${cap.toFixed(4)}h) this policy year`,
          {
            requestedHours: requested.toNumber(),
            usedHours: ytdUsed.toNumber(),
            remainingHours: remaining.toNumber(),
            maxAnnualUsageHours: cap.toNumber(),
          },
        );
        return false;
      }
    }

    const projected = currentBalance.sub(requested, rules.roundingMode);
    const floor = rules.policy.allowNegativeBalance
      ? Hours.from(rules.policy.maxOverdraftHours, rules.roundingMode).neg()
      : Hours.zero();

    if (projected.lt(floor)) {
      pushAudit(
        event.date,
        'OVERDRAFT_REJECTED',
        'OVERDRAFT_GUARDRAIL',
        `Rejected usage of ${requested.toFixed(4)}h on ${event.date}: projected balance ${projected.toFixed(4)}h is below allowed floor ${floor.toFixed(4)}h`,
        {
          requestedHours: requested.toNumber(),
          currentBalanceHours: currentBalance.toNumber(),
          projectedBalanceHours: projected.toNumber(),
          allowedFloorHours: floor.toNumber(),
          allowNegativeBalance: rules.policy.allowNegativeBalance,
        },
      );
      return false;
    }

    currentBalance = projected;
    drawDownCarryover(requested);
    ytdUsed = ytdUsed.add(requested, rules.roundingMode);
    const isOverdraft = currentBalance.isNegative();

    pushEntry(
      event.date,
      'USAGE',
      requested.neg(),
      currentBalance,
      isOverdraft ? 'USAGE_OVERDRAFT' : 'USAGE_STANDARD',
      event.note,
    );

    if (isOverdraft) {
      pushAudit(
        event.date,
        'OVERDRAFT_ALLOWED',
        'OVERDRAFT_GUARDRAIL',
        `Allowed overdraft usage of ${requested.toFixed(4)}h on ${event.date}; balance is now ${currentBalance.toFixed(4)}h (floor: ${floor.toFixed(4)}h)`,
        {
          requestedHours: requested.toNumber(),
          balanceAfterHours: currentBalance.toNumber(),
          allowedFloorHours: floor.toNumber(),
        },
      );
    }
    return true;
  };

  /** Takes the part of the latest grant that covers the days after termination off the balance. */
  const removeUnearnedGrant = (terminationDate: DateTime<true>): void => {
    // A grant still in the waiting period is not part of the balance
    if (!latestGrant || !vested || latestGrant.end <= terminationDate) {
      return;
    }
    const unearnedDays = inclusiveDaysBetween(terminationDate, latestGrant.end) - 1;
    const unearned = Hours.from(
      new Decimal(latestGrant.hours.toNumber()).times(unearnedDays).div(latestGrant.days),
      rules.roundingMode,
    );
    const removed = Hours.min(unearned, currentBalance);
    if (!removed.isPositive()) {
      return;
    }
    const date = formatIsoDate(terminationDate);
    const earnedDays = latestGrant.days - unearnedDays;
    currentBalance = currentBalance.sub(removed, rules.roundingMode);
    ytdExpired = ytdExpired.add(removed, rules.roundingMode);
    pushEntry(date, 'EXPIRATION', removed.neg(), currentBalance, 'UNEARNED_GRANT_REMOVED');
    pushAudit(
      date,
      'UNEARNED_GRANT_REMOVED',
      'UNEARNED_GRANT_REMOVED',
      `Removed ${removed.toFixed(4)}h of grant not earned by termination (${earnedDays}/${latestGrant.days} days earned)`,
      {
        grantHours: latestGrant.hours.toNumber(),
        earnedDays,
        grantDays: latestGrant.days,
        unearnedHours: unearned.toNumber(),
        removedHours: removed.toNumber(),
      },
    );
  };

  const handleTermination = (terminationDate: DateTime<true>): void => {
    const date = formatIsoDate(terminationDate);
    // Use-by dates end with the employment
    carriedLots = [];
    const action = rules.policy.terminationBalanceAction ?? 'RETAIN';
    if (action === 'RETAIN' || !currentBalance.isPositive()) {
      return;
    }

    if (action === 'PAY_OUT' && rules.policy.payOutEarnedGrantOnly) {
      removeUnearnedGrant(terminationDate);
      if (!currentBalance.isPositive()) {
        return;
      }
    }

    const settled = currentBalance;
    currentBalance = Hours.zero();
    if (action === 'PAY_OUT') {
      pushEntry(date, 'PAYOUT', settled.neg(), currentBalance, 'TERMINATION_PAYOUT');
    } else {
      ytdExpired = ytdExpired.add(settled, rules.roundingMode);
      pushEntry(date, 'EXPIRATION', settled.neg(), currentBalance, 'TERMINATION_FORFEITURE');
    }
    pushAudit(
      date,
      'TERMINATION_BALANCE_SETTLED',
      action === 'PAY_OUT' ? 'TERMINATION_PAYOUT' : 'TERMINATION_FORFEITURE',
      `${action === 'PAY_OUT' ? 'Paid out' : 'Forfeited'} ${settled.toFixed(4)}h on termination`,
      { action, settledHours: settled.toNumber() },
    );
  };

  const handleRehire = ({ isoDate: date, employment: next, previousEnd }: RehireItem): void => {
    employment = next;
    latestGrant = undefined;
    waitingPeriod = waitingPeriodFor(next);
    vested = waitingPeriod.waitingPeriodDays === 0;
    lastTierMinMonths = null;
    if (hasNewPolicyYear(rules, previousEnd, next)) {
      ytdAccrued = Hours.zero();
      ytdUsed = Hours.zero();
      ytdExpired = Hours.zero();
    }

    const previousBalance = currentBalance;
    const lapsedPending = pendingVesting;
    pendingVesting = Hours.zero();
    if (next.openingBalanceHours !== undefined) {
      currentBalance = Hours.from(next.openingBalanceHours, rules.roundingMode);
    }
    pushEntry(
      date,
      'REHIRE',
      currentBalance.sub(previousBalance, rules.roundingMode),
      currentBalance,
      'REHIRE_OPENING_BALANCE',
    );
    pushAudit(
      date,
      'REHIRED',
      'REHIRE_OPENING_BALANCE',
      `Rehired on ${date} with an opening balance of ${currentBalance.toFixed(4)}h`,
      {
        previousBalanceHours: previousBalance.toNumber(),
        openingBalanceHours: currentBalance.toNumber(),
        lapsedPendingHours: lapsedPending.toNumber(),
        tenureStartDate: formatIsoDate(next.tenureStart),
      },
    );
  };

  // 8. Execute timeline chronologically
  for (const item of timeline) {
    expireCarryover(item.date);

    if (item.kind === 'POLICY_CHANGE') {
      pushAudit(
        item.isoDate,
        'POLICY_CHANGED',
        'POLICY_CHANGE',
        `Policy changed from ${rules.policyId} to ${item.span.policyId} effective ${item.isoDate}`,
        { previousPolicyId: rules.policyId, newPolicyId: item.span.policyId },
      );
      rules = item.span;
      // Tiers of different policies are not comparable
      lastTierMinMonths = null;
      continue;
    }

    if (item.kind === 'REHIRE') {
      handleRehire(item);
      continue;
    }

    if (item.kind === 'TERMINATION') {
      handleTermination(item.date);
      continue;
    }

    if (item.kind === 'SCHEDULED_RESET') {
      handleReset(item.isoDate, item.adjustedForLeapYear);
      continue;
    }

    if (item.kind === 'SCHEDULED_VESTING') {
      if (!vested) {
        handleVesting(item.isoDate);
      }
      continue;
    }

    if (item.kind === 'SCHEDULED_ACCRUAL') {
      const tier = evaluateTierForDate(item.date, item.isoDate);
      // A grant uses the tier on the grant date for the whole year
      const splitsByTier =
        rules.policy.prorateTenureChanges && rules.policy.accrualFrequency !== 'ANNUAL_GRANT';
      const segments: AccrualSegment[] = splitsByTier
        ? splitByTier(item.fteSegments, unpaidLeaves, tierOn)
        : item.fteSegments.map((segment) => ({ ...segment, tier }));

      // Sum the parts unrounded, so a split period is rounded only once
      const rawPeriodHours = segments
        .reduce(
          (sum, segment) =>
            sum.plus(
              new Decimal(segment.tier.annualHours)
                .div(item.periodsPerYear)
                .times(segment.fteRatio)
                .times(segment.days - segment.unpaidLeaveDays),
            ),
          new Decimal(0),
        )
        .div(item.totalPeriodDays);

      const accrualHours = Hours.from(rawPeriodHours, rules.roundingMode);

      const fteRatio = item.fteSegments[0]!.fteRatio;
      if (item.fteSegments.length > 1) {
        for (const segment of item.fteSegments) {
          const segmentStart = formatIsoDate(segment.start);
          const segmentEnd = formatIsoDate(segment.end);
          pushAudit(
            item.isoDate,
            'FTE_CHANGE_PRORATION',
            'FTE_CHANGE_PRORATION',
            `Accrued ${segment.days - segment.unpaidLeaveDays}/${item.totalPeriodDays} days at FTE ratio ${segment.fteRatio} for ${segmentStart}..${segmentEnd}`,
            {
              segmentStart,
              segmentEnd,
              segmentDays: segment.days,
              ...(segment.unpaidLeaveDays > 0 ? { unpaidLeaveDays: segment.unpaidLeaveDays } : {}),
              totalPeriodDays: item.totalPeriodDays,
              fteRatio: segment.fteRatio,
            },
          );
        }
      } else if (fteRatio < 1) {
        pushAudit(
          item.isoDate,
          'FTE_SCALING',
          'FTE_SCALING',
          `Scaled accrual by FTE ratio ${fteRatio} on ${item.isoDate}`,
          {
            fteRatio,
            annualHoursFullTime: tier.annualHours,
            accrualHours: accrualHours.toNumber(),
          },
        );
      }

      if (segments[0]!.tier !== tier) {
        for (const segment of segments) {
          const segmentStart = formatIsoDate(segment.start);
          const segmentEnd = formatIsoDate(segment.end);
          pushAudit(
            item.isoDate,
            'TENURE_CHANGE_PRORATION',
            'TENURE_CHANGE_PRORATION',
            `Accrued ${segment.days - segment.unpaidLeaveDays}/${item.totalPeriodDays} days at ${segment.tier.annualHours}h/yr (${segment.tier.minMonths}m tier) for ${segmentStart}..${segmentEnd}`,
            {
              segmentStart,
              segmentEnd,
              segmentDays: segment.days,
              ...(segment.unpaidLeaveDays > 0 ? { unpaidLeaveDays: segment.unpaidLeaveDays } : {}),
              totalPeriodDays: item.totalPeriodDays,
              fteRatio: segment.fteRatio,
              minMonths: segment.tier.minMonths,
              annualHours: segment.tier.annualHours,
            },
          );
        }
      }

      const unpaidLeaveDays = segments.reduce((sum, segment) => sum + segment.unpaidLeaveDays, 0);
      if (unpaidLeaveDays > 0) {
        pushAudit(
          item.isoDate,
          'UNPAID_LEAVE_NO_ACCRUAL',
          'UNPAID_LEAVE',
          `No accrual for ${unpaidLeaveDays}/${item.totalPeriodDays} days of unpaid leave in period ${formatIsoDate(item.periodStart)}..${formatIsoDate(item.periodEnd)}`,
          {
            unpaidLeaveDays,
            totalPeriodDays: item.totalPeriodDays,
            accrualHours: accrualHours.toNumber(),
          },
        );
      }

      if (item.activeDays < item.totalPeriodDays) {
        pushAudit(
          item.isoDate,
          'MID_PERIOD_PRORATION',
          'MID_PERIOD_PRORATION',
          `Pro-rated accrual for ${item.activeDays}/${item.totalPeriodDays} active days in period ${formatIsoDate(item.periodStart)}..${formatIsoDate(item.periodEnd)}`,
          {
            activeDays: item.activeDays,
            totalPeriodDays: item.totalPeriodDays,
            periodStart: formatIsoDate(item.periodStart),
            periodEnd: formatIsoDate(item.periodEnd),
            proratedHours: accrualHours.toNumber(),
          },
        );
      }

      const ruleId = `ACCRUAL_${rules.policy.accrualFrequency}_T${tier.minMonths}M`;
      const heldBefore = currentBalance.add(pendingVesting, rules.roundingMode);
      handleAccrualAmount(item.isoDate, accrualHours, ruleId);
      if (rules.policy.accrualFrequency === 'ANNUAL_GRANT') {
        latestGrant = {
          hours: currentBalance
            .add(pendingVesting, rules.roundingMode)
            .sub(heldBefore, rules.roundingMode),
          days: item.activeDays,
          end: item.periodEnd,
        };
      }
      continue;
    }

    // USER_EVENT
    const ev = item.event;
    switch (ev.type) {
      case 'CARRYOVER_RESET': {
        handleReset(ev.date, false, ev.note);
        break;
      }
      case 'VESTING': {
        handleVesting(ev.date, ev.note);
        break;
      }
      case 'ACCRUAL': {
        const accrualEv = ev as AccrualEvent;
        let accrualHours: Hours;
        let ruleId = 'ACCRUAL_MANUAL';

        if (accrualEv.hours !== undefined) {
          accrualHours = Hours.from(accrualEv.hours, rules.roundingMode);
        } else if (accrualEv.hoursWorked !== undefined) {
          const tier = evaluateTierForDate(item.date, item.isoDate);
          const standardAnnualHours = rules.policy.standardAnnualHours ?? 2080;
          const raw = new Decimal(accrualEv.hoursWorked)
            .times(tier.annualHours)
            .div(standardAnnualHours);
          accrualHours = Hours.from(raw, rules.roundingMode);
          ruleId = `ACCRUAL_HOURS_WORKED_T${tier.minMonths}M`;
        } else {
          accrualHours = Hours.zero();
        }

        handleAccrualAmount(item.isoDate, accrualHours, ruleId, accrualEv.note);
        break;
      }
      case 'USAGE': {
        const usage = ev as UsageEvent;
        if (!handleUsage(item.date, usage)) {
          rejectedUsage.push({ event: usage, audit: auditTrail.at(-1)! });
        }
        break;
      }
      case 'ADJUSTMENT': {
        const adj = ev as AdjustmentEvent;
        const delta = Hours.from(adj.hours, rules.roundingMode);
        currentBalance = currentBalance.add(delta, rules.roundingMode);
        if (delta.isNegative()) {
          drawDownCarryover(delta.neg());
        }
        pushEntry(ev.date, 'ADJUSTMENT', delta, currentBalance, 'MANUAL_ADJUSTMENT', adj.reason);
        break;
      }
      case 'EXPIRATION': {
        const expEv = ev as ExpirationEvent;
        const requestedExp = Hours.from(Math.abs(expEv.hours), rules.roundingMode);
        const actualExp = Hours.min(Hours.max(Hours.zero(), currentBalance), requestedExp);
        currentBalance = currentBalance.sub(actualExp, rules.roundingMode);
        drawDownCarryover(actualExp);
        ytdExpired = ytdExpired.add(actualExp, rules.roundingMode);
        pushEntry(
          ev.date,
          'EXPIRATION',
          actualExp.neg(),
          currentBalance,
          'MANUAL_EXPIRATION',
          expEv.note,
        );
        break;
      }
    }
  }

  expireCarryover(asOfDate);

  const result: PtoLedgerResult = {
    ledgerId,
    employeeId: employee.employeeId,
    ...(input.leaveType !== undefined ? { leaveType: input.leaveType } : {}),
    policyId: rules.policyId,
    asOfDate: input.asOfDate,
    currentBalanceHours: currentBalance.toNumber(),
    pendingVestingHours: pendingVesting.toNumber(),
    ytdAccruedHours: ytdAccrued.toNumber(),
    ytdUsedHours: ytdUsed.toNumber(),
    ytdExpiredHours: ytdExpired.toNumber(),
    ...(carriedLots.length > 0
      ? {
          expiringCarryover: carriedLots.map(({ hours, expiresOn }) => ({
            hours: hours.toNumber(),
            expiresOn: formatIsoDate(expiresOn),
          })),
        }
      : {}),
    exact: {
      currentBalance,
      pendingVesting,
      ytdAccrued,
      ytdUsed,
      ytdExpired,
    },
    entries,
    auditTrail,
  };
  return { result, rejectedUsage };
}
