import { Inconclusive } from "./errors.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const MAX_DEPTH = 500;

/**
 * Parses JSON from a server; undefined means that it is not JSON. A number that JavaScript would
 * round, such as a 64-bit id, is kept as the text of the number, so that two ids stay different.
 */
export function parseJson(text: string): Json | undefined {
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  // Everything after this walks the value recursively.
  if (depth(text) > MAX_DEPTH) {
    throw new Inconclusive(`An answer has JSON nested more than ${MAX_DEPTH} levels deep.`);
  }
  // TypeScript does not know the third argument yet (it is part of ES2026).
  const exact = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && digits(String(value)) !== digits(context!.source!)
      ? context!.source
      : value;
  return JSON.parse(text, exact) as Json;
}

/** The significant digits of a number: "1.0", "1" and "1e3" have the same. */
const digits = (source: string) =>
  source
    .replace(/e.*$/i, "")
    .replace(/[-.]/g, "")
    .replace(/^0+|0+$/g, "");

function depth(validJson: string): number {
  let open = 0;
  let deepest = 0;
  for (const [token] of validJson.matchAll(/"(?:[^"\\]|\\.)*"|[[\]{}]/g)) {
    if (token === "[" || token === "{") deepest = Math.max(deepest, ++open);
    else if (token === "]" || token === "}") open--;
  }
  return deepest;
}

/** Splits an RFC 6901 JSON Pointer into unescaped reference tokens. */
export function parsePointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) {
    throw new Error(`"${pointer}" is not a JSON Pointer (RFC 6901); it must look like /data/id`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((t) => t.replaceAll("~1", "/").replaceAll("~0", "~"));
}

export const escapeToken = (t: string) => t.replaceAll("~", "~0").replaceAll("/", "~1");

export function getPointer(value: Json, pointer: string): Json | undefined {
  let current: Json | undefined = value;
  for (const token of parsePointer(pointer)) {
    if (Array.isArray(current))
      current = /^(0|[1-9]\d*)$/.test(token) ? current[+token] : undefined;
    else if (isObject(current) && Object.hasOwn(current, token)) current = current[token];
    else return undefined;
  }
  return current;
}

/** Returns a copy without the values the pointers name. A "*" token matches any key or index. */
export function without(value: Json, pointers: string[]): Json {
  const copy = structuredClone(value);
  for (const pointer of pointers) remove(copy, parsePointer(pointer));
  return copy;
}

function remove(node: Json | undefined, tokens: string[]): void {
  const [token, ...rest] = tokens;
  if (token === undefined || typeof node !== "object" || node === null) return;
  const keys = token === "*" ? Object.keys(node) : Object.hasOwn(node, token) ? [token] : [];
  for (const key of keys) {
    const container = node as JsonObject;
    if (rest.length > 0) remove(container[key], rest);
    // An ignored array element becomes null, so its neighbours keep their positions.
    else if (Array.isArray(node)) node[+key] = null;
    else delete container[key];
  }
}

export interface Change {
  path: string;
  first: Json | undefined;
  second: Json | undefined;
}

/** Lists the places where two JSON values differ. Object key order does not matter. */
export function diff(first: Json | undefined, second: Json | undefined, path = ""): Change[] {
  if (first === second) return [];
  const bothArrays = Array.isArray(first) && Array.isArray(second);
  if (bothArrays || (isObject(first) && isObject(second))) {
    const a = first as JsonObject;
    const b = second as JsonObject;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((key) =>
      diff(own(a, key), own(b, key), `${path}/${escapeToken(key)}`),
    );
  }
  return [{ path, first, second }];
}

const own = (o: JsonObject, key: string) => (Object.hasOwn(o, key) ? o[key] : undefined);

/**
 * Measures a state change as numbers: the delta of every number, and of the size of every array
 * and object. Two operations of the same kind have the same effect, so the effect of one
 * operation can be compared with the effect of a burst that should count as one.
 */
export function effect(before: Json, after: Json, path = ""): Map<string, number> {
  const out = new Map<string, number>();
  const add = (key: string, delta: number) => {
    if (delta !== 0) out.set(key, delta);
  };
  if (typeof before === "number" && typeof after === "number") {
    add(path || "/", after - before);
  } else if (Array.isArray(before) && Array.isArray(after)) {
    add(`${path}/#length`, after.length - before.length);
    // With elements added or removed the positions no longer match, so only the length counts.
    if (before.length === after.length) {
      before.forEach((item, i) => merge(out, effect(item, after[i]!, `${path}/${i}`)));
    }
  } else if (isObject(before) && isObject(after)) {
    add(`${path}/#size`, Object.keys(after).length - Object.keys(before).length);
    for (const key of Object.keys(before)) {
      if (Object.hasOwn(after, key)) {
        merge(out, effect(before[key]!, after[key]!, `${path}/${escapeToken(key)}`));
      }
    }
  }
  return out;
}

function merge(into: Map<string, number>, from: Map<string, number>) {
  for (const [key, value] of from) into.set(key, value);
}

export type EffectComparison = "same" | "more" | "different";

/** "more" means at least one quantity moved further in the same direction than one operation moves it. */
export function compareEffects(
  one: Map<string, number>,
  seen: Map<string, number>,
): EffectComparison {
  let result: EffectComparison = "same";
  for (const key of new Set([...one.keys(), ...seen.keys()])) {
    const expected = one.get(key) ?? 0;
    const actual = seen.get(key) ?? 0;
    // Balances are often floats; a rounding error is not a second charge.
    const tolerance = 1e-6 * Math.max(Math.abs(expected), Math.abs(actual));
    if (Math.abs(actual - expected) <= tolerance) continue;
    if (expected !== 0 && actual / expected > 1) return "more";
    result = "different";
  }
  return result;
}

/** Whether every quantity that one operation moves has moved further than that. */
export function allMore(one: Map<string, number>, seen: Map<string, number>): boolean {
  return [...one.keys()].every((key) => {
    const only = (e: Map<string, number>) => new Map([[key, e.get(key) ?? 0]]);
    return compareEffects(only(one), only(seen)) === "more";
  });
}

/** The entries that lists and maps gained, for each growing container named in `effects`. */
export function addedEntries(
  effects: Map<string, number>,
  before: Json,
  after: Json,
): Map<string, Json[]> {
  const out = new Map<string, Json[]>();
  for (const key of effects.keys()) {
    const pointer = /^(.*)\/#(?:length|size)$/s.exec(key)?.[1];
    if (pointer === undefined) continue;
    const old = getPointer(before, pointer);
    const now = getPointer(after, pointer);
    if (Array.isArray(old) && Array.isArray(now)) {
      const known = new Set(old.map((entry) => JSON.stringify(entry)));
      out.set(
        key,
        now.filter((entry) => !known.has(JSON.stringify(entry))),
      );
    } else if (isObject(old) && isObject(now)) {
      out.set(
        key,
        Object.keys(now)
          .filter((name) => !Object.hasOwn(old, name))
          .map((name) => now[name]!),
      );
    }
  }
  return out;
}

/**
 * Whether an entry differs from the examples in a field that is the same in all of them, such as
 * status "failed" where ordinary entries have "succeeded".
 */
export function isOtherKind(examples: Json[], entry: Json): boolean {
  const [model, ...others] = examples;
  if (model === undefined) return false;
  if (!isObject(model) || !isObject(entry)) return isObject(model) !== isObject(entry);
  return Object.keys(model).some(
    (field) =>
      others.every((o) => isObject(o) && diff(own(o, field), model[field]).length === 0) &&
      diff(own(entry, field), model[field]).length > 0,
  );
}
