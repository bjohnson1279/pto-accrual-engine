import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import { evaluateLeaveLedgers } from '../leave-types.js';
import type { EvaluateLeaveLedgersInput, LeaveTypeEvent, PtoPolicy } from '../types.js';

const VACATION: PtoPolicy = {
  accrualFrequency: 'MONTHLY',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [{ minMonths: 0, annualHours: 120 }],
  allowNegativeBalance: false,
  maxOverdraftHours: 0,
};
const SICK: PtoPolicy = {
  ...VACATION,
  accrualFrequency: 'HOURS_WORKED',
  tenureTiers: [{ minMonths: 0, annualHours: 1 }],
  standardAnnualHours: 30,
};

function evaluate(input: Partial<EvaluateLeaveLedgersInput> = {}) {
  const result = evaluateLeaveLedgers({
    employee: { employeeId: 'emp-types', hireDate: '2025-01-01' },
    leaveTypes: [
      { leaveType: 'VACATION', policy: VACATION },
      { leaveType: 'SICK', policy: SICK },
    ],
    events: [],
    asOfDate: '2025-03-31',
    ...input,
  });
  const balances = Object.fromEntries(
    result.ledgers.map((ledger) => [ledger.leaveType, ledger.currentBalanceHours]),
  );
  return { result, balances };
}

const work = (hoursWorked: number, leaveType?: string): LeaveTypeEvent => ({
  type: 'ACCRUAL',
  date: '2025-03-31',
  hoursWorked,
  ...(leaveType ? { leaveType } : {}),
});

describe('evaluateLeaveLedgers', () => {
  it('returns one ledger per leave type, in order, and applies events to their own type', () => {
    const { result, balances } = evaluate({
      events: [
        work(300),
        { type: 'USAGE', date: '2025-03-31', hours: 8, leaveType: 'VACATION' },
        { type: 'USAGE', date: '2025-03-31', hours: 2, leaveType: 'SICK' },
      ],
    });
    expect(result).toMatchObject({ employeeId: 'emp-types', asOfDate: '2025-03-31' });
    expect(result.ledgers.map((ledger) => ledger.leaveType)).toEqual(['VACATION', 'SICK']);
    expect(balances).toEqual({ VACATION: 22, SICK: 8 });
  });

  it('counts shared hours worked for every type that accrues on them at the time', () => {
    const { balances } = evaluate({
      leaveTypes: [
        { leaveType: 'VACATION', policy: VACATION },
        { leaveType: 'SICK', policy: SICK },
        { leaveType: 'PERSONAL', policy: { ...SICK, standardAnnualHours: 100 } },
        {
          leaveType: 'CHANGED',
          policy: SICK,
          policyChanges: [{ effectiveDate: '2025-03-01', policy: VACATION }],
        },
      ],
      events: [work(300)],
    });
    expect(balances).toEqual({ VACATION: 30, SICK: 10, PERSONAL: 3, CHANGED: 10 });
  });

  it('counts hours worked for one type only when it is named', () => {
    const { balances } = evaluate({
      leaveTypes: [
        { leaveType: 'A', policy: SICK },
        { leaveType: 'B', policy: SICK },
      ],
      events: [work(300, 'B')],
    });
    expect(balances).toEqual({ A: 0, B: 10 });
  });

  it('gives each type its own ids, matching a single evaluation of that type', () => {
    const { result } = evaluate({
      leaveTypes: [
        { leaveType: 'A', policy: VACATION },
        { leaveType: 'B', policy: VACATION },
      ],
    });
    const [a, b] = result.ledgers;
    expect(a!.ledgerId).not.toBe(b!.ledgerId);
    expect(a!.entries[0]!.entryId).not.toBe(b!.entries[0]!.entryId);
    expect(a).toEqual(
      evaluatePtoLedger({
        employee: { employeeId: 'emp-types', hireDate: '2025-01-01' },
        leaveType: 'A',
        policy: VACATION,
        events: [],
        asOfDate: '2025-03-31',
      }),
    );
  });

  it('treats event ids as unique across leave types', () => {
    const usage = { id: 'u1', type: 'USAGE' as const, date: '2025-03-31', hours: 8 };
    const vacation = { ...usage, leaveType: 'VACATION' };
    expect(evaluate({ events: [vacation, vacation] }).balances.VACATION).toBe(22);
    expect(() => evaluate({ events: [vacation, { ...usage, leaveType: 'SICK' }] })).toThrow(/u1/);
  });

  it('rejects events without a known leave type', () => {
    const usage = { type: 'USAGE' as const, date: '2025-03-31', hours: 8 };
    expect(() => evaluate({ events: [usage] })).toThrow(/USAGE event on 2025-03-31.*leaveType/);
    expect(() => evaluate({ events: [{ ...usage, leaveType: 'SICKK' }] })).toThrow(/SICKK/);
    expect(() =>
      evaluate({ events: [{ type: 'ACCRUAL', date: '2025-03-31', hours: 8 }] }),
    ).toThrow(/ACCRUAL event on 2025-03-31.*leaveType/);
  });

  it('rejects missing or repeated leave types and names the type in policy errors', () => {
    const vacation = { leaveType: 'VACATION', policy: VACATION };
    expect(() => evaluate({ leaveTypes: [] })).toThrow(/at least one/);
    expect(() => evaluate({ leaveTypes: [vacation, vacation] })).toThrow(/VACATION/);
    expect(() =>
      evaluate({
        leaveTypes: [vacation, { leaveType: 'SICK', policy: { ...SICK, waitingPeriodDays: -1 } }],
      }),
    ).toThrow(/^SICK: waitingPeriodDays/);
  });

  it('rejects a shared rehire opening balance, which can be set per type with an adjustment', () => {
    const rehire = { rehireDate: '2025-03-01' };
    const evaluateRehire = (rehires: object[], events: LeaveTypeEvent[] = []) =>
      evaluate({
        employee: {
          employeeId: 'emp-types',
          hireDate: '2025-01-01',
          terminationDate: '2025-01-31',
          rehires: rehires as [typeof rehire],
        },
        events,
      });
    expect(() => evaluateRehire([{ ...rehire, openingBalanceHours: 8 }])).toThrow(
      /openingBalanceHours.*ADJUSTMENT/,
    );
    expect(
      evaluateRehire(
        [rehire],
        [{ type: 'ADJUSTMENT', date: '2025-03-01', hours: 5, leaveType: 'SICK' }],
      ).balances,
    ).toEqual({ VACATION: 20, SICK: 5 });
  });
});
