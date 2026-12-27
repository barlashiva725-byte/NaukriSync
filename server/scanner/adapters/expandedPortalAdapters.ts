/**
 * Expanded Official Portal Adapters (Major Phase 4.12 — Priority Validation)
 *
 * Dedicated, evidence-backed adapters for the 3 priority portals verified live
 * on 2026-12-25 (all HTTP 200 SSR HTML, robots.txt permitted, %PDF- verified):
 *   1. KVS  (`src-kvs`)   — migrated `kvs.gov.in/en/interview-notice/` + tenant-locked
 *                           `cdnbbsr.s3waas.gov.in/s32d2ca7eedf739ef4c3800713ec482e1a/`
 *   2. BARC (`cand-barc`) — `www.barc.gov.in/careers/recruitment.html`
 *   3. SEBI (`cand-sebi`) — `www.sebi.gov.in/sebiweb/about/AboutAction.do?doVacancies=yes`
 *                           (two-hop detail page extracting `<iframe src="...pdf">`!)
 *
 * Safeguards:
 *   - Strict exact-host allowlisting + KVS S3WaaS tenant-path-prefix enforcement.
 *   - Respects `ctx.prepareRequest` (robots.txt + per-host rate limit) on every hop.
 *   - Bounded detail-page and notice caps (`ctx.maxDetailPagesPerRun`, `ctx.maxNoticesPerSource`).
 *   - Distinguishes genuine recruitment ads / extensions / corrigenda / vacancy annexures
 *     from shortlisted lists, select panels, results, marks, call letters, and general docs.
 */

import { isAllowedOfficialUrl } from '../compliance';
import type { RawFeedItem, ScanSourceRecord } from '../scannerConfig';
import {
  isLegitimateEmptyNoticePage,
  makeEmptyAdapterResult,
  validatePortalHtmlContent,
  type AdapterDiscoveryResult,
  type AdapterExecutionContext,
  type SourceAdapter,
} from './types';

export type ExpandedNoticeCategory =
  | 'recruitment_advertisement'
  | 'extension_or_corrigendum'
  | 'vacancy_annexure'
  | 'excluded_post_app'
  | 'excluded_unrelated';

export const KVS_MIGRATED_WEBSITE_URL = 'https://kvs.gov.in';
export const KVS_RECRUITMENT_LISTING_URL = 'https://kvs.gov.in/en/interview-notice/';
export const KVS_S3WAAS_HOST = 'cdnbbsr.s3waas.gov.in';
export const KVS_S3WAAS_TENANT_PREFIX = '/s32d2ca7eedf739ef4c3800713ec482e1a/';

export const BARC_RECRUITMENT_LISTING_URL = 'https://www.barc.gov.in/careers/recruitment.html';
export const SEBI_RECRUITMENT_LISTING_URL =
  'https://www.sebi.gov.in/sebiweb/about/AboutAction.do?doVacancies=yes';

function decodeEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCharCode(code) : ' ';
    });
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

const MONTH_MAP: Readonly<Record<string, string>> = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

function parseDateToIso(raw: string): string | undefined {
  const s = (raw ?? '').trim();
  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = /\b(\d{1,2})[./-](\d{1,2})[./-](20\d{2})\b/.exec(s);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  // DD-Mon-YYYY / DD Mon YYYY
  const dMonY = /\b(\d{1,2})[\s\-]+([A-Za-z]{3,9})[\s,\-]+(20\d{2})\b/.exec(s);
  if (dMonY) {
    const d = Number(dMonY[1]);
    const mStr = MONTH_MAP[dMonY[2].toLowerCase()];
    const y = Number(dMonY[3]);
    if (mStr && d >= 1 && d <= 31) {
      return `${y}-${mStr}-${String(d).padStart(2, '0')}`;
    }
  }
  return undefined;
}

const POST_APP_COMMON_RE =
  /\b(?:shortlisted\s+(?:candidates?|for\s+interview)|select\s+panel|selection\s+panel|second[-\s]*round\s+document\s+verification|document\s+verification|list\s+of\s+(?:selected|shortlisted|candidates\s+selected|provisionally\s+selected)|submission\s+of\s+preferences\s+by\s+(?:candidates?\s+)?selected|allotment\s+of\s+(?:zone|region|station|place\s+of\s+posting|kendriya)|final\s+result|results?\s+of\s+(?:the\s+)?(?:online|written|cbt|phase|tier)|marks\s+(?:obtained|btained|sheet|list)|cut[\s-]*off|score\s*card|scores?\s+of|call\s+letter|admit\s+card|hall\s+ticket|answer\s+key|waiting\s+list|waitlist|merit\s+list|schedule\s+of\s+interview|interview\s+(?:schedule|call\s+letter|venue|date|result)|information\s+handout|scribe\s+declaration|roll\s+numbers?\s+of)\b/i;

const EXTENSION_OR_CORR_RE =
  /\b(?:corrigend(?:um|a)|addend(?:um|a)|amendment|errata|extension\s+of\s+last\s+date|last\s+date\s+(?:is\s+)?extended|date\s+extended|revised\s+(?:advertisement|notification|advt|schedule|dates?))\b/i;

const VACANCY_ANNEXURE_RE =
  /\bannexure\b.{0,80}\b(?:vacanc|category[\s-]*wise|state[\s-]*wise|region[\s-]*wise|post[\s-]*wise|indicative|tentative)|\b(?:vacanc|category[\s-]*wise|state[\s-]*wise|post[\s-]*wise)\b.{0,80}\bannexure/i;

/**
 * Strictly validates that a `cdnbbsr.s3waas.gov.in` PDF URL belongs to KVS's
 * verified NIC S3WaaS tenant prefix (`s32d2ca7eedf739ef4c3800713ec482e1a`).
 * Prevents cross-tenant PDF acceptance on the shared NIC CDN.
 */
export function isAllowedKvsS3WaasPdfUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== KVS_S3WAAS_HOST) return false;
    if (!parsed.pathname.startsWith(KVS_S3WAAS_TENANT_PREFIX)) return false;
    if (!parsed.pathname.toLowerCase().endsWith('.pdf')) return false;
    return true;
  } catch {
    return false;
  }
}

export function classifyKvsNotice(title: string, pdfUrl = ''): ExpandedNoticeCategory {
  const t = (title ?? '').trim();
  const combined = `${t} ${pdfUrl}`;
  if (
    /\b(?:fresh\s+admissions?|admission\s+in\s+kendriya|balvatika|organization\s+chart|e[-\s]*calender|e[-\s]*calendar|type\s+of\s+building|specifications?\s+of\s+school|training\s+policy|continuous\s+professional|tenders?|annual\s+report|transfer\s+guideline|fulbright)\b/i.test(
      t
    )
  ) {
    return 'excluded_unrelated';
  }
  if (POST_APP_COMMON_RE.test(t) && !EXTENSION_OR_CORR_RE.test(t)) {
    return 'excluded_post_app';
  }
  if (VACANCY_ANNEXURE_RE.test(combined)) {
    return 'vacancy_annexure';
  }
  if (EXTENSION_OR_CORR_RE.test(t)) {
    return 'extension_or_corrigendum';
  }
  if (
    /\b(?:advertisement\s+no\.?|advt\.?\s*no\.?|recruitment\s+(?:notification|notice|of)|applications?\s+(?:are\s+)?invited|direct\s+recruitment|filling\s+up\s+the\s+post|vacancy|vacancies|engagement\s+of)\b/i.test(
      t
    )
  ) {
    return 'recruitment_advertisement';
  }
  return 'excluded_unrelated';
}

export function parseKvsInterviewNoticeRows(
  html: string,
  baseUrl: string,
  allowedHostnames: ReadonlySet<string>
): { items: RawFeedItem[]; excludedCount: number } {
  const items: RawFeedItem[] = [];
  const seenPdfs = new Set<string>();
  let excludedCount = 0;

  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(html)) !== null) {
    const rowHtml = rm[1];
    const strongM = /<strong\b[^>]*>([\s\S]*?)<\/strong>/i.exec(rowHtml);
    const title = strongM ? stripTags(strongM[1]) : '';
    if (!title || title.length < 8) continue;

    // Extract first official PDF URL (prefer tenant-locked KVS S3WaaS PDFs)
    const pdfHrefs = [...rowHtml.matchAll(/href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/gi)].map((m) =>
      decodeEntities(m[1]).trim()
    );
    let pdfUrl = '';
    for (const rawHref of pdfHrefs) {
      try {
        const resolved = new URL(rawHref, baseUrl).toString();
        const parsed = new URL(resolved);
        const hostOk = isAllowedOfficialUrl(resolved, allowedHostnames);
        if (!hostOk) continue;
        if (parsed.hostname.toLowerCase() === KVS_S3WAAS_HOST && !isAllowedKvsS3WaasPdfUrl(resolved)) {
          continue;
        }
        pdfUrl = resolved;
        break;
      } catch {
        // Ignore malformed href
      }
    }
    if (!pdfUrl) continue;

    const dedupKey = pdfUrl.toLowerCase();
    if (seenPdfs.has(dedupKey)) continue;
    seenPdfs.add(dedupKey);

    const cls = classifyKvsNotice(title, pdfUrl);
    if (cls === 'excluded_post_app' || cls === 'excluded_unrelated') {
      excludedCount++;
      continue;
    }

    const dateCellM = /<td[^>]*class=["'][^"']*text-center[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(rowHtml);
    const publicationDate = dateCellM ? parseDateToIso(stripTags(dateCellM[1])) : undefined;
    const advtM = /\b(?:advertisement|advt\.?|notification)\s+no\.?\s*[:\-]?\s*([A-Za-z0-9/\-]{3,25})/i.exec(title);

    items.push({
      sourceId: 'src-kvs',
      title,
      officialUrl: baseUrl,
      officialPdfUrl: pdfUrl,
      ...(publicationDate ? { publicationDate } : {}),
      ...(advtM ? { advtNumberHint: advtM[1].replace(/[.,;]+$/, '') } : {}),
      summaryText: title,
      rawContent: `${title}${publicationDate ? `\nNotice date: ${publicationDate}` : ''}`,
      extractionSource: 'permitted_html',
    });
  }

  return { items, excludedCount };
}

export const kvsAdapter: SourceAdapter = {
  adapterId: 'kvs-s3waas-html',
  canHandle: (source: ScanSourceRecord) =>
    source.sourceId === 'src-kvs' && source.collectionMethod === 'Permitted HTML',
  async discover(source: ScanSourceRecord, ctx: AdapterExecutionContext): Promise<AdapterDiscoveryResult> {
    const targetUrl = source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
      return makeEmptyAdapterResult('kvs-s3waas-html', {
        policySkippedReason: `KVS listing URL rejected by exact-host allowlist: ${targetUrl}`,
      });
    }
    const prep = await ctx.prepareRequest(targetUrl);
    if (!prep.allowed) {
      return makeEmptyAdapterResult('kvs-s3waas-html', {
        policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
      });
    }
    const res = await ctx.fetchText(targetUrl);
    if (res.blockedReason) {
      return makeEmptyAdapterResult('kvs-s3waas-html', { blockedReason: res.blockedReason });
    }
    if (res.status >= 400) {
      return makeEmptyAdapterResult('kvs-s3waas-html', {
        httpErrorStatus: res.status,
        healthIssue: 'http_error',
        warnings: [`KVS listing returned HTTP ${res.status} for ${targetUrl}.`],
      });
    }
    const check = validatePortalHtmlContent(res.body, source);
    if (!check.ok) {
      return makeEmptyAdapterResult('kvs-s3waas-html', {
        layoutDrift: true,
        healthIssue: check.issue,
        warnings: check.reason ? [check.reason] : [],
      });
    }
    const { items, excludedCount } = parseKvsInterviewNoticeRows(
      res.body,
      res.url || targetUrl,
      ctx.allowedHostnames
    );
    const warnings: string[] = [];
    if (excludedCount > 0) {
      warnings.push(`Filtered ${excludedCount} post-application or non-recruitment KVS notice row(s).`);
    }
    if (items.length === 0 && !isLegitimateEmptyNoticePage(res.body) && excludedCount === 0) {
      return makeEmptyAdapterResult('kvs-s3waas-html', {
        layoutDrift: true,
        healthIssue: 'empty_notice_list',
        warnings: ['KVS listing returned HTTP 200 with 0 recognizable notice table rows.'],
      });
    }
    return makeEmptyAdapterResult('kvs-s3waas-html', {
      items: items.slice(0, ctx.maxNoticesPerSource),
      warnings,
    });
  },
};

export function classifyBarcNotice(text: string, pdfUrl = ''): ExpandedNoticeCategory {
  const combined = `${text ?? ''} ${pdfUrl}`;
  if (
    /\b(?:rajbhasha|bulletin|newsletter|annual\s+report|publications?|tender|award|workshop|seminar|conference|brochure|calendar)\b/i.test(
      combined
    )
  ) {
    return 'excluded_unrelated';
  }
  if (POST_APP_COMMON_RE.test(text) && !EXTENSION_OR_CORR_RE.test(text)) {
    return 'excluded_post_app';
  }
  if (VACANCY_ANNEXURE_RE.test(combined)) {
    return 'vacancy_annexure';
  }
  if (EXTENSION_OR_CORR_RE.test(text)) {
    return 'extension_or_corrigendum';
  }
  if (
    /\b(?:recruit(?:ment)?|scientific\s+officer|oces|dgfs|advt\.?|advertisement|stipendiary|technician|vacancy|vacancies|apply\s+for)\b/i.test(
      combined
    )
  ) {
    return 'recruitment_advertisement';
  }
  return 'excluded_unrelated';
}

export function parseBarcRecruitmentRows(
  html: string,
  baseUrl: string,
  allowedHostnames: ReadonlySet<string>
): { items: RawFeedItem[]; excludedCount: number } {
  const items: RawFeedItem[] = [];
  const seenPdfs = new Set<string>();
  let excludedCount = 0;

  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(html)) !== null) {
    const rowHtml = rm[1];
    const pdfMatch = /href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/i.exec(rowHtml);
    if (!pdfMatch) continue;
    let pdfUrl = '';
    try {
      pdfUrl = new URL(decodeEntities(pdfMatch[1]).trim(), baseUrl).toString();
    } catch {
      continue;
    }
    if (!isAllowedOfficialUrl(pdfUrl, allowedHostnames)) continue;
    const dedupKey = pdfUrl.toLowerCase();
    if (seenPdfs.has(dedupKey)) continue;
    seenPdfs.add(dedupKey);

    const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => stripTags(m[1]));
    const rowText = cells.filter(Boolean).join(' — ').replace(/\s*Click\s+Here\s+to\s+Apply\s+Online\s*/gi, '').trim();
    if (rowText.length < 10) continue;

    const cls = classifyBarcNotice(rowText, pdfUrl);
    if (cls === 'excluded_post_app' || cls === 'excluded_unrelated') {
      excludedCount++;
      continue;
    }

    const closingDate = cells.map(parseDateToIso).find(Boolean);
    const titleBase = (cells.find((c) => c.length >= 20) ?? rowText)
      .replace(/\s*Click\s+Here\s+to\s+Apply\s+Online\s*/gi, '')
      .trim()
      .slice(0, 220);
    const advtM = /\b(?:advt\.?\s*(?:no\.?)?|advertisement\s*no\.?)\s*[:\-]?\s*([A-Za-z0-9/\-]{3,28})/i.exec(rowText);

    items.push({
      sourceId: 'cand-barc',
      title: titleBase,
      officialUrl: baseUrl,
      officialPdfUrl: pdfUrl,
      ...(advtM ? { advtNumberHint: advtM[1].replace(/[.,;]+$/, '') } : {}),
      summaryText: rowText.slice(0, 400),
      rawContent: `${rowText}${closingDate ? `\nLast date to apply: ${closingDate}` : ''}`,
      structuredPayload: closingDate ? { applicationEndDate: closingDate } : undefined,
      extractionSource: 'permitted_html',
    });
  }

  return { items, excludedCount };
}

export const barcAdapter: SourceAdapter = {
  adapterId: 'barc-careers-html',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'cand-barc',
  async discover(source: ScanSourceRecord, ctx: AdapterExecutionContext): Promise<AdapterDiscoveryResult> {
    const targetUrl = source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
      return makeEmptyAdapterResult('barc-careers-html', {
        policySkippedReason: `BARC listing URL rejected by exact-host allowlist: ${targetUrl}`,
      });
    }
    const prep = await ctx.prepareRequest(targetUrl);
    if (!prep.allowed) {
      return makeEmptyAdapterResult('barc-careers-html', {
        policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
      });
    }
    const res = await ctx.fetchText(targetUrl);
    if (res.blockedReason) {
      return makeEmptyAdapterResult('barc-careers-html', { blockedReason: res.blockedReason });
    }
    if (res.status >= 400) {
      return makeEmptyAdapterResult('barc-careers-html', {
        httpErrorStatus: res.status,
        healthIssue: 'http_error',
        warnings: [`BARC listing returned HTTP ${res.status} for ${targetUrl}.`],
      });
    }
    const check = validatePortalHtmlContent(res.body, source);
    if (!check.ok) {
      return makeEmptyAdapterResult('barc-careers-html', {
        layoutDrift: true,
        healthIssue: check.issue,
        warnings: check.reason ? [check.reason] : [],
      });
    }
    const { items, excludedCount } = parseBarcRecruitmentRows(
      res.body,
      res.url || targetUrl,
      ctx.allowedHostnames
    );
    const warnings: string[] = [];
    if (excludedCount > 0) {
      warnings.push(`Filtered ${excludedCount} non-recruitment BARC link(s).`);
    }
    if (items.length === 0 && !isLegitimateEmptyNoticePage(res.body)) {
      return makeEmptyAdapterResult('barc-careers-html', {
        layoutDrift: true,
        healthIssue: 'empty_notice_list',
        warnings: ['BARC careers page returned HTTP 200 with 0 matching recruitment PDF rows.'],
      });
    }
    return makeEmptyAdapterResult('barc-careers-html', {
      items: items.slice(0, ctx.maxNoticesPerSource),
      warnings,
    });
  },
};

export function classifySebiNotice(title: string, url = ''): ExpandedNoticeCategory {
  const t = (title ?? '').trim();
  const combined = `${t} ${url}`;
  if (
    /\b(?:tender|annual\s+report|press\s+release|circular|faq|mock\s+test|empanelment\s+of\s+vendors)\b/i.test(
      t
    )
  ) {
    return 'excluded_unrelated';
  }
  if (POST_APP_COMMON_RE.test(t) && !EXTENSION_OR_CORR_RE.test(t)) {
    return 'excluded_post_app';
  }
  if (VACANCY_ANNEXURE_RE.test(combined)) {
    return 'vacancy_annexure';
  }
  if (EXTENSION_OR_CORR_RE.test(t)) {
    return 'extension_or_corrigendum';
  }
  if (
    /\b(?:recruitment|applications?\s+invited|application\s+for\s+the\s+post|advance\s+intimation|advertisement|vacancy|vacancies|special\s+recruitment\s+drive|officer\s+grade)\b/i.test(
      t
    )
  ) {
    return 'recruitment_advertisement';
  }
  return 'excluded_unrelated';
}

export interface SebiListingRow {
  careerId: number;
  title: string;
  detailUrl: string;
  publicationDate?: string;
}

export function parseSebiVacancyListingRows(
  html: string,
  baseUrl: string,
  allowedHostnames: ReadonlySet<string>
): { rows: SebiListingRow[]; excludedCount: number } {
  const rows: SebiListingRow[] = [];
  const seenIds = new Set<number>();
  let excludedCount = 0;

  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(html)) !== null) {
    const rowHtml = rm[1];
    const linkM = /<a\b[^>]*href=["']([^"']*careerdetail\.jsp\?careerId=(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      rowHtml
    );
    if (!linkM) continue;
    const careerId = Number(linkM[2]);
    if (!Number.isInteger(careerId) || seenIds.has(careerId)) continue;
    seenIds.add(careerId);

    const title = stripTags(linkM[3]);
    if (!title || title.length < 8) continue;

    let detailUrl = '';
    try {
      detailUrl = new URL(decodeEntities(linkM[1]).trim(), baseUrl).toString();
    } catch {
      continue;
    }
    if (!isAllowedOfficialUrl(detailUrl, allowedHostnames)) continue;

    const cls = classifySebiNotice(title, detailUrl);
    if (cls === 'excluded_post_app' || cls === 'excluded_unrelated') {
      excludedCount++;
      continue;
    }

    const firstCellM = /<td\b[^>]*>([\s\S]*?)<\/td>/i.exec(rowHtml);
    const publicationDate = firstCellM ? parseDateToIso(stripTags(firstCellM[1])) : undefined;

    rows.push({ careerId, title, detailUrl, ...(publicationDate ? { publicationDate } : {}) });
  }

  // Sort newest careerId first so bounded detail-page budget fetches current active notices
  rows.sort((a, b) => b.careerId - a.careerId);
  return { rows, excludedCount };
}

export function extractSebiDetailPdfUrls(
  detailHtml: string,
  detailUrl: string,
  allowedHostnames: ReadonlySet<string>
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const candidates = [
    ...detailHtml.matchAll(/<iframe\b[^>]*src=["']([^"']+\.pdf(?:\?[^"']*)?)["']/gi),
    ...detailHtml.matchAll(/<a\b[^>]*href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/gi),
  ];
  for (const m of candidates) {
    const raw = decodeEntities(m[1]).trim();
    if (!raw || /^javascript:|^data:/i.test(raw)) continue;
    try {
      const resolved = new URL(raw, detailUrl).toString();
      const key = resolved.toLowerCase();
      if (isAllowedOfficialUrl(resolved, allowedHostnames) && !seen.has(key)) {
        seen.add(key);
        found.push(resolved);
      }
    } catch {
      // Skip malformed URL
    }
  }
  return found;
}

export const sebiAdapter: SourceAdapter = {
  adapterId: 'sebi-two-hop-iframe',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'cand-sebi',
  async discover(source: ScanSourceRecord, ctx: AdapterExecutionContext): Promise<AdapterDiscoveryResult> {
    const targetUrl = source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
      return makeEmptyAdapterResult('sebi-two-hop-iframe', {
        policySkippedReason: `SEBI listing URL rejected by exact-host allowlist: ${targetUrl}`,
      });
    }
    const prep = await ctx.prepareRequest(targetUrl);
    if (!prep.allowed) {
      return makeEmptyAdapterResult('sebi-two-hop-iframe', {
        policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
      });
    }
    const res = await ctx.fetchText(targetUrl);
    if (res.blockedReason) {
      return makeEmptyAdapterResult('sebi-two-hop-iframe', { blockedReason: res.blockedReason });
    }
    if (res.status >= 400) {
      return makeEmptyAdapterResult('sebi-two-hop-iframe', {
        httpErrorStatus: res.status,
        healthIssue: 'http_error',
        warnings: [`SEBI listing returned HTTP ${res.status} for ${targetUrl}.`],
      });
    }
    const check = validatePortalHtmlContent(res.body, source);
    if (!check.ok) {
      return makeEmptyAdapterResult('sebi-two-hop-iframe', {
        layoutDrift: true,
        healthIssue: check.issue,
        warnings: check.reason ? [check.reason] : [],
      });
    }
    const { rows, excludedCount } = parseSebiVacancyListingRows(
      res.body,
      res.url || targetUrl,
      ctx.allowedHostnames
    );
    const warnings: string[] = [];
    if (excludedCount > 0) {
      warnings.push(`Filtered ${excludedCount} SEBI result/marks/call-letter/non-recruitment row(s).`);
    }
    if (rows.length === 0 && !isLegitimateEmptyNoticePage(res.body)) {
      return makeEmptyAdapterResult('sebi-two-hop-iframe', {
        layoutDrift: true,
        healthIssue: 'empty_notice_list',
        warnings: ['SEBI careers listing returned HTTP 200 with 0 matching recruitment rows.'],
      });
    }

    const detailCap = Math.max(0, Math.min(ctx.maxDetailPagesPerRun, 6));
    let detailPagesFetched = 0;
    const deferredDetailUrls: string[] = [];
    const deferredSeen = new Set<string>();
    const normalizeDeferredUrlKey = (rawUrl: string): string => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return '';
      try {
        const parsed = new URL(trimmed);
        const origin = `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}`;
        const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
        return `${origin}${pathname}${parsed.search}${parsed.hash}`;
      } catch {
        return trimmed.toLowerCase().replace(/\/+$/, '');
      }
    };
    const enqueueDeferred = (url: string) => {
      const k = normalizeDeferredUrlKey(url);
      if (k && !deferredSeen.has(k)) {
        deferredSeen.add(k);
        deferredDetailUrls.push(url);
      }
    };
    const succeededDetailUrls: string[] = [];
    const transientFailedDetailUrls: Array<{ url: string; reason: string }> = [];
    const permanentFailedDetailUrls: Array<{ url: string; reason: string }> = [];
    const items: RawFeedItem[] = [];

    // Prioritize resumed deferred detail URLs in exact FIFO queue order
    const resumeRank = new Map<string, number>();
    (ctx.resumeDeferredUrls ?? []).forEach((u, idx) => {
      const k = normalizeDeferredUrlKey(u);
      if (k && !resumeRank.has(k)) resumeRank.set(k, idx);
    });
    const orderedRows =
      resumeRank.size === 0
        ? rows
        : [
            ...rows
              .filter((r) => resumeRank.has(normalizeDeferredUrlKey(r.detailUrl)))
              .sort(
                (a, b) =>
                  (resumeRank.get(normalizeDeferredUrlKey(a.detailUrl)) ?? Number.MAX_SAFE_INTEGER) -
                  (resumeRank.get(normalizeDeferredUrlKey(b.detailUrl)) ?? Number.MAX_SAFE_INTEGER)
              ),
            ...rows.filter((r) => !resumeRank.has(normalizeDeferredUrlKey(r.detailUrl))),
          ];

    const isTransientStatus = (status: number) =>
      status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

    for (const row of orderedRows) {
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason instanceof Error
          ? ctx.signal.reason
          : new Error('EXECUTION_CANCELLED: aborted during SEBI detail loop.');
      }
      if (items.length >= ctx.maxNoticesPerSource || detailPagesFetched >= detailCap) {
        enqueueDeferred(row.detailUrl);
        continue;
      }
      const dPrep = await ctx.prepareRequest(row.detailUrl);
      if (!dPrep.allowed) {
        warnings.push(`Skipped SEBI detail page due to robots.txt/policy: ${row.detailUrl}`);
        permanentFailedDetailUrls.push({ url: row.detailUrl, reason: dPrep.reason || 'robots.txt/policy denial' });
        continue;
      }
      detailPagesFetched++;
      try {
        const dRes = await ctx.fetchText(row.detailUrl);
        if (dRes.blockedReason) {
          warnings.push(`SEBI detail page ${row.detailUrl} stopped due to ${dRes.blockedReason}.`);
          permanentFailedDetailUrls.push({ url: row.detailUrl, reason: dRes.blockedReason });
          continue;
        }
        if (dRes.status >= 400) {
          warnings.push(`SEBI detail page ${row.detailUrl} returned HTTP ${dRes.status}.`);
          if (isTransientStatus(dRes.status)) {
            transientFailedDetailUrls.push({ url: row.detailUrl, reason: `HTTP ${dRes.status}` });
          } else {
            permanentFailedDetailUrls.push({ url: row.detailUrl, reason: `HTTP ${dRes.status}` });
          }
          continue;
        }
        const pdfUrls = extractSebiDetailPdfUrls(dRes.body, dRes.url || row.detailUrl, ctx.allowedHostnames);
        const detailText = stripTags(dRes.body).slice(0, 3_000);
        succeededDetailUrls.push(row.detailUrl);
        if (pdfUrls.length === 0) {
          items.push({
            sourceId: 'cand-sebi',
            title: row.title,
            officialUrl: row.detailUrl,
            officialPdfUrl: '',
            ...(row.publicationDate ? { publicationDate: row.publicationDate } : {}),
            summaryText: row.title,
            rawContent: `${row.title}\n${detailText}`.trim(),
            extractionSource: 'permitted_html',
          });
          continue;
        }
        for (const pdfUrl of pdfUrls.slice(0, 3)) {
          if (items.length >= ctx.maxNoticesPerSource) break;
          items.push({
            sourceId: 'cand-sebi',
            title: row.title,
            officialUrl: row.detailUrl,
            officialPdfUrl: pdfUrl,
            ...(row.publicationDate ? { publicationDate: row.publicationDate } : {}),
            summaryText: row.title,
            rawContent: `${row.title}\n${detailText}`.trim(),
            extractionSource: 'permitted_html',
          });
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
        warnings.push(`SEBI detail fetch failed for ${row.detailUrl}: ${msg}`);
        const isPermanent = /blocked|robots\.txt|non-retryable|allowlist|redirect|captcha|auth|certificate|tls|http\s+(?:400|401|403|404|410|418|451)/i.test(
          msg
        );
        if (isPermanent) {
          permanentFailedDetailUrls.push({ url: row.detailUrl, reason: msg.slice(0, 140) });
        } else {
          transientFailedDetailUrls.push({ url: row.detailUrl, reason: msg.slice(0, 140) });
        }
      }
    }

    if (deferredDetailUrls.length > 0) {
      warnings.push(`Deferred ${deferredDetailUrls.length} older SEBI detail page(s) beyond cap (${detailCap}).`);
    }

    return makeEmptyAdapterResult('sebi-two-hop-iframe', {
      items,
      warnings,
      detailPagesFetched,
      ...(deferredDetailUrls.length > 0 ? { deferredDetailUrls } : {}),
      ...(succeededDetailUrls.length > 0 ? { succeededDetailUrls } : {}),
      ...(transientFailedDetailUrls.length > 0 ? { transientFailedDetailUrls } : {}),
      ...(permanentFailedDetailUrls.length > 0 ? { permanentFailedDetailUrls } : {}),
    });
  },
};

// =============================================================================
// WAVE 2 EXPANDED ADAPTERS (Major Phase 4.12 — 2026-12-25 Live Verified)
//   4. SCI  (`cand-sci`)  — `www.sci.gov.in/recruitments/` + tenant-locked
//                           `cdnbbsr.s3waas.gov.in/s3ec0490f1f4972d133619a60c30f3559e/`
//   5. ONGC (`cand-ongc`) — `ongcindia.com/web/eng/career/recruitment-notice`
//                           (direct Liferay PDFs + two-hop `/web/eng/detail?assetEntry=...`)
//   6. PNB  (`cand-pnb`)  — `pnb.bank.in/Recruitments.aspx` (listing-only: PDFs behind `__doPostBack`)
// =============================================================================

export const SCI_RECRUITMENT_LISTING_URL = 'https://www.sci.gov.in/recruitments/';
export const SCI_S3WAAS_TENANT_PREFIX = '/s3ec0490f1f4972d133619a60c30f3559e/';

export const ONGC_RECRUITMENT_LISTING_URL =
  'https://ongcindia.com/web/eng/career/recruitment-notice';

export const PNB_RECRUITMENT_LISTING_URL = 'https://pnb.bank.in/Recruitments.aspx';

/**
 * Strictly validates that a `cdnbbsr.s3waas.gov.in` PDF URL belongs to the
 * Supreme Court of India's verified NIC S3WaaS tenant prefix.
 * Prevents cross-tenant PDF acceptance on the shared NIC CDN.
 */
export function isAllowedSciS3WaasPdfUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.toLowerCase() !== KVS_S3WAAS_HOST) return false;
    if (!parsed.pathname.startsWith(SCI_S3WAAS_TENANT_PREFIX)) return false;
    if (!parsed.pathname.toLowerCase().endsWith('.pdf')) return false;
    return true;
  } catch {
    return false;
  }
}

export function classifySciNotice(title: string, pdfUrl = ''): ExpandedNoticeCategory {
  const t = (title ?? '').trim();
  const combined = `${t} ${pdfUrl}`;
  if (
    /\b(?:syllabus|tender|annual\s+report|empanelment|handbook|manual|calendar|guidelines?\s+for\s+filing|press\s+note|office\s+order|debarment)\b/i.test(
      t
    )
  ) {
    return 'excluded_unrelated';
  }
  if (
    POST_APP_COMMON_RE.test(t) ||
    /\b(?:result\s+of|final\s+result|skill\s+test\s+result|typing\s+test\s+result|short\s*listed|key\s+for|answer\s+keys?|score\s+card|marks?\s+(?:of|obtained)|admit\s+cards?|call\s+letters?|roll\s+numbers?|panel\s+of\s+selected|waiting\s+list)\b/i.test(
      t
    )
  ) {
    if (!EXTENSION_OR_CORR_RE.test(t)) return 'excluded_post_app';
  }
  if (VACANCY_ANNEXURE_RE.test(combined)) {
    return 'vacancy_annexure';
  }
  if (EXTENSION_OR_CORR_RE.test(t)) {
    return 'extension_or_corrigendum';
  }
  if (
    /\b(?:detailed\s+advertisement|advertisement\s+(?:no\.?|dated)|advt\.?\s*no\.?|link\s+to\s+submit\s+online\s+applications?|applications?\s+(?:are\s+)?invited|recruitment\s+(?:to|for|of)|engagement\s+of|vacancy|vacancies|in\s+re:\s*advertisement)\b/i.test(
      t
    )
  ) {
    return 'recruitment_advertisement';
  }
  return 'excluded_unrelated';
}

export function parseSciRecruitmentRows(
  html: string,
  baseUrl: string,
  allowedHostnames: ReadonlySet<string>
): { items: RawFeedItem[]; excludedCount: number } {
  const items: RawFeedItem[] = [];
  const seenPdfs = new Set<string>();
  let excludedCount = 0;

  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(html)) !== null) {
    const rowHtml = rm[1];
    const anchorM = /<a\b[^>]*href=["']([^"']+\.pdf(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      rowHtml
    );
    if (!anchorM) continue;

    let pdfUrl = '';
    try {
      const resolved = new URL(decodeEntities(anchorM[1]).trim(), baseUrl).toString();
      const parsed = new URL(resolved);
      if (!isAllowedOfficialUrl(resolved, allowedHostnames)) continue;
      if (parsed.hostname.toLowerCase() === KVS_S3WAAS_HOST && !isAllowedSciS3WaasPdfUrl(resolved)) {
        continue;
      }
      pdfUrl = resolved;
    } catch {
      continue;
    }

    const dedupKey = pdfUrl.toLowerCase();
    if (seenPdfs.has(dedupKey)) continue;
    seenPdfs.add(dedupKey);

    const firstCellM = /<td\b[^>]*>([\s\S]*?)<\/td>/i.exec(rowHtml);
    const rawTitle = stripTags(firstCellM ? firstCellM[1] : anchorM[2])
      .replace(/\s*Accessible\s+Version\s*:.*/i, '')
      .replace(/\s*PDF\s+\d+\s*[KMG]B\s*$/i, '')
      .trim();
    if (!rawTitle || rawTitle.length < 10) continue;

    const cls = classifySciNotice(rawTitle, pdfUrl);
    if (cls === 'excluded_post_app' || cls === 'excluded_unrelated') {
      excludedCount++;
      continue;
    }

    // Extract publication date only from explicit trailing/dated pattern in title
    const datedM = /(?:\bdated\s+|[-–]\s*)(\d{1,2}[./-]\d{1,2}[./-]20\d{2})\b/i.exec(rawTitle);
    const publicationDate = datedM ? parseDateToIso(datedM[1]) : undefined;
    const advtM = /\b(?:advertisement|advt\.?|notification)\s+(?:no\.?\s*[:\-]?\s*)?([A-Za-z0-9/\-]{3,28})/i.exec(
      rawTitle
    );
    const advtCandidate = advtM?.[1]?.replace(/[.,;]+$/, '');
    const validAdvt =
      advtCandidate && !/^(?:dated|for|the|and|pdf)$/i.test(advtCandidate) ? advtCandidate : undefined;

    items.push({
      sourceId: 'cand-sci',
      title: rawTitle.slice(0, 240),
      officialUrl: baseUrl,
      officialPdfUrl: pdfUrl,
      ...(publicationDate ? { publicationDate } : {}),
      ...(validAdvt ? { advtNumberHint: validAdvt } : {}),
      summaryText: rawTitle.slice(0, 400),
      rawContent: `${rawTitle}${publicationDate ? `\nNotice date: ${publicationDate}` : ''}`,
      extractionSource: 'permitted_html',
    });
  }

  return { items, excludedCount };
}

export const sciAdapter: SourceAdapter = {
  adapterId: 'sci-s3waas-html',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'cand-sci',
  async discover(source: ScanSourceRecord, ctx: AdapterExecutionContext): Promise<AdapterDiscoveryResult> {
    const targetUrl = source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
      return makeEmptyAdapterResult('sci-s3waas-html', {
        policySkippedReason: `SCI listing URL rejected by exact-host allowlist: ${targetUrl}`,
      });
    }
    const prep = await ctx.prepareRequest(targetUrl);
    if (!prep.allowed) {
      return makeEmptyAdapterResult('sci-s3waas-html', {
        policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
      });
    }
    const res = await ctx.fetchText(targetUrl);
    if (res.blockedReason) {
      return makeEmptyAdapterResult('sci-s3waas-html', { blockedReason: res.blockedReason });
    }
    if (res.status >= 400) {
      return makeEmptyAdapterResult('sci-s3waas-html', {
        httpErrorStatus: res.status,
        healthIssue: 'http_error',
        warnings: [`SCI listing returned HTTP ${res.status} for ${targetUrl}.`],
      });
    }
    const check = validatePortalHtmlContent(res.body, source);
    if (!check.ok) {
      return makeEmptyAdapterResult('sci-s3waas-html', {
        layoutDrift: true,
        healthIssue: check.issue,
        warnings: check.reason ? [check.reason] : [],
      });
    }
    const { items, excludedCount } = parseSciRecruitmentRows(
      res.body,
      res.url || targetUrl,
      ctx.allowedHostnames
    );
    const warnings: string[] = [];
    if (excludedCount > 0) {
      warnings.push(`Filtered ${excludedCount} post-application or non-recruitment SCI notice row(s).`);
    }
    if (items.length === 0 && !isLegitimateEmptyNoticePage(res.body) && excludedCount === 0) {
      return makeEmptyAdapterResult('sci-s3waas-html', {
        layoutDrift: true,
        healthIssue: 'empty_notice_list',
        warnings: ['SCI recruitments page returned HTTP 200 with 0 recognizable notice rows.'],
      });
    }
    return makeEmptyAdapterResult('sci-s3waas-html', {
      items: items.slice(0, ctx.maxNoticesPerSource),
      warnings,
    });
  },
};

export function classifyOngcNotice(title: string, href = ''): ExpandedNoticeCategory {
  const t = (title ?? '').trim();
  const combined = `${t} ${href}`;
  if (
    /\b(?:csr[\s-]*policy|industrial\s+training|ca\/cma|interns?\b|pmis|retired\s+(?:ongcians|revenue|officials)|tender|newsletter|annual\s+report|empanelment|award|seminar|workshop|brochure)\b/i.test(
      combined
    )
  ) {
    return 'excluded_unrelated';
  }
  if (
    POST_APP_COMMON_RE.test(t) ||
    /\b(?:called\s+for\s+medical|medical\s+examination|interview\s+call\s+letter|skill\s+test|list\s+of\s+candidates|selected\s+candidates|final\s+merit|result\b|admit\s+card|call\s+letter|score\s*card|rejected\s+candidates)\b/i.test(
      t
    )
  ) {
    if (!EXTENSION_OR_CORR_RE.test(t)) return 'excluded_post_app';
  }
  if (VACANCY_ANNEXURE_RE.test(combined)) {
    return 'vacancy_annexure';
  }
  if (EXTENSION_OR_CORR_RE.test(t)) {
    return 'extension_or_corrigendum';
  }
  if (
    /\b(?:advt\.?\s*no\.?|advertisement|recruitment\s+(?:of|for|notice)|engagement\s+of|notification\s+for\s+the\s+post|vacancy|vacancies|walk[\s-]*in\s+interview)\b/i.test(
      t
    )
  ) {
    return 'recruitment_advertisement';
  }
  return 'excluded_unrelated';
}

export interface OngcListingEntry {
  title: string;
  targetUrl: string;
  isDirectPdf: boolean;
  publicationDate?: string;
  advtNumberHint?: string;
}

export function parseOngcRecruitmentItems(
  html: string,
  baseUrl: string,
  allowedHostnames: ReadonlySet<string>
): { entries: OngcListingEntry[]; excludedCount: number } {
  const entries: OngcListingEntry[] = [];
  const seenUrls = new Set<string>();
  let excludedCount = 0;

  const liRe = /<li\b[^>]*class=["'][^"']*list-group-item[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = liRe.exec(html)) !== null) {
    const liHtml = m[1];
    // Handle both quoted and unquoted Liferay href attributes
    const hrefM = /<a\b[^>]*href=(?:["']([^"']+)["']|([^\s>"']+))/i.exec(liHtml);
    if (!hrefM) continue;
    const rawHref = decodeEntities((hrefM[1] || hrefM[2] || '').trim());
    if (!rawHref || /^javascript:|^mailto:|^#/i.test(rawHref)) continue;

    let targetUrl = '';
    try {
      targetUrl = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }
    if (!isAllowedOfficialUrl(targetUrl, allowedHostnames)) continue;
    const dedupKey = targetUrl.toLowerCase();
    if (seenUrls.has(dedupKey)) continue;
    seenUrls.add(dedupKey);

    const titleM = /<(?:p|span)\b[^>]*class=["'][^"']*list-group-title[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|span)>/i.exec(
      liHtml
    );
    const title = titleM ? stripTags(titleM[1]) : stripTags(liHtml);
    if (!title || title.length < 10) continue;

    const cls = classifyOngcNotice(title, targetUrl);
    if (cls === 'excluded_post_app' || cls === 'excluded_unrelated') {
      excludedCount++;
      continue;
    }

    const dateM = /<p\b[^>]*class=["'][^"']*list-group-subtitle[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(
      liHtml
    );
    const publicationDate = dateM ? parseDateToIso(stripTags(dateM[1])) : undefined;
    const advtM = /\b(?:advt\.?\s*(?:no\.?)?|advertisement\s*no\.?)\s*[:\-]?\s*([0-9]+(?:\s*\/\s*20\d{2})?(?:\s*\([A-Za-z&]+\))?)/i.exec(
      title
    );
    const isDirectPdf = /\.pdf(?:\/|$|\?)/i.test(new URL(targetUrl).pathname);

    entries.push({
      title: title.slice(0, 240),
      targetUrl,
      isDirectPdf,
      ...(publicationDate ? { publicationDate } : {}),
      ...(advtM ? { advtNumberHint: advtM[1].replace(/\s+/g, ' ').trim() } : {}),
    });
  }

  return { entries, excludedCount };
}

export function extractOngcDetailPdfUrls(
  detailHtml: string,
  detailUrl: string,
  allowedHostnames: ReadonlySet<string>
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const linkRe = /<a\b[^>]*href=(?:["']([^"']+\.pdf(?:\?[^"' ]*|\/[^"' ]*)?)["']|([^\s>"']+\.pdf(?:\?[^\s>"']*|\/[^\s>"']*)?))/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(detailHtml)) !== null) {
    const raw = decodeEntities((m[1] || m[2] || '').trim());
    if (!raw || /^javascript:|^data:/i.test(raw)) continue;
    // Drop non-advertisement procedural forms and global CSR nav links
    if (/(?:csr[\s-]*policy|medical\d*\.pdf|obc\d*\.pdf|scst\d*\.pdf|ews\d*\.pdf|pwd\d*\.pdf|format|proforma|declaration)/i.test(raw)) {
      continue;
    }
    try {
      const resolved = new URL(raw, detailUrl).toString();
      const key = resolved.toLowerCase();
      if (isAllowedOfficialUrl(resolved, allowedHostnames) && !seen.has(key)) {
        seen.add(key);
        found.push(resolved);
      }
    } catch {
      // Skip malformed URL
    }
  }
  return found;
}

export const ongcAdapter: SourceAdapter = {
  adapterId: 'ongc-liferay-two-hop',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'cand-ongc',
  async discover(source: ScanSourceRecord, ctx: AdapterExecutionContext): Promise<AdapterDiscoveryResult> {
    const targetUrl = source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
      return makeEmptyAdapterResult('ongc-liferay-two-hop', {
        policySkippedReason: `ONGC listing URL rejected by exact-host allowlist: ${targetUrl}`,
      });
    }
    const prep = await ctx.prepareRequest(targetUrl);
    if (!prep.allowed) {
      return makeEmptyAdapterResult('ongc-liferay-two-hop', {
        policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
      });
    }
    const res = await ctx.fetchText(targetUrl);
    if (res.blockedReason) {
      return makeEmptyAdapterResult('ongc-liferay-two-hop', { blockedReason: res.blockedReason });
    }
    if (res.status >= 400) {
      return makeEmptyAdapterResult('ongc-liferay-two-hop', {
        httpErrorStatus: res.status,
        healthIssue: 'http_error',
        warnings: [`ONGC listing returned HTTP ${res.status} for ${targetUrl}.`],
      });
    }
    const check = validatePortalHtmlContent(res.body, source);
    if (!check.ok) {
      return makeEmptyAdapterResult('ongc-liferay-two-hop', {
        layoutDrift: true,
        healthIssue: check.issue,
        warnings: check.reason ? [check.reason] : [],
      });
    }

    const { entries, excludedCount } = parseOngcRecruitmentItems(
      res.body,
      res.url || targetUrl,
      ctx.allowedHostnames
    );
    const warnings: string[] = [];
    if (excludedCount > 0) {
      warnings.push(`Filtered ${excludedCount} retired/training/post-application ONGC entry(ies).`);
    }
    if (entries.length === 0 && !isLegitimateEmptyNoticePage(res.body) && excludedCount === 0) {
      return makeEmptyAdapterResult('ongc-liferay-two-hop', {
        layoutDrift: true,
        healthIssue: 'empty_notice_list',
        warnings: ['ONGC recruitment listing returned HTTP 200 with 0 recognizable list-group entries.'],
      });
    }

    const detailCap = Math.max(0, Math.min(ctx.maxDetailPagesPerRun, 6));
    let detailPagesFetched = 0;
    const deferredDetailUrls: string[] = [];
    const deferredSeen = new Set<string>();
    const normalizeDeferredUrlKey = (rawUrl: string): string => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return '';
      try {
        const parsed = new URL(trimmed);
        const origin = `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}`;
        const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '');
        return `${origin}${pathname}${parsed.search}${parsed.hash}`;
      } catch {
        return trimmed.toLowerCase().replace(/\/+$/, '');
      }
    };
    const enqueueDeferred = (url: string) => {
      const k = normalizeDeferredUrlKey(url);
      if (k && !deferredSeen.has(k)) {
        deferredSeen.add(k);
        deferredDetailUrls.push(url);
      }
    };
    const items: RawFeedItem[] = [];

    // Prioritize resumed deferred detail URLs in exact FIFO queue order to avoid starving tail entries
    const resumeRank = new Map<string, number>();
    (ctx.resumeDeferredUrls ?? []).forEach((u, idx) => {
      const k = normalizeDeferredUrlKey(u);
      if (k && !resumeRank.has(k)) resumeRank.set(k, idx);
    });
    const orderedEntries =
      resumeRank.size === 0
        ? entries
        : [
            ...entries
              .filter((e) => !e.isDirectPdf && resumeRank.has(normalizeDeferredUrlKey(e.targetUrl)))
              .sort(
                (a, b) =>
                  (resumeRank.get(normalizeDeferredUrlKey(a.targetUrl)) ?? Number.MAX_SAFE_INTEGER) -
                  (resumeRank.get(normalizeDeferredUrlKey(b.targetUrl)) ?? Number.MAX_SAFE_INTEGER)
              ),
            ...entries.filter((e) => e.isDirectPdf || !resumeRank.has(normalizeDeferredUrlKey(e.targetUrl))),
          ];

    const succeededDetailUrls: string[] = [];
    const transientFailedDetailUrls: Array<{ url: string; reason: string }> = [];
    const permanentFailedDetailUrls: Array<{ url: string; reason: string }> = [];
    const isTransientStatus = (status: number) =>
      status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

    for (const entry of orderedEntries) {
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason instanceof Error
          ? ctx.signal.reason
          : new Error('EXECUTION_CANCELLED: aborted during ONGC detail loop.');
      }
      if (entry.isDirectPdf) {
        if (items.length >= ctx.maxNoticesPerSource) continue;
        items.push({
          sourceId: 'cand-ongc',
          title: entry.title,
          officialUrl: targetUrl,
          officialPdfUrl: entry.targetUrl,
          ...(entry.publicationDate ? { publicationDate: entry.publicationDate } : {}),
          ...(entry.advtNumberHint ? { advtNumberHint: entry.advtNumberHint } : {}),
          summaryText: entry.title,
          rawContent: `${entry.title}${entry.publicationDate ? `\nNotice date: ${entry.publicationDate}` : ''}`,
          extractionSource: 'permitted_html',
        });
        continue;
      }

      // Never silently lose detail URLs when maxNoticesPerSource or detailCap is reached
      if (items.length >= ctx.maxNoticesPerSource || detailPagesFetched >= detailCap) {
        enqueueDeferred(entry.targetUrl);
        continue;
      }
      const dPrep = await ctx.prepareRequest(entry.targetUrl);
      if (!dPrep.allowed) {
        warnings.push(`Skipped ONGC detail page due to robots.txt/policy: ${entry.targetUrl}`);
        permanentFailedDetailUrls.push({ url: entry.targetUrl, reason: dPrep.reason || 'robots.txt/policy denial' });
        continue;
      }
      detailPagesFetched++;
      try {
        const dRes = await ctx.fetchText(entry.targetUrl);
        if (dRes.blockedReason) {
          warnings.push(`ONGC detail page ${entry.targetUrl} stopped due to ${dRes.blockedReason}.`);
          permanentFailedDetailUrls.push({ url: entry.targetUrl, reason: dRes.blockedReason });
          continue;
        }
        if (dRes.status >= 400) {
          warnings.push(`ONGC detail page ${entry.targetUrl} returned HTTP ${dRes.status}.`);
          if (isTransientStatus(dRes.status)) {
            transientFailedDetailUrls.push({ url: entry.targetUrl, reason: `HTTP ${dRes.status}` });
          } else {
            permanentFailedDetailUrls.push({ url: entry.targetUrl, reason: `HTTP ${dRes.status}` });
          }
          continue;
        }
        const pdfUrls = extractOngcDetailPdfUrls(
          dRes.body,
          dRes.url || entry.targetUrl,
          ctx.allowedHostnames
        );
        const detailText = stripTags(dRes.body).slice(0, 3_000);
        succeededDetailUrls.push(entry.targetUrl);
        if (pdfUrls.length === 0) {
          items.push({
            sourceId: 'cand-ongc',
            title: entry.title,
            officialUrl: entry.targetUrl,
            officialPdfUrl: '',
            ...(entry.publicationDate ? { publicationDate: entry.publicationDate } : {}),
            ...(entry.advtNumberHint ? { advtNumberHint: entry.advtNumberHint } : {}),
            summaryText: entry.title,
            rawContent: `${entry.title}\n${detailText}`.trim(),
            extractionSource: 'permitted_html',
          });
          continue;
        }
        for (const pdfUrl of pdfUrls.slice(0, 3)) {
          if (items.length >= ctx.maxNoticesPerSource) break;
          items.push({
            sourceId: 'cand-ongc',
            title: entry.title,
            officialUrl: entry.targetUrl,
            officialPdfUrl: pdfUrl,
            ...(entry.publicationDate ? { publicationDate: entry.publicationDate } : {}),
            ...(entry.advtNumberHint ? { advtNumberHint: entry.advtNumberHint } : {}),
            summaryText: entry.title,
            rawContent: `${entry.title}\n${detailText}`.trim(),
            extractionSource: 'permitted_html',
          });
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
        warnings.push(`ONGC detail fetch failed for ${entry.targetUrl}: ${msg}`);
        const isPermanent = /blocked|robots\.txt|non-retryable|allowlist|redirect|captcha|auth|certificate|tls|http\s+(?:400|401|403|404|410|418|451)/i.test(
          msg
        );
        if (isPermanent) {
          permanentFailedDetailUrls.push({ url: entry.targetUrl, reason: msg.slice(0, 140) });
        } else {
          transientFailedDetailUrls.push({ url: entry.targetUrl, reason: msg.slice(0, 140) });
        }
      }
    }

    if (deferredDetailUrls.length > 0) {
      warnings.push(`Deferred ${deferredDetailUrls.length} older ONGC detail page(s) beyond cap (${detailCap}).`);
    }

    return makeEmptyAdapterResult('ongc-liferay-two-hop', {
      items,
      warnings,
      detailPagesFetched,
      ...(deferredDetailUrls.length > 0 ? { deferredDetailUrls } : {}),
      ...(succeededDetailUrls.length > 0 ? { succeededDetailUrls } : {}),
      ...(transientFailedDetailUrls.length > 0 ? { transientFailedDetailUrls } : {}),
      ...(permanentFailedDetailUrls.length > 0 ? { permanentFailedDetailUrls } : {}),
    });
  },
};

export function classifyPnbNotice(title: string): ExpandedNoticeCategory {
  const t = (title ?? '').trim();
  if (
    /\b(?:allotted\s+by\s+ibps|joining\s+schedule|call\s+letter|interview\s+schedule|list\s+of\s+selected|result\b|final\s+result|waiting\s+list|score\s*card|marks\b)\b/i.test(
      t
    ) &&
    !EXTENSION_OR_CORR_RE.test(t)
  ) {
    return 'excluded_post_app';
  }
  if (EXTENSION_OR_CORR_RE.test(t)) {
    return 'extension_or_corrigendum';
  }
  if (/\b(?:recruitment|engagement\s+of|advertisement|advt\.?|vacancy|vacancies|apprentice)\b/i.test(t)) {
    return 'recruitment_advertisement';
  }
  return 'excluded_unrelated';
}

/**
 * Listing-only parser for PNB's official `.bank.in` ASP.NET WebForms portal.
 * PDFs require stateful `__doPostBack` POST calls, so `officialPdfUrl` is honestly
 * left empty (`operational_listing_only`) and every record remains Pending Verification.
 */
export function parsePnbListingBlocks(
  html: string,
  baseUrl: string
): { items: RawFeedItem[]; excludedCount: number } {
  const items: RawFeedItem[] = [];
  const seenTitles = new Set<string>();
  let excludedCount = 0;

  const blockRe =
    /<h2\b[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2\b[^>]*>|<\/div>\s*<\/div>\s*<div[^>]*class=["']pagination|$)/gi;
  let bm: RegExpExecArray | null;
  while ((bm = blockRe.exec(html)) !== null) {
    const body = bm[2];
    const nameM = /id=["']ContentPlaceHolder1_rptGrid_lblName_\d+["'][^>]*>([\s\S]*?)<\/span>/i.exec(body);
    if (!nameM) continue;
    const title = stripTags(nameM[1]);
    if (!title || title.length < 10) continue;

    const dedupKey = title.toLowerCase();
    if (seenTitles.has(dedupKey)) continue;
    seenTitles.add(dedupKey);

    const cls = classifyPnbNotice(title);
    if (cls === 'excluded_post_app' || cls === 'excluded_unrelated') {
      excludedCount++;
      continue;
    }

    const headerDate = parseDateToIso(stripTags(bm[1]));
    const pubM = /lblPublishOn_\d+_0["'][^>]*>([\s\S]*?)<\/span>/i.exec(body);
    const endM = /lblArchiveOn_\d+_0["'][^>]*>([\s\S]*?)<\/span>/i.exec(body);
    const pubDate = (pubM ? parseDateToIso(stripTags(pubM[1])) : undefined) ?? headerDate;
    const endDate = endM ? parseDateToIso(stripTags(endM[1])) : undefined;

    items.push({
      sourceId: 'cand-pnb',
      title: title.slice(0, 240),
      officialUrl: baseUrl,
      officialPdfUrl: '',
      ...(pubDate ? { publicationDate: pubDate } : {}),
      ...(endDate ? { structuredPayload: { applicationEndDate: endDate } } : {}),
      summaryText: `${title} (PDF requires manual download via ASP.NET postback on pnb.bank.in)`,
      rawContent: `${title}${pubDate ? `\nPublish Date: ${pubDate}` : ''}${endDate ? `\nEnd Date: ${endDate}` : ''}`,
      extractionSource: 'permitted_html',
    });
  }

  return { items, excludedCount };
}

export const pnbAdapter: SourceAdapter = {
  adapterId: 'pnb-aspx-listing-only',
  canHandle: (source: ScanSourceRecord) => source.sourceId === 'cand-pnb',
  async discover(source: ScanSourceRecord, ctx: AdapterExecutionContext): Promise<AdapterDiscoveryResult> {
    const targetUrl = source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, ctx.allowedHostnames)) {
      return makeEmptyAdapterResult('pnb-aspx-listing-only', {
        policySkippedReason: `PNB listing URL rejected by exact-host allowlist: ${targetUrl}`,
      });
    }
    const prep = await ctx.prepareRequest(targetUrl);
    if (!prep.allowed) {
      return makeEmptyAdapterResult('pnb-aspx-listing-only', {
        policySkippedReason: prep.reason || `Blocked by robots.txt for ${targetUrl}`,
      });
    }
    const res = await ctx.fetchText(targetUrl);
    if (res.blockedReason) {
      return makeEmptyAdapterResult('pnb-aspx-listing-only', { blockedReason: res.blockedReason });
    }
    if (res.status >= 400) {
      return makeEmptyAdapterResult('pnb-aspx-listing-only', {
        httpErrorStatus: res.status,
        healthIssue: 'http_error',
        warnings: [`PNB listing returned HTTP ${res.status} for ${targetUrl}.`],
      });
    }
    const check = validatePortalHtmlContent(res.body, source);
    if (!check.ok) {
      return makeEmptyAdapterResult('pnb-aspx-listing-only', {
        layoutDrift: true,
        healthIssue: check.issue,
        warnings: check.reason ? [check.reason] : [],
      });
    }
    const { items, excludedCount } = parsePnbListingBlocks(res.body, res.url || targetUrl);
    const warnings: string[] = [
      'Listing-only mode: PNB PDF downloads use ASP.NET __doPostBack handlers; verify official PDFs manually before approval.',
    ];
    if (excludedCount > 0) {
      warnings.push(`Filtered ${excludedCount} IBPS-allotted/joining/post-application PNB notice(s).`);
    }
    if (items.length === 0 && !isLegitimateEmptyNoticePage(res.body) && excludedCount === 0) {
      return makeEmptyAdapterResult('pnb-aspx-listing-only', {
        layoutDrift: true,
        healthIssue: 'empty_notice_list',
        warnings: ['PNB Recruitments.aspx returned HTTP 200 with 0 recognizable rptGrid entries.'],
      });
    }
    return makeEmptyAdapterResult('pnb-aspx-listing-only', {
      items: items.slice(0, ctx.maxNoticesPerSource),
      warnings,
    });
  },
};

