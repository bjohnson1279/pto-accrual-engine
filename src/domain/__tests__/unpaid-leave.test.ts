import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

function evaluate({
  employee,
  policy,
  ...input
}: {
  employee?: Partial<EmployeeProfile>;
  policy?: Partial<PtoPolicy>;
} & Partial<Pick<EvaluatePtoLedgerInput, 'events' | 'asOfDate'>>) {
  const result = evaluatePtoLedger({
    employee: { employeeId: 'emp-leave', hireDate: '2025-01-01', ...employee },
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
    asOfDate: '2025-12-31',
    ...input,
  });
  const hoursOn = (date: string) =>
    result.entries.find((e) => e.type === 'ACCRUAL' && e.date === date)?.deltaHours;
  const audits = (code: string) => result.auditTrail.filter((a) => a.code === code);
  return { result, hoursOn, audits };
}

const leave = (start: string, back?: string): EmployeeProfile['statusChanges'] => [
  { effectiveDate: start, status: 'UNPAID_LEAVE' },
  ...(back ? [{ effectiveDate: back, status: 'ACTIVE' as const }] : []),
];

describe('Unpaid leave', () => {
  it('stops accrual on leave days only', () => {
    const { result, hoursOn, audits } = evaluate({
      employee: { statusChanges: leave('2025-03-11', '2025-05-21') },
      asOfDate: '2025-06-30',
    });
    expect(hoursOn('2025-02-28')).toBe(10);
    expect(hoursOn('2025-03-31')).toBe(3.2258); // 10 x 10/31
    expect(hoursOn('2025-04-30')).toBe(0);
    expect(hoursOn('2025-05-31')).toBe(3.5484); // 10 x 11/31
    expect(hoursOn('2025-06-30')).toBe(10);
    expect(result.currentBalanceHours).toBe(36.7742);
    expect(audits('UNPAID_LEAVE_NO_ACCRUAL').map((a) => [a.date, a.details.unpaidLeaveDays])).toEqual([
      ['2025-03-31', 21],
      ['2025-04-30', 30],
      ['2025-05-31', 20],
    ]);
  });

  it('blocks usage from the first day of leave until the return date', () => {
    const { result, audits } = evaluate({
      employee: { statusChanges: leave('2025-03-11', '2025-05-21') },
      events: ['2025-03-10', '2025-03-11', '2025-05-20', '2025-05-21'].map((date) => ({
        type: 'USAGE' as const,
        date,
        hours: 4,
      })),
    });
    expect(result.ytdUsedHours).toBe(8);
    expect(audits('UNPAID_LEAVE_USAGE_BLOCKED').map((a) => a.date)).toEqual(['2025-03-11', '2025-05-20']);
  });

  it('keeps carryover resets and the waiting period on schedule', () => {
    const { result } = evaluate({
      employee: { hireDate: '2025-10-01', statusChanges: leave('2025-11-01') },
      policy: { waitingPeriodDays: 60, carryoverCapHours: 4 },
      asOfDate: '2026-02-28',
    });
    expect(result.entries.find((e) => e.type === 'VESTING')?.date).toBe('2025-11-30');
    expect(result.currentBalanceHours).toBe(4);
  });

  it('accepts hours-worked accrual events dated during leave', () => {
    const { result } = evaluate({
      employee: { statusChanges: leave('2025-03-11') },
      policy: { accrualFrequency: 'HOURS_WORKED' },
      events: [{ type: 'ACCRUAL', date: '2025-03-15', hoursWorked: 52 }],
    });
    expect(result.currentBalanceHours).toBe(3);
  });

  it('combines with an FTE change in the same period', () => {
    const { hoursOn, audits } = evaluate({
      employee: {
        fteChanges: [{ effectiveDate: '2025-06-16', fteRatio: 0.5 }],
        statusChanges: leave('2025-06-11', '2025-06-21'),
      },
    });
    expect(hoursOn('2025-06-30')).toBe(5); // 10 x (10 x 1.0 + 10 x 0.5) / 30
    expect(audits('FTE_CHANGE_PRORATION').map((a) => a.details)).toMatchObject([
      { segmentDays: 15, unpaidLeaveDays: 5 },
      { segmentDays: 15, unpaidLeaveDays: 5 },
    ]);
  });

  describe('and tenure', () => {
    // Hired 2024-06-21: the 12-month tier normally starts on 2025-06-21
    const tiered = (
      statusChanges: EmployeeProfile['statusChanges'],
      policy: Partial<PtoPolicy> = {},
    ) =>
      evaluate({
        employee: { hireDate: '2024-06-21', statusChanges },
        policy: {
          tenureTiers: [
            { minMonths: 0, annualHours: 120 },
            { minMonths: 12, annualHours: 240 },
          ],
          ...policy,
        },
        asOfDate: '2025-08-31',
      });
    const thirtyDays = leave('2025-03-01', '2025-03-31');

    it('counts leave toward tenure by default', () => {
      expect(tiered(thirtyDays).hoursOn('2025-06-30')).toBe(20);
    });

    it('moves the next tier back one day per day of leave when excluded', () => {
      const { hoursOn, audits } = tiered(thirtyDays, { excludeUnpaidLeaveFromTenure: true });
      expect(hoursOn('2025-06-30')).toBe(10);
      expect(hoursOn('2025-07-31')).toBe(20);
      expect(audits('TENURE_TIER_CHANGE').map((a) => [a.date, a.details.tenureMonths])).toEqual([
        ['2025-07-31', 12],
      ]);

      // The tier starts on 2025-07-21
      const prorated = tiered(thirtyDays, {
        excludeUnpaidLeaveFromTenure: true,
        prorateTenureChanges: true,
      });
      expect(prorated.hoursOn('2025-07-31')).toBe(13.5484); // (20 x 10h + 11 x 20h) / 31
    });

    it('keeps a tier that was reached before the leave', () => {
      const { hoursOn } = tiered(leave('2025-06-21', '2025-08-01'), {
        excludeUnpaidLeaveFromTenure: true,
      });
      expect(hoursOn('2025-08-31')).toBe(20);
    });

    it('does not reach a tier during open-ended leave', () => {
      const { audits } = tiered(leave('2025-06-20'), { excludeUnpaidLeaveFromTenure: true });
      expect(audits('TENURE_TIER_CHANGE')).toEqual([]);
    });
  });

  it('rejects status changes that are out of order or on the hire date', () => {
    expect(() => evaluate({ employee: { statusChanges: leave('2025-05-01', '2025-04-01') } })).toThrow(
      /ascending/,
    );
    expect(() => evaluate({ employee: { statusChanges: leave('2025-01-01') } })).toThrow(
      /after hireDate/,
    );
  });
});
