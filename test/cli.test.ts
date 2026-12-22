// Runs the command line tool as a separate process, the way a user does.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUGS } from "../examples/buggy-server.ts";
import { correct } from "../examples/correct-server.ts";
import { createShopServer } from "../examples/shop.ts";
import type { Report } from "../src/report.ts";
import { openSockets } from "../src/http.ts";
import { explain, run, shopConfigFor, withServerOn } from "./helpers.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let dir: string;
before(() => (dir = mkdtempSync(join(tmpdir(), "twicefold-"))));
after(() => rmSync(dir, { recursive: true, force: true }));

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

function twicefold(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Result> {
  return new Promise((resolve) => {
    // The timeout turns a leaked handle, which keeps the process alive, into a failure.
    const options = { env: { ...process.env, ...env }, timeout: 20_000 };
    const child = execFile(process.execPath, [cli, ...args], options, (_error, stdout, stderr) =>
      resolve({ code: child.exitCode ?? -1, stdout, stderr }),
    );
  });
}

function config(raw: object): string {
  const path = join(dir, `${crypto.randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(raw));
  return path;
}

const PORT = 4107;
const listening = (server: Server, body: (port: number) => Promise<void>) =>
  withServerOn(PORT, server, () => body(PORT));

// First, because the child processes of the other tests would blur the list of open handles.
test("100 consecutive runs against the correct server pass and leak nothing", async () => {
  const server = createShopServer(correct("conflict"));
  await withServerOn(PORT, server, async () => {
    const before = process.getActiveResourcesInfo().sort();
    for (let i = 1; i <= 100; i++) {
      const results = await run(shopConfigFor(PORT));
      assert.ok(
        results.length === 6 && results.every((r) => r.verdict === "pass"),
        `run ${i}: ${explain(results)}`,
      );
      assert.equal(openSockets.size, 0, `run ${i} left a client socket open`);
    }
    // The server's side of the last connection needs a moment to close. A leak would not go away.
    const resources = () => process.getActiveResourcesInfo().sort();
    for (let i = 0; i < 40 && resources().length > before.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(resources(), before, "a socket, timer or handle is left");
  });
});

test("exit 0 and a text report for a correct server", () =>
  listening(createShopServer(correct("conflict")), async (port) => {
    const { code, stdout, stderr } = await twicefold([
      config(shopConfigFor(port)),
      "--concurrency",
      "4",
    ]);
    assert.equal(code, 0, stdout + stderr);
    assert.match(stdout, /4 duplicates were in flight together in 3 of 3 rounds/);
    assert.match(stdout, /PASS: 6 passed, 0 violated, 0 inconclusive, 0 skipped/);
  }));

test("exit 1 with JSON on standard output and JUnit in a file", () =>
  listening(createShopServer(BUGS.race!()), async (port) => {
    const junit = join(dir, "junit.xml");
    const { code, stdout } = await twicefold([
      config(shopConfigFor(port)),
      "--json",
      "-",
      "--junit",
      junit,
    ]);
    assert.equal(code, 1);
    const report = JSON.parse(stdout) as Report;
    assert.equal(report.verdict, "violation");
    assert.deepEqual(report.summary, { pass: 5, violation: 1, inconclusive: 0, skipped: 0 });
    assert.match(readFileSync(junit, "utf8"), /<failure type="different-result,duplicate-effect"/);
  }));

test("exit 2 when nothing can be concluded", async () => {
  const { code, stdout } = await twicefold([config({ request: { url: "http://127.0.0.1:1/" } })]);
  assert.equal(code, 2);
  assert.match(stdout, /INCONCLUSIVE.*could not connect/s);
});

test("exit 3 with one clear line for wrong use, and nothing is sent", () =>
  listening(
    createServer(() => assert.fail("a request was sent")),
    async (port) => {
      const good = config({ request: { url: `http://127.0.0.1:${port}/` } });
      const broken = join(dir, "broken.json");
      writeFileSync(broken, "{");
      const big = join(dir, "big.json");
      writeFileSync(big, " ".repeat(1024 * 1024 + 1));
      const cases: [string[], RegExp][] = [
        [[], /exactly one config file/],
        [[good, "--nope"], /Unknown option '--nope'/],
        [[good, "--scenario", "x"], /Unknown scenario "x"/],
        [[good, "--scenario", "disconnect"], /needs the setting "probe"/],
        [[good, "--concurrency", "33"], /from 2 to 32/],
        [[good, "--json", "-", "--junit", "-"], /Only one/],
        [[good, "--allow-host", "*"], /not a plain host name/],
        [[join(dir, "absent.json")], /Cannot read config/],
        [[broken], /not valid JSON/],
        [[big], /larger than/],
        [[config({ request: { url: "http://192.0.2.1/" } })], /add --allow-host 192\.0\.2\.1/],
        // The probe is checked too, before the first request goes out.
        [
          [
            config({
              request: { url: `http://127.0.0.1:${port}/` },
              probe: { url: "http://192.0.2.1/" },
            }),
          ],
          /192\.0\.2\.1/,
        ],
      ];
      for (const [args, message] of cases) {
        const { code, stdout, stderr } = await twicefold(args);
        assert.equal(code, 3, `${args.join(" ")}\n${stdout}${stderr}`);
        assert.match(stderr, message);
        assert.equal(stderr.trim().split("\n").length, 1, stderr);
      }
    },
  ));

test("--help and --version", async () => {
  assert.match((await twicefold(["--help"])).stdout, /Exit codes: 0 pass, 1 violation/);
  assert.match((await twicefold(["--version"])).stdout, /^\d+\.\d+\.\d+\n$/);
});

test("credentials never reach any report, even when the server echoes them", () => {
  let n = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("set-cookie", `session=${++n}-server-cookie`);
    res.setHeader("x-echo", `${n} ${req.headers.authorization} ${req.headers.cookie}`);
    res.end(JSON.stringify({ n, echo: `${n} ${req.headers.authorization}`, api_key: `key-${n}` }));
  });
  return listening(server, async (port) => {
    const path = config({
      request: {
        url: `http://127.0.0.1:${port}/?api_key=query-secret`,
        headers: { Authorization: "Bearer ${TWICEFOLD_TOKEN}", Cookie: "sid=cookie-secret" },
      },
      compare: { headers: ["set-cookie", "x-echo"] },
    });
    const files = [join(dir, "r.json"), join(dir, "r.xml")];
    const { code, stdout } = await twicefold(
      [path, "--scenario", "sequential", "--json", files[0]!, "--junit", files[1]!],
      { TWICEFOLD_TOKEN: "token-secret" },
    );
    assert.equal(code, 1);
    for (const out of [stdout, ...files.map((f) => readFileSync(f, "utf8"))]) {
      assert.match(out, /\[redacted\]/);
      assert.doesNotMatch(out, /token-secret|cookie-secret|query-secret|server-cookie|key-\d/);
    }
  });
});

test("proxy settings of the environment are not used", () => {
  const server = createShopServer(correct("wait"));
  let proxied = 0;
  server.prependListener("request", (req) => {
    // A client asks a proxy for the absolute URL, and a server only for the path.
    if (!req.url!.startsWith("/")) proxied++;
  });
  return listening(server, async (port) => {
    const address = `http://127.0.0.1:${port}`;
    const { code } = await twicefold([config(shopConfigFor(port)), "--scenario", "sequential"], {
      HTTP_PROXY: address,
      http_proxy: address,
      NO_PROXY: "",
      no_proxy: "",
      NODE_USE_ENV_PROXY: "1",
    });
    assert.equal(code, 0);
    assert.equal(proxied, 0);
  });
});

test("secrets stay hidden in nested values, in paths, in numbers and in the target", () => {
  let n = 0;
  const server = createServer((req, res) => {
    req.resume();
    const token = String(req.headers.authorization).replace("Bearer ", "");
    n++;
    res.end(
      JSON.stringify({
        tokens: [`opaque${n}`],
        session: { id: `sess-opaque-${n}`, deep: [{ x: `inner${n}` }] },
        byKey: { [token]: n },
        n: n % 2 ? 0 : 90210777,
      }),
    );
  });
  return listening(server, async (port) => {
    const token = "tok/AbC+123~xyz=";
    const path = config({
      request: {
        url: `http://127.0.0.1:${port}/hooks/90210777`,
        headers: { Authorization: "Bearer ${TWICEFOLD_TOKEN}", "X-Pin": "${TWICEFOLD_PIN}" },
      },
    });
    const files = [join(dir, "s.json"), join(dir, "s.xml")];
    const { code, stdout } = await twicefold(
      [path, "--scenario", "sequential", "--json", files[0]!, "--junit", files[1]!],
      { TWICEFOLD_TOKEN: token, TWICEFOLD_PIN: "90210777" },
    );
    assert.equal(code, 1);
    for (const out of [stdout, ...files.map((f) => readFileSync(f, "utf8"))]) {
      assert.doesNotMatch(out, /opaque|inner\d|AbC|90210777/);
      // The place of the difference stays visible.
      assert.match(out, /\/tokens\/0/);
    }
    assert.match(stdout, /\/byKey\/\[redacted\]/);
    assert.match(stdout, /\/hooks\/\[redacted\]/);
  });
});

test("a secret that equals a word of the report changes neither verdict nor exit code", async () => {
  for (const [bug, word, expected] of [
    ["no-keys", "violation", 1],
    [undefined, "pass", 0],
  ] as const) {
    const server = createShopServer(bug ? BUGS[bug]!() : correct("conflict"));
    await listening(server, async (port) => {
      const base = shopConfigFor(port);
      const raw = {
        ...base,
        request: { ...base.request, headers: { Authorization: `Bearer ${word}` } },
      };
      const { code, stdout } = await twicefold([config(raw), "--json", "-"]);
      assert.equal(code, expected);
      const report = JSON.parse(stdout) as Report;
      assert.equal(report.verdict, word);
      assert.ok(report.summary[word] >= 1);
    });
  }
});

test("a crash is never reported as a violation", () =>
  listening(createShopServer(correct("wait")), async (port) => {
    // A module loaded first plants an error in a place where the tool cannot expect it.
    const plants = {
      "during a scenario": "structuredClone = () => { throw new RangeError('planted'); };",
      "outside any promise": "setTimeout(() => { throw new RangeError('planted'); }, 300);",
    };
    for (const [where, code] of Object.entries(plants)) {
      const planted = join(dir, "planted.mjs");
      writeFileSync(planted, code);
      const result = await twicefold([config(shopConfigFor(port))], {
        NODE_OPTIONS: `--import ${pathToFileURL(planted).href}`,
      });
      assert.equal(result.code, 2, where);
      assert.match(result.stderr, /^twicefold: internal error, no verdict: RangeError: planted\n$/);
    }
  }));

test("HTTPS works, and a certificate that is not trusted is refused", async () => {
  // Made for this run, so that no private key is stored in the repository.
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-keyout",
      key,
      "-out",
      cert,
      ...subject,
    ],
    { stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
  );
  const seen = new Set<string>();
  let count = 0;
  const server = createTlsServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (req, res) => {
      req.resume();
      const id = String(req.headers["idempotency-key"]);
      if (req.method === "POST" && !seen.has(id)) {
        seen.add(id);
        count++;
      }
      req.on("end", () => res.end(JSON.stringify({ count: req.method === "GET" ? count : 0 })));
    },
  );
  await listening(server, async (port) => {
    // "localhost" may resolve to ::1 first, where nothing listens.
    const url = `https://localhost:${port}/`;
    const path = config({ request: { url, body: { a: 1 } }, probe: { url } });
    const args = [path, "--scenario", "sequential,concurrent"];
    const trusted = await twicefold(args, { NODE_EXTRA_CA_CERTS: cert });
    assert.equal(trusted.code, 0, trusted.stdout + trusted.stderr);
    const untrusted = await twicefold(args);
    assert.equal(untrusted.code, 2);
    assert.match(untrusted.stdout, /self-signed certificate/);
  });
});
