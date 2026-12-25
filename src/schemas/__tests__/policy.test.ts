import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEvaluatePtoLedgerInput, parsePtoPolicy } from '../policy.js';

describe('Zod policy & input schemas', () => {
  it('validates a well-formed PtoPolicy', () => {
    const policy = parsePtoPolicy({
      policyId: 'us-salaried-2025',
      accrualFrequency: 'MONTHLY',
      resetBasis: 'CALENDAR_YEAR',
      waitingPeriodDays: 90,
      tenureTiers: [
        { minMonths: 0, annualHours: 120 },
        { minMonths: 36, annualHours: 160 },
      ],
      maxBalanceCapHours: 240,
      carryoverCapHours: 40,
      allowNegativeBalance: false,
      maxOverdraftHours: 0,
    });
    expect(policy.policyId).toBe('us-salaried-2025');
  });

  it('rejects unsorted tenureTiers and invalid ISO dates', () => {
    expect(() =>
      parsePtoPolicy({
        accrualFrequency: 'MONTHLY',
        resetBasis: 'CALENDAR_YEAR',
        waitingPeriodDays: 0,
        tenureTiers: [
          { minMonths: 36, annualHours: 160 },
          { minMonths: 0, annualHours: 120 },
        ],
        allowNegativeBalance: false,
        maxOverdraftHours: 0,
      }),
    ).toThrow(/sorted/i);

    expect(() =>
      parseEvaluatePtoLedgerInput({
        employee: { employeeId: 'e1', hireDate: '01/15/2025' },
        policy: {
          accrualFrequency: 'MONTHLY',
          resetBasis: 'CALENDAR_YEAR',
          waitingPeriodDays: 0,
          tenureTiers: [{ minMonths: 0, annualHours: 120 }],
          allowNegativeBalance: false,
          maxOverdraftHours: 0,
        },
        events: [],
        asOfDate: '2025-12-31',
      }),
    ).toThrow(/YYYY-MM-DD/);
  });

  it('rejects unknown policy and tenure tier fields instead of dropping them', () => {
    const policy = {
      accrualFrequency: 'MONTHLY',
      resetBasis: 'CALENDAR_YEAR',
      waitingPeriodDays: 0,
      tenureTiers: [{ minMonths: 0, annualHours: 120 }],
      allowNegativeBalance: false,
      maxOverdraftHours: 0,
    };
    expect(() => parsePtoPolicy({ ...policy, carryoverCap: 40 })).toThrow(/carryoverCap/);
    expect(() =>
      parsePtoPolicy({
        ...policy,
        tenureTiers: [{ minMonths: 0, annualHours: 120, maxCap: 40 }],
      }),
    ).toThrow(/maxCap/);
  });

  it('applies the same strict policy schema inside policyChanges', () => {
    const policy = {
      accrualFrequency: 'MONTHLY',
      resetBasis: 'CALENDAR_YEAR',
      waitingPeriodDays: 0,
      tenureTiers: [{ minMonths: 0, annualHours: 120 }],
      allowNegativeBalance: false,
      maxOverdraftHours: 0,
    };
    const parse = (changed: object) =>
      parseEvaluatePtoLedgerInput({
        employee: { employeeId: 'e1', hireDate: '2025-01-01' },
        policy,
        policyChanges: [{ effectiveDate: '2025-07-01', policy: changed }],
        events: [],
        asOfDate: '2025-12-31',
      });
    expect(parse(policy).policyChanges).toHaveLength(1);
    expect(() => parse({ ...policy, carryoverCap: 40 })).toThrow(/carryoverCap/);
  });

  it('accepts unpaid leave status changes and rejects unsupported statuses', () => {
    const parse = (status: string) =>
      parseEvaluatePtoLedgerInput({
        employee: {
          employeeId: 'e1',
          hireDate: '2025-01-01',
          statusChanges: [{ effectiveDate: '2025-03-01', status }],
        },
        policy: {
          accrualFrequency: 'MONTHLY',
          resetBasis: 'CALENDAR_YEAR',
          waitingPeriodDays: 0,
          tenureTiers: [{ minMonths: 0, annualHours: 120 }],
          excludeUnpaidLeaveFromTenure: true,
          allowNegativeBalance: false,
          maxOverdraftHours: 0,
        },
        events: [],
        asOfDate: '2025-12-31',
      });
    expect(parse('UNPAID_LEAVE').employee.statusChanges).toHaveLength(1);
    expect(() => parse('TERMINATED')).toThrow(/statusChanges/);
  });
});

describe('Strict Zero-I/O boundary in src/domain/', () => {
  it('only imports decimal.js, luxon, node:crypto, and internal domain modules', () => {
    const domainDir = join(process.cwd(), 'src', 'domain');
    const files = readdirSync(domainDir).filter((f) => f.endsWith('.ts'));
    const allowedExternal = new Set(['decimal.js', 'luxon', 'node:crypto']);
    const importRegex = /from\s+['"]([^'"]+)['"]/g;

    for (const file of files) {
      const content = readFileSync(join(domainDir, file), 'utf8');
      for (const match of content.matchAll(importRegex)) {
        const spec = match[1]!;
        if (spec.startsWith('./')) {
          continue;
        }
        expect(
          allowedExternal.has(spec),
          `Forbidden import "${spec}" in src/domain/${file}`,
        ).toBe(true);
      }
    }
  });

  it('accepts every accrual frequency and a weekly anchor date', () => {
    for (const accrualFrequency of ['WEEKLY', 'QUARTERLY', 'ANNUAL_GRANT']) {
      const policy = parsePtoPolicy({
        accrualFrequency,
        resetBasis: 'CALENDAR_YEAR',
        waitingPeriodDays: 0,
        tenureTiers: [{ minMonths: 0, annualHours: 120 }],
        allowNegativeBalance: false,
        maxOverdraftHours: 0,
        weeklyAnchorDate: '2025-01-06',
      });
      expect(policy.accrualFrequency).toBe(accrualFrequency);
    }
  });

  it('requires carryoverExpiresAfterMonths to be a positive whole number', () => {
    const parse = (carryoverExpiresAfterMonths: number) =>
      parsePtoPolicy({
        accrualFrequency: 'MONTHLY',
        resetBasis: 'CALENDAR_YEAR',
        waitingPeriodDays: 0,
        tenureTiers: [{ minMonths: 0, annualHours: 120 }],
        carryoverExpiresAfterMonths,
        allowNegativeBalance: false,
        maxOverdraftHours: 0,
      });
    expect(parse(3).carryoverExpiresAfterMonths).toBe(3);
    expect(() => parse(0)).toThrow(/carryoverExpiresAfterMonths/);
    expect(() => parse(1.5)).toThrow(/carryoverExpiresAfterMonths/);
  });

  it('accepts payOutEarnedGrantOnly as a boolean', () => {
    const parse = (payOutEarnedGrantOnly: unknown) =>
      parsePtoPolicy({
        accrualFrequency: 'ANNUAL_GRANT',
        resetBasis: 'CALENDAR_YEAR',
        waitingPeriodDays: 0,
        tenureTiers: [{ minMonths: 0, annualHours: 120 }],
        terminationBalanceAction: 'PAY_OUT',
        payOutEarnedGrantOnly,
        allowNegativeBalance: false,
        maxOverdraftHours: 0,
      });
    expect(parse(true).payOutEarnedGrantOnly).toBe(true);
    expect(() => parse('yes')).toThrow(/payOutEarnedGrantOnly/);
  });

  it('accepts annual limits and rejects negative ones', () => {
    const parse = (limits: object) =>
      parsePtoPolicy({
        accrualFrequency: 'HOURS_WORKED',
        resetBasis: 'CALENDAR_YEAR',
        waitingPeriodDays: 0,
        tenureTiers: [{ minMonths: 0, annualHours: 1 }],
        standardAnnualHours: 30,
        allowNegativeBalance: false,
        maxOverdraftHours: 0,
        ...limits,
      });
    expect(parse({ maxAnnualAccrualHours: 40, maxAnnualUsageHours: 40 })).toMatchObject({
      maxAnnualAccrualHours: 40,
      maxAnnualUsageHours: 40,
    });
    expect(() => parse({ maxAnnualAccrualHours: -1 })).toThrow(/maxAnnualAccrualHours/);
    expect(() => parse({ maxAnnualUsageHours: -1 })).toThrow(/maxAnnualUsageHours/);
  });

  it('accepts rehires and rejects unknown rehire fields', () => {
    const parse = (rehire: object) =>
      parseEvaluatePtoLedgerInput({
        employee: {
          employeeId: 'e1',
          hireDate: '2023-01-01',
          terminationDate: '2024-06-30',
          rehires: [{ rehireDate: '2025-02-10', ...rehire }],
        },
        policy: {
          accrualFrequency: 'MONTHLY',
          resetBasis: 'CALENDAR_YEAR',
          waitingPeriodDays: 0,
          tenureTiers: [{ minMonths: 0, annualHours: 120 }],
          allowNegativeBalance: false,
          maxOverdraftHours: 0,
        },
        events: [],
        asOfDate: '2025-12-31',
      });
    expect(parse({ openingBalanceHours: 16 }).employee.rehires).toHaveLength(1);
    expect(() => parse({ openingBalance: 16 })).toThrow(/openingBalance/);
  });
});
