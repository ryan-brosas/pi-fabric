import { describe, expect, it } from "vitest";
import { CORE_TOOL_PROPERTIES } from "../src/runtime/core-tool-properties.js";
import { GUEST_TYPE_DECLARATIONS } from "../src/runtime/guest-types.js";
import { typeCheckFabricCode } from "../src/runtime/type-checker.js";

describe("hashline guest types", () => {
  it("accepts replace, delete, and insert_after hashline operations in pi.edit", () => {
    const code = `
      await pi.edit({
        path: "src/example.ts",
        edits: [
          { op: "replace", anchor: "2:ab", content: "const x = 2;" },
          { op: "replace", anchor: "4:cd", endAnchor: "6:ef", content: "return x;" },
          { op: "delete", anchor: "8:12" },
          { op: "insert_after", anchor: "10:34", content: "// trailing" },
        ],
      });
    `;
    const result = typeCheckFabricCode(code, GUEST_TYPE_DECLARATIONS, true);
    expect(result.errors).toEqual([]);
  });

  it("permits mixing oldText/newText items and hashline items in PiEditArgument.edits", () => {
    const code = `
      await pi.edit({
        path: "src/example.ts",
        all: false,
        edits: [
          { oldText: "before", newText: "after" },
          { op: "replace", anchor: "5:aa", content: "updated" },
          { op: "delete", anchor: "9:bb" },
        ],
      });
    `;
    const result = typeCheckFabricCode(code, GUEST_TYPE_DECLARATIONS, true);
    expect(result.errors).toEqual([]);
  });

  it("rejects invalid hashline ops, missing anchor, and unknown edit properties", () => {
    const badOp = typeCheckFabricCode(
      'await pi.edit({ path: "a.ts", edits: [{ op: "upsert", anchor: "1:aa", content: "x" }] });',
      GUEST_TYPE_DECLARATIONS,
      true,
    );
    expect(badOp.errors.length).toBeGreaterThan(0);

    const missingAnchor = typeCheckFabricCode(
      'await pi.edit({ path: "a.ts", edits: [{ op: "replace", content: "x" }] });',
      GUEST_TYPE_DECLARATIONS,
      true,
    );
    expect(missingAnchor.errors.length).toBeGreaterThan(0);

    const extraKey = typeCheckFabricCode(
      'await pi.edit({ path: "a.ts", edits: [{ op: "delete", anchor: "1:aa", bogus: true }] });',
      GUEST_TYPE_DECLARATIONS,
      true,
    );
    expect(extraKey.errors.length).toBeGreaterThan(0);
  });

  it("keeps CORE_TOOL_PROPERTIES.get('content') scoped to write", () => {
    expect(CORE_TOOL_PROPERTIES.get("content")).toEqual(["write"]);
  });
});
