import { CountersignError } from "./errors.ts";

export function isString(v: unknown): v is string {
  return typeof v === "string";
}

export function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

export function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function requireObject(value: unknown, what = "value"): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", `${what} must be an object`);
  }
  return value;
}

export function requireFields(
  value: unknown,
  fields: readonly string[],
  what = "value",
): Record<string, unknown> {
  const obj = requireObject(value, what);
  for (const f of fields) {
    if (!(f in obj)) {
      throw new CountersignError("COUNTERSIGN_E_SCHEMA", `${what} is missing field: ${f}`);
    }
  }
  return obj;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], what = "value"): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new CountersignError(
      "COUNTERSIGN_E_SCHEMA",
      `${what} must be one of: ${allowed.join(", ")}`,
    );
  }
  return value as T;
}
