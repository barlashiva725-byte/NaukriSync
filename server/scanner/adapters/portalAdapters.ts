/**
 * Verified Official Portal Adapters (Based on 2026-12-22 Read-Only Audit)
 *
 * Each adapter only handles a real official portal verified to serve permitted
 * RSS or server-rendered HTML without CAPTCHA/auth bypass.
 * All returned items still flow through the existing deterministic extractor,
 * `unpdf` PDF extraction, evidence verification, and deduplication pipeline.
 */

import { isAllowedOfficialUrl } from '../compliance';
import { parseRssOrAtomFeed } from '../feedParser';
import type { RawFeedItem, ScanSourceRecord } from '../scannerConfig';
import { createGenericFeedAdapter } from './genericFeedAdapter';
import { createTwoHopHtmlAdapter } from './twoHopHtmlAdapter';
import {
  makeEmptyAdapterResult,
  validateFeedXmlContent,
  type AdapterDiscoveryResult,
  type AdapterExecutionContext,
  type SourceAdapter,
} from './types';

const RBI_REGULATORY_EXCLUDE_RE =
  /\b(?:master\s+circular|master\s+direction|basel\s+iii|capital\s+adequacy|statutory\s+auditors?|business\s+correspondents?|nodal\s+officer|monetary\s+policy|foreign\s+exchange|fema|kyc|aml|bank\s+rate|repo\s+rate|interest\s+rates?|priority\s+sector|nbfc|liquidity\s+coverage|statutory\s+liquidity|crr|slr|prompt\s+corrective|cyber\s+security\s+framework)\b/i;

const RBI_STRONG_RECRUITMENT_RE =
  /\b(?:recruit(?:ment|ing|ed)?|vacanc(?:y|ies)|direct\s+recruitment|advt\.?|advertisements?|corrigend(?:um|a)|grade\s+['"]?[ab]['"]?(?:\s+(?:dr|general|depr|dsim))?|security\s+guards?|(?:recruitment|selection|applications?\s+invited|engagement|appointment)\s+(?:of|for)\s+(?:officers?|assistants?|specialists?|managers?|consultants?|executives?|associates?|technicians?|security\s+guards?|medical\s+consultants?)|rbi\/(?:20\d{2}|\d{1,3})\/\d{1,4})\b/i;

export function isRbiRecruitmentNotice(item: RawFeedItem): boolean {
  const text = `${item.title} ${item.summaryText ?? ''}`;
  const isStrongRecruitment = RBI_STRONG_RECRUITMENT_RE.test(text);
  if (!isStrongRecruitment) return false;
  // Drop regulatory circulars that happen to mention a generic word like "appointment" or "engagement"
  if (
    RBI_REGULATORY_EXCLUDE_RE.test(text) &&
    !/\b(?:recruit(?:ment|ing|ed)?|vacanc(?:y|ies)|advt\.?|direct\s+recruitment|grade\s+['"]?[ab]['"]?)\b/i.test(text)
  ) {
    return false;
  }
  return true;
}

const SBI_POSITIVE_NOTICE_RE =
  /\b(?:recruit(?:ment|ing)?|advt\.?|advertisements?|crpd|sco|specialist\s+cadre|corrigend(?:um|a)|addend(?:um|a)|engagement|openings?|vacanc(?:y|ies)|probationary\s+officers?|junior\s+associates?|clerks?|apprentices?|specialist\s+officers?|circle\s+based\s+officers?)\b/i;

const SBI_NON_NOTICE_TITLE_OR_FILE_RE =
  /(?:^|[/_.\s-])(?:biodata|ctc[\s_+-]*negotiation|interview[\s_+-]*form|call[\s_+-]*letter|mark[\s_+-]*sheet|information[\s_+-]*handout|handout|final[\s_+-]*results?|written[\s_+-]*results?|shortlist(?:ed)?|faqs?|press[\s_+-]*release|fee[\s_+-]*receipt|instruction(?:s)?[\s_+-]*manual)(?:$|[/_.\s-])/i;

export function isSbiRecruitmentNotice(item: RawFeedItem): boolean {
  const urlPath = (() => {
    try {
      return decodeURIComponent(new URL(item.officialPdfUrl || item.officialUrl).pathname);
    } catch {
      return item.officialPdfUrl || item.officialUrl;
    }
  })();
  const fileName = urlPath.split('/').pop() ?? '';
  // Reject standalone non-notice files by filename OR titles that are purely non-notice documents
  if (SBI_NON_NOTICE_TITLE_OR_FILE_RE.test(fileName)) return false;
  if (/^\s*(?:download\s+)?(?:biodata|ctc\s+negotiation|interview\s+form|call\s+letter|mark\s*sheet|information\s+handout|results?|final\s+results?|shortlist|faqs?|press\s+release)\b/i.test(item.title)) {
    return false;
  }
  // Require positive recruitment intent (never accept arbitrary PDFs purely because they end in .pdf)
  return SBI_POSITIVE_NOTICE_RE.test(`${item.title} ${fileName}`);
}

const INDIAPOST_POSITIVE_NOTICE_RE =
  /\b(?:gds|gramin\s+dak\s+sevak|postal|india\s+post|recruit(?:ment)?|notification|corrigend(?:um|a)|addend(?:um|a)|amendment|extension|special\s+cycle|engagement|schedule|circle[-\s]*wise)\b/i;

const INDIAPOST_NON_NOTICE_FILE_RE =
  /(?:^|[/_.\s-])(?:annexure[-_ ]?(?:i|ii|iii|iv|v|vi|vii|viii|ix|x)|merit[\s_-]*list|shortlist(?:ed)?|user[\s_-]*manual|user[\s_-]*guide|faq|holiday[\s_-]*list|press[\s_-]*release|result[\s_-]*list|list[\s_-]*of[\s_-]*shortlisted)(?:$|[/_.\s-])/i;

export function isIndiaPostRecruitmentNotice(item: RawFeedItem): boolean {
  const urlPath = (() => {
    try {
      return decodeURIComponent(new URL(item.officialPdfUrl || item.officialUrl).pathname);
    } catch {
      return item.officialPdfUrl || item.officialUrl;
    }
  })();
  const fileName = urlPath.split('/').pop() ?? '';
  // Only reject by standalone filename or non-notice title prefix (do NOT drop notifications mentioning annexures in text)
  if (INDIAPOST_NON_NOTICE_FILE_RE.test(fileName)) return false;
  if (/^\s*(?:annexure|merit\s+list|shortlist|circle\s+merit\s+list|user\s+manual|user\s+guide|faq|holiday\s+list|press\s+release|result)\b/i.test(item.title)) {
    return false;
  }
  return INDIAPOST_POSITIVE_NOTICE_RE.test(`${item.title} ${fileName}`);
}

function normalizeUrlKeyForDedup(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return `${host}${path}${parsed.search.toLowerCase()}`;
  } catch {
    return rawUrl.trim().toLowerCase().replace(/\/+$/, '');
  }
}

function dedupeItemsByUrl(items: RawFeedItem[], cap: number): RawFeedItem[] {
  const seen = new Set<string>();
  const out: RawFeedItem[] = [];
  for (const item of items) {
    const key = normalizeUrlKeyForDedup(item.officialPdfUrl || item.officialUrl);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= cap) break;
  }
  return out;
}

const UPSC_NON_EXAM_PATH_RE = /\/active-examinations\/(?:calendar|archives|previous|syllabus|result|faq|disclaimer)\/?$/i;

/**
 * UPSC adapter: combines the verified official RSS 2.0 feed
 * (`https://www.upsc.gov.in/rss-feed/`) with bounded two-hop discovery on
 * `https://www.upsc.gov.in/active-examinations/`.
 */
const upscTwoHop = createTwoHopHtmlAdapter({
  adapterId: 'upsc-two-hop',
  sourceIds: ['src-upsc'],
  detailUrlPattern: /\/active-examinations\/(?!calendar|archives|previous|syllabus|result|faq)[^/?#]+\/?$/i,
  listingItemFilter: (item) =>
    (/\/active-examinations\/[^/?#]+\/?$/i.test(item.officialUrl) &&
      !UPSC_NON_EXAM_PATH_RE.test(item.officialUrl)) ||
    Boolean(item.officialPdfUrl),
  detailPdfFilter: (pdf) =>
    !/(?:^|[/_.-])(?:hindi|syllabus|answer[\s_-]*key|cut[\s_-]*off|timetable|time[\s_-]*table)(?:$|[/_.-])/i.test(
      `${pdf.label} ${pdf.url.split('/').pop() ?? ''}`
    ),
  maxDetailPages: 8,
  maxPdfsPerDetailPage: 4,
});

export const upscAdapter: SourceAdapter = {
  adapterId: 'upsc-hybrid-rss-html',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'src-upsc',
  async discover(
    source: ScanSourceRecord,
    ctx: AdapterExecutionContext
  ): Promise<AdapterDiscoveryResult> {
    const combined: RawFeedItem[] = [];
    const warnings: string[] = [];
    let blockedReason: 'captcha_detected' | 'auth_required' | null = null;
    let layoutDrift = false;
    let healthIssue: AdapterDiscoveryResult['healthIssue'] = null;
    let detailPagesFetched = 0;
    let rssAttempted = false;
    let rssSucceeded = false;
    let rssPolicySkipped: string | undefined;

    // 1. Official RSS 2.0 feed (if configured)
    if (source.feedUrl && isAllowedOfficialUrl(source.feedUrl, ctx.allowedHostnames)) {
      rssAttempted = true;
      const prep = await ctx.prepareRequest(source.feedUrl);
      if (prep.allowed) {
        try {
          const rssRes = await ctx.fetchText(source.feedUrl);
          if (rssRes.blockedReason) {
            blockedReason = rssRes.blockedReason;
          } else if (rssRes.status >= 400) {
            warnings.push(`UPSC RSS feed returned HTTP ${rssRes.status}.`);
          } else {
            const check = validateFeedXmlContent(rssRes.body, source);
            if (check.ok) {
              rssSucceeded = true;
              combined.push(
                ...parseRssOrAtomFeed(
                  rssRes.body,
                  source.sourceId,
                  rssRes.url || source.feedUrl,
                  ctx.allowedHostnames
                )
              );
            } else {
              layoutDrift = true;
              healthIssue = check.issue;
              warnings.push(check.reason || 'UPSC RSS feed failed XML validation.');
            }
          }
        } catch (err) {
          warnings.push(
            `UPSC RSS fetch failed: ${err instanceof Error ? err.message : 'unknown error'}`
          );
        }
      } else {
        rssPolicySkipped = prep.reason || `Blocked by robots.txt for ${source.feedUrl}`;
        warnings.push(rssPolicySkipped);
      }
    }

    // 2. Two-hop active-examinations HTML -> detail page -> PDF
    const htmlRes = await upscTwoHop.discover(source, ctx);
    detailPagesFetched += htmlRes.detailPagesFetched;
    warnings.push(...htmlRes.warnings);
    if (!blockedReason && htmlRes.blockedReason) blockedReason = htmlRes.blockedReason;
    combined.push(...htmlRes.items);

    const bothSkippedByPolicy =
      (!rssAttempted || Boolean(rssPolicySkipped)) && Boolean(htmlRes.policySkippedReason);

    if (combined.length === 0 && !blockedReason && !bothSkippedByPolicy) {
      if (htmlRes.layoutDrift) {
        layoutDrift = true;
        healthIssue = htmlRes.healthIssue || 'empty_notice_list';
      } else if (htmlRes.httpErrorStatus && !rssSucceeded) {
        return makeEmptyAdapterResult('upsc-hybrid-rss-html', {
          httpErrorStatus: htmlRes.httpErrorStatus,
          healthIssue: 'http_error',
          warnings,
          detailPagesFetched,
        });
      }
    }

    return makeEmptyAdapterResult('upsc-hybrid-rss-html', {
      items: dedupeItemsByUrl(combined, ctx.maxNoticesPerSource),
      blockedReason,
      policySkippedReason:
        combined.length === 0 && bothSkippedByPolicy
          ? htmlRes.policySkippedReason || rssPolicySkipped
          : undefined,
      layoutDrift,
      healthIssue,
      warnings,
      detailPagesFetched,
    });
  },
};

/**
 * RBI filtered RSS adapter: reads `https://rbi.org.in/notifications_rss.xml`
 * and retains only recruitment/vacancy/corrigendum notices (dropping regulatory circulars).
 */
export const rbiRssAdapter: SourceAdapter = createGenericFeedAdapter('rbi-filtered-rss', {
  itemFilter: isRbiRecruitmentNotice,
  warnOnEmptyList: false, // Regulatory feed may validly have 0 recruitment notices on a given day
});

/**
 * SBI Careers adapter (`https://sbi.bank.in/web/careers/current-openings`):
 * keeps advertisement/corrigendum PDFs while skipping biodata/CTC/result/FAQ PDFs.
 */
export const sbiCareersAdapter: SourceAdapter = createGenericFeedAdapter('sbi-careers-html', {
  itemFilter: isSbiRecruitmentNotice,
});

/**
 * India Post GDS adapter (`https://indiapostgdsonline.gov.in`):
 * focuses on recruitment notifications & corrigenda while skipping standalone annexures/merit lists.
 */
export const indiaPostAdapter: SourceAdapter = createGenericFeedAdapter('indiapost-gds-html', {
  itemFilter: isIndiaPostRecruitmentNotice,
});

/**
 * Two-hop official portal adapters verified HTTP 200 on 2026-12-22.
 */
export const isroAdapter = createTwoHopHtmlAdapter({
  adapterId: 'isro-two-hop',
  sourceIds: ['src-isro'],
  detailUrlPattern:
    /(?:Recruitment|ICRB|URSC|VSSC|SHAR|NRSC|NESAC|DOS|LPSC|IPRC|SAC)[^/?#]*\.html$/i,
  listingItemFilter: (item) =>
    !/policy|about|archive|faq|result|answerkey/i.test(`${item.title} ${item.officialUrl}`) &&
    (Boolean(item.officialPdfUrl) ||
      /(?:Recruitment|ICRB|URSC|VSSC|SHAR|NRSC|NESAC|DOS|LPSC|IPRC|SAC)[^/?#]*\.html$/i.test(
        item.officialUrl
      )),
  detailPdfFilter: (pdf) =>
    !/(?:^|[/_.-])(?:answer[\s_-]*key|shortlist|result|syllabus|instructions|guidelines|hindi)(?:$|[/_.-])/i.test(
      `${pdf.label} ${pdf.url.split('/').pop() ?? ''}`
    ),
  maxDetailPages: 8,
  maxPdfsPerDetailPage: 20, // ICRB_Recruitment13.html hosts 16 official PDFs
});

export const ibpsAdapter = createTwoHopHtmlAdapter({
  adapterId: 'ibps-two-hop',
  sourceIds: ['src-ibps'],
  detailUrlPattern: /\/index\.php\/(?!recruitment\/?$|faq|about|contact|mock)(?:crp|common-recruitment|recruitment-|so-|po-|clerk-|rrb-)[^/?#]*/i,
  listingItemFilter: (item) =>
    !/\/index\.php\/recruitment\/?$|faq|mock[\s-]*test|about|contact|calendar/i.test(
      `${item.title} ${item.officialUrl}`
    ) &&
    (Boolean(item.officialPdfUrl) ||
      /\b(?:crp|po|clerk|so|rrb|specialist|recruitment|advt|corrigend|notification)\b/i.test(
        `${item.title} ${item.officialUrl}`
      )),
  maxDetailPages: 6,
  maxPdfsPerDetailPage: 6,
});

export const uppscAdapter = createTwoHopHtmlAdapter({
  adapterId: 'uppsc-two-hop',
  sourceIds: ['src-uppsc'],
  detailUrlPattern: /View_Advertisement\.aspx\?ID=/i,
  allowDetailHrefPattern: /View_Advertisement\.aspx\?ID=/i,
  listingItemFilter: (item) =>
    Boolean(item.officialPdfUrl) || /View_Advertisement\.aspx\?ID=/i.test(item.officialUrl),
  maxDetailPages: 8,
  maxPdfsPerDetailPage: 4,
});

export const keralaPscAdapter = createTwoHopHtmlAdapter({
  adapterId: 'keralapsc-two-hop',
  sourceIds: ['src-keralapsc'],
  detailUrlPattern: /\/(?:category-no|notifications\/(?!page\b|archive\b)[^/?#]+)/i,
  listingItemFilter: (item) =>
    !/\/notifications\/?$|\/notifications\?page=|\/archive|\/faq/i.test(item.officialUrl) &&
    (Boolean(item.officialPdfUrl) ||
      /\b(?:category\s*no|notification|advt|recruitment|corrigend|vacanc)\b/i.test(
        `${item.title} ${item.officialUrl}`
      )),
  maxDetailPages: 8,
  maxPdfsPerDetailPage: 6,
});

export const csirAdapter = createTwoHopHtmlAdapter({
  adapterId: 'csir-two-hop',
  sourceIds: ['src-csir'],
  detailUrlPattern: /\/(?:en\/)?(?:career-opportunities\/[^/?#]+|(?:recruitment|advt|vacancy)[^/?#]*)/i,
  listingItemFilter: (item) =>
    !/\/(?:en\/)?career-opportunities\/?$|\/about|\/faq|\/contact/i.test(item.officialUrl) &&
    (Boolean(item.officialPdfUrl) ||
      /\b(?:advt|recruit|scientist|technical|officer|assistant|vacanc|corrigend|notification)\b/i.test(
        item.title
      )),
  maxDetailPages: 6,
  maxPdfsPerDetailPage: 6,
});

export const icarAdapter = createTwoHopHtmlAdapter({
  adapterId: 'icar-two-hop',
  sourceIds: ['src-icar'],
  detailUrlPattern: /\/(?:vacancies\/[^/?#]+|recruitment\/[^/?#]+|node\/\d+)/i,
  listingItemFilter: (item) =>
    !/\/vacancies\/?$|\/news|\/press|\/events|\/about/i.test(item.officialUrl) &&
    (Boolean(item.officialPdfUrl) ||
      (/\b(?:advt|recruit|vacanc|scientist|technical|officer|assistant|young\s+professional|corrigend|notification)\b/i.test(
        item.title
      ) &&
        !/\b(?:workshop|webinar|conference|press\s+release|inaugurat|award|celebrat)\b/i.test(item.title))),
  maxDetailPages: 6,
  maxPdfsPerDetailPage: 6,
});
