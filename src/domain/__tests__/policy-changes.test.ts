import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

function policy(overrides: Partial<PtoPolicy> = {}): PtoPolicy {
  return {
    policyId: 'old',
    accrualFrequency: 'MONTHLY',
    resetBasis: 'CALENDAR_YEAR',
    waitingPeriodDays: 0,
    tenureTiers: [{ minMonths: 0, annualHours: 120 }],
    allowNegativeBalance: false,
    maxOverdraftHours: 0,
    ...overrides,
  };
}

function evaluate(input: Partial<EvaluatePtoLedgerInput>) {
  return evaluatePtoLedger({
    employee: { employeeId: 'emp-pol', hireDate: '2025-01-01' },
    policy: policy(),
    events: [],
    asOfDate: '2025-12-31',
    ...input,
  });
}

const accruals = (result: ReturnType<typeof evaluate>) =>
  result.entries.filter((e) => e.type === 'ACCRUAL').map((e) => [e.date, e.deltaHours]);

const annualHours = (hours: number) => ({ tenureTiers: [{ minMonths: 0, annualHours: hours }] });

describe('Dated policy changes', () => {
  it('keeps accruals before the change on the old policy and audits the change', () => {
    const result = evaluate({
      policyChanges: [
        { effectiveDate: '2025-07-01', policy: policy({ policyId: 'new', ...annualHours(240) }) },
      ],
    });
    expect(result.ytdAccruedHours).toBe(180); // 6 x 10h + 6 x 20h
    expect(result.entries).toHaveLength(12);
    expect(result.policyId).toBe('new');
    expect(result.auditTrail.filter((a) => a.code === 'POLICY_CHANGED')).toMatchObject([
      { date: '2025-07-01', details: { previousPolicyId: 'old', newPolicyId: 'new' } },
    ]);
    // A better rate from a new policy is not a tenure upgrade
    expect(result.auditTrail.some((a) => a.code === 'TENURE_TIER_CHANGE')).toBe(false);
  });

  it('ignores a change after asOfDate', () => {
    const result = evaluate({
      policyChanges: [{ effectiveDate: '2025-07-01', policy: policy({ policyId: 'new' }) }],
      asOfDate: '2025-06-30',
    });
    expect(result.policyId).toBe('old');
    expect(result.currentBalanceHours).toBe(60);
    expect(result.auditTrail).toEqual([]);
  });

  it('closes the old period the day before a mid-period change and prorates both sides', () => {
    const result = evaluate({
      policyChanges: [{ effectiveDate: '2025-01-16', policy: policy(annualHours(240)) }],
      asOfDate: '2025-01-31',
    });
    expect(accruals(result)).toEqual([
      ['2025-01-15', 4.8387], // 10 x 15/31
      ['2025-01-31', 10.3226], // 20 x 16/31
    ]);
  });

  it('switches accrual frequency', () => {
    const result = evaluate({
      policyChanges: [
        {
          effectiveDate: '2025-02-01',
          policy: policy({
            accrualFrequency: 'PER_PAY_PERIOD_BIWEEKLY',
            biweeklyAnchorDate: '2025-01-24',
            ...annualHours(260),
          }),
        },
      ],
      asOfDate: '2025-02-28',
    });
    expect(accruals(result)).toEqual([
      ['2025-01-31', 10],
      ['2025-02-06', 4.2857], // 10h x 6/14
      ['2025-02-20', 10],
    ]);
  });

  it('switches to and from hours-worked accrual', () => {
    const result = evaluate({
      policyChanges: [
        { effectiveDate: '2025-02-01', policy: policy({ accrualFrequency: 'HOURS_WORKED', ...annualHours(208) }) },
        { effectiveDate: '2025-03-01', policy: policy() },
      ],
      events: [{ type: 'ACCRUAL', date: '2025-02-28', hoursWorked: 80 }],
      asOfDate: '2025-03-31',
    });
    expect(accruals(result)).toEqual([
      ['2025-01-31', 10],
      ['2025-02-28', 8],
      ['2025-03-31', 10],
    ]);
  });

  it('stops accrual at a lower balance cap without removing earned hours', () => {
    const result = evaluate({
      policyChanges: [
        { effectiveDate: '2025-07-01', policy: policy({ maxBalanceCapHours: 40 }) },
      ],
    });
    expect(result.currentBalanceHours).toBe(60);
  });

  it('uses the policy in force on the reset date for carryover', () => {
    const result = evaluate({
      policy: policy({ carryoverCapHours: 10 }),
      policyChanges: [{ effectiveDate: '2026-01-01', policy: policy({ carryoverCapHours: 40 }) }],
      asOfDate: '2026-01-01',
    });
    expect(result.currentBalanceHours).toBe(40);
    expect(result.ytdExpiredHours).toBe(80);
  });

  it('uses the policy in force on the usage date for overdraft', () => {
    const result = evaluate({
      policyChanges: [
        {
          effectiveDate: '2025-02-01',
          policy: policy({ allowNegativeBalance: true, maxOverdraftHours: 16 }),
        },
      ],
      events: [
        { type: 'USAGE', date: '2025-01-31', hours: 20 },
        { type: 'USAGE', date: '2025-02-01', hours: 20 },
      ],
      asOfDate: '2025-02-01',
    });
    expect(result.currentBalanceHours).toBe(-10);
  });

  it('follows the new reset basis from the change on', () => {
    const result = evaluate({
      employee: { employeeId: 'emp-pol', hireDate: '2024-04-01' },
      policyChanges: [
        { effectiveDate: '2025-07-01', policy: policy({ resetBasis: 'HIRE_ANNIVERSARY' }) },
      ],
      asOfDate: '2026-04-30',
    });
    expect(result.entries.filter((e) => e.type === 'CARRYOVER_RESET').map((e) => [e.date, e.ruleId])).toEqual([
      ['2025-01-01', 'RESET_CALENDAR_YEAR'],
      ['2026-04-01', 'RESET_HIRE_ANNIVERSARY'],
    ]);
  });

  it('takes the waiting period only from the policy at hire', () => {
    const vestedStaysVested = evaluate({
      policyChanges: [{ effectiveDate: '2025-02-01', policy: policy({ waitingPeriodDays: 365 }) }],
      asOfDate: '2025-02-28',
    });
    expect(vestedStaysVested.currentBalanceHours).toBe(20);

    const waitingContinues = evaluate({
      policy: policy({ waitingPeriodDays: 90 }),
      policyChanges: [{ effectiveDate: '2025-02-01', policy: policy() }],
      asOfDate: '2025-02-28',
    });
    expect(waitingContinues.pendingVestingHours).toBe(20);
  });

  it('combines with an FTE change in the same period', () => {
    const result = evaluate({
      employee: {
        employeeId: 'emp-pol',
        hireDate: '2025-01-01',
        fteChanges: [{ effectiveDate: '2025-06-21', fteRatio: 0.5 }],
      },
      policyChanges: [{ effectiveDate: '2025-06-11', policy: policy(annualHours(240)) }],
      asOfDate: '2025-06-30',
    });
    expect(accruals(result).slice(-2)).toEqual([
      ['2025-06-10', 3.3333], // 10 x 10/30
      ['2025-06-30', 10], // 20 x (10 + 10 x 0.5)/30
    ]);
  });

  it('does not split a period when the policy is unchanged', () => {
    const result = evaluate({
      policyChanges: [{ effectiveDate: '2025-01-16', policy: policy() }],
      asOfDate: '2025-01-31',
    });
    expect(accruals(result)).toEqual([['2025-01-31', 10]]);
  });

  it('rejects invalid changes', () => {
    const change = (effectiveDate: string, overrides: Partial<PtoPolicy> = {}) => ({
      effectiveDate,
      policy: policy(overrides),
    });
    expect(() => evaluate({ policyChanges: [change('2025-01-01')] })).toThrow(/after hireDate/);
    expect(() =>
      evaluate({ policyChanges: [change('2025-03-01'), change('2025-03-01')] }),
    ).toThrow(/ascending/);
    expect(() =>
      evaluate({ policyChanges: [change('2025-03-01', { tenureTiers: [] })] }),
    ).toThrow(/at least one tier/);
  });
});

describe('Future-dated termination', () => {
  it('does not post the final accrual before the termination date arrives', () => {
    const employee = { employeeId: 'emp', hireDate: '2025-06-01', terminationDate: '2025-06-20' };
    expect(evaluate({ employee, asOfDate: '2025-06-10' }).entries).toEqual([]);
    expect(accruals(evaluate({ employee, asOfDate: '2025-06-20' }))).toEqual([['2025-06-20', 6.6667]]);
  });
});
