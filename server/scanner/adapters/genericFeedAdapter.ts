/**
 * Generic Feed & Permitted HTML Adapter
 *
 * Wraps the existing `parseRssOrAtomFeed()`, `parseOfficialJsonFeed()`, and
 * `parseOfficialHtmlNotices()` parsers with content validation and
 * layout-drift reporting. Zero duplicate parsing logic.
 */

import { isAllowedOfficialUrl } from '../compliance';
import {
  parseOfficialHtmlNotices,
  parseOfficialJsonFeed,
  parseRssOrAtomFeed,
} from '../feedParser';
import type { RawFeedItem, ScanSourceRecord } from '../scannerConfig';
import {
  isLegitimateEmptyNoticePage,
  makeEmptyAdapterResult,
  validateApiJsonPayload,
  validateFeedXmlContent,
  validatePortalHtmlContent,
  type AdapterDiscoveryResult,
  type AdapterExecutionContext,
  type SourceAdapter,
} from './types';

export interface GenericAdapterOptions {
  /** Optional item filter applied after parsing (e.g., RBI recruitment-only RSS filter). */
  itemFilter?: (item: RawFeedItem) => boolean;
  /** Optional title/body flag indicating an empty `200 OK` list should warn as layout drift. */
  warnOnEmptyList?: boolean;
}

export function createGenericFeedAdapter(
  adapterId = 'generic-feed-adapter',
  options: GenericAdapterOptions = {}
): SourceAdapter {
  const warnOnEmpty = options.warnOnEmptyList ?? true;

  return {
    adapterId,
    canHandle: () => true,
    async discover(
      source: ScanSourceRecord,
      ctx: AdapterExecutionContext
    ): Promise<AdapterDiscoveryResult> {
      const targetUrl = source.feedUrl || source.officialRecruitmentPage;
      if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
        return makeEmptyAdapterResult(adapterId, {
          policySkippedReason: `Source URL rejected by exact per-source domain allowlist: ${targetUrl}`,
        });
      }

      const prep = await ctx.prepareRequest(targetUrl);
      if (!prep.allowed) {
        return makeEmptyAdapterResult(adapterId, {
          policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
        });
      }

      const res = await ctx.fetchText(targetUrl);
      if (res.blockedReason) {
        return makeEmptyAdapterResult(adapterId, {
          blockedReason: res.blockedReason,
        });
      }
      if (res.status >= 400) {
        return makeEmptyAdapterResult(adapterId, {
          httpErrorStatus: res.status,
          healthIssue: 'http_error',
          warnings: [`Portal ${source.sourceId} returned HTTP ${res.status} for ${targetUrl}.`],
        });
      }

      if (source.collectionMethod === 'RSS Feed') {
        const check = validateFeedXmlContent(res.body, source);
        if (!check.ok) {
          return makeEmptyAdapterResult(adapterId, {
            layoutDrift: true,
            healthIssue: check.issue,
            warnings: check.reason ? [check.reason] : [],
          });
        }
        const parsed = parseRssOrAtomFeed(
          res.body,
          source.sourceId,
          res.url || targetUrl,
          ctx.allowedHostnames
        );
        const items = options.itemFilter ? parsed.filter(options.itemFilter) : parsed;
        const warnings: string[] = [];
        const emptyUnexpected = warnOnEmpty && parsed.length === 0;
        if (emptyUnexpected) {
          warnings.push(`RSS feed ${source.sourceId} parsed 0 items (possible format change).`);
        }
        return makeEmptyAdapterResult(adapterId, {
          items: items.slice(0, ctx.maxNoticesPerSource),
          layoutDrift: emptyUnexpected,
          healthIssue: emptyUnexpected ? 'empty_notice_list' : null,
          warnings,
        });
      }

      if (source.collectionMethod === 'Official API') {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(res.body) as unknown;
        } catch {
          return makeEmptyAdapterResult(adapterId, {
            layoutDrift: true,
            healthIssue: 'invalid_json',
            warnings: [`Official API ${source.sourceId} returned invalid JSON.`],
          });
        }
        const apiCheck = validateApiJsonPayload(parsedJson, source);
        if (!apiCheck.ok) {
          return makeEmptyAdapterResult(adapterId, {
            layoutDrift: true,
            healthIssue: apiCheck.issue,
            warnings: apiCheck.reason ? [apiCheck.reason] : [],
          });
        }
        const parsed = parseOfficialJsonFeed(
          parsedJson,
          source.sourceId,
          res.url || targetUrl,
          ctx.allowedHostnames
        );
        const items = options.itemFilter ? parsed.filter(options.itemFilter) : parsed;
        return makeEmptyAdapterResult(adapterId, {
          items: items.slice(0, ctx.maxNoticesPerSource),
        });
      }

      // Permitted HTML
      const contentCheck = validatePortalHtmlContent(res.body, source);
      if (!contentCheck.ok) {
        return makeEmptyAdapterResult(adapterId, {
          layoutDrift: true,
          healthIssue: contentCheck.issue,
          warnings: contentCheck.reason ? [contentCheck.reason] : [],
        });
      }

      const htmlResult = parseOfficialHtmlNotices(
        res.body,
        source.sourceId,
        res.url || targetUrl,
        res.status,
        { allowedHostnames: ctx.allowedHostnames }
      );
      if (htmlResult.blockedReason) {
        return makeEmptyAdapterResult(adapterId, {
          blockedReason: htmlResult.blockedReason,
        });
      }

      const items = options.itemFilter
        ? htmlResult.items.filter(options.itemFilter)
        : htmlResult.items;
      const warnings: string[] = [];
      const emptyUnexpected =
        warnOnEmpty && htmlResult.items.length === 0 && !isLegitimateEmptyNoticePage(res.body);
      if (emptyUnexpected) {
        warnings.push(
          `HTML portal ${source.sourceId} returned HTTP 200 with 0 recruitment links (possible layout drift).`
        );
      }

      return makeEmptyAdapterResult(adapterId, {
        items: items.slice(0, ctx.maxNoticesPerSource),
        layoutDrift: emptyUnexpected,
        healthIssue: emptyUnexpected ? 'empty_notice_list' : null,
        warnings,
      });
    },
  };
}

export const genericFeedAdapter = createGenericFeedAdapter();
