import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { Target } from "./guard.ts";

export const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface RequestSpec {
  target: Target;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  timeoutMs: number;
}

export interface Response {
  kind: "response";
  status: number;
  headers: Record<string, string>;
  text: string;
  /** Answered before we sent the last byte of the request. */
  early: boolean;
}

export interface Failure {
  kind: "failure";
  reason: string;
  /** The request may have been acted on, although we have no answer. */
  outcomeUnknown: boolean;
}

export type Outcome = Response | Failure;

export interface Prepared {
  /** Sends the final piece. Synchronous, so a loop over many releases them in one tick. */
  release(): void;
  /** Resolves when the operating system has taken the whole request. */
  sent: Promise<void>;
  done: Promise<Outcome>;
  /** Drops the connection. `done` then resolves to a failure, unless a response already came. */
  abort(): void;
}

/** Every socket this process holds open. Must be empty after a run. */
export const openSockets = new Set<Socket>();

/** Connects to a checked address. The host name is used for TLS only and never resolved again. */
async function connect(target: Target, signal: AbortSignal): Promise<Socket> {
  const secure = target.url.protocol === "https:";
  const port = Number(target.url.port) || (secure ? 443 : 80);
  let lastError: Error = new Error("no address to connect to");
  for (const address of target.addresses) {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const options = { host: address.address, port, noDelay: true };
    const servername = /^[\d.]+$|:/.test(target.host) ? {} : { servername: target.host };
    const socket: Socket = secure
      ? tlsConnect({ ...options, ...servername, ALPNProtocols: ["http/1.1"] })
      : netConnect(options);
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    const onAbort = () => socket.destroy(new Error("timed out while connecting"));
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once(secure ? "secureConnect" : "connect", resolve);
    socket.once("error", reject);
    try {
      if (signal.aborted) onAbort();
      await promise;
      socket.setNoDelay(true);
      socket.removeListener("error", reject);
      // Later connections of this run go straight to the address that worked.
      target.addresses = [address];
      return socket;
    } catch (error) {
      lastError = error as Error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
  throw lastError;
}

/**
 * Opens a connection and sends everything except the last byte of the body (or, for a request
 * without a body, only connects). The server cannot start on the request until release().
 * Redirects are never followed and proxy environment variables are never used.
 */
export async function prepare(spec: RequestSpec): Promise<Prepared> {
  const { target } = spec;
  const deadline = new AbortController();
  let onTimeout = () => deadline.abort();
  const timer = setTimeout(() => onTimeout(), spec.timeoutMs);

  let socket: Socket;
  try {
    socket = await connect(target, deadline.signal);
  } catch (error) {
    clearTimeout(timer);
    const reason = `could not connect to ${target.url.host}: ${describe(error)}`;
    return {
      release() {},
      sent: Promise.resolve(),
      done: Promise.resolve({ kind: "failure", reason, outcomeUnknown: false }),
      abort() {},
    };
  }

  const done = Promise.withResolvers<Outcome>();
  const sent = Promise.withResolvers<void>();
  let released = false;
  let settled = false;
  const finish = (outcome: Outcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    sent.resolve();
    // Report only once the socket is gone, so that nothing outlives the run.
    if (socket.closed) done.resolve(outcome);
    else socket.once("close", () => done.resolve(outcome));
    socket.destroy();
  };
  const fail = (reason: string) => finish({ kind: "failure", reason, outcomeUnknown: released });

  const body = spec.body === undefined ? undefined : Buffer.from(spec.body, "utf8");
  const headers: Record<string, string | number> = { ...spec.headers, connection: "close" };
  if (body) headers["content-length"] = body.length;
  else if (!["GET", "HEAD"].includes(spec.method)) headers["content-length"] = 0;

  const req = httpRequest({
    method: spec.method,
    path: target.url.pathname + target.url.search,
    headers: { host: target.url.host, ...headers },
    createConnection: () => socket,
  });
  onTimeout = () => fail(`no complete response within ${spec.timeoutMs} ms`);
  req.on("error", (error) => fail(describe(error)));
  req.on("response", (res: IncomingMessage) => {
    const early = !released;
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) fail(`response is larger than ${MAX_RESPONSE_BYTES} bytes`);
      else chunks.push(chunk);
    });
    res.on("error", (error) => fail(describe(error)));
    res.on("end", () => {
      const flat: Record<string, string> = {};
      for (const [name, value] of Object.entries(res.headers)) {
        if (value !== undefined) flat[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      finish({
        kind: "response",
        status: res.statusCode ?? 0,
        headers: flat,
        text: Buffer.concat(chunks).toString("utf8"),
        early,
      });
    });
  });

  if (body && body.length > 0) {
    // Wait until the held part has left, or until the server has already answered.
    const flushed = new Promise<void>((resolve) => {
      if (body.length > 1) req.write(body.subarray(0, -1), () => resolve());
      else {
        req.flushHeaders();
        resolve();
      }
    });
    await Promise.race([flushed, done.promise]);
  }

  return {
    release() {
      if (released || settled) return;
      released = true;
      const last = body && body.length > 0 ? body.subarray(-1) : undefined;
      if (last) req.end(last, () => sent.resolve());
      else req.end(() => sent.resolve());
    },
    sent: sent.promise,
    done: done.promise,
    abort: () => fail("disconnected on purpose"),
  };
}

export async function send(spec: RequestSpec): Promise<Outcome> {
  const prepared = await prepare(spec);
  prepared.release();
  return prepared.done;
}

function describe(error: unknown): string {
  const e = error as NodeJS.ErrnoException;
  return e.message || e.code || "connection failed";
}
