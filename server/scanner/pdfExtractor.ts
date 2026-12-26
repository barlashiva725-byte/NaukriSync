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
import { createSafeHttpFetch } from './networkGuard';
import { SCANNER_CONFIG } from './scannerConfig';

export type PdfExtractionStatus =
  | 'extracted'
  | 'scanned_or_empty'
  | 'blocked_domain'
  | 'not_pdf'
  | 'too_large'
  | 'failed';

export type PdfFailureKind =
  | 'blocked_domain'
  | 'redirect_loop'
  | 'inaccessible'
  | 'timeout'
  | 'cancelled'
  | 'too_large'
  | 'empty_body'
  | 'not_pdf'
  | 'scanned_or_empty'
  | 'corrupt'
  | 'parse_error';

export interface PdfPageText {
  pageNumber: number;
  text: string;
}

export type PdfQuality =
  | 'readable'
  | 'partial'
  | 'scanned_or_empty'
  | 'image_only_suspected'
  | 'corrupt'
  | 'too_large'
  | 'empty_body'
  | 'not_pdf'
  | 'inaccessible'
  | 'timeout'
  | 'cancelled'
  | 'redirect_loop'
  | 'blocked_domain';

export interface PdfExtractionResult {
  status: PdfExtractionStatus;
  failureKind?: PdfFailureKind;
  pdfQuality?: PdfQuality;
  text: string;
  pages?: PdfPageText[];
  totalPages: number;
  pagesExtracted: number;
  extractedPageNumbers?: number[];
  isComplete?: boolean;
  truncated?: boolean;
  needsOcrOrManualReview: boolean;
  reason?: string;
  selectionStrategy?: PdfPageSelectionStrategy;
  tocDetected?: boolean;
  printedPageOffset?: number | null;
  offsetCalibrationReason?: string;
  offsetCalibrationEvidence?: Array<{ physicalPage: number; printedPage: number; marker: string }>;
  pageSelectionReasons?: PdfPageSelectionReason[];
  tocEntriesFound?: PdfTocEntry[];
}

export type PdfPageSelectionStrategy =
  | 'full_document'
  | 'toc_guided'
  | 'heading_guided'
  | 'priority_explicit'
  | 'balanced_head_tail'
  | 'sequential_tiny_cap';

export interface PdfPageSelectionReason {
  pageNumber: number;
  reason: string;
  section?: string;
}

export interface PdfTocEntry {
  heading: string;
  section: PrioritySectionKey;
  printedPage: number;
  physicalPage?: number;
  reliable: boolean;
  source: 'text_toc' | 'pdf_outline';
}

export type PrioritySectionKey =
  | 'important_dates'
  | 'online_registration'
  | 'vacancies'
  | 'eligibility'
  | 'age_limit'
  | 'education'
  | 'how_to_apply'
  | 'corrigendum'
  | 'instructions';

export interface PdfPageSelectionPlan {
  pageNumbers: number[];
  strategy: PdfPageSelectionStrategy;
  tocDetected: boolean;
  printedPageOffset: number | null;
  reasons: PdfPageSelectionReason[];
  tocEntries: PdfTocEntry[];
}

const MAX_REDIRECTS = 3;
const DEFAULT_MAX_PAGES = 16;
const HARD_MAX_PAGES = 40;
const DEFAULT_MAX_TEXT_CHARS = 180_000;
const PDF_MAGIC = '%PDF-';

const PRIORITY_SECTION_DEFS: ReadonlyArray<{
  key: PrioritySectionKey;
  rank: number;
  regex: RegExp;
  label: string;
}> = [
  { key: 'important_dates', rank: 1, regex: /\b(?:important\s+dates?|schedule\s+of\s+events?|key\s+dates?|crucial\s+dates?|tentative\s+schedule)\b/i, label: 'Important Dates / Schedule' },
  { key: 'online_registration', rank: 2, regex: /\b(?:online\s+registration|application\s+(?:window|schedule|period)|opening\s+and\s+closing\s+dates?)\b/i, label: 'Online Registration' },
  { key: 'vacancies', rank: 3, regex: /\b(?:vacanc(?:y|ies)|break[\s-]*up\s+of\s+(?:vacanc|posts?)|details?\s+of\s+(?:posts?|vacanc)|number\s+of\s+posts?)\b/i, label: 'Vacancies' },
  { key: 'eligibility', rank: 4, regex: /\b(?:eligibility\s+(?:criteria|conditions?|requirements?))\b/i, label: 'Eligibility Criteria' },
  { key: 'age_limit', rank: 5, regex: /\b(?:age\s+limit|age\s+relaxation|upper\s+age)\b/i, label: 'Age Limit' },
  { key: 'education', rank: 6, regex: /\b(?:educational\s+qualification|essential\s+qualification|academic\s+qualification|qualification\s*(?:&|and)\s*experience)\b/i, label: 'Educational Qualification' },
  { key: 'how_to_apply', rank: 7, regex: /\b(?:how\s+to\s+apply|mode\s+of\s+application|submission\s+of\s+(?:online\s+)?application)\b/i, label: 'How to Apply' },
  { key: 'corrigendum', rank: 8, regex: /\b(?:corrigend(?:um|a)|addend(?:um|a)|amendment|errata)\b/i, label: 'Corrigendum' },
  { key: 'instructions', rank: 9, regex: /\b(?:important\s+instructions?|general\s+instructions?|general\s+conditions?)\b/i, label: 'Important Instructions' },
];

const SECTION_RANK_MAP = new Map<PrioritySectionKey, number>(
  PRIORITY_SECTION_DEFS.map((d) => [d.key, d.rank])
);

const TOC_HEADER_RE =
  /(?:\b(?:table\s+of\s+contents?|contents|index\s+of\s+(?:contents?|sections?))\b|(?:^|\n)\s*index\s*(?:$|\n))/i;

function classifyPrioritySection(text: string): { key: PrioritySectionKey; label: string } | null {
  for (const def of PRIORITY_SECTION_DEFS) {
    if (def.regex.test(text)) {
      return { key: def.key, label: def.label };
    }
  }
  return null;
}

/**
 * Infers printed-page-to-physical-PDF-page offset (`physicalPage = printedPage + offset`)
 * using explicit page markers ("Page 1 of 40", "- 2 -", or leading/trailing standalone number).
 * Requires at least 2 agreeing physical pages (or 1 explicit "Page N of TOTAL" matching totalPages)
 * and rejects implausible offsets (`< 0` or `> 12`).
 */
export function detectPrintedPageOffset(
  pages: readonly PdfPageText[],
  totalPages: number
): number | null {
  const offsetVotes = new Map<number, number>();
  let explicitTotalOffset: number | null = null;

  for (const p of pages) {
    const text = (p.text ?? '').trim();
    if (!text) continue;

    // Strongest pattern: "Page X of Y" where Y is close to totalPages
    const ofMatch = /\bpage\s+(\d{1,3})\s*(?:of|\/)\s*(\d{1,3})\b/i.exec(text);
    if (ofMatch) {
      const printed = Number(ofMatch[1]);
      const declaredTotal = Number(ofMatch[2]);
      const offset = p.pageNumber - printed;
      if (
        printed >= 1 &&
        declaredTotal >= 1 &&
        offset >= 0 &&
        offset <= 12 &&
        Math.abs(declaredTotal + offset - totalPages) <= 1
      ) {
        offsetVotes.set(offset, (offsetVotes.get(offset) ?? 0) + 2);
        explicitTotalOffset = offset;
        continue;
      }
    }

    // Secondary pattern: standalone "- N -" or "Page N" at very top or bottom of page
    const head = text.slice(0, 60);
    const tail = text.slice(Math.max(0, text.length - 60));
    const edgeMatch =
      /(?:^|\n)\s*(?:page\s+(\d{1,3})|[-–]\s*(\d{1,3})\s*[-–]|go\s+to\s+index\s+(\d{1,3}))\s*(?:$|\n)/i.exec(head) ||
      /(?:^|\n)\s*(?:page\s+(\d{1,3})|[-–]\s*(\d{1,3})\s*[-–]|go\s+to\s+index\s+(\d{1,3}))\s*(?:$|\n)/i.exec(tail);
    if (edgeMatch) {
      const printed = Number(edgeMatch[1] || edgeMatch[2] || edgeMatch[3]);
      const offset = p.pageNumber - printed;
      if (printed >= 1 && printed <= totalPages && offset >= 0 && offset <= 12) {
        offsetVotes.set(offset, (offsetVotes.get(offset) ?? 0) + 1);
      }
    }
  }

  let bestOffset: number | null = null;
  let bestVotes = 0;
  for (const [offset, votes] of offsetVotes.entries()) {
    if (votes > bestVotes) {
      bestVotes = votes;
      bestOffset = offset;
    }
  }
  if (bestVotes >= 2) return bestOffset;
  if (explicitTotalOffset !== null) return explicitTotalOffset;
  return null;
}

const SINGLE_PAGE_EDGE_MARKER_RE =
  /(?:^|\n)\s*(?:page\s+(\d{1,3})|[-–]\s*(\d{1,3})\s*[-–]|go\s+to\s+index\s+(\d{1,3}))\s*(?:$|\n)/i;

function extractPageOffsetMarker(page: PdfPageText, totalPages: number): {
  physicalPage: number;
  printedPage: number;
  marker: string;
  offset: number;
} | null {
  const text = (page.text ?? '').trim();
  if (!text) return null;
  const totalMatch = /\bpage\s+(\d{1,3})\s+of\s+(\d{1,3})\b/i.exec(text);
  if (totalMatch) {
    const printed = Number(totalMatch[1]);
    const declaredTotal = Number(totalMatch[2]);
    const offset = page.pageNumber - printed;
    if (declaredTotal === totalPages && printed >= 1 && printed <= totalPages && offset >= 0 && offset <= 12) {
      return { physicalPage: page.pageNumber, printedPage: printed, marker: totalMatch[0].trim(), offset };
    }
  }
  const head = text.slice(0, 60);
  const tail = text.slice(Math.max(0, text.length - 60));
  const edgeMatch = SINGLE_PAGE_EDGE_MARKER_RE.exec(head) || SINGLE_PAGE_EDGE_MARKER_RE.exec(tail);
  if (edgeMatch) {
    const printed = Number(edgeMatch[1] || edgeMatch[2] || edgeMatch[3]);
    const offset = page.pageNumber - printed;
    if (printed >= 1 && printed <= totalPages && offset >= 0 && offset <= 12) {
      return { physicalPage: page.pageNumber, printedPage: printed, marker: edgeMatch[0].trim(), offset };
    }
  }
  return null;
}

export function calibratePrintedPageOffsetWithEvidence(
  pages: readonly PdfPageText[],
  totalPages: number
): {
  offset: number | null;
  reason: string;
  evidence: Array<{ physicalPage: number; printedPage: number; marker: string }>;
} {
  const evidence: Array<{ physicalPage: number; printedPage: number; marker: string }> = [];
  const offsetVotes = new Map<number, number>();
  let explicitTotalOffset: number | null = null;
  let explicitTotalMarker = '';

  for (const p of pages) {
    const m = extractPageOffsetMarker(p, totalPages);
    if (!m) continue;
    evidence.push({ physicalPage: m.physicalPage, printedPage: m.printedPage, marker: m.marker });
    offsetVotes.set(m.offset, (offsetVotes.get(m.offset) ?? 0) + 1);
    if (/\bof\s+\d+\b/i.test(m.marker) && explicitTotalOffset === null) {
      explicitTotalOffset = m.offset;
      explicitTotalMarker = m.marker;
    }
  }

  // Reject inconsistent offsets if two different offsets both have votes and neither wins strictly
  const sortedVotes = Array.from(offsetVotes.entries()).sort((a, b) => b[1] - a[1]);
  if (sortedVotes.length > 0) {
    const [topOffset, topVotes] = sortedVotes[0];
    const secondVotes = sortedVotes[1]?.[1] ?? 0;
    if (topVotes >= 2 && topVotes > secondVotes) {
      return {
        offset: topOffset,
        reason: `Calibrated offset +${topOffset} from ${topVotes} agreeing printed-page markers.`,
        evidence,
      };
    }
    if (sortedVotes.length > 1 && topVotes === secondVotes) {
      return {
        offset: null,
        reason: `Conflicting printed-page offset candidates (${sortedVotes.map(([o, v]) => `+${o}:${v}`).join(', ')}); left unresolved.`,
        evidence,
      };
    }
  }
  if (explicitTotalOffset !== null) {
    return {
      offset: explicitTotalOffset,
      reason: `Calibrated offset +${explicitTotalOffset} from explicit marker "${explicitTotalMarker}".`,
      evidence,
    };
  }
  if (evidence.length === 1) {
    return {
      offset: null,
      reason: `Single printed-page marker (${evidence[0].marker} on physical page ${evidence[0].physicalPage}) insufficient for calibration.`,
      evidence,
    };
  }
  return {
    offset: null,
    reason: 'No reliable printed-page markers found.',
    evidence: [],
  };
}

/**
 * Parses Table of Contents entries from early PDF pages (pages 1–4) and maps
 * printed page numbers to physical 1-based PDF page indexes when reliable.
 */
export function parsePdfTocEntries(
  candidatePages: readonly PdfPageText[],
  totalPages: number,
  explicitOffset?: number | null
): { tocDetected: boolean; reliable: boolean; printedPageOffset: number | null; entries: PdfTocEntry[] } {
  const earlyPages = candidatePages.filter((p) => p.pageNumber >= 1 && p.pageNumber <= 4);
  if (earlyPages.length === 0) {
    return { tocDetected: false, reliable: false, printedPageOffset: null, entries: [] };
  }

  const inferredOffset =
    explicitOffset !== undefined ? explicitOffset : detectPrintedPageOffset(earlyPages, totalPages);

  const rawEntries: Array<{ heading: string; section: PrioritySectionKey; printedPage: number; hasLeader: boolean }> = [];
  let sawTocHeader = false;

  for (const page of earlyPages) {
    const raw = (page.text ?? '').trim();
    if (!raw) continue;
    if (TOC_HEADER_RE.test(raw)) sawTocHeader = true;

    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const hasLineBreaks = lines.length >= 3;

    if (hasLineBreaks) {
      for (const line of lines) {
        if (line.length < 6 || line.length > 160) continue;
        // Skip header row like "S.No | Particulars | Page No."
        if (/^s\.?\s*no\.?\b/i.test(line) && /\bpage\b/i.test(line)) continue;
        const m = /^(?:(?:[A-Z]\.\s*(?:[IVXLCDM]+\s*)?(?:\([ivx\d]+\)\s*)?)|\d{1,2}[.)]\s*)?([A-Za-z][A-Za-z0-9 &(),/'’\-]{3,95}?)(\s*[.·•_\-]{2,}\s*|\s+|\s*\|\s*)(\d{1,3})\s*$/.exec(line);
        if (!m) continue;
        const heading = m[1].trim();
        const sep = m[2];
        const printedPage = Number(m[3]);
        if (!Number.isInteger(printedPage) || printedPage < 1 || printedPage > totalPages) continue;
        const sec = classifyPrioritySection(heading);
        if (!sec) continue;
        rawEntries.push({
          heading,
          section: sec.key,
          printedPage,
          hasLeader: /[.·•_\-|]/.test(sep),
        });
      }
    } else if (sawTocHeader) {
      // Flattened single-line `unpdf` TOC fallback (requires explicit TOC header!)
      const flatRe = /([A-Za-z][A-Za-z0-9 &(),/'’\-]{3,65}?)\s*(?:[.·•_]{2,}|\s+)\s*(\d{1,3})(?=\s+[A-Z]|\s*$)/g;
      let fm: RegExpExecArray | null;
      while ((fm = flatRe.exec(raw)) !== null) {
        const heading = fm[1].trim();
        const printedPage = Number(fm[2]);
        if (!Number.isInteger(printedPage) || printedPage < 1 || printedPage > totalPages) continue;
        const sec = classifyPrioritySection(heading);
        if (!sec) continue;
        rawEntries.push({
          heading,
          section: sec.key,
          printedPage,
          hasLeader: /[.·•_]/.test(fm[0]),
        });
      }
    }
  }

  // Deduplicate by (section, printedPage)
  const seenKey = new Set<string>();
  const deduped = rawEntries.filter((e) => {
    const k = `${e.section}|${e.printedPage}`;
    if (seenKey.has(k)) return false;
    seenKey.add(k);
    return true;
  });

  if (deduped.length === 0) {
    return { tocDetected: sawTocHeader, reliable: false, printedPageOffset: inferredOffset, entries: [] };
  }

  // Require either an explicit TOC header OR >= 2 entries with leaders
  const leaderCount = deduped.filter((e) => e.hasLeader).length;
  const hasStrongSignal = sawTocHeader || leaderCount >= 2 || (deduped.length >= 3);
  if (!hasStrongSignal) {
    return {
      tocDetected: false,
      reliable: false,
      printedPageOffset: inferredOffset,
      entries: [],
    };
  }

  // Monotonicity / sanity check: reject scrambled or out-of-range page mappings
  let inversions = 0;
  for (let i = 1; i < deduped.length; i++) {
    if (deduped[i].printedPage < deduped[i - 1].printedPage) inversions++;
  }
  const offsetToApply = inferredOffset ?? 0;
  const mapped: PdfTocEntry[] = deduped.map((e) => {
    const physical = e.printedPage + offsetToApply;
    const inBounds = physical >= 1 && physical <= totalPages;
    return {
      heading: e.heading,
      section: e.section,
      printedPage: e.printedPage,
      physicalPage: inBounds ? physical : undefined,
      reliable: inBounds && inversions <= 1,
      source: 'text_toc',
    };
  });

  const validMapped = mapped.filter((m) => m.reliable && m.physicalPage !== undefined);
  const reliable = validMapped.length >= 1 && inversions <= 1;

  return {
    tocDetected: true,
    reliable,
    printedPageOffset: inferredOffset,
    entries: mapped,
  };
}

/**
 * Heading-based fallback detector for PDFs without a Table of Contents.
 * Identifies pages containing explicit priority recruitment section headings.
 */
export function detectPriorityHeadingPages(
  pages: readonly PdfPageText[]
): Array<{ pageNumber: number; section: PrioritySectionKey; heading: string }> {
  const hits: Array<{ pageNumber: number; section: PrioritySectionKey; heading: string }> = [];
  const seen = new Set<string>();

  for (const page of pages) {
    const lines = (page.text ?? '')
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => l.length >= 4 && l.length <= 120);

    for (const line of lines) {
      // Favor heading-like lines (numbered, short uppercase/titlecase, or colon-terminated)
      const looksLikeHeading =
        /^(?:\d{1,2}(?:\.\d{1,2})?[.)]?\s+|[A-Z][A-Z0-9 &(),/\-:]{4,80}$|[A-Z][A-Za-z0-9 &(),/'’\-]{3,75}:?$)/.test(
          line
        ) && !/[.;]\s+[a-z]/.test(line);
      if (!looksLikeHeading) continue;
      const sec = classifyPrioritySection(line);
      if (!sec) continue;
      const key = `${page.pageNumber}|${sec.key}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        pageNumber: page.pageNumber,
        section: sec.key,
        heading: line.slice(0, 100),
      });
    }
  }

  return hits.sort(
    (a, b) =>
      (SECTION_RANK_MAP.get(a.section) ?? 99) - (SECTION_RANK_MAP.get(b.section) ?? 99) ||
      a.pageNumber - b.pageNumber
  );
}

/**
 * Plans which physical PDF pages to extract deterministically, strictly bounded by
 * `min(maxPages, HARD_MAX_PAGES = 40)`. Records selection strategy and per-page reasons.
 */
export function planPdfPageSelection(
  totalPages: number,
  maxPages: number,
  options?: {
    priorityPageNumbers?: readonly number[];
    tocEntries?: readonly PdfTocEntry[];
    headingPages?: ReadonlyArray<{ pageNumber: number; section: PrioritySectionKey; heading: string }>;
    printedPageOffset?: number | null;
    tocDetected?: boolean;
  }
): PdfPageSelectionPlan {
  if (totalPages <= 0) {
    return {
      pageNumbers: [],
      strategy: 'full_document',
      tocDetected: Boolean(options?.tocDetected),
      printedPageOffset: options?.printedPageOffset ?? null,
      reasons: [],
      tocEntries: options?.tocEntries ? [...options.tocEntries] : [],
    };
  }

  const effectiveMax = Math.max(1, Math.min(Math.floor(maxPages), HARD_MAX_PAGES));
  if (totalPages <= effectiveMax) {
    const pageNumbers = Array.from({ length: totalPages }, (_, i) => i + 1);
    return {
      pageNumbers,
      strategy: 'full_document',
      tocDetected: Boolean(options?.tocDetected),
      printedPageOffset: options?.printedPageOffset ?? null,
      reasons: pageNumbers.map((p) => ({ pageNumber: p, reason: 'full_document_within_cap' })),
      tocEntries: options?.tocEntries ? [...options.tocEntries] : [],
    };
  }

  if (effectiveMax < 6) {
    const pageNumbers = Array.from({ length: effectiveMax }, (_, i) => i + 1);
    return {
      pageNumbers,
      strategy: 'sequential_tiny_cap',
      tocDetected: Boolean(options?.tocDetected),
      printedPageOffset: options?.printedPageOffset ?? null,
      reasons: pageNumbers.map((p) => ({ pageNumber: p, reason: 'leading_page_tiny_cap' })),
      tocEntries: options?.tocEntries ? [...options.tocEntries] : [],
    };
  }

  const pageMap = new Map<number, PdfPageSelectionReason>();
  const addPage = (p: number, reason: string, section?: string): boolean => {
    if (!Number.isInteger(p) || p < 1 || p > totalPages) return false;
    if (pageMap.has(p)) return false;
    if (pageMap.size >= effectiveMax) return false;
    pageMap.set(p, { pageNumber: p, reason, ...(section ? { section } : {}) });
    return true;
  };

  const explicitPriority = options?.priorityPageNumbers ?? [];
  const reliableToc = (options?.tocEntries ?? [])
    .filter((e) => e.reliable && typeof e.physicalPage === 'number' && e.physicalPage >= 1 && e.physicalPage <= totalPages)
    .sort(
      (a, b) =>
        (SECTION_RANK_MAP.get(a.section) ?? 99) - (SECTION_RANK_MAP.get(b.section) ?? 99) ||
        (a.physicalPage ?? 0) - (b.physicalPage ?? 0)
    );
  const headingHits = options?.headingPages ?? [];

  // 1. Explicit caller priority pages
  if (explicitPriority.length > 0) {
    const tailCount = 3;
    const minHeadCount = Math.min(4, effectiveMax - tailCount);
    for (let p = 1; p <= minHeadCount; p++) addPage(p, 'leading_cover_or_summary');
    for (let p = Math.max(1, totalPages - tailCount + 1); p <= totalPages; p++) {
      addPage(p, 'trailing_deadline_or_signature');
    }
    for (const p of explicitPriority) addPage(p, 'explicit_priority_page');
    for (let p = minHeadCount + 1; p <= totalPages && pageMap.size < effectiveMax; p++) {
      addPage(p, 'deterministic_front_fill');
    }
    const sorted = Array.from(pageMap.values()).sort((a, b) => a.pageNumber - b.pageNumber);
    return {
      pageNumbers: sorted.map((r) => r.pageNumber),
      strategy: 'priority_explicit',
      tocDetected: Boolean(options?.tocDetected),
      printedPageOffset: options?.printedPageOffset ?? null,
      reasons: sorted,
      tocEntries: options?.tocEntries ? [...options.tocEntries] : [],
    };
  }

  // 2. Reliable TOC-guided / PDF-outline-guided selection
  if (reliableToc.length > 0) {
    const tailCount = 3;
    const minHeadCount = Math.min(4, effectiveMax - tailCount);
    for (let p = 1; p <= minHeadCount; p++) addPage(p, 'leading_cover_or_toc');
    for (let p = Math.max(1, totalPages - tailCount + 1); p <= totalPages; p++) {
      addPage(p, 'trailing_deadline_or_signature');
    }
    for (const entry of reliableToc) {
      if (entry.physicalPage !== undefined) {
        addPage(
          entry.physicalPage,
          `${entry.source}:${entry.heading.slice(0, 48)} (printed=${entry.printedPage}, physical=${entry.physicalPage})`,
          entry.section
        );
      }
    }
    for (let p = minHeadCount + 1; p <= totalPages && pageMap.size < effectiveMax; p++) {
      addPage(p, 'deterministic_front_fill');
    }
    const sorted = Array.from(pageMap.values()).sort((a, b) => a.pageNumber - b.pageNumber);
    return {
      pageNumbers: sorted.map((r) => r.pageNumber),
      strategy: 'toc_guided',
      tocDetected: true,
      printedPageOffset: options?.printedPageOffset ?? null,
      reasons: sorted,
      tocEntries: options?.tocEntries ? [...options.tocEntries] : [],
    };
  }

  // 3. Heading-guided fallback (no TOC available)
  if (headingHits.length > 0) {
    const tailCount = 3;
    const minHeadCount = Math.min(4, effectiveMax - tailCount);
    for (let p = 1; p <= minHeadCount; p++) addPage(p, 'leading_cover_or_summary');
    for (let p = Math.max(1, totalPages - tailCount + 1); p <= totalPages; p++) {
      addPage(p, 'trailing_deadline_or_signature');
    }
    for (const hit of headingHits) {
      addPage(hit.pageNumber, `heading_detected:${hit.heading.slice(0, 48)}`, hit.section);
    }
    for (let p = minHeadCount + 1; p <= totalPages && pageMap.size < effectiveMax; p++) {
      addPage(p, 'deterministic_front_fill');
    }
    const sorted = Array.from(pageMap.values()).sort((a, b) => a.pageNumber - b.pageNumber);
    return {
      pageNumbers: sorted.map((r) => r.pageNumber),
      strategy: 'heading_guided',
      tocDetected: Boolean(options?.tocDetected),
      printedPageOffset: options?.printedPageOffset ?? null,
      reasons: sorted,
      tocEntries: options?.tocEntries ? [...options.tocEntries] : [],
    };
  }

  // 4. Deterministic balanced head-and-tail fallback (preserves Phase 4.9 contract!)
  const headCount = Math.ceil(effectiveMax / 2);
  const tailCount = effectiveMax - headCount;
  for (let p = 1; p <= headCount; p++) addPage(p, 'balanced_head');
  for (let p = Math.max(headCount + 1, totalPages - tailCount + 1); p <= totalPages; p++) {
    addPage(p, 'balanced_tail');
  }
  const sorted = Array.from(pageMap.values()).sort((a, b) => a.pageNumber - b.pageNumber);
  return {
    pageNumbers: sorted.map((r) => r.pageNumber),
    strategy: 'balanced_head_tail',
    tocDetected: Boolean(options?.tocDetected),
    printedPageOffset: options?.printedPageOffset ?? null,
    reasons: sorted,
    tocEntries: options?.tocEntries ? [...options.tocEntries] : [],
  };
}

export function selectTargetedPageNumbers(
  totalPages: number,
  maxPages: number,
  priorityPageNumbers: readonly number[] = []
): number[] {
  return planPdfPageSelection(totalPages, maxPages, { priorityPageNumbers }).pageNumbers;
}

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
  options?: {
    maxResponseBytes?: number;
    maxPages?: number;
    maxTextChars?: number;
    priorityPageNumbers?: readonly number[];
    signal?: AbortSignal;
  }
): Promise<PdfExtractionResult> {
  if (options?.signal?.aborted) {
    return {
      status: 'failed',
      failureKind: 'cancelled',
      pdfQuality: 'cancelled',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      extractedPageNumbers: [],
      isComplete: false,
      truncated: false,
      needsOcrOrManualReview: false,
      reason:
        options.signal.reason instanceof Error
          ? options.signal.reason.message
          : 'EXECUTION_CANCELLED: aborted before PDF extraction.',
    };
  }
  const maxBytes = options?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
  if (bytes.byteLength === 0) {
    return {
      status: 'failed',
      failureKind: 'empty_body',
      pdfQuality: 'empty_body',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      extractedPageNumbers: [],
      isComplete: false,
      truncated: false,
      needsOcrOrManualReview: true,
      reason: 'Downloaded PDF response body is empty (0 bytes).',
    };
  }

  if (bytes.byteLength > maxBytes) {
    return {
      status: 'too_large',
      failureKind: 'too_large',
      pdfQuality: 'too_large',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      extractedPageNumbers: [],
      isComplete: false,
      truncated: true,
      needsOcrOrManualReview: true,
      reason: `PDF size (${bytes.byteLength} bytes) exceeds cap (${maxBytes} bytes).`,
    };
  }

  if (!hasPdfMagicHeader(bytes)) {
    return {
      status: 'not_pdf',
      failureKind: 'not_pdf',
      pdfQuality: 'not_pdf',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      extractedPageNumbers: [],
      isComplete: false,
      truncated: false,
      needsOcrOrManualReview: true,
      reason: 'Downloaded response does not have a valid %PDF- file header.',
    };
  }

  const maxPages = Math.max(1, Math.min(Math.floor(options?.maxPages ?? DEFAULT_MAX_PAGES), HARD_MAX_PAGES));
  const maxTextChars = Math.max(100, Math.floor(options?.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS));
  let proxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;

  try {
    // Pass a copy because pdf.js may transfer/detach the underlying ArrayBuffer
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    proxy = await getDocumentProxy(copy);
    const totalPages = proxy.numPages || 0;

    // Best-effort extraction of embedded PDF outline bookmarks (no page stream decoding cost)
    const outlineEntries: PdfTocEntry[] = [];
    const proxyWithOutline = proxy as unknown as {
      getOutline?: () => Promise<Array<{ title?: string; dest?: unknown; items?: unknown[] }> | null>;
      getDestination?: (dest: string) => Promise<unknown[] | null>;
      getPageIndex?: (ref: unknown) => Promise<number>;
    };
    if (totalPages > maxPages && maxPages >= 6 && !(options?.priorityPageNumbers?.length)) {
      try {
        if (typeof proxyWithOutline.getOutline === 'function' && typeof proxyWithOutline.getPageIndex === 'function') {
          const outline = await proxyWithOutline.getOutline();
          const flatten = (nodes: Array<{ title?: string; dest?: unknown; items?: unknown[] }>): Array<{ title: string; dest: unknown }> => {
            const out: Array<{ title: string; dest: unknown }> = [];
            for (const n of nodes) {
              if (n.title && n.dest) out.push({ title: String(n.title).trim(), dest: n.dest });
              if (Array.isArray(n.items) && n.items.length > 0) {
                out.push(...flatten(n.items as Array<{ title?: string; dest?: unknown; items?: unknown[] }>));
              }
              if (out.length >= 60) break;
            }
            return out;
          };
          if (Array.isArray(outline) && outline.length > 0) {
            for (const item of flatten(outline)) {
              const sec = classifyPrioritySection(item.title);
              if (!sec) continue;
              let destArr: unknown[] | null = null;
              if (Array.isArray(item.dest)) {
                destArr = item.dest;
              } else if (typeof item.dest === 'string' && typeof proxyWithOutline.getDestination === 'function') {
                destArr = await proxyWithOutline.getDestination(item.dest);
              }
              const pageRef = destArr?.[0];
              if (pageRef) {
                const idx = await proxyWithOutline.getPageIndex(pageRef);
                const physical = idx + 1;
                if (Number.isInteger(physical) && physical >= 1 && physical <= totalPages) {
                  outlineEntries.push({
                    heading: item.title.slice(0, 100),
                    section: sec.key,
                    printedPage: physical,
                    physicalPage: physical,
                    reliable: true,
                    source: 'pdf_outline',
                  });
                }
              }
            }
          }
        }
      } catch {
        // Outline parsing is strictly best-effort; fall back to text TOC / balanced selection
      }
    }

    const fetchedTextByPage = new Map<number, string>();
    const fetchPageTexts = async (pageNums: number[]) => {
      const missing = pageNums.filter((p) => !fetchedTextByPage.has(p));
      if (missing.length === 0) return;
      const { text } = await extractText(proxy!, { mergePages: false, pages: missing });
      const rawArr = Array.isArray(text) ? text : [String(text ?? '')];
      for (let i = 0; i < missing.length; i++) {
        const normalized = String(rawArr[i] ?? '')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        fetchedTextByPage.set(missing[i], normalized);
      }
    };

    let plan: PdfPageSelectionPlan;
    let offsetCalibrationReason: string | undefined;
    let offsetCalibrationEvidence: Array<{ physicalPage: number; printedPage: number; marker: string }> | undefined;
    if (options?.priorityPageNumbers?.length) {
      plan = planPdfPageSelection(totalPages, maxPages, {
        priorityPageNumbers: options.priorityPageNumbers,
      });
    } else if (totalPages <= maxPages || maxPages < 6) {
      plan = planPdfPageSelection(totalPages, maxPages);
    } else {
      // Two-pass TOC inspection inside leading 4 pages (already budgeted inside maxPages)
      const headProbePages = Array.from({ length: Math.min(4, totalPages) }, (_, i) => i + 1);
      await fetchPageTexts(headProbePages);
      let headTexts: PdfPageText[] = headProbePages.map((p) => ({
        pageNumber: p,
        text: fetchedTextByPage.get(p) ?? '',
      }));
      let calibration = calibratePrintedPageOffsetWithEvidence(headTexts, totalPages);

      // Phase 4.15: If physical page 4 carries a single reliable printed-page marker (e.g. IBPS "GO TO INDEX 1")
      // and offset is still uncalibrated, probe ONLY physical page 5 (already within maxPages >= 6 budget, 0 extra HTTP requests).
      const page4 = headTexts.find((p) => p.pageNumber === 4);
      const page4HasMarker = Boolean(page4 && extractPageOffsetMarker(page4, totalPages));
      if (calibration.offset === null && page4HasMarker && totalPages >= 5 && maxPages >= 6) {
        await fetchPageTexts([5]);
        headTexts = [...headTexts, { pageNumber: 5, text: fetchedTextByPage.get(5) ?? '' }];
        calibration = calibratePrintedPageOffsetWithEvidence(headTexts, totalPages);
      }

      offsetCalibrationReason = calibration.reason;
      offsetCalibrationEvidence = calibration.evidence.length > 0 ? calibration.evidence : undefined;

      const tocRes = parsePdfTocEntries(headTexts, totalPages, calibration.offset);
      const combinedTocEntries: PdfTocEntry[] = [
        ...(tocRes.reliable ? tocRes.entries : []),
        ...outlineEntries,
      ];

      if (combinedTocEntries.length > 0) {
        plan = planPdfPageSelection(totalPages, maxPages, {
          tocEntries: combinedTocEntries,
          printedPageOffset: calibration.offset,
          tocDetected: tocRes.tocDetected || outlineEntries.length > 0,
        });
      } else {
        plan = planPdfPageSelection(totalPages, maxPages, {
          printedPageOffset: calibration.offset,
          tocDetected: tocRes.tocDetected,
        });
      }
    }

    const targetPages = plan.pageNumbers;
    const pagesExtracted = targetPages.length;
    if (options?.signal?.aborted) {
      return {
        status: 'failed',
        failureKind: 'cancelled',
        pdfQuality: 'cancelled',
        text: '',
        totalPages,
        pagesExtracted: 0,
        extractedPageNumbers: [],
        isComplete: false,
        truncated: false,
        needsOcrOrManualReview: false,
        reason:
          options.signal.reason instanceof Error
            ? options.signal.reason.message
            : 'EXECUTION_CANCELLED: aborted during PDF extraction.',
      };
    }
    await fetchPageTexts(targetPages);

    // Map each extracted page strictly to its real 1-based PDF page number
    const pages: PdfPageText[] = [];
    let totalChars = 0;
    let textTruncated = false;
    for (const pageNum of targetPages) {
      const normalized = fetchedTextByPage.get(pageNum) ?? '';
      const remaining = maxTextChars - totalChars;
      if (remaining <= 0) {
        if (normalized.length > 0) textTruncated = true;
        break;
      }
      const sliced = normalized.length > remaining ? normalized.slice(0, remaining) : normalized;
      if (normalized.length > remaining) textTruncated = true;
      pages.push({ pageNumber: pageNum, text: sliced });
      totalChars += sliced.length;
    }

    // For full documents, record lightweight TOC metadata from leading pages too
    let tocDetectedFinal = plan.tocDetected;
    let printedPageOffsetFinal = plan.printedPageOffset;
    let tocEntriesFinal = plan.tocEntries;
    if (totalPages <= maxPages && pages.length > 0) {
      const tocCheck = parsePdfTocEntries(pages, totalPages);
      if (tocCheck.tocDetected) tocDetectedFinal = true;
      if (tocCheck.printedPageOffset !== null) printedPageOffsetFinal = tocCheck.printedPageOffset;
      if (tocCheck.entries.length > 0) tocEntriesFinal = tocCheck.entries;
    }

    const combined = pages
      .map((p) => p.text)
      .filter((t) => t.length > 0)
      .join('\n\n')
      .trim()
      .slice(0, maxTextChars);
    const isComplete = pagesExtracted >= totalPages && !textTruncated;
    const truncated = !isComplete;

    if (combined.length < 40) {
      const hasImagesLikeLength = totalPages > 0 && bytes.byteLength > totalPages * 8_000;
      return {
        status: 'scanned_or_empty',
        failureKind: 'scanned_or_empty',
        pdfQuality: hasImagesLikeLength ? 'image_only_suspected' : 'scanned_or_empty',
        text: combined,
        pages,
        totalPages,
        pagesExtracted,
        extractedPageNumbers: targetPages,
        isComplete: false,
        truncated,
        needsOcrOrManualReview: true,
        selectionStrategy: plan.strategy,
        tocDetected: tocDetectedFinal,
        printedPageOffset: printedPageOffsetFinal,
        pageSelectionReasons: plan.reasons,
        tocEntriesFound: tocEntriesFinal.length > 0 ? tocEntriesFinal : undefined,
        reason: hasImagesLikeLength
          ? `PDF (${totalPages} pages, ${bytes.byteLength} bytes) contains little/no selectable text; likely image-only scanned PDF requiring manual review.`
          : 'PDF contains little or no selectable text (likely scanned image PDF).',
      };
    }

    return {
      status: 'extracted',
      pdfQuality: isComplete ? 'readable' : 'partial',
      text: combined,
      pages,
      totalPages,
      pagesExtracted,
      extractedPageNumbers: targetPages,
      isComplete,
      truncated,
      needsOcrOrManualReview: truncated,
      selectionStrategy: plan.strategy,
      tocDetected: tocDetectedFinal,
      printedPageOffset: printedPageOffsetFinal,
      offsetCalibrationReason,
      offsetCalibrationEvidence,
      pageSelectionReasons: plan.reasons,
      tocEntriesFound: tocEntriesFinal.length > 0 ? tocEntriesFinal : undefined,
      reason: truncated
        ? `Partial PDF extraction (${pagesExtracted}/${totalPages} pages, strategy=${plan.strategy}${textTruncated ? ', text capped' : ''}); verify remaining pages in official PDF.`
        : undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'PDF text extraction failed.';
    const isCorrupt = /invalid pdf|corrupt|xref|stream|trailer|bad header|damaged|missing endobj|unexpected eof/i.test(
      message
    );
    return {
      status: 'failed',
      failureKind: isCorrupt ? 'corrupt' : 'parse_error',
      pdfQuality: 'corrupt',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      extractedPageNumbers: [],
      isComplete: false,
      truncated: false,
      needsOcrOrManualReview: true,
      reason: message,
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
  priorityPageNumbers?: readonly number[];
  timeoutMs?: number;
  /** Optional parent cancellation signal (timeout, SIGTERM, lost lock). */
  signal?: AbortSignal;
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
  fetchFn?: typeof fetch,
  options?: PdfFetchOptions
): Promise<PdfExtractionResult> {
  if (options?.signal?.aborted) {
    return {
      status: 'failed',
      failureKind: 'cancelled',
      pdfQuality: 'cancelled',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      needsOcrOrManualReview: false,
      reason:
        options.signal.reason instanceof Error
          ? options.signal.reason.message
          : 'EXECUTION_CANCELLED: aborted before PDF fetch.',
    };
  }
  const allowedHosts = options?.allowedHostnames;
  if (!isAllowedOfficialUrl(pdfUrl, allowedHosts)) {
    return {
      status: 'blocked_domain',
      failureKind: 'blocked_domain',
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      needsOcrOrManualReview: true,
      reason: `Blocked non-official or unsafe PDF URL: ${pdfUrl}`,
    };
  }

  const maxBytes = options?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
  const timeoutMs = options?.timeoutMs ?? SCANNER_CONFIG.http.timeoutMs;
  const effectiveFetch =
    fetchFn ??
    createSafeHttpFetch({
      allowedHostnames: allowedHosts,
      maxResponseBytes: maxBytes,
      timeoutMs,
    });
  const contactEmail = process.env.SCANNER_CONTACT_EMAIL?.trim();
  const userAgent = contactEmail
    ? `NaukriSync-OfficialNoticeChecker/1.0 (+mailto:${contactEmail})`
    : SCANNER_CONFIG.http.userAgent;

  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(
      options?.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error('EXECUTION_CANCELLED: parent signal aborted during PDF fetch.')
    );
  };
  options?.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`PDF request timed out after ${timeoutMs}ms`)), timeoutMs);

  try {
    let currentUrl = pdfUrl;
    let response: Response | null = null;
    let redirectedTooMany = false;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (options?.signal?.aborted) {
        return {
          status: 'failed',
          failureKind: 'cancelled',
          pdfQuality: 'cancelled',
          text: '',
          totalPages: 0,
          pagesExtracted: 0,
          needsOcrOrManualReview: false,
          reason:
            options.signal.reason instanceof Error
              ? options.signal.reason.message
              : 'EXECUTION_CANCELLED: aborted during PDF redirect loop.',
        };
      }
      if (!isAllowedOfficialUrl(currentUrl, allowedHosts)) {
        return {
          status: 'blocked_domain',
          failureKind: 'blocked_domain',
          text: '',
          totalPages: 0,
          pagesExtracted: 0,
          needsOcrOrManualReview: true,
          reason: `Blocked PDF redirect to non-official domain: ${currentUrl}`,
        };
      }
      if (options?.beforeRequest) {
        const prep = await options.beforeRequest(currentUrl);
        if (options?.signal?.aborted) {
          return {
            status: 'failed',
            failureKind: 'cancelled',
            pdfQuality: 'cancelled',
            text: '',
            totalPages: 0,
            pagesExtracted: 0,
            needsOcrOrManualReview: false,
            reason:
              options.signal.reason instanceof Error
                ? options.signal.reason.message
                : 'EXECUTION_CANCELLED: aborted before PDF request.',
          };
        }
        if (!prep.allowed) {
          return {
            status: 'blocked_domain',
            failureKind: 'blocked_domain',
            text: '',
            totalPages: 0,
            pagesExtracted: 0,
            needsOcrOrManualReview: true,
            reason: prep.reason || `Blocked PDF request by robots.txt/policy: ${currentUrl}`,
          };
        }
      }
      response = await effectiveFetch(currentUrl, {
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
          failureKind: 'blocked_domain',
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
            failureKind: 'blocked_domain',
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
        failureKind: 'redirect_loop',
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
        failureKind: 'inaccessible',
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
          failureKind: 'too_large',
          text: '',
          totalPages: 0,
          pagesExtracted: 0,
          needsOcrOrManualReview: true,
          reason: `PDF Content-Length (${len} bytes) exceeds cap (${maxBytes} bytes).`,
        };
      }
    }

    const bytes = await readResponseBytesCapped(response, maxBytes, controller.signal);
    if (!bytes) {
      return {
        status: 'too_large',
        failureKind: 'too_large',
        pdfQuality: 'too_large',
        text: '',
        totalPages: 0,
        pagesExtracted: 0,
        extractedPageNumbers: [],
        isComplete: false,
        truncated: true,
        needsOcrOrManualReview: true,
        reason: `PDF payload exceeds cap (${maxBytes} bytes).`,
      };
    }

    return await extractTextFromPdfBytes(bytes, {
      maxResponseBytes: maxBytes,
      maxPages: options?.maxPages,
      maxTextChars: options?.maxTextChars,
      priorityPageNumbers: options?.priorityPageNumbers,
      signal: options?.signal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'PDF download failed.';
    const isCancelled =
      Boolean(options?.signal?.aborted) ||
      message.includes('EXECUTION_CANCELLED') ||
      message.includes('EXECUTION_TIMEOUT');
    if (isCancelled) {
      return {
        status: 'failed',
        failureKind: 'cancelled',
        pdfQuality: 'cancelled',
        text: '',
        totalPages: 0,
        pagesExtracted: 0,
        extractedPageNumbers: [],
        isComplete: false,
        truncated: false,
        needsOcrOrManualReview: false,
        reason:
          options?.signal?.reason instanceof Error
            ? options.signal.reason.message
            : message,
      };
    }
    const isBlocked =
      message.startsWith('Blocked DNS') ||
      message.startsWith('Blocked non-official') ||
      message.startsWith('Blocked redirect');
    const isTooLarge = /maxResponseBytes|exceed(?:s|ed)\s+.*bytes|payload exceeds cap/i.test(message);
    const isTimeout =
      (err instanceof Error && err.name === 'AbortError') ||
      /timed?\s*out|aborted/i.test(message);
    const status: PdfExtractionStatus = isBlocked
      ? 'blocked_domain'
      : isTooLarge
      ? 'too_large'
      : 'failed';
    const failureKind: PdfFailureKind = isBlocked
      ? 'blocked_domain'
      : isTooLarge
      ? 'too_large'
      : isTimeout
      ? 'timeout'
      : 'inaccessible';
    const pdfQuality: PdfQuality = isBlocked
      ? 'blocked_domain'
      : isTooLarge
      ? 'too_large'
      : isTimeout
      ? 'timeout'
      : 'inaccessible';
    return {
      status,
      failureKind,
      pdfQuality,
      text: '',
      totalPages: 0,
      pagesExtracted: 0,
      extractedPageNumbers: [],
      isComplete: false,
      truncated: isTooLarge,
      needsOcrOrManualReview: true,
      reason: message,
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onParentAbort);
  }
}

async function readResponseBytesCapped(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Uint8Array | null> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('EXECUTION_CANCELLED: aborted before reading PDF body');
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const arrayBuf = await response.arrayBuffer();
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('EXECUTION_CANCELLED: aborted while reading PDF body');
    }
    if (arrayBuf.byteLength > maxBytes) return null;
    return new Uint8Array(arrayBuf);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error('EXECUTION_CANCELLED: aborted while streaming PDF body');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
