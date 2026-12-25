# pto-accrual-engine

Pure, zero-I/O, deterministic TypeScript library for HRIS PTO and leave accrual calculations.

## Zero-I/O Architecture Boundary

All core accrual math and ledger evaluation lives inside `src/domain/` under a **strict zero-I/O boundary**:
- Allowed imports in `src/domain/`: `decimal.js` (4-decimal fixed-precision `Hours` arithmetic), `luxon` (UTC calendar-date math), `node:crypto` (`createHash` for deterministic SHA-256 `ledgerId` and `entryId` generation), and internal `./` domain modules.
- No filesystem, network, database, clock (`Date.now()`), or environment reads ever occur in `src/domain/`.
- Data-driven policy & input validation lives at the boundary in `src/schemas/` using `zod`.

## Evaluation Flow

```mermaid
flowchart LR
    A[Policy Config + Employee + Leave Events] --> B[Zod Schema Validation<br/>src/schemas/policy.ts]
    B --> C[Zero-I/O Domain Engine<br/>src/domain/engine.ts]
    C --> D[Deterministic Ledger<br/>ledgerId + Balances + LedgerEntry[]]
    C --> E[Itemized AuditTrail<br/>Proration, Tiers, Caps, Resets, Overdrafts]
```

## Sample Input & Output

### Input

```json
{
  "employee": {
    "employeeId": "emp-042",
    "hireDate": "2025-01-16",
    "fteRatio": 1.0
  },
  "policy": {
    "policyId": "us-standard-2025",
    "accrualFrequency": "MONTHLY",
    "resetBasis": "CALENDAR_YEAR",
    "waitingPeriodDays": 0,
    "tenureTiers": [
      { "minMonths": 0, "annualHours": 120 },
      { "minMonths": 36, "annualHours": 160 },
      { "minMonths": 60, "annualHours": 200 }
    ],
    "maxBalanceCapHours": 240,
    "carryoverCapHours": 40,
    "allowNegativeBalance": false,
    "maxOverdraftHours": 0,
    "roundingMode": "HALF_UP"
  },
  "events": [],
  "asOfDate": "2025-01-31"
}
```

### Output

```json
{
  "ledgerId": "<sha256-of-canonical-input>",
  "employeeId": "emp-042",
  "policyId": "us-standard-2025",
  "asOfDate": "2025-01-31",
  "currentBalanceHours": 5.1613,
  "pendingVestingHours": 0,
  "ytdAccruedHours": 5.1613,
  "ytdUsedHours": 0,
  "ytdExpiredHours": 0,
  "entries": [
    {
      "entryId": "le_...",
      "date": "2025-01-31",
      "type": "ACCRUAL",
      "deltaHours": 5.1613,
      "balanceAfterHours": 5.1613,
      "ruleId": "ACCRUAL_MONTHLY_T0M"
    }
  ],
  "auditTrail": [
    {
      "date": "2025-01-31",
      "code": "MID_PERIOD_PRORATION",
      "ruleId": "MID_PERIOD_PRORATION",
      "message": "Pro-rated accrual for 16/31 active days in period 2025-01-01..2025-01-31",
      "details": {
        "activeDays": 16,
        "totalPeriodDays": 31,
        "periodStart": "2025-01-01",
        "periodEnd": "2025-01-31",
        "proratedHours": 5.1613
      }
    }
  ]
}
```

## Input Rules

- **Event ids are idempotency keys.** An exact repeat of an event with the same `id` is ignored and audited as `DUPLICATE_EVENT_IGNORED`. Reusing an `id` for different content throws a `RangeError` (HTTP 422). Events without an `id` are never deduplicated.
- **Unknown policy fields are rejected.** Schema validation fails (HTTP 400) on an unrecognized field in `policy` or `policy.tenureTiers`.
- **A `VESTING` event dated before the scheduled vesting date ends the waiting period early.**

## Multiple Leave Types

Use `evaluateLeaveLedgers`, or `POST /v1/leave/evaluate`, to get separate balances for vacation, sick leave and any other type in one call. Each type has its own policy, and you choose the names:

```json
{
  "employee": { "employeeId": "emp-042", "hireDate": "2025-01-01" },
  "leaveTypes": [
    { "leaveType": "VACATION", "policy": { "...": "..." } },
    { "leaveType": "SICK", "policy": { "...": "..." }, "policyChanges": [] }
  ],
  "events": [
    { "type": "ACCRUAL", "date": "2025-01-31", "hoursWorked": 160 },
    { "type": "USAGE", "date": "2025-02-03", "hours": 8, "leaveType": "SICK" }
  ],
  "asOfDate": "2025-02-28"
}
```

The result has `employeeId`, `asOfDate` and `ledgers`: one ledger per type, in the order given, each with its `leaveType`.

- Every event needs a `leaveType`, with one exception. An `ACCRUAL` event with `hoursWorked` and no `leaveType` counts for every type whose policy uses `HOURS_WORKED` on that date, so hours are sent once.
- Types do not affect each other. For example, usage over the sick leave balance is not taken from vacation.
- Event ids must be unique across all types.
- `rehires.openingBalanceHours` is rejected here, because it cannot apply to every type. Use an `ADJUSTMENT` event for each type on the rehire date.

## Pending Requests

Use `forecastPtoRequests`, or `POST /v1/pto/forecast`, to check whether pending time off will be covered. The input is the same as for a ledger, plus `requests`:

```json
"events": [{ "id": "trip", "type": "USAGE", "date": "2025-08-04", "hours": 40 }],
"requests": [
  {
    "requestId": "req-17",
    "days": [
      { "date": "2025-07-03", "hours": 8 },
      { "date": "2025-07-07", "hours": 8 }
    ]
  }
],
"asOfDate": "2025-06-15"
```

Each request comes back as `COVERED` or `NOT_COVERED`, with the projected balance on its last day and a list of `problems`.

- The forecast includes accrual, resets, expirations and policy changes up to each date. `USAGE` events after `asOfDate` count as time already booked.
- A request is covered only if every day fits and no time already booked would lose its hours. `affects` in each problem says whose hours fall short.
- Requests are checked in the order given. Each covered request holds its hours, and one that is not covered holds none.
- With `HOURS_WORKED`, future hours are unknown. Add `ACCRUAL` events for expected hours, or the forecast assumes none.
- Nothing is approved or stored. Once a request is approved, send its days as `USAGE` events.
- For several leave types, make one call per type.

## Accrual Frequencies

`accrualFrequency` in the policy decides when hours are credited:

| Value | Credited |
|---|---|
| `WEEKLY` | 1/52 of `annualHours` at the end of each 7-day period, counted from `weeklyAnchorDate` |
| `PER_PAY_PERIOD_BIWEEKLY` | 1/26 at the end of each 14-day period, counted from `biweeklyAnchorDate` |
| `SEMI_MONTHLY` | 1/24 on the 15th and the last day of each month |
| `MONTHLY` | 1/12 on the last day of each month |
| `QUARTERLY` | 1/4 on the last day of each calendar quarter |
| `ANNUAL_GRANT` | All of `annualHours` up front, on the first day of each policy year |
| `HOURS_WORKED` | Per hour worked, from `ACCRUAL` events |

Both anchor dates default to January 1 of the hire year.

### Annual Grants

The policy year follows `resetBasis`, and the grant posts after that day's carryover reset. For use-it-or-lose-it, set `carryoverCapHours` to 0.

- With `CALENDAR_YEAR`, a mid-year hire gets a grant on the hire date, pro-rated by the days left in the year.
- The tenure tier and FTE ratio on the grant date set the size. Later changes do not adjust it, and `prorateTenureChanges` has no effect. Use an `ADJUSTMENT` event to correct a grant.
- A grant due during unpaid leave, or during a `NO_ACCRUAL` waiting period, posts when that ends, pro-rated from that day. Leave that starts after the grant does not reduce it.
- A grant covers its whole policy year. If the policy changes before then, nothing more is scheduled until that year ends.
- By default, `terminationBalanceAction` applies to the whole balance, including hours granted for the rest of the year. See [Balance at Termination](#balance-at-termination) to pay out only the earned share.

## Annual Limits

Two optional policy settings limit a policy year, which follows `resetBasis`:

| Setting | Effect |
|---|---|
| `maxAnnualAccrualHours` | Accrual stops at this many hours for the year, even after some are used. The rest is not credited and is audited as `ANNUAL_ACCRUAL_CAP_CLIPPED`. |
| `maxAnnualUsageHours` | Usage that would pass this total is rejected in full and audited as `ANNUAL_USAGE_CAP_REJECTED`, with the hours still available. |

`maxBalanceCapHours` is separate: it limits the balance at any one time, and accrual resumes once hours are used.

Many sick leave laws use these limits. For one hour per 30 worked, up to 40 a year:

```json
"accrualFrequency": "HOURS_WORKED",
"tenureTiers": [{ "minMonths": 0, "annualHours": 1 }],
"standardAnnualHours": 30,
"maxAnnualAccrualHours": 40,
"maxAnnualUsageHours": 40
```

- `ADJUSTMENT` events do not count toward either limit, and carried hours do not count as accrued.
- Limits are not scaled by FTE.
- A rehire in the same policy year continues that year's totals.
- The engine does not know any state's rules. Check the limits for each location before setting them.

## Expiring Carryover

`carryoverCapHours` limits how many hours carry into a new policy year. Set `carryoverExpiresAfterMonths` to also give the carried hours a use-by date:

```json
"carryoverCapHours": 40,
"carryoverExpiresAfterMonths": 3
```

With a January 1 reset, March 31 is the last day to use them. What is left is removed on April 1, before that day's usage, with an `EXPIRATION` entry and a `CARRYOVER_EXPIRED` audit row.

- Usage, negative adjustments and `EXPIRATION` events take the hours that expire soonest first.
- Each year's carried hours keep the use-by date set when they were carried, even if the policy changes later.
- `expiringCarryover` in the result lists the hours that still have a use-by date. It is omitted when there are none.
- Use-by dates end at termination. Hours retained for a rehire do not expire until they are carried again.

## Mid-Period Tenure Increases

By default, a tenure tier reached partway through an accrual period applies to the whole period. Set `"prorateTenureChanges": true` in the policy to apply it only from the day it is reached. Each part then accrues by its share of days, with one `TENURE_CHANGE_PRORATION` audit row per part. `HOURS_WORKED` accrual is not affected: it uses the tier on the event date.

## FTE Changes

`employee.fteRatio` applies from the hire date. Add later changes with `fteChanges`:

```json
"fteRatio": 1.0,
"fteChanges": [{ "effectiveDate": "2025-07-16", "fteRatio": 0.5 }]
```

`effectiveDate` is the first day of the new ratio. When a change falls inside an accrual period, each part accrues by its share of days and the total is rounded once. The ledger still has one entry for the period, and the audit trail has one `FTE_CHANGE_PRORATION` row per part. Changes must be in ascending date order and after the hire date. `HOURS_WORKED` accrual ignores FTE.

## Unpaid Leave

Use `employee.statusChanges` for moves into and out of unpaid leave. Each `effectiveDate` is the first day of the new status, so the `ACTIVE` date is the day the employee returns:

```json
"statusChanges": [
  { "effectiveDate": "2025-03-11", "status": "UNPAID_LEAVE" },
  { "effectiveDate": "2025-05-21", "status": "ACTIVE" }
]
```

- Scheduled accrual stops on leave days, pro-rated by day, and the balance is kept.
- Usage dated during leave is blocked and audited as `UNPAID_LEAVE_USAGE_BLOCKED`.
- `ACCRUAL` events are still credited during leave, since they record hours supplied by the caller.
- Carryover resets, expirations and the waiting period stay on schedule.
- Leave counts toward tenure. Set `"excludeUnpaidLeaveFromTenure": true` in the policy to move each later tenure tier back one day per day of leave. Anniversary resets still use the original hire date.

## Balance at Termination

`terminationBalanceAction` in the policy decides what happens to a positive balance on `employee.terminationDate`, after that day's accrual and usage:

| Value | Effect |
|---|---|
| `RETAIN` (default) | The balance stays on the ledger. |
| `PAY_OUT` | A `PAYOUT` entry takes the balance to zero. The engine works in hours, so apply the pay rate to that entry. |
| `FORFEIT` | An `EXPIRATION` entry takes the balance to zero. Many jurisdictions restrict this. |

With `PAY_OUT` and an `ANNUAL_GRANT` policy, set `"payOutEarnedGrantOnly": true` to pay out only what was earned by the termination date (default `false`):

- The grant is earned evenly by day, from the grant date to the end of the policy year. Unpaid leave days count as earned.
- The unearned share is removed first with an `EXPIRATION` entry, audited as `UNEARNED_GRANT_REMOVED`. What is left is paid out, including carried hours.
- Used hours come out of the earned share. If the employee used more than they earned, nothing is paid out and the excess is not charged back.

A negative balance is never settled. Hours still in the waiting period are not paid out or forfeited: they stay in `pendingVestingHours` for the caller to handle.

## Rehires

Add each later employment to `employee.rehires`. The one before it needs a `terminationDate`:

```json
"hireDate": "2023-01-01",
"terminationDate": "2024-06-30",
"rehires": [{ "rehireDate": "2025-02-10", "tenureStartDate": "2023-08-14", "openingBalanceHours": 16 }]
```

| Field | Default | Effect |
|---|---|---|
| `openingBalanceHours` | What is left on the ledger | Sets the balance on the rehire date. With `RETAIN`, the default is the full old balance. |
| `tenureStartDate` | `rehireDate` | Tenure tiers and `HIRE_ANNIVERSARY` resets count from this date. Use an earlier date to credit prior service. |
| `terminationDate` | None | Last day of this employment. |

- Nothing accrues between employments, no carryover reset runs, and events dated there are ignored and audited as `POST_TERMINATION_EVENT_IGNORED`.
- The ledger gets one `REHIRE` entry, and the audit trail gets a `REHIRED` row with the old and new balances.
- A new waiting period starts. To waive it, add a `VESTING` event on the rehire date. Hours still pending from the earlier employment lapse.
- Year-to-date totals restart if a new policy year began while the employee was away.
- Unpaid leave ends at termination, so a rehired employee starts active.
- A rehire dated after `asOfDate` is not applied.

## Policy Changes

`policy` applies from the hire date. Add later changes with the top-level `policyChanges`, each carrying the complete new policy:

```json
"policyChanges": [{ "effectiveDate": "2025-07-01", "policy": { "policyId": "us-standard-2025-b", "...": "..." } }]
```

- The old policy's last accrual period closes the day before `effectiveDate`. If the change falls mid-period, both sides are pro-rated and posted as separate entries.
- Caps, carryover, overdraft, rounding and reset basis come from the policy in force on the day they are applied. A change dated January 1 therefore governs that day's calendar-year carryover.
- A lower balance cap stops new accrual but never removes earned hours.
- Waiting period settings come only from the policy in force at hire or rehire.
- The result's `policyId` is the policy in force at `asOfDate`, or at termination if that is earlier.

## Deployment Targets

This repository follows the **single zero-I/O core, multi-adapter** pattern and supports four usage/deployment targets:

### 1. Importable TypeScript / ESM Library (Zero HTTP Dependencies)

```ts
import { evaluatePtoLedger } from 'pto-accrual-engine';
import { parsePtoPolicy } from 'pto-accrual-engine/schemas';

const policy = parsePtoPolicy({ /* ... */ });
const ledger = evaluatePtoLedger({ employee, policy, events: [], asOfDate: '2025-12-31' });
```

HTTP/Lambda adapters live in `optionalDependencies` and under the `./api` subpath (`import { buildApp } from 'pto-accrual-engine/api'`), so library consumers importing `"."` or `"./schemas"` pull in zero HTTP packages.

### 2. Standalone Node.js Server

```bash
npm ci
npm run build
HOST=0.0.0.0 PORT=3000 npm start
```

Exposes `GET /health`, `POST /v1/pto/evaluate`, `POST /v1/pto/forecast`, `POST /v1/leave/evaluate`, and OpenAPI docs at `GET /docs` (disable with `ENABLE_DOCS=false`).

### 3. Docker Container

```bash
docker build -t pto-accrual-engine .
docker run -p 3000:3000 pto-accrual-engine
```

### 4. AWS Lambda

Point your Lambda function handler to `dist/lambda.handler`. It lazily initializes and caches `@fastify/aws-lambda` across warm invocations with `enableDocs: false`.

## Quick Start

```bash
npm ci
npm run typecheck
npm test
npm run build
```
