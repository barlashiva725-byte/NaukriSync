/**
 * Permitted Feed & Notice-Board Parsers (RSS 2.0, Atom, Official JSON API, HTML)
 *
 * Pure TypeScript parsers using safe regex/state scanning without eval or
 * headless-browser evasion. All discovered URLs are resolved against the base
 * source URL and filtered strictly through `isAllowedOfficialUrl()`.
 */

import { detectAccessChallenge, isAllowedOfficialUrl } from './compliance';
import { SCANNER_CONFIG, type RawFeedItem } from './scannerConfig';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

function stripTags(input: string): string {
  return decodeHtmlEntities(input)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveSafeUrl(
  href: string,
  baseUrl: string,
  allowedHostnames?: ReadonlySet<string>
): string {
  const cleaned = decodeHtmlEntities(href).trim();
  if (!cleaned || /^javascript:|^data:|^mailto:|^tel:/i.test(cleaned)) return '';
  try {
    const resolved = new URL(cleaned, baseUrl).toString();
    return isAllowedOfficialUrl(resolved, allowedHostnames) ? resolved : '';
  } catch {
    return '';
  }
}

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function isPdfUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    return /\.pdf(?:$|\/)/i.test(new URL(rawUrl).pathname);
  } catch {
    return /\.pdf(?:\?|\/|$)/i.test(rawUrl);
  }
}

function parseIsoDateLoose(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(trimmed);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    return isValidCalendarYmd(y, m, d) ? `${iso[1]}-${iso[2]}-${iso[3]}` : undefined;
  }

  const dmy = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/.exec(trimmed);
  if (dmy) {
    const d = Number(dmy[1]);
    const m = Number(dmy[2]);
    const y = Number(dmy[3]);
    if (isValidCalendarYmd(y, m, d)) {
      return `${dmy[3]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return undefined;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return undefined;
}

function extractTagText(block: string, tagName: string): string {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'i');
  const match = re.exec(block);
  return match ? stripTags(match[1]) : '';
}

function extractPdfLinkFromText(
  text: string,
  baseUrl: string,
  allowedHostnames?: ReadonlySet<string>
): string {
  const decoded = decodeHtmlEntities(text);
  const absMatch = /(https?:\/\/[^\s"'<>]+\.pdf(?:\/[A-Za-z0-9_-]{8,})?(?:\?[^\s"'<>]*)?)/i.exec(decoded);
  if (absMatch) return resolveSafeUrl(absMatch[1], baseUrl, allowedHostnames);
  const hrefMatch = /href=["']([^"']+\.pdf(?:\/[A-Za-z0-9_-]{8,})?(?:\?[^"']*)?)["']/i.exec(decoded);
  if (hrefMatch) return resolveSafeUrl(hrefMatch[1], baseUrl, allowedHostnames);
  return '';
}

/**
 * Parses RSS 2.0 (`<item>`) and Atom (`<entry>`) feeds into normalized `RawFeedItem`s.
 */
export function parseRssOrAtomFeed(
  xml: string,
  sourceId: string,
  baseUrl: string,
  allowedHostnames?: ReadonlySet<string>
): RawFeedItem[] {
  const items: RawFeedItem[] = [];
  const isAtom = /<entry[\s>]/i.test(xml) && !/<item[\s>]/i.test(xml);
  const blockRe = isAtom
    ? /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi
    : /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;

  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(xml)) !== null) {
    const block = match[1];
    const title = extractTagText(block, 'title');
    if (title.length < 4) continue;

    let link = '';
    if (isAtom) {
      const linkMatch = /<link[^>]+href=["']([^"']+)["'][^>]*>/i.exec(block);
      link = linkMatch ? resolveSafeUrl(linkMatch[1], baseUrl, allowedHostnames) : '';
    } else {
      link = resolveSafeUrl(extractTagText(block, 'link'), baseUrl, allowedHostnames);
    }

    const descriptionRaw = isAtom
      ? (/<(?:summary|content)[^>]*>([\s\S]*?)<\/(?:summary|content)>/i.exec(block)?.[1] ?? '')
      : (/<description[^>]*>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? '');

    const pdfFromEnc = /<enclosure[^>]+url=["']([^"']+\.pdf(?:\/[A-Za-z0-9_-]{8,})?(?:\?[^"']*)?)["']/i.exec(block);
    const officialPdfUrl =
      (pdfFromEnc ? resolveSafeUrl(pdfFromEnc[1], baseUrl, allowedHostnames) : '') ||
      (isPdfUrl(link) ? link : '') ||
      extractPdfLinkFromText(descriptionRaw, baseUrl, allowedHostnames);

    const officialUrl = link || officialPdfUrl;
    if (!officialUrl) continue;

    const pubDateRaw = extractTagText(block, isAtom ? 'updated' : 'pubDate') ||
      extractTagText(block, 'published');

    const summaryText = stripTags(descriptionRaw);

    items.push({
      sourceId,
      title: title.slice(0, 220),
      officialUrl,
      officialPdfUrl,
      publicationDate: parseIsoDateLoose(pubDateRaw),
      summaryText: summaryText.slice(0, 1500),
      rawContent: `${title}\n${summaryText}`,
      extractionSource: 'rss_feed',
    });

    if (items.length >= SCANNER_CONFIG.http.maxNoticesPerSource) break;
  }

  return items;
}

const RECRUITMENT_LINK_RE =
  /\b(recruit(?:ment|ing|ed)?|advt\.?|advertisements?|notifications?|vacanc(?:y|ies)|examinations?|corrigend(?:um|a)|addend(?:um|a)|amendments?|extended|extension|cancelled|cancellation|posts?|scientists?|engineers?|constables?|officers?|clerks?|assistants?|technicians?|apprentices?|probationary|professors?|nursing)\b/i;

export interface HtmlParseResult {
  items: RawFeedItem[];
  blockedReason: 'captcha_detected' | 'auth_required' | null;
}

export interface HtmlParseOptions {
  allowedHostnames?: ReadonlySet<string>;
  /** Allows portal-specific detail URLs even if the anchor text is short/generic (e.g. "View Advt." on UPPSC). */
  allowHrefPattern?: RegExp;
}

/**
 * Parses permitted official HTML notice boards for recruitment links and PDFs.
 * Automatically aborts if CAPTCHA or authentication walls are detected.
 */
export function parseOfficialHtmlNotices(
  html: string,
  sourceId: string,
  baseUrl: string,
  statusCode?: number,
  options?: HtmlParseOptions
): HtmlParseResult {
  const blocked = detectAccessChallenge(html, statusCode);
  if (blocked) {
    return { items: [], blockedReason: blocked };
  }

  const allowedHostnames = options?.allowedHostnames;
  const allowHrefPattern = options?.allowHrefPattern;
  const items: RawFeedItem[] = [];
  const seenUrls = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const rawHref = match[1];
    const innerText = stripTags(match[2]);
    if (innerText.length < 4) continue;

    const resolvedUrl = resolveSafeUrl(rawHref, baseUrl, allowedHostnames);
    if (!resolvedUrl || seenUrls.has(resolvedUrl)) continue;

    const isPdf = (() => {
      try {
        return /\.pdf(?:$|\/)/i.test(new URL(resolvedUrl).pathname);
      } catch {
        return /\.pdf(\?|$)/i.test(resolvedUrl);
      }
    })();
    const matchesExplicitHref = Boolean(allowHrefPattern?.test(resolvedUrl));
    if (!matchesExplicitHref && innerText.length < 8) continue;
    if (!isPdf && !matchesExplicitHref && !RECRUITMENT_LINK_RE.test(innerText)) continue;

    // Gather small surrounding snippet clamped to the same table row / list item / paragraph boundary
    // so adjacent notices or sibling corrigendum/parent links never bleed into each other's text.
    const rawBefore = html.slice(Math.max(0, match.index - 240), match.index);
    const rawAfter = html.slice(match.index + match[0].length, Math.min(html.length, match.index + match[0].length + 280));
    const prevBoundaryRe = /<(?:\/(?:li|tr|p|div|a|section|article)\b[^>]*|(?:li|tr|p|div|section|article)\b[^>]*)>/gi;
    let clampedBefore = rawBefore;
    let bMatch: RegExpExecArray | null;
    let lastBoundaryEnd = -1;
    while ((bMatch = prevBoundaryRe.exec(rawBefore)) !== null) {
      lastBoundaryEnd = bMatch.index + bMatch[0].length;
    }
    if (lastBoundaryEnd >= 0) clampedBefore = rawBefore.slice(lastBoundaryEnd);

    const nextBoundaryRe = /<(?:\/(?:li|tr|p|div|section|article)\b[^>]*|(?:li|tr|p|div|a|section|article)\b[^>]*)>/i;
    const afterBoundary = nextBoundaryRe.exec(rawAfter);
    const clampedAfter = afterBoundary ? rawAfter.slice(0, afterBoundary.index) : rawAfter;
    const contextSnippet = stripTags(`${clampedBefore}${match[0]}${clampedAfter}`);

    // Skip generic navigation anchors unless the href matches an explicit portal detail-page pattern
    if (
      !matchesExplicitHref &&
      /^(view all|read more|click here|download|home|careers|recruitment|notifications?)$/i.test(innerText)
    ) {
      continue;
    }

    const title =
      matchesExplicitHref && /^(view|view advt\.?|click here|read more|download)$/i.test(innerText) && contextSnippet.length > innerText.length
        ? contextSnippet.slice(0, 220)
        : innerText.slice(0, 220);

    seenUrls.add(resolvedUrl);
    items.push({
      sourceId,
      title,
      officialUrl: resolvedUrl,
      officialPdfUrl: isPdf ? resolvedUrl : '',
      publicationDate: parseIsoDateLoose(contextSnippet),
      summaryText: contextSnippet.slice(0, 1200),
      rawContent: `${title}\n${contextSnippet}`,
      extractionSource: 'permitted_html',
    });

    if (items.length >= SCANNER_CONFIG.http.maxNoticesPerSource) break;
  }

  return { items, blockedReason: null };
}

/**
 * Normalizes an official JSON API response containing an array of notice objects.
 */
export function parseOfficialJsonFeed(
  payload: unknown,
  sourceId: string,
  baseUrl: string,
  allowedHostnames?: ReadonlySet<string>
): RawFeedItem[] {
  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
    ? Array.isArray((payload as Record<string, unknown>).items)
      ? ((payload as Record<string, unknown>).items as unknown[])
      : Array.isArray((payload as Record<string, unknown>).notifications)
      ? ((payload as Record<string, unknown>).notifications as unknown[])
      : Array.isArray((payload as Record<string, unknown>).results)
      ? ((payload as Record<string, unknown>).results as unknown[])
      : []
    : [];

  const items: RawFeedItem[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const obj = row as Record<string, unknown>;
    const title = String(obj.title ?? obj.name ?? obj.subject ?? '').trim();
    if (title.length < 4) continue;

    const rawUrl = String(obj.officialUrl ?? obj.url ?? obj.link ?? obj.pdfUrl ?? '');
    const rawPdf = String(obj.officialPdfUrl ?? obj.pdfUrl ?? obj.pdf_url ?? '');
    const officialPdfUrl = resolveSafeUrl(rawPdf, baseUrl, allowedHostnames);
    const officialUrl = resolveSafeUrl(rawUrl, baseUrl, allowedHostnames) || officialPdfUrl;
    if (!officialUrl) continue;

    items.push({
      sourceId,
      title: title.slice(0, 220),
      officialUrl,
      officialPdfUrl,
      publicationDate: parseIsoDateLoose(
        String(obj.publicationDate ?? obj.publishedAt ?? obj.date ?? '')
      ),
      summaryText: String(obj.summary ?? obj.description ?? '').trim().slice(0, 1500),
      rawContent: JSON.stringify(obj).slice(0, 6000),
      advtNumberHint: typeof obj.advtNumber === 'string' ? obj.advtNumber : undefined,
      structuredPayload:
        obj.structuredPayload && typeof obj.structuredPayload === 'object'
          ? (obj.structuredPayload as RawFeedItem['structuredPayload'])
          : undefined,
      extractionSource: 'official_api',
    });

    if (items.length >= SCANNER_CONFIG.http.maxNoticesPerSource) break;
  }

  return items;
}
