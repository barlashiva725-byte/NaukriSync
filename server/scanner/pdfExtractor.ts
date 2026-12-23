/**
 * Official Notification PDF Text Extractor (Pure ESM via `unpdf`)
 *
 * Safely downloads and extracts selectable text from official Indian government
 * recruitment notification PDFs without storing raw PDF binaries in Firestore.
 *
 * Safeguards:
 *   - Strict official domain allowlist on initial URL and all redirects.
 *   - Content-size cap (`SCANNER_CONFIG.http.maxResponseBytes`, default 5 MB).
 *   - `%PDF-` magic-header validation (ignores HTML error pages / login pages).
 *   - Page count and extracted text length caps to protect server memory.
 *   - Cleanly reports scanned/image-only PDFs (`scanned_or_empty`) so records
 *     remain `Pending Verification` instead of fabricating missing details.
 */

import { extractText, getDocumentProxy } from 'unpdf';
import { isAllowedOfficialUrl } from './compliance';
import { SCANNER_CONFIG } from './scannerConfig';

export type PdfExtractionStatus =
  | 'extracted'
  | 'scanned_or_empty'
  | 'blocked_domain'
  | 'not_pdf'
  | 'too_large'
  | 'failed';

export interface PdfExtractionResult {
  status: PdfExtractionStatus;
  text: string;
  totalPages: number;
  pagesExtracted: number;
  needsOcrOrManualReview: boolean;
  reason?: string;
}

const MAX_REDIRECTS = 3;
const DEFAULT_MAX_PAGES = 12;
const DEFAULT_MAX_TEXT_CHARS = 120_000;
const PDF_MAGIC = '%PDF-';

export function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  // Allow rare leading whitespace before %PDF-
  const header = Buffer.from(bytes.subarray(0, 64)).toString('ascii');
  return header.includes(PDF_MAGIC);
}

/**
 * Extracts selectable text from raw PDF bytes using `unpdf`.
 */
export async function extractTextFromPdfBytes(
  bytes: Uint8Array,
  options?: { maxResponseBytes?: number; maxPages?: number; maxTextChars?: number }
): Promise<PdfExtractionResult> {
  const maxBytes = options?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
  if (bytes.byteLength > maxBytes) {
    return {
      status: 'too_large',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      needsOcrOrManualReview: true,
      reason: `PDF size (${bytes.byteLength} bytes) exceeds cap (${maxBytes} bytes).`,
    };
  }

  if (!hasPdfMagicHeader(bytes)) {
    return {
      status: 'not_pdf',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      needsOcrOrManualReview: true,
      reason: 'Downloaded response does not have a valid %PDF- file header.',
    };
  }

  const maxPages = Math.max(1, Math.floor(options?.maxPages ?? DEFAULT_MAX_PAGES));
  const maxTextChars = Math.max(100, Math.floor(options?.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS));
  let proxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;

  try {
    // Pass a copy because pdf.js may transfer/detach the underlying ArrayBuffer
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    proxy = await getDocumentProxy(copy);
    const totalPages = proxy.numPages || 0;
    const pagesExtracted = Math.min(totalPages, maxPages);
    const targetPages = Array.from({ length: pagesExtracted }, (_, i) => i + 1);

    const { text } =
      pagesExtracted > 0
        ? await extractText(proxy, { mergePages: false, pages: targetPages })
        : { text: [] as string[] };
    const pageTexts = Array.isArray(text) ? text : [String(text ?? '')];
    const combined = pageTexts
      .join('\n\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, maxTextChars);

    if (combined.length < 40) {
      return {
        status: 'scanned_or_empty',
        text: combined,
        totalPages,
        pagesExtracted,
        needsOcrOrManualReview: true,
        reason: 'PDF contains little or no selectable text (likely scanned image PDF).',
      };
    }

    return {
      status: 'extracted',
      text: combined,
      totalPages,
      pagesExtracted,
      needsOcrOrManualReview: false,
    };
  } catch (err) {
    return {
      status: 'failed',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      needsOcrOrManualReview: true,
      reason: err instanceof Error ? err.message : 'PDF text extraction failed.',
    };
  } finally {
    const destroyable = proxy as unknown as { destroy?: () => Promise<void> } | null;
    if (destroyable && typeof destroyable.destroy === 'function') {
      try {
        await destroyable.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Fetches an official notification PDF with domain allowlist and redirect guards,
 * size cap, and timeout, then extracts its selectable text.
 */
export interface PdfFetchOptions {
  maxResponseBytes?: number;
  maxPages?: number;
  maxTextChars?: number;
  timeoutMs?: number;
  /** Optional strict per-source exact hostname allowlist. */
  allowedHostnames?: ReadonlySet<string>;
  /** Optional per-request compliance hook (robots.txt + per-host rate limiting) run on initial URL and every redirect hop. */
  beforeRequest?: (url: string) => Promise<{ allowed: boolean; reason?: string }>;
}

/**
 * Fetches an official notification PDF with domain allowlist and redirect guards,
 * per-hop robots.txt/rate-limit enforcement, size cap, and timeout covering body read,
 * then extracts its selectable text.
 */
export async function fetchAndExtractOfficialPdf(
  pdfUrl: string,
  fetchFn: typeof fetch = fetch,
  options?: PdfFetchOptions
): Promise<PdfExtractionResult> {
  const allowedHosts = options?.allowedHostnames;
  if (!isAllowedOfficialUrl(pdfUrl, allowedHosts)) {
    return {
      status: 'blocked_domain',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      needsOcrOrManualReview: true,
      reason: `Blocked non-official or unsafe PDF URL: ${pdfUrl}`,
    };
  }

  const maxBytes = options?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
  const timeoutMs = options?.timeoutMs ?? SCANNER_CONFIG.http.timeoutMs;
  const contactEmail = process.env.SCANNER_CONTACT_EMAIL?.trim();
  const userAgent = contactEmail
    ? `SarkariPath-OfficialNoticeChecker/1.0 (+mailto:${contactEmail})`
    : SCANNER_CONFIG.http.userAgent;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = pdfUrl;
    let response: Response | null = null;
    let redirectedTooMany = false;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isAllowedOfficialUrl(currentUrl, allowedHosts)) {
        return {
          status: 'blocked_domain',
          text: '',
          totalPages: 0,
          pagesExtracted: 0,
          needsOcrOrManualReview: true,
          reason: `Blocked PDF redirect to non-official domain: ${currentUrl}`,
        };
      }
      if (options?.beforeRequest) {
        const prep = await options.beforeRequest(currentUrl);
        if (!prep.allowed) {
          return {
            status: 'blocked_domain',
            text: '',
            totalPages: 0,
            pagesExtracted: 0,
            needsOcrOrManualReview: true,
            reason: prep.reason || `Blocked PDF request by robots.txt/policy: ${currentUrl}`,
          };
        }
      }
      response = await fetchFn(currentUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/pdf, application/octet-stream;q=0.8',
        },
      });

      if (response.url && !isAllowedOfficialUrl(response.url, allowedHosts)) {
        return {
          status: 'blocked_domain',
          text: '',
          totalPages: 0,
          pagesExtracted: 0,
          needsOcrOrManualReview: true,
          reason: `Blocked resolved PDF response URL: ${response.url}`,
        };
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) break;
        if (hop === MAX_REDIRECTS) {
          redirectedTooMany = true;
          break;
        }
        const nextUrl = new URL(location, currentUrl).toString();
        if (!isAllowedOfficialUrl(nextUrl, allowedHosts)) {
          return {
            status: 'blocked_domain',
            text: '',
            totalPages: 0,
            pagesExtracted: 0,
            needsOcrOrManualReview: true,
            reason: `Blocked PDF redirect to non-official domain: ${nextUrl}`,
          };
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    if (redirectedTooMany) {
      return {
        status: 'failed',
        text: '',
        totalPages: 0,
        pagesExtracted: 0,
        needsOcrOrManualReview: true,
        reason: `Too many redirects (>${MAX_REDIRECTS}) when fetching PDF: ${pdfUrl}`,
      };
    }

    if (!response || !response.ok) {
      return {
        status: 'failed',
        text: '',
        totalPages: 0,
        pagesExtracted: 0,
        needsOcrOrManualReview: true,
        reason: `HTTP ${response?.status ?? 'no-response'} when fetching PDF.`,
      };
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > maxBytes) {
        return {
          status: 'too_large',
          text: '',
          totalPages: 0,
          pagesExtracted: 0,
          needsOcrOrManualReview: true,
          reason: `PDF Content-Length (${len} bytes) exceeds cap (${maxBytes} bytes).`,
        };
      }
    }

    const arrayBuf = await response.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    if (bytes.byteLength > maxBytes) {
      return {
        status: 'too_large',
        text: '',
        totalPages: 0,
        pagesExtracted: 0,
        needsOcrOrManualReview: true,
        reason: `PDF payload (${bytes.byteLength} bytes) exceeds cap (${maxBytes} bytes).`,
      };
    }

    return await extractTextFromPdfBytes(bytes, {
      maxResponseBytes: maxBytes,
      maxPages: options?.maxPages,
      maxTextChars: options?.maxTextChars,
    });
  } catch (err) {
    return {
      status: 'failed',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      needsOcrOrManualReview: true,
      reason: err instanceof Error ? err.message : 'PDF download failed.',
    };
  } finally {
    clearTimeout(timer);
  }
}
