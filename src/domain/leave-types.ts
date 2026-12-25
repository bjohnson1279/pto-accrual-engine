import { evaluatePtoLedger, findDuplicateEvents } from './engine.js';
import type {
  EvaluateLeaveLedgersInput,
  LeaveEvent,
  LeaveLedgersResult,
  LeaveTypeEvent,
  LeaveTypePlan,
  PtoPolicy,
} from './types.js';

function policyOn({ policy, policyChanges = [] }: LeaveTypePlan, date: string): PtoPolicy {
  // ISO dates sort as strings
  return policyChanges.filter((change) => change.effectiveDate <= date).at(-1)?.policy ?? policy;
}

function isSharedHoursWorked(event: LeaveTypeEvent): boolean {
  return (
    event.type === 'ACCRUAL' &&
    event.leaveType === undefined &&
    event.hours === undefined &&
    event.hoursWorked !== undefined
  );
}

function appliesTo(event: LeaveTypeEvent, plan: LeaveTypePlan): boolean {
  return isSharedHoursWorked(event)
    ? policyOn(plan, event.date).accrualFrequency === 'HOURS_WORKED'
    : event.leaveType === plan.leaveType;
}

function validateInput({ employee, leaveTypes, events }: EvaluateLeaveLedgersInput): void {
  if (leaveTypes.length === 0) {
    throw new RangeError('leaveTypes must contain at least one leave type');
  }
  const known = new Set<string>();
  for (const { leaveType } of leaveTypes) {
    if (known.has(leaveType)) {
      throw new RangeError(`leaveType "${leaveType}" is listed more than once`);
    }
    known.add(leaveType);
  }

  if (employee.rehires?.some((rehire) => rehire.openingBalanceHours !== undefined)) {
    throw new RangeError(
      'rehires.openingBalanceHours cannot be shared by several leave types; use an ADJUSTMENT event for each type on the rehire date',
    );
  }

  for (const event of events) {
    if (isSharedHoursWorked(event)) {
      continue;
    }
    if (event.leaveType === undefined) {
      throw new RangeError(`${event.type} event on ${event.date} requires a leaveType`);
    }
    if (!known.has(event.leaveType)) {
      throw new RangeError(
        `${event.type} event on ${event.date} has unknown leaveType "${event.leaveType}"`,
      );
    }
  }
  // Each ledger drops its own repeats; this rejects an id reused across leave types
  findDuplicateEvents(events);
}

/**
 * Evaluates a separate ledger for each leave type of one employee.
 * Leave types do not affect each other's balances.
 */
export function evaluateLeaveLedgers(input: EvaluateLeaveLedgersInput): LeaveLedgersResult {
  validateInput(input);
  const { employee, leaveTypes, events, asOfDate } = input;

  const ledgers = leaveTypes.map((plan) => {
    const { leaveType, policy, policyChanges } = plan;
    const ownEvents = events
      .filter((event) => appliesTo(event, plan))
      .map(({ leaveType: _leaveType, ...event }): LeaveEvent => event);
    try {
      return {
        ...evaluatePtoLedger({
          employee,
          leaveType,
          policy,
          policyChanges,
          events: ownEvents,
          asOfDate,
        }),
        leaveType,
      };
    } catch (error) {
      if (error instanceof RangeError) {
        throw new RangeError(`${leaveType}: ${error.message}`, { cause: error });
      }
      throw error;
    }
  });

  return { employeeId: employee.employeeId, asOfDate, ledgers };
}
