// Optional experimental Blood backend. Nothing reads or instantiates WASM at
// module evaluation: loadBloodCoreWasm is the only initialization point.
type Fn = (...args: never[]) => unknown;
type Exports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  __blood_last_trap_ptr?: () => number;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (pointer: number, size: number) => void;
};
type Mode = "literal" | "phrase" | "regex";
type Match = "all" | "any";
type QueryPlan = { kind: "browse" } | { kind: "regex"; pattern: string } |
  { kind: "phrase"; phrase: string; terms: string[] } | { kind: "terms"; terms: string[]; match: Match };
type BodyPlan = { headEnd: bigint; tailStart: bigint; omitted: bigint };

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const u64 = (n: bigint): bigint => {
  if (n < 0n || n > U64_MAX) throw new RangeError("Expected a u64");
  return n;
};
const i64 = (n: bigint): bigint => {
  if (n < I64_MIN || n > I64_MAX) throw new RangeError("Expected an i64");
  return n;
};
const bit = (value: boolean): number => value ? 1 : 0;
const sliceIndex = (n: bigint): bigint => n < 0n ? 0n : n > U64_MAX ? U64_MAX : n;

class Core {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private poisoned = false;
  constructor(private readonly e: Exports) {}

  private call<T>(name: string, ...args: Array<number | bigint>): T {
    if (this.poisoned) throw new Error("Blood WASM instance was trapped; reset it before retrying");
    const fn = this.e[name] as Fn | undefined;
    if (typeof fn !== "function") throw new Error(`Missing Blood WASM export ${name}`);
    try {
      const value = (fn as (...values: Array<number | bigint>) => T)(...args);
      const ptr = this.e.__blood_last_trap_ptr?.() ?? 0;
      if (ptr !== 0) {
        const p = ptr >>> 0;
        if (p + 4 > this.e.memory.buffer.byteLength) throw new Error("Invalid Blood trap pointer");
        const code = new DataView(this.e.memory.buffer).getUint32(p, true);
        if (code !== 0) throw new Error(`Blood WASM trap ${code} in ${name}`);
      }
      return value;
    } catch (error) {
      this.poisoned = true;
      throw error;
    }
  }

  private scratch<T>(sizes: number[], run: (ptrs: number[]) => T): T {
    const ptrs: number[] = [];
    try {
      for (const size of sizes) {
        if (!Number.isSafeInteger(size) || size < 0 || size > 0xfffffff0) throw new RangeError("WASM allocation too large");
        const ptr = this.call<number>("blood_alloc", Math.max(1, size), 16) >>> 0;
        if (!ptr) throw new Error("Blood WASM allocation failed");
        ptrs.push(ptr);
      }
      return run(ptrs);
    } finally {
      for (let i = ptrs.length - 1; i >= 0; i--) {
        if (this.poisoned) this.e.blood_free(ptrs[i]!, Math.max(1, sizes[i]!));
        else this.call<void>("blood_free", ptrs[i]!, Math.max(1, sizes[i]!));
      }
    }
  }

  private inputBytes<T>(input: string, outputSize: number, run: (src: number, len: number, dst: number) => T): T {
    const bytes = this.encoder.encode(input);
    return this.scratch([bytes.length, outputSize < 0 ? bytes.length : outputSize], ([src, dst]) => {
      // alloc may grow memory; acquire views only after all allocations.
      new Uint8Array(this.e.memory.buffer).set(bytes, src!);
      return run(src!, bytes.length, dst!);
    });
  }

  private inputUtf16<T>(text: string, extra: number, run: (ptr: number, len: number, extraPtr: number) => T): T {
    return this.scratch([text.length * 2, extra], ([ptr, out]) => {
      const view = new DataView(this.e.memory.buffer);
      for (let i = 0; i < text.length; i++) view.setUint16(ptr! + 2 * i, text.charCodeAt(i), true);
      return run(ptr!, text.length, out!);
    });
  }

  private readPlan(pointer: number): BodyPlan {
    const view = new DataView(this.e.memory.buffer);
    return { headEnd: view.getBigUint64(pointer, true), tailStart: view.getBigUint64(pointer + 8, true), omitted: view.getBigUint64(pointer + 16, true) };
  }

  abiVersion(): number { return this.call<number>("fc_abi_version") >>> 0; }
  execLimitsOk(payload: bigint, argv: bigint, set: bigint, unset: bigint): boolean {
    return this.call<number>("fc_exec_limits_ok", u64(payload), u64(argv), u64(set), u64(unset)) === 1;
  }
  outputCeiling(present: boolean, valid: boolean, requested: bigint, fallback: bigint): bigint {
    return BigInt.asUintN(64, this.call<bigint>("fc_output_ceiling", bit(present), bit(valid), u64(requested), u64(fallback)));
  }
  humanWaitAllowed(available: boolean, deadline: boolean): boolean {
    return this.call<number>("fc_human_wait_allowed", bit(available), bit(deadline)) === 1;
  }
  useNormalized(canonical: boolean, proven: boolean, changed: boolean, validAfter: boolean): boolean {
    return this.call<number>("fc_use_normalized", bit(canonical), bit(proven), bit(changed), bit(validAfter)) === 1;
  }
  actorNameDecision(active: boolean, stopped: boolean): "available" | "active" | "stopped" {
    const decision = this.call<number>("fc_actor_name_decision", bit(active), bit(stopped));
    if (decision === 1) return "active";
    if (decision === 2) return "stopped";
    if (decision === 0) return "available";
    throw new Error("Invalid Blood actor decision");
  }
  modelOutputBudget(configured: bigint, success: boolean): bigint {
    return this.call<bigint>("fc_model_output_budget", i64(configured), bit(success));
  }
  outputFormatBudget(max: bigint, reserved: bigint): bigint {
    return this.call<bigint>("fc_output_format_budget", i64(max), i64(reserved));
  }
  fitBodyPlan(length: bigint, budget: bigint): BodyPlan | undefined {
    return this.scratch([24], ([out]) => {
      const ok = this.call<number>("fc_fit_body_plan", u64(length), i64(budget), out!, out! + 8, out! + 16);
      return ok === 1 ? this.readPlan(out!) : undefined;
    });
  }
  fitBodyUtf16(text: string, budget: bigint): BodyPlan | undefined {
    return this.inputUtf16(text, 24, (ptr, len, out) => {
      const ok = this.call<number>("fc_fit_body_utf16", ptr, len, i64(budget), out, out + 8, out + 16);
      return ok === 1 ? this.readPlan(out) : undefined;
    });
  }
  safeSliceEnd(text: string, index: bigint): bigint {
    return this.inputUtf16(text, 0, (ptr, len) => BigInt.asUintN(64, this.call<bigint>("fc_safe_slice_end_utf16", ptr, len, sliceIndex(index))));
  }
  safeSliceStart(text: string, index: bigint): bigint {
    return this.inputUtf16(text, 0, (ptr, len) => BigInt.asUintN(64, this.call<bigint>("fc_safe_slice_start_utf16", ptr, len, sliceIndex(index))));
  }
  entropyNormalizeForm(text: string): string | undefined {
    return this.inputBytes(text, -1, (src, len, dst) => {
      const n = this.call<number>("fc_entropy_normalize_form", src, len, dst, len);
      if (n === -1) return undefined;
      if (n < 0) throw new Error(`Blood normalizer failed: ${n}`);
      return this.decoder.decode(new Uint8Array(this.e.memory.buffer, dst, n));
    });
  }
  entropySafeKey(text: string): boolean {
    return this.inputBytes(text, 0, (src, len) => this.call<number>("fc_entropy_safe_key", src, len) === 1);
  }
  uniqueForms(values: readonly string[]): Map<string, string> {
    const grouped = new Map<string, string[]>();
    for (const value of values) {
      const key = this.entropyNormalizeForm(value);
      if (!key) continue;
      const group = grouped.get(key) ?? [];
      group.push(value);
      grouped.set(key, group);
    }
    return new Map([...grouped].filter(([, group]) => group.length === 1).map(([key, group]) => [key, group[0]!]));
  }
  isCanonicalNumericString(text: string): boolean {
    const n = Number(text);
    return Number.isFinite(n) && String(n) === text;
  }
  tokenizeLexical(text: string): string[] {
    const bytes = this.encoder.encode(text);
    return this.scratch([bytes.length, bytes.length], ([src, dst]) => {
      new Uint8Array(this.e.memory.buffer).set(bytes, src!);
      const result = this.call<bigint>("fc_recall_tokenize_ascii", src!, bytes.length, dst!, bytes.length);
      // Keep precisely the host's NFKC/Unicode-regex semantics on fallback.
      if (result === -1n) return [...text.normalize("NFKC").matchAll(/[\p{L}\p{N}_]+/gu)].map((match) => match[0].toLowerCase());
      if (result < 0n) throw new Error(`Blood tokenizer failed: ${result}`);
      if (result === 0n) return [];
      return this.decoder.decode(new Uint8Array(this.e.memory.buffer, dst!, Number(result))).split("\0");
    });
  }
  compareLexical(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
  planMemoryQuery(query: string | undefined, mode: Mode = "literal", match: Match = "any"): QueryPlan {
    if (query === undefined || query.trim().length === 0) return { kind: "browse" };
    if (mode === "regex") return { kind: "regex", pattern: query };
    const terms = [...new Set(this.tokenizeLexical(query))];
    return mode === "phrase" ? { kind: "phrase", phrase: query.trim().normalize("NFKC").toLowerCase(), terms } : { kind: "terms", terms, match };
  }
  tokenizeBatchAscii(docs: readonly string[]): string[][] | undefined {
    if (docs.length === 0) return [];
    for (const doc of docs) { if (doc.includes("\x01")) return undefined; }
    const bytes = this.encoder.encode(docs.join("\x01"));
    return this.scratch([bytes.length, bytes.length], ([src, dst]) => {
      new Uint8Array(this.e.memory.buffer).set(bytes, src!);
      const result = this.call<bigint>("fc_recall_tokenize_batch_ascii", src!, bytes.length, dst!, bytes.length);
      if (result === -1n) return undefined;
      if (result < 0n) throw new Error(`Blood batch tokenizer failed: ${result}`);
      if (result === 0n) return [[]];
      const text = this.decoder.decode(new Uint8Array(this.e.memory.buffer, dst!, Number(result)));
      return text.split("\x01").map((doc) => (doc.length === 0 ? [] : doc.split("\0")));
    });
  }
  bloodRecallTokenizeBatchAscii(docs: readonly string[]): string[][] | undefined {
    return this.tokenizeBatchAscii(docs);
  }
  bm25TermScore(tf: bigint, docLen: bigint, avgDocLen: number, df: bigint, count: bigint): number {
    return this.call<number>("fc_recall_bm25_term_score", u64(tf), u64(docLen), avgDocLen, u64(df), u64(count));
  }
  bloodRecallBm25TermScore(tf: bigint, docLen: bigint, avgDocLen: number, df: bigint, count: bigint): number {
    return this.bm25TermScore(tf, docLen, avgDocLen, df, count);
  }
}

let instance: Promise<Core> | undefined;

/** The optional path is intended for isolated builds/tests; reset before changing it. */
export function loadBloodCoreWasm(wasmPath?: string): Promise<Core> {
  if (instance) return instance;
  const loading = (async () => {
    const { readFile } = await import("node:fs/promises");
    const { existsSync } = await import("node:fs");
    const candidates = ["../wasm/fabric_core.wasm", "./wasm/fabric_core.wasm", "../../dist/wasm/fabric_core.wasm"].map((path) => new URL(path, import.meta.url));
    const path = wasmPath ?? candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
    const binary = await readFile(path);
    const { instance: wasm } = await WebAssembly.instantiate(binary, {});
    const exports = wasm.exports as Exports;
    if (!(exports.memory instanceof WebAssembly.Memory) || typeof exports.blood_alloc !== "function" || typeof exports.blood_free !== "function") {
      throw new Error("Invalid Blood WASM memory or allocator exports");
    }
    exports.__wasm_call_ctors?.();
    const core = new Core(exports);
    if (core.abiVersion() !== 1) throw new Error("Unsupported Blood core ABI version");
    return core;
  })();
  const cached = loading.catch((error: unknown) => {
    // A reset may already have installed a different in-flight load.
    if (instance === cached) instance = undefined;
    throw error;
  });
  instance = cached;
  return cached;
}

export function resetBloodCoreWasmForTest(): void { instance = undefined; }
