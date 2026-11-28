export const METRICS: string[];

export interface ModuleCoverageStats {
  lines: number;
  statements: number;
  functions: number;
  branches: number;
}

export interface MetricReportItem {
  pct: number;
  threshold?: number;
  passed: boolean;
}

export interface CoverageReport {
  global: Record<string, MetricReportItem>;
  modules: Record<string, Record<string, MetricReportItem>>;
}

export interface CoverageEvaluationResult {
  passed: boolean;
  failures: string[];
  report: CoverageReport;
}

export function moduleCoverage(
  summary: Record<string, any>,
  modName: string,
): ModuleCoverageStats | null;

export function thresholdShortfalls(
  name: string,
  measured: Record<string, any>,
  thresholds?: Partial<Record<string, number>>,
): string[];

export function evaluateCoverage(
  summary: Record<string, any>,
  config?: any,
): CoverageEvaluationResult;

export function formatMarkdownReport(evalResult: CoverageEvaluationResult): string;
