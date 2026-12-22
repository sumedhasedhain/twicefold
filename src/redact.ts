import { isObject, type Json } from "./json.ts";

export const REDACTED = "[redacted]";

const SENSITIVE_NAME =
  /authorization|cookie|passw|secret|token|credential|api[-_]?key|access[-_]?key|private[-_]?key|signature|session/i;

export const isSensitiveName = (name: string): boolean => SENSITIVE_NAME.test(name);

export type Redact = (value: Json, name?: string) => Json;

/**
 * Hides values under sensitive names, and every occurrence of the secrets we sent, wherever a
 * server echoes them. Also escapes control characters, so a response cannot drive the terminal.
 */
export function createRedactor(secrets: string[]): Redact {
  // Longest first, so "Bearer abc" is replaced before "abc". Very short values are left alone:
  // replacing them would destroy the report without protecting anything.
  const known = [...new Set(secrets)]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);

  const text = (value: string) => {
    let out = value;
    for (const secret of known) out = out.replaceAll(secret, REDACTED);
    return out.replace(
      /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
      (c) => `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`,
    );
  };

  const redact: Redact = (value, name) => {
    if (name !== undefined && isSensitiveName(name) && value !== null) return REDACTED;
    if (typeof value === "string") return text(value);
    if (typeof value === "number") {
      return known.some((secret) => String(value).includes(secret)) ? REDACTED : value;
    }
    if (Array.isArray(value)) return value.map((item) => redact(item));
    if (isObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), redact(v, k)]));
    }
    return value;
  };
  return redact;
}

/** The parts of a header value worth hiding on their own: "Bearer abc" also hides "abc". */
export function secretsIn(value: string): string[] {
  return [
    value,
    ...value.split(/[\s;,]+/).flatMap((part) => [part, part.replace(/^[^=]+=/, "")]),
  ].filter((part) => !/^(bearer|basic|digest)$/i.test(part));
}
