import type { Brand } from "./identifiers";
import { err, ok, type Result } from "./result";

export type CurrencyCode = Brand<string, "CurrencyCode">;

/** V1 internal Commerce operating currency. Money itself remains currency-aware. */
export const V1_OPERATING_CURRENCY = "PHP" as CurrencyCode;

export interface MoneySnapshot {
  readonly minorUnits: string;
  readonly currency: CurrencyCode;
}

export interface CurrencyDefinition {
  readonly code: CurrencyCode;
  readonly minorUnitDigits: number;
}

export type DecimalMoneyError =
  | { readonly code: "INVALID_DECIMAL_SYNTAX"; readonly value: string }
  | { readonly code: "INVALID_CURRENCY_CODE"; readonly value: string }
  | { readonly code: "INVALID_MINOR_UNIT_DIGITS"; readonly minorUnitDigits: number }
  | { readonly code: "EXCESS_FRACTIONAL_PRECISION"; readonly value: string; readonly allowedDigits: number }
  | { readonly code: "MONEY_OUT_OF_RANGE"; readonly value: string };

export type DecimalParsingPolicy = "REJECT_EXCESS_PRECISION";

const MIN_MINOR_UNITS = BigInt("-9223372036854775808");
const MAX_MINOR_UNITS = BigInt("9223372036854775807");
const ZERO = BigInt(0);
const CURRENCY_PATTERN = /^[A-Z]{3}$/u;
const DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?$/u;

export class InvalidCurrencyCodeError extends Error {
  constructor(readonly value: string) {
    super("Currency must be an uppercase three-letter ISO 4217 code");
    this.name = "InvalidCurrencyCodeError";
  }
}

export class MoneyOutOfRangeError extends Error {
  constructor(readonly minorUnits: bigint) {
    super("Money minor units exceed the supported signed 64-bit range");
    this.name = "MoneyOutOfRangeError";
  }
}

export class CurrencyMismatchError extends Error {
  constructor(
    readonly left: CurrencyCode,
    readonly right: CurrencyCode,
  ) {
    super(`Cannot operate on different currencies: ${left} and ${right}`);
    this.name = "CurrencyMismatchError";
  }
}

export class InvalidMoneyMultiplierError extends Error {
  constructor(readonly multiplier: bigint) {
    super("Money multiplier must be a nonnegative integer");
    this.name = "InvalidMoneyMultiplierError";
  }
}

export class InvalidMoneySnapshotError extends Error {
  constructor() {
    super("Money snapshot is invalid");
    this.name = "InvalidMoneySnapshotError";
  }
}

export class OperatingCurrencyMismatchError extends Error {
  constructor(readonly currency: CurrencyCode) {
    super(`V1 operating currency must be ${V1_OPERATING_CURRENCY}, received ${currency}`);
    this.name = "OperatingCurrencyMismatchError";
  }
}

export function currencyCode(value: string): CurrencyCode {
  if (!CURRENCY_PATTERN.test(value)) throw new InvalidCurrencyCodeError(value);
  return value as CurrencyCode;
}

export function defineCurrency(code: string, minorUnitDigits: number): CurrencyDefinition {
  if (!Number.isInteger(minorUnitDigits) || minorUnitDigits < 0 || minorUnitDigits > 6) {
    throw new RangeError("Currency minor-unit digits must be an integer from 0 through 6");
  }
  return Object.freeze({ code: currencyCode(code), minorUnitDigits });
}

export function isV1OperatingCurrency(money: Money): boolean {
  return money.currency === V1_OPERATING_CURRENCY;
}

export function requireV1OperatingCurrency(money: Money): void {
  if (!isV1OperatingCurrency(money)) throw new OperatingCurrencyMismatchError(money.currency);
}

export class Money {
  private constructor(
    readonly minorUnits: bigint,
    readonly currency: CurrencyCode,
  ) {
    Object.freeze(this);
  }

  static fromMinorUnits(minorUnits: bigint, currency: string): Money {
    if (minorUnits < MIN_MINOR_UNITS || minorUnits > MAX_MINOR_UNITS) {
      throw new MoneyOutOfRangeError(minorUnits);
    }
    return new Money(minorUnits, currencyCode(currency));
  }

  static zero(currency: string): Money {
    return Money.fromMinorUnits(ZERO, currency);
  }

  static fromSnapshot(snapshot: MoneySnapshot): Money {
    if (!/^-?\d+$/u.test(snapshot.minorUnits)) throw new InvalidMoneySnapshotError();
    try {
      return Money.fromMinorUnits(BigInt(snapshot.minorUnits), snapshot.currency);
    } catch (error) {
      if (error instanceof InvalidCurrencyCodeError || error instanceof MoneyOutOfRangeError) {
        throw new InvalidMoneySnapshotError();
      }
      throw error;
    }
  }

  plus(other: Money): Money {
    this.requireSameCurrency(other);
    return Money.fromMinorUnits(this.minorUnits + other.minorUnits, this.currency);
  }

  minus(other: Money): Money {
    this.requireSameCurrency(other);
    return Money.fromMinorUnits(this.minorUnits - other.minorUnits, this.currency);
  }

  times(multiplier: bigint): Money {
    if (multiplier < ZERO) throw new InvalidMoneyMultiplierError(multiplier);
    return Money.fromMinorUnits(this.minorUnits * multiplier, this.currency);
  }

  compare(other: Money): -1 | 0 | 1 {
    this.requireSameCurrency(other);
    return this.minorUnits < other.minorUnits ? -1 : this.minorUnits > other.minorUnits ? 1 : 0;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

  isZero(): boolean {
    return this.minorUnits === ZERO;
  }

  isNegative(): boolean {
    return this.minorUnits < ZERO;
  }

  toSnapshot(): MoneySnapshot {
    return { minorUnits: this.minorUnits.toString(), currency: this.currency };
  }

  private requireSameCurrency(other: Money): void {
    if (this.currency !== other.currency) throw new CurrencyMismatchError(this.currency, other.currency);
  }
}

export function parseDecimalMoney(
  rawValue: string,
  definition: CurrencyDefinition,
  _policy: DecimalParsingPolicy = "REJECT_EXCESS_PRECISION",
): Result<Money, DecimalMoneyError> {
  if (!CURRENCY_PATTERN.test(definition.code)) {
    return err({ code: "INVALID_CURRENCY_CODE", value: definition.code });
  }
  if (!Number.isInteger(definition.minorUnitDigits) || definition.minorUnitDigits < 0 || definition.minorUnitDigits > 6) {
    return err({ code: "INVALID_MINOR_UNIT_DIGITS", minorUnitDigits: definition.minorUnitDigits });
  }

  const value = rawValue.trim();
  const match = value.match(DECIMAL_PATTERN);
  if (!match) return err({ code: "INVALID_DECIMAL_SYNTAX", value: rawValue });

  const fraction = match[3] ?? "";
  if (fraction.length > definition.minorUnitDigits) {
    return err({ code: "EXCESS_FRACTIONAL_PRECISION", value: rawValue, allowedDigits: definition.minorUnitDigits });
  }

  const scale = BigInt(10) ** BigInt(definition.minorUnitDigits);
  const whole = BigInt(match[2] ?? "0") * scale;
  const fractional = fraction.length === 0 ? ZERO : BigInt(fraction.padEnd(definition.minorUnitDigits, "0"));
  const signed = match[1] === "-" ? -(whole + fractional) : whole + fractional;

  try {
    return ok(Money.fromMinorUnits(signed, definition.code));
  } catch (error) {
    if (error instanceof MoneyOutOfRangeError) return err({ code: "MONEY_OUT_OF_RANGE", value: rawValue });
    throw error;
  }
}
