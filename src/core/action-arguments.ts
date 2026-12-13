import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { normalizeActiveArguments } from "../entropy/active.js";
import type { NormalFormWitness } from "../entropy/normal-form.js";
import { applyActiveArgRepairs, getActiveRepairCompiler } from "../repairs/active.js";
import { truncateString } from "./action-result.js";

const MAX_VALIDATION_MESSAGE_CHARS = 2_000;
const MAX_ALLOWED_KEYS_HINT = 25;
const MAX_EXPECTED_LITERALS_HINT = 25;
const MAX_TYPO_EDIT_DISTANCE = 2;

type CompiledValidator = { Check(value: unknown): boolean };
const compiledValidators = new WeakMap<object, CompiledValidator | null>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const checkSchema = (schema: Record<string, unknown>, value: Record<string, unknown>): boolean => {
  let compiled = compiledValidators.get(schema);
  if (compiled === undefined) {
    try {
      compiled = Compile(schema as Parameters<typeof Compile>[0]) as CompiledValidator;
    } catch {
      compiled = null;
    }
    compiledValidators.set(schema, compiled);
  }
  return compiled !== null ? compiled.Check(value) : Value.Check(schema, value);
};

// TypeBox reports additionalProperties failures against the object root
// without naming the offending keys; name them so a rejected near-miss call
// is actionable (e.g. a before/after guess on memory.expand surfaces as
// "/before: must not have additional properties").
const unexpectedKeys = (
  schema: Record<string, unknown>,
  value: Record<string, unknown>,
): string[] => {
  if ((schema as { type?: unknown }).type !== "object") return [];
  if ((schema as { additionalProperties?: unknown }).additionalProperties !== false) return [];
  if ((schema as { patternProperties?: unknown }).patternProperties !== undefined) return [];
  const properties = (schema as { properties?: Record<string, unknown> }).properties;
  if (!properties) return [];
  return Object.keys(value).filter((key) => !Object.hasOwn(properties, key));
};

const levenshteinDistance = (left: string, right: string): number => {
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    const leftChar = left.charCodeAt(i - 1);
    for (let j = 1; j <= right.length; j += 1) {
      const cost = leftChar === right.charCodeAt(j - 1) ? 0 : 1;
      next[j] = Math.min(
        next[j - 1]! + 1,
        prev[j]! + 1,
        prev[j - 1]! + cost,
      );
    }
    prev = next;
  }
  return prev[right.length]!;
};

const closestAllowedKey = (typo: string, allowedKeys: readonly string[]): string | undefined => {
  let bestKey: string | undefined;
  let bestDistance = MAX_TYPO_EDIT_DISTANCE + 1;
  const typoLower = typo.toLowerCase();
  for (const candidate of allowedKeys) {
    if (Math.abs(candidate.length - typo.length) > MAX_TYPO_EDIT_DISTANCE) continue;
    const distance = levenshteinDistance(typo, candidate);
    if (distance > MAX_TYPO_EDIT_DISTANCE) continue;
    if (
      distance < bestDistance
      || (distance === bestDistance && candidate.toLowerCase() === typoLower && bestKey?.toLowerCase() !== typoLower)
    ) {
      bestDistance = distance;
      bestKey = candidate;
    }
  }
  return bestKey;
};

const formatLiteral = (value: unknown): string | undefined => {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  if (value === null) return "null";
  return undefined;
};

const extractLiteralValues = (schema: Record<string, unknown>): string[] | undefined => {
  if (Array.isArray(schema.enum)) {
    const literals = schema.enum
      .map(formatLiteral)
      .filter((entry): entry is string => entry !== undefined);
    return literals.length > 0 ? [...new Set(literals)] : undefined;
  }
  if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) return undefined;
  const literals: string[] = [];
  for (const branch of schema.anyOf) {
    if (!isRecord(branch)) return undefined;
    if (Object.hasOwn(branch, "const")) {
      const literal = formatLiteral(branch.const);
      if (literal === undefined) return undefined;
      literals.push(literal);
    } else if (Array.isArray(branch.enum)) {
      const branchLiterals = branch.enum
        .map(formatLiteral)
        .filter((entry): entry is string => entry !== undefined);
      if (branchLiterals.length === 0) return undefined;
      literals.push(...branchLiterals);
    } else if (branch.type === "null") {
      literals.push("null");
    } else {
      return undefined;
    }
  }
  return literals.length > 0 ? [...new Set(literals)] : undefined;
};

const decodeJsonPointerSegment = (segment: string): string =>
  segment.replaceAll("~1", "/").replaceAll("~0", "~");

const resolveSchemasAtSegments = (
  schema: Record<string, unknown>,
  segments: readonly string[],
  index: number,
): Record<string, unknown>[] => {
  if (index >= segments.length) return [schema];
  const segment = segments[index]!;
  const out: Record<string, unknown>[] = [];
  if (isRecord(schema.properties) && Object.hasOwn(schema.properties, segment)) {
    const prop = schema.properties[segment];
    if (isRecord(prop)) {
      out.push(...resolveSchemasAtSegments(prop, segments, index + 1));
    }
  }
  if (/^\d+$/.test(segment) && schema.items !== undefined) {
    const itemSchema = Array.isArray(schema.items)
      ? schema.items[Number(segment)]
      : schema.items;
    if (isRecord(itemSchema)) {
      out.push(...resolveSchemasAtSegments(itemSchema, segments, index + 1));
    }
  }
  for (const compositeKey of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = schema[compositeKey];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (isRecord(branch)) {
        out.push(...resolveSchemasAtSegments(branch, segments, index));
      }
    }
  }
  return out;
};

const expectedHintForPath = (
  rootSchema: Record<string, unknown>,
  instancePath: string,
): string | undefined => {
  if (!instancePath || instancePath === "/") return undefined;
  const segments = instancePath.slice(1).split("/").map(decodeJsonPointerSegment);
  const targets = resolveSchemasAtSegments(rootSchema, segments, 0);
  if (targets.length === 0) return undefined;
  const literals: string[] = [];
  for (const target of targets) {
    const extracted = extractLiteralValues(target);
    if (!extracted) return undefined;
    literals.push(...extracted);
  }
  const unique = [...new Set(literals)];
  if (unique.length === 0) return undefined;
  return `(expected: ${unique.slice(0, MAX_EXPECTED_LITERALS_HINT).join(", ")})`;
};

export const validationMessage = (
  schema: Record<string, unknown>,
  value: Record<string, unknown>,
): string | undefined => {
  try {
    if (checkSchema(schema, value)) return undefined;
    const hintedPaths = new Set<string>();
    const messages = [...Value.Errors(schema, value)]
      .slice(0, 5)
      .map((error) => {
        // Prefix nested failures with their property path.
        const location = error as { instancePath?: unknown; path?: unknown };
        const at = location.instancePath ?? location.path;
        if (typeof at === "string" && at !== "" && at !== "/") {
          const hint = hintedPaths.has(at) ? undefined : expectedHintForPath(schema, at);
          if (hint) hintedPaths.add(at);
          return hint ? `${at}: ${error.message} ${hint}` : `${at}: ${error.message}`;
        }
        return error.message;
      });
    const extras = unexpectedKeys(schema, value);
    if (extras.length > 0) {
      const allowed = declaredPropertyNames(schema);
      for (const key of extras.slice(0, 5)) {
        const closest = closestAllowedKey(key, allowed);
        messages.push(
          closest !== undefined
            ? `/${key}: must not have additional properties (did you mean "${closest}"?)`
            : `/${key}: must not have additional properties`,
        );
      }
      if (allowed.length > 0) {
        messages.push(`Allowed keys: ${allowed.slice(0, MAX_ALLOWED_KEYS_HINT).join(", ")}`);
      }
    }
    const raw = messages.join("; ") || "Schema validation failed";
    return raw.length <= MAX_VALIDATION_MESSAGE_CHARS
      ? raw
      : truncateString(raw, MAX_VALIDATION_MESSAGE_CHARS - 1);
  } catch {
    return "Schema validator failed";
  }
};

const declaredPropertyNames = (schema: Record<string, unknown>): string[] => {
  const properties = (schema as { properties?: Record<string, unknown> }).properties;
  return properties ? Object.keys(properties) : [];
};

export const repairCatalogInput = (
  ref: string,
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): { args: Record<string, unknown>; observedUnexpected: string | undefined } => {
  const extras = unexpectedKeys(schema, args).sort();
  const observedUnexpected = extras.length > 0 ? extras.join("\0") : undefined;
  if (extras.length > 0) {
    getActiveRepairCompiler()?.observeInvalidArgs(
      ref, args, declaredPropertyNames(schema), extras.join(","),
      { countError: false, extraKeys: extras },
    );
  }
  return { args: applyActiveArgRepairs(ref, args, schema), observedUnexpected };
};

export const validateCatalogArgs = (
  ref: string,
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  observedUnexpected: string | undefined,
): { args: Record<string, unknown>; invalid?: string; normalization?: NormalFormWitness } => {
  const compiler = getActiveRepairCompiler();
  const normalize = (input: Record<string, unknown>) => {
    const result = normalizeActiveArguments(ref, schema, input);
    return { args: result.args, ...(result.witness ? { normalization: result.witness } : {}) };
  };
  // Provider-owned preparation has already run. Generic conventions may
  // recover leftover invalid representations, never override an adapter's
  // interpretation or bypass its preparation errors.
  const first = normalize(applyActiveArgRepairs(ref, args, schema));
  const invalid = validationMessage(schema, first.args);
  if (!invalid) return first;
  const extras = unexpectedKeys(schema, first.args).sort();
  if (observedUnexpected === undefined || extras.join("\0") !== observedUnexpected) {
    compiler?.observeInvalidArgs(
      ref, first.args, declaredPropertyNames(schema), invalid,
      { countError: false, extraKeys: extras },
    );
  }
  const second = normalize(applyActiveArgRepairs(ref, first.args, schema));
  const stillInvalid = validationMessage(schema, second.args);
  if (stillInvalid) compiler?.recordInvocationError();
  return stillInvalid ? { args: second.args, invalid: stillInvalid } : second;
};
