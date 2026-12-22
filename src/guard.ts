import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { UsageError } from "./errors.ts";

export interface Address {
  address: string;
  family: 4 | 6;
}

/** A URL whose host was checked, together with the only addresses we may connect to. */
export interface Target {
  url: URL;
  /** Host without IPv6 brackets, for TLS and for messages. */
  host: string;
  addresses: Address[];
}

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

// Never reachable through a name, even an allowed one: link-local ranges hold cloud
// metadata services (169.254.169.254), and the rest are not single hosts.
const neverByName = new BlockList();
neverByName.addSubnet("169.254.0.0", 16, "ipv4");
neverByName.addSubnet("0.0.0.0", 8, "ipv4");
neverByName.addSubnet("224.0.0.0", 3, "ipv4");
neverByName.addAddress("::", "ipv6");
neverByName.addAddress("fd00:ec2::254", "ipv6");
neverByName.addSubnet("fe80::", 10, "ipv6");
neverByName.addSubnet("ff00::", 8, "ipv6");
// The same IPv4 ranges written as NAT64 (RFC 6052) and 6to4 (RFC 3056) addresses.
neverByName.addSubnet("64:ff9b::a9fe:0", 112, "ipv6");
neverByName.addSubnet("64:ff9b::", 104, "ipv6");
neverByName.addSubnet("64:ff9b::e000:0", 99, "ipv6");
neverByName.addSubnet("2002:a9fe::", 32, "ipv6");
neverByName.addSubnet("2002::", 24, "ipv6");
neverByName.addSubnet("2002:e000::", 19, "ipv6");

const inList = (list: BlockList, a: Address) =>
  list.check(a.address, a.family === 6 ? "ipv6" : "ipv4");

export const isLoopback = (a: Address): boolean => inList(loopback, a);

function bareHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

/** Parses one --allow-host value: a plain host name or IP address, nothing broader. */
export function parseAllowedHost(value: string): string {
  const literal = value.replace(/^\[|\]$/g, "");
  if (isIP(literal) === 6) return bareHost(new URL(`http://[${literal}]`).hostname);
  let url: URL | undefined;
  try {
    url = new URL(`http://${value}`);
  } catch {
    // reported below
  }
  if (!url?.hostname || /[/:@?#*\\\s]/.test(value)) {
    throw new UsageError(
      `--allow-host "${value}" is not a plain host name or IP address. Give one host without scheme, port, path or wildcard.`,
    );
  }
  return bareHost(url.hostname);
}

/**
 * Resolves each host once and remembers the answer. Every connection of the run goes to
 * those addresses, so a later DNS change cannot move the traffic (DNS rebinding).
 */
export function createGuard(
  allowedHosts: string[],
  lookup: Lookup = (host) => dnsLookup(host, { all: true }),
): (url: URL) => Promise<Target> {
  const allowed = new Set(allowedHosts.map(parseAllowedHost));
  const resolved = new Map<string, Promise<Address[]>>();

  async function resolve(host: string): Promise<Address[]> {
    const ipVersion = isIP(host);
    if (ipVersion) {
      const address: Address = { address: host, family: ipVersion === 6 ? 6 : 4 };
      if (!isLoopback(address) && !allowed.has(host)) throw refused(host, host);
      return [address];
    }
    let found: Address[];
    try {
      found = (await lookup(host)).map((a) => ({
        address: a.address,
        family: a.family === 6 ? 6 : 4,
      }));
    } catch (error) {
      throw new UsageError(`Cannot resolve host "${host}": ${(error as Error).message}`);
    }
    if (found.length === 0) throw new UsageError(`Host "${host}" has no addresses.`);
    for (const a of found) {
      if (inList(neverByName, a)) {
        throw new UsageError(
          `Refusing "${host}": it resolves to ${a.address}, a link-local, multicast or unspecified address.`,
        );
      }
      if (!isLoopback(a) && !allowed.has(host)) throw refused(host, a.address);
    }
    return found;
  }

  return async (url) => {
    const host = bareHost(url.hostname);
    let addresses = resolved.get(host);
    if (!addresses) {
      addresses = resolve(host);
      resolved.set(host, addresses);
    }
    return { url, host, addresses: await addresses };
  };
}

function refused(host: string, address: string): UsageError {
  const via = host === address ? "" : ` (it resolves to ${address})`;
  return new UsageError(
    `Refusing to send requests to "${host}"${via}: it is not a loopback address. ` +
      `twicefold repeats state-changing requests on purpose. If you are authorised to test this host, add --allow-host ${host}`,
  );
}
