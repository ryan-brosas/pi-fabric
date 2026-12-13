export const countNewlines = (value: string): number => {
  let count = 0;
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) === 10) count++;
  }
  return count;
};

/** Levenshtein distance, for "did you mean" suggestions over short names. */
export const editDistance = (left: string, right: string): number => {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const above = row[j]!;
      row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[right.length]!;
};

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
