import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

// 1h per day of the year, so terminating on day 100 leaves 265 unearned
const BASE_POLICY: PtoPolicy = {
  accrualFrequency: 'ANNUAL_GRANT',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [{ minMonths: 0, annualHours: 365 }],
  terminationBalanceAction: 'PAY_OUT',
  payOutEarnedGrantOnly: true,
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
    employee: {
      employeeId: 'emp-grant',
      hireDate: '2025-01-01',
      terminationDate: '2025-04-10', // day 100
      ...employee,
    },
    policy: { ...BASE_POLICY, ...policy },
    events: [],
    asOfDate: '2025-12-31',
    ...input,
  });
  const settled = result.entries
    .filter((entry) => entry.type === 'PAYOUT' || entry.ruleId === 'UNEARNED_GRANT_REMOVED')
    .map((entry) => [entry.type, entry.date, entry.deltaHours]);
  return { result, settled };
}

const use = (date: string, hours: number) => ({ type: 'USAGE' as const, date, hours });

describe('payOutEarnedGrantOnly', () => {
  it('is off by default, so the whole balance is paid out', () => {
    expect(evaluate({ policy: { payOutEarnedGrantOnly: undefined } }).settled).toEqual([
      ['PAYOUT', '2025-04-10', -365],
    ]);
  });

  it('removes the unearned share, then pays out the rest', () => {
    const { result, settled } = evaluate();
    expect(settled).toEqual([
      ['EXPIRATION', '2025-04-10', -265],
      ['PAYOUT', '2025-04-10', -100],
    ]);
    expect(result.currentBalanceHours).toBe(0);
    expect(result.ytdExpiredHours).toBe(265);
    expect(result.auditTrail.find((a) => a.code === 'UNEARNED_GRANT_REMOVED')?.details).toEqual({
      grantHours: 365,
      earnedDays: 100,
      grantDays: 365,
      unearnedHours: 265,
      removedHours: 265,
    });
  });

  it('takes used hours out of the earned share and never goes below zero', () => {
    expect(evaluate({ events: [use('2025-02-01', 30)] }).settled).toEqual([
      ['EXPIRATION', '2025-04-10', -265],
      ['PAYOUT', '2025-04-10', -70],
    ]);
    const overused = evaluate({ events: [use('2025-02-01', 150)] });
    expect(overused.settled).toEqual([['EXPIRATION', '2025-04-10', -215]]);
    expect(overused.result.currentBalanceHours).toBe(0);
  });

  it('pays out carried hours in full', () => {
    const { settled } = evaluate({
      employee: { terminationDate: '2026-04-10' },
      policy: { carryoverCapHours: 40 },
      asOfDate: '2026-04-10',
    });
    expect(settled).toEqual([
      ['EXPIRATION', '2026-04-10', -265],
      ['PAYOUT', '2026-04-10', -140],
    ]);
  });

  it('measures a prorated first grant from the grant date', () => {
    const { settled } = evaluate({
      employee: { hireDate: '2025-07-01', terminationDate: '2025-07-10' },
    });
    expect(settled).toEqual([
      ['EXPIRATION', '2025-07-10', -174],
      ['PAYOUT', '2025-07-10', -10],
    ]);
  });

  it('pays everything on the last day of the policy year', () => {
    const { settled } = evaluate({ employee: { terminationDate: '2025-12-31' } });
    expect(settled).toEqual([['PAYOUT', '2025-12-31', -365]]);
  });

  it('bases the share on the hours credited when a cap clipped the grant', () => {
    const { settled } = evaluate({ policy: { maxBalanceCapHours: 73 } });
    expect(settled).toEqual([
      ['EXPIRATION', '2025-04-10', -53],
      ['PAYOUT', '2025-04-10', -20],
    ]);
  });

  it('ignores a grant that is still pending in the waiting period', () => {
    const { result, settled } = evaluate({
      policy: { waitingPeriodDays: 180 },
      events: [{ type: 'ADJUSTMENT', date: '2025-02-01', hours: 8 }],
    });
    expect(settled).toEqual([['PAYOUT', '2025-04-10', -8]]);
    expect(result.pendingVestingHours).toBe(365);
  });

  it('covers a grant from an earlier policy when the policy at termination has the setting', () => {
    const { settled } = evaluate({
      policy: { payOutEarnedGrantOnly: false },
      policyChanges: [
        { effectiveDate: '2025-03-01', policy: { ...BASE_POLICY, accrualFrequency: 'MONTHLY' } },
      ],
    });
    expect(settled).toEqual([
      ['EXPIRATION', '2025-04-10', -265],
      ['PAYOUT', '2025-04-10', -100],
    ]);
  });

  it('settles each employment on its own grant', () => {
    const { settled } = evaluate({
      employee: { rehires: [{ rehireDate: '2025-07-01', terminationDate: '2025-07-10' }] },
    });
    expect(settled.slice(2)).toEqual([
      ['EXPIRATION', '2025-07-10', -174],
      ['PAYOUT', '2025-07-10', -10],
    ]);
  });

  it('has no effect on retained balances or other accrual frequencies', () => {
    const retained = evaluate({ policy: { terminationBalanceAction: 'RETAIN' } });
    expect(retained.settled).toEqual([]);
    expect(retained.result.currentBalanceHours).toBe(365);
    const { settled } = evaluate({ policy: { accrualFrequency: 'MONTHLY' } });
    expect(settled.map(([type]) => type)).toEqual(['PAYOUT']);
  });
});
