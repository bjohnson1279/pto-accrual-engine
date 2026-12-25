import { Decimal } from 'decimal.js';

export type RoundingMode = 'HALF_UP' | 'HALF_EVEN' | 'FLOOR' | 'CEIL';

export const INTERNAL_PRECISION_DP = 4;

const LUXON_TO_DECIMAL_ROUNDING: Record<RoundingMode, Decimal.Rounding> = {
  HALF_UP: Decimal.ROUND_HALF_UP,
  HALF_EVEN: Decimal.ROUND_HALF_EVEN,
  FLOOR: Decimal.ROUND_FLOOR,
  CEIL: Decimal.ROUND_CEIL,
};

export function toDecimalRounding(mode: RoundingMode = 'HALF_UP'): Decimal.Rounding {
  return LUXON_TO_DECIMAL_ROUNDING[mode];
}

/**
 * Immutable value object representing PTO hours with exact 4-decimal internal
 * precision backed by decimal.js and policy-configurable deterministic rounding.
 */
export class Hours {
  private readonly value: Decimal;

  private constructor(value: Decimal, roundingMode: RoundingMode = 'HALF_UP') {
    this.value = value.toDecimalPlaces(
      INTERNAL_PRECISION_DP,
      toDecimalRounding(roundingMode),
    );
  }

  static from(
    input: Decimal.Value | Hours,
    roundingMode: RoundingMode = 'HALF_UP',
  ): Hours {
    if (input instanceof Hours) {
      return new Hours(input.value, roundingMode);
    }
    const dec = new Decimal(input);
    if (!dec.isFinite()) {
      throw new RangeError(`Hours value must be finite, received: ${String(input)}`);
    }
    return new Hours(dec, roundingMode);
  }

  static zero(): Hours {
    return new Hours(new Decimal(0));
  }

  add(other: Hours | Decimal.Value, roundingMode: RoundingMode = 'HALF_UP'): Hours {
    const rhs = other instanceof Hours ? other.value : new Decimal(other);
    return new Hours(this.value.plus(rhs), roundingMode);
  }

  sub(other: Hours | Decimal.Value, roundingMode: RoundingMode = 'HALF_UP'): Hours {
    const rhs = other instanceof Hours ? other.value : new Decimal(other);
    return new Hours(this.value.minus(rhs), roundingMode);
  }

  mul(factor: Decimal.Value, roundingMode: RoundingMode = 'HALF_UP'): Hours {
    return new Hours(this.value.times(new Decimal(factor)), roundingMode);
  }

  div(divisor: Decimal.Value, roundingMode: RoundingMode = 'HALF_UP'): Hours {
    const d = new Decimal(divisor);
    if (d.isZero()) {
      throw new RangeError('Cannot divide Hours by zero');
    }
    return new Hours(this.value.div(d), roundingMode);
  }

  neg(): Hours {
    return new Hours(this.value.negated());
  }

  abs(): Hours {
    return new Hours(this.value.abs());
  }

  round(dp: number = INTERNAL_PRECISION_DP, roundingMode: RoundingMode = 'HALF_UP'): Hours {
    return new Hours(
      this.value.toDecimalPlaces(dp, toDecimalRounding(roundingMode)),
      roundingMode,
    );
  }

  isZero(): boolean {
    return this.value.isZero();
  }

  isNegative(): boolean {
    return this.value.isNegative() && !this.value.isZero();
  }

  isPositive(): boolean {
    return this.value.isPositive() && !this.value.isZero();
  }

  eq(other: Hours | Decimal.Value): boolean {
    const rhs = other instanceof Hours ? other.value : new Decimal(other);
    return this.value.eq(rhs);
  }

  gt(other: Hours | Decimal.Value): boolean {
    const rhs = other instanceof Hours ? other.value : new Decimal(other);
    return this.value.gt(rhs);
  }

  gte(other: Hours | Decimal.Value): boolean {
    const rhs = other instanceof Hours ? other.value : new Decimal(other);
    return this.value.gte(rhs);
  }

  lt(other: Hours | Decimal.Value): boolean {
    const rhs = other instanceof Hours ? other.value : new Decimal(other);
    return this.value.lt(rhs);
  }

  lte(other: Hours | Decimal.Value): boolean {
    const rhs = other instanceof Hours ? other.value : new Decimal(other);
    return this.value.lte(rhs);
  }

  static min(a: Hours, b: Hours): Hours {
    return a.lte(b) ? a : b;
  }

  static max(a: Hours, b: Hours): Hours {
    return a.gte(b) ? a : b;
  }

  toDecimal(): Decimal {
    return new Decimal(this.value);
  }

  toNumber(): number {
    return this.value.toNumber();
  }

  toFixed(dp: number = INTERNAL_PRECISION_DP): string {
    return this.value.toFixed(dp);
  }

  toString(): string {
    return this.value.toFixed(INTERNAL_PRECISION_DP);
  }

  toJSON(): number {
    return this.value.toNumber();
  }
}
