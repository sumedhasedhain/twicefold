export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

export const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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

const escapeToken = (t: string) => t.replaceAll("~", "~0").replaceAll("/", "~1");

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
