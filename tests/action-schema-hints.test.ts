import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { validationMessage } from "../src/core/action-arguments.js";

describe("inline action schema validation hints", () => {
  it("appends Allowed keys and did-you-mean hints on unexpected object properties", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string" },
        oldText: { type: "string" },
        newText: { type: "string" },
        all: { type: "boolean" },
      },
    };

    const typoMessage = validationMessage(schema, { pth: "src/a.ts", oldtext: "a", completelyUnknownProp: 1 });
    expect(typoMessage).toBeDefined();
    expect(typoMessage).toContain('/pth: must not have additional properties (did you mean "path"?)');
    expect(typoMessage).toContain('/oldtext: must not have additional properties (did you mean "oldText"?)');
    expect(typoMessage).toContain("/completelyUnknownProp: must not have additional properties");
    expect(typoMessage).not.toContain('completelyUnknownProp: must not have additional properties (did you mean');
    expect(typoMessage).toContain("Allowed keys: path, oldText, newText, all");
  });

  it("caps Allowed keys at 25 entries", () => {
    const properties: Record<string, { type: string }> = {};
    for (let i = 1; i <= 30; i += 1) {
      properties[`field${i}`] = { type: "string" };
    }
    const schema = { type: "object", additionalProperties: false, properties };
    const message = validationMessage(schema, { unknownKey: "x" });
    expect(message).toBeDefined();
    expect(message).toContain("Allowed keys: ");
    expect(message).toContain("field25");
    expect(message).not.toContain("field26");
  });

  it("appends inline (expected: ...) hints for enum and anyOf literal fields", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        scope: { type: "string", enum: ["project", "global"] },
        mode: Type.Union([Type.Literal("fast"), Type.Literal("safe")]),
        nested: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["alpha", "beta"] },
          },
        },
        edits: {
          type: "array",
          items: {
            anyOf: [
              {
                type: "object",
                properties: {
                  op: { enum: ["replace", "delete", "insert_after"] },
                  anchor: { type: "string" },
                },
                required: ["op", "anchor"],
              },
              {
                type: "object",
                properties: {
                  oldText: { type: "string" },
                  newText: { type: "string" },
                },
                required: ["oldText", "newText"],
              },
            ],
          },
        },
        flexible: {
          anyOf: [{ type: "string" }, { type: "number" }],
        },
      },
    };

    const enumErr = validationMessage(schema, { scope: "workspace" });
    expect(enumErr).toMatch(/^\/scope: .* \(expected: "project", "global"\)$/);

    const anyOfErr = validationMessage(schema, { mode: "turbo" });
    expect(anyOfErr).toContain('(expected: "fast", "safe")');

    const nestedErr = validationMessage(schema, { nested: { kind: "gamma" } });
    expect(nestedErr).toMatch(/^\/nested\/kind: .* \(expected: "alpha", "beta"\)$/);

    const itemOpErr = validationMessage(schema, { edits: [{ op: "bad", anchor: "1:aa" }] });
    expect(itemOpErr).toContain('(expected: "replace", "delete", "insert_after")');

    const nonLiteralUnionErr = validationMessage(schema, { flexible: true });
    expect(nonLiteralUnionErr).toBeDefined();
    expect(nonLiteralUnionErr).not.toContain("(expected:");
  });

  it("stays strictly <= 2000 characters even on large schemas and long inputs", () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 25; i += 1) {
      properties[`veryLongAllowedPropertyNameNumber_${i}_${"x".repeat(40)}`] = {
        type: "string",
        enum: Array.from({ length: 20 }, (_, j) => `value_${i}_${j}_${"y".repeat(30)}`),
      };
    }
    const schema = {
      type: "object",
      additionalProperties: false,
      properties,
    };
    const badArgs: Record<string, unknown> = {};
    for (let i = 0; i < 6; i += 1) {
      badArgs[`unexpectedKey_${i}_${"z".repeat(120)}`] = 123;
    }
    const message = validationMessage(schema, badArgs);
    expect(message).toBeDefined();
    expect(message!.length).toBeLessThanOrEqual(2_000);
  });
});
