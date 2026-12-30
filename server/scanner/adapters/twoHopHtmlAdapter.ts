/**
 * Reusable Two-Hop Official HTML -> Detail Page -> PDF Adapter
 *
 * Many genuine Indian government recruitment portals (UPSC active examinations,
 * ISRO Careers, IBPS, UPPSC, CSIR, ICAR, Kerala PSC) list recruitment titles on
 * an HTML index page and place the official notification PDF on each detail page.
 *
 * Safeguards:
 *   - Strict official domain allowlist on both listing and detail URLs.
 *   - Checks `robots.txt` and per-domain rate limit before every detail fetch.
 *   - Bounded `ctx.maxDetailPagesPerRun` cap to protect portal bandwidth.
 *   - Skips `javascript:` / `__doPostBack` pseudo-links cleanly.
 *   - Fails softly per detail page while surfacing warnings & layout-drift signals.
 */

import { isAllowedOfficialUrl } from '../compliance';
import { parseOfficialHtmlNotices } from '../feedParser';
import type { RawFeedItem, ScanSourceRecord } from '../scannerConfig';
import {
  isLegitimateEmptyNoticePage,
  makeEmptyAdapterResult,
  validatePortalHtmlContent,
  type AdapterDiscoveryResult,
  type AdapterExecutionContext,
  type SourceAdapter,
} from './types';

export interface TwoHopHtmlConfig {
  adapterId: string;
  sourceIds: string[];
  /** Matches detail-page URLs eligible for a second-hop PDF discovery fetch. */
  detailUrlPattern: RegExp;
  /** Optional href pattern passed to HTML parser so short table labels (e.g. UPPSC "View Advt.") are kept. */
  allowDetailHrefPattern?: RegExp;
  /** Optional filter on listing items to drop unrelated site navigation links. */
  listingItemFilter?: (item: RawFeedItem) => boolean;
  /** Optional filter on PDFs extracted from a detail page to skip non-notice docs (biodata, annexures, etc.). */
  detailPdfFilter?: (pdf: { url: string; label: string }) => boolean;
  /** Optional override cap on detail page fetch attempts (including failures) per run. */
  maxDetailPages?: number;
  /** Optional cap on distinct recruitment PDFs emitted per detail page (default 6). */
  maxPdfsPerDetailPage?: number;
  /** Optional deterministic priority rank for detail-page fetching (lower value = fetched first). */
  prioritizeDetailItem?: (item: RawFeedItem) => number;
}

function decodeSimpleEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

function normalizeUrlDedupKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`.toLowerCase();
  } catch {
    return trimmed.split('#')[0].replace(/\/+$/, '').toLowerCase();
  }
}

function stripSimpleHtml(html: string): string {
  return decodeSimpleEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

interface ExtractedPdfLink {
  url: string;
  label: string;
}

function extractPdfLinksFromHtml(
  html: string,
  baseUrl: string,
  allowedHostnames: ReadonlySet<string>
): ExtractedPdfLink[] {
  const found: ExtractedPdfLink[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+\.pdf(?:\/[A-Za-z0-9_-]{8,})?(?:\?[^"']*)?(?:#[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const raw = decodeSimpleEntities(m[1]).trim();
    if (!raw || /^javascript:|^data:/i.test(raw)) continue;
    try {
      const parsed = new URL(raw, baseUrl);
      parsed.hash = '';
      const resolved = parsed.toString();
      const dedupKey = normalizeUrlDedupKey(resolved);
      if (isAllowedOfficialUrl(resolved, allowedHostnames) && !seen.has(dedupKey)) {
        seen.add(dedupKey);
        found.push({
          url: resolved,
          label: stripSimpleHtml(m[2]).slice(0, 180),
        });
      }
    } catch {
      // Skip malformed href
    }
  }
  return found;
}

export function createTwoHopHtmlAdapter(config: TwoHopHtmlConfig): SourceAdapter {
  const sourceIdSet = new Set(config.sourceIds);
  const maxPdfsPerDetail = Math.max(1, config.maxPdfsPerDetailPage ?? 6);

  return {
    adapterId: config.adapterId,
    canHandle: (source: ScanSourceRecord) => sourceIdSet.has(source.sourceId),
    async discover(
      source: ScanSourceRecord,
      ctx: AdapterExecutionContext
    ): Promise<AdapterDiscoveryResult> {
      const targetUrl = source.officialRecruitmentPage;
      if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
        return makeEmptyAdapterResult(config.adapterId, {
          policySkippedReason: `Source URL rejected by exact per-source domain allowlist: ${targetUrl}`,
        });
      }

      const prep = await ctx.prepareRequest(targetUrl);
      if (!prep.allowed) {
        return makeEmptyAdapterResult(config.adapterId, {
          policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
        });
      }

      const listingRes = await ctx.fetchText(targetUrl);
      if (listingRes.blockedReason) {
        return makeEmptyAdapterResult(config.adapterId, {
          blockedReason: listingRes.blockedReason,
        });
      }
      if (listingRes.status >= 400) {
        return makeEmptyAdapterResult(config.adapterId, {
          httpErrorStatus: listingRes.status,
          healthIssue: 'http_error',
          warnings: [`Two-hop listing ${source.sourceId} returned HTTP ${listingRes.status} for ${targetUrl}.`],
        });
      }

      const contentCheck = validatePortalHtmlContent(listingRes.body, source);
      if (!contentCheck.ok) {
        return makeEmptyAdapterResult(config.adapterId, {
          layoutDrift: true,
          healthIssue: contentCheck.issue,
          warnings: contentCheck.reason ? [contentCheck.reason] : [],
        });
      }

      const parsed = parseOfficialHtmlNotices(
        listingRes.body,
        source.sourceId,
        listingRes.url || targetUrl,
        listingRes.status,
        {
          allowedHostnames: ctx.allowedHostnames,
          allowHrefPattern: config.allowDetailHrefPattern,
        }
      );
      if (parsed.blockedReason) {
        return makeEmptyAdapterResult(config.adapterId, {
          blockedReason: parsed.blockedReason,
        });
      }

      const candidates = config.listingItemFilter
        ? parsed.items.filter(config.listingItemFilter)
        : parsed.items;

      const warnings: string[] = [];
      if (candidates.length === 0) {
        if (isLegitimateEmptyNoticePage(listingRes.body)) {
          return makeEmptyAdapterResult(config.adapterId, { items: [], warnings });
        }
        return makeEmptyAdapterResult(config.adapterId, {
          layoutDrift: true,
          healthIssue: 'empty_notice_list',
          warnings: [
            `Two-hop listing ${source.sourceId} returned HTTP 200 with 0 matching recruitment links.`,
          ],
        });
      }

      const resumeRank = new Map<string, number>();
      (ctx.resumeDeferredUrls ?? []).forEach((u, idx) => {
        const k = normalizeUrlDedupKey(u);
        if (k && !resumeRank.has(k)) resumeRank.set(k, idx);
      });
      const orderedCandidates = (() => {
        const base = config.prioritizeDetailItem
          ? candidates
              .map((item, idx) => ({ item, idx, prio: config.prioritizeDetailItem!(item) }))
              .sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.idx - b.idx))
              .map((entry) => entry.item)
          : candidates;
        if (resumeRank.size === 0) return base;
        return [...base].sort((a, b) => {
          const aRank = resumeRank.get(normalizeUrlDedupKey(a.officialUrl)) ?? Number.MAX_SAFE_INTEGER;
          const bRank = resumeRank.get(normalizeUrlDedupKey(b.officialUrl)) ?? Number.MAX_SAFE_INTEGER;
          return aRank - bRank;
        });
      })();

      const detailCap = Math.min(config.maxDetailPages ?? ctx.maxDetailPagesPerRun, ctx.maxDetailPagesPerRun);
      let detailPagesAttempted = 0;
      const attemptedDetailUrls = new Set<string>();
      const deferredDetailUrls: string[] = [];
      const succeededDetailUrls: string[] = [];
      const transientFailedDetailUrls: Array<{ url: string; reason: string }> = [];
      const permanentFailedDetailUrls: Array<{ url: string; reason: string }> = [];
      const enriched: RawFeedItem[] = [];

      const isTransientDetailStatus = (status: number) =>
        status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

      for (const item of orderedCandidates) {
        if (ctx.signal?.aborted) {
          throw ctx.signal.reason instanceof Error
            ? ctx.signal.reason
            : new Error('EXECUTION_CANCELLED: aborted during two-hop detail loop.');
        }
        if (enriched.length >= ctx.maxNoticesPerSource) {
          if (
            !item.officialPdfUrl &&
            config.detailUrlPattern.test(item.officialUrl) &&
            isAllowedOfficialUrl(item.officialUrl, ctx.allowedHostnames)
          ) {
            deferredDetailUrls.push(item.officialUrl);
          }
          continue;
        }

        const isEligibleDetail =
          !item.officialPdfUrl &&
          config.detailUrlPattern.test(item.officialUrl) &&
          isAllowedOfficialUrl(item.officialUrl, ctx.allowedHostnames);

        if (!isEligibleDetail) {
          enriched.push(item);
          continue;
        }

        const normDetailKey = normalizeUrlDedupKey(item.officialUrl);
        if (attemptedDetailUrls.has(normDetailKey)) {
          continue;
        }

        if (detailPagesAttempted >= detailCap) {
          deferredDetailUrls.push(item.officialUrl);
          enriched.push(item);
          continue;
        }
        attemptedDetailUrls.add(normDetailKey);

        const detailPrep = await ctx.prepareRequest(item.officialUrl);
        if (!detailPrep.allowed) {
          const reason = detailPrep.reason || 'robots.txt/policy denial';
          warnings.push(`Skipped detail page due to robots.txt/policy: ${item.officialUrl}`);
          permanentFailedDetailUrls.push({ url: item.officialUrl, reason });
          enriched.push(item);
          continue;
        }

        // Count every attempted detail-page fetch (including failures) so failing URLs cannot bypass detailCap.
        detailPagesAttempted++;
        try {
          const detailRes = await ctx.fetchText(item.officialUrl);
          if (detailRes.blockedReason) {
            warnings.push(
              `Detail page ${item.officialUrl} stopped due to ${detailRes.blockedReason}.`
            );
            permanentFailedDetailUrls.push({ url: item.officialUrl, reason: detailRes.blockedReason });
            enriched.push(item);
            continue;
          }
          if (detailRes.status >= 400) {
            warnings.push(`Detail page ${item.officialUrl} returned HTTP ${detailRes.status}.`);
            if (isTransientDetailStatus(detailRes.status)) {
              transientFailedDetailUrls.push({ url: item.officialUrl, reason: `HTTP ${detailRes.status}` });
            } else {
              permanentFailedDetailUrls.push({ url: item.officialUrl, reason: `HTTP ${detailRes.status}` });
            }
            enriched.push(item);
            continue;
          }
          const detailCheck = validatePortalHtmlContent(detailRes.body, source);
          if (!detailCheck.ok) {
            warnings.push(`Detail page ${item.officialUrl} failed content check (${detailCheck.issue}).`);
            if (detailCheck.issue === 'empty_body' || detailCheck.issue === 'http_error') {
              transientFailedDetailUrls.push({ url: item.officialUrl, reason: String(detailCheck.issue) });
            } else {
              permanentFailedDetailUrls.push({ url: item.officialUrl, reason: String(detailCheck.issue) });
            }
            enriched.push(item);
            continue;
          }

          const allPdfs = extractPdfLinksFromHtml(
            detailRes.body,
            detailRes.url || item.officialUrl,
            ctx.allowedHostnames
          );
          const qualifyingPdfs = config.detailPdfFilter
            ? allPdfs.filter(config.detailPdfFilter)
            : allPdfs;
          const detailText = stripSimpleHtml(detailRes.body).slice(0, 4_000);
          succeededDetailUrls.push(item.officialUrl);

          if (qualifyingPdfs.length === 0) {
            if (allPdfs.length > 0) {
              warnings.push(
                `Excluded ${allPdfs.length} non-recruitment/procedural PDF(s) on ${item.officialUrl}.`
              );
              continue;
            }
            enriched.push({
              ...item,
              officialPdfUrl: '',
              rawContent: `${item.rawContent ?? ''}\n${detailText}`.trim(),
            });
            continue;
          }

          const selectedPdfs = qualifyingPdfs.slice(0, maxPdfsPerDetail);
          if (selectedPdfs.length === 1) {
            enriched.push({
              ...item,
              officialPdfUrl: selectedPdfs[0].url,
              rawContent: `${item.rawContent ?? ''}\n${detailText}`.trim(),
            });
          } else {
            for (const pdf of selectedPdfs) {
              if (enriched.length >= ctx.maxNoticesPerSource) break;
              const combinedTitle =
                pdf.label && pdf.label.length >= 6 && !/^(?:download|pdf|view|click here)$/i.test(pdf.label)
                  ? `${item.title} — ${pdf.label}`.slice(0, 220)
                  : item.title;
              enriched.push({
                ...item,
                title: combinedTitle,
                officialPdfUrl: pdf.url,
                rawContent: `${combinedTitle}\n${item.rawContent ?? ''}\n${detailText}`.trim(),
              });
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'unknown error';
          if (
            ctx.signal?.aborted ||
            msg.includes('EXECUTION_CANCELLED') ||
            msg.includes('EXECUTION_TIMEOUT')
          ) {
            throw err;
          }
          warnings.push(`Detail page fetch failed for ${item.officialUrl}: ${msg}`);
          const isPermanent = /blocked|robots\.txt|non-retryable|allowlist|redirect|captcha|auth|certificate|tls|http\s+(?:400|401|403|404|410|418|451)/i.test(
            msg
          );
          if (isPermanent) {
            permanentFailedDetailUrls.push({ url: item.officialUrl, reason: msg.slice(0, 140) });
          } else {
            transientFailedDetailUrls.push({ url: item.officialUrl, reason: msg.slice(0, 140) });
          }
          enriched.push(item);
        }
      }

      if (deferredDetailUrls.length > 0) {
        warnings.push(
          `Deferred ${deferredDetailUrls.length} detail page(s) beyond bounded cap (${detailCap}).`
        );
      }

      return makeEmptyAdapterResult(config.adapterId, {
        items: enriched.slice(0, ctx.maxNoticesPerSource),
        warnings,
        detailPagesFetched: detailPagesAttempted,
        ...(deferredDetailUrls.length > 0 ? { deferredDetailUrls } : {}),
        ...(succeededDetailUrls.length > 0 ? { succeededDetailUrls } : {}),
        ...(transientFailedDetailUrls.length > 0 ? { transientFailedDetailUrls } : {}),
        ...(permanentFailedDetailUrls.length > 0 ? { permanentFailedDetailUrls } : {}),
      });
    },
  };
}
