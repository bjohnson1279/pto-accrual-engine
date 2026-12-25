import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

const BASE_POLICY: PtoPolicy = {
  accrualFrequency: 'ANNUAL_GRANT',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [{ minMonths: 0, annualHours: 120 }],
  allowNegativeBalance: false,
  maxOverdraftHours: 0,
};

function evaluate({
  employee,
  policy,
  ...input
}: {
  employee?: Partial<EmployeeProfile>;
  policy?: Partial<PtoPolicy>;
} & Partial<Omit<EvaluatePtoLedgerInput, 'employee' | 'policy'>> = {}) {
  const result = evaluatePtoLedger({
    employee: { employeeId: 'emp-freq', hireDate: '2025-01-01', ...employee },
    policy: { ...BASE_POLICY, ...policy },
    events: [],
    asOfDate: '2025-12-31',
    ...input,
  });
  const accruals = result.entries
    .filter((entry) => entry.type === 'ACCRUAL')
    .map((entry) => [entry.date, entry.deltaHours]);
  return { result, accruals };
}

describe('Weekly accrual', () => {
  const weekly: Partial<PtoPolicy> = {
    accrualFrequency: 'WEEKLY',
    tenureTiers: [{ minMonths: 0, annualHours: 104 }],
  };

  it('accrues 1/52 of the annual hours every 7 days from weeklyAnchorDate', () => {
    const { accruals } = evaluate({
      employee: { hireDate: '2025-01-06' },
      policy: { ...weekly, weeklyAnchorDate: '2025-01-06' },
      asOfDate: '2025-01-20',
    });
    expect(accruals).toEqual([
      ['2025-01-12', 2],
      ['2025-01-19', 2],
    ]);
  });

  it('prorates the first week and anchors to January 1 of the hire year by default', () => {
    const { accruals } = evaluate({
      employee: { hireDate: '2025-01-12' }, // last 3 days of Jan 8..14
      policy: weekly,
      asOfDate: '2025-01-21',
    });
    expect(accruals).toEqual([
      ['2025-01-14', 0.8571],
      ['2025-01-21', 2],
    ]);
  });
});

describe('Quarterly accrual', () => {
  it('accrues a quarter of the annual hours at each calendar quarter end, prorated at hire', () => {
    const { accruals } = evaluate({
      employee: { hireDate: '2025-02-15' }, // 45 of 90 days
      policy: { accrualFrequency: 'QUARTERLY' },
    });
    expect(accruals).toEqual([
      ['2025-03-31', 15],
      ['2025-06-30', 30],
      ['2025-09-30', 30],
      ['2025-12-31', 30],
    ]);
  });
});

describe('Annual grant', () => {
  it('credits the whole year on the first day, so it can be used that day', () => {
    const { result, accruals } = evaluate({
      events: [{ type: 'USAGE', date: '2025-01-01', hours: 40 }],
      asOfDate: '2025-01-01',
    });
    expect(accruals).toEqual([['2025-01-01', 120]]);
    expect(result.currentBalanceHours).toBe(80);
  });

  it('prorates the first calendar-year grant by the days left in the year', () => {
    const { result, accruals } = evaluate({
      employee: { hireDate: '2025-07-01' }, // 184 of 365 days
      asOfDate: '2026-01-01',
    });
    expect(accruals).toEqual([
      ['2025-07-01', 60.4932],
      ['2026-01-01', 120],
    ]);
    expect(result.auditTrail.filter((a) => a.code === 'MID_PERIOD_PRORATION')).toHaveLength(1);
  });

  it('grants after the carryover reset, so a zero carryover cap leaves only the new grant', () => {
    const { result } = evaluate({
      policy: { carryoverCapHours: 0 },
      asOfDate: '2026-01-01',
    });
    expect(result.currentBalanceHours).toBe(120);
    expect(result.ytdAccruedHours).toBe(120);
    expect(result.ytdExpiredHours).toBe(120);
  });

  it('grants full years on hire anniversaries, at the tier reached that day', () => {
    const { accruals } = evaluate({
      employee: { hireDate: '2024-02-29' },
      policy: {
        resetBasis: 'HIRE_ANNIVERSARY',
        leapYearAnniversaryRule: 'MAR_01',
        prorateTenureChanges: true,
        tenureTiers: [
          { minMonths: 0, annualHours: 120 },
          { minMonths: 12, annualHours: 160 },
        ],
      },
      asOfDate: '2026-02-28',
    });
    expect(accruals).toEqual([
      ['2024-02-29', 120],
      ['2025-03-01', 160],
    ]);
  });

  it('uses the FTE ratio on the grant date and leaves the grant alone after that', () => {
    const { accruals } = evaluate({
      employee: { fteRatio: 0.5, fteChanges: [{ effectiveDate: '2025-07-01', fteRatio: 1 }] },
      asOfDate: '2026-01-01',
    });
    expect(accruals).toEqual([
      ['2025-01-01', 60],
      ['2026-01-01', 120],
    ]);
  });

  it('delays a grant that falls during unpaid leave until the return, prorated from then', () => {
    const statusChanges = [
      { effectiveDate: '2025-11-01', status: 'UNPAID_LEAVE' as const },
      { effectiveDate: '2026-07-01', status: 'ACTIVE' as const },
    ];
    expect(evaluate({ employee: { statusChanges }, asOfDate: '2026-06-30' }).accruals).toEqual([
      ['2025-01-01', 120],
    ]);
    expect(evaluate({ employee: { statusChanges }, asOfDate: '2026-07-01' }).accruals).toEqual([
      ['2025-01-01', 120],
      ['2026-07-01', 60.4932],
    ]);
  });

  it('holds the grant as pending during a waiting period', () => {
    const { result } = evaluate({ policy: { waitingPeriodDays: 90 }, asOfDate: '2025-03-31' });
    expect(result.pendingVestingHours).toBe(120);
    expect(
      evaluate({ policy: { waitingPeriodDays: 90 }, asOfDate: '2025-04-01' }).result
        .currentBalanceHours,
    ).toBe(120);
  });

  it('delays the grant to the end of a NO_ACCRUAL waiting period, or an earlier VESTING event', () => {
    const policy = { waitingPeriodDays: 181, waitingPeriodMode: 'NO_ACCRUAL' as const };
    expect(evaluate({ policy }).accruals).toEqual([['2025-07-01', 60.4932]]);
    expect(
      evaluate({ policy, events: [{ type: 'VESTING', date: '2025-01-01' }] }).accruals,
    ).toEqual([['2025-01-01', 120]]);
  });

  it('accrues nothing more in a year that a grant already covers when the policy changes', () => {
    const changeTo = (policy: Partial<PtoPolicy>) =>
      evaluate({
        policyChanges: [{ effectiveDate: '2025-07-01', policy: { ...BASE_POLICY, ...policy } }],
        asOfDate: '2026-01-31',
      }).accruals;
    expect(changeTo({ tenureTiers: [{ minMonths: 0, annualHours: 160 }] })).toEqual([
      ['2025-01-01', 120],
      ['2026-01-01', 160],
    ]);
    expect(changeTo({ accrualFrequency: 'MONTHLY' })).toEqual([
      ['2025-01-01', 120],
      ['2026-01-31', 10],
    ]);
  });

  it('grants the rest of the year when a policy change introduces grants', () => {
    const { accruals } = evaluate({
      policy: { accrualFrequency: 'QUARTERLY' },
      policyChanges: [{ effectiveDate: '2025-07-01', policy: BASE_POLICY }],
    });
    expect(accruals).toEqual([
      ['2025-03-31', 30],
      ['2025-06-30', 30],
      ['2025-07-01', 60.4932],
    ]);
  });

  it('settles the whole remaining grant at termination and grants again at rehire', () => {
    const { result, accruals } = evaluate({
      employee: { terminationDate: '2025-03-31', rehires: [{ rehireDate: '2025-07-01' }] },
      policy: { terminationBalanceAction: 'PAY_OUT' },
    });
    expect(result.entries.find((entry) => entry.type === 'PAYOUT')?.deltaHours).toBe(-120);
    expect(accruals).toEqual([
      ['2025-01-01', 120],
      ['2025-07-01', 60.4932],
    ]);
  });
});
