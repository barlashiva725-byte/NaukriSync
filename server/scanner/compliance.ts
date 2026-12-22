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
  PERMITTED_GOV_SUFFIXES,
  SCANNER_CONFIG,
} from './scannerConfig';

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower === '169.254.169.254' ||
    lower === 'metadata.google.internal' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

export function isOfficialHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (!lower || isPrivateOrLoopbackHost(lower)) return false;
  if (ALLOWLISTED_OFFICIAL_HOSTNAMES.has(lower)) return true;
  for (const allowed of ALLOWLISTED_OFFICIAL_HOSTNAMES) {
    const bare = allowed.replace(/^www\./, '');
    if (lower === bare || lower.endsWith(`.${bare}`)) return true;
  }
  return PERMITTED_GOV_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function isAllowedOfficialUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    return isOfficialHostname(parsed.hostname);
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
  const disallow: string[] = [];
  const allow: string[] = [];
  let crawlDelayMs: number | null = null;

  const lines = robotsText.split(/\r?\n/);
  let currentAgents: string[] = [];
  let sawRuleInGroup = false;

  const groupApplies = () =>
    currentAgents.some((a) => a === '*' || a.includes('sarkaripath'));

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
    if (!groupApplies()) continue;

    if (directive === 'disallow' && value) {
      disallow.push(value);
    } else if (directive === 'allow' && value) {
      allow.push(value);
    } else if (directive === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 60) {
        crawlDelayMs = Math.round(seconds * 1000);
      }
    }
  }

  return { disallow, allow, crawlDelayMs };
}

function matchesRobotsPattern(pathAndQuery: string, pattern: string): boolean {
  if (!pattern) return false;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const endAnchored = escaped.endsWith('$');
  const finalPattern = endAnchored ? `^${escaped}` : `^${escaped}`;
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

export class DomainRateLimiter {
  private lastRequestByHost = new Map<string, number>();

  constructor(
    private readonly defaultMinDelayMs: number = SCANNER_CONFIG.http.minDelayBetweenSameDomainMs,
    private readonly sleepFn: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms))
  ) {}

  async waitForDomain(url: string, overrideDelayMs?: number | null): Promise<void> {
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      return;
    }
    const minDelay = Math.max(this.defaultMinDelayMs, overrideDelayMs ?? 0);
    const last = this.lastRequestByHost.get(host) ?? 0;
    const elapsed = Date.now() - last;
    if (last > 0 && elapsed < minDelay) {
      await this.sleepFn(minDelay - elapsed);
    }
    this.lastRequestByHost.set(host, Date.now());
  }
}
