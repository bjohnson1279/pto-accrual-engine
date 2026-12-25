import type { IsoDate, LeapYearAnniversaryRule } from './dates.js';
import type { Hours, RoundingMode } from './hours.js';

export type { IsoDate, LeapYearAnniversaryRule } from './dates.js';
export { Hours, INTERNAL_PRECISION_DP, type RoundingMode } from './hours.js';

export type AccrualFrequency =
  | 'WEEKLY'
  | 'PER_PAY_PERIOD_BIWEEKLY'
  | 'SEMI_MONTHLY'
  | 'MONTHLY'
  | 'QUARTERLY'
  /** Credits a year's hours up front, on the first day of each policy year (see resetBasis). */
  | 'ANNUAL_GRANT'
  | 'HOURS_WORKED';

export type ResetBasis = 'CALENDAR_YEAR' | 'HIRE_ANNIVERSARY';

export type WaitingPeriodMode = 'PENDING_ACCRUAL' | 'NO_ACCRUAL';

export interface TenureTier {
  minMonths: number;
  annualHours: number;
}

export interface FteChange {
  /** First day the new ratio applies. */
  effectiveDate: IsoDate;
  /** Full-time equivalent ratio between 0.0 and 1.0. */
  fteRatio: number;
}

export type EmploymentStatus = 'ACTIVE' | 'UNPAID_LEAVE';

export interface StatusChange {
  /** First day the new status applies. */
  effectiveDate: IsoDate;
  status: EmploymentStatus;
}

export interface Rehire {
  rehireDate: IsoDate;
  /** Last day of this employment. Required if another rehire follows. */
  terminationDate?: IsoDate;
  /**
   * Date that tenure tiers and HIRE_ANNIVERSARY resets count from (default rehireDate).
   * Use an earlier date to credit prior service.
   */
  tenureStartDate?: IsoDate;
  /** Balance on the rehire date (default: whatever is left on the ledger from before). */
  openingBalanceHours?: number;
}

export interface EmployeeProfile {
  employeeId: string;
  hireDate: IsoDate;
  /** Last day of the first employment. */
  terminationDate?: IsoDate;
  /** Later employments, in date order. Each must start after the previous one ended. */
  rehires?: Rehire[];
  /** Full-time equivalent ratio between 0.0 and 1.0 from the hire date (default 1.0). */
  fteRatio?: number;
  /** Later FTE changes, in strictly ascending date order and all after hireDate. */
  fteChanges?: FteChange[];
  /**
   * Moves into and out of unpaid leave, in strictly ascending date order and all after hireDate.
   * Employees are ACTIVE from the hire date.
   */
  statusChanges?: StatusChange[];
}

export type TerminationBalanceAction = 'RETAIN' | 'PAY_OUT' | 'FORFEIT';

export interface PtoPolicy {
  policyId?: string;
  accrualFrequency: AccrualFrequency;
  resetBasis: ResetBasis;
  /** Probationary waiting period in calendar days before balance vests / usage is allowed. */
  waitingPeriodDays: number;
  /** Behavior during waiting period: accumulate in pendingVestingHours (default) or accrue 0. */
  waitingPeriodMode?: WaitingPeriodMode;
  /** Sorted array of tenure tiers by minMonths ascending. */
  tenureTiers: TenureTier[];
  /**
   * Whether a tenure tier reached mid-period applies only from the day it is reached.
   * Default false: the tier at the end of the period applies to the whole period.
   */
  prorateTenureChanges?: boolean;
  /** Whether days of unpaid leave push back later tenure tiers (default false: leave counts as tenure). */
  excludeUnpaidLeaveFromTenure?: boolean;
  /**
   * What happens to a positive vested balance on the termination date (default RETAIN: it stays on the ledger).
   * Many jurisdictions restrict FORFEIT.
   */
  terminationBalanceAction?: TerminationBalanceAction;
  /**
   * Whether PAY_OUT leaves out the part of an ANNUAL_GRANT not yet earned by the termination date,
   * counted by days (default false: the whole balance is paid out).
   */
  payOutEarnedGrantOnly?: boolean;
  /** Optional ceiling on available balance; accrual clips cleanly at this cap. */
  maxBalanceCapHours?: number;
  /** Optional limit on hours accrued per policy year; accrual stops there until the next reset. */
  maxAnnualAccrualHours?: number;
  /** Optional limit on hours used per policy year; usage that would pass it is rejected. */
  maxAnnualUsageHours?: number;
  /** Optional max hours rolled into the new policy year; excess expires explicitly. */
  carryoverCapHours?: number;
  /**
   * Months after a carryover reset when unused carried hours expire (default: never).
   * With a January 1 reset, 3 makes March 31 the last day to use them.
   */
  carryoverExpiresAfterMonths?: number;
  /** Whether usage may take the balance below zero. */
  allowNegativeBalance: boolean;
  /** Maximum negative balance allowed when allowNegativeBalance is true (positive number, e.g. 40 allows down to -40). */
  maxOverdraftHours: number;
  /** Deterministic rounding mode for internal 4-decimal Hours calculations (default HALF_UP). */
  roundingMode?: RoundingMode;
  /** Deterministic rule for Feb 29 hire dates on non-leap years (default FEB_28). */
  leapYearAnniversaryRule?: LeapYearAnniversaryRule;
  /** Standard annual worked hours used to compute per-hour accrual rate for HOURS_WORKED (default 2080). */
  standardAnnualHours?: number;
  /** Optional first day of a WEEKLY window (defaults to Jan 1 of hire year). */
  weeklyAnchorDate?: IsoDate;
  /** Optional anchor date for PER_PAY_PERIOD_BIWEEKLY windows (defaults to Jan 1 of hire year). */
  biweeklyAnchorDate?: IsoDate;
}

export type LeaveEventType =
  | 'ACCRUAL'
  | 'USAGE'
  | 'ADJUSTMENT'
  | 'CARRYOVER_RESET'
  | 'EXPIRATION'
  | 'VESTING';

/** Ledger entry types: everything a caller can send, plus entries only the engine creates. */
export type LedgerEntryType = LeaveEventType | 'PAYOUT' | 'REHIRE';

export interface AccrualEvent {
  /** Idempotency key, unique across all events: exact repeats are ignored, conflicting reuse throws. */
  id?: string;
  type: 'ACCRUAL';
  date: IsoDate;
  /** Explicit hours credited (if provided directly). */
  hours?: number;
  /** Hours worked in the period (used when policy.accrualFrequency === 'HOURS_WORKED'). */
  hoursWorked?: number;
  note?: string;
}

export interface UsageEvent {
  id?: string;
  type: 'USAGE';
  date: IsoDate;
  hours: number;
  note?: string;
}

export interface AdjustmentEvent {
  id?: string;
  type: 'ADJUSTMENT';
  date: IsoDate;
  hours: number;
  reason?: string;
}

export interface CarryoverResetEvent {
  id?: string;
  type: 'CARRYOVER_RESET';
  date: IsoDate;
  note?: string;
}

export interface ExpirationEvent {
  id?: string;
  type: 'EXPIRATION';
  date: IsoDate;
  hours: number;
  note?: string;
}

export interface VestingEvent {
  id?: string;
  type: 'VESTING';
  date: IsoDate;
  note?: string;
}

export type LeaveEvent =
  | AccrualEvent
  | UsageEvent
  | AdjustmentEvent
  | CarryoverResetEvent
  | ExpirationEvent
  | VestingEvent;

export interface PolicyChange {
  /** First day the new policy applies. */
  effectiveDate: IsoDate;
  /** The complete new policy. Its waiting period settings only affect employees hired or rehired under it. */
  policy: PtoPolicy;
}

export interface EvaluatePtoLedgerInput {
  employee: EmployeeProfile;
  /** Optional label, such as SICK. Returned in the result and included in its ids. */
  leaveType?: string;
  /** Policy in force from the hire date. */
  policy: PtoPolicy;
  /** Later policy changes, in strictly ascending date order and all after hireDate. */
  policyChanges?: PolicyChange[];
  events: readonly LeaveEvent[];
  asOfDate: IsoDate;
}

export interface LedgerEntry {
  entryId: string;
  date: IsoDate;
  type: LedgerEntryType;
  deltaHours: number;
  balanceAfterHours: number;
  ruleId: string;
  note?: string;
}

export type AuditCode =
  | 'MID_PERIOD_PRORATION'
  | 'FTE_SCALING'
  | 'FTE_CHANGE_PRORATION'
  | 'TENURE_TIER_CHANGE'
  | 'TENURE_CHANGE_PRORATION'
  | 'WAITING_PERIOD_PENDING'
  | 'WAITING_PERIOD_NO_ACCRUAL'
  | 'WAITING_PERIOD_USAGE_BLOCKED'
  | 'VESTING_UNLOCKED'
  | 'MAX_BALANCE_CAP_CLIPPED'
  | 'CARRYOVER_RESET'
  | 'CARRYOVER_CAP_EXPIRATION'
  | 'LEAP_YEAR_ANNIVERSARY_ADJUSTED'
  | 'OVERDRAFT_REJECTED'
  | 'OVERDRAFT_ALLOWED'
  | 'POST_TERMINATION_EVENT_IGNORED'
  | 'DUPLICATE_EVENT_IGNORED'
  | 'POLICY_CHANGED'
  | 'UNPAID_LEAVE_NO_ACCRUAL'
  | 'UNPAID_LEAVE_USAGE_BLOCKED'
  | 'TERMINATION_BALANCE_SETTLED'
  | 'UNEARNED_GRANT_REMOVED'
  | 'REHIRED'
  | 'CARRYOVER_EXPIRED'
  | 'ANNUAL_ACCRUAL_CAP_CLIPPED'
  | 'ANNUAL_USAGE_CAP_REJECTED';

export interface AuditEntry {
  date: IsoDate;
  code: AuditCode;
  ruleId: string;
  message: string;
  details: Record<string, string | number | boolean>;
}

export interface ExpiringCarryover {
  hours: number;
  /** Date the hours are removed. The day before is the last day to use them. */
  expiresOn: IsoDate;
}

export interface PtoLedgerResult {
  ledgerId: string;
  employeeId: string;
  leaveType?: string;
  policyId: string;
  asOfDate: IsoDate;
  currentBalanceHours: number;
  pendingVestingHours: number;
  ytdAccruedHours: number;
  ytdUsedHours: number;
  ytdExpiredHours: number;
  /** The part of currentBalanceHours that has a use-by date, soonest first. Omitted when there is none. */
  expiringCarryover?: ExpiringCarryover[];
  /** Exact Hours value objects for callers needing Decimal-backed arithmetic. */
  exact: {
    currentBalance: Hours;
    pendingVesting: Hours;
    ytdAccrued: Hours;
    ytdUsed: Hours;
    ytdExpired: Hours;
  };
  entries: LedgerEntry[];
  auditTrail: AuditEntry[];
}

export interface LeaveTypePlan {
  /** Name chosen by the caller, unique in the request, such as VACATION or SICK. */
  leaveType: string;
  /** Policy in force from the hire date. */
  policy: PtoPolicy;
  /** Later policy changes, in strictly ascending date order and all after hireDate. */
  policyChanges?: PolicyChange[];
}

/**
 * An event for one leave type. Only an ACCRUAL event with hoursWorked may omit leaveType:
 * it then counts for every leave type that accrues on HOURS_WORKED on that date.
 */
export type LeaveTypeEvent = LeaveEvent & { leaveType?: string };

export interface EvaluateLeaveLedgersInput {
  employee: EmployeeProfile;
  leaveTypes: LeaveTypePlan[];
  events: readonly LeaveTypeEvent[];
  asOfDate: IsoDate;
}

export interface LeaveLedgersResult {
  employeeId: string;
  asOfDate: IsoDate;
  /** One ledger per leave type, in the order requested. */
  ledgers: Array<PtoLedgerResult & { leaveType: string }>;
}

/** Time off that is not approved yet. All of its days are covered, or none are. */
export interface PtoRequest {
  /** Unique in the forecast. */
  requestId: string;
  days: Array<{ date: IsoDate; hours: number }>;
}

/** Same input as a ledger evaluation. USAGE events after asOfDate count as time already booked. */
export interface ForecastPtoRequestsInput extends EvaluatePtoLedgerInput {
  /** Pending requests in priority order, such as the order they were submitted. */
  requests: readonly PtoRequest[];
}

/** Usage that would be rejected if the request were approved. */
export interface RequestProblem {
  date: IsoDate;
  code: AuditCode;
  message: string;
  details: AuditEntry['details'];
  /** Whose hours would be rejected: this request's, or time that was already promised. */
  affects: 'THIS_REQUEST' | 'EARLIER_REQUEST' | 'BOOKED_TIME';
  /** The earlier request, when affects is EARLIER_REQUEST. */
  requestId?: string;
  /** The booked event's id, when affects is BOOKED_TIME and the event has one. */
  eventId?: string;
}

export interface ForecastedRequest {
  requestId: string;
  status: 'COVERED' | 'NOT_COVERED';
  /** Projected balance at the end of the request's last day, without this request. */
  balanceBeforeHours: number;
  /** The same balance with this request. Omitted when it is not covered. */
  balanceAfterHours?: number;
  problems: RequestProblem[];
}

export interface ForecastResult {
  employeeId: string;
  leaveType?: string;
  asOfDate: IsoDate;
  /** Balance on asOfDate, before any later booked time or requests. */
  currentBalanceHours: number;
  /** One result per request, in the order given. */
  requests: ForecastedRequest[];
}
