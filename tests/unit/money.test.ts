import { describe, expect, it } from "vitest";

import {
  CurrencyMismatchError,
  InvalidCurrencyCodeError,
  InvalidMoneyMultiplierError,
  InvalidMoneySnapshotError,
  Money,
  MoneyOutOfRangeError,
  V1_OPERATING_CURRENCY,
  defineCurrency,
  parseDecimalMoney,
  requireV1OperatingCurrency,
} from "../../src/shared/primitives/money";

describe("Money", () => {
  it("performs exact same-currency arithmetic and comparisons", () => {
    const first = Money.fromMinorUnits(BigInt(129900), "PHP");
    const second = Money.fromMinorUnits(BigInt(100), "PHP");
    expect(first.plus(second).minorUnits).toBe(BigInt(130000));
    expect(first.minus(second).minorUnits).toBe(BigInt(129800));
    expect(second.times(BigInt(3)).minorUnits).toBe(BigInt(300));
    expect(first.compare(second)).toBe(1);
    expect(first.minus(first).isZero()).toBe(true);
    expect(second.minus(first).isNegative()).toBe(true);
  });

  it("rejects invalid currency, cross-currency operations, negative multipliers, and overflow", () => {
    expect(() => Money.fromMinorUnits(BigInt(1), "php")).toThrow(InvalidCurrencyCodeError);
    expect(() => Money.fromMinorUnits(BigInt(1), "PHP").plus(Money.fromMinorUnits(BigInt(1), "USD"))).toThrow(CurrencyMismatchError);
    expect(() => Money.fromMinorUnits(BigInt(1), "PHP").times(BigInt(-1))).toThrow(InvalidMoneyMultiplierError);
    expect(() => Money.fromMinorUnits(BigInt("9223372036854775808"), "PHP")).toThrow(MoneyOutOfRangeError);
  });

  it("serializes bigint minor units as strings and validates snapshots", () => {
    const money = Money.fromMinorUnits(BigInt(-42), "PHP");
    expect(money.toSnapshot()).toEqual({ minorUnits: "-42", currency: "PHP" });
    expect(Money.fromSnapshot(money.toSnapshot()).equals(money)).toBe(true);
    expect(() => Money.fromSnapshot({ minorUnits: "1.2", currency: V1_OPERATING_CURRENCY })).toThrow(InvalidMoneySnapshotError);
  });

  it("parses explicit decimal scales without implicit rounding", () => {
    const php = defineCurrency("PHP", 2);
    expect(parseDecimalMoney(" 12.30 ", php)).toEqual({ ok: true, value: Money.fromMinorUnits(BigInt(1230), "PHP") });
    expect(parseDecimalMoney("-0", php)).toEqual({ ok: true, value: Money.zero("PHP") });
    expect(parseDecimalMoney("1.234", php)).toEqual({
      ok: false,
      error: { code: "EXCESS_FRACTIONAL_PRECISION", value: "1.234", allowedDigits: 2 },
    });
    expect(parseDecimalMoney("1e2", php)).toMatchObject({ ok: false, error: { code: "INVALID_DECIMAL_SYNTAX" } });
    expect(parseDecimalMoney("1.00", JSON.parse('{"code":"php","minorUnitDigits":2}'))).toEqual({
      ok: false,
      error: { code: "INVALID_CURRENCY_CODE", value: "php" },
    });
  });

  it("centralizes the V1 PHP operating-currency boundary without weakening Money currency awareness", () => {
    expect(() => requireV1OperatingCurrency(Money.fromMinorUnits(BigInt(1), "PHP"))).not.toThrow();
    expect(() => requireV1OperatingCurrency(Money.fromMinorUnits(BigInt(1), "USD"))).toThrow(/V1 operating currency/u);
  });
});
