import { readFileSync, statSync } from "node:fs";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { UsageError } from "./errors.ts";
import { getPointer, isObject, parsePointer, type Json } from "./json.ts";
import { isSensitiveName, secretsIn } from "./redact.ts";

export const SCENARIOS = [
  "sequential",
  "concurrent",
  "different-body",
  "after-error",
  "disconnect",
  "missing-key",
] as const;
export type ScenarioId = (typeof SCENARIOS)[number];

export const LIMITS = { configBytes: 1024 * 1024, concurrency: 32, rounds: 20 } as const;

type Headers = Record<string, string>;

export interface Config {
  name: string;
  request: { url: URL; method: string; headers: Headers; body: Json | undefined };
  key: { in: "header"; name: string; format: "quoted" | "raw" } | { in: "body"; pointer: string };
  alternateBody: Json | undefined;
  failingRequest: { headers: Headers; body: Json | undefined } | undefined;
  probe:
    { url: URL; headers: Headers; select: string[]; ignore: string[]; delayMs: number } | undefined;
  compare: { headers: string[]; ignoreBody: string[] };
  expect: {
    replay: "identical" | "success";
    concurrent: "either" | "conflict" | "replay";
    differentBody: "either" | "reject" | "replay";
    afterError: "either" | "retry" | "replay";
    missingKey: "undeclared" | "reject" | "accept";
    conflictStatus: number[];
  };
  concurrent: { requests: number; rounds: number; headers: Headers };
  timeoutMs: number;
  settleMs: number;
  /** Values that must never appear in output. */
  secrets: string[];
}

const BODY_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
// The client sets these. A different Host would also let a loopback proxy forward the traffic.
const RESERVED_HEADERS = [
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "expect",
  "upgrade",
];

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Config {
  let text: string;
  try {
    const { size } = statSync(path);
    if (size > LIMITS.configBytes) throw new Error(`it is larger than ${LIMITS.configBytes} bytes`);
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new UsageError(`Cannot read config "${path}": ${(error as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new UsageError(`Config "${path}" is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(raw, env);
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = {}): Config {
  const secrets: string[] = [];

  const root = new Section(raw, "config");
  const request = root.section("request", true);
  const url = request.url("url");
  const method = request.string("method", "POST").toUpperCase();
  if (!BODY_METHODS.includes(method))
    request.fail("method", `must be one of ${BODY_METHODS.join(", ")}`);
  const headers = request.headers("headers", env, secrets);
  const body = request.json("body");
  request.done();

  const keySection = root.section("key");
  const keyIn = keySection.oneOf("in", ["header", "body"], "header");
  let key: Config["key"];
  if (keyIn === "header") {
    const name = keySection.string("name", "Idempotency-Key");
    checkHeader(name, "x", "config.key.name");
    key = { in: "header", name, format: keySection.oneOf("format", ["quoted", "raw"], "quoted") };
    if (Object.keys(headers).some((h) => h.toLowerCase() === name.toLowerCase())) {
      throw new UsageError(
        `config.request.headers must not contain "${name}": twicefold generates a new key for each operation.`,
      );
    }
  } else {
    const [pointer = ""] = keySection.pointers("pointer", [], true);
    if (!pointer)
      keySection.fail("pointer", "is required when key.in is body, for example /idempotency_key");
    key = { in: "body", pointer };
    checkKeyParent(body, pointer, "config.request.body");
  }
  keySection.done();

  const alternateBody = root.json("alternateBody");
  if (alternateBody !== undefined) {
    if (JSON.stringify(alternateBody) === JSON.stringify(body)) {
      root.fail("alternateBody", "must differ from request.body");
    }
    if (key.in === "body") checkKeyParent(alternateBody, key.pointer, "config.alternateBody");
  }

  let failingRequest: Config["failingRequest"];
  if (root.has("failingRequest")) {
    const s = root.section("failingRequest");
    failingRequest = { headers: s.headers("headers", env, secrets), body: s.json("body") };
    if (failingRequest.body === undefined && Object.keys(failingRequest.headers).length === 0) {
      root.fail(
        "failingRequest",
        "needs a body or headers that make the server answer with an error",
      );
    }
    if (key.in === "body" && failingRequest.body !== undefined) {
      checkKeyParent(failingRequest.body, key.pointer, "config.failingRequest.body");
    }
    s.done();
  }

  let probe: Config["probe"];
  if (root.has("probe")) {
    const s = root.section("probe");
    probe = {
      url: s.url("url"),
      headers: s.headers("headers", env, secrets),
      select: s.pointers("select", []),
      ignore: s.pointers("ignore", []),
      delayMs: s.integer("delayMs", 0, 0, 30_000),
    };
    s.done();
  }

  const compareSection = root.section("compare");
  const compare = {
    headers: compareSection
      .strings("headers", ["content-type", "location"])
      .map((h) => h.toLowerCase()),
    ignoreBody: compareSection.pointers("ignoreBody", []),
  };
  compareSection.done();

  const e = root.section("expect");
  const expect: Config["expect"] = {
    replay: e.oneOf("replay", ["identical", "success"], "identical"),
    concurrent: e.oneOf("concurrent", ["either", "conflict", "replay"], "either"),
    differentBody: e.oneOf("differentBody", ["either", "reject", "replay"], "either"),
    afterError: e.oneOf("afterError", ["either", "retry", "replay"], "either"),
    missingKey: e.oneOf("missingKey", ["undeclared", "reject", "accept"], "undeclared"),
    conflictStatus: e.statuses("conflictStatus", [409]),
  };
  e.done();

  const c = root.section("concurrent");
  const concurrent = {
    requests: c.integer("requests", 8, 2, LIMITS.concurrency),
    rounds: c.integer("rounds", 3, 1, LIMITS.rounds),
    headers: c.headers("headers", env, secrets),
  };
  c.done();

  const config: Config = {
    name: root.string("name", "twicefold"),
    request: { url, method, headers, body },
    key,
    alternateBody,
    failingRequest,
    probe,
    compare,
    expect,
    concurrent,
    timeoutMs: root.integer("timeoutMs", 10_000, 50, 120_000),
    settleMs: root.integer("settleMs", 2_000, 50, 60_000),
    secrets,
  };
  root.optional("$comment");
  root.done();
  return config;
}

function checkKeyParent(body: Json | undefined, pointer: string, where: string) {
  const parent = pointer.slice(0, pointer.lastIndexOf("/"));
  if (body === undefined || !isObject(getPointer(body, parent))) {
    throw new UsageError(
      `${where} has no object at "${parent || "/"}" to put the key ${pointer} in.`,
    );
  }
}

function checkHeader(name: string, value: string, where: string) {
  try {
    validateHeaderName(name);
    validateHeaderValue(name, value);
  } catch {
    // Node's message can contain the value, which may be a secret.
    throw new UsageError(
      `${where}: "${name}" is not a valid header name or its value has invalid characters.`,
    );
  }
  if (RESERVED_HEADERS.includes(name.toLowerCase())) {
    throw new UsageError(
      `${where}: the header "${name}" is set by twicefold and cannot be configured.`,
    );
  }
}

/** Reads one object of the config and reports unknown keys, so that a typo is never ignored. */
class Section {
  readonly #value: Record<string, unknown>;
  readonly #path: string;
  readonly #seen = new Set<string>();

  constructor(value: unknown, path: string) {
    if (!isObject(value)) throw new UsageError(`${path} must be a JSON object.`);
    this.#value = value;
    this.#path = path;
  }

  fail(key: string, problem: string): never {
    throw new UsageError(`${this.#path}.${key} ${problem}.`);
  }

  has(key: string): boolean {
    return Object.hasOwn(this.#value, key);
  }

  optional(key: string): unknown {
    this.#seen.add(key);
    return this.has(key) ? this.#value[key] : undefined;
  }

  section(key: string, required = false): Section {
    const value = this.optional(key);
    if (value === undefined && required) this.fail(key, "is required");
    return new Section(value ?? {}, `${this.#path}.${key}`);
  }

  string(key: string, fallback: string): string {
    const value = this.optional(key) ?? fallback;
    if (typeof value !== "string" || value === "") this.fail(key, "must be a non-empty string");
    return value;
  }

  strings(key: string, fallback: string[]): string[] {
    const value = this.optional(key) ?? fallback;
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
      this.fail(key, "must be a list of strings");
    }
    return value;
  }

  pointers(key: string, fallback: string[], single = false): string[] {
    if (single && this.has(key)) fallback = [this.string(key, "")];
    const list = single ? (this.optional(key), fallback) : this.strings(key, fallback);
    for (const pointer of list) {
      try {
        parsePointer(pointer);
      } catch (error) {
        this.fail(key, `is wrong: ${(error as Error).message}`);
      }
    }
    return list;
  }

  integer(key: string, fallback: number, min: number, max: number): number {
    const value = this.optional(key) ?? fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      this.fail(key, `must be a whole number from ${min} to ${max}`);
    }
    return value;
  }

  statuses(key: string, fallback: number[]): number[] {
    const value = this.optional(key) ?? fallback;
    const valid = (s: unknown) => Number.isInteger(s) && Number(s) >= 400 && Number(s) <= 499;
    if (!Array.isArray(value) || value.length === 0 || !value.every(valid)) {
      this.fail(key, "must be a list of 4xx status codes");
    }
    return value as number[];
  }

  oneOf<const T extends string>(key: string, options: readonly T[], fallback: T): T {
    const value = this.optional(key) ?? fallback;
    if (!options.includes(value as T)) this.fail(key, `must be one of ${options.join(", ")}`);
    return value as T;
  }

  json(key: string): Json | undefined {
    return this.optional(key) as Json | undefined;
  }

  url(key: string): URL {
    const value = this.string(key, "");
    const url = URL.parse(value);
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      this.fail(key, "must be an absolute http or https URL");
    }
    if (url.username || url.password) {
      this.fail(key, "must not contain a user name or password; use an Authorization header");
    }
    return url;
  }

  /** Header values may use ${NAME} to read an environment variable; those values count as secret. */
  headers(key: string, env: NodeJS.ProcessEnv, secrets: string[]): Headers {
    const value = this.optional(key) ?? {};
    if (!isObject(value)) this.fail(key, "must be an object of header names and values");
    const out: Headers = {};
    for (const [name, template] of Object.entries(value)) {
      if (typeof template !== "string") this.fail(`${key}.${name}`, "must be a string");
      let fromEnv = false;
      const text = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => {
        const found = env[variable];
        if (!found)
          this.fail(
            `${key}.${name}`,
            `needs the environment variable ${variable}, which is not set`,
          );
        fromEnv = true;
        secrets.push(found);
        return found;
      });
      checkHeader(name, text, `${this.#path}.${key}`);
      if (fromEnv || isSensitiveName(name)) secrets.push(...secretsIn(text));
      out[name] = text;
    }
    return out;
  }

  done(): void {
    for (const key of Object.keys(this.#value)) {
      if (!this.#seen.has(key)) {
        throw new UsageError(
          `${this.#path}.${key} is not a known setting. Known here: ${[...this.#seen].join(", ")}.`,
        );
      }
    }
  }
}
