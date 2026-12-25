import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';

describe('pto-accrual-engine :: Fastify API adapter (buildApp)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  it('serves GET /health', async () => {
    app = buildApp({ logger: false, enableDocs: false });
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      service: 'pto-accrual-engine',
    });
  });

  it('evaluates a valid PTO ledger request at POST /v1/pto/evaluate', async () => {
    app = buildApp({ logger: false, enableDocs: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/pto/evaluate',
      payload: {
        employee: {
          employeeId: 'emp-api-1',
          hireDate: '2025-01-16',
          fteRatio: 1.0,
        },
        policy: {
          policyId: 'us-standard-2025',
          accrualFrequency: 'MONTHLY',
          resetBasis: 'CALENDAR_YEAR',
          waitingPeriodDays: 0,
          tenureTiers: [{ minMonths: 0, annualHours: 120 }],
          allowNegativeBalance: false,
          maxOverdraftHours: 0,
        },
        events: [],
        asOfDate: '2025-01-31',
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.employeeId).toBe('emp-api-1');
    expect(body.currentBalanceHours).toBe(5.1613);
    expect(body.ledgerId).toMatch(/^[a-f0-9]{64}$/);
    expect(body.auditTrail.some((a: { code: string }) => a.code === 'MID_PERIOD_PRORATION')).toBe(
      true,
    );
  });

  it('forecasts pending requests at POST /v1/pto/forecast', async () => {
    app = buildApp({ logger: false, enableDocs: true });
    const forecast = (request: object) =>
      app!.inject({
        method: 'POST',
        url: '/v1/pto/forecast',
        payload: {
          employee: { employeeId: 'emp-forecast', hireDate: '2025-01-01' },
          policy: {
            accrualFrequency: 'MONTHLY',
            resetBasis: 'CALENDAR_YEAR',
            waitingPeriodDays: 0,
            tenureTiers: [{ minMonths: 0, annualHours: 120 }],
            allowNegativeBalance: false,
            maxOverdraftHours: 0,
          },
          events: [],
          requests: [request],
          asOfDate: '2025-01-31',
        },
      });

    const res = await forecast({ requestId: 'r1', days: [{ date: '2025-03-31', hours: 24 }] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      currentBalanceHours: 10,
      requests: [{ requestId: 'r1', status: 'COVERED', balanceAfterHours: 6 }],
    });

    expect((await forecast({ requestId: 'r1', days: [] })).statusCode).toBe(400);

    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.json().paths).toHaveProperty('/v1/pto/forecast');
  });

  it('evaluates several leave types at POST /v1/leave/evaluate', async () => {
    app = buildApp({ logger: false, enableDocs: true });
    const policy = {
      accrualFrequency: 'MONTHLY',
      resetBasis: 'CALENDAR_YEAR',
      waitingPeriodDays: 0,
      tenureTiers: [{ minMonths: 0, annualHours: 120 }],
      allowNegativeBalance: false,
      maxOverdraftHours: 0,
    };
    const evaluate = (event: object) =>
      app!.inject({
        method: 'POST',
        url: '/v1/leave/evaluate',
        payload: {
          employee: { employeeId: 'emp-multi', hireDate: '2025-01-01' },
          leaveTypes: [
            { leaveType: 'VACATION', policy },
            { leaveType: 'SICK', policy },
          ],
          events: [event],
          asOfDate: '2025-01-31',
        },
      });

    const usage = { type: 'USAGE', date: '2025-01-31', hours: 4 };
    const res = await evaluate({ ...usage, leaveType: 'SICK' });
    expect(res.statusCode).toBe(200);
    const { ledgers } = res.json();
    expect(
      ledgers.map((l: { leaveType: string; currentBalanceHours: number }) => [
        l.leaveType,
        l.currentBalanceHours,
      ]),
    ).toEqual([
      ['VACATION', 10],
      ['SICK', 6],
    ]);
    expect(ledgers[0]).not.toHaveProperty('exact');

    const missingType = await evaluate(usage);
    expect(missingType.statusCode).toBe(422);
    expect(missingType.json().detail).toContain('leaveType');

    const docs = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(docs.json().paths).toHaveProperty('/v1/leave/evaluate');
  });

  it('returns RFC 7807 400 problem+json on Zod validation failure', async () => {
    app = buildApp({ logger: false, enableDocs: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/pto/evaluate',
      payload: {
        employee: { employeeId: 'emp-bad', hireDate: 'not-a-date' },
        policy: {},
        events: [],
        asOfDate: '2025-01-31',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(400);
    expect(body.title).toBe('Validation Error');
  });

  it('returns 400 naming the field when a policy field is misspelled', async () => {
    app = buildApp({ logger: false, enableDocs: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/pto/evaluate',
      payload: {
        employee: { employeeId: 'emp-typo', hireDate: '2025-01-01' },
        policy: {
          accrualFrequency: 'MONTHLY',
          resetBasis: 'CALENDAR_YEAR',
          waitingPeriodDays: 0,
          tenureTiers: [{ minMonths: 0, annualHours: 120 }],
          carryoverCap: 40,
          allowNegativeBalance: false,
          maxOverdraftHours: 0,
        },
        events: [],
        asOfDate: '2025-01-31',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().detail).toContain('carryoverCap');
  });

  it('accepts employee.fteChanges and rejects misspelled fields inside it', async () => {
    app = buildApp({ logger: false, enableDocs: false });
    const evaluate = (fteChange: Record<string, unknown>) =>
      app!.inject({
        method: 'POST',
        url: '/v1/pto/evaluate',
        payload: {
          employee: { employeeId: 'emp-fte', hireDate: '2025-01-01', fteChanges: [fteChange] },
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
        },
      });

    const ok = await evaluate({ effectiveDate: '2025-07-01', fteRatio: 0.5 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().currentBalanceHours).toBe(90);

    const typo = await evaluate({ effectiveDate: '2025-07-01', fteRatio: 0.5, endDate: '2025-08-01' });
    expect(typo.statusCode).toBe(400);
    expect(typo.json().detail).toContain('endDate');
  });

  it('returns RFC 7807 422 problem+json on domain RangeError (e.g., terminationDate before hireDate)', async () => {
    app = buildApp({ logger: false, enableDocs: false });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/pto/evaluate',
      payload: {
        employee: {
          employeeId: 'emp-bad-term',
          hireDate: '2025-06-01',
          terminationDate: '2025-01-01',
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
        asOfDate: '2025-06-30',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.status).toBe(422);
    expect(body.title).toBe('Domain Rule Violation');
  });

  it('serves OpenAPI specification at /docs/json when enableDocs is true', async () => {
    app = buildApp({ logger: false, enableDocs: true });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/docs/json' });

    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/v1/pto/evaluate']).toBeDefined();
  });
});
