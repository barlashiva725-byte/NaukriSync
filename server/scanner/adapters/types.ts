/**
 * SourceAdapter Contract & Portal Health / Content-Validation Types
 *
 * Plugs directly into `runDiscoveryPipeline()` in `server/scanner/scannerService.ts`
 * without replacing verification, deduplication, `unpdf` extraction, or alerts.
 *
 * Content-health checks are inspired by the `audit-portals` design concept:
 * verify that an HTTP `200 OK` response actually delivers valid notice/feed
 * structure rather than silently passing an error page or empty SPA shell.
 */

import type { RawFeedItem, ScanSourceRecord } from '../scannerConfig';

export type PortalHealthIssue =
  | 'error_page'
  | 'empty_body'
  | 'spa_shell'
  | 'empty_notice_list'
  | 'invalid_feed'
  | 'invalid_json'
  | 'http_error';

export interface PortalContentCheck {
  ok: boolean;
  issue: PortalHealthIssue | null;
  reason?: string;
}

export interface AdapterExecutionContext {
  /** Strict exact-hostname allowlist registered for the active source. */
  allowedHostnames: ReadonlySet<string>;
  /** Safe HTTP fetcher honoring exact domain allowlist, redirects, robots.txt, rate limit, timeout (incl. body read), retry & size caps. */
  fetchText: (
    url: string,
    options?: { maxResponseBytes?: number }
  ) => Promise<{
    status: number;
    url: string;
    contentType: string;
    body: string;
    blockedReason: 'captcha_detected' | 'auth_required' | null;
  }>;
  /** Checks `robots.txt` (fail-closed on 403/5xx/timeout) for the given URL and enforces per-destination-host rate limit. */
  prepareRequest: (url: string) => Promise<{
    allowed: boolean;
    reason?: string;
    crawlDelayMs: number | null;
  }>;
  /** Bounded cap on detail-page fetch attempts (including failed attempts) for two-hop HTML -> PDF adapters. */
  maxDetailPagesPerRun: number;
  /** Bounded cap on total notices returned per source. */
  maxNoticesPerSource: number;
  /** Prior-run deferred detail URLs to prioritize before fresh tail URLs (still cap/robots/allowlist enforced). */
  resumeDeferredUrls?: readonly string[];
  /** Optional cancellation signal propagated from pipeline/timeout/lock loss. */
  signal?: AbortSignal;
}

export interface DetailUrlFailureRecord {
  url: string;
  reason: string;
}

export interface AdapterDiscoveryResult {
  adapterId: string;
  items: RawFeedItem[];
  blockedReason: 'captcha_detected' | 'auth_required' | null;
  policySkippedReason?: string;
  httpErrorStatus?: number;
  layoutDrift: boolean;
  healthIssue: PortalHealthIssue | null;
  warnings: string[];
  detailPagesFetched: number;
  deferredDetailUrls?: string[];
  /** Detail URLs successfully fetched/parsed this run (safe to remove from deferred queue after persistence). */
  succeededDetailUrls?: string[];
  /** Detail URLs that failed transiently (429/500/502/503/504/timeout/network) and should be re-queued with retry count. */
  transientFailedDetailUrls?: DetailUrlFailureRecord[];
  /** Detail URLs that failed permanently (404/410/403/418/robots/auth/captcha) and should move to terminal state. */
  permanentFailedDetailUrls?: DetailUrlFailureRecord[];
  nextCursor?: string;
}

export interface SourceAdapter {
  readonly adapterId: string;
  canHandle(source: ScanSourceRecord): boolean;
  discover(source: ScanSourceRecord, ctx: AdapterExecutionContext): Promise<AdapterDiscoveryResult>;
}

const ERROR_TITLE_RE = /<title[^>]*>\s*(?:error|404|403|500|502|503|504|page not found|access denied|forbidden|bad request|unavailable|scheduled maintenance|under maintenance|site maintenance)[^<]*<\/title>/i;
const SOFT_ERROR_HEADING_RE = /<h[1-2][^>]*>\s*(?:(?:error\s*)?(?:404|403|500|502|503|504)\b|page\s+not\s+found|access\s+denied|service\s+(?:temporarily\s+)?unavailable|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|(?:site|portal)\s+under\s+maintenance|scheduled\s+maintenance)[^<]{0,60}<\/h[1-2]>/i;
const SPA_ROOT_RE = /<app-root\b[^>]*>\s*<\/app-root>|<div\b[^>]*id=["'](?:root|app|__next)["'][^>]*>\s*<\/div>/i;
const LEGIT_EMPTY_NOTICE_RE =
  /\b(?:no\s+(?:active|current|open|live|new|latest)\s+(?:recruitment|vacanc(?:y|ies)|notifications?|advertisements?|openings?|exams?|examinations?|jobs?)|no\s+vacanc(?:y|ies)\s+(?:available|at\s+this\s+time|currently)|currently\s+no\s+(?:active\s+)?(?:openings?|vacanc(?:y|ies)|recruitments?)|nothing\s+to\s+display)\b/i;

/**
 * Returns true if an HTML portal explicitly states there are currently no open
 * recruitment notices, avoiding false-positive `layoutDrift` alerts.
 */
export function isLegitimateEmptyNoticePage(html: string): boolean {
  const plain = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  return LEGIT_EMPTY_NOTICE_RE.test(plain);
}

/**
 * Validates raw HTML returned with HTTP `200 OK` so error pages (including
 * soft-404 headings inside site chrome) and unhydrated empty SPA shells are
 * surfaced as `layoutDrift` rather than silently succeeding.
 */
export function validatePortalHtmlContent(html: string, source: ScanSourceRecord): PortalContentCheck {
  const trimmed = html.trim();
  if (trimmed.length < 40) {
    return {
      ok: false,
      issue: 'empty_body',
      reason: `Portal ${source.sourceId} returned an empty or near-empty body (${trimmed.length} chars).`,
    };
  }

  if (ERROR_TITLE_RE.test(trimmed)) {
    return {
      ok: false,
      issue: 'error_page',
      reason: `Portal ${source.sourceId} returned HTTP 200 with an error page title.`,
    };
  }

  if (SOFT_ERROR_HEADING_RE.test(trimmed)) {
    return {
      ok: false,
      issue: 'error_page',
      reason: `Portal ${source.sourceId} returned HTTP 200 with an error page heading (soft 404/error).`,
    };
  }

  const anchorCount = (trimmed.match(/<a\b[^>]*href=/gi) ?? []).length;
  const hasScript = /<script\b/i.test(trimmed);

  if (SPA_ROOT_RE.test(trimmed) && anchorCount < 5) {
    return {
      ok: false,
      issue: 'spa_shell',
      reason: `Portal ${source.sourceId} returned an empty client-side SPA shell (${anchorCount} anchors); server-rendered links unavailable.`,
    };
  }

  if (trimmed.length > 400 && anchorCount < 2 && hasScript) {
    return {
      ok: false,
      issue: 'spa_shell',
      reason: `Portal ${source.sourceId} appears to require JavaScript rendering (${anchorCount} anchors found).`,
    };
  }

  if (trimmed.length < 1_500 && anchorCount === 0 && /\berror\b/i.test(trimmed)) {
    return {
      ok: false,
      issue: 'error_page',
      reason: `Portal ${source.sourceId} returned a short error body with no links.`,
    };
  }

  return { ok: true, issue: null };
}

/**
 * Validates raw RSS/Atom XML payload structure before/after parsing.
 */
export function validateFeedXmlContent(xml: string, source: ScanSourceRecord): PortalContentCheck {
  const trimmed = xml.trim();
  if (trimmed.length < 40) {
    return {
      ok: false,
      issue: 'empty_body',
      reason: `Feed ${source.sourceId} returned an empty XML body.`,
    };
  }
  const hasOpenFeedRoot = /<(?:rss|feed|rdf:RDF)\b/i.test(trimmed);
  const hasCloseFeedRoot = /<\/(?:rss|feed|rdf:RDF)\s*>/i.test(trimmed);
  if (!hasOpenFeedRoot || !hasCloseFeedRoot) {
    return {
      ok: false,
      issue: 'invalid_feed',
      reason: `Feed ${source.sourceId} did not contain a complete RSS or Atom root element.`,
    };
  }
  return { ok: true, issue: null };
}

/**
 * Validates Official API JSON shape so error objects like `{"error":"unavailable"}`
 * are flagged as `invalid_json` rather than silently succeeding with 0 notices.
 */
export function validateApiJsonPayload(payload: unknown, source: ScanSourceRecord): PortalContentCheck {
  if (Array.isArray(payload)) {
    return { ok: true, issue: null };
  }
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false,
      issue: 'invalid_json',
      reason: `Official API ${source.sourceId} returned a non-array, non-object JSON payload.`,
    };
  }
  const rec = payload as Record<string, unknown>;
  if ('error' in rec || 'errors' in rec) {
    return {
      ok: false,
      issue: 'invalid_json',
      reason: `Official API ${source.sourceId} returned an error JSON envelope.`,
    };
  }
  const hasNoticeArray =
    Array.isArray(rec.items) || Array.isArray(rec.notifications) || Array.isArray(rec.results);
  if (!hasNoticeArray) {
    return {
      ok: false,
      issue: 'invalid_json',
      reason: `Official API ${source.sourceId} JSON response is missing expected items/notifications/results array.`,
    };
  }
  return { ok: true, issue: null };
}

export function makeEmptyAdapterResult(
  adapterId: string,
  partial: Partial<AdapterDiscoveryResult> = {}
): AdapterDiscoveryResult {
  return {
    adapterId,
    items: [],
    blockedReason: null,
    layoutDrift: false,
    healthIssue: null,
    warnings: [],
    detailPagesFetched: 0,
    ...partial,
  };
}
