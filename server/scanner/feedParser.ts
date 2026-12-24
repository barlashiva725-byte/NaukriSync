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
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : '';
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

function parseIsoDateLoose(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(trimmed);
  if (iso) return iso[1];

  const dmy = /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/.exec(trimmed);
  if (dmy) {
    const d = dmy[1].padStart(2, '0');
    const m = dmy[2].padStart(2, '0');
    const y = dmy[3];
    if (Number(m) >= 1 && Number(m) <= 12 && Number(d) >= 1 && Number(d) <= 31) {
      return `${y}-${m}-${d}`;
    }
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
  const match = /(https?:\/\/[^\s"'<>]+\.pdf(?:\?[^\s"'<>]*)?)/i.exec(decodeHtmlEntities(text));
  if (match) return resolveSafeUrl(match[1], baseUrl, allowedHostnames);
  const hrefMatch = /href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/i.exec(text);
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

    const pdfFromEnc = /<enclosure[^>]+url=["']([^"']+\.pdf(?:\?[^"']*)?)["']/i.exec(block);
    const officialPdfUrl =
      (pdfFromEnc ? resolveSafeUrl(pdfFromEnc[1], baseUrl, allowedHostnames) : '') ||
      (link.toLowerCase().includes('.pdf') ? link : '') ||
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
