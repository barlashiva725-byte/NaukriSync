/**
 * Backend Portal Scanner Service (SCAFFOLD ONLY — NOT DEPLOYED)
 *
 * This module demonstrates the production workflow for daily 6:00 PM IST
 * government recruitment portal scanning via Cloud Run + Cloud Scheduler:
 *   1. Read active official sources from Firestore `/sources`.
 *   2. Fetch permitted feeds (Official API / RSS / robots-compliant HTML).
 *      Never bypass CAPTCHAs, authentication, or access restrictions.
 *   3. Hash title + advtNumber + URL to detect duplicates and corrigenda.
 *   4. Store extracted notices in Firestore `/jobs` with
 *      `verificationStatus: 'Pending Verification'` and `isPublished: false`
 *      until human/automated rule verification promotes them.
 *   5. Write audit logs to Firestore `/scanRuns` (Admin SDK only).
 */

import { createHash } from 'node:crypto';
import {
  SCANNER_CONFIG,
  type ExtractedNoticeCandidate,
  type ScanRunRecord,
  type ScanSourceRecord,
} from './scannerConfig';

export function computeNoticeHash(input: {
  sourceId: string;
  advtNumber: string;
  title: string;
  officialUrl: string;
}): string {
  const normalized = [
    input.sourceId.trim().toLowerCase(),
    input.advtNumber.trim().toLowerCase(),
    input.title.trim().toLowerCase().replace(/\s+/g, ' '),
    input.officialUrl.trim().toLowerCase(),
  ].join('|');
  return createHash('sha256').update(normalized).digest('hex');
}

export function detectCorrigendum(title: string): boolean {
  return /\b(corrigendum|addendum|amendment|extended|extension|revised|cancellation|cancelled)\b/i.test(
    title
  );
}

export async function fetchWithRetry(
  url: string,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= SCANNER_CONFIG.http.maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SCANNER_CONFIG.http.timeoutMs);
    try {
      const response = await fetchFn(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': SCANNER_CONFIG.http.userAgent,
          Accept: 'application/json, application/rss+xml, text/html;q=0.9',
        },
      });
      if (response.ok) return response;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new Error(`HTTP ${response.status} (non-retryable) for ${url}`);
      }
      lastError = new Error(`HTTP ${response.status} for ${url}`);
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }

    if (attempt < SCANNER_CONFIG.http.maxRetries) {
      const delay = SCANNER_CONFIG.http.baseBackoffMs * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Portal fetch failed after retries.');
}

/**
 * Placeholder runner showing how a Cloud Run endpoint processes one source.
 * Wire `firebase-admin` Firestore read/write and optional server-side
 * `@google/genai` PDF extraction only after deploying to Google Cloud Run.
 */
export async function dryRunScanSource(
  source: ScanSourceRecord,
  existingHashes: Set<string>,
  candidates: Array<{
    advtNumber: string;
    title: string;
    officialUrl: string;
    officialPdfUrl: string;
  }>
): Promise<{ accepted: ExtractedNoticeCandidate[]; run: ScanRunRecord }> {
  const startedAt = new Date().toISOString();
  const accepted: ExtractedNoticeCandidate[] = [];
  let duplicatesSkipped = 0;
  let corrigendaDetected = 0;

  for (const item of candidates) {
    const contentHash = computeNoticeHash({
      sourceId: source.sourceId,
      advtNumber: item.advtNumber,
      title: item.title,
      officialUrl: item.officialUrl,
    });
    if (existingHashes.has(contentHash)) {
      duplicatesSkipped++;
      continue;
    }
    const isCorrigendum = detectCorrigendum(item.title);
    if (isCorrigendum) corrigendaDetected++;

    accepted.push({
      sourceId: source.sourceId,
      advtNumber: item.advtNumber,
      title: item.title,
      officialUrl: item.officialUrl,
      officialPdfUrl: item.officialPdfUrl,
      contentHash,
      isCorrigendum,
      verificationStatus: 'Pending Verification',
    });
  }

  return {
    accepted,
    run: {
      runId: `dryrun-${source.sourceId}-${Date.now()}`,
      sourceId: source.sourceId,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'success',
      noticesChecked: candidates.length,
      newNoticesFound: accepted.length,
      corrigendaDetected,
      duplicatesSkipped,
    },
  };
}
