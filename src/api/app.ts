import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { evaluatePtoLedger } from '../domain/engine.js';
import { forecastPtoRequests } from '../domain/forecast.js';
import { evaluateLeaveLedgers } from '../domain/leave-types.js';
import {
  EvaluateLeaveLedgersInputSchema,
  EvaluatePtoLedgerInputSchema,
  ForecastPtoRequestsInputSchema,
} from '../schemas/policy.js';

export interface BuildAppOptions {
  logger?: boolean;
  enableDocs?: boolean;
}

const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('pto-accrual-engine'),
});

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const logger = options.logger ?? true;
  const enableDocs = options.enableDocs ?? process.env.ENABLE_DOCS !== 'false';

  const app = Fastify({ logger });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  if (enableDocs) {
    app.register(swagger, {
      openapi: {
        info: {
          title: 'PTO Accrual Engine API',
          description:
            'Deterministic, zero-I/O HRIS PTO and leave accrual ledger evaluation API.',
          version: '1.0.0',
        },
      },
      transform: jsonSchemaTransform,
    });

    app.register(swaggerUi, {
      routePrefix: '/docs',
    });
  }

  // RFC 7807 Problem Details error handler
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation) {
      return reply
        .code(400)
        .type('application/problem+json')
        .send({
          type: 'https://pto-accrual-engine.dev/problems/validation-error',
          title: 'Validation Error',
          status: 400,
          detail: error.message,
          instance: request.url,
          errors: error.validation,
        });
    }

    if (error instanceof RangeError) {
      return reply
        .code(422)
        .type('application/problem+json')
        .send({
          type: 'https://pto-accrual-engine.dev/problems/domain-error',
          title: 'Domain Rule Violation',
          status: 422,
          detail: error.message,
          instance: request.url,
        });
    }

    const statusCode = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    return reply
      .code(statusCode)
      .type('application/problem+json')
      .send({
        type: 'https://pto-accrual-engine.dev/problems/internal-error',
        title: statusCode === 500 ? 'Internal Server Error' : error.name,
        status: statusCode,
        detail: statusCode === 500 ? 'An unexpected error occurred.' : error.message,
        instance: request.url,
      });
  });

  app.register(async (instance) => {
    const typedApp = instance.withTypeProvider<ZodTypeProvider>();

    typedApp.get(
      '/health',
      {
        schema: {
          summary: 'Health check',
          response: {
            200: HealthResponseSchema,
          },
        },
      },
      async () => ({
        status: 'ok' as const,
        service: 'pto-accrual-engine' as const,
      }),
    );

    typedApp.post(
      '/v1/pto/evaluate',
      {
        schema: {
          summary: 'Evaluate deterministic PTO ledger',
          body: EvaluatePtoLedgerInputSchema,
        },
      },
      async (request) => {
        const result = evaluatePtoLedger(request.body);
        const { exact: _exact, ...serializable } = result;
        return serializable;
      },
    );

    typedApp.post(
      '/v1/pto/forecast',
      {
        schema: {
          summary: 'Check whether pending requests will be covered on their dates',
          body: ForecastPtoRequestsInputSchema,
        },
      },
      async (request) => forecastPtoRequests(request.body),
    );

    typedApp.post(
      '/v1/leave/evaluate',
      {
        schema: {
          summary: 'Evaluate a separate ledger for each leave type of one employee',
          body: EvaluateLeaveLedgersInputSchema,
        },
      },
      async (request) => {
        const { ledgers, ...result } = evaluateLeaveLedgers(request.body);
        return {
          ...result,
          ledgers: ledgers.map(({ exact: _exact, ...serializable }) => serializable),
        };
      },
    );
  });

  return app;
}
