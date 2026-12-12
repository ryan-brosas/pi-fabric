export type AuditSeverityCounts = {
  critical: number;
  high: number;
  moderate: number;
  low: number;
  other: number;
};

export type AuditSummaryItem = {
  pkg: string;
  severity: string;
  title: string;
  url: string;
  vulnerableVersions: string;
};

export type AuditSummary = {
  counts: AuditSeverityCounts;
  total: number;
  items: AuditSummaryItem[];
};

export function summarizeAuditReport(report: unknown): AuditSummary;
export function renderAuditSummaryMarkdown(summary: AuditSummary, modeLabel?: string): string;
export function exceedsThreshold(counts: AuditSeverityCounts, threshold?: string): boolean;
