const CRON_MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

interface ParsedCronField {
  readonly wildcard: boolean;
  readonly values: ReadonlySet<number>;
}

interface ParsedCron {
  readonly minute: ParsedCronField;
  readonly hour: ParsedCronField;
  readonly dom: ParsedCronField;
  readonly month: ParsedCronField;
  readonly dow: ParsedCronField;
}

const MAX_SCAN_MINUTES = 4 * 366 * 24 * 60;

function parsePart(
  part: string,
  min: number,
  max: number,
  label: string,
  normalizeValue?: (value: number) => number,
): number[] {
  const slashIdx = part.indexOf("/");
  const rangePart = slashIdx >= 0 ? part.slice(0, slashIdx) : part;
  const stepPart = slashIdx >= 0 ? part.slice(slashIdx + 1) : undefined;
  if (!rangePart || (slashIdx >= 0 && (!stepPart || stepPart.includes("/")))) {
    throw new Error(`Invalid cron ${label} expression: ${part}`);
  }

  let step = 1;
  if (stepPart !== undefined) {
    if (!/^\d+$/.test(stepPart)) {
      throw new Error(`Invalid cron ${label} step: ${stepPart}`);
    }
    step = Number.parseInt(stepPart, 10);
    if (!Number.isSafeInteger(step) || step <= 0) {
      throw new Error(`Invalid cron ${label} step: ${stepPart}`);
    }
  }

  let start: number;
  let end: number;
  if (rangePart === "*") {
    start = min;
    end = max;
  } else if (rangePart.includes("-")) {
    const pieces = rangePart.split("-");
    if (pieces.length !== 2 || !/^\d+$/.test(pieces[0]!) || !/^\d+$/.test(pieces[1]!)) {
      throw new Error(`Invalid cron ${label} range: ${part}`);
    }
    start = Number.parseInt(pieces[0]!, 10);
    end = Number.parseInt(pieces[1]!, 10);
    if (start < min || end > max || start > end) {
      throw new Error(`Out-of-bounds cron ${label} range: ${part}`);
    }
  } else {
    if (!/^\d+$/.test(rangePart)) {
      throw new Error(`Invalid cron ${label} token: ${part}`);
    }
    start = Number.parseInt(rangePart, 10);
    if (start < min || start > max) {
      throw new Error(`Out-of-bounds cron ${label} value: ${part}`);
    }
    end = slashIdx >= 0 ? max : start;
  }

  const out: number[] = [];
  for (let v = start; v <= end; v += step) {
    out.push(normalizeValue ? normalizeValue(v) : v);
  }
  return out;
}

function parseField(
  token: string,
  min: number,
  max: number,
  label: string,
  normalizeValue?: (value: number) => number,
): ParsedCronField {
  const trimmed = token.trim();
  if (!trimmed) throw new Error(`Empty cron ${label} field`);
  const wildcard = trimmed === "*";
  const values = new Set<number>();
  for (const part of trimmed.split(",")) {
    for (const value of parsePart(part.trim(), min, max, label, normalizeValue)) {
      values.add(value);
    }
  }
  if (values.size === 0) {
    throw new Error(`Empty cron ${label} value set: ${token}`);
  }
  return { wildcard, values };
}

/** Parse a standard 5-field cron expression or @hourly/@daily/@weekly/@monthly/@yearly macro. */
function parseCron(expr: string): ParsedCron {
  const normalized = CRON_MACROS[expr.trim()] ?? expr.trim();
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression (expected 5 fields): ${expr}`);
  }
  return {
    minute: parseField(fields[0]!, 0, 59, "minute"),
    hour: parseField(fields[1]!, 0, 23, "hour"),
    dom: parseField(fields[2]!, 1, 31, "day-of-month"),
    month: parseField(fields[3]!, 1, 12, "month"),
    dow: parseField(fields[4]!, 0, 7, "day-of-week", (v) => (v === 7 ? 0 : v)),
  };
}

/** Validate a cron expression, throwing an Error on syntax or calendar impossibility. */
export function validateCron(expr: string): void {
  const parsed = parseCron(expr);
  // Ensure at least one calendar day exists across months if both dom and dow are wildcarded or dom-only.
  if (parsed.dow.wildcard) {
    const maxDaysByMonth = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let hasValidDay = false;
    for (const m of parsed.month.values) {
      const maxDay = maxDaysByMonth[m] ?? 0;
      for (const d of parsed.dom.values) {
        if (d <= maxDay) {
          hasValidDay = true;
          break;
        }
      }
      if (hasValidDay) break;
    }
    if (!hasValidDay) {
      throw new Error(`Impossible cron calendar date: ${expr}`);
    }
  }
}

function matchesDay(parsed: ParsedCron, dom: number, dow: number): boolean {
  if (parsed.dom.wildcard && parsed.dow.wildcard) return true;
  if (parsed.dom.wildcard) return parsed.dow.values.has(dow);
  if (parsed.dow.wildcard) return parsed.dom.values.has(dom);
  // Standard Vixie cron: if both DOM and DOW are restricted, either matches.
  return parsed.dom.values.has(dom) || parsed.dow.values.has(dow);
}

/**
 * Compute the next UTC/local wall-clock occurrence strictly after `fromMs`.
 * Scans up to 4 years and jumps across non-matching months/days/hours cleanly.
 */
export function nextCronAt(expr: string, fromMs: number): number {
  const parsed = parseCron(expr);
  validateCron(expr);
  const startMinuteMs = (Math.floor(fromMs / 60_000) + 1) * 60_000;
  const cursor = new Date(startMinuteMs);
  const limitMs = startMinuteMs + MAX_SCAN_MINUTES * 60_000;

  while (cursor.getTime() <= limitMs) {
    const month = cursor.getMonth() + 1;
    if (!parsed.month.values.has(month)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const dom = cursor.getDate();
    const dow = cursor.getDay();
    if (!matchesDay(parsed, dom, dow)) {
      cursor.setDate(dom + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const hour = cursor.getHours();
    if (!parsed.hour.values.has(hour)) {
      cursor.setHours(hour + 1, 0, 0, 0);
      continue;
    }
    const minute = cursor.getMinutes();
    if (!parsed.minute.values.has(minute)) {
      cursor.setMinutes(minute + 1, 0, 0);
      continue;
    }
    return cursor.getTime();
  }

  throw new Error(`No cron occurrence found within 4 years for expression: ${expr}`);
}
