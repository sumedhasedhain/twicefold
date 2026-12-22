import type { Server } from "node:http";
import { parseConfig, SCENARIOS, type ScenarioId } from "../src/config.ts";
import { createGuard } from "../src/guard.ts";
import { createRedactor } from "../src/redact.ts";
import { runScenarios, type ScenarioResult } from "../src/scenarios.ts";

/** Another checkout may be using the port for a moment, so a busy port is tried again. */
async function listen(server: Server, port: number) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 60) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

export async function withServerOn<T>(
  port: number,
  server: Server,
  body: () => Promise<T>,
): Promise<T> {
  await listen(server, port);
  try {
    return await body();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

export const shopConfigFor = (port: number) => ({
  request: {
    url: `http://127.0.0.1:${port}/charges`,
    body: { account: "demo-{{uuid}}", amount: 500 },
  },
  alternateBody: { account: "demo-{{uuid}}", amount: 700 },
  failingRequest: { headers: { "X-Demo-Fault": "once" } },
  probe: { url: `http://127.0.0.1:${port}/state` },
  expect: { differentBody: "reject", missingKey: "reject" },
  settleMs: 400,
});

export async function run(
  raw: object,
  ids: ScenarioId[] = [...SCENARIOS],
  // The real tool watches for a clock in the state for a second; most tests need not wait.
  watchMs: number | null = 25,
): Promise<ScenarioResult[]> {
  const config = parseConfig(raw);
  const guard = createGuard([]);
  return runScenarios(
    {
      config,
      request: await guard(config.request.url),
      probe: config.probe && (await guard(config.probe.url)),
      redact: createRedactor(config.secrets),
      ...(watchMs === null ? {} : { watchMs }),
    },
    ids,
  );
}

export const explain = (results: ScenarioResult[]) => JSON.stringify(results, null, 1);
