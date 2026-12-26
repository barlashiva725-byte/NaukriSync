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
  isLegitimateEmptyNoticePage,
  makeEmptyAdapterResult,
  validateFeedXmlContent,
  validatePortalHtmlContent,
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

const SBI_NON_NOTICE_TOKEN_RE =
  /\b(?:biodata|bio\s*data|ctc\s+negotiation|interview\s+form|interview\s+schedule|int\s+sch|call\s+letter|mark\s*sheet|information\s+handout|handout|final\s+results?|written\s+results?|results?|shortlist(?:ed)?|provisionally\s+selected|selection\s+list|merit\s+list|wait\s*list|faqs?|press\s+release|fee\s+receipt|instruction(?:s)?\s+manual|pre\s+examination\s+training|study\s*mat(?:erial)?|acquaint\s+yourself|booklet|admit\s+card)\b/i;

const SBI_GENERIC_NON_PDF_LABEL_RE =
  /^\s*(?:recruitment\s+results?(?:\s*&\s*archive)?|corrigend(?:um|a)(?:\s*\([^)]*\))*|archive|results?|download|view\s+all|click\s+here)\s*$/i;

export function isSbiRecruitmentNotice(item: RawFeedItem): boolean {
  const urlPath = (() => {
    try {
      return decodeURIComponent(new URL(item.officialPdfUrl || item.officialUrl).pathname);
    } catch {
      return item.officialPdfUrl || item.officialUrl;
    }
  })();
  // Extract PDF filename even in Liferay paths like /documents/.../file.pdf/<uuid>
  const pdfSegmentMatch = /([^/]+\.pdf)(?:$|\/)/i.exec(urlPath);
  const fileName = pdfSegmentMatch ? pdfSegmentMatch[1] : (urlPath.split('/').pop() ?? '');
  const normalizedFileName = fileName.replace(/[_.+\-]+/g, ' ');
  const normalizedTitle = (item.title ?? '').replace(/\s+/g, ' ').trim();

  // Reject standalone non-notice files by normalized filename (handles JA_2026_RESULT, SCO_30_INT_SCH, etc.)
  if (SBI_NON_NOTICE_TOKEN_RE.test(normalizedFileName)) return false;

  // Reject generic archive/result labels or titles indicating post-application procedural docs
  if (SBI_NON_NOTICE_TOKEN_RE.test(normalizedTitle) && !/\b(?:advt|advertisement|detailed\s+advt|corrigend)\b/i.test(normalizedFileName)) {
    return false;
  }
  if (!item.officialPdfUrl && SBI_GENERIC_NON_PDF_LABEL_RE.test(normalizedTitle)) {
    return false;
  }

  // Require positive recruitment intent (underscores normalized so Detailed_Advt_Eng.pdf matches!)
  return SBI_POSITIVE_NOTICE_RE.test(`${normalizedTitle} ${normalizedFileName}`);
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
 * Matches standalone post-application procedural documents (interview schedules,
 * selection panels, results, admit cards, answer keys, merit lists, guidelines)
 * that must NOT be treated as new recruitment advertisements.
 *
 * Intentionally avoids rejecting unfamiliar words or genuine recruitment
 * advertisements that merely describe "interview" inside their selection process.
 */
const POST_APP_FILENAME_RE =
  /(?:^|[/_.\s-])(?:(?:schedule|date|venue|notice)[\s_-]*(?:of|for)[\s_-]*(?:the[\s_-]*)?(?:interview|viva|skill[\s_-]*test|typing[\s_-]*test|trade[\s_-]*test|written[\s_-]*test|cbt|dv|document[\s_-]*verification)|(?:interview|viva|skill[\s_-]*test|typing[\s_-]*test|trade[\s_-]*test|dv|document[\s_-]*verification)[\s_-]*(?:schedule|list|call[\s_-]*letter|venue|date|result)|selection[\s_-]*panel|panels?(?:[\s_-]*(?:list|20\d{2}|\d{6,8}|of|for)|$)|selection[\s_-]*list|selected[\s_-]*candidates?|wait[\s_-]*list|waiting[\s_-]*list|merit[\s_-]*list|final[\s_-]*results?|written[\s_-]*results?|results?|shortlist(?:ed)?|admit[\s_-]*cards?|call[\s_-]*letters?|hall[\s_-]*tickets?|answer[\s_-]*keys?|score[\s_-]*cards?|cut[\s_-]*offs?|marks(?:[\s_-]*list|[\s_-]*sheet)?|ta[\s_-]*form|ta[\s_-]*claim|bio[\s_-]*data|attestation[\s_-]*form|declaration(?:[\s_-]*form)?|undertaking|proforma|syllabus|instructions|guidelines|hindi)(?:$|[/_.\s-])/i;

const POST_APP_LABEL_RE =
  /^\s*(?:download\s+|view\s+)?(?:schedule\s+of\s+(?:the\s+)?(?:interview|viva|skill\s+test|typing\s+test|trade\s+test|written\s+test|cbt|document\s+verification|dv)|interview\s+(?:schedule|call\s+letter|date|venue|list|result)|(?:final\s+|provisional\s+|revised\s+)?selection\s+panel|(?:provisionally\s+)?(?:selected|shortlisted)\s+(?:panel|list|candidates?)|panel\s+(?:list|of\s+candidates|announcement|for\s+the\s+post|drawn)|selection\s+list|waiting\s+list|waitlist|merit\s+list|(?:final\s+|written\s+|cbt\s+|tier[\s-]*\w+\s+)?results?\b|shortlist(?:ed)?\b|admit\s+card|call\s+letter|hall\s+ticket|answer\s+key|score\s+card|cut[\s-]*off|marks(?:\s+list|\s+sheet)?\b|ta\s+(?:claim|form)\b|bio[\s-]*data|attestation\s+form|declaration\s+form|documents?\s+to\s+be\s+submitted|document\s+verification\s+schedule|dv\s+schedule|syllabus|instructions|guidelines|hindi\s+version)\b/i;

const GENUINE_ADVT_PROTECT_RE =
  /\b(?:advt\.?|advertisement|recruitment\s+(?:notice|notification|advt)|detailed\s+(?:notification|advertisement)|corrigend(?:um|a)|addend(?:um|a)|amendment|errata|extension\s+of\s+last\s+date)\b/i;

const MID_TITLE_POST_APP_RE =
  /\b(?:download\s+(?:skill\s+test\s+|written\s+test\s+|cbt\s+)?admit\s+card|admit\s+card\s+for\s+(?:shortlisted|written|cbt|skill|interview)|response\s+sheets?\s+for\s+(?:the\s+)?(?:cbt|written|exam)|redressal\s+of\s+objections?|skill\s+test\s+admit\s+card|list\s+of\s+provisionally\s+selected\s+candidates|is\s+scheduled\s+on\s+\d{1,2}\s*(?:st|nd|rd|th)?\s+[a-z]+\s+20\d{2})\b/i;

export function isNonRecruitmentDocumentLabel(labelOrFilename: string): boolean {
  const cleaned = (labelOrFilename ?? '').trim();
  if (!cleaned) return false;
  if (POST_APP_LABEL_RE.test(cleaned)) return true;
  if (MID_TITLE_POST_APP_RE.test(cleaned) && !/\b(?:corrigend(?:um|a)|extension\s+of\s+last\s+date|invites?\s+online)\b/i.test(cleaned)) {
    return true;
  }
  if (POST_APP_FILENAME_RE.test(cleaned) && !GENUINE_ADVT_PROTECT_RE.test(cleaned)) {
    return true;
  }
  return false;
}

export function isIsroRecruitmentPdf(pdf: { url: string; label: string }): boolean {
  const fileName = (() => {
    try {
      const path = decodeURIComponent(new URL(pdf.url).pathname);
      return path.split('/').pop() ?? '';
    } catch {
      return pdf.url.split('/').pop() ?? '';
    }
  })();
  const label = (pdf.label ?? '').trim();

  // Standalone procedural filenames (e.g. Panel_21122026.pdf, Schedule_of_Interview_17112026.pdf,
  // Bio_Data_Updated_17112026.pdf, result_group_iii.pdf) are rejected even if the page mentions "Recruitment".
  if (POST_APP_FILENAME_RE.test(fileName)) return false;

  // Reject labels that clearly start as post-application procedural documents.
  if (POST_APP_LABEL_RE.test(label)) return false;

  // Explicit check for compound labels while sparing genuine ads/corrigenda mentioning "interview" in criteria.
  if (
    /\b(?:schedule\s+of\s+interview|interview\s+schedule|selection\s+panel|panel\s+for\s+the\s+post|final\s+selection\s+list|provisionally\s+selected|admit\s+card|hall\s+ticket|call\s+letter|answer\s+key|merit\s+list|wait[\s-]*list|written\s+test\s+result|final\s+result|bio[\s-]*data\s+form)\b/i.test(
      label
    ) &&
    !GENUINE_ADVT_PROTECT_RE.test(label)
  ) {
    return false;
  }

  // Never reject unfamiliar genuine recruitment titles when they aren't procedural docs.
  return true;
}

/** Shared official PDF filter reused by two-hop portal adapters (ISRO, CSIR, etc.). */
export const isRecruitmentNoticePdf = isIsroRecruitmentPdf;

/**
 * Two-hop official portal adapters verified HTTP 200 on 2026-12-22.
 */
export const isroAdapter = createTwoHopHtmlAdapter({
  adapterId: 'isro-two-hop',
  sourceIds: ['src-isro'],
  detailUrlPattern:
    /(?:Recruitment|ICRB|URSC|VSSC|SHAR|NRSC|NESAC|DOS|LPSC|IPRC|SAC)[^/?#]*\.html$/i,
  listingItemFilter: (item) =>
    !/policy|about|archive|faq|result|answerkey|selection\s+panel|panel\s+for\s+the\s+post|schedule\s+of\s+interview|interview\s+schedule|bio[\s_-]*data/i.test(
      `${item.title} ${item.officialUrl}`
    ) &&
    (Boolean(item.officialPdfUrl) ||
      /(?:Recruitment|ICRB|URSC|VSSC|SHAR|NRSC|NESAC|DOS|LPSC|IPRC|SAC)[^/?#]*\.html$/i.test(
        item.officialUrl
      )),
  detailPdfFilter: isIsroRecruitmentPdf,
  maxDetailPages: 8,
  maxPdfsPerDetailPage: 20, // ICRB_Recruitment13.html hosts 16 official PDFs
});

/**
 * Verified official IBPS CRP entry points on the already-allowlisted hostname `www.ibps.in`
 * (discovered in the 2026-12-24 Phase 4.13 live read-only audit; `/index.php/recruitment/`
 * is only a summary page, whereas `/index.php/crp-updates/` lists active CRP notifications
 * and links directly to PO/MT, Specialist Officer, CSA/Clerk, and RRB tracks).
 */
export const IBPS_CRP_UPDATES_URL = 'https://www.ibps.in/index.php/crp-updates/';
export const IBPS_CRP_SECTION_URLS: readonly string[] = [
  'https://www.ibps.in/index.php/regional-rural-bank/',
  'https://www.ibps.in/index.php/clerical-cadre/',
  'https://www.ibps.in/index.php/management-trainees/',
  'https://www.ibps.in/index.php/specialist-officers/',
];

const IBPS_DETAIL_SLUG_RE =
  /\/index\.php\/(?!recruitment\/?$|home\/?$|faq|about|contact|mock|crp-updates\/?$|policies|tenders|careers|gallery|academics|services)(?:crp|common-recruitment|recruitment-|management-trainees-|specialist-officers-|clerical-cadre-|regional-rural-bank-|so-|po-|clerk-|rrb-)[^/?#]*/i;

const IBPS_NON_RECRUITMENT_RE =
  /\b(?:tender|license|renewal|faq|mock[\s-]*test|score\s*card|scores?\s+of\s+online|view\s+your\s+scores?|result|combined\s+result|provisional\s+allotment|response\s+sheet|archive|annual\s+report|rti|grievance|privacy\s+policy|disclaimer|sitemap|client\s+list)\b/i;

const IBPS_POST_EXAM_SCORE_RE =
  /\b(?:scores?\s+of\s+online\s+(?:preliminary|main|single|cwe)|view\s+your\s+scores?|online\s+(?:preliminary|main)\s+exam(?:ination)?\s+result|provisional\s+allotment\s+(?:under|list)|combined\s+result\s+for)\b/i;

const IBPS_DATED_ENTRY_RE = /\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+(?:20)?\d{2}\b/gi;

/**
 * Splits concatenated multi-entry IBPS anchor labels joined by em-dash/pipe
 * (e.g. `"23 Dec 26 Scores of Online ... — 29 Sep 2026 Corrigendum ..."`).
 * Returns the segment matching the PDF filename/cycle when unambiguous, or the
 * first segment if distinct dated items are jammed together, avoiding cross-notice
 * title pollution.
 */
export function sanitizeIbpsConcatenatedTitle(
  rawTitle: string,
  pdfUrl?: string
): { title: string; wasConcatenated: boolean; segments: string[] } {
  const cleaned = (rawTitle ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return { title: '', wasConcatenated: false, segments: [] };
  const dateMatches = cleaned.match(IBPS_DATED_ENTRY_RE) ?? [];
  const rawSegments = cleaned.split(/\s+[—–|]\s+/).map((s) => s.trim()).filter((s) => s.length >= 6);
  if (rawSegments.length < 2 || dateMatches.length < 2) {
    return { title: cleaned, wasConcatenated: false, segments: [cleaned] };
  }

  // Prefer the segment whose CRP cycle token matches the PDF filename when available
  if (pdfUrl) {
    const fileLower = decodeURIComponent(pdfUrl).toLowerCase();
    const pdfTokens = fileLower
      .split(/[/_.\-]+/)
      .filter((t) => t.length >= 3 && /^(?:csa|po|mt|clerk|clerks|spl|rrb|rrbs|corrigend|vacanc|addend|xv|xvi|xiv|xiii)$/.test(t));
    if (pdfTokens.length > 0) {
      let bestSeg = '';
      let bestScore = 0;
      for (const seg of rawSegments) {
        const segLower = seg.toLowerCase();
        const score = pdfTokens.reduce((acc, tok) => acc + (segLower.includes(tok) ? 1 : 0), 0);
        if (score > bestScore) {
          bestScore = score;
          bestSeg = seg;
        }
      }
      if (bestScore >= 2 && bestSeg) {
        return { title: bestSeg, wasConcatenated: true, segments: rawSegments };
      }
    }
  }

  return { title: rawSegments[0], wasConcatenated: true, segments: rawSegments };
}

const IBPS_CAUTION_RE =
  /\b(?:caution\s+notice|trade\s*mark\s+caution|proprietary\s+rights|misuse\s+of\s+ibps|fake\s+(?:website|offer|call\s*letter|recruitment|job|appointment|email|sms)|beware\s+of|scam|impersonat(?:e|ion|ing)|fraudulent|unauthori[sz]ed\s+(?:use|website|agency|agencies|person|persons))\b/i;

const IBPS_NAV_TOKENS_RE =
  /\b(?:overview|careers|tenders|highlights|academics|gallery|services|about\s+us|contact\s+us|mock\s+test|client\s+list|privacy\s+policy|vision\s*&?\s*mission)\b/gi;

const IBPS_VACANCY_ANNEXURE_RE =
  /\bannexure[\s\-_]*[a-z0-9ivx]*\b.{0,60}\b(?:vacanc|bank[\s_-]*wise|state[\s_-]*wise|region[\s_-]*wise|category[\s_-]*wise|post[\s_-]*wise|indicative|tentative)|\b(?:vacanc|bank[\s_-]*wise|state[\s_-]*wise|region[\s_-]*wise|category[\s_-]*wise|post[\s_-]*wise)\b.{0,60}\bannexure/i;

const IBPS_NON_VACANCY_ANNEXURE_RE =
  /\b(?:proforma|certificate|undertaking|declaration|scribe|disability\s+form|specimen|syllabus|exam(?:ination)?\s+cent(?:re|er)|venue|biometric|guidelines?\s+for\s+scanning|format\s+of)\b/i;

export type IbpsListingClass =
  | 'recruitment_parent'
  | 'corrigendum_or_update'
  | 'vacancy_annexure'
  | 'excluded_caution'
  | 'excluded_nav'
  | 'excluded_non_recruitment';

/**
 * Detects IBPS caution/trademark notices and mega-menu/navigation bar anchor leaks
 * observed during live Phase 4.12–4.15 read-only audits.
 */
export function isIbpsCautionOrNavNotice(item: Pick<RawFeedItem, 'title' | 'officialUrl' | 'officialPdfUrl' | 'summaryText'>): boolean {
  const title = (item.title ?? '').trim();
  const urlAndPdf = `${item.officialUrl ?? ''} ${item.officialPdfUrl ?? ''}`;
  const titleAndUrls = `${title} ${urlAndPdf}`;

  if (IBPS_CAUTION_RE.test(titleAndUrls)) return true;
  if (/-->/.test(title)) return true;

  const crpLabelCount = (title.match(/\bCRP\s*[-–]\s*(?:RRBs?|CLERKS?|CSA|PO|MT|SPL|SO)/gi) ?? []).length;
  if (crpLabelCount >= 3) return true;

  const navMatches = title.match(IBPS_NAV_TOKENS_RE) ?? [];
  const distinctNavTokens = new Set(navMatches.map((t) => t.toLowerCase().replace(/\s+/g, ' ')));
  if (distinctNavTokens.size >= 2) return true;
  if (title.length > 240 && distinctNavTokens.size >= 1) return true;

  // Bare single-word nav/info anchors without a recruitment PDF
  if (
    !item.officialPdfUrl &&
    /^(?:overview|careers|tenders|highlights|academics|gallery|services|about|contact|home|faq|updates?|archive|notices?)$/i.test(title)
  ) {
    return true;
  }
  return false;
}

/**
 * Classifies an IBPS listing item so genuine CRP parent advertisements, corrigenda/updates,
 * and vacancy annexures are retained while caution notices, nav leaks, and generic pages are excluded.
 */
export function classifyIbpsListingItem(
  item: Pick<RawFeedItem, 'title' | 'officialUrl' | 'officialPdfUrl' | 'summaryText'>
): IbpsListingClass {
  const sanitized = sanitizeIbpsConcatenatedTitle(item.title ?? '', item.officialPdfUrl);
  const title = sanitized.title;
  const urlAndPdf = `${item.officialUrl ?? ''} ${item.officialPdfUrl ?? ''}`;
  const combined = `${title} ${urlAndPdf}`;

  if (IBPS_CAUTION_RE.test(combined)) return 'excluded_caution';
  if (isIbpsCautionOrNavNotice({ ...item, title })) return 'excluded_nav';
  if (IBPS_POST_EXAM_SCORE_RE.test(combined)) return 'excluded_non_recruitment';

  if (
    /\/index\.php\/(?:recruitment|home|crp-updates|about|contact|calendar|tenders|policies|gallery|academics|careers|services)\/?$/i.test(
      item.officialUrl
    )
  ) {
    return 'excluded_non_recruitment';
  }

  const isExplicitAnnexure = /\bannexure\b/i.test(combined);
  if (isExplicitAnnexure) {
    if (IBPS_VACANCY_ANNEXURE_RE.test(combined) && !IBPS_NON_VACANCY_ANNEXURE_RE.test(combined)) {
      return 'vacancy_annexure';
    }
    if (!/\b(?:corrigend|addend|amendment|detailed[\s_-]*notification|advt)\b/i.test(combined)) {
      return 'excluded_non_recruitment';
    }
  }

  const isRecruitmentCore =
    /\b(?:corrigend|addend|amendment|detailed[\s_-]*notification|advt\.?|extension|revised\s+(?:notification|advt|vacanc)|clarification\s+for\s+pwd)\b/i.test(
      combined
    );

  if (IBPS_NON_RECRUITMENT_RE.test(combined) && !isRecruitmentCore) {
    return 'excluded_non_recruitment';
  }

  if (/\b(?:corrigend|addend|amendment|extension|revised|clarification|pwd|date\s+extended)\b/i.test(combined)) {
    return 'corrigendum_or_update';
  }

  if (
    IBPS_DETAIL_SLUG_RE.test(item.officialUrl) ||
    /\b(?:detailed[\s_-]*notification|common\s+recruitment\s+process|crp[\s\-_]*(?:po|mt|clerk|csa|spl|so|rrb)|management[\s_-]*trainees|specialist[\s_-]*officers|clerical[\s_-]*cadre|regional[\s_-]*rural[\s_-]*bank|recruitment\s+of|notification\s+for|advt\.?)\b/i.test(
      combined
    )
  ) {
    return 'recruitment_parent';
  }

  return 'excluded_non_recruitment';
}

/**
 * Detail-page priority rank so parent CRP advertisements are fetched BEFORE
 * corrigenda/updates and supplementary vacancy annexures within a single bounded budget.
 */
export function getIbpsDetailPriority(item: RawFeedItem): number {
  const cls = classifyIbpsListingItem(item);
  if (cls === 'recruitment_parent') {
    return /detailed[\s_-]*notification|common[\s_-]*recruitment/i.test(`${item.title} ${item.officialUrl}`) ? 0 : 1;
  }
  if (cls === 'corrigendum_or_update') return 2;
  if (cls === 'vacancy_annexure') return 3;
  return 4;
}

function isIbpsDetailPdfAllowed(pdf: { url: string; label: string }): boolean {
  const sanitizedLabel = sanitizeIbpsConcatenatedTitle(pdf.label, pdf.url).title;
  const combined = `${sanitizedLabel} ${pdf.url}`;
  if (IBPS_CAUTION_RE.test(combined)) return false;
  if (IBPS_POST_EXAM_SCORE_RE.test(combined)) return false;
  if (/\b(?:tender|red\s*hat|license|renewal)\b/i.test(combined)) return false;
  if (/\bannexure\b/i.test(combined)) {
    return IBPS_VACANCY_ANNEXURE_RE.test(combined) && !IBPS_NON_VACANCY_ANNEXURE_RE.test(combined);
  }
  return isRecruitmentNoticePdf({ url: pdf.url, label: sanitizedLabel });
}

function createIbpsTwoHop(
  maxDetailPages: number,
  excludeUrls?: ReadonlySet<string>
): SourceAdapter {
  return createTwoHopHtmlAdapter({
    adapterId: 'ibps-two-hop',
    sourceIds: ['src-ibps'],
    detailUrlPattern: IBPS_DETAIL_SLUG_RE,
    listingItemFilter: (item) => {
      if (excludeUrls && excludeUrls.has(item.officialUrl.toLowerCase().replace(/\/+$/, ''))) {
        return false;
      }
      const cls = classifyIbpsListingItem(item);
      return cls === 'recruitment_parent' || cls === 'corrigendum_or_update' || cls === 'vacancy_annexure';
    },
    prioritizeDetailItem: getIbpsDetailPriority,
    detailPdfFilter: isIbpsDetailPdfAllowed,
    maxDetailPages,
    maxPdfsPerDetailPage: 6,
  });
}

function normUrlKey(url: string): string {
  return (url ?? '').trim().toLowerCase().replace(/\/+$/, '');
}

export const ibpsAdapter: SourceAdapter = {
  adapterId: 'ibps-two-hop',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'src-ibps',
  async discover(
    source: ScanSourceRecord,
    ctx: AdapterExecutionContext
  ): Promise<AdapterDiscoveryResult> {
    const totalDetailBudget = Math.max(0, Math.min(ctx.maxDetailPagesPerRun, 6));
    const isDefaultRecruitmentEntry = /\/index\.php\/recruitment\/?$/i.test(source.officialRecruitmentPage);
    const shouldCheckCrpHub =
      isDefaultRecruitmentEntry && isAllowedOfficialUrl(IBPS_CRP_UPDATES_URL, ctx.allowedHostnames);

    if (!shouldCheckCrpHub) {
      return createIbpsTwoHop(totalDetailBudget).discover(source, ctx);
    }

    // Single shared bounded detail-page budget: prioritize /index.php/crp-updates/ (active CRP hub) FIRST,
    // then spend only the remaining budget on /index.php/recruitment/ excluding already-seen URLs.
    const crpHub = await createIbpsTwoHop(totalDetailBudget).discover(
      { ...source, officialRecruitmentPage: IBPS_CRP_UPDATES_URL },
      ctx
    );

    const seenUrls = new Set<string>();
    for (const item of crpHub.items) {
      if (item.officialUrl) seenUrls.add(normUrlKey(item.officialUrl));
      if (item.officialPdfUrl) seenUrls.add(normUrlKey(item.officialPdfUrl));
    }

    const remainingBudget = Math.max(0, totalDetailBudget - crpHub.detailPagesFetched);
    const secondary = await createIbpsTwoHop(remainingBudget, seenUrls).discover(
      source,
      { ...ctx, maxDetailPagesPerRun: remainingBudget }
    );

    const combined = dedupeItemsByUrl([...crpHub.items, ...secondary.items], ctx.maxNoticesPerSource);
    const deferredDetailUrls = Array.from(
      new Set([...(crpHub.deferredDetailUrls ?? []), ...(secondary.deferredDetailUrls ?? [])])
    );
    const succeededDetailUrls = Array.from(
      new Set([...(crpHub.succeededDetailUrls ?? []), ...(secondary.succeededDetailUrls ?? [])])
    );
    const transientFailedDetailUrls = [
      ...(crpHub.transientFailedDetailUrls ?? []),
      ...(secondary.transientFailedDetailUrls ?? []),
    ];
    const permanentFailedDetailUrls = [
      ...(crpHub.permanentFailedDetailUrls ?? []),
      ...(secondary.permanentFailedDetailUrls ?? []),
    ];

    return makeEmptyAdapterResult('ibps-two-hop', {
      items: combined,
      blockedReason: crpHub.blockedReason || secondary.blockedReason,
      policySkippedReason: combined.length === 0 ? (crpHub.policySkippedReason || secondary.policySkippedReason) : undefined,
      layoutDrift: combined.length === 0 && crpHub.layoutDrift && secondary.layoutDrift,
      healthIssue: combined.length === 0 ? (crpHub.healthIssue || secondary.healthIssue) : null,
      warnings: [...crpHub.warnings, ...secondary.warnings],
      detailPagesFetched: crpHub.detailPagesFetched + secondary.detailPagesFetched,
      ...(deferredDetailUrls.length > 0 ? { deferredDetailUrls } : {}),
      ...(succeededDetailUrls.length > 0 ? { succeededDetailUrls } : {}),
      ...(transientFailedDetailUrls.length > 0 ? { transientFailedDetailUrls } : {}),
      ...(permanentFailedDetailUrls.length > 0 ? { permanentFailedDetailUrls } : {}),
    });
  },
};

function decodeHtmlSimple(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDmyToIsoStrict(raw: string): string | undefined {
  const m = /\b(\d{1,2})[/.-](\d{1,2})[/.-](20\d{2})\b/.exec(raw);
  if (!m) return undefined;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return undefined;
  }
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Deterministically parses server-rendered UPPSC `GridView1` rows from
 * `https://uppsc.up.nic.in/CandidatePages/Notifications.aspx`.
 * Keeps `officialPdfUrl: ''` when `View_Advertisement.aspx?ID=...` redirects to `/default.aspx`
 * (never bypasses session/auth; records stay `Pending Verification`).
 */
export function parseUppscNotificationRows(
  html: string,
  baseUrl: string,
  allowedHostnames: ReadonlySet<string>
): RawFeedItem[] {
  const items: RawFeedItem[] = [];
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(html)) !== null) {
    const rowHtml = rowMatch[1];
    if (!/Lbl_Exam_Name|Lbl_Adv_number/i.test(rowHtml)) continue;

    const extractSpan = (idSuffix: string): string => {
      const re = new RegExp(`<span\\b[^>]*id=["'][^"']*${idSuffix}["'][^>]*>([\\s\\S]*?)<\\/span>`, 'i');
      const m = re.exec(rowHtml);
      return m ? decodeHtmlSimple(m[1]) : '';
    };

    const examName = extractSpan('Lbl_Exam_Name');
    const advtNumber = extractSpan('Lbl_Adv_number');
    const advtDate = parseDmyToIsoStrict(extractSpan('Lbl_adv_date'));
    const startDate = parseDmyToIsoStrict(extractSpan('Lbl_Gazette_Date'));
    const lastDate = parseDmyToIsoStrict(extractSpan('Lbl_ApplicationFormRegistration_LastDate'));
    if (!examName || examName.length < 5) continue;

    const linkMatch = /href=["']([^"']*View_Advertisement\.aspx\?[^"']+)["']/i.exec(rowHtml);
    let officialUrl = baseUrl;
    if (linkMatch) {
      try {
        const resolved = new URL(linkMatch[1].replace(/&amp;/gi, '&'), baseUrl).toString();
        if (isAllowedOfficialUrl(resolved, allowedHostnames)) officialUrl = resolved;
      } catch {
        // Keep baseUrl on malformed href
      }
    }

    const summaryParts = [
      examName,
      advtNumber ? `Advt. No. ${advtNumber}` : '',
      startDate ? `Application Start Date: ${startDate}` : '',
      lastDate ? `Application Last Date: ${lastDate}` : '',
    ].filter(Boolean);

    items.push({
      sourceId: 'src-uppsc',
      title: examName.slice(0, 220),
      officialUrl,
      officialPdfUrl: '',
      publicationDate: advtDate,
      advtNumberHint: advtNumber || undefined,
      summaryText: summaryParts.join(' | '),
      rawContent: summaryParts.join('\n'),
      structuredPayload: {
        advtNumber: advtNumber || undefined,
        publicationDate: advtDate,
        applicationStartDate: startDate,
        applicationEndDate: lastDate,
      },
      extractionSource: 'permitted_html',
    });
  }
  return items;
}

const uppscTwoHop = createTwoHopHtmlAdapter({
  adapterId: 'uppsc-two-hop',
  sourceIds: ['src-uppsc'],
  detailUrlPattern: /View_Advertisement\.aspx\?ID=/i,
  allowDetailHrefPattern: /View_Advertisement\.aspx\?ID=/i,
  listingItemFilter: (item) =>
    Boolean(item.officialPdfUrl) || /View_Advertisement\.aspx\?ID=/i.test(item.officialUrl),
  detailPdfFilter: isRecruitmentNoticePdf,
  maxDetailPages: 8,
  maxPdfsPerDetailPage: 4,
});

export const uppscAdapter: SourceAdapter = {
  adapterId: 'uppsc-two-hop',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'src-uppsc',
  async discover(
    source: ScanSourceRecord,
    ctx: AdapterExecutionContext
  ): Promise<AdapterDiscoveryResult> {
    const targetUrl = source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
      return makeEmptyAdapterResult('uppsc-two-hop', {
        policySkippedReason: `Source URL rejected by exact per-source domain allowlist: ${targetUrl}`,
      });
    }
    const prep = await ctx.prepareRequest(targetUrl);
    if (!prep.allowed) {
      return makeEmptyAdapterResult('uppsc-two-hop', {
        policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
      });
    }
    const listingRes = await ctx.fetchText(targetUrl);
    if (listingRes.blockedReason) {
      return makeEmptyAdapterResult('uppsc-two-hop', { blockedReason: listingRes.blockedReason });
    }
    if (listingRes.status >= 400) {
      return makeEmptyAdapterResult('uppsc-two-hop', {
        httpErrorStatus: listingRes.status,
        healthIssue: 'http_error',
        warnings: [`UPPSC listing returned HTTP ${listingRes.status}.`],
      });
    }
    const contentCheck = validatePortalHtmlContent(listingRes.body, source);
    if (!contentCheck.ok) {
      return makeEmptyAdapterResult('uppsc-two-hop', {
        layoutDrift: true,
        healthIssue: contentCheck.issue,
        warnings: contentCheck.reason ? [contentCheck.reason] : [],
      });
    }

    const rowItems = parseUppscNotificationRows(
      listingRes.body,
      listingRes.url || targetUrl,
      ctx.allowedHostnames
    );
    if (rowItems.length > 0) {
      const warnings: string[] = [];
      let detailPagesFetched = 0;
      const cap = Math.min(4, ctx.maxDetailPagesPerRun);
      for (const item of rowItems) {
        if (!/View_Advertisement\.aspx\?ID=/i.test(item.officialUrl) || detailPagesFetched >= cap) continue;
        const dPrep = await ctx.prepareRequest(item.officialUrl);
        if (!dPrep.allowed) {
          warnings.push(`Skipped UPPSC detail page due to robots.txt/policy: ${item.officialUrl}`);
          continue;
        }
        detailPagesFetched++;
        try {
          const dRes = await ctx.fetchText(item.officialUrl);
          if (dRes.url && /\/default\.aspx/i.test(dRes.url)) {
            warnings.push(`UPPSC detail link redirected to homepage (/default.aspx); PDF unavailable without session: ${item.officialUrl}`);
            continue;
          }
          if (dRes.status >= 300 && dRes.status < 400) {
            warnings.push(`UPPSC detail link returned HTTP ${dRes.status} redirect; keeping row metadata pending verification.`);
            continue;
          }
          if (dRes.status >= 400 || dRes.blockedReason) {
            warnings.push(`UPPSC detail link unavailable (HTTP ${dRes.status}${dRes.blockedReason ? ` / ${dRes.blockedReason}` : ''}).`);
            continue;
          }
          const pdfMatches = Array.from(dRes.body.matchAll(/href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/gi));
          for (const pm of pdfMatches) {
            try {
              const resolvedPdf = new URL(pm[1].replace(/&amp;/gi, '&'), dRes.url || item.officialUrl).toString();
              if (
                isAllowedOfficialUrl(resolvedPdf, ctx.allowedHostnames) &&
                isRecruitmentNoticePdf({ url: resolvedPdf, label: item.title })
              ) {
                item.officialPdfUrl = resolvedPdf;
                break;
              }
            } catch {
              // Skip malformed PDF link
            }
          }
        } catch (err) {
          warnings.push(`UPPSC detail fetch failed: ${err instanceof Error ? err.message : 'unknown error'}`);
        }
      }
      return makeEmptyAdapterResult('uppsc-two-hop', {
        items: rowItems.slice(0, ctx.maxNoticesPerSource),
        warnings,
        detailPagesFetched,
      });
    }

    if (isLegitimateEmptyNoticePage(listingRes.body)) {
      return makeEmptyAdapterResult('uppsc-two-hop', { items: [] });
    }
    return await uppscTwoHop.discover(source, ctx);
  },
};

export const keralaPscAdapter = createTwoHopHtmlAdapter({
  adapterId: 'keralapsc-two-hop',
  sourceIds: ['src-keralapsc'],
  detailUrlPattern: /\/(?:category-no|notifications\/(?!page\b|archive\b)[^/?#]+)/i,
  listingItemFilter: (item) =>
    !/\/notifications\/?$|\/notifications\?page=|\/archive|\/faq|\/result|\/rank[-_ ]?list|\/shortlist|\/interview|\/admit[-_ ]?card|\/hall[-_ ]?ticket/i.test(
      item.officialUrl
    ) &&
    !isNonRecruitmentDocumentLabel(item.title) &&
    (Boolean(item.officialPdfUrl) ||
      /\b(?:category\s*no|notification|advt|recruitment|corrigend|vacanc)\b/i.test(
        `${item.title} ${item.officialUrl}`
      )),
  detailPdfFilter: isRecruitmentNoticePdf,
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
  detailPdfFilter: isRecruitmentNoticePdf,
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
