import type { Redact } from "./redact.ts";
import type { ScenarioResult, Verdict } from "./scenarios.ts";

/** The draft whose recommendations the scenarios follow. */
export const DRAFT = "draft-ietf-httpapi-idempotency-key-header-09";

export interface Report {
  tool: "twicefold";
  version: string;
  draft: string;
  name: string;
  target: string;
  verdict: Exclude<Verdict, "skipped">;
  summary: Record<Verdict, number>;
  scenarios: ScenarioResult[];
}

export function createReport(
  version: string,
  name: string,
  target: string,
  scenarios: ScenarioResult[],
): Report {
  const count = (v: Verdict) => scenarios.filter((s) => s.verdict === v).length;
  const summary = {
    pass: count("pass"),
    violation: count("violation"),
    inconclusive: count("inconclusive"),
    skipped: count("skipped"),
  };
  // A run in which nothing was tested has shown nothing.
  const verdict =
    summary.violation > 0
      ? "violation"
      : summary.inconclusive > 0 || summary.pass === 0
        ? "inconclusive"
        : "pass";
  return { tool: "twicefold", version, draft: DRAFT, name, target, verdict, summary, scenarios };
}

/**
 * Redacts the free text only. Verdicts, counts and codes are our own words: a secret that happens
 * to equal one of them must not change them. The differences were redacted when they were made.
 */
export function redactReport(report: Report, redact: Redact): Report {
  const text = (value: string) => redact(value) as string;
  return {
    ...report,
    name: text(report.name),
    target: text(report.target),
    scenarios: report.scenarios.map((s) => ({
      ...s,
      reasons: s.reasons.map((r) => ({ ...r, message: text(r.message) })),
      notes: s.notes.map(text),
      exchanges: s.exchanges.map((e) => ({ ...e, result: text(e.result) })),
    })),
  };
}

export const exitCode = (report: Report): number =>
  ({ pass: 0, violation: 1, inconclusive: 2 })[report.verdict];

export function toText(report: Report): string {
  const lines = [`twicefold ${report.version}  ${report.name}  ${report.target}`, ""];
  for (const s of report.scenarios) {
    const limited = s.verdict === "pass" && s.evidence === "responses" ? " (responses only)" : "";
    lines.push(`${s.verdict.toUpperCase().padEnd(12)}  ${s.title}${limited}`);
    const detail = (text: string) => lines.push(`              ${text}`);
    if (s.verdict === "violation" || s.verdict === "inconclusive") {
      for (const e of s.exchanges) detail(`${e.label}: ${e.result}`);
    }
    for (const r of s.reasons)
      detail(s.verdict === "violation" ? `${r.code}: ${r.message}` : r.message);
    for (const d of s.differences) {
      detail(`  ${[d.what, d.path].filter(Boolean).join(" ")}: ${d.first} -> ${d.second}`);
    }
    for (const n of s.notes) detail(`note: ${n}`);
  }
  const { pass, violation, inconclusive, skipped } = report.summary;
  lines.push(
    "",
    `${report.verdict.toUpperCase()}: ${pass} passed, ${violation} violated, ${inconclusive} inconclusive, ${skipped} skipped`,
  );
  if (report.scenarios.some((s) => s.verdict === "pass" && s.evidence === "responses")) {
    lines.push("Without a probe, a second side effect behind an identical answer stays invisible.");
  }
  return `${lines.join("\n")}\n`;
}

export const toJson = (report: Report): string => `${JSON.stringify(report, null, 2)}\n`;

/** JUnit: a violation is a failure, an inconclusive scenario is an error. */
export function toJunit(report: Report): string {
  const { violation, inconclusive, skipped } = report.summary;
  const seconds = (ms: number) => (ms / 1000).toFixed(3);
  const total = report.scenarios.reduce((sum, s) => sum + s.durationMs, 0);
  const counts = `tests="${report.scenarios.length}" failures="${violation}" errors="${inconclusive}" skipped="${skipped}" time="${seconds(total)}"`;
  const cases = report.scenarios.map((s) => {
    const open = `    <testcase name="${xml(s.title)}" classname="twicefold.${s.id}" time="${seconds(s.durationMs)}"`;
    const message = xml(s.reasons.map((r) => r.message).join(" "));
    if (s.verdict === "pass") return `${open}/>`;
    if (s.verdict === "skipped") {
      return `${open}>\n      <skipped message="${message}"/>\n    </testcase>`;
    }
    const element = s.verdict === "violation" ? "failure" : "error";
    const type = xml(s.reasons.map((r) => r.code).join(","));
    const body = [
      ...s.exchanges.map((e) => `${e.label}: ${e.result}`),
      ...s.differences.map((d) => `${d.what} ${d.path}: ${d.first} -> ${d.second}`),
    ].join("\n");
    return `${open}>\n      <${element} type="${type}" message="${message}">${xml(body)}</${element}>\n    </testcase>`;
  });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites ${counts}>`,
    `  <testsuite name="${xml(report.name)}" ${counts}>`,
    ...cases,
    `  </testsuite>`,
    `</testsuites>`,
    "",
  ].join("\n");
}

function xml(text: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  };
  return (
    text
      .toWellFormed()
      // Characters that XML 1.0 does not allow, even escaped.
      .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "\uFFFD")
      .replace(/[&<>"]/g, (c) => entities[c]!)
  );
}
