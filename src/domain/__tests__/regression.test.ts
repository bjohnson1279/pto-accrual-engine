import { describe, expect, it } from 'vitest';
import { evaluatePtoLedger } from '../engine.js';
import type { EvaluatePtoLedgerInput, PtoPolicy } from '../types.js';

// Full-output baselines, ids included. New optional inputs must not change these:
// a snapshot diff here means existing callers would see different results.

const policy = (overrides: Partial<PtoPolicy> = {}): PtoPolicy => ({
  policyId: 'baseline',
  accrualFrequency: 'MONTHLY',
  resetBasis: 'CALENDAR_YEAR',
  waitingPeriodDays: 0,
  tenureTiers: [
    { minMonths: 0, annualHours: 100 },
    { minMonths: 12, annualHours: 160 },
  ],
  allowNegativeBalance: false,
  maxOverdraftHours: 0,
  ...overrides,
});

const CASES: Record<string, EvaluatePtoLedgerInput> = {
  'monthly, mid-month hire, tier change, caps and carryover': {
    employee: { employeeId: 'e1', hireDate: '2024-06-17' },
    policy: policy({ maxBalanceCapHours: 60, carryoverCapHours: 20 }),
    events: [
      { id: 'u1', type: 'USAGE', date: '2024-11-05', hours: 8 },
      { id: 'u2', type: 'USAGE', date: '2025-02-03', hours: 400 },
      { type: 'ADJUSTMENT', date: '2025-03-01', hours: 2.5, reason: 'correction' },
    ],
    asOfDate: '2025-08-31',
  },
  'part-time semi-monthly with FLOOR rounding and mid-period termination': {
    employee: {
      employeeId: 'e2',
      hireDate: '2025-01-09',
      terminationDate: '2025-05-20',
      fteRatio: 0.6,
    },
    policy: policy({ accrualFrequency: 'SEMI_MONTHLY', roundingMode: 'FLOOR' }),
    events: [{ type: 'USAGE', date: '2025-06-01', hours: 4 }],
    asOfDate: '2025-12-31',
  },
  'part-time biweekly with waiting period and overdraft': {
    employee: { employeeId: 'e3', hireDate: '2025-01-08', fteRatio: 0.75 },
    policy: policy({
      accrualFrequency: 'PER_PAY_PERIOD_BIWEEKLY',
      biweeklyAnchorDate: '2025-01-03',
      waitingPeriodDays: 60,
      allowNegativeBalance: true,
      maxOverdraftHours: 16,
      roundingMode: 'HALF_EVEN',
    }),
    events: [
      { type: 'USAGE', date: '2025-02-03', hours: 8 },
      { type: 'USAGE', date: '2025-04-01', hours: 24 },
    ],
    asOfDate: '2025-07-31',
  },
  'hours worked, leap-day hire, anniversary reset': {
    employee: { employeeId: 'e4', hireDate: '2024-02-29', fteRatio: 0.5 },
    policy: policy({
      accrualFrequency: 'HOURS_WORKED',
      resetBasis: 'HIRE_ANNIVERSARY',
      carryoverCapHours: 5,
    }),
    events: [
      { type: 'ACCRUAL', date: '2024-07-31', hoursWorked: 173 },
      { type: 'ACCRUAL', date: '2025-04-30', hoursWorked: 80 },
      { type: 'ACCRUAL', date: '2025-05-01', hours: 3 },
    ],
    asOfDate: '2025-06-30',
  },
};

describe('Regression baselines for inputs without dated history', () => {
  it.each(Object.entries(CASES))('%s', (_name, input) => {
    const { exact: _exact, ...output } = evaluatePtoLedger(input);
    expect(output).toMatchSnapshot();
  });
});
