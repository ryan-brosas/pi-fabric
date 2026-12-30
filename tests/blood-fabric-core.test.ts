import { spawnSync } from "node:child_process";
import fs, { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadBloodCoreWasm, resetBloodCoreWasmForTest } from "../src/core/blood-core-wasm.js";
import { hostOutputCeiling, providerHumanWait } from "../src/verified/execution.js";
import { useNormalized } from "../src/verified/policy.js";
import { actorNameDecision } from "../src/actors/name-policy.js";
import { boundModelOutput, modelOutputBudget, outputFormatBudget } from "../src/output-budget.js";
import { safeSliceEnd, safeSliceStart } from "../src/util.js";
import { applyNormalFormPlan, deriveNormalFormPlan, isNormalFormPlan, MAX_NORMAL_FORM_RULES, NORMAL_FORM_VERSION } from "../src/entropy/normal-form.js";
import { compareLexical, planMemoryQuery, tokenizeLexical } from "../packages/pi-recall/src/memory/tokenize.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const build = path.join(root, "scripts/build-blood-core.mjs");
const defaultWasm = path.join(root, "dist/wasm/fabric_core.wasm");
const requireBlood = process.env.PI_FABRIC_REQUIRE_BLOOD_TESTS === "1";

function hasExecutable(bin: string): boolean {
  try { fs.accessSync(bin, fs.constants.X_OK); return fs.statSync(bin).isFile(); }
  catch { return false; }
}

function resolveBloodBinary(): string {
  for (const candidate of [process.env.BLOOD_BIN, path.join(os.homedir(), ".blood/bin/blood")]) {
    if (candidate && hasExecutable(candidate)) return candidate;
  }
  return "blood";
}

function hasBloodToolchain(): boolean {
  if (process.platform === "win32") return false;
  const bin = resolveBloodBinary();
  return bin !== "blood" ? hasExecutable(bin) : spawnSync("blood", ["--version"], { stdio: "ignore" }).status === 0;
}

const canRun = process.platform !== "win32" && hasBloodToolchain();
let temp: string;
const variants = ["1", "z"] as const;
const binaries = new Map<string, string>();

// fitBody is private; this is its literal code-unit/marker reference, using
// the production safe-slice functions for the two surrogate boundaries.
function refBody(text: string, limit: number): { headEnd: bigint; tailStart: bigint; omitted: bigint } | undefined {
  if (!Number.isFinite(limit) || text.length === 0) return undefined;
  limit = Math.floor(limit);
  if (limit <= 0) return undefined;
  if (text.length <= limit) return { headEnd: BigInt(text.length), tailStart: BigInt(text.length), omitted: 0n };
  let omitted = text.length - limit;
  const markerLen = (n: number): number => `\n\n... ${n} characters omitted by Pi Fabric ...\n\n`.length;
  let marker = markerLen(omitted);
  for (let pass = 0; pass < 3; pass++) {
    const next = text.length - Math.max(0, limit - marker);
    if (next === omitted) break;
    omitted = next;
    marker = markerLen(omitted);
  }
  const available = limit - marker;
  if (available <= 0) return undefined;
  let head = safeSliceEnd(text, Math.ceil(available / 2));
  let tail = safeSliceStart(text, text.length - Math.floor(available / 2));
  if (head > tail) tail = head;
  let kept = head + text.length - tail;
  omitted = text.length - kept;
  marker = markerLen(omitted);
  while (kept + marker > limit) {
    if (head > 0) head = safeSliceEnd(text, head - 1);
    else if (tail < text.length) tail = safeSliceStart(text, tail + 1);
    else return undefined;
    kept = head + text.length - tail;
    omitted = text.length - kept;
    marker = markerLen(omitted);
  }
  return kept <= 0 ? undefined : { headEnd: BigInt(head), tailStart: BigInt(tail), omitted: BigInt(omitted) };
}

const refForm = (value: string): string | undefined => /^[a-zA-Z][a-zA-Z0-9 _-]*$/.test(value) ? value.toLowerCase().replace(/[ _-]/g, "") : undefined;
let seed = 0x9e3779b9;
const random = (max: number): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
const sample = (alphabet: string, length: number): string => Array.from({ length }, () => alphabet[random(alphabet.length)]!).join("");

describe.skipIf(!requireBlood && !canRun)("blood/fabric_core WASM32", () => {
  beforeAll(() => {
    expect(canRun).toBe(true);
    temp = mkdtempSync(path.join(os.tmpdir(), "fabric-core-"));
    for (const opt of variants) {
      const output = opt === "1" ? defaultWasm : path.join(temp, "z.wasm");
      const proc = spawnSync(process.execPath, [build, "--require", "--opt", opt, "--out", output], {
        cwd: root, encoding: "utf8", env: { ...process.env, PATH: [path.dirname(resolveBloodBinary()), path.join(os.homedir(), ".blood/bin"), process.env.PATH ?? ""].join(path.delimiter) },
      });
      if (proc.status !== 0) throw new Error(`Blood build failed: ${proc.stdout} ${proc.stderr}`);
      binaries.set(opt, output);
    }
  }, 180_000);
  afterAll(() => { resetBloodCoreWasmForTest(); if (temp) rmSync(temp, { recursive: true, force: true }); });


  describe.each(variants)("Blood WASM optimization %s", (opt) => {
    async function core() { resetBloodCoreWasmForTest(); return loadBloodCoreWasm(binaries.get(opt)!); }

    it("rejects SOH batch delimiters and preserves empty documents", async () => {
      const wasm = await core();
      expect(wasm.tokenizeBatchAscii(["a\x01b"])).toBeUndefined();
      expect(wasm.tokenizeLexical("a\x01b")).toEqual(tokenizeLexical("a\x01b"));
      expect(wasm.tokenizeLexical("a\x01b")).toEqual(["a", "b"]);
      for (const docs of [[""], ["", ""], ["   ", "foo"]]) {
        expect(wasm.tokenizeBatchAscii(docs)).toEqual(docs.map(tokenizeLexical));
      }
    });

    it("matches the verified policies and PFX2 limit boundaries", async () => {
      const wasm = await core();
      expect(wasm.abiVersion()).toBe(1);
      for (const payload of [0, 15, 16, 17, 65535, 65536, 65537, Number.MAX_SAFE_INTEGER])
        for (const argv of [0, 1, 256, 257]) for (const env of [0, 64, 65]) {
          expect(wasm.execLimitsOk(BigInt(payload), BigInt(argv), BigInt(env), 0n)).toBe(payload >= 16 && payload <= 65536 && argv >= 1 && argv <= 256 && env <= 64);
          expect(wasm.execLimitsOk(BigInt(payload), BigInt(argv), 0n, BigInt(env))).toBe(payload >= 16 && payload <= 65536 && argv >= 1 && argv <= 256 && env <= 64);
        }
      expect(wasm.execLimitsOk((1n << 64n) - 1n, 1n, 0n, 0n)).toBe(false);
      expect(() => wasm.execLimitsOk(-1n, 1n, 0n, 0n)).toThrow(RangeError);
      for (const value of [undefined, null, 0, -1, 1, 20, Number.MAX_SAFE_INTEGER]) {
        const present = value !== null && value !== undefined;
        const valid = typeof value === "number" && Number.isSafeInteger(value) && value > 0;
        const actual = wasm.outputCeiling(present, valid, valid ? BigInt(value) : 0n, 7n);
        try { expect(actual).toBe(BigInt(hostOutputCeiling(value, 7, "limit"))); }
        catch (error) {
          if (error instanceof Error && error.message.includes("positive safe integer")) expect(actual).toBe(0n);
          else throw error;
        }
      }
      for (const a of [false, true]) for (const b of [false, true]) {
        const callback = () => 1;
        expect(wasm.humanWaitAllowed(a, b)).toBe(providerHumanWait(a ? callback : undefined, b ? 1 : undefined) !== undefined);
        expect(wasm.actorNameDecision(a, b)).toBe(actorNameDecision(a, b));
        for (const c of [false, true]) for (const d of [false, true]) expect(wasm.useNormalized(a, b, c, d)).toBe(useNormalized(a, b, c, d));
      }
    });

    it("matches budgets and safe UTF-16 fitting across digit and surrogate boundaries", async () => {
      const wasm = await core();
      for (const max of [-1000, -1, 0, 1, 255, 256, 257, 1000, 20000, 30000, Number.MAX_SAFE_INTEGER]) {
        for (const success of [false, true]) expect(wasm.modelOutputBudget(BigInt(max), success)).toBe(BigInt(modelOutputBudget(max, success)));
        for (const reserve of [-500, 0, 1, 256, 1000]) expect(wasm.outputFormatBudget(BigInt(max), BigInt(reserve))).toBe(BigInt(outputFormatBudget(max, reserve)));
      }
      const cases = ["", "abc", "😀", "ab😀c", "a".repeat(40) + "😀" + "x".repeat(40) + "😀" + "z".repeat(40), "\ud800x\udc00".repeat(60)];
      for (let i = 0; i < 500; i++) cases.push(sample("abc😀XYZ", 30 + random(600)));
      for (const text of cases) {
        const budgets = [0, 1, 44, 45, 46, 47, 60, 99, 100, text.length - 1, text.length, text.length + 1, random(700)];
        for (const limit of budgets) {
          expect(wasm.fitBodyUtf16(text, BigInt(limit))).toEqual(refBody(text, limit));
          const plain = "a".repeat(text.length);
          expect(wasm.fitBodyPlan(BigInt(text.length), BigInt(limit))).toEqual(refBody(plain, limit));
        }
        for (const index of [-5, 0, 1, Math.floor(text.length / 2), text.length, text.length + 4]) {
          expect(wasm.safeSliceEnd(text, BigInt(index))).toBe(BigInt(safeSliceEnd(text, index)));
          expect(wasm.safeSliceStart(text, BigInt(index))).toBe(BigInt(safeSliceStart(text, index)));
        }
      }
      expect(wasm.fitBodyPlan((1n << 64n) - 1n, 100n)).toBeDefined();
      expect(wasm.safeSliceEnd("abc", 1n << 80n)).toBe(3n);
      expect(wasm.safeSliceStart("abc", -1n)).toBe(0n);
    });

    it("reconstructs the actual boundModelOutput result from WASM body plans", async () => {
      const wasm = await core();
      const artifactPath = "/tmp/full-output.txt";
      const marker = (shown: number, omitted: number, total: number): string =>
        `[OUTPUT TRUNCATED: ${shown} chars shown, ${omitted} omitted. Full output (${total} chars) saved to: ${artifactPath}]`;
      for (const text of ["x".repeat(800), "A😀B".repeat(300), "a".repeat(300) + "😀" + "b".repeat(400)]) {
        for (const limit of [220, 240, 300, 400, 600]) {
          const total = text.length;
          const budget = limit - 2 - marker(total, total, total).length;
          const buildBody = (bodyBudget: number): { body: string; shown: number; omitted: number } | undefined => {
            const plan = wasm.fitBodyUtf16(text, BigInt(bodyBudget));
            if (!plan) return undefined;
            const head = Number(plan.headEnd), tail = Number(plan.tailStart), omitted = Number(plan.omitted);
            const body = omitted === 0 ? text : `${text.slice(0, head)}\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n${text.slice(tail)}`;
            return { body, shown: total - omitted, omitted };
          };
          let fitted = buildBody(budget);
          expect(fitted).toBeDefined();
          const tightBudget = limit - 2 - marker(fitted!.shown, fitted!.omitted, total).length;
          if (tightBudget > budget) {
            const tight = buildBody(tightBudget);
            if (tight && tight.body.length + 2 + marker(tight.shown, tight.omitted, total).length <= limit) fitted = tight;
          }
          const expected = { text: `${fitted!.body}\n\n${marker(fitted!.shown, fitted!.omitted, total)}`, artifactPath, originalChars: total, omittedChars: fitted!.omitted };
          expect(await boundModelOutput(text, limit, text, async () => artifactPath)).toEqual(expected);
        }
      }
    });

    it("matches entropy spelling, safe keys, uniqueness and canonical numeric strings", async () => {
      const wasm = await core();
      expect(NORMAL_FORM_VERSION).toBe(1);
      expect(MAX_NORMAL_FORM_RULES).toBe(128);
      const forms = ["", "a", "_a", "ABC-def_3 Hi", "_", "İstanbul", "é", "A\n", "1abc", ...Array.from({ length: 600 }, () => sample("aAZz019_ -!é", random(35)))];
      for (const value of forms) expect(wasm.entropyNormalizeForm(value)).toBe(refForm(value));
      const keys = ["__proto__", "constructor", "prototype", "", "x".repeat(128), "x".repeat(129), "😀".repeat(64), "😀".repeat(65), "é".repeat(128), "İstanbul", ...forms];
      for (const key of keys) {
        const plan = { version: 1, ref: "x", baseSchemaDigest: "a".repeat(64), rules: [{ kind: "numeric-string", key }] };
        expect(wasm.entropySafeKey(key)).toBe(isNormalFormPlan(plan));
      }
      const values = ["A-B", "a_b", "unambiguous", "invalid!", "HTML", "html"];
      expect([...wasm.uniqueForms(values)]).toEqual([["unambiguous", "unambiguous"]]);
      const schema = { type: "object", additionalProperties: false, required: ["value"], properties: { value: { type: "number" } } };
      const plan = deriveNormalFormPlan("example", schema)!;
      for (const value of ["0", "-0", "1", "1.0", "01", "-1", "1.5", "1e+21", "0.000001", "Infinity", "NaN", "9007199254740993"]) {
        const result = applyNormalFormPlan("example", schema, { value }, plan).args.value;
        expect(wasm.isCanonicalNumericString(value)).toBe(typeof result === "number");
      }
    });

    it("matches ASCII, Unicode fallback, ordering, query modes, and allocation growth", async () => {
      const wasm = await core();
      const texts = ["", "___", "ONE two-THREE", "İstanbul", "café ＡＢＣ", "𝟙𝟚 😀", "x\ud800y", ...Array.from({ length: 500 }, () => sample("abcXYZ012_ -.!\t\n", random(150)))];
      for (const text of texts) {
        expect(wasm.tokenizeLexical(text)).toEqual(tokenizeLexical(text));
        for (const mode of ["literal", "phrase", "regex"] as const) for (const match of ["any", "all"] as const) expect(wasm.planMemoryQuery(text, mode, match)).toEqual(planMemoryQuery(text, mode, match));
      }
      expect(wasm.planMemoryQuery(undefined)).toEqual(planMemoryQuery(undefined));
      for (const a of texts.slice(0, 30)) for (const b of texts.slice(0, 30)) expect(wasm.compareLexical(a, b)).toBe(compareLexical(a, b));
      const big = "A".repeat(1_500_000);
      expect(wasm.tokenizeLexical(big)).toEqual(tokenizeLexical(big));
      expect(wasm.entropyNormalizeForm("TEST_42")).toBe("test42");
    }, 30_000);

    it("matches tokenizeLexical for ASCII batches and falls back for non-ASCII", async () => {
      const wasm = await core();
      expect(wasm.bloodRecallTokenizeBatchAscii([])).toEqual([]);
      expect(wasm.tokenizeBatchAscii([])).toEqual([]);
      const alphabet = "abcXYZ012_ -.!\t\n";
      const fixtures = [
        [""], ["", ""], ["a"], ["", "a"], ["a", ""], ["", "", "b c", ""],
        ["Hello, WORLD_42!!", "ok? a-b", ""],
        Array.from({ length: 300 }, (_, index) => index % 11 === 0 ? "" : sample(alphabet, random(160))),
      ];
      for (const docs of fixtures) {
        const expected = docs.map(tokenizeLexical);
        expect(wasm.bloodRecallTokenizeBatchAscii(docs)).toEqual(expected);
        expect(wasm.tokenizeBatchAscii(docs)).toEqual(expected);
      }
      for (let batch = 0; batch < 80; batch++) {
        const count = 1 + random(32);
        const docs = Array.from({ length: count }, () => random(7) === 0 ? "" : sample(alphabet, random(120)));
        expect(wasm.bloodRecallTokenizeBatchAscii(docs)).toEqual(docs.map(tokenizeLexical));
      }
      for (const docs of [["café"], ["ok", "ＡＢＣ"], ["abc", "😀"], ["x\ud800y"], ["İstanbul"], ["", "plain", "é"]]) {
        expect(wasm.bloodRecallTokenizeBatchAscii(docs)).toBeUndefined();
        expect(wasm.tokenizeBatchAscii(docs)).toBeUndefined();
      }
    });

    it("enforces raw ABI status codes and publishes a trap record", async () => {
      const module = await WebAssembly.compile(readFileSync(binaries.get(opt)!));
      expect(WebAssembly.Module.imports(module)).toEqual([]);
      const instance = await WebAssembly.instantiate(module, {});
      const e = instance.exports as WebAssembly.Exports & {
        memory: WebAssembly.Memory;
        __wasm_call_ctors: () => void;
        __blood_last_trap_ptr: () => number;
        blood_alloc: (size: number, align: number) => number;
        blood_free: (ptr: number, size: number) => void;
        fc_entropy_normalize_form: (src: number, len: number, dst: number, cap: number) => number;
        fc_recall_tokenize_ascii: (src: number, len: number, dst: number, cap: number) => bigint;
        fc_recall_tokenize_batch_ascii: (src: number, len: number, dst: number, cap: number) => bigint;
        fc_fit_body_plan: (length: bigint, budget: bigint, h: number, t: number, o: number) => number;
      };
      e.__wasm_call_ctors();
      const ptr = e.blood_alloc(64, 16) >>> 0;
      expect(ptr).not.toBe(0);
      let memory = new Uint8Array(e.memory.buffer);
      memory.set([65, 66, 255], ptr);
      memory.fill(77, ptr + 16, ptr + 24);
      expect(e.fc_recall_tokenize_ascii(ptr, 3, ptr + 16, 1)).toBe(-1n);
      expect(memory[ptr + 16]).toBe(77);
      expect(e.fc_recall_tokenize_ascii(ptr, 2, ptr + 16, 1)).toBe(-2n);
      expect(memory[ptr + 16]).toBe(77);
      expect(e.fc_entropy_normalize_form(ptr, 3, ptr + 16, 1)).toBe(-1);
      expect(e.fc_entropy_normalize_form(ptr, 2, ptr + 16, 1)).toBe(-2);
      memory.set([65, 1, 255], ptr);
      expect(e.fc_recall_tokenize_batch_ascii(ptr, 3, ptr + 16, 1)).toBe(-1n);
      expect(memory[ptr + 16]).toBe(77);
      memory.set([65, 1, 66], ptr);
      expect(e.fc_recall_tokenize_batch_ascii(ptr, 3, ptr + 16, 1)).toBe(-2n);
      expect(memory[ptr + 16]).toBe(77);
      e.blood_free(ptr, 64);
      const trap = e.__blood_last_trap_ptr() >>> 0;
      expect(new DataView(e.memory.buffer).getUint32(trap, true)).toBe(0);
      expect(() => e.fc_fit_body_plan(100n, 60n, 0, 0, 0)).toThrow();
      memory = new Uint8Array(e.memory.buffer);
      expect(new DataView(memory.buffer).getUint32(trap, true)).not.toBe(0);
    });

    it("computes BM25 with exact fractional averages and bounded f64 error", async () => {
      const wasm = await core();
      for (let docs = 1; docs <= 80; docs++) for (let df = 1; df <= docs; df += 7) for (const tf of [1, 2, 7]) {
        const docLength = 1 + (docs % 17), average = 1 + (docs % 13) / 4;
        const expected = Math.log((docs - df + 0.5) / (df + 0.5) + 1) * ((tf * (1.2 + 1)) / (tf + 1.2 * (1 - 0.75 + 0.75 * (docLength / average))));
        const actual = wasm.bm25TermScore(BigInt(tf), BigInt(docLength), average, BigInt(df), BigInt(docs));
        expect(Math.abs(actual - expected)).toBeLessThanOrEqual(2e-15 * Math.max(1, Math.abs(expected)));
      }
      for (const average of [4 / 3, 17 / 7, 0.5, 1 / 3, 2.25]) {
        for (const [tf, docLength, df, docs] of [[1, 1, 1, 1], [2, 5, 3, 10], [7, 3, 1, 2], [4, 17, 5, 9]] as const) {
          const expected = Math.log((docs - df + 0.5) / (df + 0.5) + 1) * ((tf * (1.2 + 1)) / (tf + 1.2 * (1 - 0.75 + 0.75 * (docLength / average))));
          const actual = wasm.bm25TermScore(BigInt(tf), BigInt(docLength), average, BigInt(df), BigInt(docs));
          const alias = wasm.bloodRecallBm25TermScore(BigInt(tf), BigInt(docLength), average, BigInt(df), BigInt(docs));
          expect(actual).toBe(alias);
          expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-14);
        }
      }
      expect(wasm.bm25TermScore(0n, 1n, 1, 1n, 1n)).toBe(0);
      expect(wasm.bm25TermScore(1n, 1n, 0, 1n, 1n)).toBe(0);
    });
  });

  it("builds and loads lazily and reports a concise benchmark", async () => {
    resetBloodCoreWasmForTest();
    const oldLoad = loadBloodCoreWasm(path.join(temp, "missing.wasm"));
    resetBloodCoreWasmForTest();
    const newLoad = loadBloodCoreWasm();
    await expect(oldLoad).rejects.toThrow();
    expect(loadBloodCoreWasm()).toBe(newLoad);
    const wasm = await newLoad;
    const ascii = "Alpha_beta, file-path 1234! delta epsilon ABC_DEF and more.";
    const form = "A_long-Form with_Several-fields123";
    const measure = (n: number, fn: () => unknown): number => { const start = performance.now(); for (let i = 0; i < n; i++) fn(); return performance.now() - start; };
    for (let i = 0; i < 100; i++) { wasm.tokenizeLexical(ascii); tokenizeLexical(ascii); wasm.entropyNormalizeForm(form); refForm(form); }
    const tokWasm = measure(2000, () => wasm.tokenizeLexical(ascii));
    const tokTs = measure(2000, () => tokenizeLexical(ascii));
    const formWasm = measure(10000, () => wasm.entropyNormalizeForm(form));
    const formTs = measure(10000, () => refForm(form));
    const docs = Array.from({ length: 2000 }, (_, i) => `Doc_${i}: Alpha_beta, file-path 1234! delta epsilon ABC_DEF and more.`);
    for (let i = 0; i < 5; i++) {
      wasm.bloodRecallTokenizeBatchAscii(docs);
      for (const doc of docs) { wasm.tokenizeLexical(doc); tokenizeLexical(doc); }
    }
    const rounds = 5;
    const perCallWasm = measure(rounds, () => { for (const doc of docs) wasm.tokenizeLexical(doc); }) / rounds;
    const batchWasm = measure(rounds, () => wasm.bloodRecallTokenizeBatchAscii(docs)) / rounds;
    const batchTs = measure(rounds, () => { for (const doc of docs) tokenizeLexical(doc); }) / rounds;
    console.log(`Blood WASM vs TS: tokenize 2,000x ${tokWasm.toFixed(2)}ms vs ${tokTs.toFixed(2)}ms; normalize 10,000x ${formWasm.toFixed(2)}ms vs ${formTs.toFixed(2)}ms; batch tokenize 2,000 docs per-call WASM ${perCallWasm.toFixed(2)}ms vs batch WASM ${batchWasm.toFixed(2)}ms vs TS ${batchTs.toFixed(2)}ms; WASM ${readFileSync(defaultWasm).length} bytes`);
  }, 30_000);


  it("preserves digest and batch lexical parity with the optional WASM tokenizer", async () => {
    const { warmBloodLexicalTokenizer, tokenizeLexicalBatch, tokenizeLexical: js } = await import("../src/memory/tokenize.js");
    const { foldSessionDigest } = await import("../src/memory/digest.js");
    const prior = process.env.PI_FABRIC_BLOOD_WASM;
    try {
      process.env.PI_FABRIC_BLOOD_WASM = "1";
      expect(await warmBloodLexicalTokenizer()).toBe(true);
      for (const texts of [["Hello WORLD 42", "other words"], ["ASCII first", "Tiếng Việt", "ASCII last"], ["one\x01two", "THREE"], Array.from({ length: 300 }, (_, i) => `entry ${i} long word`), ["", "", "words", ""]]) {
        const entries = texts.map((text, index) => ({ sessionFile: "f", sessionId: "s", index, entryId: null, parentId: null, type: "message", role: null, toolName: null, text, timestamp: null, isError: false, truncated: false }));
        for (const maxVocabularyBytes of [20, 100000]) {
          const input = { sessionId: "s", file: "f", cwd: "c", entries, maxVocabularyBytes };
          process.env.PI_FABRIC_BLOOD_WASM = "1";
          const accelerated = foldSessionDigest(input);
          expect(tokenizeLexicalBatch(texts)).toEqual(texts.map(js));
          process.env.PI_FABRIC_BLOOD_WASM = "0";
          expect(foldSessionDigest(input)).toEqual(accelerated);
          expect(await warmBloodLexicalTokenizer()).toBe(false);
        }
      }
    } finally {
      if (prior === undefined) delete process.env.PI_FABRIC_BLOOD_WASM; else process.env.PI_FABRIC_BLOOD_WASM = prior;
    }
  });


  it("falls back and caches a failed optional WASM load", async () => {
    const { vi } = await import("vitest");
    const prior = process.env.PI_FABRIC_BLOOD_WASM;
    const load = vi.fn().mockRejectedValue(new Error("missing WASM"));
    try {
      process.env.PI_FABRIC_BLOOD_WASM = "1";
      vi.resetModules();
      vi.doMock("../src/core/blood-core-wasm.js", () => ({ loadBloodCoreWasm: load }));
      const tokenizer = await import("../src/memory/tokenize.js");
      expect(await tokenizer.warmBloodLexicalTokenizer()).toBe(false);
      expect(await tokenizer.warmBloodLexicalTokenizer()).toBe(false);
      expect(load).toHaveBeenCalledTimes(1);
      expect(tokenizer.tokenizeLexicalBatch(["Hello", "Tiếng Việt"])).toEqual([["hello"], ["tiếng", "việt"]]);
    } finally {
      vi.doUnmock("../src/core/blood-core-wasm.js");
      vi.resetModules();
      if (prior === undefined) delete process.env.PI_FABRIC_BLOOD_WASM; else process.env.PI_FABRIC_BLOOD_WASM = prior;
    }
  });

});
