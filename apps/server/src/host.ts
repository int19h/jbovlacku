import type { IncomingHttpHeaders } from "node:http";

const ALWAYS_ACCEPTED_HOSTS = ["localhost", "127.0.0.1", "[::1]"] as const;

export interface ParsedHostHeader {
  hostname: string;
  port: string;
  hostHeader: string;
}

export function parseConfiguredOrigin(setting: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(
      `Invalid ${setting} ${JSON.stringify(value)}. Expected an http or https origin such as https://dict.example, with no path or final slash.`,
    );
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin !== value
  )
    throw new Error(
      `Invalid ${setting} ${JSON.stringify(value)}. Expected an http or https origin such as https://dict.example, with no path or final slash.`,
    );
  return value;
}

export function parseConfiguredOrigins(
  setting: string,
  raw: string | undefined,
): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((entry) => parseConfiguredOrigin(setting, entry.trim()));
}

export function parseHostName(raw: string): string | null {
  if (!raw || /[\s/\\?#@*%]/.test(raw)) return null;
  if (raw.startsWith("[")) {
    if (!/^\[[A-Fa-f0-9:.]+\]$/.test(raw)) return null;
    try {
      const parsed = new URL(`http://${raw}`);
      if (parsed.host !== parsed.hostname || parsed.pathname !== "/")
        return null;
      return parsed.hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  if (raw.includes("[") || raw.includes("]") || raw.includes(":")) return null;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(raw)) {
    const parts = raw.split(".");
    const valid = parts.every((part) => {
      const n = Number(part);
      return n >= 0 && n <= 255 && String(n) === part;
    });
    return valid ? raw : null;
  }
  if (raw.length > 253) return null;
  const labels = raw.split(".");
  if (
    labels.some(
      (label) =>
        !label.length ||
        label.length > 63 ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label),
    )
  )
    return null;
  const last = labels[labels.length - 1];
  if (/^\d+$/.test(last) || /^0[xX][0-9A-Fa-f]+$/.test(last)) return null;
  try {
    const lower = raw.toLowerCase();
    const parsed = new URL(`http://${lower}`);
    if (parsed.hostname !== lower || parsed.host !== lower) return null;
    return lower;
  } catch {
    return null;
  }
}

export function parseAllowedHosts(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  return raw.split(",").map((item) => {
    const entry = item.trim();
    const parsed = parseHostName(entry);
    if (!parsed)
      throw new Error(
        `Invalid JVC_ALLOWED_HOSTS entry ${JSON.stringify(entry)}. Use host names or IP addresses without scheme, port, path, or wildcard, with IPv6 in brackets.`,
      );
    return parsed;
  });
}

export function acceptedHostNames(
  publicOrigin?: string,
  allowedHosts: readonly string[] = [],
): string[] {
  const accepted: string[] = [...ALWAYS_ACCEPTED_HOSTS];
  const add = (host: string) => {
    if (!accepted.includes(host)) accepted.push(host);
  };
  if (publicOrigin !== undefined)
    add(new URL(publicOrigin).hostname.toLowerCase());
  for (const host of allowedHosts) add(host);
  return accepted;
}

export function parseHostHeader(
  raw: string | string[] | undefined,
): ParsedHostHeader | null {
  if (typeof raw !== "string" || !raw.length) return null;
  let namePart: string;
  let portPart: string | undefined;
  if (raw.startsWith("[")) {
    const match = /^(\[[^\]]+\])(?::([1-9]\d{0,4}))?$/.exec(raw);
    if (!match) return null;
    namePart = match[1];
    portPart = match[2];
  } else {
    const match = /^([^:]+)(?::([1-9]\d{0,4}))?$/.exec(raw);
    if (!match) return null;
    namePart = match[1];
    portPart = match[2];
  }
  if (portPart !== undefined && Number(portPart) > 65535) return null;
  const hostname = parseHostName(namePart);
  if (!hostname) return null;
  const port = portPart ?? "";
  return {
    hostname,
    port,
    hostHeader: port ? `${hostname}:${port}` : hostname,
  };
}

export function isHealthProbe(
  method: string | undefined,
  rawTarget: string | undefined,
): boolean {
  if (method !== "GET" || !rawTarget || !rawTarget.startsWith("/"))
    return false;
  try {
    const url = new URL(rawTarget, "http://localhost");
    if (url.origin !== "http://localhost") return false;
    return (
      url.pathname === "/api/health/live" ||
      url.pathname === "/api/health/ready"
    );
  } catch {
    return false;
  }
}

export function requestUrlBase(
  parsedHost: ParsedHostHeader,
  publicOrigin?: string,
): string {
  if (publicOrigin) {
    const pub = new URL(publicOrigin);
    if (new URL(`${pub.protocol}//${parsedHost.hostHeader}`).host === pub.host)
      return publicOrigin;
  }
  return `http://${parsedHost.hostHeader}`;
}

export function parseRequestTarget(
  rawTarget: string | undefined,
  base: string,
): { url: URL; decodedPathname: string } | null {
  if (!rawTarget || !rawTarget.startsWith("/")) return null;
  try {
    const baseOrigin = new URL(base).origin;
    const url = new URL(rawTarget, base);
    if (url.origin !== baseOrigin) return null;
    const decodedPathname = decodeURIComponent(url.pathname);
    if (decodedPathname.includes("\0")) return null;
    return { url, decodedPathname };
  } catch {
    return null;
  }
}

export function staticEtag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}

export function ifNoneMatchMatches(
  header: string | null,
  etag: string,
): boolean {
  if (!header) return false;
  return header.split(",").some((item) => {
    const token = item.trim();
    if (token === "*") return true;
    const stripped = token.startsWith("W/") ? token.slice(2) : token;
    return stripped === etag;
  });
}

export function headerString(
  value: string | string[] | undefined,
): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? value.join(",") : value;
}

export function proxyDiagnosticHeaders(
  headers: IncomingHttpHeaders,
  clientIpHeader: string,
): Record<string, string> {
  const names = new Set([
    "x-forwarded-for",
    "x-real-ip",
    "true-client-ip",
    "cf-connecting-ip",
    "forwarded",
    clientIpHeader,
  ]);
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = headerString(headers[name]);
    if (value !== null) out[name] = value;
  }
  return out;
}
