/**
 * DNS Rebinding & Outbound Network Security Guard (Node.js)
 *
 * Provides:
 *   1. Strict IPv4 & IPv6 public-address validation (blocks loopback, RFC1918
 *      private, link-local, cloud metadata 169.254.169.254, CGNAT, multicast,
 *      reserved, documentation, benchmarking, unspecified, broadcast,
 *      IPv4-mapped IPv6, NAT64, 6to4, Teredo, and discard ranges).
 *   2. Fail-closed DNS resolution verification (`resolveAndValidateHostname`)
 *      requiring every A/AAAA record returned for a hostname to be public.
 *   3. Socket-pinned HTTP/HTTPS fetch implementation (`createSafeHttpFetch`)
 *      that binds DNS validation directly to the outbound TCP connection via
 *      a custom `lookup` callback, enforces strict TLS (`rejectUnauthorized: true`,
 *      TLS 1.2+, SNI = original hostname), never auto-follows redirects, honors
 *      AbortSignal across DNS/connect/body read, and enforces a streaming byte cap.
 *
 * Do NOT import this module from frontend React code.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { isAllowedOfficialUrl } from './compliance';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupAllFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface ValidatedDnsResult {
  hostname: string;
  addresses: ResolvedAddress[];
  pinnedAddress: ResolvedAddress;
}

export interface SafeHttpFetchOptions {
  /** Optional exact-hostname allowlist (defaults to global official allowlist). */
  allowedHostnames?: ReadonlySet<string>;
  /** Injectable DNS resolver for deterministic offline unit testing. */
  dnsLookupAll?: DnsLookupAllFn;
  /** Maximum response body size enforced while streaming chunks (default 5 MB). */
  maxResponseBytes?: number;
  /** Optional per-socket connect/idle timeout in ms. */
  timeoutMs?: number;
  /** Allow custom request factory only for testing socket pinning arguments. */
  httpRequest?: typeof http.request;
  httpsRequest?: typeof https.request;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

function normalizeIpLiteral(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isNonPublicIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;

  if (a === 0) return true; // 0.0.0.0/8 (unspecified / "this host")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918 private)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918 private)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918 private)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255

  return false;
}

/**
 * Expands any valid IPv6 address (including compressed `::` and trailing dotted IPv4)
 * into eight 16-bit unsigned integer hextets. Returns null if malformed.
 */
function expandIpv6ToHextets(ip: string): number[] | null {
  let working = ip;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.includes('.')) {
    const ipv4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${h1}:${h2}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  const parsePart = (arr: string[]): number[] | null => {
    const out: number[] = [];
    for (const item of arr) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(parseInt(item, 16));
    }
    return out;
  };

  const leftNums = parsePart(left);
  const rightNums = parsePart(right);
  if (!leftNums || !rightNums) return null;

  if (halves.length === 1) {
    return leftNums.length === 8 ? leftNums : null;
  }

  const missing = 8 - (leftNums.length + rightNums.length);
  if (missing < 1) return null;
  return [...leftNums, ...new Array<number>(missing).fill(0), ...rightNums];
}

export function isNonPublicIpv6(ip: string): boolean {
  const hextets = expandIpv6ToHextets(ip);
  if (!hextets) return true; // Fail closed on malformed IPv6

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
  const allZeroPrefix5 = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (allZeroPrefix5 && h5 === 0 && h6 === 0 && (h7 === 0 || h7 === 1)) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6) — validate embedded IPv4 strictly
  if (allZeroPrefix5 && h5 === 0xffff) {
    const a = (h6 >> 8) & 0xff;
    const b = h6 & 0xff;
    const c = (h7 >> 8) & 0xff;
    const d = h7 & 0xff;
    return isNonPublicIpv4(`${a}.${b}.${c}.${d}`);
  }

  // ::/96 (deprecated IPv4-compatible IPv6)
  if (allZeroPrefix5 && h5 === 0) return true;

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64 translation)
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) {
    return true;
  }

  // 100::/64 (discard-only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;

  // 2001::/32 (Teredo tunneling) & 2001:db8::/32 (documentation)
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true;

  // 2002::/16 (6to4 tunneling)
  if (h0 === 0x2002) return true;

  // fc00::/7 (unique-local private)
  if ((h0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local) & fec0::/10 (deprecated site-local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Returns `true` if the IP string is malformed or falls inside any non-public,
 * loopback, private, link-local, metadata, multicast, reserved, or transition range.
 */
export function isNonPublicIp(rawIp: string): boolean {
  const normalized = normalizeIpLiteral(rawIp);
  if (!normalized) return true;
  const family = net.isIP(normalized);
  if (family === 4) return isNonPublicIpv4(normalized);
  if (family === 6) return isNonPublicIpv6(normalized);
  return true; // Fail closed on unparseable IP
}

export async function defaultDnsLookupAll(hostname: string): Promise<ResolvedAddress[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
}

/**
 * Resolves all DNS records for `hostname` and fails closed if resolution fails,
 * returns zero records, or contains ANY non-public IP address.
 */
export async function resolveAndValidateHostname(
  rawHostname: string,
  dnsLookupAll: DnsLookupAllFn = defaultDnsLookupAll
): Promise<ValidatedDnsResult> {
  const hostname = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hostname) {
    throw new Error('Blocked DNS destination: empty hostname.');
  }

  let records: ResolvedAddress[];
  try {
    records = await dnsLookupAll(hostname);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'DNS lookup error';
    throw new Error(`Blocked DNS destination (non-retryable): DNS lookup failed for ${hostname}: ${msg}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Blocked DNS destination (non-retryable): no DNS records resolved for ${hostname}.`);
  }

  for (const record of records) {
    if (!record?.address || isNonPublicIp(record.address)) {
      throw new Error(
        `Blocked DNS destination (non-retryable): ${hostname} resolved to non-public IP ${record?.address || 'empty'}.`
      );
    }
  }

  // Prefer IPv4 when both are available for broad Indian govt portal compatibility,
  // while keeping every address already validated public.
  const pinnedAddress = records.find((r) => r.family === 4) ?? records[0];
  return { hostname, addresses: records, pinnedAddress };
}

function normalizeResponseHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

/**
 * Builds a `typeof fetch`-compatible function using Node's native `http`/`https`
 * modules with socket-level DNS pinning (prevents DNS rebinding / TOCTOU),
 * strict TLS verification, manual redirects, streaming byte caps, and AbortSignal support.
 */
export function createSafeHttpFetch(options: SafeHttpFetchOptions = {}): typeof fetch {
  const dnsLookupAll = options.dnsLookupAll ?? defaultDnsLookupAll;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_BYTES;
  const httpRequest = options.httpRequest ?? http.request;
  const httpsRequest = options.httpsRequest ?? https.request;

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;

    if (!isAllowedOfficialUrl(rawUrl, options.allowedHostnames)) {
      throw new Error(`Blocked non-official or unsafe URL: ${rawUrl}`);
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      throw new Error(`Blocked HTTP method (non-retryable): only GET/HEAD allowed, received ${method}.`);
    }

    const parsed = new URL(rawUrl);
    const isHttps = parsed.protocol === 'https:';
    const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;

    // Pre-validate DNS and pin the resolved IP directly inside the socket lookup callback
    // so the TCP connection CANNOT connect to a different IP (eliminates DNS rebinding).
    const validated = await resolveAndValidateHostname(parsed.hostname, dnsLookupAll);

    if (init?.signal?.aborted) {
      throw init.signal.reason instanceof Error
        ? init.signal.reason
        : new Error(`Request aborted before connecting to ${rawUrl}`);
    }

    const headersOut: Record<string, string> = {
      Host: parsed.host,
      'Accept-Encoding': 'identity',
    };
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        if (k.toLowerCase() === 'host') return;
        headersOut[k] = v;
      });
    }

    const pinnedLookup = (
      _host: string,
      opts: { all?: boolean },
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number
      ) => void
    ) => {
      if (opts?.all) {
        callback(null, [{ address: validated.pinnedAddress.address, family: validated.pinnedAddress.family }]);
      } else {
        callback(null, validated.pinnedAddress.address, validated.pinnedAddress.family);
      }
    };

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let activeRes: http.IncomingMessage | null = null;
      const chunks: Buffer[] = [];

      const cleanup = () => {
        if (init?.signal) {
          init.signal.removeEventListener('abort', onAbort);
        }
        chunks.length = 0;
        if (typeof req.setTimeout === 'function') {
          try {
            req.setTimeout(0);
          } catch {
            // Ignore timeout clear errors on destroyed sockets
          }
        }
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (!req.destroyed) {
          req.destroy();
        }
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const succeed = (response: Response) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(response);
      };

      const onAbort = () => {
        const abortErr =
          init?.signal?.reason instanceof Error
            ? init.signal.reason
            : new Error(`Request timed out or aborted for ${rawUrl}`);
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy(abortErr);
        }
        req.destroy(abortErr);
        fail(abortErr);
      };

      const reqOpts: https.RequestOptions = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: headersOut,
        lookup: pinnedLookup as https.RequestOptions['lookup'],
        timeout: options.timeoutMs,
        ...(isHttps
          ? {
              servername: parsed.hostname,
              rejectUnauthorized: true,
              minVersion: 'TLSv1.2',
            }
          : {}),
      };

      const req = (isHttps ? httpsRequest : httpRequest)(reqOpts, (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        const responseHeaders = normalizeResponseHeaders(res.headers);

        // Enforce Content-Length limit before buffering any bytes
        const contentLength = responseHeaders.get('content-length');
        if (contentLength) {
          const len = Number(contentLength);
          if (Number.isFinite(len) && len > maxResponseBytes) {
            res.destroy();
            fail(new Error(`Response exceeded maxResponseBytes (${len} > ${maxResponseBytes}) for ${rawUrl}`));
            return;
          }
        }

        // For redirect or null-body statuses, never follow automatically; return headers cleanly.
        if (method === 'HEAD' || status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400)) {
          res.resume();
          const response = new Response(null, { status, headers: responseHeaders });
          Object.defineProperty(response, 'url', { value: rawUrl });
          succeed(response);
          return;
        }

        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > maxResponseBytes) {
            fail(
              new Error(`Response body exceeded maxResponseBytes (${totalBytes} > ${maxResponseBytes}) for ${rawUrl}`)
            );
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          const rawBody = Buffer.concat(chunks);
          chunks.length = 0;
          const contentEncoding = (responseHeaders.get('content-encoding') || '')
            .split(',')[0]
            .trim()
            .toLowerCase();
          let finalBody: Buffer = rawBody;
          if (contentEncoding === 'gzip' || contentEncoding === 'deflate' || contentEncoding === 'br') {
            try {
              if (contentEncoding === 'gzip') {
                finalBody = zlib.gunzipSync(rawBody, { maxOutputLength: maxResponseBytes });
              } else if (contentEncoding === 'deflate') {
                finalBody = zlib.inflateSync(rawBody, { maxOutputLength: maxResponseBytes });
              } else {
                finalBody = zlib.brotliDecompressSync(rawBody, { maxOutputLength: maxResponseBytes });
              }
              responseHeaders.delete('content-encoding');
              responseHeaders.delete('content-length');
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'decompression failed';
              const isLimit = /maxOutputLength|length|buffer/i.test(msg);
              fail(
                new Error(
                  isLimit
                    ? `Decompressed response exceeded maxResponseBytes (${maxResponseBytes}) for ${rawUrl}`
                    : `Failed to decompress ${contentEncoding} response for ${rawUrl}: ${msg}`
                )
              );
              return;
            }
          }
          const response = new Response(new Uint8Array(finalBody), { status, headers: responseHeaders });
          Object.defineProperty(response, 'url', { value: rawUrl });
          succeed(response);
        });

        res.on('aborted', () => {
          fail(new Error(`Response stream aborted for ${rawUrl}`));
        });

        res.on('error', fail);
      });

      if (init?.signal) {
        init.signal.addEventListener('abort', onAbort, { once: true });
      }

      if (options.timeoutMs && options.timeoutMs > 0) {
        req.setTimeout(options.timeoutMs, () => {
          req.destroy(new Error(`Socket timed out after ${options.timeoutMs}ms for ${rawUrl}`));
        });
      }

      req.on('error', fail);
      req.end();
    });
  };
}

export type ErrorClassification =
  | 'dns_blocked'
  | 'allowlist_blocked'
  | 'robots_blocked'
  | 'captcha_or_auth'
  | 'redirect_blocked'
  | 'http_error'
  | 'timeout'
  | 'size_limit'
  | 'parse_or_drift'
  | 'other';

export function classifyScannerError(message: string): ErrorClassification {
  const lower = message.toLowerCase();
  if (lower.includes('blocked dns')) return 'dns_blocked';
  if (lower.includes('redirect')) return 'redirect_blocked';
  if (lower.includes('robots.txt') || lower.includes('blocked by policy')) return 'robots_blocked';
  if (lower.includes('allowlist') || lower.includes('non-official') || lower.includes('unsafe url')) {
    return 'allowlist_blocked';
  }
  if (lower.includes('captcha') || lower.includes('auth_required') || lower.includes('login')) {
    return 'captcha_or_auth';
  }
  if (lower.includes('maxresponsebytes') || lower.includes('exceeded') || lower.includes('too_large')) {
    return 'size_limit';
  }
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('abort')) {
    return 'timeout';
  }
  if (/\bhttp\s+[45]\d{2}\b/.test(lower)) return 'http_error';
  if (lower.includes('invalid xml') || lower.includes('invalid json') || lower.includes('drift')) {
    return 'parse_or_drift';
  }
  return 'other';
}
