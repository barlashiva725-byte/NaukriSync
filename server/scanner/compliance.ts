/**
 * Compliance, Domain Allowlist, SSRF Protection, robots.txt & Rate-Limiting Helpers
 *
 * Strictly enforces:
 *   - http/https schemes only
 *   - Official Indian government hostnames allowlist (blocks arbitrary external hosts)
 *   - Blocks loopback, private, and cloud metadata IP addresses
 *   - Honors robots.txt Disallow rules
 *   - Enforces per-domain minimum delay between requests
 *   - Detects CAPTCHA / login walls without attempting bypass
 */

import {
  ALLOWLISTED_OFFICIAL_HOSTNAMES,
  SCANNER_CONFIG,
} from './scannerConfig';
import { sleepAbortable } from './retryPolicy';

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function isNonPublicIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true; // unspecified, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function isPrivateOrNonPublicHost(hostname: string): boolean {
  const lower = normalizeHostname(hostname);
  if (
    !lower ||
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === 'metadata.google.internal' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }

  // Standard dotted IPv4 literal
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return isNonPublicIpv4Octets(a, b);
  }

  // Reject decimal/hex/octal single-integer or short-form IPv4 literals (e.g., 2130706433, 0x7f000001, 127.1)
  if (/^\d+$/.test(lower) || /^0x[0-9a-f]+$/i.test(lower) || /^[\d.]+$/.test(lower)) {
    return true;
  }

  // IPv6 literals (loopback, unspecified, link-local, unique-local, multicast, IPv4-mapped)
  if (lower.includes(':')) {
    if (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('ff') ||
      lower.startsWith('::ffff:')
    ) {
      return true;
    }
    return true; // Reject raw IPv6 literals entirely (no official source uses bare IPv6)
  }

  return false;
}

/**
 * Strict exact-hostname allowlist check.
 * - No wildcard subdomain matching (`evil.rbi.org.in` is rejected).
 * - No arbitrary `.gov.in` or `.nic.in` suffix matching.
 * - Rejects loopback, private, link-local, metadata, and raw IP hosts.
 * - When `allowedHostnames` is supplied, validates strictly against that source's set.
 */
export function isOfficialHostname(
  hostname: string,
  allowedHostnames: ReadonlySet<string> = ALLOWLISTED_OFFICIAL_HOSTNAMES
): boolean {
  const lower = normalizeHostname(hostname);
  if (!lower || isPrivateOrNonPublicHost(lower)) return false;
  return allowedHostnames.has(lower);
}

export function isAllowedOfficialUrl(
  rawUrl: string,
  allowedHostnames?: ReadonlySet<string>
): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    return isOfficialHostname(parsed.hostname, allowedHostnames);
  } catch {
    return false;
  }
}

export interface RobotsRules {
  disallow: string[];
  allow: string[];
  crawlDelayMs: number | null;
}

/**
 * Parses a robots.txt file selecting rules targeting `*` or `sarkaripath`.
 */
export function parseRobotsTxt(robotsText: string): RobotsRules {
  const wildcard: RobotsRules = { disallow: [], allow: [], crawlDelayMs: null };
  const specific: RobotsRules = { disallow: [], allow: [], crawlDelayMs: null };
  let sawSpecificGroup = false;

  const lines = robotsText.split(/\r?\n/);
  let currentAgents: string[] = [];
  let sawRuleInGroup = false;

  const matchesSpecific = () =>
    currentAgents.some((a) => a.includes('naukrisync') || a.includes('sarkaripath'));
  const matchesWildcard = () => currentAgents.some((a) => a === '*');

  for (const rawLine of lines) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const directive = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (directive === 'user-agent') {
      if (sawRuleInGroup) {
        currentAgents = [];
        sawRuleInGroup = false;
      }
      currentAgents.push(value.toLowerCase());
      continue;
    }

    sawRuleInGroup = true;
    const isSpecific = matchesSpecific();
    const isWildcard = matchesWildcard();
    if (!isSpecific && !isWildcard) continue;

    const target = isSpecific ? specific : wildcard;
    if (isSpecific) sawSpecificGroup = true;

    if (directive === 'disallow' && value) {
      target.disallow.push(value);
    } else if (directive === 'allow' && value) {
      target.allow.push(value);
    } else if (directive === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 60) {
        target.crawlDelayMs = Math.round(seconds * 1000);
      }
    }
  }

  if (sawSpecificGroup) {
    return {
      disallow: specific.disallow,
      allow: specific.allow,
      crawlDelayMs: specific.crawlDelayMs ?? wildcard.crawlDelayMs,
    };
  }
  return wildcard;
}

function matchesRobotsPattern(pathAndQuery: string, pattern: string): boolean {
  if (!pattern) return false;
  const endAnchored = pattern.endsWith('$');
  const core = endAnchored ? pattern.slice(0, -1) : pattern;
  const escaped = core
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const finalPattern = endAnchored ? `^${escaped}$` : `^${escaped}`;
  return new RegExp(finalPattern).test(pathAndQuery);
}

/**
 * Longest-match robots.txt check (Allow wins ties per RFC 9309).
 */
export function isPathAllowedByRobots(pathAndQuery: string, rules: RobotsRules): boolean {
  let longestAllow = -1;
  let longestDisallow = -1;

  for (const pattern of rules.allow) {
    if (matchesRobotsPattern(pathAndQuery, pattern)) {
      longestAllow = Math.max(longestAllow, pattern.length);
    }
  }
  for (const pattern of rules.disallow) {
    if (matchesRobotsPattern(pathAndQuery, pattern)) {
      longestDisallow = Math.max(longestDisallow, pattern.length);
    }
  }

  if (longestDisallow === -1) return true;
  return longestAllow >= longestDisallow;
}

/**
 * Detects CAPTCHA challenges, Cloudflare/WAF gates, or login walls so the
 * scanner cleanly stops and records `blocked_access` rather than bypassing them.
 */
export function detectAccessChallenge(
  htmlOrText: string,
  statusCode?: number
): 'captcha_detected' | 'auth_required' | null {
  if (statusCode === 401 || statusCode === 403) {
    return 'auth_required';
  }
  const sample = htmlOrText.slice(0, 12_000).toLowerCase();
  if (
    sample.includes('g-recaptcha') ||
    sample.includes('hcaptcha') ||
    sample.includes('cf-turnstile') ||
    sample.includes('enter captcha') ||
    sample.includes('verify you are human') ||
    sample.includes('security verification required')
  ) {
    return 'captcha_detected';
  }
  if (
    sample.includes('<input type="password"') &&
    (sample.includes('sign in') || sample.includes('candidate login')) &&
    !sample.includes('.pdf')
  ) {
    return 'auth_required';
  }
  return null;
}

function toAbortError(signal: AbortSignal | undefined, fallbackMsg: string): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error(fallbackMsg);
}

function waitPromiseAbortable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal, 'EXECUTION_CANCELLED: aborted before rate limit turn'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(toAbortError(signal, 'EXECUTION_CANCELLED: aborted while waiting for rate limit turn'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
    );
  });
}

export class DomainRateLimiter {
  private lastRequestByHost = new Map<string, number>();
  private hostQueues = new Map<string, Promise<void>>();
  private _waitCount = 0;

  constructor(
    private readonly defaultMinDelayMs: number = SCANNER_CONFIG.http.minDelayBetweenSameDomainMs,
    private readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
  ) {}

  get waitCount(): number {
    return this._waitCount;
  }

  private async sleepWithAbort(waitMs: number, signal?: AbortSignal): Promise<void> {
    if (!this.sleepFn) {
      await sleepAbortable(waitMs, signal);
      return;
    }
    if (this.sleepFn.length >= 2) {
      await this.sleepFn(waitMs, signal);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(toAbortError(signal, 'EXECUTION_CANCELLED: aborted during rate limit wait'));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.sleepFn!(waitMs).then(
        () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  async waitForDomain(
    url: string,
    overrideDelayMs?: number | null,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (signal?.aborted) {
      throw toAbortError(signal, 'EXECUTION_CANCELLED: aborted before rate limit wait');
    }
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return false;
    }

    const prev = this.hostQueues.get(host);
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.hostQueues.set(host, next);

    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      if (this.hostQueues.get(host) === next) {
        this.hostQueues.delete(host);
      }
      release();
    };

    if (prev) {
      try {
        await waitPromiseAbortable(prev, signal);
      } catch (abortErr) {
        // Hand off queue release only after `prev` settles so later queued callers
        // still wait for the active turn without bypassing Crawl-Delay or deadlocking.
        prev.then(releaseOnce, releaseOnce);
        throw abortErr;
      }
    }

    let waited = false;
    try {
      if (signal?.aborted) {
        throw toAbortError(signal, 'EXECUTION_CANCELLED: aborted before rate limit wait');
      }
      const minDelay = Math.max(this.defaultMinDelayMs, overrideDelayMs ?? 0);
      const last = this.lastRequestByHost.get(host) ?? 0;
      const elapsed = Date.now() - last;
      if (last > 0 && elapsed < minDelay) {
        this._waitCount++;
        waited = true;
        const waitMs = minDelay - elapsed;
        await this.sleepWithAbort(waitMs, signal);
        if (signal?.aborted) {
          throw toAbortError(signal, 'EXECUTION_CANCELLED: aborted during rate limit wait');
        }
      }
      this.lastRequestByHost.set(host, Date.now());
      return waited;
    } finally {
      releaseOnce();
    }
  }
}
