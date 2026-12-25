import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, EvaluatePtoLedgerInput, PtoPolicy, Rehire } from '../types.js';

// First employment: Jan 1 to Jun 30, 2025 = 60h
function evaluate({
  rehires = [{ rehireDate: '2025-09-01' }],
  employee,
  policy,
  ...input
}: {
  rehires?: Rehire[];
  employee?: Partial<EmployeeProfile>;
  policy?: Partial<PtoPolicy>;
} & Partial<Omit<EvaluatePtoLedgerInput, 'employee' | 'policy'>> = {}) {
  const result = evaluatePtoLedger({
    employee: {
      employeeId: 'emp-rehire',
      hireDate: '2025-01-01',
      terminationDate: '2025-06-30',
      rehires,
      ...employee,
    },
    policy: {
      accrualFrequency: 'MONTHLY',
      resetBasis: 'CALENDAR_YEAR',
      waitingPeriodDays: 0,
      tenureTiers: [{ minMonths: 0, annualHours: 120 }],
      allowNegativeBalance: false,
      maxOverdraftHours: 0,
      terminationBalanceAction: 'PAY_OUT',
      ...policy,
    },
    events: [],
    asOfDate: '2025-10-31',
    ...input,
  });
  const dates = (type: string) => result.entries.filter((e) => e.type === type).map((e) => e.date);
  const audits = (code: string) => result.auditTrail.filter((a) => a.code === code);
  return { result, dates, audits };
}

describe('Rehire', () => {
  it('accrues nothing between employments and starts from what is left on the ledger', () => {
    const { result, dates } = evaluate();
    expect(dates('ACCRUAL').slice(-3)).toEqual(['2025-06-30', '2025-09-30', '2025-10-31']);
    expect(dates('PAYOUT')).toEqual(['2025-06-30']);
    expect(dates('REHIRE')).toEqual(['2025-09-01']);
    expect(result.currentBalanceHours).toBe(20);
    expect(result.ytdAccruedHours).toBe(80);
  });

  it('prorates the first period from the rehire date', () => {
    const { result } = evaluate({ rehires: [{ rehireDate: '2025-10-16' }] });
    expect(result.currentBalanceHours).toBe(5.1613); // 10 x 16/31
  });

  it('sets the balance to openingBalanceHours, whatever was left', () => {
    const rehires = [{ rehireDate: '2025-09-01', openingBalanceHours: 25 }];
    for (const terminationBalanceAction of ['PAY_OUT', 'RETAIN'] as const) {
      const { result } = evaluate({
        rehires,
        policy: { terminationBalanceAction },
        asOfDate: '2025-09-01',
      });
      expect(result.currentBalanceHours).toBe(25);
      const rehire = result.entries.at(-1);
      expect(rehire).toMatchObject({ type: 'REHIRE', balanceAfterHours: 25 });
      expect(rehire?.deltaHours).toBe(terminationBalanceAction === 'PAY_OUT' ? 25 : -35);
    }
  });

  it('keeps a retained balance when no opening balance is given', () => {
    const { result } = evaluate({ policy: { terminationBalanceAction: 'RETAIN' } });
    expect(result.currentBalanceHours).toBe(80);
  });

  it('is not applied before the rehire date', () => {
    const { result, dates } = evaluate({ asOfDate: '2025-08-31' });
    expect(result.currentBalanceHours).toBe(0);
    expect(dates('REHIRE')).toEqual([]);
  });

  it('ignores events between employments and accepts them after the rehire', () => {
    const { result, audits } = evaluate({
      events: ['2025-07-15', '2025-09-30'].map((date) => ({ type: 'USAGE' as const, date, hours: 4 })),
    });
    expect(result.ytdUsedHours).toBe(4);
    expect(audits('POST_TERMINATION_EVENT_IGNORED').map((a) => [a.date, a.details.terminationDate])).toEqual([
      ['2025-07-15', '2025-06-30'],
    ]);
  });

  describe('tenure', () => {
    const policy = {
      tenureTiers: [
        { minMonths: 0, annualHours: 120 },
        { minMonths: 6, annualHours: 240 },
      ],
    };
    const october = (rehires: Rehire[], extra: Partial<EmployeeProfile> = {}, more = {}) =>
      evaluate({ rehires, employee: extra, policy: { ...policy, ...more } }).result.entries.at(-1)
        ?.deltaHours;

    it('restarts at the rehire date by default', () => {
      expect(october([{ rehireDate: '2025-09-01' }])).toBe(10);
    });

    it('counts from tenureStartDate when given', () => {
      expect(october([{ rehireDate: '2025-09-01', tenureStartDate: '2025-01-01' }])).toBe(20);
    });

    it('ignores leave taken before tenureStartDate when leave is excluded', () => {
      const statusChanges: EmployeeProfile['statusChanges'] = [
        { effectiveDate: '2025-02-01', status: 'UNPAID_LEAVE' },
        { effectiveDate: '2025-03-01', status: 'ACTIVE' },
      ];
      const more = { excludeUnpaidLeaveFromTenure: true };
      const from = (tenureStartDate: string) =>
        october([{ rehireDate: '2025-09-01', tenureStartDate }], { statusChanges }, more);
      expect(from('2025-04-30')).toBe(20); // 6 months on Oct 30
      expect(from('2025-04-15')).toBe(20);
    });
  });

  it('starts a new waiting period from the policy in force at rehire, and lapses old pending hours', () => {
    const { result, dates, audits } = evaluate({
      policy: { waitingPeriodDays: 365 },
      policyChanges: [
        {
          effectiveDate: '2025-08-01',
          policy: {
            accrualFrequency: 'MONTHLY',
            resetBasis: 'CALENDAR_YEAR',
            waitingPeriodDays: 45,
            tenureTiers: [{ minMonths: 0, annualHours: 120 }],
            allowNegativeBalance: false,
            maxOverdraftHours: 0,
          },
        },
      ],
      events: [{ type: 'USAGE', date: '2025-10-01', hours: 4 }],
    });
    expect(audits('REHIRED')[0]?.details).toMatchObject({ lapsedPendingHours: 60 });
    expect(audits('WAITING_PERIOD_USAGE_BLOCKED').map((a) => a.date)).toEqual(['2025-10-01']);
    expect(dates('VESTING')).toEqual(['2025-10-16']);
    expect(result.currentBalanceHours).toBe(20);
    expect(result.pendingVestingHours).toBe(0);
  });

  it('waives the new waiting period with a VESTING event on the rehire date', () => {
    const { result } = evaluate({
      policy: { waitingPeriodDays: 90 },
      events: [{ type: 'VESTING', date: '2025-09-01' }],
    });
    expect(result.currentBalanceHours).toBe(20);
    expect(result.pendingVestingHours).toBe(0);
  });

  it('starts new year-to-date totals when the policy year changed while away', () => {
    const { result, dates } = evaluate({
      rehires: [{ rehireDate: '2026-02-01', openingBalanceHours: 60 }],
      policy: { carryoverCapHours: 10 },
      asOfDate: '2026-02-28',
    });
    expect(result.ytdAccruedHours).toBe(10);
    expect(result.currentBalanceHours).toBe(70);
    expect(dates('CARRYOVER_RESET')).toEqual([]);
  });

  it('runs anniversary resets on the tenure start date', () => {
    const resets = (rehire: Rehire) =>
      evaluate({
        rehires: [rehire],
        policy: { resetBasis: 'HIRE_ANNIVERSARY' },
        asOfDate: '2026-12-31',
      }).dates('CARRYOVER_RESET');
    expect(resets({ rehireDate: '2025-09-01' })).toEqual(['2026-09-01']);
    expect(resets({ rehireDate: '2025-09-01', tenureStartDate: '2025-03-01' })).toEqual(['2026-03-01']);
  });

  it('returns from an unpaid leave that was open at termination', () => {
    const open = { effectiveDate: '2025-06-01', status: 'UNPAID_LEAVE' } as const;
    expect(evaluate({ employee: { statusChanges: [open] } }).result.currentBalanceHours).toBe(20);

    // A later leave is not swallowed by the earlier one
    const second = { effectiveDate: '2025-10-01', status: 'UNPAID_LEAVE' } as const;
    expect(
      evaluate({ employee: { statusChanges: [open, second] } }).result.currentBalanceHours,
    ).toBe(10);
  });

  it('supports being terminated and rehired more than once', () => {
    const { result, dates } = evaluate({
      rehires: [
        { rehireDate: '2025-08-01', terminationDate: '2025-08-31' },
        { rehireDate: '2025-10-01' },
      ],
    });
    expect(dates('PAYOUT')).toEqual(['2025-06-30', '2025-08-31']);
    expect(result.currentBalanceHours).toBe(10);
  });

  it.each<[string, Partial<EmployeeProfile>, RegExp]>([
    ['without a termination', { terminationDate: undefined }, /terminationDate/],
    ['on the termination date', { rehires: [{ rehireDate: '2025-06-30' }] }, /after/],
    [
      'after an open-ended rehire',
      { rehires: [{ rehireDate: '2025-08-01' }, { rehireDate: '2025-10-01' }] },
      /terminationDate/,
    ],
    [
      'that ends before it starts',
      { rehires: [{ rehireDate: '2025-08-01', terminationDate: '2025-07-31' }] },
      /cannot precede/,
    ],
    [
      'with tenure starting later',
      { rehires: [{ rehireDate: '2025-08-01', tenureStartDate: '2025-08-02' }] },
      /tenureStartDate/,
    ],
  ])('rejects a rehire %s', (_name, employee, message) => {
    expect(() => evaluate({ employee })).toThrow(RangeError);
    expect(() => evaluate({ employee })).toThrow(message);
  });
});
