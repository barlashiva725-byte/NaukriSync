/**
 * Modular OCR Adapter Interface & Scanned PDF Readiness Layer (Major Phase 4.12)
 *
 * Design principles:
 *   1. Native selectable PDF text ALWAYS takes precedence over OCR.
 *   2. Strict provenance separation:
 *        - `native_pdf_text`   -> extracted directly via `unpdf`
 *        - `ocr_derived_text`  -> derived from an OCR engine (NEVER auto-verifies!)
 *        - `ai_interpreted`    -> assisted interpretation (NEVER auto-verifies!)
 *   3. Honest runtime default: this environment has no local Tesseract binary,
 *      no Python/PaddleOCR worker, and no Cloud Billing IAM for Cloud Vision or
 *      Document AI. `UnavailableOcrAdapter` therefore reports `unavailable`
 *      instead of fabricating text or claiming OCR ran.
 *   4. Fail closed on oversized, corrupt, blocked-domain, or unsupported-language
 *      documents, and preserve page-level evidence for every OCR page.
 */

import { createHash } from 'node:crypto';
import type { PdfExtractionResult, PdfPageText } from './pdfExtractor';

export type TextProvenance = 'native_pdf_text' | 'ocr_derived_text' | 'ai_interpreted';

export type OcrEngineId =
  | 'none'
  | 'tesseract_cli'
  | 'tesseract_wasm'
  | 'paddle_ocr'
  | 'google_cloud_vision'
  | 'google_document_ai'
  | 'custom_test_double';

export type OcrJobStatus =
  | 'completed'
  | 'partial'
  | 'unavailable'
  | 'skipped_native_text'
  | 'rejected_limits'
  | 'unsupported_language'
  | 'failed';

export type OcrQualityLevel = 'high' | 'medium' | 'low' | 'unusable';

export interface OcrPageResult {
  pageNumber: number;
  text: string;
  /** Confidence normalized to 0..1 when reported by the OCR engine. */
  confidence: number | null;
  detectedLanguages: string[];
  textHash: string;
  warnings: string[];
}

export interface OcrRequest {
  sourceId: string;
  pdfUrl: string;
  /** Raw PDF bytes (never persisted to Firestore). */
  pdfBytes: Uint8Array;
  totalPages: number;
  /** 1-based physical pages to OCR, strictly bounded by `maxPages`. */
  targetPageNumbers: number[];
  /** ISO 639-3 / BCP-47 language hints (e.g., `eng`, `hin`, `tel`, `tam`). */
  preferredLanguages: string[];
  maxPages: number;
  maxBytes: number;
  timeoutMs: number;
}

export interface OcrDocumentResult {
  status: OcrJobStatus;
  engineId: OcrEngineId;
  provenance: 'ocr_derived_text';
  pages: OcrPageResult[];
  combinedText: string;
  overallConfidence: number | null;
  quality: OcrQualityLevel;
  /** OCR output can NEVER auto-verify or auto-publish a recruitment notice. */
  autoVerifyAllowed: false;
  requiresManualVerification: true;
  duplicatePageNumbers: number[];
  unsupportedLanguages: string[];
  warnings: string[];
  failureReason?: string;
}

export interface OcrAdapterCapabilities {
  engineId: OcrEngineId;
  displayName: string;
  available: boolean;
  supportedLanguages: readonly string[];
  supportsTables: boolean;
  supportsMultiColumn: boolean;
  requiresCloudBilling: boolean;
  requiresNativeBinary: boolean;
  offlineCapable: boolean;
  maxRecommendedPages: number;
}

export interface OcrAdapter {
  readonly capabilities: OcrAdapterCapabilities;
  extractTextFromScannedPdf(request: OcrRequest): Promise<OcrDocumentResult>;
}

export interface OcrRoutingDecision {
  shouldRunOcr: boolean;
  reason: string;
  provenanceIfAccepted: TextProvenance;
  recommendedPages: number[];
  blockedReason?:
    | 'native_text_sufficient'
    | 'adapter_unavailable'
    | 'blocked_domain'
    | 'not_pdf'
    | 'corrupt_pdf'
    | 'too_large'
    | 'empty_body'
    | 'no_pages';
}

export const OCR_HARD_MAX_PAGES = 12;
export const OCR_HARD_MAX_BYTES = 5 * 1024 * 1024;
export const OCR_LOW_CONFIDENCE_THRESHOLD = 0.65;
export const OCR_HIGH_CONFIDENCE_THRESHOLD = 0.85;

/**
 * Decides deterministically whether a PDF extraction result should bypass OCR,
 * fail closed, or route to an OCR adapter.
 */
export function decideOcrRouting(
  pdfResult: PdfExtractionResult,
  options: {
    adapterAvailable: boolean;
    pdfByteLength?: number;
    maxOcrPages?: number;
    maxOcrBytes?: number;
    minNativeCharsPerPage?: number;
  }
): OcrRoutingDecision {
  const maxPages = Math.max(1, Math.min(options.maxOcrPages ?? 8, OCR_HARD_MAX_PAGES));
  const maxBytes = Math.max(1, Math.min(options.maxOcrBytes ?? OCR_HARD_MAX_BYTES, OCR_HARD_MAX_BYTES));
  const minNativeCharsPerPage = options.minNativeCharsPerPage ?? 60;

  if (pdfResult.status === 'blocked_domain' || pdfResult.failureKind === 'blocked_domain') {
    return {
      shouldRunOcr: false,
      reason: 'Blocked domain/policy PDF must never be sent to OCR.',
      provenanceIfAccepted: 'native_pdf_text',
      recommendedPages: [],
      blockedReason: 'blocked_domain',
    };
  }
  if (pdfResult.status === 'not_pdf' || pdfResult.failureKind === 'not_pdf') {
    return {
      shouldRunOcr: false,
      reason: 'Non-PDF response cannot be sent to OCR.',
      provenanceIfAccepted: 'native_pdf_text',
      recommendedPages: [],
      blockedReason: 'not_pdf',
    };
  }
  if (pdfResult.status === 'too_large' || pdfResult.failureKind === 'too_large') {
    return {
      shouldRunOcr: false,
      reason: 'Oversized PDF exceeds configured OCR byte limit.',
      provenanceIfAccepted: 'native_pdf_text',
      recommendedPages: [],
      blockedReason: 'too_large',
    };
  }
  if (pdfResult.failureKind === 'empty_body') {
    return {
      shouldRunOcr: false,
      reason: 'Empty PDF body cannot be OCR-processed.',
      provenanceIfAccepted: 'native_pdf_text',
      recommendedPages: [],
      blockedReason: 'empty_body',
    };
  }
  if (pdfResult.failureKind === 'corrupt') {
    return {
      shouldRunOcr: false,
      reason: 'Corrupt PDF failed parsing; fail closed for manual review.',
      provenanceIfAccepted: 'native_pdf_text',
      recommendedPages: [],
      blockedReason: 'corrupt_pdf',
    };
  }
  if (options.pdfByteLength !== undefined && options.pdfByteLength > maxBytes) {
    return {
      shouldRunOcr: false,
      reason: `PDF byte size (${options.pdfByteLength}) exceeds OCR cap (${maxBytes}).`,
      provenanceIfAccepted: 'native_pdf_text',
      recommendedPages: [],
      blockedReason: 'too_large',
    };
  }

  // Native text sufficient -> strictly bypass OCR
  const avgCharsPerPage =
    pdfResult.pagesExtracted > 0 ? pdfResult.text.trim().length / pdfResult.pagesExtracted : 0;
  if (pdfResult.status === 'extracted' && pdfResult.text.trim().length >= 80 && avgCharsPerPage >= minNativeCharsPerPage) {
    return {
      shouldRunOcr: false,
      reason: 'Native selectable PDF text is sufficient; OCR bypassed to preserve fidelity and cost.',
      provenanceIfAccepted: 'native_pdf_text',
      recommendedPages: [],
      blockedReason: 'native_text_sufficient',
    };
  }

  const totalPages = pdfResult.totalPages;
  if (totalPages <= 0) {
    return {
      shouldRunOcr: false,
      reason: 'PDF reported zero readable pages.',
      provenanceIfAccepted: 'ocr_derived_text',
      recommendedPages: [],
      blockedReason: 'no_pages',
    };
  }

  // Select bounded leading + trailing pages (most scanned notices are 1-6 pages)
  const pageSet = new Set<number>();
  const head = Math.min(totalPages, Math.max(1, maxPages - 2));
  for (let p = 1; p <= head; p++) pageSet.add(p);
  for (let p = Math.max(1, totalPages - 1); p <= totalPages && pageSet.size < maxPages; p++) {
    pageSet.add(p);
  }
  const recommendedPages = Array.from(pageSet).sort((a, b) => a - b);

  if (!options.adapterAvailable) {
    return {
      shouldRunOcr: false,
      reason: 'Scanned/image-only PDF detected, but no OCR backend is enabled in this runtime; routed to manual review.',
      provenanceIfAccepted: 'ocr_derived_text',
      recommendedPages,
      blockedReason: 'adapter_unavailable',
    };
  }

  return {
    shouldRunOcr: true,
    reason:
      pdfResult.pdfQuality === 'image_only_suspected'
        ? 'Suspected image-only scanned PDF routed to configured OCR adapter.'
        : 'Insufficient selectable PDF text; routed to configured OCR adapter.',
    provenanceIfAccepted: 'ocr_derived_text',
    recommendedPages,
  };
}

export function hashNormalizedText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/**
 * Assesses OCR output quality, flags duplicate scanned pages, unsupported
 * languages, and low confidence so downstream extraction never silently trusts
 * noisy OCR text.
 */
export function assessOcrQuality(
  pages: readonly OcrPageResult[],
  requestedLanguages: readonly string[],
  supportedLanguages: readonly string[]
): {
  quality: OcrQualityLevel;
  overallConfidence: number | null;
  duplicatePageNumbers: number[];
  unsupportedLanguages: string[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const unsupportedLanguages = requestedLanguages.filter(
    (lang) => !supportedLanguages.includes(lang.toLowerCase())
  );
  if (unsupportedLanguages.length > 0) {
    warnings.push(`Unsupported OCR language(s) requested: ${unsupportedLanguages.join(', ')}.`);
  }

  const seenHashes = new Map<string, number>();
  const duplicatePageNumbers: number[] = [];
  const confidences: number[] = [];
  let totalChars = 0;

  for (const page of pages) {
    const trimmed = page.text.trim();
    totalChars += trimmed.length;
    if (trimmed.length >= 25) {
      const h = page.textHash || hashNormalizedText(trimmed);
      if (seenHashes.has(h)) {
        duplicatePageNumbers.push(page.pageNumber);
        warnings.push(`Page ${page.pageNumber} duplicates OCR text of page ${seenHashes.get(h)}.`);
      } else {
        seenHashes.set(h, page.pageNumber);
      }
    }
    if (typeof page.confidence === 'number' && Number.isFinite(page.confidence)) {
      confidences.push(Math.max(0, Math.min(1, page.confidence)));
    }
  }

  const overallConfidence =
    confidences.length > 0
      ? Number((confidences.reduce((a, b) => a + b, 0) / confidences.length).toFixed(3))
      : null;

  let quality: OcrQualityLevel = 'medium';
  if (pages.length === 0 || totalChars < 30) {
    quality = 'unusable';
    warnings.push('OCR produced little or no usable text.');
  } else if (overallConfidence !== null && overallConfidence < OCR_LOW_CONFIDENCE_THRESHOLD) {
    quality = 'low';
    warnings.push(
      `OCR confidence (${overallConfidence}) is below threshold (${OCR_LOW_CONFIDENCE_THRESHOLD}); manual verification required.`
    );
  } else if (overallConfidence !== null && overallConfidence >= OCR_HIGH_CONFIDENCE_THRESHOLD && unsupportedLanguages.length === 0) {
    quality = 'high';
  }

  return {
    quality,
    overallConfidence,
    duplicatePageNumbers,
    unsupportedLanguages,
    warnings,
  };
}

/**
 * Default fail-closed adapter used when no real OCR runtime is provisioned.
 * Never fabricates text and never implies OCR was executed.
 */
export class UnavailableOcrAdapter implements OcrAdapter {
  readonly capabilities: OcrAdapterCapabilities = {
    engineId: 'none',
    displayName: 'No OCR Backend Configured (Manual Review Fallback)',
    available: false,
    supportedLanguages: [],
    supportsTables: false,
    supportsMultiColumn: false,
    requiresCloudBilling: false,
    requiresNativeBinary: false,
    offlineCapable: false,
    maxRecommendedPages: 0,
  };

  async extractTextFromScannedPdf(_request: OcrRequest): Promise<OcrDocumentResult> {
    return {
      status: 'unavailable',
      engineId: 'none',
      provenance: 'ocr_derived_text',
      pages: [],
      combinedText: '',
      overallConfidence: null,
      quality: 'unusable',
      autoVerifyAllowed: false,
      requiresManualVerification: true,
      duplicatePageNumbers: [],
      unsupportedLanguages: [],
      warnings: [
        'OCR backend is not provisioned in this environment; scanned PDF kept in manual review queue.',
      ],
      failureReason: 'ocr_backend_not_configured',
    };
  }
}

export interface ProvenanceTextExtractionOutcome {
  provenance: TextProvenance;
  text: string;
  pages: PdfPageText[];
  ocrUsed: boolean;
  ocrStatus?: OcrJobStatus;
  ocrQuality?: OcrQualityLevel;
  ocrConfidence?: number | null;
  ocrWarnings: string[];
  duplicatePageNumbers: number[];
  autoVerifyAllowed: boolean;
  requiresManualVerification: boolean;
  routingDecision: OcrRoutingDecision;
}

/**
 * Orchestrates native-first extraction with optional pluggable OCR fallback.
 * Native PDF text always stays labeled `native_pdf_text`; OCR text is strictly
 * labeled `ocr_derived_text` with `autoVerifyAllowed: false`.
 */
export async function resolveTextWithOcrFallback(params: {
  sourceId: string;
  pdfUrl: string;
  pdfBytes: Uint8Array;
  nativeResult: PdfExtractionResult;
  adapter: OcrAdapter;
  preferredLanguages?: string[];
  maxOcrPages?: number;
  maxOcrBytes?: number;
  timeoutMs?: number;
}): Promise<ProvenanceTextExtractionOutcome> {
  const {
    sourceId,
    pdfUrl,
    pdfBytes,
    nativeResult,
    adapter,
    preferredLanguages = ['eng'],
    maxOcrPages = 8,
    maxOcrBytes = OCR_HARD_MAX_BYTES,
    timeoutMs = 20_000,
  } = params;

  const routingDecision = decideOcrRouting(nativeResult, {
    adapterAvailable: adapter.capabilities.available,
    pdfByteLength: pdfBytes.byteLength,
    maxOcrPages,
    maxOcrBytes,
  });

  if (!routingDecision.shouldRunOcr) {
    const isNativeReadable = nativeResult.status === 'extracted' && nativeResult.text.trim().length >= 80;
    return {
      provenance: isNativeReadable ? 'native_pdf_text' : routingDecision.provenanceIfAccepted,
      text: nativeResult.text,
      pages: nativeResult.pages ?? [],
      ocrUsed: false,
      ocrStatus: isNativeReadable ? 'skipped_native_text' : undefined,
      ocrWarnings: routingDecision.shouldRunOcr ? [] : [routingDecision.reason],
      duplicatePageNumbers: [],
      autoVerifyAllowed: isNativeReadable,
      requiresManualVerification: !isNativeReadable || Boolean(nativeResult.truncated),
      routingDecision,
    };
  }

  // Validate hard limits before invoking OCR engine
  if (
    pdfBytes.byteLength === 0 ||
    pdfBytes.byteLength > maxOcrBytes ||
    routingDecision.recommendedPages.length > OCR_HARD_MAX_PAGES
  ) {
    return {
      provenance: 'ocr_derived_text',
      text: nativeResult.text,
      pages: nativeResult.pages ?? [],
      ocrUsed: false,
      ocrStatus: 'rejected_limits',
      ocrWarnings: ['PDF exceeded OCR safety limits before invocation.'],
      duplicatePageNumbers: [],
      autoVerifyAllowed: false,
      requiresManualVerification: true,
      routingDecision,
    };
  }

  // Check requested languages upfront when adapter advertises a language list
  const supportedLower = adapter.capabilities.supportedLanguages.map((l) => l.toLowerCase());
  const normalizedRequested = preferredLanguages.map((l) => l.toLowerCase());
  if (
    supportedLower.length > 0 &&
    normalizedRequested.every((l) => !supportedLower.includes(l))
  ) {
    return {
      provenance: 'ocr_derived_text',
      text: nativeResult.text,
      pages: nativeResult.pages ?? [],
      ocrUsed: false,
      ocrStatus: 'unsupported_language',
      ocrWarnings: [`None of requested OCR languages (${preferredLanguages.join(', ')}) are supported by ${adapter.capabilities.engineId}.`],
      duplicatePageNumbers: [],
      autoVerifyAllowed: false,
      requiresManualVerification: true,
      routingDecision,
    };
  }

  try {
    const ocrResult = await adapter.extractTextFromScannedPdf({
      sourceId,
      pdfUrl,
      pdfBytes,
      totalPages: nativeResult.totalPages,
      targetPageNumbers: routingDecision.recommendedPages,
      preferredLanguages: normalizedRequested,
      maxPages: Math.min(maxOcrPages, OCR_HARD_MAX_PAGES),
      maxBytes: maxOcrBytes,
      timeoutMs,
    });

    const assessment = assessOcrQuality(ocrResult.pages, normalizedRequested, supportedLower);
    const mergedPages: PdfPageText[] = ocrResult.pages.map((p) => ({
      pageNumber: p.pageNumber,
      text: p.text,
    }));
    const usable =
      (ocrResult.status === 'completed' || ocrResult.status === 'partial') &&
      assessment.quality !== 'unusable' &&
      ocrResult.combinedText.trim().length > 0;

    return {
      provenance: 'ocr_derived_text',
      text: usable ? ocrResult.combinedText : nativeResult.text,
      pages: usable ? mergedPages : nativeResult.pages ?? [],
      ocrUsed: usable || ocrResult.status === 'completed' || ocrResult.status === 'partial',
      ocrStatus: ocrResult.status,
      ocrQuality: assessment.quality,
      ocrConfidence: assessment.overallConfidence,
      ocrWarnings: [...ocrResult.warnings, ...assessment.warnings],
      duplicatePageNumbers: assessment.duplicatePageNumbers,
      // Strict invariant: OCR output NEVER auto-verifies
      autoVerifyAllowed: false,
      requiresManualVerification: true,
      routingDecision,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OCR adapter execution failed.';
    return {
      provenance: 'ocr_derived_text',
      text: nativeResult.text,
      pages: nativeResult.pages ?? [],
      ocrUsed: false,
      ocrStatus: 'failed',
      ocrQuality: 'unusable',
      ocrConfidence: null,
      ocrWarnings: [`OCR adapter failed safely: ${msg}`],
      duplicatePageNumbers: [],
      autoVerifyAllowed: false,
      requiresManualVerification: true,
      routingDecision,
    };
  }
}

export interface OcrTechnologyEvaluation {
  engineId: Exclude<OcrEngineId, 'none' | 'custom_test_double'>;
  name: string;
  license: string;
  deploymentMode: 'offline_self_hosted' | 'cloud_api';
  accuracyPrintedEnglish: string;
  indianLanguagesSupport: string;
  tablesAndMultiColumn: string;
  cpuMemoryFootprint: string;
  hostingCompatibility: string;
  pricingModel: string;
  privacyProfile: string;
  integrationComplexity: 'low' | 'medium' | 'high';
  recommendation: string;
}

/**
 * Evidence-based evaluation of OCR technologies for NaukriSync's Indian
 * government recruitment PDFs (evaluated against Firebase Starter Tier &
 * Cloud Run constraints — no packages installed prematurely).
 */
export const OCR_TECHNOLOGY_COMPARISON: readonly OcrTechnologyEvaluation[] = [
  {
    engineId: 'tesseract_cli',
    name: 'Tesseract OCR 5 (Native CLI + Poppler pdftoppm)',
    license: 'Apache 2.0',
    deploymentMode: 'offline_self_hosted',
    accuracyPrintedEnglish: 'Good on clean 300 DPI scans; degrades on skewed/noisy notices or faint stamps.',
    indianLanguagesSupport: 'Broad (eng, hin, tam, tel, kan, mal, mar, ben, guj, pan, ori) via tessdata_fast/best packs.',
    tablesAndMultiColumn: 'Weak on dense merged-cell reservation/vacancy tables without preprocessing.',
    cpuMemoryFootprint: 'Moderate CPU (1-2 vCPU burst), ~250-500 MB RAM + ~50-200 MB image/tessdata disk.',
    hostingCompatibility: 'Requires custom Docker/Cloud Run container (not suited to lean JS-only runtime or Starter Tier).',
    pricingModel: 'Free OSS; pay only for container CPU/RAM runtime.',
    privacyProfile: 'High — documents stay strictly inside the scanner container.',
    integrationComplexity: 'medium',
    recommendation: 'Best zero-API-cost offline option for a future Cloud Run worker container when OCR volume is modest.',
  },
  {
    engineId: 'tesseract_wasm',
    name: 'Tesseract.js (WebAssembly in Node.js)',
    license: 'Apache 2.0',
    deploymentMode: 'offline_self_hosted',
    accuracyPrintedEnglish: 'Comparable to Tesseract CLI, slower per page in WASM.',
    indianLanguagesSupport: 'Supports tessdata language packs, but each pack adds 4-15 MB download/RAM overhead.',
    tablesAndMultiColumn: 'Weak on complex tabular recruitment notifications.',
    cpuMemoryFootprint: 'High RAM/CPU inside Node event loop (300-700 MB per worker); risk of OOM/timeouts in small containers.',
    hostingCompatibility: 'Runs in Node without system binaries, but heavy for Vite/Starter runtime and needs PDF-to-image rasterizer anyway.',
    pricingModel: 'Free OSS.',
    privacyProfile: 'High — local processing.',
    integrationComplexity: 'medium',
    recommendation: 'Do NOT install in the main web/scanner process; prefer isolated native Tesseract CLI or cloud OCR when needed.',
  },
  {
    engineId: 'paddle_ocr',
    name: 'PaddleOCR (PP-OCRv4 / PP-Structure)',
    license: 'Apache 2.0',
    deploymentMode: 'offline_self_hosted',
    accuracyPrintedEnglish: 'Very good on clean and moderately noisy government scans.',
    indianLanguagesSupport: 'Moderate (English + Devanagari/Hindi strong; South Indian regional scripts less mature than Cloud Vision/Tesseract).',
    tablesAndMultiColumn: 'Strong with PP-Structure layout & table recovery.',
    cpuMemoryFootprint: 'Heavy (Python runtime + Paddle/ONNX weights: 1-2 GB container image, 1-2 GB RAM on CPU).',
    hostingCompatibility: 'Requires a separate Python microservice on Cloud Run; incompatible with Starter Tier Node-only host.',
    pricingModel: 'Free OSS; higher container RAM/startup cost.',
    privacyProfile: 'High — self-hosted.',
    integrationComplexity: 'high',
    recommendation: 'Viable only if high-volume scanned table PDFs justify operating a dedicated Python OCR microservice.',
  },
  {
    engineId: 'google_cloud_vision',
    name: 'Google Cloud Vision API (DOCUMENT_TEXT_DETECTION)',
    license: 'Proprietary managed API',
    deploymentMode: 'cloud_api',
    accuracyPrintedEnglish: 'Excellent across skewed, stamped, and low-DPI Indian government scans.',
    indianLanguagesSupport: 'Strong across Hindi, Tamil, Telugu, Kannada, Malayalam, Bengali, Marathi, Gujarati, Punjabi, Odia.',
    tablesAndMultiColumn: 'Good reading order; raw blocks still need geometric post-processing for strict table cells.',
    cpuMemoryFootprint: 'Minimal local RAM/CPU (HTTPS API call only).',
    hostingCompatibility: 'Requires GCP Cloud Billing & IAM credentials (blocked on current Firebase Starter Tier).',
    pricingModel: 'Pay-per-page after monthly free tier (check current GCP pricing before enabling).',
    privacyProfile: 'Processes public official government PDFs through Google Cloud API; enforce no-retention/region policy as needed.',
    integrationComplexity: 'low',
    recommendation: 'Recommended low-ops choice post-Blaze upgrade for rare scanned PDFs (e.g., CSIR scanned circulars).',
  },
  {
    engineId: 'google_document_ai',
    name: 'Google Document AI (Layout / Form Parser)',
    license: 'Proprietary managed API',
    deploymentMode: 'cloud_api',
    accuracyPrintedEnglish: 'Excellent on structured notices and dense forms.',
    indianLanguagesSupport: 'Strong multilingual coverage; varies by processor version.',
    tablesAndMultiColumn: 'Best-in-class structured table & key-value extraction.',
    cpuMemoryFootprint: 'Minimal local RAM/CPU.',
    hostingCompatibility: 'Requires GCP Cloud Billing, processor provisioning, and IAM (blocked on Starter Tier).',
    pricingModel: 'Higher per-page cost than Cloud Vision OCR (best reserved for complex scanned tables).',
    privacyProfile: 'Managed GCP processor with enterprise compliance controls.',
    integrationComplexity: 'medium',
    recommendation: 'Overkill for initial rollout; reconsider only if Cloud Vision + native PDF extraction fail on scanned multi-table PDFs.',
  },
] as const;
