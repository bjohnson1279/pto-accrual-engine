import { describe, expect, it } from 'vitest';
import { forecastPtoRequests } from '../forecast.js';
import type { ForecastPtoRequestsInput, PtoPolicy, PtoRequest } from '../types.js';

const POLICY: PtoPolicy = {
  accrualFrequency: 'MONTHLY',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [{ minMonths: 0, annualHours: 120 }],
  allowNegativeBalance: false,
  maxOverdraftHours: 0,
};

// 10h accrues at each month end; the balance on March 31 is 30h
function forecast({
  policy,
  ...input
}: { policy?: Partial<PtoPolicy> } & Partial<Omit<ForecastPtoRequestsInput, 'policy'>> = {}) {
  return forecastPtoRequests({
    employee: { employeeId: 'emp-forecast', hireDate: '2025-01-01' },
    policy: { ...POLICY, ...policy },
    events: [],
    requests: [],
    asOfDate: '2025-03-31',
    ...input,
  });
}

const request = (requestId: string, ...days: Array<[string, number]>): PtoRequest => ({
  requestId,
  days: days.map(([date, hours]) => ({ date, hours })),
});
const booked = (date: string, hours: number, id?: string) => ({
  type: 'USAGE' as const,
  date,
  hours,
  ...(id ? { id } : {}),
});
const statuses = (result: ReturnType<typeof forecast>) =>
  result.requests.map((r) => [r.requestId, r.status]);

describe('forecastPtoRequests', () => {
  it('covers a future request from hours accrued by then', () => {
    const result = forecast({ requests: [request('r1', ['2025-06-30', 32], ['2025-07-01', 8])] });
    expect(result).toEqual({
      employeeId: 'emp-forecast',
      asOfDate: '2025-03-31',
      currentBalanceHours: 30,
      requests: [
        {
          requestId: 'r1',
          status: 'COVERED',
          balanceBeforeHours: 60,
          balanceAfterHours: 20,
          problems: [],
        },
      ],
    });
  });

  it('explains which day of a request is not covered', () => {
    const [r1] = forecast({
      requests: [request('r1', ['2025-04-01', 24], ['2025-04-02', 8])],
    }).requests;
    expect(r1).toMatchObject({ status: 'NOT_COVERED', balanceBeforeHours: 30 });
    expect(r1).not.toHaveProperty('balanceAfterHours');
    expect(r1!.problems).toHaveLength(1);
    expect(r1!.problems[0]).toMatchObject({
      date: '2025-04-02',
      code: 'OVERDRAFT_REJECTED',
      affects: 'THIS_REQUEST',
      details: { currentBalanceHours: 6 },
    });
  });

  it('counts time already booked, before and after the request', () => {
    const events = [booked('2025-04-15', 24, 'trip')];
    const before = forecast({ events, requests: [request('r1', ['2025-04-01', 8])] });
    expect(before.currentBalanceHours).toBe(30);
    expect(before.requests[0]).toMatchObject({
      status: 'NOT_COVERED',
      problems: [
        {
          date: '2025-04-15',
          code: 'OVERDRAFT_REJECTED',
          affects: 'BOOKED_TIME',
          eventId: 'trip',
        },
      ],
    });

    const after = forecast({ events, requests: [request('r1', ['2025-04-16', 8])] });
    expect(after.requests[0]).toMatchObject({
      status: 'NOT_COVERED',
      problems: [{ date: '2025-04-16', affects: 'THIS_REQUEST' }],
    });
    expect(statuses(forecast({ events, requests: [request('r1', ['2025-04-30', 8])] }))).toEqual([
      ['r1', 'COVERED'],
    ]);
  });

  it('decides requests in order, holding hours only for the covered ones', () => {
    const result = forecast({
      requests: [
        request('first', ['2025-04-10', 20]),
        request('too-big', ['2025-04-11', 16]),
        request('fits', ['2025-04-11', 10]),
        request('breaks-first', ['2025-04-01', 8]),
      ],
    });
    expect(statuses(result)).toEqual([
      ['first', 'COVERED'],
      ['too-big', 'NOT_COVERED'],
      ['fits', 'COVERED'],
      ['breaks-first', 'NOT_COVERED'],
    ]);
    expect(result.requests[3]!.problems).toMatchObject([
      { date: '2025-04-11', affects: 'EARLIER_REQUEST', requestId: 'fits' },
    ]);
  });

  it('does not blame a request for booked time that was already not covered', () => {
    const result = forecast({
      events: [booked('2025-04-15', 100)],
      requests: [request('r1', ['2025-04-01', 8])],
    });
    expect(statuses(result)).toEqual([['r1', 'COVERED']]);
  });

  it('applies waiting periods, unpaid leave, yearly limits and termination', () => {
    const code = (input: Parameters<typeof forecast>[0]) =>
      forecast({ requests: [request('r1', ['2025-05-15', 8])], ...input }).requests[0]!.problems[0]
        ?.code;
    const employee = { employeeId: 'emp-forecast', hireDate: '2025-01-01' };
    expect(code({ policy: { waitingPeriodDays: 180 } })).toBe('WAITING_PERIOD_USAGE_BLOCKED');
    expect(
      code({
        employee: {
          ...employee,
          statusChanges: [{ effectiveDate: '2025-05-01', status: 'UNPAID_LEAVE' }],
        },
      }),
    ).toBe('UNPAID_LEAVE_USAGE_BLOCKED');
    expect(code({ policy: { maxAnnualUsageHours: 4 } })).toBe('ANNUAL_USAGE_CAP_REJECTED');
    expect(code({ employee: { ...employee, terminationDate: '2025-04-30' } })).toBe(
      'POST_TERMINATION_EVENT_IGNORED',
    );
  });

  it('accounts for carryover that expires before the request', () => {
    const requests = [request('r1', ['2026-04-01', 40])];
    const asOfDate = '2025-12-31';
    expect(statuses(forecast({ requests, asOfDate }))).toEqual([['r1', 'COVERED']]);
    expect(
      statuses(forecast({ policy: { carryoverExpiresAfterMonths: 3 }, requests, asOfDate })),
    ).toEqual([['r1', 'NOT_COVERED']]);
  });

  it('rejects malformed requests', () => {
    expect(() => forecast({ requests: [request('r1')] })).toThrow(/r1.*at least one day/);
    expect(() => forecast({ requests: [request('r1', ['2025-04-01', 0])] })).toThrow(/r1.*hours/);
    expect(() =>
      forecast({ requests: [request('r1', ['2024-12-31', 8])], asOfDate: '2024-12-01' }),
    ).toThrow(/r1.*hireDate/);
    const r1 = request('r1', ['2025-04-01', 8]);
    expect(() => forecast({ requests: [r1, r1] })).toThrow(/r1.*more than once/);
  });
});
