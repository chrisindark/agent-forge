#!/usr/bin/env node
/**
 * scripts/check-coverage.mjs
 *
 * Evaluates Vitest coverage output against calibrated thresholds.
 * Emits markdown summary to coverage/coverage-summary.md for CI PR comments.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COVERAGE_THRESHOLDS } from "./coverage-thresholds.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const DEFAULT_SUMMARY_PATH = resolve(ROOT, "coverage/coverage-summary.json");
const DEFAULT_MARKDOWN_PATH = resolve(ROOT, "coverage/coverage-summary.md");

export const METRICS = ["lines", "statements", "functions", "branches"];

/**
 * Aggregates coverage for a module prefix (e.g. "core", "tools", "agents", "server", "evals")
 * from the absolute file paths in coverage-summary.json.
 */
export function moduleCoverage(summary, modName) {
  const prefix = `/src/${modName}/`;
  const totals = {
    lines: { covered: 0, total: 0 },
    statements: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0 },
    branches: { covered: 0, total: 0 },
  };

  let seen = false;
  for (const [filePath, stats] of Object.entries(summary)) {
    if (filePath === "total") continue;
    const normalized = filePath.replace(/\\/g, "/");
    if (!normalized.includes(prefix)) continue;
    seen = true;
    for (const metric of METRICS) {
      totals[metric].covered += stats[metric]?.covered ?? 0;
      totals[metric].total += stats[metric]?.total ?? 0;
    }
  }

  if (!seen) return null;

  const result = {};
  for (const metric of METRICS) {
    const { covered, total } = totals[metric];
    result[metric] = total === 0 ? 100 : Number(((covered / total) * 100).toFixed(2));
  }
  return result;
}

/**
 * Checks measured percentages against threshold floors.
 */
export function thresholdShortfalls(name, measured, thresholds) {
  const failures = [];
  for (const metric of METRICS) {
    const threshold = thresholds?.[metric];
    if (threshold === undefined) continue;
    const pct = measured?.[metric];
    if (pct === undefined || pct < threshold) {
      failures.push(
        `${name}: ${metric} ${pct === undefined ? "missing" : `${pct.toFixed(2)}%`} < floor ${threshold}%`,
      );
    }
  }
  return failures;
}

/**
 * Evaluates coverage metrics against thresholds. Pure function for testability.
 */
export function evaluateCoverage(summary, config = COVERAGE_THRESHOLDS) {
  const failures = [];
  const report = {
    global: {},
    modules: {},
  };

  const measuredGlobal = {
    lines: Number((summary.total?.lines?.pct ?? 0).toFixed(2)),
    statements: Number((summary.total?.statements?.pct ?? 0).toFixed(2)),
    functions: Number((summary.total?.functions?.pct ?? 0).toFixed(2)),
    branches: Number((summary.total?.branches?.pct ?? 0).toFixed(2)),
  };

  failures.push(...thresholdShortfalls("global", measuredGlobal, config.global));

  for (const metric of METRICS) {
    report.global[metric] = {
      pct: measuredGlobal[metric],
      threshold: config.global[metric],
      passed:
        config.global[metric] === undefined || measuredGlobal[metric] >= config.global[metric],
    };
  }

  if (config.modules) {
    for (const [modName, modThresholds] of Object.entries(config.modules)) {
      const measuredMod = moduleCoverage(summary, modName);
      if (!measuredMod) {
        failures.push(`Module "${modName}": no matching files found in coverage summary`);
        continue;
      }
      failures.push(...thresholdShortfalls(`module:${modName}`, measuredMod, modThresholds));

      report.modules[modName] = {};
      for (const metric of METRICS) {
        report.modules[modName][metric] = {
          pct: measuredMod[metric],
          threshold: modThresholds[metric],
          passed:
            modThresholds[metric] === undefined || measuredMod[metric] >= modThresholds[metric],
        };
      }
    }
  }

  return {
    passed: failures.length === 0,
    failures,
    report,
  };
}

/**
 * Formats a Markdown summary table suitable for PR comments.
 */
export function formatMarkdownReport(evalResult) {
  const { passed, report, failures } = evalResult;
  const statusIcon = passed ? "🟢 PASS" : "🔴 FAIL";

  let md = `## Coverage gate: ${statusIcon}\n\n`;
  md += "| Scope | Lines | Statements | Functions | Branches |\n";
  md += "| :--- | :--- | :--- | :--- | :--- |\n";

  const formatCell = (item) => {
    if (!item) return "-";
    const symbol = item.passed ? "✔" : "✖";
    return `${symbol} ${item.pct.toFixed(1)}% (≥${item.threshold}%)`;
  };

  md += `| **Global** | ${formatCell(report.global.lines)} | ${formatCell(report.global.statements)} | ${formatCell(report.global.functions)} | ${formatCell(report.global.branches)} |\n`;

  for (const [modName, metrics] of Object.entries(report.modules || {})) {
    md += `| **${modName}** | ${formatCell(metrics.lines)} | ${formatCell(metrics.statements)} | ${formatCell(metrics.functions)} | ${formatCell(metrics.branches)} |\n`;
  }

  if (failures.length > 0) {
    md += `\n### ⚠ Shortfalls:\n`;
    for (const f of failures) {
      md += `- ${f}\n`;
    }
  }

  return md;
}

function main() {
  const writeSummaryMd = process.argv.includes("--summary");
  const summaryPath = process.env.COVERAGE_SUMMARY_PATH || DEFAULT_SUMMARY_PATH;

  if (!existsSync(summaryPath)) {
    console.error(`[check-coverage] Error: coverage summary not found at ${summaryPath}`);
    console.error(`Run "npm run test:coverage" first.`);
    process.exit(1);
  }

  const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
  const evalResult = evaluateCoverage(summary);

  console.log("================================================================================");
  console.log("                       AGENT FORGE COVERAGE GATE                                ");
  console.log("================================================================================");

  console.log(
    `Global: lines=${evalResult.report.global.lines.pct}% (≥${evalResult.report.global.lines.threshold}%), ` +
      `stmts=${evalResult.report.global.statements.pct}% (≥${evalResult.report.global.statements.threshold}%), ` +
      `funcs=${evalResult.report.global.functions.pct}% (≥${evalResult.report.global.functions.threshold}%), ` +
      `branches=${evalResult.report.global.branches.pct}% (≥${evalResult.report.global.branches.threshold}%)`,
  );

  for (const [modName, metrics] of Object.entries(evalResult.report.modules)) {
    console.log(
      `Module [${modName}]: lines=${metrics.lines.pct}% (≥${metrics.lines.threshold}%), ` +
        `funcs=${metrics.functions.pct}% (≥${metrics.functions.threshold}%), ` +
        `branches=${metrics.branches.pct}% (≥${metrics.branches.threshold}%)`,
    );
  }

  if (evalResult.failures.length > 0) {
    console.log("--------------------------------------------------------------------------------");
    console.log("Failures / Threshold Shortfalls:");
    for (const fail of evalResult.failures) {
      console.log(`  ✖ ${fail}`);
    }
  }

  console.log("================================================================================\n");

  if (writeSummaryMd) {
    const markdown = formatMarkdownReport(evalResult);
    mkdirSync(dirname(DEFAULT_MARKDOWN_PATH), { recursive: true });
    writeFileSync(DEFAULT_MARKDOWN_PATH, markdown, "utf8");
    console.log(`[check-coverage] Wrote markdown report to ${DEFAULT_MARKDOWN_PATH}`);
  }

  if (!evalResult.passed) {
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main();
}
