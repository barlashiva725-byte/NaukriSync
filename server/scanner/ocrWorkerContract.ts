/**
 * Isolated OCR Worker Contract & Deployment Readiness Specification (Major Phase 4.12)
 *
 * Design decision:
 *   - Do NOT install Tesseract.js/WASM, Poppler, or PaddleOCR into the primary
 *     Node.js scanner runtime (high RAM/binary footprint, Starter Tier constraints).
 *   - Instead, isolate OCR in a dedicated future worker container (e.g., Cloud Run
 *     service running `tesseract-ocr` + `poppler-utils` with zero public ingress)
 *     OR call Google Cloud Vision API post-Blaze upgrade.
 *   - Every OCR response preserves `provenance: 'ocr_derived_text'` and strictly
 *     enforces `autoVerifyAllowed: false`.
 */

import type { OcrDocumentResult, OcrEngineId, OcrRequest } from './ocrAdapter';

export interface OcrWorkerJobRequest {
  jobId: string;
  sourceId: string;
  pdfSha256: string;
  totalPages: number;
  targetPageNumbers: number[];
  preferredLanguages: string[];
  maxPages: number;
  maxBytes: number;
  timeoutMs: number;
  /** Signed or ephemeral internal URL only — never arbitrary external URLs. */
  payloadMode: 'inline_base64' | 'internal_bucket_ref';
  payloadRef?: string;
}

export interface OcrWorkerJobResponse {
  jobId: string;
  workerVersion: string;
  processingMs: number;
  result: OcrDocumentResult;
  /** Hard invariant mirrored from ocrAdapter.ts. */
  autoVerifyAllowed: false;
  requiresManualVerification: true;
}

export interface OcrWorkerHealthResponse {
  service: 'naukrisync-ocr-worker';
  status: 'ready' | 'degraded' | 'unavailable';
  engineId: OcrEngineId;
  installedLanguages: string[];
  maxConcurrentJobs: number;
}

export interface OcrWorkerDeploymentSpec {
  recommendedArchitecture: 'separate_cloud_run_worker' | 'cloud_vision_api';
  primaryEngineOption: OcrEngineId;
  fallbackEngineOption: OcrEngineId;
  runtimeRequirements: {
    baseImage: string;
    systemPackages: string[];
    minCpu: string;
    minMemory: string;
    maxConcurrency: number;
    requestTimeoutSeconds: number;
    ingressPolicy: 'internal_only_iam_authenticated';
  };
  costAndLicensingNotes: string;
  blockedInCurrentEnvironmentReason: string;
  /** Confirms no OCR worker is deployed or running today. */
  deployed: false;
}

export const OCR_WORKER_DEPLOYMENT_SPEC: OcrWorkerDeploymentSpec = {
  recommendedArchitecture: 'separate_cloud_run_worker',
  primaryEngineOption: 'tesseract_cli',
  fallbackEngineOption: 'google_cloud_vision',
  runtimeRequirements: {
    baseImage: 'node:22-bookworm-slim',
    systemPackages: ['tesseract-ocr', 'tesseract-ocr-eng', 'tesseract-ocr-hin', 'poppler-utils'],
    minCpu: '1',
    minMemory: '1Gi',
    maxConcurrency: 2,
    requestTimeoutSeconds: 60,
    ingressPolicy: 'internal_only_iam_authenticated',
  },
  costAndLicensingNotes:
    'Tesseract 5 + Poppler are OSS (Apache 2.0 / GPL tool invoked as subprocess) with zero per-page API fee; Google Cloud Vision is low-ops pay-per-page fallback post-Blaze upgrade.',
  blockedInCurrentEnvironmentReason:
    'Firebase project smooth-streamer-2c43l is on Starter Tier (no Cloud Billing / IAM / Cloud Run worker deployment), and installing heavy OCR binaries into the primary Node app is intentionally avoided.',
  deployed: false,
};

/**
 * Converts an in-process `OcrRequest` to a validated worker job envelope
 * without forwarding arbitrary external URLs to the OCR worker.
 */
export function buildOcrWorkerJobEnvelope(
  jobId: string,
  pdfSha256: string,
  request: Omit<OcrRequest, 'pdfUrl' | 'pdfBytes'>
): OcrWorkerJobRequest {
  return {
    jobId,
    sourceId: request.sourceId,
    pdfSha256,
    totalPages: request.totalPages,
    targetPageNumbers: [...request.targetPageNumbers].slice(0, request.maxPages),
    preferredLanguages: [...request.preferredLanguages],
    maxPages: request.maxPages,
    maxBytes: request.maxBytes,
    timeoutMs: request.timeoutMs,
    payloadMode: 'inline_base64',
  };
}
