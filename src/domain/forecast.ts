import { evaluatePtoLedger, simulateLedger, type LedgerSimulation } from './engine.js';
import type {
  ForecastPtoRequestsInput,
  ForecastResult,
  ForecastedRequest,
  IsoDate,
  LeaveEvent,
  PtoRequest,
  RequestProblem,
  UsageEvent,
} from './types.js';

function validateRequests(requests: readonly PtoRequest[], hireDate: IsoDate): void {
  const seen = new Set<string>();
  for (const { requestId, days } of requests) {
    if (seen.has(requestId)) {
      throw new RangeError(`requestId "${requestId}" is used more than once`);
    }
    seen.add(requestId);
    if (days.length === 0) {
      throw new RangeError(`Request "${requestId}" must contain at least one day`);
    }
    for (const { date, hours } of days) {
      if (date < hireDate) {
        throw new RangeError(
          `Request "${requestId}" has a day (${date}) before hireDate (${hireDate})`,
        );
      }
      if (!Number.isFinite(hours) || hours <= 0) {
        throw new RangeError(
          `Request "${requestId}" must have hours above 0 on ${date}, received: ${hours}`,
        );
      }
    }
  }
}

// ISO dates sort as strings
const latest = (dates: readonly IsoDate[]): IsoDate => dates.reduce((a, b) => (b > a ? b : a));

function balanceOn({ result }: LedgerSimulation, date: IsoDate): number {
  return result.entries.filter((entry) => entry.date <= date).at(-1)?.balanceAfterHours ?? 0;
}

/**
 * Checks whether each pending request will be covered on its dates, given projected
 * accrual, time already booked (USAGE events, including future ones) and the covered
 * requests listed before it. A request is all or nothing.
 */
export function forecastPtoRequests(input: ForecastPtoRequestsInput): ForecastResult {
  const { requests, ...ledgerInput } = input;
  validateRequests(requests, input.employee.hireDate);
  const { currentBalanceHours } = evaluatePtoLedger(ledgerInput);

  // Look far enough ahead to see the effect on everything already booked
  const horizon = latest([
    input.asOfDate,
    ...input.events.map((event) => event.date),
    ...requests.flatMap(({ days }) => days.map(({ date }) => date)),
  ]);
  const simulate = (events: readonly LeaveEvent[]): LedgerSimulation =>
    simulateLedger({ ...ledgerInput, events, asOfDate: horizon });

  let bookedEvents: readonly LeaveEvent[] = input.events;
  let booked = simulate(bookedEvents);
  const requestIdByUsage = new Map<LeaveEvent, string>();

  const forecasted = requests.map(({ requestId, days }): ForecastedRequest => {
    const usage = days.map(({ date, hours }): UsageEvent => ({ type: 'USAGE', date, hours }));
    const trialEvents = [...bookedEvents, ...usage];
    const trial = simulate(trialEvents);

    const alreadyRejected = new Set(booked.rejectedUsage.map(({ event }) => event));
    const problems = trial.rejectedUsage
      .filter(({ event }) => !alreadyRejected.has(event))
      .map(({ event, audit }): RequestProblem => {
        const { date, code, message, details } = audit;
        const problem = { date, code, message, details };
        if (usage.includes(event)) {
          return { ...problem, affects: 'THIS_REQUEST' };
        }
        const earlierRequestId = requestIdByUsage.get(event);
        return earlierRequestId !== undefined
          ? { ...problem, affects: 'EARLIER_REQUEST', requestId: earlierRequestId }
          : {
              ...problem,
              affects: 'BOOKED_TIME',
              ...(event.id !== undefined ? { eventId: event.id } : {}),
            };
      });

    const lastDay = latest(days.map(({ date }) => date));
    const balanceBeforeHours = balanceOn(booked, lastDay);
    if (problems.length > 0) {
      return { requestId, status: 'NOT_COVERED', balanceBeforeHours, problems };
    }

    // Hold the hours for this request when checking the next ones
    bookedEvents = trialEvents;
    booked = trial;
    for (const event of usage) requestIdByUsage.set(event, requestId);
    return {
      requestId,
      status: 'COVERED',
      balanceBeforeHours,
      balanceAfterHours: balanceOn(trial, lastDay),
      problems,
    };
  });

  return {
    employeeId: input.employee.employeeId,
    ...(input.leaveType !== undefined ? { leaveType: input.leaveType } : {}),
    asOfDate: input.asOfDate,
    currentBalanceHours,
    requests: forecasted,
  };
}
