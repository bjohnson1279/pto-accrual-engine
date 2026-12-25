import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

const BASE_POLICY: PtoPolicy = {
  accrualFrequency: 'ANNUAL_GRANT',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [{ minMonths: 0, annualHours: 100 }],
  carryoverCapHours: 40,
  carryoverExpiresAfterMonths: 3,
  allowNegativeBalance: false,
  maxOverdraftHours: 0,
};

// 100h granted each January 1; 40h carried into 2026, usable through March 31
function evaluate({
  employee,
  policy,
  ...input
}: {
  employee?: Partial<EmployeeProfile>;
  policy?: Partial<PtoPolicy>;
} & Partial<Omit<EvaluatePtoLedgerInput, 'employee' | 'policy'>> = {}) {
  const result = evaluatePtoLedger({
    employee: { employeeId: 'emp-carry', hireDate: '2025-01-01', ...employee },
    policy: { ...BASE_POLICY, ...policy },
    events: [],
    asOfDate: '2026-04-01',
    ...input,
  });
  const lapsed = result.entries
    .filter((entry) => entry.ruleId === 'CARRYOVER_USE_BY_DATE')
    .map((entry) => [entry.date, entry.deltaHours]);
  return { result, lapsed };
}

const use = (date: string, hours: number) => ({ type: 'USAGE' as const, date, hours });

describe('Expiring carryover', () => {
  it('keeps carried hours usable through the last day, then expires what is left', () => {
    const before = evaluate({ asOfDate: '2026-03-31' });
    expect(before.lapsed).toEqual([]);
    expect(before.result.currentBalanceHours).toBe(140);
    expect(before.result.expiringCarryover).toEqual([{ hours: 40, expiresOn: '2026-04-01' }]);

    const after = evaluate();
    expect(after.lapsed).toEqual([['2026-04-01', -40]]);
    expect(after.result.currentBalanceHours).toBe(100);
    expect(after.result.ytdExpiredHours).toBe(100); // 60h over the cap, then 40h
    expect(after.result.expiringCarryover).toBeUndefined();
    expect(after.result.auditTrail.at(-1)).toMatchObject({
      code: 'CARRYOVER_EXPIRED',
      details: { expiredHours: 40 },
    });
  });

  it('uses carried hours before new ones', () => {
    const { result, lapsed } = evaluate({ events: [use('2026-02-01', 30)] });
    expect(lapsed).toEqual([['2026-04-01', -10]]);
    expect(result.currentBalanceHours).toBe(100);
    expect(evaluate({ events: [use('2026-02-01', 50)] }).lapsed).toEqual([]);
  });

  it('expires hours before usage dated the same day', () => {
    const { result, lapsed } = evaluate({ events: [use('2026-04-01', 30)] });
    expect(lapsed).toEqual([['2026-04-01', -40]]);
    expect(result.currentBalanceHours).toBe(70);
  });

  it('takes negative adjustments and manual expirations from carried hours first', () => {
    const { lapsed } = evaluate({
      events: [
        { type: 'ADJUSTMENT', date: '2026-02-01', hours: -5 },
        { type: 'ADJUSTMENT', date: '2026-02-02', hours: 20 },
        { type: 'EXPIRATION', date: '2026-02-03', hours: 10 },
      ],
    });
    expect(lapsed).toEqual([['2026-04-01', -25]]);
  });

  it('follows anniversary resets', () => {
    const { lapsed } = evaluate({
      employee: { hireDate: '2025-06-15' },
      policy: { resetBasis: 'HIRE_ANNIVERSARY' },
      asOfDate: '2026-12-31',
    });
    expect(lapsed).toEqual([['2026-09-15', -40]]);
  });

  it('does not carry a negative balance', () => {
    const { lapsed } = evaluate({
      policy: { allowNegativeBalance: true, maxOverdraftHours: 20 },
      events: [use('2025-06-01', 110)],
    });
    expect(lapsed).toEqual([]);
  });

  it('keeps each year on its own date when expiry is longer than a year', () => {
    const { result, lapsed } = evaluate({
      policy: { carryoverCapHours: undefined, carryoverExpiresAfterMonths: 15 },
      events: [use('2026-02-01', 30)],
      asOfDate: '2027-04-01',
    });
    expect(lapsed).toEqual([['2027-04-01', -70]]);
    expect(result.expiringCarryover).toEqual([{ hours: 100, expiresOn: '2028-04-01' }]);
    expect(result.currentBalanceHours).toBe(200);
  });

  it('keeps the use-by date from the policy in force when the hours were carried', () => {
    const { lapsed } = evaluate({
      policyChanges: [
        {
          effectiveDate: '2026-02-01',
          policy: { ...BASE_POLICY, carryoverExpiresAfterMonths: undefined },
        },
      ],
    });
    expect(lapsed).toEqual([['2026-04-01', -40]]);
  });

  it('uses the hours that expire soonest first, even if they were carried later', () => {
    const { lapsed } = evaluate({
      policy: { carryoverCapHours: undefined, carryoverExpiresAfterMonths: 18 },
      policyChanges: [
        { effectiveDate: '2026-12-01', policy: { ...BASE_POLICY, carryoverCapHours: undefined } },
      ],
      events: [use('2027-02-01', 100)], // 100h due 2027-04-01, then 100h due 2027-07-01
      asOfDate: '2027-07-01',
    });
    expect(lapsed).toEqual([['2027-07-01', -100]]);
  });

  it('stops expiry at termination, so hours retained for a rehire have no use-by date', () => {
    const { result, lapsed } = evaluate({
      employee: { terminationDate: '2026-02-28', rehires: [{ rehireDate: '2026-05-01' }] },
      policy: { accrualFrequency: 'HOURS_WORKED' },
      events: [{ type: 'ACCRUAL', date: '2025-06-01', hours: 50 }],
      asOfDate: '2026-06-01',
    });
    expect(lapsed).toEqual([]);
    expect(result.currentBalanceHours).toBe(40);
    expect(result.expiringCarryover).toBeUndefined();
  });

  it('rejects an expiry that is not a positive whole number of months', () => {
    for (const carryoverExpiresAfterMonths of [0, 1.5]) {
      expect(() => evaluate({ policy: { carryoverExpiresAfterMonths } })).toThrow(
        /carryoverExpiresAfterMonths/,
      );
    }
  });
});
