// Records real output of the built tool against the demo servers in docs/evidence/.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BUGS } from "../examples/buggy-server.ts";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

function twicefold(...args: string[]): string {
  const run = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
  return `$ node dist/cli.js ${args.join(" ")}\n${run.stdout}${run.stderr}[exit code ${run.status}]\n`;
}

async function against(serverArgs: string[], file: string, ...args: string[]) {
  const server = spawn(process.execPath, serverArgs, { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => server.stdout.once("data", resolve));
  const output = twicefold("examples/shop.config.json", ...args);
  const stopped = new Promise((resolve) => server.once("exit", resolve));
  server.kill();
  await stopped;
  writeFileSync(`docs/evidence/${file}`, `$ node ${serverArgs.join(" ")} &\n${output}`);
}

await against(["examples/correct-server.ts"], "correct.txt");
for (const bug of Object.keys(BUGS)) {
  await against(["examples/buggy-server.ts", "--bug", bug], `bug-${bug}.txt`);
}
await against(["examples/buggy-server.ts", "--bug", "race"], "junit.txt", "--junit", "-");
await against(
  ["examples/buggy-server.ts", "--bug", "body-ignored"],
  "json.txt",
  "--scenario",
  "different-body",
  "--json",
  "-",
);
writeFileSync("docs/evidence/help.txt", twicefold("--help"));
writeFileSync("docs/evidence/server-not-running.txt", twicefold("examples/shop.config.json"));
writeFileSync("docs/evidence/refused-host.txt", twicefold("examples/not-loopback.config.json"));
