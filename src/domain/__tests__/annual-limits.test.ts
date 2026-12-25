import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

// 1 hour per 30 worked
const BASE_POLICY: PtoPolicy = {
  accrualFrequency: 'HOURS_WORKED',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [{ minMonths: 0, annualHours: 1 }],
  standardAnnualHours: 30,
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
    employee: { employeeId: 'emp-sick', hireDate: '2025-01-01', ...employee },
    policy: { ...BASE_POLICY, ...policy },
    events: [],
    asOfDate: '2025-12-31',
    ...input,
  });
  const audits = (code: string) => result.auditTrail.filter((a) => a.code === code);
  return { result, audits };
}

const work = (date: string, hoursWorked: number) => ({ type: 'ACCRUAL' as const, date, hoursWorked });
const use = (date: string, hours: number) => ({ type: 'USAGE' as const, date, hours });

describe('maxAnnualAccrualHours', () => {
  const policy = { maxAnnualAccrualHours: 40 };

  it('stops accrual at the cap, even after hours are used, until the next policy year', () => {
    const events = [
      work('2025-03-31', 900), // 30h
      use('2025-04-01', 20),
      work('2025-06-30', 600), // 20h, 10h fits
      work('2025-09-30', 600), // nothing fits
      work('2026-01-31', 150), // 5h
    ];
    const { result, audits } = evaluate({ policy, events });
    expect(result.ytdAccruedHours).toBe(40);
    expect(result.currentBalanceHours).toBe(20);
    expect(audits('ANNUAL_ACCRUAL_CAP_CLIPPED').map((a) => a.details)).toEqual([
      { intendedHours: 20, creditedHours: 10, clippedHours: 10, maxAnnualAccrualHours: 40 },
      { intendedHours: 20, creditedHours: 0, clippedHours: 20, maxAnnualAccrualHours: 40 },
    ]);
    expect(result.entries.at(-1)).toMatchObject({
      deltaHours: 0,
      ruleId: 'MAX_ANNUAL_ACCRUAL_APPLIED',
    });

    const nextYear = evaluate({ policy, events, asOfDate: '2026-01-31' }).result;
    expect(nextYear.ytdAccruedHours).toBe(5);
    expect(nextYear.currentBalanceHours).toBe(25);
  });

  it('applies to scheduled accrual and grants, but not to adjustments', () => {
    const { result } = evaluate({
      policy: {
        ...policy,
        accrualFrequency: 'ANNUAL_GRANT',
        tenureTiers: [{ minMonths: 0, annualHours: 56 }],
      },
      events: [{ type: 'ADJUSTMENT', date: '2025-02-01', hours: 8 }],
    });
    expect(result.currentBalanceHours).toBe(48);
  });

  it('counts hours held during a waiting period once', () => {
    const { result } = evaluate({
      policy: { ...policy, waitingPeriodDays: 90 },
      events: [work('2025-02-28', 1500), work('2025-05-31', 300)],
    });
    expect(result.currentBalanceHours).toBe(40);
    expect(result.ytdAccruedHours).toBe(40);
  });

  it('does not count hours lost to the balance cap', () => {
    const { result } = evaluate({
      policy: { ...policy, maxBalanceCapHours: 25 },
      events: [work('2025-03-31', 900), use('2025-04-01', 20), work('2025-04-30', 600)],
    });
    expect(result.ytdAccruedHours).toBe(40); // 25h, then 15h of 20h
    expect(result.currentBalanceHours).toBe(20);
  });
});

describe('maxAnnualUsageHours', () => {
  const policy = { maxAnnualUsageHours: 40 };
  const earned = work('2025-01-01', 2400); // 80h

  it('rejects usage over the cap and reports what is left, until the next policy year', () => {
    const events = [
      earned,
      use('2025-02-01', 36),
      use('2025-03-01', 8),
      use('2025-04-01', 4),
      use('2026-01-01', 8),
    ];
    const { result, audits } = evaluate({ policy, events });
    expect(result.ytdUsedHours).toBe(40);
    expect(result.currentBalanceHours).toBe(40);
    expect(audits('ANNUAL_USAGE_CAP_REJECTED').map((a) => [a.date, a.details])).toEqual([
      [
        '2025-03-01',
        { requestedHours: 8, usedHours: 36, remainingHours: 4, maxAnnualUsageHours: 40 },
      ],
    ]);
    expect(evaluate({ policy, events, asOfDate: '2026-01-01' }).result.currentBalanceHours).toBe(32);
  });

  it('continues the same year after a rehire', () => {
    const { result, audits } = evaluate({
      employee: { terminationDate: '2025-05-31', rehires: [{ rehireDate: '2025-08-01' }] },
      policy,
      events: [earned, use('2025-02-01', 36), use('2025-09-01', 8)],
    });
    expect(audits('ANNUAL_USAGE_CAP_REJECTED')).toHaveLength(1);
    expect(result.currentBalanceHours).toBe(44);
  });

  it('reports no hours left when a policy change lowers the cap below what was used', () => {
    const { audits } = evaluate({
      policy,
      policyChanges: [
        { effectiveDate: '2025-06-01', policy: { ...BASE_POLICY, maxAnnualUsageHours: 24 } },
      ],
      events: [earned, use('2025-02-01', 36), use('2025-07-01', 1)],
    });
    expect(audits('ANNUAL_USAGE_CAP_REJECTED')[0]?.details).toMatchObject({ remainingHours: 0 });
  });
});

describe('Annual limits', () => {
  it('rejects negative limits', () => {
    expect(() => evaluate({ policy: { maxAnnualAccrualHours: -1 } })).toThrow(
      /maxAnnualAccrualHours/,
    );
    expect(() => evaluate({ policy: { maxAnnualUsageHours: -1 } })).toThrow(/maxAnnualUsageHours/);
  });
});
