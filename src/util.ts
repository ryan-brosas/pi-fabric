export const countNewlines = (value: string): number => {
  let count = 0;
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) === 10) count++;
  }
  return count;
};

// Scratch space is private to synchronous calls. Allocate on first use and
// avoid retaining a large row after an unusually long signature.
let masks: Int32Array | undefined;
let scratch: Uint32Array | undefined;

/** UTF-16 code-unit Levenshtein distance, capped at limit + 1 for integer limits. */
export function editDistance(a: string, b: string, limit = Infinity): number {
  if (a === b) return 0;
  if (a.length > b.length) return editDistance(b, a, limit);
  if (b.length - a.length > limit) return limit + 1;

  let start = 0;
  let end = a.length;
  while (start < end && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  while (end > start && a.charCodeAt(end - 1) === b.charCodeAt(end - 1 + b.length - a.length)) end--;
  const m = end - start;
  const n = m + b.length - a.length;
  if (!m) return n;

  // Myers' bit-vector recurrence fits a short pattern in one JS bitwise word.
  // Only the pattern must be ASCII. Other text units have an empty match mask.
  if (m <= 32) {
    const matches = masks ??= new Int32Array(128);
    let i = 0;
    for (; i < m; i++) {
      const code = a.charCodeAt(start + i);
      if (code >= matches.length) break;
      matches[code] = matches[code]! | (1 << i);
    }
    if (i === m) {
      let positive = -1;
      let negative = 0;
      let score = m;
      const high = 1 << (m - 1);
      for (let j = 0; j < n; j++) {
        const equal = matches[b.charCodeAt(start + j)] ?? 0;
        const vertical = equal | negative;
        const horizontal = (((equal & positive) + positive) ^ positive) | equal;
        let plus = negative | ~(horizontal | positive);
        let minus = positive & horizontal;
        if (plus & high) score++;
        if (minus & high) score--;
        plus = (plus << 1) | 1;
        minus <<= 1;
        positive = minus | ~(vertical | plus);
        negative = plus & vertical;
      }
      matches.fill(0);
      return Math.min(score, limit + 1);
    }
    matches.fill(0);
  }

  // Longer or non-ASCII patterns use one row. A path within the limit
  // cannot leave the diagonal band, even if the scratch row has stale cells.
  const row = m <= 1024 ? (scratch ??= new Uint32Array(1025)) : new Uint32Array(m + 1);
  for (let j = 0; j <= Math.min(m, limit); j++) row[j] = j;
  for (let i = 1; i <= n; i++) {
    const first = Math.max(1, i - limit);
    const last = Math.min(m, i + limit);
    let diagonal = row[first - 1]!;
    row[first - 1] = first === 1 ? i : limit + 1;
    const code = b.charCodeAt(start + i - 1);
    let best = Infinity;
    for (let j = first; j <= last; j++) {
      const above = j === i + limit ? limit + 1 : row[j]!;
      const cost = code === a.charCodeAt(start + j - 1) ? 0 : 1;
      const value = Math.min(above + 1, row[j - 1]! + 1, diagonal + cost);
      row[j] = value;
      best = Math.min(best, value);
      diagonal = above;
    }
    if (best > limit) return limit + 1;
  }
  return Math.min(row[m]!, limit + 1);
}

const isHighSurrogate = (value: string, index: number): boolean => {
  const code = value.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
};

const isLowSurrogate = (value: string, index: number): boolean => {
  const code = value.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** Clamp a slice end index so it never splits a UTF-16 surrogate pair. */
export const safeSliceEnd = (value: string, end: number): number => {
  const clamped = Math.max(0, Math.min(value.length, end));
  return clamped > 0 && clamped < value.length && isHighSurrogate(value, clamped - 1) && isLowSurrogate(value, clamped)
    ? clamped - 1
    : clamped;
};

/** Clamp a slice start index so it never splits a UTF-16 surrogate pair. */
export const safeSliceStart = (value: string, start: number): number => {
  const clamped = Math.max(0, Math.min(value.length, start));
  return clamped > 0 && clamped < value.length && isHighSurrogate(value, clamped - 1) && isLowSurrogate(value, clamped)
    ? clamped + 1
    : clamped;
};

export const truncateMiddle = (value: string, maxChars: number): string => {
  if (!Number.isFinite(maxChars)) return maxChars > 0 ? value : "";
  const limit = Math.max(0, Math.floor(maxChars));
  if (value.length <= limit) return value;
  if (limit === 0) return "";
  let omitted = value.length - limit;
  let marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  for (let pass = 0; pass < 3; pass++) {
    const nextOmitted = value.length - Math.max(0, limit - marker.length);
    if (nextOmitted === omitted) break;
    omitted = nextOmitted;
    marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  }
  const available = limit - marker.length;
  if (available <= 0) return value.slice(0, safeSliceEnd(value, limit));
  let headEnd = safeSliceEnd(value, Math.ceil(available / 2));
  let tailStart = safeSliceStart(value, value.length - Math.floor(available / 2));
  if (headEnd > tailStart) tailStart = headEnd;
  let kept = headEnd + (value.length - tailStart);
  omitted = value.length - kept;
  marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  while (kept + marker.length > limit) {
    if (headEnd > 0) headEnd = safeSliceEnd(value, headEnd - 1);
    else if (tailStart < value.length) tailStart = safeSliceStart(value, tailStart + 1);
    else return value.slice(0, safeSliceEnd(value, limit));
    kept = headEnd + (value.length - tailStart);
    omitted = value.length - kept;
    marker = `\n\n... ${omitted} characters omitted by Pi Fabric ...\n\n`;
  }
  if (kept <= 0) return value.slice(0, safeSliceEnd(value, limit));
  return `${value.slice(0, headEnd)}${marker}${value.slice(tailStart)}`;
};

const INLINE_BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const INLINE_BASIC = /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi;
const INLINE_KNOWN_TOKEN = /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk_live_[A-Za-z0-9_-]{12,}|(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b/g;
const INLINE_PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const INLINE_HEADER = /\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie|X-Api-Key)\s*:\s*[^\r\n;]+/gi;
const INLINE_ENV_ASSIGN = /\b([A-Z0-9_]*(?:PASSWORD|PASSWD|TOKEN|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|COOKIE)[A-Z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi;
const INLINE_CLI_FLAG = /(--?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|credential|cookie))(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi;
const INLINE_URL_CREDS = /(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

// Combined quick pre-check matching any trigger for the 8 inline patterns below
// so ordinary text skips 8 regex allocations/scans in a single test.
const INLINE_SECRET_HINT =
  /bearer\s|basic\s|-----begin\s|sk[-_]|pk[-_]|ghp[-_]|github_pat[-_]|xox[baprs][-_]|akia|:|=|--?(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|credential|cookie)\b/i;

export const redactInlineSecrets = (value: string): string => {
  if (!INLINE_SECRET_HINT.test(value)) return value;
  return value
    .replace(INLINE_PEM_BLOCK, "[redacted private key]")
    .replace(INLINE_BEARER, "Bearer [redacted]")
    .replace(INLINE_BASIC, "Basic [redacted]")
    .replace(INLINE_KNOWN_TOKEN, "[redacted]")
    .replace(INLINE_HEADER, "$1: [redacted]")
    .replace(INLINE_ENV_ASSIGN, "$1=[redacted]")
    .replace(INLINE_CLI_FLAG, "$1=[redacted]")
    .replace(INLINE_URL_CREDS, "$1[redacted]@");
};

const MAX_WALK_DEPTH = 16;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Recursively redact inline secrets across strings, arrays, and plain objects
 * without mutating the input or breaking non-plain objects / cycles.
 */
export const redactSecretsInValue = (
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown => {
  if (typeof value === "string") return redactInlineSecrets(value);
  if (depth >= MAX_WALK_DEPTH || typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[circular reference]";
  if (Array.isArray(value)) {
    seen.add(value);
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const next = redactSecretsInValue(item, depth + 1, seen);
      if (out) {
        out.push(next);
      } else if (next !== item) {
        out = value.slice(0, i);
        out.push(next);
      }
    }
    return out ?? value;
  }
  if (!isPlainObject(value)) return value;
  seen.add(value);
  let out: Record<string, unknown> | undefined;
  const entries = Object.entries(value);
  for (let i = 0; i < entries.length; i++) {
    const [key, entry] = entries[i]!;
    const next = redactSecretsInValue(entry, depth + 1, seen);
    if (out) {
      out[key] = next;
    } else if (next !== entry) {
      out = {};
      for (let j = 0; j < i; j++) {
        const [prevKey, prevVal] = entries[j]!;
        out[prevKey] = prevVal;
      }
      out[key] = next;
    }
  }
  return out ?? value;
};
