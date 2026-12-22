#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { LIMITS, loadConfig, SCENARIOS, type ScenarioId } from "./config.ts";
import { UsageError } from "./errors.ts";
import { createGuard } from "./guard.ts";
import { createRedactor } from "./redact.ts";
import { createReport, exitCode, redactReport, toJson, toJunit, toText } from "./report.ts";
import { missingSetting, runScenarios } from "./scenarios.ts";

const HELP = `Usage: twicefold <config.json> [options]

Sends duplicate requests to an HTTP API and reports whether they had an effect twice.

Options:
  --scenario <ids>     Run only these, separated by commas: ${SCENARIOS.join(", ")}
  --concurrency <n>    Duplicates per round, 2 to ${LIMITS.concurrency} (overrides concurrent.requests)
  --allow-host <host>  Permit a host that is not loopback. Repeat for more hosts
  --json <file>        Write the report as JSON; "-" writes to standard output instead of the text
  --junit <file>       Write the report as JUnit XML; "-" as above
  -h, --help           Show this help
  -v, --version        Show the version

Exit codes: 0 pass, 1 violation, 2 inconclusive or internal error, 3 usage or configuration error

Only test systems that you are authorised to test: twicefold really sends the requests.
`;

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as {
  version: string;
};

async function main(args: string[]): Promise<number> {
  const { values, positionals } = parse(args);
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${version}\n`);
    return 0;
  }
  const [path, ...extra] = positionals;
  if (!path || extra.length > 0) throw new UsageError("Give exactly one config file. See --help.");
  if (values.json === "-" && values.junit === "-") {
    throw new UsageError("Only one of --json and --junit can write to standard output.");
  }

  const config = loadConfig(path);
  if (values.concurrency !== undefined) {
    const n = Number(values.concurrency);
    if (!Number.isInteger(n) || n < 2 || n > LIMITS.concurrency) {
      throw new UsageError(`--concurrency must be a whole number from 2 to ${LIMITS.concurrency}.`);
    }
    config.concurrent.requests = n;
  }

  let ids: ScenarioId[] = [...SCENARIOS];
  if (values.scenario !== undefined) {
    ids = values.scenario.split(",").map((name) => {
      const id = SCENARIOS.find((s) => s === name.trim());
      if (!id) throw new UsageError(`Unknown scenario "${name}". Known: ${SCENARIOS.join(", ")}.`);
      const missing = missingSetting(id, config);
      if (missing)
        throw new UsageError(`Scenario "${id}" needs the setting "${missing}" in the config.`);
      return id;
    });
  }

  // Both targets are checked before the first request is sent.
  const guard = createGuard(values["allow-host"] ?? []);
  const request = await guard(config.request.url);
  const probe = config.probe && (await guard(config.probe.url));

  const redact = createRedactor(config.secrets);
  const scenarios = await runScenarios({ config, request, probe, redact }, ids);
  // The query is left out because it often carries credentials.
  const target = `${config.request.method} ${request.url.origin}${request.url.pathname}`;
  const report = redactReport(createReport(version, config.name, target, scenarios), redact);

  if (values.json !== "-" && values.junit !== "-") process.stdout.write(toText(report));
  if (values.json !== undefined) write(values.json, toJson(report));
  if (values.junit !== undefined) write(values.junit, toJunit(report));
  return exitCode(report);
}

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        scenario: { type: "string" },
        concurrency: { type: "string" },
        "allow-host": { type: "string", multiple: true },
        json: { type: "string" },
        junit: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw new UsageError(`${(error as Error).message} See --help.`);
  }
}

function write(path: string, content: string) {
  if (path === "-") {
    process.stdout.write(content);
    return;
  }
  try {
    writeFileSync(path, content);
  } catch (error) {
    throw new UsageError(`Cannot write "${path}": ${(error as Error).message}`);
  }
}

// Node ends with 1 after an unexpected error, and 1 means a proven violation here.
process.on("uncaughtException", (error) => {
  process.stderr.write(
    `twicefold: internal error, no verdict: ${error.name}: ${error.message}\n`,
    () => process.exit(2),
  );
});

try {
  // Not process.exit(): a leaked socket or timer would then show as a hanging process.
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  process.stderr.write(`twicefold: ${error.message}\n`);
  process.exitCode = 3;
}
