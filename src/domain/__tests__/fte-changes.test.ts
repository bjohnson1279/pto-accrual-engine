import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, PtoPolicy } from '../types.js';

function evaluate(
  employee: Partial<EmployeeProfile>,
  { asOfDate = '2025-12-31', ...policy }: Partial<PtoPolicy> & { asOfDate?: string } = {},
) {
  return evaluatePtoLedger({
    employee: { employeeId: 'emp-fte', hireDate: '2025-01-01', ...employee },
    policy: {
      accrualFrequency: 'MONTHLY',
      resetBasis: 'CALENDAR_YEAR',
      waitingPeriodDays: 0,
      tenureTiers: [{ minMonths: 0, annualHours: 120 }],
      allowNegativeBalance: false,
      maxOverdraftHours: 0,
      ...policy,
    },
    events: [],
    asOfDate,
  });
}

describe('Dated FTE changes', () => {
  it('leaves accruals before the change at the earlier ratio', () => {
    const result = evaluate({ fteChanges: [{ effectiveDate: '2025-07-01', fteRatio: 0.5 }] });
    expect(result.ytdAccruedHours).toBe(90); // 6 x 10h + 6 x 5h
    expect(result.entries.map((e) => e.deltaHours)).toEqual([
      10, 10, 10, 10, 10, 10, 5, 5, 5, 5, 5, 5,
    ]);
    expect(result.auditTrail.some((a) => a.code === 'FTE_CHANGE_PRORATION')).toBe(false);
  });

  it('prorates a mid-period change by days, with one ledger entry and one audit row per part', () => {
    const result = evaluate(
      { fteChanges: [{ effectiveDate: '2025-07-16', fteRatio: 0.5 }] },
      { asOfDate: '2025-07-31' },
    );
    const july = result.entries.filter((e) => e.date === '2025-07-31');
    expect(july.map((e) => e.deltaHours)).toEqual([7.4194]); // 10 x 15/31 + 5 x 16/31
    expect(
      result.auditTrail.filter((a) => a.code === 'FTE_CHANGE_PRORATION').map((a) => a.details),
    ).toEqual([
      {
        segmentStart: '2025-07-01',
        segmentEnd: '2025-07-15',
        segmentDays: 15,
        totalPeriodDays: 31,
        fteRatio: 1,
      },
      {
        segmentStart: '2025-07-16',
        segmentEnd: '2025-07-31',
        segmentDays: 16,
        totalPeriodDays: 31,
        fteRatio: 0.5,
      },
    ]);
  });

  it('handles several changes in one period along with a mid-period hire and termination', () => {
    const result = evaluate({
      hireDate: '2025-06-03',
      terminationDate: '2025-06-26',
      fteRatio: 0.5,
      fteChanges: [
        { effectiveDate: '2025-06-11', fteRatio: 1 },
        { effectiveDate: '2025-06-21', fteRatio: 0.25 },
        { effectiveDate: '2025-06-28', fteRatio: 1 }, // after termination: no effect
      ],
    });
    // 10h x (8 x 0.5 + 10 x 1 + 6 x 0.25) / 30 days
    expect(result.entries.map((e) => e.deltaHours)).toEqual([5.1667]);
  });

  it('prorates across biweekly periods', () => {
    const result = evaluate(
      { fteChanges: [{ effectiveDate: '2025-01-08', fteRatio: 0 }] },
      { accrualFrequency: 'PER_PAY_PERIOD_BIWEEKLY', asOfDate: '2025-01-28' },
    );
    expect(result.entries.map((e) => e.deltaHours)).toEqual([2.3077, 0]); // half of 120/26, then none
  });

  it('does not lose hours to rounding when a change keeps the same ratio', () => {
    const result = evaluate(
      { fteChanges: [{ effectiveDate: '2025-01-11', fteRatio: 1 }] },
      { roundingMode: 'FLOOR', asOfDate: '2025-01-31' },
    );
    expect(result.currentBalanceHours).toBe(10);
  });

  it('ignores FTE for hours-worked accrual', () => {
    const run = (fteChanges?: EmployeeProfile['fteChanges']) =>
      evaluatePtoLedger({
        employee: { employeeId: 'e', hireDate: '2025-01-01', fteChanges },
        policy: {
          accrualFrequency: 'HOURS_WORKED',
          resetBasis: 'CALENDAR_YEAR',
          waitingPeriodDays: 0,
          tenureTiers: [{ minMonths: 0, annualHours: 120 }],
          allowNegativeBalance: false,
          maxOverdraftHours: 0,
        },
        events: [{ type: 'ACCRUAL', date: '2025-03-31', hoursWorked: 100 }],
        asOfDate: '2025-12-31',
      }).currentBalanceHours;
    expect(run([{ effectiveDate: '2025-02-01', fteRatio: 0.5 }])).toBe(run());
  });

  it.each([
    ['on the hire date', [{ effectiveDate: '2025-01-01', fteRatio: 0.5 }], /after hireDate/],
    [
      'out of order',
      [
        { effectiveDate: '2025-07-01', fteRatio: 0.5 },
        { effectiveDate: '2025-03-01', fteRatio: 1 },
      ],
      /ascending/,
    ],
    [
      'on a repeated date',
      [
        { effectiveDate: '2025-07-01', fteRatio: 0.5 },
        { effectiveDate: '2025-07-01', fteRatio: 1 },
      ],
      /ascending/,
    ],
    ['with a ratio above 1', [{ effectiveDate: '2025-07-01', fteRatio: 1.5 }], /between 0\.0 and 1\.0/],
    ['on an impossible date', [{ effectiveDate: '2025-02-30', fteRatio: 0.5 }], /Invalid calendar/],
  ])('rejects a change %s', (_name, fteChanges, message) => {
    expect(() => evaluate({ fteChanges })).toThrow(RangeError);
    expect(() => evaluate({ fteChanges })).toThrow(message);
  });
});
