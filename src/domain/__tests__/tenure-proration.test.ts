import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EmployeeProfile, PtoPolicy } from '../types.js';

// Hired 2024-06-21, so the 12-month tier starts on 2025-06-21: 20 days at 10h/month, 10 at 20h/month
function june2025(employee: Partial<EmployeeProfile> = {}, policy: Partial<PtoPolicy> = {}) {
  const result = evaluatePtoLedger({
    employee: { employeeId: 'emp-tenure', hireDate: '2024-06-21', ...employee },
    policy: {
      accrualFrequency: 'MONTHLY',
      resetBasis: 'CALENDAR_YEAR',
      waitingPeriodDays: 0,
      tenureTiers: [
        { minMonths: 0, annualHours: 120 },
        { minMonths: 12, annualHours: 240 },
      ],
      allowNegativeBalance: false,
      maxOverdraftHours: 0,
      ...policy,
    },
    events: [],
    asOfDate: '2025-07-31',
  });
  const hoursOn = (date: string) => result.entries.find((e) => e.date === date)?.deltaHours;
  return { result, hoursOn };
}

describe('Mid-period tenure increases', () => {
  it('apply to the whole period by default', () => {
    const { result, hoursOn } = june2025();
    expect(hoursOn('2025-06-30')).toBe(20);
    expect(result.auditTrail.some((a) => a.code === 'TENURE_CHANGE_PRORATION')).toBe(false);
  });

  it('are prorated by days when prorateTenureChanges is on', () => {
    const { result, hoursOn } = june2025({}, { prorateTenureChanges: true });
    expect(hoursOn('2025-05-31')).toBe(10);
    expect(hoursOn('2025-06-30')).toBe(13.3333); // 10 x 20/30 + 20 x 10/30
    expect(hoursOn('2025-07-31')).toBe(20);
    expect(
      result.auditTrail.filter((a) => a.code === 'TENURE_CHANGE_PRORATION').map((a) => a.details),
    ).toEqual([
      {
        segmentStart: '2025-06-01',
        segmentEnd: '2025-06-20',
        segmentDays: 20,
        totalPeriodDays: 30,
        fteRatio: 1,
        minMonths: 0,
        annualHours: 120,
      },
      {
        segmentStart: '2025-06-21',
        segmentEnd: '2025-06-30',
        segmentDays: 10,
        totalPeriodDays: 30,
        fteRatio: 1,
        minMonths: 12,
        annualHours: 240,
      },
    ]);
  });

  it('do not split a period when the increase starts on its first day', () => {
    const { result, hoursOn } = june2025({ hireDate: '2024-06-01' }, { prorateTenureChanges: true });
    expect(hoursOn('2025-05-31')).toBe(10);
    expect(hoursOn('2025-06-30')).toBe(20);
    expect(result.auditTrail.some((a) => a.code === 'TENURE_CHANGE_PRORATION')).toBe(false);
  });

  it('combine with an FTE change in the same period', () => {
    const { hoursOn } = june2025(
      { fteChanges: [{ effectiveDate: '2025-06-11', fteRatio: 0.5 }] },
      { prorateTenureChanges: true },
    );
    // (10 days x 10h x 1.0 + 10 x 10h x 0.5 + 10 x 20h x 0.5) / 30
    expect(hoursOn('2025-06-30')).toBe(8.3333);
  });

  it('follow the leap-year anniversary rule', () => {
    const february = (leapYearAnniversaryRule: PtoPolicy['leapYearAnniversaryRule']) =>
      june2025({ hireDate: '2024-02-29' }, { prorateTenureChanges: true, leapYearAnniversaryRule }).hoursOn(
        '2025-02-28',
      );
    expect(february('FEB_28')).toBe(10.3571); // (27 x 10h + 1 x 20h) / 28
    expect(february('MAR_01')).toBe(10);
  });
});
