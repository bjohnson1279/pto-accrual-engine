import { z } from 'zod';
import type {
  EmployeeProfile,
  EvaluateLeaveLedgersInput,
  EvaluatePtoLedgerInput,
  ForecastPtoRequestsInput,
  LeaveEvent,
  LeaveTypeEvent,
  PtoPolicy,
} from '../domain/types.js';

const ISO_DATE_SCHEMA = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO date string in YYYY-MM-DD format');

export const RoundingModeSchema = z.enum(['HALF_UP', 'HALF_EVEN', 'FLOOR', 'CEIL']);

export const AccrualFrequencySchema = z.enum([
  'WEEKLY',
  'PER_PAY_PERIOD_BIWEEKLY',
  'SEMI_MONTHLY',
  'MONTHLY',
  'QUARTERLY',
  'ANNUAL_GRANT',
  'HOURS_WORKED',
]);

export const ResetBasisSchema = z.enum(['CALENDAR_YEAR', 'HIRE_ANNIVERSARY']);

export const WaitingPeriodModeSchema = z.enum(['PENDING_ACCRUAL', 'NO_ACCRUAL']);

export const LeapYearAnniversaryRuleSchema = z.enum(['FEB_28', 'MAR_01']);

export const TerminationBalanceActionSchema = z.enum(['RETAIN', 'PAY_OUT', 'FORFEIT']);

export const TenureTierSchema = z.strictObject({
  minMonths: z.number().int().min(0),
  annualHours: z.number().min(0),
});

export const PtoPolicySchema: z.ZodType<PtoPolicy> = z
  .strictObject({
    policyId: z.string().min(1).optional(),
    accrualFrequency: AccrualFrequencySchema,
    resetBasis: ResetBasisSchema,
    waitingPeriodDays: z.number().int().min(0),
    waitingPeriodMode: WaitingPeriodModeSchema.optional(),
    tenureTiers: z
      .array(TenureTierSchema)
      .min(1, 'At least one tenure tier is required')
      .refine(
        (tiers) => {
          for (let i = 1; i < tiers.length; i++) {
            if (tiers[i]!.minMonths <= tiers[i - 1]!.minMonths) {
              return false;
            }
          }
          return true;
        },
        { message: 'tenureTiers must be strictly sorted by minMonths ascending' },
      ),
    prorateTenureChanges: z.boolean().optional(),
    excludeUnpaidLeaveFromTenure: z.boolean().optional(),
    terminationBalanceAction: TerminationBalanceActionSchema.optional(),
    payOutEarnedGrantOnly: z.boolean().optional(),
    maxBalanceCapHours: z.number().min(0).optional(),
    maxAnnualAccrualHours: z.number().min(0).optional(),
    maxAnnualUsageHours: z.number().min(0).optional(),
    carryoverCapHours: z.number().min(0).optional(),
    carryoverExpiresAfterMonths: z.number().int().min(1).optional(),
    allowNegativeBalance: z.boolean(),
    maxOverdraftHours: z.number().min(0),
    roundingMode: RoundingModeSchema.optional(),
    leapYearAnniversaryRule: LeapYearAnniversaryRuleSchema.optional(),
    standardAnnualHours: z.number().positive().optional(),
    weeklyAnchorDate: ISO_DATE_SCHEMA.optional(),
    biweeklyAnchorDate: ISO_DATE_SCHEMA.optional(),
  })
  .refine(
    (p) => p.allowNegativeBalance || p.maxOverdraftHours === 0 || p.maxOverdraftHours >= 0,
    { message: 'maxOverdraftHours must be non-negative' },
  );

export const PolicyChangeSchema = z.strictObject({
  effectiveDate: ISO_DATE_SCHEMA,
  policy: PtoPolicySchema,
});

export const FteChangeSchema = z.strictObject({
  effectiveDate: ISO_DATE_SCHEMA,
  fteRatio: z.number().min(0).max(1),
});

export const StatusChangeSchema = z.strictObject({
  effectiveDate: ISO_DATE_SCHEMA,
  status: z.enum(['ACTIVE', 'UNPAID_LEAVE']),
});

export const RehireSchema = z.strictObject({
  rehireDate: ISO_DATE_SCHEMA,
  terminationDate: ISO_DATE_SCHEMA.optional(),
  tenureStartDate: ISO_DATE_SCHEMA.optional(),
  openingBalanceHours: z.number().optional(),
});

export const EmployeeProfileSchema: z.ZodType<EmployeeProfile> = z.object({
  employeeId: z.string().min(1),
  hireDate: ISO_DATE_SCHEMA,
  terminationDate: ISO_DATE_SCHEMA.optional(),
  rehires: z.array(RehireSchema).optional(),
  fteRatio: z.number().min(0).max(1).optional(),
  fteChanges: z.array(FteChangeSchema).optional(),
  statusChanges: z.array(StatusChangeSchema).optional(),
});

export const LeaveEventSchema: z.ZodType<LeaveEvent> = z.discriminatedUnion('type', [
  z.object({
    id: z.string().min(1).optional(),
    type: z.literal('ACCRUAL'),
    date: ISO_DATE_SCHEMA,
    hours: z.number().optional(),
    hoursWorked: z.number().min(0).optional(),
    note: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1).optional(),
    type: z.literal('USAGE'),
    date: ISO_DATE_SCHEMA,
    hours: z.number().min(0),
    note: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1).optional(),
    type: z.literal('ADJUSTMENT'),
    date: ISO_DATE_SCHEMA,
    hours: z.number(),
    reason: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1).optional(),
    type: z.literal('CARRYOVER_RESET'),
    date: ISO_DATE_SCHEMA,
    note: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1).optional(),
    type: z.literal('EXPIRATION'),
    date: ISO_DATE_SCHEMA,
    hours: z.number().min(0),
    note: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1).optional(),
    type: z.literal('VESTING'),
    date: ISO_DATE_SCHEMA,
    note: z.string().optional(),
  }),
]);

const EvaluatePtoLedgerInputObject = z.object({
  employee: EmployeeProfileSchema,
  leaveType: z.string().min(1).optional(),
  policy: PtoPolicySchema,
  policyChanges: z.array(PolicyChangeSchema).optional(),
  events: z.array(LeaveEventSchema),
  asOfDate: ISO_DATE_SCHEMA,
});

export const EvaluatePtoLedgerInputSchema: z.ZodType<EvaluatePtoLedgerInput> =
  EvaluatePtoLedgerInputObject;

export const PtoRequestSchema = z.strictObject({
  requestId: z.string().min(1),
  days: z
    .array(z.strictObject({ date: ISO_DATE_SCHEMA, hours: z.number().positive() }))
    .min(1, 'At least one day is required'),
});

export const ForecastPtoRequestsInputSchema: z.ZodType<ForecastPtoRequestsInput> =
  EvaluatePtoLedgerInputObject.extend({ requests: z.array(PtoRequestSchema) });

export const LeaveTypePlanSchema = z.strictObject({
  leaveType: z.string().min(1),
  policy: PtoPolicySchema,
  policyChanges: z.array(PolicyChangeSchema).optional(),
});

export const LeaveTypeEventSchema: z.ZodType<LeaveTypeEvent> = z.intersection(
  LeaveEventSchema,
  z.object({ leaveType: z.string().min(1).optional() }),
);

export const EvaluateLeaveLedgersInputSchema: z.ZodType<EvaluateLeaveLedgersInput> = z.object({
  employee: EmployeeProfileSchema,
  leaveTypes: z.array(LeaveTypePlanSchema).min(1, 'At least one leave type is required'),
  events: z.array(LeaveTypeEventSchema),
  asOfDate: ISO_DATE_SCHEMA,
});

export function parsePtoPolicy(raw: unknown): PtoPolicy {
  return PtoPolicySchema.parse(raw);
}

export function parseEvaluatePtoLedgerInput(raw: unknown): EvaluatePtoLedgerInput {
  return EvaluatePtoLedgerInputSchema.parse(raw);
}

export function parseEvaluateLeaveLedgersInput(raw: unknown): EvaluateLeaveLedgersInput {
  return EvaluateLeaveLedgersInputSchema.parse(raw);
}

export function parseForecastPtoRequestsInput(raw: unknown): ForecastPtoRequestsInput {
  return ForecastPtoRequestsInputSchema.parse(raw);
}
