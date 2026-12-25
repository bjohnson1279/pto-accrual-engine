import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

const policy = (overrides: Partial<PtoPolicy> = {}): PtoPolicy => ({
  accrualFrequency: 'MONTHLY',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [{ minMonths: 0, annualHours: 120 }],
  allowNegativeBalance: false,
  maxOverdraftHours: 0,
  ...overrides,
});

// 50h by May 31, plus 10h x 15/30 for June
function terminate(overrides: Partial<PtoPolicy>, input: Partial<EvaluatePtoLedgerInput> = {}) {
  return evaluatePtoLedger({
    employee: { employeeId: 'emp-term', hireDate: '2025-01-01', terminationDate: '2025-06-15' },
    policy: policy(overrides),
    events: [],
    asOfDate: '2025-12-31',
    ...input,
  });
}

describe('Balance at termination', () => {
  it('is kept by default', () => {
    const result = terminate({});
    expect(result.currentBalanceHours).toBe(55);
    expect(result.entries.at(-1)?.type).toBe('ACCRUAL');
  });

  it('is paid out in full after the final accrual and same-day usage', () => {
    const result = terminate(
      { terminationBalanceAction: 'PAY_OUT' },
      { events: [{ type: 'USAGE', date: '2025-06-15', hours: 8 }] },
    );
    expect(result.currentBalanceHours).toBe(0);
    expect(result.entries.at(-1)).toMatchObject({
      date: '2025-06-15',
      type: 'PAYOUT',
      deltaHours: -47,
      balanceAfterHours: 0,
      ruleId: 'TERMINATION_PAYOUT',
    });
    expect(result.ytdUsedHours).toBe(8);
    expect(result.ytdExpiredHours).toBe(0);
    expect(result.auditTrail.at(-1)).toMatchObject({
      code: 'TERMINATION_BALANCE_SETTLED',
      details: { action: 'PAY_OUT', settledHours: 47 },
    });
  });

  it('is expired when the policy forfeits it', () => {
    const result = terminate({ terminationBalanceAction: 'FORFEIT' });
    expect(result.currentBalanceHours).toBe(0);
    expect(result.ytdExpiredHours).toBe(55);
    expect(result.entries.at(-1)).toMatchObject({
      type: 'EXPIRATION',
      deltaHours: -55,
      ruleId: 'TERMINATION_FORFEITURE',
    });
  });

  it('is not settled before the termination date', () => {
    const result = terminate({ terminationBalanceAction: 'PAY_OUT' }, { asOfDate: '2025-06-14' });
    expect(result.currentBalanceHours).toBe(50);
  });

  it('follows the policy in force on the termination date', () => {
    const result = terminate(
      { terminationBalanceAction: 'FORFEIT' },
      {
        policyChanges: [
          { effectiveDate: '2025-06-01', policy: policy({ terminationBalanceAction: 'PAY_OUT' }) },
        ],
      },
    );
    expect(result.entries.at(-1)).toMatchObject({ type: 'PAYOUT', deltaHours: -55 });
  });

  it('leaves a negative balance on the ledger', () => {
    const result = terminate(
      { terminationBalanceAction: 'PAY_OUT', allowNegativeBalance: true, maxOverdraftHours: 40 },
      { events: [{ type: 'USAGE', date: '2025-06-10', hours: 60 }] },
    );
    expect(result.currentBalanceHours).toBe(-5);
    expect(result.entries.some((e) => e.type === 'PAYOUT')).toBe(false);
  });

  it('does not pay out hours still in the waiting period, and reports them as pending', () => {
    const result = terminate({ terminationBalanceAction: 'PAY_OUT', waitingPeriodDays: 365 });
    expect(result.entries.some((e) => e.type === 'PAYOUT')).toBe(false);
    expect(result.pendingVestingHours).toBe(55);
  });
});
