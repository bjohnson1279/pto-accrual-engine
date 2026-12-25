import { DateTime } from 'luxon';

export type IsoDate = string;

export type LeapYearAnniversaryRule = 'FEB_28' | 'MAR_01';

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses an ISO YYYY-MM-DD string into a UTC Luxon DateTime at midnight.
 * Throws if the format or calendar date is invalid (e.g. 2025-02-29).
 */
export function parseIsoDate(dateStr: IsoDate, fieldName = 'date'): DateTime<true> {
  if (!ISO_DATE_REGEX.test(dateStr)) {
    throw new RangeError(
      `Invalid ${fieldName} "${dateStr}": expected ISO YYYY-MM-DD format`,
    );
  }
  const dt = DateTime.fromISO(dateStr, { zone: 'utc' });
  if (!dt.isValid || dt.toISODate() !== dateStr) {
    throw new RangeError(
      `Invalid calendar ${fieldName} "${dateStr}": ${dt.invalidReason ?? 'not a real calendar date'}`,
    );
  }
  return dt as DateTime<true>;
}

export function formatIsoDate(dt: DateTime<true>): IsoDate {
  return dt.toISODate();
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Computes the deterministic anniversary date for a given target year.
 * Handles Feb 29 hire dates on non-leap years according to leapYearRule.
 */
export function getAnniversaryDateForYear(
  hireDate: DateTime<true>,
  targetYear: number,
  leapYearRule: LeapYearAnniversaryRule = 'FEB_28',
): { date: DateTime<true>; adjustedForLeapYear: boolean } {
  if (hireDate.month === 2 && hireDate.day === 29 && !isLeapYear(targetYear)) {
    const adjusted =
      leapYearRule === 'MAR_01'
        ? DateTime.utc(targetYear, 3, 1)
        : DateTime.utc(targetYear, 2, 28);
    return { date: adjusted as DateTime<true>, adjustedForLeapYear: true };
  }
  const dt = DateTime.utc(targetYear, hireDate.month, hireDate.day);
  return { date: dt as DateTime<true>, adjustedForLeapYear: false };
}

/**
 * Returns inclusive calendar day count between start and end (start <= end).
 */
export function inclusiveDaysBetween(start: DateTime<true>, end: DateTime<true>): number {
  const diffDays = Math.round(end.diff(start, 'days').days);
  return diffDays + 1;
}

/**
 * Computes completed whole calendar months of tenure from hireDate to targetDate.
 * Respects leapYearRule when hireDate is Feb 29 and targetDate is in a non-leap year.
 */
export function completedTenureMonths(
  hireDate: DateTime<true>,
  targetDate: DateTime<true>,
  leapYearRule: LeapYearAnniversaryRule = 'FEB_28',
): number {
  if (targetDate < hireDate) {
    return 0;
  }

  let months = (targetDate.year - hireDate.year) * 12 + (targetDate.month - hireDate.month);

  // Determine the effective anniversary day in targetDate's month
  const daysInTargetMonth = targetDate.daysInMonth;
  let effectiveHireDay = hireDate.day;

  if (hireDate.month === 2 && hireDate.day === 29 && targetDate.month === 2 && !isLeapYear(targetDate.year)) {
    // On non-leap Feb, if rule is FEB_28 then Feb 28 completes the anniversary month;
    // if rule is MAR_01 then Feb 28 does not yet complete it (completes on Mar 1).
    effectiveHireDay = leapYearRule === 'MAR_01' ? 30 : 28;
  } else if (effectiveHireDay > daysInTargetMonth) {
    effectiveHireDay = daysInTargetMonth;
  }

  if (targetDate.day < effectiveHireDay) {
    months -= 1;
  }

  return Math.max(0, months);
}

/**
 * Returns the first date on which completedTenureMonths reaches `months`.
 */
export function tenureMilestoneDate(
  hireDate: DateTime<true>,
  months: number,
  leapYearRule: LeapYearAnniversaryRule = 'FEB_28',
): DateTime<true> {
  // Luxon clamps to the last day of a shorter month, as completedTenureMonths does
  const date = hireDate.plus({ months }) as DateTime<true>;
  const isMissingLeapDay =
    hireDate.month === 2 && hireDate.day === 29 && date.month === 2 && !isLeapYear(date.year);
  return isMissingLeapDay && leapYearRule === 'MAR_01'
    ? (date.plus({ days: 1 }) as DateTime<true>)
    : date;
}

export interface AccrualPeriod {
  start: DateTime<true>;
  end: DateTime<true>;
  periodsPerYear: number;
}

/**
 * Generates deterministic accrual periods overlapping [hireDate, endDate].
 */
export function generateAccrualPeriods(
  frequency: 'WEEKLY' | 'PER_PAY_PERIOD_BIWEEKLY' | 'SEMI_MONTHLY' | 'MONTHLY' | 'QUARTERLY',
  hireDate: DateTime<true>,
  endDate: DateTime<true>,
  payPeriodAnchorDate?: IsoDate,
): AccrualPeriod[] {
  const periods: AccrualPeriod[] = [];

  if (frequency === 'MONTHLY') {
    let cursor = hireDate.startOf('month') as DateTime<true>;
    while (cursor <= endDate) {
      const periodStart = cursor;
      const periodEnd = cursor.endOf('month').startOf('day') as DateTime<true>;
      periods.push({ start: periodStart, end: periodEnd, periodsPerYear: 12 });
      cursor = cursor.plus({ months: 1 }).startOf('month') as DateTime<true>;
    }
    return periods;
  }

  if (frequency === 'QUARTERLY') {
    let cursor = hireDate.startOf('quarter') as DateTime<true>;
    while (cursor <= endDate) {
      const periodEnd = cursor.endOf('quarter').startOf('day') as DateTime<true>;
      periods.push({ start: cursor, end: periodEnd, periodsPerYear: 4 });
      cursor = cursor.plus({ months: 3 }) as DateTime<true>;
    }
    return periods;
  }

  if (frequency === 'SEMI_MONTHLY') {
    let cursor = hireDate.startOf('month') as DateTime<true>;
    while (cursor <= endDate) {
      const firstHalfStart = cursor;
      const firstHalfEnd = cursor.set({ day: 15 }) as DateTime<true>;
      if (firstHalfEnd >= hireDate && firstHalfStart <= endDate) {
        periods.push({ start: firstHalfStart, end: firstHalfEnd, periodsPerYear: 24 });
      }

      const secondHalfStart = cursor.set({ day: 16 }) as DateTime<true>;
      const secondHalfEnd = cursor.endOf('month').startOf('day') as DateTime<true>;
      if (secondHalfEnd >= hireDate && secondHalfStart <= endDate) {
        periods.push({ start: secondHalfStart, end: secondHalfEnd, periodsPerYear: 24 });
      }

      cursor = cursor.plus({ months: 1 }).startOf('month') as DateTime<true>;
    }
    return periods;
  }

  // WEEKLY and PER_PAY_PERIOD_BIWEEKLY: 7 or 14-day periods anchored to the given date or Jan 1 of hire year
  const isWeekly = frequency === 'WEEKLY';
  const periodDays = isWeekly ? 7 : 14;
  const periodsPerYear = isWeekly ? 52 : 26;
  const anchor = payPeriodAnchorDate
    ? parseIsoDate(payPeriodAnchorDate, isWeekly ? 'weeklyAnchorDate' : 'biweeklyAnchorDate')
    : (DateTime.utc(hireDate.year, 1, 1) as DateTime<true>);

  // Align cursor to the first period whose end >= hireDate
  const diffFromAnchor = Math.floor(hireDate.diff(anchor, 'days').days);
  const offsetPeriods = Math.floor(diffFromAnchor / periodDays);
  let cursor = anchor.plus({ days: offsetPeriods * periodDays }) as DateTime<true>;

  while (cursor <= endDate) {
    const periodStart = cursor;
    const periodEnd = cursor.plus({ days: periodDays - 1 }) as DateTime<true>;
    if (periodEnd >= hireDate && periodStart <= endDate) {
      periods.push({ start: periodStart, end: periodEnd, periodsPerYear });
    }
    cursor = cursor.plus({ days: periodDays }) as DateTime<true>;
  }

  return periods;
}
