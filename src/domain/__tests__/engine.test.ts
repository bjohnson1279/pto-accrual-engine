import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import { Hours } from '../hours.js';
import type { EmployeeProfile, EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

const STANDARD_TIERS = [
  { minMonths: 0, annualHours: 120 },
  { minMonths: 36, annualHours: 160 },
  { minMonths: 60, annualHours: 200 },
];

function basePolicy(overrides: Partial<PtoPolicy> = {}): PtoPolicy {
  return {
    policyId: 'pol-standard-2025',
    accrualFrequency: 'MONTHLY',
    resetBasis: 'CALENDAR_YEAR',
    waitingPeriodDays: 0,
    tenureTiers: STANDARD_TIERS,
    allowNegativeBalance: false,
    maxOverdraftHours: 0,
    roundingMode: 'HALF_UP',
    ...overrides,
  };
}

describe('pto-accrual-engine :: evaluatePtoLedger', () => {
  it('1. Mid-period pro-ration: employee hired mid-month receives exact pro-rated accrual (never full period)', () => {
    const employee: EmployeeProfile = {
      employeeId: 'emp-prorate-1',
      hireDate: '2025-01-16',
      fteRatio: 1.0,
    };

    const result = evaluatePtoLedger({
      employee,
      policy: basePolicy(),
      events: [],
      asOfDate: '2025-01-31',
    });

    // Jan 2025 has 31 days; active days 16..31 inclusive = 16 days.
    // Full month = 120 / 12 = 10h; pro-rated = 10 * 16 / 31 = 5.161290... -> 5.1613
    expect(result.currentBalanceHours).toBe(5.1613);
    expect(result.currentBalanceHours).not.toBe(10);
    expect(result.ytdAccruedHours).toBe(5.1613);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.type).toBe('ACCRUAL');
    expect(result.entries[0]?.deltaHours).toBe(5.1613);

    const prorationAudit = result.auditTrail.find((a) => a.code === 'MID_PERIOD_PRORATION');
    expect(prorationAudit).toBeDefined();
    expect(prorationAudit?.details.activeDays).toBe(16);
    expect(prorationAudit?.details.totalPeriodDays).toBe(31);
  });

  it('2. FTE scaling: part-time (0.5 FTE) employee accrues half of the active tenure tier', () => {
    const employee: EmployeeProfile = {
      employeeId: 'emp-fte-half',
      hireDate: '2025-01-01',
      fteRatio: 0.5,
    };

    const result = evaluatePtoLedger({
      employee,
      policy: basePolicy(),
      events: [],
      asOfDate: '2025-03-31',
    });

    // Full-time monthly = 10h; 0.5 FTE = 5h/mo * 3 months = 15h
    expect(result.currentBalanceHours).toBe(15);
    expect(result.ytdAccruedHours).toBe(15);
    expect(result.entries).toHaveLength(3);
    expect(result.entries.every((e) => e.deltaHours === 5)).toBe(true);

    const fteAudits = result.auditTrail.filter((a) => a.code === 'FTE_SCALING');
    expect(fteAudits).toHaveLength(3);
    expect(fteAudits[0]?.details.fteRatio).toBe(0.5);
  });

  it('3. Tenure-tier cliff: crossing 36-month and 60-month anniversaries mid-year bumps accrual rate on exact effective period', () => {
    const employee: EmployeeProfile = {
      employeeId: 'emp-tenure-cliff',
      hireDate: '2022-06-15',
      fteRatio: 1.0,
    };

    const result = evaluatePtoLedger({
      employee,
      policy: basePolicy(),
      events: [],
      asOfDate: '2027-07-31',
    });

    const may2025 = result.entries.find((e) => e.date === '2025-05-31' && e.type === 'ACCRUAL');
    const jun2025 = result.entries.find((e) => e.date === '2025-06-30' && e.type === 'ACCRUAL');
    const may2027 = result.entries.find((e) => e.date === '2027-05-31' && e.type === 'ACCRUAL');
    const jun2027 = result.entries.find((e) => e.date === '2027-06-30' && e.type === 'ACCRUAL');

    // May 2025: 35 months -> 120/12 = 10h
    expect(may2025?.deltaHours).toBe(10);
    // June 2025: 36 months -> 160/12 = 13.3333h
    expect(jun2025?.deltaHours).toBe(13.3333);
    // May 2027: 59 months -> 160/12 = 13.3333h
    expect(may2027?.deltaHours).toBe(13.3333);
    // June 2027: 60 months -> 200/12 = 16.6667h
    expect(jun2027?.deltaHours).toBe(16.6667);

    const tierChanges = result.auditTrail.filter((a) => a.code === 'TENURE_TIER_CHANGE');
    expect(tierChanges).toHaveLength(2);
    expect(tierChanges[0]?.date).toBe('2025-06-30');
    expect(tierChanges[0]?.details.newAnnualHours).toBe(160);
    expect(tierChanges[1]?.date).toBe('2027-06-30');
    expect(tierChanges[1]?.details.newAnnualHours).toBe(200);
  });

  it('4. Probationary waiting period: usage blocked before waitingPeriodDays elapses and unlocks on exact vesting day', () => {
    const employee: EmployeeProfile = {
      employeeId: 'emp-probation-1',
      hireDate: '2025-01-01',
    };

    // 90 days after 2025-01-01 is 2025-04-01
    const policy = basePolicy({
      waitingPeriodDays: 90,
      waitingPeriodMode: 'PENDING_ACCRUAL',
    });

    // Check mid-probation: accruals held pending, usage blocked
    const midProbation = evaluatePtoLedger({
      employee,
      policy,
      events: [{ type: 'USAGE', date: '2025-03-15', hours: 8, note: 'Attempted PTO during probation' }],
      asOfDate: '2025-03-31',
    });

    expect(midProbation.currentBalanceHours).toBe(0);
    expect(midProbation.pendingVestingHours).toBe(30); // Jan + Feb + Mar = 30h pending
    expect(midProbation.ytdUsedHours).toBe(0);
    expect(
      midProbation.auditTrail.some((a) => a.code === 'WAITING_PERIOD_USAGE_BLOCKED'),
    ).toBe(true);

    // Check exact vesting day (2025-04-01): 30h unlocks, then 8h usage succeeds -> 22h
    const onVestingDay = evaluatePtoLedger({
      employee,
      policy,
      events: [
        { type: 'USAGE', date: '2025-03-15', hours: 8 },
        { type: 'USAGE', date: '2025-04-01', hours: 8, note: 'First vested PTO day' },
      ],
      asOfDate: '2025-04-01',
    });

    expect(onVestingDay.pendingVestingHours).toBe(0);
    expect(onVestingDay.currentBalanceHours).toBe(22);
    expect(onVestingDay.ytdUsedHours).toBe(8);

    const vestingEntry = onVestingDay.entries.find((e) => e.type === 'VESTING');
    expect(vestingEntry?.date).toBe('2025-04-01');
    expect(vestingEntry?.deltaHours).toBe(30);
    expect(onVestingDay.auditTrail.some((a) => a.code === 'VESTING_UNLOCKED')).toBe(true);
  });

  it('4b. Probationary waiting period with NO_ACCRUAL mode holds balance at 0 until vested', () => {
    const result = evaluatePtoLedger({
      employee: { employeeId: 'emp-probation-no-accrual', hireDate: '2025-01-01' },
      policy: basePolicy({ waitingPeriodDays: 90, waitingPeriodMode: 'NO_ACCRUAL' }),
      events: [],
      asOfDate: '2025-04-30',
    });

    // Jan, Feb, Mar skipped; only April (10h) accrues after vesting on 2025-04-01
    expect(result.currentBalanceHours).toBe(10);
    expect(result.pendingVestingHours).toBe(0);
    expect(
      result.auditTrail.filter((a) => a.code === 'WAITING_PERIOD_NO_ACCRUAL'),
    ).toHaveLength(3);
  });

  it('5. Carryover cap & expiration: year-end rollover caps at carryoverCapHours and logs explicit EXPIRATION entry', () => {
    const employee: EmployeeProfile = {
      employeeId: 'emp-carryover-1',
      hireDate: '2025-01-01',
    };

    const result = evaluatePtoLedger({
      employee,
      policy: basePolicy({
        resetBasis: 'CALENDAR_YEAR',
        carryoverCapHours: 40,
      }),
      events: [{ type: 'USAGE', date: '2025-07-10', hours: 20 }],
      asOfDate: '2026-01-01',
    });

    // Accrued 120h in 2025, used 20h -> 100h at year-end.
    // Carryover cap = 40h -> 60h expires explicitly on 2026-01-01.
    expect(result.currentBalanceHours).toBe(40);
    expect(result.ytdExpiredHours).toBe(60);
    expect(result.ytdAccruedHours).toBe(0);
    expect(result.ytdUsedHours).toBe(0);

    const expirationEntry = result.entries.find((e) => e.type === 'EXPIRATION');
    expect(expirationEntry).toBeDefined();
    expect(expirationEntry?.date).toBe('2026-01-01');
    expect(expirationEntry?.deltaHours).toBe(-60);
    expect(expirationEntry?.balanceAfterHours).toBe(40);

    const resetEntry = result.entries.find((e) => e.type === 'CARRYOVER_RESET');
    expect(resetEntry?.date).toBe('2026-01-01');
    expect(resetEntry?.balanceAfterHours).toBe(40);

    const expAudit = result.auditTrail.find((a) => a.code === 'CARRYOVER_CAP_EXPIRATION');
    expect(expAudit?.details.expiredHours).toBe(60);
  });

  it('6. Max balance ceiling: accrual clips cleanly at maxBalanceCapHours rather than over-crediting', () => {
    const result = evaluatePtoLedger({
      employee: { employeeId: 'emp-cap-1', hireDate: '2025-01-01' },
      policy: basePolicy({ maxBalanceCapHours: 25 }),
      events: [],
      asOfDate: '2025-04-30',
    });

    // 10h/month: Jan=10, Feb=20, Mar=+5 (clipped 5), Apr=+0 (clipped 10)
    expect(result.currentBalanceHours).toBe(25);
    expect(result.ytdAccruedHours).toBe(25);

    const deltas = result.entries.map((e) => e.deltaHours);
    expect(deltas).toEqual([10, 10, 5, 0]);

    const capAudits = result.auditTrail.filter((a) => a.code === 'MAX_BALANCE_CAP_CLIPPED');
    expect(capAudits).toHaveLength(2);
    expect(capAudits[0]?.details.clippedHours).toBe(5);
    expect(capAudits[1]?.details.clippedHours).toBe(10);
  });

  it('7. Overdraft guardrails: rejects excess usage when allowNegativeBalance is false, allows up to -maxOverdraftHours when true', () => {
    const employee: EmployeeProfile = {
      employeeId: 'emp-overdraft-1',
      hireDate: '2025-01-01',
    };

    // Case A: allowNegativeBalance = false
    const strictResult = evaluatePtoLedger({
      employee,
      policy: basePolicy({ allowNegativeBalance: false, maxOverdraftHours: 0 }),
      events: [{ type: 'USAGE', date: '2025-02-10', hours: 16 }],
      asOfDate: '2025-02-15',
    });

    // Only Jan accrued (10h) by 2025-02-10 -> 16h usage rejected
    expect(strictResult.currentBalanceHours).toBe(10);
    expect(strictResult.ytdUsedHours).toBe(0);
    expect(strictResult.entries.some((e) => e.type === 'USAGE')).toBe(false);
    expect(strictResult.auditTrail.some((a) => a.code === 'OVERDRAFT_REJECTED')).toBe(true);

    // Case B: allowNegativeBalance = true, maxOverdraftHours = 16
    const overdraftResult = evaluatePtoLedger({
      employee,
      policy: basePolicy({ allowNegativeBalance: true, maxOverdraftHours: 16 }),
      events: [
        { type: 'USAGE', date: '2025-02-10', hours: 24 }, // 10 - 24 = -14 (within -16) -> allowed
        { type: 'USAGE', date: '2025-02-12', hours: 4 },  // -14 - 4 = -18 (below -16) -> rejected
      ],
      asOfDate: '2025-02-15',
    });

    expect(overdraftResult.currentBalanceHours).toBe(-14);
    expect(overdraftResult.ytdUsedHours).toBe(24);
    expect(overdraftResult.auditTrail.some((a) => a.code === 'OVERDRAFT_ALLOWED')).toBe(true);
    expect(overdraftResult.auditTrail.some((a) => a.code === 'OVERDRAFT_REJECTED')).toBe(true);
  });

  it('8. Leap-year & anniversary edge case: hireDate = 2024-02-29 resets cleanly on non-leap years without throwing or drifting', () => {
    const employee: EmployeeProfile = {
      employeeId: 'emp-leap-1',
      hireDate: '2024-02-29',
    };

    const feb28Policy = basePolicy({
      resetBasis: 'HIRE_ANNIVERSARY',
      leapYearAnniversaryRule: 'FEB_28',
      carryoverCapHours: 40,
    });

    const feb28Result = evaluatePtoLedger({
      employee,
      policy: feb28Policy,
      events: [],
      asOfDate: '2028-03-01',
    });

    const feb28Resets = feb28Result.entries
      .filter((e) => e.type === 'CARRYOVER_RESET')
      .map((e) => e.date);
    expect(feb28Resets).toEqual(['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);

    const mar01Policy = basePolicy({
      resetBasis: 'HIRE_ANNIVERSARY',
      leapYearAnniversaryRule: 'MAR_01',
      carryoverCapHours: 40,
    });

    const mar01Result = evaluatePtoLedger({
      employee,
      policy: mar01Policy,
      events: [],
      asOfDate: '2028-03-01',
    });

    const mar01Resets = mar01Result.entries
      .filter((e) => e.type === 'CARRYOVER_RESET')
      .map((e) => e.date);
    expect(mar01Resets).toEqual(['2025-03-01', '2026-03-01', '2027-03-01', '2028-02-29']);

    expect(
      feb28Result.auditTrail.filter((a) => a.code === 'LEAP_YEAR_ANNIVERSARY_ADJUSTED'),
    ).toHaveLength(3);
  });

  it('9. Idempotency: identical inputs produce byte-for-byte identical ledgerId, balances, entries, and auditTrail', () => {
    const input: EvaluatePtoLedgerInput = {
      employee: {
        employeeId: 'emp-idempotent-1',
        hireDate: '2024-02-29',
        fteRatio: 0.75,
      },
      policy: basePolicy({
        resetBasis: 'HIRE_ANNIVERSARY',
        waitingPeriodDays: 30,
        carryoverCapHours: 40,
        maxBalanceCapHours: 160,
        allowNegativeBalance: true,
        maxOverdraftHours: 8,
      }),
      events: [
        { type: 'USAGE', date: '2024-03-10', hours: 8 },
        { type: 'USAGE', date: '2024-06-01', hours: 16 },
        { type: 'ADJUSTMENT', date: '2024-09-01', hours: 4, reason: 'Floating holiday grant' },
      ],
      asOfDate: '2025-03-31',
    };

    const run1 = evaluatePtoLedger(input);
    const run2 = evaluatePtoLedger(structuredClone(input));

    expect(run1.ledgerId).toBe(run2.ledgerId);
    expect(run1.ledgerId).toMatch(/^[a-f0-9]{64}$/);
    expect(run1.currentBalanceHours).toBe(run2.currentBalanceHours);
    expect(run1.pendingVestingHours).toBe(run2.pendingVestingHours);
    expect(run1.ytdAccruedHours).toBe(run2.ytdAccruedHours);
    expect(run1.ytdUsedHours).toBe(run2.ytdUsedHours);
    expect(run1.ytdExpiredHours).toBe(run2.ytdExpiredHours);
    expect(run1.entries).toEqual(run2.entries);
    expect(run1.auditTrail).toEqual(run2.auditTrail);
  });

  it('10. Additional accrual frequencies: HOURS_WORKED, SEMI_MONTHLY, and PER_PAY_PERIOD_BIWEEKLY', () => {
    // HOURS_WORKED: 120h/yr / 2080 = 0.0576923... * 80h = 4.6154h
    const hwResult = evaluatePtoLedger({
      employee: { employeeId: 'emp-hourly', hireDate: '2025-01-01' },
      policy: basePolicy({ accrualFrequency: 'HOURS_WORKED', standardAnnualHours: 2080 }),
      events: [{ type: 'ACCRUAL', date: '2025-01-14', hoursWorked: 80 }],
      asOfDate: '2025-01-31',
    });
    expect(hwResult.currentBalanceHours).toBe(4.6154);

    // SEMI_MONTHLY: 120h/yr / 24 = 5h per half-month -> 2 periods in Jan = 10h
    const smResult = evaluatePtoLedger({
      employee: { employeeId: 'emp-semi', hireDate: '2025-01-01' },
      policy: basePolicy({ accrualFrequency: 'SEMI_MONTHLY' }),
      events: [],
      asOfDate: '2025-01-31',
    });
    expect(smResult.currentBalanceHours).toBe(10);
    expect(smResult.entries).toHaveLength(2);

    // PER_PAY_PERIOD_BIWEEKLY: 120h/yr / 26 = 4.6154h per 14-day period -> 2 full periods by Jan 28
    const bwResult = evaluatePtoLedger({
      employee: { employeeId: 'emp-biweekly', hireDate: '2025-01-01' },
      policy: basePolicy({ accrualFrequency: 'PER_PAY_PERIOD_BIWEEKLY' }),
      events: [],
      asOfDate: '2025-01-28',
    });
    expect(bwResult.entries).toHaveLength(2);
    expect(bwResult.currentBalanceHours).toBe(9.2308);
  });

  it('11. Hours value object enforces 4-decimal internal precision and configurable rounding modes', () => {
    const raw = '1.23455';
    expect(Hours.from(raw, 'HALF_UP').toFixed(4)).toBe('1.2346');
    expect(Hours.from(raw, 'FLOOR').toFixed(4)).toBe('1.2345');
    expect(Hours.from('1.23445', 'HALF_EVEN').toFixed(4)).toBe('1.2344');
    expect(Hours.from('1.23451', 'CEIL').toFixed(4)).toBe('1.2346');
  });

  describe('12. Manual early VESTING event', () => {
    const employee: EmployeeProfile = { employeeId: 'emp-early-vest', hireDate: '2025-01-01' };

    it('ends the waiting period: usage is allowed and later accruals are not held pending', () => {
      const result = evaluatePtoLedger({
        employee,
        policy: basePolicy({ waitingPeriodDays: 90 }),
        events: [
          { type: 'USAGE', date: '2025-01-15', hours: 1 },
          { type: 'VESTING', date: '2025-02-01' },
          { type: 'USAGE', date: '2025-02-10', hours: 4 },
        ],
        asOfDate: '2025-04-30',
      });

      // Jan-Apr = 40h accrued, 4h used; the January request is still blocked
      expect(result.currentBalanceHours).toBe(36);
      expect(result.pendingVestingHours).toBe(0);
      expect(result.ytdUsedHours).toBe(4);
      expect(
        result.auditTrail.filter((a) => a.code === 'WAITING_PERIOD_USAGE_BLOCKED').map((a) => a.date),
      ).toEqual(['2025-01-15']);
      // The scheduled vesting on 2025-04-01 must not vest a second time
      expect(result.entries.filter((e) => e.type === 'VESTING').map((e) => e.date)).toEqual([
        '2025-02-01',
      ]);
    });

    it('starts accrual in NO_ACCRUAL mode', () => {
      const result = evaluatePtoLedger({
        employee,
        policy: basePolicy({ waitingPeriodDays: 90, waitingPeriodMode: 'NO_ACCRUAL' }),
        events: [{ type: 'VESTING', date: '2025-02-01' }],
        asOfDate: '2025-03-31',
      });
      expect(result.currentBalanceHours).toBe(20); // Feb + Mar
    });
  });

  describe('13. Duplicate event ids', () => {
    const evaluate = (events: EvaluatePtoLedgerInput['events'], asOfDate = '2025-12-31') =>
      evaluatePtoLedger({
        employee: { employeeId: 'emp-dup', hireDate: '2025-01-01' },
        policy: basePolicy(),
        events,
        asOfDate,
      });

    it('applies an identical repeated event once and audits the duplicate', () => {
      const result = evaluate([
        { id: 'req-1', type: 'USAGE', date: '2025-06-30', hours: 8 },
        { hours: 8, date: '2025-06-30', type: 'USAGE', id: 'req-1' },
      ]);
      expect(result.ytdUsedHours).toBe(8);
      expect(result.entries.filter((e) => e.type === 'USAGE')).toHaveLength(1);
      expect(
        result.auditTrail.filter((a) => a.code === 'DUPLICATE_EVENT_IGNORED').map((a) => a.details),
      ).toEqual([{ eventId: 'req-1', eventType: 'USAGE' }]);
    });

    it('rejects different events that share an id, regardless of asOfDate', () => {
      const events: EvaluatePtoLedgerInput['events'] = [
        { id: 'req-1', type: 'USAGE', date: '2025-06-30', hours: 8 },
        { id: 'req-1', type: 'USAGE', date: '2025-06-30', hours: 4 },
      ];
      expect(() => evaluate(events)).toThrow(/req-1/);
      expect(() => evaluate(events, '2025-01-31')).toThrow(RangeError);
    });

    it('keeps identical events that have no id', () => {
      const event = { type: 'USAGE', date: '2025-06-30', hours: 8 } as const;
      expect(evaluate([event, event]).ytdUsedHours).toBe(16);
    });
  });
});
