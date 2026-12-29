/**
 * Automated Indian Government Recruitment Discovery & Reconciliation Pipeline
 *
 * Core orchestration module (storage-agnostic, zero `firebase-admin` imports):
 *   1. Validates every source URL and every redirect target against the official
 *      Indian government domain allowlist (blocks private/loopback/metadata IPs).
 *   2. Checks `robots.txt` per domain and enforces per-domain rate limiting.
 *   3. Fetches permitted feeds (Official JSON API, RSS/Atom, permitted HTML).
 *      Stops cleanly on CAPTCHAs or login walls — never attempts bypass.
 *   4. Extracts structured recruitment fields with field-level source evidence
 *      (optional server-side Gemini fallback never auto-verifies AI guesses).
 *   5. Deduplicates via SHA-256 content hash + catalog similarity matching and
 *      reconciles corrigenda, deadline extensions, and cancellation notices.
 *   6. Promotes only deterministically complete official notices to
 *      `Verified Official Notification`; keeps uncertain/AI-assisted records in
 *      `Pending Verification` (`isPublished: false`).
 *   7. Runs daily expiration sweep and generates deduplicated personalized alerts.
 *
 * Deployment note: Running this on a schedule against live Firestore requires a
 * user-owned Google Cloud / Firebase project with Cloud Billing and IAM enabled
 * (see `server/scanner/DEPLOYMENT.md`).
 */

import { createHash, randomUUID } from 'node:crypto';
import { getTodayIST } from '../../src/utils/eligibility';
import { createEmptyJobDraft, slugifyJobId } from '../../src/utils/jobValidation';
import type { JobNotification, RecruitmentCategory } from '../../src/types';
import {
  DomainRateLimiter,
  detectAccessChallenge,
  isAllowedOfficialUrl,
  isPathAllowedByRobots,
  parseRobotsTxt,
  type RobotsRules,
} from './compliance';
import {
  buildAmendmentKey,
  createConcurrencyLimiter,
  extractStructuredNotice,
  extractWithGeminiIfConfigured,
  normalizeAdvtNumber,
  normalizeOfficialPdfUrl,
  normalizeRecruitmentCycleId,
} from './extractor';
import type { FcmDeliveryReport, FcmNotificationDispatcher } from './fcmDelivery';
import { resolveSourceAdapter, type AdapterExecutionContext } from './adapters';
import {
  buildDailyDigestsForUsers,
  generateDailyUserAlerts,
  generateMatchRecords,
  type AlertGenerationStats,
  type MatchRecord,
} from './matchingService';
import {
  classifyScannerError,
  createSafeHttpFetch,
  type ErrorClassification,
} from './networkGuard';
import { fetchAndExtractOfficialPdf } from './pdfExtractor';
import {
  SCANNER_CONFIG,
  getApprovedHostnamesForSource,
  getMaxPdfPagesForSource,
  type AcquireLockResult,
  type AmendmentRecord,
  type DailyDigestSummary,
  type DailyUserAlert,
  type NotificationDeliveryChannel,
  type NotificationDeliveryStatus,
  type NotificationDeliveryStatusUpdate,
  type NotificationLedgerRecord,
  type NotificationLedgerUpdate,
  type DeferredUrlEntry,
  type DeferredUrlQueueSaveResult,
  type ExecutionCooldownState,
  type ExtractedNoticeCandidate,
  type JobChangeEvent,
  type OriginalJobSnapshot,
  type PdfCoverageSummary,
  type RawFeedItem,
  type RegisteredUserRecord,
  type ReleaseLockResult,
  type ScanExecutionLock,
  type ScanExecutionStatus,
  type ScanExecutionSummaryRecord,
  type ScannerRepository,
  type ScanRunRecord,
  type ScanSourceRecord,
} from './scannerConfig';
import {
  classifyRetryability,
  computeBackoffDelayMs,
  computeRemainingRetryBudgetMs,
  parseRetryAfterMs,
  redactSensitiveText,
  sleepAbortable,
} from './retryPolicy';
import {
  updateSourceHealthState,
  type SourceHealthSnapshot,
  type SourceRunOutcomeInput,
} from './sourceHealth';
import {
  reconcileCandidateWithExisting,
  sweepExpiredJobs,
  verifyCandidateEvidence,
} from './verifier';

export { normalizeOfficialPdfUrl };

/**
 * Stable recruitment identity key independent of mutable display titles,
 * tracking parameters, listing paths, revised deadlines, or revised vacancies.
 *
 * Precedence:
 *   1. (sourceId, normalized advtNumber)
 *   2. (sourceId, normalized officialPdfUrl)
 *   3. (sourceId, normalized title, normalized officialUrl)
 */
export function computeStableIdentityKey(input: {
  sourceId: string;
  advtNumber?: string;
  recruitmentCycleId?: string;
  officialPdfUrl?: string;
  officialUrl?: string;
  title?: string;
}): string {
  const src = input.sourceId.trim().toLowerCase();
  const normAdvt = normalizeAdvtNumber(input.advtNumber);
  if (normAdvt) {
    return `${src}|advt:${normAdvt}`;
  }
  const normCycle = normalizeRecruitmentCycleId(input.recruitmentCycleId).toLowerCase();
  if (normCycle) {
    return `${src}|cycle:${normCycle}`;
  }
  const normPdf = normalizeOfficialPdfUrl(input.officialPdfUrl || '');
  if (normPdf) {
    return `${src}|pdf:${normPdf}`;
  }
  const normTitle = (input.title ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const normUrl = normalizeOfficialPdfUrl(input.officialUrl || '');
  return `${src}|url:${normUrl || 'none'}|title:${normTitle}`;
}

export function computeNoticeHash(input: {
  sourceId: string;
  advtNumber: string;
  recruitmentCycleId?: string;
  title: string;
  officialUrl: string;
  officialPdfUrl?: string;
}): string {
  const canonicalTarget = normalizeOfficialPdfUrl(input.officialPdfUrl || input.officialUrl);
  const normAdvt = normalizeAdvtNumber(input.advtNumber);
  const normCycle = normalizeRecruitmentCycleId(input.recruitmentCycleId);
  const stableId = normAdvt || normCycle;
  const normalized = [
    input.sourceId.trim().toLowerCase(),
    stableId || input.advtNumber.trim().toLowerCase(),
    // Use stable identifier instead of mutable title whenever advtNumber or recruitmentCycleId is present
    stableId ? '' : input.title.trim().toLowerCase().replace(/\s+/g, ' '),
    canonicalTarget || input.officialUrl.trim().toLowerCase(),
  ].join('|');
  return createHash('sha256').update(normalized).digest('hex');
}

export function detectCorrigendum(title: string): boolean {
  return /\b(corrigendum|addendum|amendment|extended|extension|revised|cancellation|cancelled)\b/i.test(
    title
  );
}

const MAX_REDIRECTS = 3;

export interface FetchWithRetryOptions {
  maxResponseBytes?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  maxRetryAfterMs?: number;
  maxTotalRetryElapsedMs?: number;
  signal?: AbortSignal;
  randomFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional strict per-source exact hostname allowlist. */
  allowedHostnames?: ReadonlySet<string>;
  /** Optional compliance hook (robots.txt + per-destination-host rate limit) invoked before each request and redirect hop. */
  beforeRequest?: (url: string) => Promise<{ allowed: boolean; reason?: string }>;
  /** Optional observability callbacks for retry/fetch tracking. */
  onRetry?: () => void;
  onFetchResult?: (ok: boolean, error?: ErrorClassification) => void;
}

async function fetchAndReadWithTimeout<T>(
  url: string,
  fetchFn: typeof fetch,
  readBody: (response: Response) => Promise<T>,
  options?: FetchWithRetryOptions
): Promise<{ response: Response; body: T }> {
  const allowedHosts = options?.allowedHostnames;
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error('EXECUTION_CANCELLED: aborted before fetch');
  }
  if (!isAllowedOfficialUrl(url, allowedHosts)) {
    options?.onFetchResult?.(false, 'allowlist_blocked');
    throw new Error(`Blocked non-official or unsafe URL: ${url}`);
  }

  const maxBytes = options?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
  const baseBackoffMs = options?.baseBackoffMs ?? SCANNER_CONFIG.http.baseBackoffMs;
  const maxBackoffMs = options?.maxBackoffMs ?? SCANNER_CONFIG.automation.maxBackoffMs;
  const maxRetryAfterMs = options?.maxRetryAfterMs ?? SCANNER_CONFIG.automation.maxRetryAfterMs;
  const maxTotalRetryElapsedMs =
    options?.maxTotalRetryElapsedMs ?? SCANNER_CONFIG.automation.maxTotalRetryElapsedMs;
  const jitterRatio = options?.jitterRatio ?? SCANNER_CONFIG.automation.jitterRatio;
  const sleep =
    options?.sleepFn ?? ((ms: number) => sleepAbortable(ms, options?.signal));
  const fetchStartedAtMs = Date.now();
  let lastError: unknown;

  for (let attempt = 0; attempt <= SCANNER_CONFIG.http.maxRetries; attempt++) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('EXECUTION_CANCELLED: aborted during retry loop');
    }

    const controller = new AbortController();
    const onParentAbort = () => {
      controller.abort(
        options?.signal?.reason instanceof Error
          ? options.signal.reason
          : new Error('EXECUTION_CANCELLED: parent signal aborted')
      );
    };
    options?.signal?.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error(`Request timed out after ${SCANNER_CONFIG.http.timeoutMs}ms`)),
      SCANNER_CONFIG.http.timeoutMs
    );
    let retryAfterMs: number | null = null;
    try {
      let currentUrl = url;
      let response: Response | null = null;
      let redirectedTooMany = false;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error('EXECUTION_CANCELLED: parent signal aborted');
        }
        if (!isAllowedOfficialUrl(currentUrl, allowedHosts)) {
          throw new Error(`Blocked unsafe redirect target: ${currentUrl}`);
        }
        if (options?.beforeRequest) {
          const prep = await options.beforeRequest(currentUrl);
          if (!prep.allowed) {
            throw new Error(`Blocked by policy: ${prep.reason || currentUrl}`);
          }
        }
        const contactEmail = process.env.SCANNER_CONTACT_EMAIL?.trim();
        const userAgent = contactEmail
          ? `NaukriSync-OfficialNoticeChecker/1.0 (+mailto:${contactEmail})`
          : SCANNER_CONFIG.http.userAgent;
        response = await fetchFn(currentUrl, {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'User-Agent': userAgent,
            Accept: 'application/json, application/rss+xml, application/xml, text/html;q=0.9',
          },
        });

        // Re-validate final URL even if a mock fetch followed redirects internally
        if (response.url && !isAllowedOfficialUrl(response.url, allowedHosts)) {
          throw new Error(`Blocked unsafe resolved response URL: ${response.url}`);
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
            throw new Error(`Blocked redirect to non-official domain: ${nextUrl}`);
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }

      if (redirectedTooMany) {
        throw new Error(`Blocked redirect loop (non-retryable): too many redirects (>${MAX_REDIRECTS}) for ${url}`);
      }

      if (!response) {
        throw new Error(`No response received for ${url}`);
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const len = Number(contentLengthHeader);
        if (Number.isFinite(len) && len > maxBytes) {
          throw new Error(`Response exceeded maxResponseBytes (${len} > ${maxBytes}) for ${url}`);
        }
      }

      if (response.ok || response.status === 401 || response.status === 403 || response.status === 404) {
        // Read response body while the AbortController timer is STILL active!
        const body = await readBody(response);
        options?.onFetchResult?.(response.ok, response.ok ? undefined : 'http_error');
        return { response, body };
      }

      const statusDecision = classifyRetryability({
        httpStatus: response.status,
        parentAborted: Boolean(options?.signal?.aborted),
      });
      if (!statusDecision.retryable) {
        throw new Error(`HTTP ${response.status} (non-retryable: ${statusDecision.reason}) for ${url}`);
      }

      retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), Date.now(), maxRetryAfterMs);
      lastError = new Error(`HTTP ${response.status} for ${url}`);
    } catch (err) {
      const decision = classifyRetryability({
        error: err,
        parentAborted: Boolean(options?.signal?.aborted),
      });
      if (!decision.retryable) {
        options?.onFetchResult?.(false, classifyScannerError(err instanceof Error ? err.message : ''));
        throw err;
      }
      lastError = err;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onParentAbort);
    }

    if (attempt < SCANNER_CONFIG.http.maxRetries) {
      const remainingBudgetMs = computeRemainingRetryBudgetMs(
        fetchStartedAtMs,
        maxTotalRetryElapsedMs
      );
      if (remainingBudgetMs <= 0) {
        break;
      }
      const delay = computeBackoffDelayMs({
        attempt,
        baseBackoffMs,
        maxBackoffMs,
        jitterRatio,
        retryAfterMs,
        maxRetryAfterMs,
        randomFn: options?.randomFn,
      });
      if (delay > remainingBudgetMs) {
        break;
      }
      options?.onRetry?.();
      if (delay > 0) {
        await sleep(delay);
      }
    }
  }

  const finalErr = lastError instanceof Error ? lastError : new Error('Portal fetch failed after retries.');
  options?.onFetchResult?.(false, classifyScannerError(finalErr.message));
  throw finalErr;
}

export async function fetchWithRetry(
  url: string,
  fetchFn?: typeof fetch,
  options?: FetchWithRetryOptions
): Promise<Response> {
  const effectiveFetch =
    fetchFn ??
    createSafeHttpFetch({
      allowedHostnames: options?.allowedHostnames,
      maxResponseBytes: options?.maxResponseBytes,
      timeoutMs: SCANNER_CONFIG.http.timeoutMs,
    });
  const { response } = await fetchAndReadWithTimeout(url, effectiveFetch, async (res) => res, options);
  return response;
}

async function readResponseTextCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Response body exceeded maxResponseBytes (${maxBytes} bytes).`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response body exceeded maxResponseBytes (${total} > ${maxBytes} bytes).`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

function mergeVerificationNotes(existingNote: string, incomingNote: string, maxLen = 1000): string {
  const incoming = incomingNote.trim();
  const existing = existingNote.trim();
  if (!incoming) return existing.slice(-maxLen);
  if (!existing) return incoming.slice(0, maxLen);
  const sep = ' | ';
  const combined = `${existing}${sep}${incoming}`;
  if (combined.length <= maxLen) return combined;
  // Always preserve the NEWEST corrigendum note!
  if (incoming.length >= maxLen) return incoming.slice(0, maxLen);
  const keepExistingLen = Math.max(0, maxLen - incoming.length - sep.length - 1);
  if (keepExistingLen <= 0) return incoming.slice(0, maxLen);
  return `…${existing.slice(-keepExistingLen)}${sep}${incoming}`;
}

/**
 * Legacy dry-run helper preserved for existing unit tests (`scripts/test-eligibility.ts`).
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

/**
 * In-memory `ScannerRepository` implementation for deterministic tests and local dry runs.
 */
export class InMemoryScannerRepository implements ScannerRepository {
  public readonly jobs = new Map<string, JobNotification>();
  public readonly hashes = new Set<string>();
  public readonly amendments = new Map<string, AmendmentRecord>();
  public readonly originalSnapshots = new Map<string, OriginalJobSnapshot>();
  public readonly scanRuns: ScanRunRecord[] = [];
  public readonly deferredDetailUrls = new Map<string, string[]>();
  public readonly deferredDetailEntries = new Map<string, DeferredUrlEntry[]>();
  public readonly executionLocks = new Map<string, ScanExecutionLock>();
  public readonly executionStates = new Map<string, ExecutionCooldownState>();
  public readonly executionSummaries: ScanExecutionSummaryRecord[] = [];
  public readonly sourceHealth = new Map<string, SourceHealthSnapshot>();
  public readonly users: RegisteredUserRecord[];
  public readonly savedAlerts = new Map<string, DailyUserAlert>();
  public readonly notificationLedger = new Map<string, NotificationLedgerRecord>();

  constructor(seed?: {
    jobs?: JobNotification[];
    hashes?: string[];
    users?: RegisteredUserRecord[];
    amendments?: AmendmentRecord[];
    originalSnapshots?: OriginalJobSnapshot[];
    sourceHealth?: SourceHealthSnapshot[];
  }) {
    for (const job of seed?.jobs ?? []) {
      this.jobs.set(job.id, job);
    }
    for (const hash of seed?.hashes ?? []) {
      this.hashes.add(hash);
    }
    for (const amendment of seed?.amendments ?? []) {
      this.amendments.set(amendment.amendmentKey, amendment);
    }
    for (const snap of seed?.originalSnapshots ?? []) {
      this.originalSnapshots.set(snap.jobId, snap);
    }
    for (const health of seed?.sourceHealth ?? []) {
      this.sourceHealth.set(health.sourceId, { ...health });
    }
    this.users = (seed?.users ?? []).map((u) => ({
      ...u,
      existingAlertIds: new Set(u.existingAlertIds ?? []),
    }));
  }

  async listExistingJobs(): Promise<JobNotification[]> {
    return Array.from(this.jobs.values());
  }

  async listKnownContentHashes(): Promise<Set<string>> {
    return new Set(this.hashes);
  }

  async upsertJob(job: JobNotification, contentHash: string): Promise<void> {
    this.jobs.set(job.id, job);
    if (contentHash) {
      this.hashes.add(contentHash);
    }
  }

  async recordScanRun(run: ScanRunRecord): Promise<void> {
    this.scanRuns.push(run);
  }

  private normalizeDeferredEntries(entries: DeferredUrlEntry[]): {
    entries: DeferredUrlEntry[];
    truncatedCount: number;
    terminalCount: number;
  } {
    const byUrl = new Map<string, DeferredUrlEntry>();
    for (const raw of entries) {
      const url = typeof raw.url === 'string' ? raw.url.trim() : '';
      if (!url) continue;
      if (!byUrl.has(url)) {
        byUrl.set(url, {
          url,
          status: raw.status === 'failed_terminal' ? 'failed_terminal' : 'queued',
          retryCount: Math.max(0, Math.floor(Number(raw.retryCount) || 0)),
          firstSeenAt: raw.firstSeenAt || new Date().toISOString(),
          ...(raw.lastAttemptedAt ? { lastAttemptedAt: raw.lastAttemptedAt } : {}),
          ...(raw.lastFailedAt ? { lastFailedAt: raw.lastFailedAt } : {}),
          ...(raw.lastError ? { lastError: redactSensitiveText(raw.lastError, 240) } : {}),
        });
      }
    }
    const queuedAll: DeferredUrlEntry[] = [];
    const terminalAll: DeferredUrlEntry[] = [];
    for (const entry of byUrl.values()) {
      if (entry.status === 'failed_terminal') {
        terminalAll.push(entry);
      } else {
        queuedAll.push(entry);
      }
    }
    const maxQueued = SCANNER_CONFIG.automation.maxDeferredUrlsPerSource;
    const maxTerminal = SCANNER_CONFIG.automation.maxTerminalDeferredUrlsPerSource;
    const queued = queuedAll.slice(0, maxQueued);
    const terminal = terminalAll.slice(-maxTerminal);
    const truncatedCount = Math.max(0, queuedAll.length - queued.length);
    return {
      entries: [...queued, ...terminal],
      truncatedCount,
      terminalCount: terminal.length,
    };
  }

  async listDeferredDetailUrls(sourceId: string): Promise<string[]> {
    const entries = await this.listDeferredDetailEntries(sourceId);
    return entries.filter((e) => e.status === 'queued').map((e) => e.url);
  }

  async saveDeferredDetailUrls(sourceId: string, urls: string[]): Promise<void> {
    const nowIso = new Date().toISOString();
    const entries: DeferredUrlEntry[] = urls.map((url) => ({
      url,
      status: 'queued',
      retryCount: 0,
      firstSeenAt: nowIso,
    }));
    await this.saveDeferredDetailEntries(sourceId, entries);
  }

  async listDeferredDetailEntries(sourceId: string): Promise<DeferredUrlEntry[]> {
    const stored = this.deferredDetailEntries.get(sourceId);
    if (stored) {
      return stored.map((e) => ({ ...e }));
    }
    const legacy = this.deferredDetailUrls.get(sourceId) ?? [];
    const nowIso = new Date().toISOString();
    return legacy.map((url) => ({
      url,
      status: 'queued' as const,
      retryCount: 0,
      firstSeenAt: nowIso,
    }));
  }

  async saveDeferredDetailEntries(
    sourceId: string,
    entries: DeferredUrlEntry[]
  ): Promise<DeferredUrlQueueSaveResult> {
    const normalized = this.normalizeDeferredEntries(entries);
    if (normalized.entries.length === 0) {
      this.deferredDetailEntries.delete(sourceId);
      this.deferredDetailUrls.delete(sourceId);
    } else {
      this.deferredDetailEntries.set(sourceId, normalized.entries);
      const queuedUrls = normalized.entries.filter((e) => e.status === 'queued').map((e) => e.url);
      if (queuedUrls.length > 0) {
        this.deferredDetailUrls.set(sourceId, queuedUrls);
      } else {
        this.deferredDetailUrls.delete(sourceId);
      }
    }
    return {
      savedCount: normalized.entries.filter((e) => e.status === 'queued').length,
      truncatedCount: normalized.truncatedCount,
      terminalCount: normalized.terminalCount,
    };
  }

  async updateDeferredDetailEntries(
    sourceId: string,
    updater: (existing: DeferredUrlEntry[]) => DeferredUrlEntry[]
  ): Promise<DeferredUrlQueueSaveResult> {
    const existing = await this.listDeferredDetailEntries(sourceId);
    const next = updater(existing);
    return this.saveDeferredDetailEntries(sourceId, next);
  }

  async acquireExecutionLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now = new Date()
  ): Promise<AcquireLockResult> {
    const safeOwner = ownerId.trim();
    if (!safeOwner) return { acquired: false, reason: 'error' };
    const safeTtl = Math.min(Math.max(Math.round(ttlMs || SCANNER_CONFIG.automation.defaultLockTtlMs), 1_000), 3_600_000);
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const existing = this.executionLocks.get(lockKey);
    if (existing && existing.expiresAtMs > nowMs && existing.ownerId !== safeOwner) {
      return {
        acquired: false,
        reason: 'already_held',
        existingOwnerId: existing.ownerId,
        existingExpiresAt: existing.expiresAt,
      };
    }
    const isSameOwner = Boolean(existing && existing.ownerId === safeOwner);
    const prevToken = typeof existing?.fencingToken === 'number' ? existing.fencingToken : 0;
    const fencingToken = isSameOwner ? prevToken : prevToken + 1;
    const expiresAtMs = nowMs + safeTtl;
    const lock: ScanExecutionLock = {
      lockKey,
      ownerId: safeOwner,
      acquiredAt: isSameOwner && existing ? existing.acquiredAt : nowIso,
      heartbeatAt: nowIso,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      fencingToken,
    };
    this.executionLocks.set(lockKey, lock);
    return {
      acquired: true,
      ownerId: safeOwner,
      fencingToken,
      lock,
      recoveredExpiredLock: Boolean(existing && existing.ownerId !== safeOwner),
    };
  }

  async renewExecutionLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now = new Date(),
    expectedFencingToken?: number
  ): Promise<boolean> {
    const existing = this.executionLocks.get(lockKey);
    const nowMs = now.getTime();
    if (!existing || existing.ownerId !== ownerId.trim()) return false;
    if (existing.expiresAtMs <= nowMs) return false;
    if (
      expectedFencingToken !== undefined &&
      existing.fencingToken !== expectedFencingToken
    ) {
      return false;
    }
    const safeTtl = Math.min(Math.max(Math.round(ttlMs || SCANNER_CONFIG.automation.defaultLockTtlMs), 1_000), 3_600_000);
    const expiresAtMs = nowMs + safeTtl;
    this.executionLocks.set(lockKey, {
      ...existing,
      heartbeatAt: now.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    });
    return true;
  }

  async releaseExecutionLock(
    lockKey: string,
    ownerId: string,
    expectedFencingToken?: number
  ): Promise<ReleaseLockResult> {
    const existing = this.executionLocks.get(lockKey);
    if (!existing) return { released: false, reason: 'not_found' };
    if (existing.ownerId !== ownerId.trim()) return { released: false, reason: 'not_owner' };
    if (
      expectedFencingToken !== undefined &&
      existing.fencingToken !== expectedFencingToken
    ) {
      return { released: false, reason: 'fencing_token_mismatch' };
    }
    this.executionLocks.delete(lockKey);
    return { released: true };
  }

  async getExecutionState(lockKey: string): Promise<ExecutionCooldownState | null> {
    const state = this.executionStates.get(lockKey);
    return state ? { ...state } : null;
  }

  async recordExecutionCompleted(
    lockKey: string,
    completedAtMs: number,
    executionId: string
  ): Promise<void> {
    const prev = this.executionStates.get(lockKey);
    const nextMs = Math.max(prev?.lastCompletedAtMs ?? 0, completedAtMs);
    this.executionStates.set(lockKey, {
      lastCompletedAtMs: nextMs,
      lastExecutionId: executionId,
    });
  }

  async saveExecutionSummary(record: ScanExecutionSummaryRecord): Promise<void> {
    const idx = this.executionSummaries.findIndex((r) => r.executionId === record.executionId);
    const safeCopy: ScanExecutionSummaryRecord = {
      ...record,
      errorCategories: { ...record.errorCategories },
      ...(record.lastErrorSummary ? { lastErrorSummary: redactSensitiveText(record.lastErrorSummary, 240) } : {}),
      schedulerActive: false,
      autoPublishAllowed: false,
    };
    if (idx >= 0) {
      this.executionSummaries[idx] = safeCopy;
    } else {
      this.executionSummaries.push(safeCopy);
    }
  }

  async listExecutionSummaries(limit = 20): Promise<ScanExecutionSummaryRecord[]> {
    return [...this.executionSummaries]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, Math.min(Math.max(Math.floor(limit), 1), 100));
  }

  async getSourceHealth(sourceId: string): Promise<SourceHealthSnapshot | null> {
    const found = this.sourceHealth.get(sourceId);
    return found ? { ...found } : null;
  }

  async saveSourceHealth(snapshot: SourceHealthSnapshot): Promise<void> {
    this.sourceHealth.set(snapshot.sourceId, {
      ...snapshot,
      lastReason: redactSensitiveText(snapshot.lastReason ?? '', 240),
    });
  }

  async listSourceHealth(): Promise<SourceHealthSnapshot[]> {
    return Array.from(this.sourceHealth.values()).map((h) => ({ ...h }));
  }

  async listAmendments(): Promise<AmendmentRecord[]> {
    return Array.from(this.amendments.values());
  }

  async saveAmendment(record: AmendmentRecord): Promise<void> {
    this.amendments.set(record.amendmentKey, record);
  }

  async listOriginalSnapshots(): Promise<OriginalJobSnapshot[]> {
    return Array.from(this.originalSnapshots.values());
  }

  async saveOriginalSnapshot(snapshot: OriginalJobSnapshot): Promise<void> {
    if (!this.originalSnapshots.has(snapshot.jobId)) {
      this.originalSnapshots.set(snapshot.jobId, snapshot);
    }
  }

  async listRegisteredUsers(): Promise<RegisteredUserRecord[]> {
    return this.users;
  }

  async saveUserAlertsWithCreated(
    alerts: DailyUserAlert[]
  ): Promise<{ savedCount: number; createdAlerts: DailyUserAlert[]; failedAlertIds?: string[] }> {
    const safeIdRe = /^[a-zA-Z0-9_-]{1,128}$/;
    const createdAlerts: DailyUserAlert[] = [];
    const failedAlertIds: string[] = [];
    const usersById = new Map(this.users.map((u) => [u.uid, u]));
    for (const alert of alerts) {
      if (alert.isDemo) continue;
      if (!safeIdRe.test(alert.userId) || !safeIdRe.test(alert.id)) {
        failedAlertIds.push(alert.id || 'unknown');
        continue;
      }
      const key = `${alert.userId}:${alert.id}`;
      if (this.savedAlerts.has(key)) continue;
      const stored: DailyUserAlert = {
        ...alert,
        read: false,
        deliveryStatus: alert.deliveryStatus ?? 'pending',
        deliveryAttempts: alert.deliveryAttempts ?? 0,
      };
      this.savedAlerts.set(key, stored);
      const user = usersById.get(alert.userId);
      if (user) {
        if (!user.existingAlertIds) user.existingAlertIds = new Set();
        user.existingAlertIds.add(alert.id);
      }
      createdAlerts.push(stored);
    }
    return { savedCount: createdAlerts.length, createdAlerts, failedAlertIds };
  }

  async saveUserAlerts(alerts: DailyUserAlert[]): Promise<number> {
    const { savedCount } = await this.saveUserAlertsWithCreated(alerts);
    return savedCount;
  }

  async recordAlertDeliveryStatus(
    userId: string,
    alertId: string,
    update: NotificationDeliveryStatusUpdate
  ): Promise<{ updated: boolean; reason?: string }> {
    const safeIdRe = /^[a-zA-Z0-9_-]{1,128}$/;
    if (!safeIdRe.test(userId) || !safeIdRe.test(alertId)) {
      return { updated: false, reason: 'invalid_id' };
    }
    const isValidIsoTimestamp = (v: unknown): v is string =>
      typeof v === 'string' && v.trim().length > 0 && !Number.isNaN(Date.parse(v));

    if (update.status === 'delivered' && !isValidIsoTimestamp(update.deliveredAt)) {
      return { updated: false, reason: 'missing_delivered_at' };
    }

    const key = `${userId}:${alertId}`;
    const existing = this.savedAlerts.get(key);
    if (!existing) return { updated: false, reason: 'not_found' };
    if (existing.userId !== userId) return { updated: false, reason: 'owner_mismatch' };
    if (existing.deliveryStatus === 'delivered' && update.status !== 'delivered') {
      return { updated: false, reason: 'already_delivered' };
    }
    if (
      existing.deliveryStatus === 'partial' &&
      update.status !== 'partial' &&
      update.status !== 'delivered'
    ) {
      return { updated: false, reason: 'cannot_regress_partial' };
    }
    const allowDeliveredAt = update.status === 'delivered' || update.status === 'partial';
    const mergeKeys = (prev?: string[], next?: string[]): string[] | undefined => {
      const merged = new Set<string>([...(prev ?? []), ...(next ?? [])]);
      return merged.size > 0 ? Array.from(merged).slice(0, 500) : undefined;
    };
    const deliveredTokenKeys = mergeKeys(existing.deliveredTokenKeys, update.deliveredTokenKeys);
    const ambiguousTokenKeys = mergeKeys(existing.ambiguousTokenKeys, update.ambiguousTokenKeys);

    this.savedAlerts.set(key, {
      ...existing,
      // Explicitly preserve existing read/unread state
      read: existing.read,
      deliveryStatus: update.status,
      deliveryAttempts: Math.max(existing.deliveryAttempts ?? 0, Math.max(0, Math.floor(update.attempts))),
      firstAttemptedAt: existing.firstAttemptedAt ?? update.attemptedAt,
      lastAttemptedAt: update.attemptedAt,
      ...(allowDeliveredAt && isValidIsoTimestamp(update.deliveredAt) ? { deliveredAt: update.deliveredAt } : {}),
      ...(deliveredTokenKeys ? { deliveredTokenKeys } : {}),
      ...(ambiguousTokenKeys ? { ambiguousTokenKeys } : {}),
      ...(update.errorClass ? { lastDeliveryErrorClass: update.errorClass } : {}),
      ...(update.errorCode ? { lastDeliveryErrorCode: redactSensitiveText(update.errorCode, 80) } : {}),
    });
    return { updated: true };
  }

  async recordNotificationLedgerStatus(
    userId: string,
    alertId: string,
    update: NotificationLedgerUpdate
  ): Promise<{ updated: boolean; ledgerId?: string; reason?: string }> {
    const safeIdRe = /^[a-zA-Z0-9_-]{1,128}$/;
    const safeTokenKeyRe = /^t_[a-zA-Z0-9_-]{1,32}$/;
    if (!safeIdRe.test(userId) || !safeIdRe.test(alertId) || !safeIdRe.test(update.jobId)) {
      return { updated: false, reason: 'invalid_id' };
    }
    const isValidIso = (v: unknown): v is string =>
      typeof v === 'string' && v.trim().length > 0 && !Number.isNaN(Date.parse(v));
    if (update.status === 'delivered' && !isValidIso(update.deliveredAt)) {
      return { updated: false, reason: 'missing_delivered_at' };
    }

    const ledgerId = `nl_${createHash('sha256')
      .update(`${userId}\0${update.channel}\0${alertId}`)
      .digest('hex')
      .slice(0, 40)}`;
    const existing = this.notificationLedger.get(ledgerId);
    if (existing) {
      if (existing.userId !== userId || existing.channel !== update.channel) {
        return { updated: false, ledgerId, reason: 'owner_mismatch' };
      }
      if (existing.status === 'delivered' && update.status !== 'delivered') {
        return { updated: false, ledgerId, reason: 'already_delivered' };
      }
      if (
        existing.status === 'partial' &&
        update.status !== 'partial' &&
        update.status !== 'delivered'
      ) {
        return { updated: false, ledgerId, reason: 'cannot_regress_partial' };
      }
    }
    const sanitizeKeys = (prev?: string[], next?: string[]): string[] | undefined => {
      const merged = new Set<string>();
      for (const k of [...(prev ?? []), ...(next ?? [])]) {
        if (safeTokenKeyRe.test(k)) merged.add(k);
      }
      return merged.size > 0 ? Array.from(merged).slice(0, 500) : undefined;
    };
    const deliveredTokenKeys = sanitizeKeys(existing?.deliveredTokenKeys, update.deliveredTokenKeys);
    const ambiguousTokenKeys = sanitizeKeys(existing?.ambiguousTokenKeys, update.ambiguousTokenKeys);
    const unresolvedStatuses = new Set<NotificationDeliveryStatus>([
      'pending',
      'partial',
      'failed_retryable',
    ]);
    const hasAmbiguous = Boolean(ambiguousTokenKeys && ambiguousTokenKeys.length > 0);
    if (update.status === 'delivered' && hasAmbiguous) {
      return { updated: false, ledgerId, reason: 'unresolved_ambiguous_tokens' };
    }
    const isResolved = !unresolvedStatuses.has(update.status) && !hasAmbiguous;
    const retentionDays = Math.min(Math.max(Math.floor(update.retentionDays ?? 90), 7), 365);
    const nowIso = new Date().toISOString();
    const allowDeliveredAt = update.status === 'delivered' || update.status === 'partial';
    const nextDeliveredAt =
      allowDeliveredAt && isValidIso(update.deliveredAt)
        ? update.deliveredAt
        : allowDeliveredAt
        ? existing?.deliveredAt
        : undefined;

    this.notificationLedger.set(ledgerId, {
      ledgerId,
      userId,
      alertId,
      jobId: update.jobId.slice(0, 128),
      category: update.category,
      channel: update.channel,
      status: update.status,
      attempts: Math.max(existing?.attempts ?? 0, Math.max(0, Math.floor(update.attempts))),
      ...(update.executionId || existing?.executionId
        ? { executionId: redactSensitiveText(update.executionId ?? existing?.executionId ?? '', 80) }
        : {}),
      firstAttemptedAt: existing?.firstAttemptedAt ?? update.attemptedAt,
      lastAttemptedAt: update.attemptedAt,
      ...(nextDeliveredAt ? { deliveredAt: nextDeliveredAt } : {}),
      ...(deliveredTokenKeys ? { deliveredTokenKeys } : {}),
      ...(ambiguousTokenKeys ? { ambiguousTokenKeys } : {}),
      ...(update.deliveryGuarantee || existing?.deliveryGuarantee
        ? { deliveryGuarantee: update.deliveryGuarantee ?? existing?.deliveryGuarantee }
        : {}),
      ...(update.errorClass ? { errorClass: update.errorClass } : {}),
      ...(update.errorCode ? { errorCode: redactSensitiveText(update.errorCode, 80) } : {}),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(isResolved
        ? { retentionExpiresAt: new Date(Date.now() + retentionDays * 86_400_000).toISOString() }
        : {}),
    });
    return { updated: true, ledgerId };
  }

  async listNotificationLedgerEntries(
    userId: string,
    maxItems = 2_000
  ): Promise<NotificationLedgerRecord[]> {
    const safeLimit = Math.min(Math.max(Math.floor(maxItems), 1), 5_000);
    return Array.from(this.notificationLedger.values())
      .filter((r) => r.userId === userId)
      .sort((a, b) => a.ledgerId.localeCompare(b.ledgerId))
      .slice(0, safeLimit)
      .map((r) => ({ ...r }));
  }

  async cleanupNotificationLedger(
    now: Date = new Date(),
    maxDeletes = 100
  ): Promise<{ deletedCount: number; skippedUnresolved: number }> {
    const safeMax = Math.min(Math.max(Math.floor(maxDeletes), 1), 500);
    const unresolved = new Set<NotificationDeliveryStatus>([
      'pending',
      'partial',
      'failed_retryable',
    ]);
    const nowIso = now.toISOString();
    let deletedCount = 0;
    let skippedUnresolved = 0;
    const eligible: Array<[string, NotificationLedgerRecord]> = [];

    for (const [id, rec] of this.notificationLedger.entries()) {
      if (
        unresolved.has(rec.status) ||
        (rec.ambiguousTokenKeys?.length ?? 0) > 0 ||
        !rec.retentionExpiresAt
      ) {
        skippedUnresolved++;
        continue;
      }
      if (rec.retentionExpiresAt < nowIso) {
        eligible.push([id, rec]);
      }
    }

    eligible.sort((a, b) => {
      const expCmp = (a[1].retentionExpiresAt ?? '').localeCompare(b[1].retentionExpiresAt ?? '');
      if (expCmp !== 0) return expCmp;
      return a[0].localeCompare(b[0]);
    });

    for (const [id] of eligible) {
      if (deletedCount >= safeMax) break;
      this.notificationLedger.delete(id);
      deletedCount++;
    }

    return { deletedCount, skippedUnresolved };
  }
}

function inferRecruitmentCategory(source: ScanSourceRecord): RecruitmentCategory {
  const text = `${source.sourceId} ${source.shortCode ?? ''} ${source.organizationName}`.toLowerCase();
  if (text.includes('upsc')) return 'UPSC';
  if (text.includes('ssc')) return 'SSC';
  if (text.includes('rrb') || text.includes('railway')) return 'Indian Railways';
  if (text.includes('ibps') || text.includes('sbi') || text.includes('rbi') || text.includes('bank')) return 'Banking';
  if (text.includes('isro')) return 'ISRO';
  if (text.includes('drdo')) return 'DRDO';
  if (text.includes('army')) return 'Indian Army';
  if (text.includes('navy')) return 'Indian Navy';
  if (text.includes('air force') || text.includes('afcat')) return 'Indian Air Force';
  if (text.includes('coast guard')) return 'Indian Coast Guard';
  if (text.includes('police')) return 'Police and Uniformed Services';
  if (text.includes('aiims') || text.includes('health')) return 'Government Hospitals and Health Departments';
  if (text.includes('psc')) return 'State Public Service Commissions';
  if (text.includes('court')) return 'Courts and Judicial Recruitment';
  if (text.includes('university') || text.includes('ugc')) return 'Government Universities and Colleges';
  if (text.includes('psu') || text.includes('ntpc') || text.includes('ongc') || text.includes('bhel')) return 'Public Sector Undertakings';
  return 'Central Government';
}

function materializeJobRecord(
  candidate: ExtractedNoticeCandidate,
  source: ScanSourceRecord,
  decision: { verificationStatus: JobNotification['verificationStatus']; isPublished: boolean; reasons: string[] },
  now: Date
): JobNotification {
  const today = getTodayIST(now);
  const draft = createEmptyJobDraft();
  const ext = candidate.extractedJob ?? {};
  const generatedId =
    ext.id && /^[a-zA-Z0-9_-]{3,100}$/.test(ext.id)
      ? ext.id
      : slugifyJobId(
          source.shortCode || source.sourceId,
          candidate.advtNumber || candidate.recruitmentCycleId || candidate.title,
          candidate.publicationDate || today
        );

  const evidenceKeys = Object.keys(candidate.evidence ?? {});
  const evidenceSummary =
    evidenceKeys.length > 0 ? `Evidence fields captured: ${evidenceKeys.join(', ')}.` : 'Minimal metadata captured.';

  const recruitmentStatus: JobNotification['recruitmentStatus'] =
    decision.verificationStatus === 'Cancelled'
      ? 'Cancelled'
      : decision.verificationStatus === 'Expired'
      ? 'Closed'
      : ext.applicationStartDate && ext.applicationStartDate > today
      ? 'Upcoming'
      : 'Active';

  const isVerified = decision.verificationStatus === 'Verified Official Notification';
  return {
    ...draft,
    ...ext,
    id: generatedId,
    title: candidate.title.slice(0, 220),
    organization: ext.organization || source.organizationName,
    shortOrg: ext.shortOrg || source.shortCode || source.organizationName.slice(0, 18),
    recruitmentCategory: ext.recruitmentCategory || inferRecruitmentCategory(source),
    advtNumber: candidate.advtNumber,
    notificationDate: ext.notificationDate || candidate.publicationDate || '',
    publicationDate: candidate.publicationDate || ext.publicationDate || '',
    applicationStartDate: ext.applicationStartDate || '',
    applicationEndDate: ext.applicationEndDate || '',
    ageCutoffDate: ext.ageCutoffDate || (isVerified ? ext.applicationEndDate || '' : ''),
    minAge: ext.minAge ?? null,
    maxAgeGeneral: ext.maxAgeGeneral ?? null,
    officialUrl: candidate.officialUrl.slice(0, 500),
    officialPdfUrl: candidate.officialPdfUrl.slice(0, 500),
    applicationUrl: (ext.applicationUrl || '').slice(0, 500),
    sourceId: source.sourceId.slice(0, 100),
    portalSourceName: (source.shortCode || source.organizationName).slice(0, 120),
    lastVerifiedDate: decision.verificationStatus === 'Verified Official Notification' ? today : '',
    verificationStatus: decision.verificationStatus,
    recruitmentStatus,
    isPublished: decision.isPublished,
    verificationNotes: `${decision.reasons.join(' ')} ${evidenceSummary}`.trim().slice(0, 1000),
    verifiedByUid:
      decision.verificationStatus === 'Verified Official Notification'
        ? 'system-automated-scanner'
        : '',
    verifiedByEmail:
      decision.verificationStatus === 'Verified Official Notification'
        ? 'automated-scanner@system'
        : '',
    verificationHistory: [
      {
        status: decision.verificationStatus,
        action:
          decision.verificationStatus === 'Verified Official Notification'
            ? 'verified'
            : decision.verificationStatus === 'Cancelled'
            ? 'cancelled'
            : decision.verificationStatus === 'Expired'
            ? 'expired'
            : 'flagged_pending',
        note: (decision.reasons[0] || 'Processed by automated official notice pipeline.').slice(0, 300),
        byUid: 'system-automated-scanner',
        byEmail: 'automated-scanner@system',
        at: now.toISOString(),
      },
    ],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

export interface PdfPipelineStats {
  attempted: number;
  extracted: number;
  completeExtractions: number;
  partialExtractions: number;
  scannedOrEmpty: number;
  failed: number;
}

export interface PipelineOptions {
  fetchFn?: typeof fetch;
  enableGeminiExtraction?: boolean;
  enablePdfExtraction?: boolean;
  respectRobotsTxt?: boolean;
  minDelayBetweenSameDomainMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  maxRetryAfterMs?: number;
  maxTotalRetryElapsedMs?: number;
  randomFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional cancellation signal propagated from Cloud Run timeout or SIGTERM. */
  signal?: AbortSignal;
  /** Optional caller-supplied executionId (for lock/history correlation). */
  executionId?: string;
  /** Optional trigger label stored in execution history summary. */
  trigger?: ScanExecutionSummaryRecord['trigger'];
  /** Optional lock owner ID stored in execution history summary. */
  lockOwnerId?: string;
  /** Optional fencing token captured when lock was acquired. */
  fencingToken?: number;
  /** Optional hook asserting this worker still holds lock ownership before persisting/advancing. */
  assertOwnership?: () => Promise<void> | void;
  /** Optional live progress callback for preserving partial counts on timeout/crash. */
  onProgress?: (partial: Partial<ScanExecutionSummaryRecord>) => void;
  now?: Date;
  maxDetailPagesPerRun?: number;
  geminiMaxConcurrent?: number;
  /** When true, runs full discovery, extraction, verification, matching & alert prep with ZERO repository writes. */
  dryRun?: boolean;
  /** Optional FCM dispatcher invoked with newly created alerts (stays in dry-run unless explicitly enabled). */
  fcmDispatcher?: FcmNotificationDispatcher;
  onSourceHealthUpdated?: (snapshot: SourceHealthSnapshot) => void;
  onAlertsSaved?: (createdAlerts: DailyUserAlert[], summary: PipelineSummary) => Promise<void> | void;
}

export interface SkippedSourceReason {
  sourceId: string;
  reason: string;
  classification: ErrorClassification | 'policy_inactive' | 'policy_manual';
}

export interface PipelineSummary {
  executionId: string;
  status: ScanExecutionStatus;
  cancelled: boolean;
  dryRun: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  runs: ScanRunRecord[];
  sourcesAttempted: number;
  sourcesSucceeded: number;
  sourcesFailed: number;
  sourcesSkipped: number;
  deferredUrlsCount: number;
  deferredQueueTruncatedCount: number;
  healthPersistenceFailed: boolean;
  summaryPersistenceFailed: boolean;
  deliveryLedgerPersistenceFailed: boolean;
  deliveryPersistenceFailures: number;
  deliveryPersistenceFailedAlertIds: string[];
  ledgerRecordsWritten: number;
  digestsRecorded: number;
  digestsSkippedDuplicate: number;
  usersProcessed: number;
  skippedSourceReasons: SkippedSourceReason[];
  fetchesSucceeded: number;
  fetchesFailed: number;
  extractionsAttempted: number;
  extractionsSucceeded: number;
  extractionsFailed: number;
  retriesTotal: number;
  rateLimitWaits: number;
  errorClassifications: Partial<Record<ErrorClassification, number>>;
  newJobs: number;
  verifiedJobs: number;
  pendingJobs: number;
  rejectedJobs: number;
  updatedJobs: number;
  duplicatesSkipped: number;
  blockedSources: string[];
  expiredCount: number;
  events: JobChangeEvent[];
  matchRecords: MatchRecord[];
  alertsCreated: number;
  alertStats: AlertGenerationStats;
  dailyDigests?: DailyDigestSummary[];
  fcmReport?: FcmDeliveryReport;
  pdfStats: PdfPipelineStats;
  amendmentRecords: AmendmentRecord[];
  pendingAmendments: AmendmentRecord[];
  ambiguousAmendments: AmendmentRecord[];
  originalSnapshots: OriginalJobSnapshot[];
  sourceHealthUpdates: SourceHealthSnapshot[];
  schedulerActive: false;
  autoPublishAllowed: false;
}

interface RobotsCheckResult {
  state: 'rules' | 'missing' | 'unavailable';
  rules: RobotsRules | null;
  httpStatus?: number | null;
  reason?: string;
}

type RobotsHealthStatus =
  | 'blocked_403'
  | 'blocked_418'
  | 'access_restricted'
  | 'server_error_5xx'
  | 'timeout_or_error';

function classifyRobotsOutcomeFromReason(reason: string): {
  robotsStatus?: RobotsHealthStatus;
  httpStatus?: number | null;
  isTransient: boolean;
} {
  const lower = reason.toLowerCase();
  if (!lower.includes('robots')) {
    return { isTransient: false };
  }
  const httpMatch = reason.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    if (code === 418) {
      return { robotsStatus: 'blocked_418', httpStatus: 418, isTransient: false };
    }
    if (code === 401 || code === 451) {
      return { robotsStatus: 'access_restricted', httpStatus: code, isTransient: false };
    }
    if (code === 403) {
      return { robotsStatus: 'blocked_403', httpStatus: 403, isTransient: false };
    }
    if (code >= 500 && code <= 599) {
      return { robotsStatus: 'server_error_5xx', httpStatus: code, isTransient: true };
    }
    if (code === 408 || code === 429) {
      return { robotsStatus: 'timeout_or_error', httpStatus: code, isTransient: true };
    }
  }
  if (lower.includes('robots.txt unavailable')) {
    return { robotsStatus: 'timeout_or_error', httpStatus: null, isTransient: true };
  }
  if (
    lower.includes('blocked by robots.txt rule') ||
    (lower.includes('robots.txt') &&
      (lower.includes('disallow') || lower.includes('denied') || lower.includes('forbidden')))
  ) {
    return { robotsStatus: 'blocked_403', httpStatus: null, isTransient: false };
  }
  if (lower.includes('418')) {
    return { robotsStatus: 'blocked_418', httpStatus: 418, isTransient: false };
  }
  if (lower.includes('401')) {
    return { robotsStatus: 'access_restricted', httpStatus: 401, isTransient: false };
  }
  if (lower.includes('451')) {
    return { robotsStatus: 'access_restricted', httpStatus: 451, isTransient: false };
  }
  if (lower.includes('403')) {
    return { robotsStatus: 'blocked_403', httpStatus: 403, isTransient: false };
  }
  return { robotsStatus: 'timeout_or_error', httpStatus: null, isTransient: true };
}

function classifyTransientRobotsError(
  reason: string,
  httpStatus?: number | null
): ErrorClassification {
  const lower = reason.toLowerCase();
  if (lower.includes('timed out') || lower.includes('timeout') || httpStatus === 408) {
    return 'timeout';
  }
  if (httpStatus != null && httpStatus >= 400) {
    return 'http_error';
  }
  return 'other';
}

async function fetchRobotsForOrigin(
  targetUrl: string,
  fetchFn: typeof fetch,
  allowedHostnames: ReadonlySet<string>,
  retryOpts?: Pick<FetchWithRetryOptions, 'baseBackoffMs' | 'maxBackoffMs' | 'jitterRatio' | 'maxRetryAfterMs' | 'maxTotalRetryElapsedMs' | 'signal' | 'randomFn' | 'sleepFn'>
): Promise<RobotsCheckResult> {
  try {
    const parsed = new URL(targetUrl);
    const robotsUrl = `${parsed.protocol}//${parsed.host}/robots.txt`;
    if (!isAllowedOfficialUrl(robotsUrl, allowedHostnames)) {
      return {
        state: 'unavailable',
        rules: null,
        reason: `robots.txt host not approved for source: ${robotsUrl}`,
      };
    }
    const { response, body } = await fetchAndReadWithTimeout(
      robotsUrl,
      fetchFn,
      (res) => readResponseTextCapped(res, 256 * 1024),
      {
        maxResponseBytes: 256 * 1024,
        baseBackoffMs: retryOpts?.baseBackoffMs,
        maxBackoffMs: retryOpts?.maxBackoffMs,
        jitterRatio: retryOpts?.jitterRatio,
        maxRetryAfterMs: retryOpts?.maxRetryAfterMs,
        maxTotalRetryElapsedMs: retryOpts?.maxTotalRetryElapsedMs,
        signal: retryOpts?.signal,
        randomFn: retryOpts?.randomFn,
        sleepFn: retryOpts?.sleepFn,
        allowedHostnames,
      }
    );
    // Explicitly no robots.txt published
    if (response.status === 404 || response.status === 410) {
      return { state: 'missing', rules: null, httpStatus: response.status };
    }
    // Fail closed on 401/403 or any non-2xx status
    if (!response.ok) {
      return {
        state: 'unavailable',
        rules: null,
        httpStatus: response.status,
        reason: `robots.txt check returned HTTP ${response.status} for ${parsed.hostname}; refusing to crawl until retry succeeds.`,
      };
    }
    return {
      state: 'rules',
      rules: parseRobotsTxt(body),
      httpStatus: response.status,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error';
    if (
      retryOpts?.signal?.aborted ||
      msg.includes('EXECUTION_CANCELLED') ||
      msg.includes('EXECUTION_TIMEOUT')
    ) {
      throw err;
    }
    return {
      state: 'unavailable',
      rules: null,
      reason: `robots.txt unavailable for ${targetUrl} (${msg.slice(0, 140)}); refusing to crawl until retry succeeds.`,
    };
  }
}

/**
 * Runs a full automated discovery, verification, deduplication, corrigendum
 * reconciliation, expiration sweep, and personalized daily alert cycle.
 */
export async function runDiscoveryPipeline(
  sources: ScanSourceRecord[],
  repository: ScannerRepository,
  options: PipelineOptions = {}
): Promise<PipelineSummary> {
  const now = options.now ?? new Date();
  const dryRun = Boolean(options.dryRun);
  const wallStartMs = Date.now();
  const executionId =
    options.executionId?.trim() || `exec-${now.getTime().toString(36)}-${randomUUID().slice(0, 8)}`;
  const trigger = options.trigger ?? 'pipeline_direct';
  const today = getTodayIST(now);
  const startedAt = now.toISOString();
  const retryOpts = {
    baseBackoffMs: options.baseBackoffMs,
    maxBackoffMs: options.maxBackoffMs,
    jitterRatio: options.jitterRatio,
    maxRetryAfterMs: options.maxRetryAfterMs,
    maxTotalRetryElapsedMs: options.maxTotalRetryElapsedMs,
    signal: options.signal,
    randomFn: options.randomFn,
    sleepFn: options.sleepFn,
  };
  const sourceHealthUpdates: SourceHealthSnapshot[] = [];
  const deferredCountBySource = new Map<string, number>();
  let deferredQueueTruncatedCount = 0;
  let healthPersistenceFailed = false;
  let summaryPersistenceFailed = false;
  let deliveryLedgerPersistenceFailed = false;
  let deliveryPersistenceFailures = 0;
  const deliveryPersistenceFailedAlertIds: string[] = [];
  let ledgerRecordsWritten = 0;
  let digestsRecorded = 0;
  let digestsSkippedDuplicate = 0;
  let usersProcessed = 0;
  let cancelled = false;
  let lastErrorSummary = '';

  const assertActiveExecution = async () => {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('EXECUTION_CANCELLED: execution aborted.');
    }
    if (options.assertOwnership) {
      await options.assertOwnership();
    }
  };

  const recordRun = async (run: ScanRunRecord) => {
    if (!dryRun) {
      await repository.recordScanRun(run);
    }
    runs.push(run);
  };
  const recordSourceHealth = async (source: ScanSourceRecord, outcome: Omit<SourceRunOutcomeInput, 'sourceId' | 'observedAt'>) => {
    try {
      const previous = repository.getSourceHealth
        ? await repository.getSourceHealth(source.sourceId)
        : null;
      const next = updateSourceHealthState(previous, {
        sourceId: source.sourceId,
        observedAt: new Date().toISOString(),
        ...outcome,
      });
      sourceHealthUpdates.push(next);
      if (!dryRun && repository.saveSourceHealth) {
        await repository.saveSourceHealth(next);
      }
      options.onSourceHealthUpdated?.(next);
    } catch (healthErr) {
      const msg = healthErr instanceof Error ? healthErr.message : 'source health persist failed';
      if (
        msg.includes('EXECUTION_CANCELLED') ||
        msg.includes('EXECUTION_TIMEOUT') ||
        msg.includes('LOCK_UNAVAILABLE')
      ) {
        throw healthErr;
      }
      healthPersistenceFailed = true;
      bumpError(classifyScannerError(msg));
      lastErrorSummary = redactSensitiveText(msg, 240);
    }
  };
  const enablePdfExtraction = options.enablePdfExtraction ?? true;
  const respectRobots = options.respectRobotsTxt ?? SCANNER_CONFIG.compliance.respectRobotsTxt;
  const rateLimiter = new DomainRateLimiter(
    options.minDelayBetweenSameDomainMs ?? SCANNER_CONFIG.http.minDelayBetweenSameDomainMs
  );
  const robotsCache = new Map<string, RobotsCheckResult>();
  const geminiLimiter = createConcurrencyLimiter(options.geminiMaxConcurrent ?? 2);
  const maxDetailPagesPerRun = options.maxDetailPagesPerRun ?? 8;

  // Per-run observability counters (no PII, no secrets, zero fabricated values)
  let fetchesSucceeded = 0;
  let fetchesFailed = 0;
  let retriesTotal = 0;
  let extractionsAttempted = 0;
  let extractionsSucceeded = 0;
  let extractionsFailed = 0;
  const errorClassifications: Partial<Record<ErrorClassification, number>> = {};
  const skippedSourceReasons: SkippedSourceReason[] = [];
  const bumpError = (cls: ErrorClassification) => {
    errorClassifications[cls] = (errorClassifications[cls] ?? 0) + 1;
  };
  const onRetry = () => {
    retriesTotal++;
  };
  const onFetchResult = (ok: boolean, cls?: ErrorClassification) => {
    if (ok) {
      fetchesSucceeded++;
    } else {
      fetchesFailed++;
      if (cls) bumpError(cls);
    }
  };
  const defaultSafeFetchCache = new Map<string, typeof fetch>();
  const getFetchForSource = (sourceId: string, allowedHostnames: ReadonlySet<string>): typeof fetch => {
    if (options.fetchFn) return options.fetchFn;
    let cached = defaultSafeFetchCache.get(sourceId);
    if (!cached) {
      cached = createSafeHttpFetch({
        allowedHostnames,
        maxResponseBytes: SCANNER_CONFIG.http.maxResponseBytes,
        timeoutMs: SCANNER_CONFIG.http.timeoutMs,
      });
      defaultSafeFetchCache.set(sourceId, cached);
    }
    return cached;
  };

  const createAdapterContext = (
    allowedHostnames: ReadonlySet<string>,
    sourceFetchFn: typeof fetch,
    resumeDeferredUrls?: readonly string[]
  ): AdapterExecutionContext => {
    const checkRobotsAndRateLimit = async (
      url: string,
      applyDelay = true
    ): Promise<{ allowed: boolean; reason?: string; crawlDelayMs: number | null }> => {
      if (!isAllowedOfficialUrl(url, allowedHostnames)) {
        bumpError('allowlist_blocked');
        return {
          allowed: false,
          reason: `URL rejected by exact per-source domain allowlist: ${url}`,
          crawlDelayMs: null,
        };
      }
      let crawlDelayMs: number | null = null;
      if (respectRobots) {
        const parsed = new URL(url);
        const hostKey = parsed.hostname.toLowerCase();
        if (!robotsCache.has(hostKey)) {
          robotsCache.set(
            hostKey,
            await fetchRobotsForOrigin(url, sourceFetchFn, allowedHostnames, retryOpts)
          );
        }
        const robotsResult = robotsCache.get(hostKey)!;
        if (robotsResult.state === 'unavailable') {
          const unavailableReason =
            robotsResult.reason || `robots.txt unavailable for ${hostKey}; refusing to crawl.`;
          const robotsClass = classifyRobotsOutcomeFromReason(unavailableReason);
          const resolvedStatus = robotsResult.httpStatus ?? robotsClass.httpStatus;
          bumpError(
            robotsClass.isTransient
              ? classifyTransientRobotsError(unavailableReason, resolvedStatus)
              : robotsClass.robotsStatus === 'access_restricted'
              ? resolvedStatus === 401
                ? 'captcha_or_auth'
                : 'http_error'
              : 'robots_blocked'
          );
          return {
            allowed: false,
            reason: unavailableReason,
            crawlDelayMs: null,
          };
        }
        if (robotsResult.state === 'rules' && robotsResult.rules) {
          crawlDelayMs = robotsResult.rules.crawlDelayMs;
          const pathAndQuery = `${parsed.pathname}${parsed.search}`;
          if (!isPathAllowedByRobots(pathAndQuery, robotsResult.rules)) {
            bumpError('robots_blocked');
            return {
              allowed: false,
              reason: `Blocked by robots.txt rule for ${pathAndQuery}`,
              crawlDelayMs,
            };
          }
        }
      }
      if (applyDelay) {
        if (options.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error('EXECUTION_CANCELLED: aborted before rate limit wait');
        }
        await rateLimiter.waitForDomain(url, crawlDelayMs, options.signal);
      }
      return { allowed: true, crawlDelayMs };
    };

    return {
      allowedHostnames,
      maxDetailPagesPerRun,
      maxNoticesPerSource: SCANNER_CONFIG.http.maxNoticesPerSource,
      signal: options.signal,
      ...(resumeDeferredUrls && resumeDeferredUrls.length > 0 ? { resumeDeferredUrls } : {}),
      prepareRequest: (url: string) => checkRobotsAndRateLimit(url, false),
      fetchText: async (url: string, fetchOpts?: { maxResponseBytes?: number }) => {
        const maxBytes = fetchOpts?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
        const { response, body } = await fetchAndReadWithTimeout(
          url,
          sourceFetchFn,
          (res) => readResponseTextCapped(res, maxBytes),
          {
            maxResponseBytes: maxBytes,
            ...retryOpts,
            allowedHostnames,
            onRetry,
            onFetchResult,
            // Enforces robots.txt & per-destination-host rate limit on EVERY hop and retry attempt
            beforeRequest: (hopUrl) => checkRobotsAndRateLimit(hopUrl, true),
          }
        );
        return {
          status: response.status,
          url: response.url || url,
          contentType: response.headers.get('content-type') || '',
          body,
          blockedReason: detectAccessChallenge(body, response.status),
        };
      },
    };
  };

  const existingJobs = await repository.listExistingJobs();
  const jobsById = new Map(existingJobs.map((j) => [j.id, j]));
  const knownHashes = await repository.listKnownContentHashes();
  const loadedAmendments = repository.listAmendments
    ? await repository.listAmendments()
    : [];
  const loadedSnapshots = repository.listOriginalSnapshots
    ? await repository.listOriginalSnapshots()
    : [];
  const amendmentMap = new Map<string, AmendmentRecord>(
    loadedAmendments.map((a) => [a.amendmentKey, a])
  );
  const originalSnapshotMap = new Map<string, OriginalJobSnapshot>(
    loadedSnapshots.map((s) => [s.jobId, s])
  );
  const knownAmendmentKeys = new Set<string>(amendmentMap.keys());
  const latestAppliedAmendmentDateByJobId = new Map<string, string>();
  for (const a of amendmentMap.values()) {
    if (a.appliedToParent && a.matchedJobId && a.amendmentPublicationDate) {
      const prev = latestAppliedAmendmentDateByJobId.get(a.matchedJobId) ?? '';
      if (!prev || a.amendmentPublicationDate > prev) {
        latestAppliedAmendmentDateByJobId.set(a.matchedJobId, a.amendmentPublicationDate);
      }
    }
  }
  const captureOriginalSnapshot = async (
    job: JobNotification,
    originalListingTitle?: string,
    recruitmentCycleId?: string
  ) => {
    if (originalSnapshotMap.has(job.id)) return;
    const snap: OriginalJobSnapshot = {
      jobId: job.id,
      sourceId: job.sourceId,
      advtNumber: job.advtNumber,
      ...(recruitmentCycleId ? { recruitmentCycleId } : {}),
      title: job.title,
      ...(originalListingTitle && originalListingTitle !== job.title ? { originalListingTitle } : {}),
      applicationStartDate: job.applicationStartDate,
      applicationEndDate: job.applicationEndDate,
      vacancies: job.vacancies,
      officialUrl: job.officialUrl,
      officialPdfUrl: job.officialPdfUrl,
      verificationStatus: job.verificationStatus,
      capturedAt: now.toISOString(),
    };
    originalSnapshotMap.set(job.id, snap);
    if (!dryRun && repository.saveOriginalSnapshot) {
      await repository.saveOriginalSnapshot(snap);
    }
  };
  const saveAmendmentRecord = async (record: AmendmentRecord) => {
    amendmentMap.set(record.amendmentKey, record);
    knownAmendmentKeys.add(record.amendmentKey);
    if (!dryRun && repository.saveAmendment) {
      await repository.saveAmendment(record);
    }
  };
  const applyResolvedPendingAmendments = async (parentJob: JobNotification): Promise<number> => {
    const candidates = Array.from(amendmentMap.values())
      .filter((a) => !a.appliedToParent && a.linkStatus === 'unresolved_parent_pending')
      .sort((a, b) =>
        (a.amendmentPublicationDate || a.discoveredAt).localeCompare(
          b.amendmentPublicationDate || b.discoveredAt
        )
      );
    let appliedCount = 0;
    for (const pending of candidates) {
      const synthCandidate: ExtractedNoticeCandidate = {
        sourceId: pending.sourceId,
        advtNumber: pending.parentAdvtNumber,
        ...(pending.recruitmentCycleId ? { recruitmentCycleId: pending.recruitmentCycleId } : {}),
        ...(pending.rawRecruitmentCycleId ? { rawRecruitmentCycleId: pending.rawRecruitmentCycleId } : {}),
        title: pending.title,
        officialUrl: pending.officialUrl,
        officialPdfUrl: pending.officialPdfUrl,
        contentHash: pending.contentHash,
        isCorrigendum: true,
        noticeKind:
          pending.amendmentType === 'cancellation'
            ? 'cancellation'
            : pending.amendmentType === 'deadline_extension'
            ? 'deadline_extension'
            : pending.amendmentType === 'vacancy_revision'
            ? 'vacancy_revision'
            : pending.amendmentType === 'vacancy_annexure'
            ? 'vacancy_annexure'
            : 'corrigendum',
        verificationStatus: 'Pending Verification',
        publicationDate: pending.amendmentPublicationDate,
        ...(pending.vacancyBreakdown ? { vacancyBreakdown: pending.vacancyBreakdown } : {}),
        amendmentDetails: {
          sourceId: pending.sourceId,
          contentHash: pending.contentHash,
          amendmentKey: pending.amendmentKey,
          amendmentType: pending.amendmentType,
          parentAdvtNumber: pending.parentAdvtNumber,
          ...(pending.recruitmentCycleId ? { recruitmentCycleId: pending.recruitmentCycleId } : {}),
          ...(pending.rawRecruitmentCycleId ? { rawRecruitmentCycleId: pending.rawRecruitmentCycleId } : {}),
          corrigendumIdentifier: pending.corrigendumIdentifier,
          title: pending.title,
          officialUrl: pending.officialUrl,
          officialPdfUrl: pending.officialPdfUrl,
          amendmentPublicationDate: pending.amendmentPublicationDate,
          ...(pending.parentAdvertisementDate ? { parentAdvertisementDate: pending.parentAdvertisementDate } : {}),
          previousApplicationStartDate: pending.previousApplicationStartDate,
          revisedApplicationStartDate: pending.revisedApplicationStartDate,
          previousApplicationEndDate: pending.previousApplicationEndDate,
          revisedApplicationEndDate: pending.revisedApplicationEndDate,
          previousVacancies: pending.previousVacancies,
          revisedVacancies: pending.revisedVacancies,
          ...(pending.vacancyBreakdown ? { vacancyBreakdown: pending.vacancyBreakdown } : {}),
          otherChangedFields: pending.otherChangedFields,
          evidencePageNumber: pending.evidencePageNumber,
          evidenceSnippet: pending.evidenceSnippet,
          confidence: pending.confidence,
          uncertainty: pending.uncertainty,
          conflicts: pending.conflicts,
        },
        extractedJob: {
          applicationEndDate: pending.revisedApplicationEndDate,
          applicationStartDate: pending.revisedApplicationStartDate,
          vacancies: pending.revisedVacancies ?? null,
        },
      };
      // Check against current jobs without short-circuiting on already-seen hash/key for THIS pending record
      const current = jobsById.get(parentJob.id) ?? parentJob;
      const tempKeys = new Set(knownAmendmentKeys);
      tempKeys.delete(pending.amendmentKey);
      const tempHashes = new Set(knownHashes);
      tempHashes.delete(pending.contentHash);
      const recon = reconcileCandidateWithExisting(synthCandidate, Array.from(jobsById.values()), tempHashes, {
        knownAmendmentKeys: tempKeys,
        latestAppliedAmendmentDateByJobId,
      });
      if (recon.action === 'corrigendum_ambiguous') {
        await saveAmendmentRecord({
          ...pending,
          linkStatus: 'ambiguous_multiple_parents',
          candidateParentIds: recon.candidateParentIds,
        });
        continue;
      }
      if (recon.action === 'corrigendum_unresolved' || !recon.matchedJobId || recon.matchedJobId !== current.id) {
        continue;
      }
      if (recon.updatedFields) {
        await captureOriginalSnapshot(current, undefined, pending.recruitmentCycleId);
        const mergedNote = mergeVerificationNotes(
          current.verificationNotes ?? '',
          recon.updatedFields.verificationNotes ?? '',
          1000
        );
        const updatedJob: JobNotification = {
          ...current,
          ...recon.updatedFields,
          verificationNotes: mergedNote,
          updatedAt: now.toISOString(),
          verificationHistory: [
            ...(current.verificationHistory ?? []),
            {
              status: recon.updatedFields.verificationStatus ?? current.verificationStatus,
              action: (recon.action === 'corrigendum_cancellation' ? 'cancelled' : 'updated') as
                | 'cancelled'
                | 'updated',
              note: `[Reconciled pending amendment] ${recon.reason}`.slice(0, 300),
              byUid: 'system-automated-scanner',
              byEmail: 'automated-scanner@system',
              at: now.toISOString(),
            },
          ].slice(-25),
        };
        if (!dryRun) {
          await repository.upsertJob(updatedJob, pending.contentHash);
        }
        jobsById.set(updatedJob.id, updatedJob);
        updatedJobs++;
        appliedCount++;
        const updatedAmendment: AmendmentRecord = {
          ...pending,
          previousApplicationEndDate: pending.previousApplicationEndDate ?? current.applicationEndDate,
          previousVacancies:
            pending.previousVacancies ?? (typeof current.vacancies === 'number' ? current.vacancies : undefined),
          linkStatus: recon.linkStatus ?? 'linked_exact_advt',
          matchedJobId: updatedJob.id,
          candidateParentIds: [updatedJob.id],
          appliedToParent: !(recon.conflicts && recon.conflicts.length > 0),
        };
        await saveAmendmentRecord(updatedAmendment);
        if (updatedAmendment.appliedToParent && updatedAmendment.amendmentPublicationDate) {
          const prevDt = latestAppliedAmendmentDateByJobId.get(updatedJob.id) ?? '';
          if (!prevDt || updatedAmendment.amendmentPublicationDate > prevDt) {
            latestAppliedAmendmentDateByJobId.set(updatedJob.id, updatedAmendment.amendmentPublicationDate);
          }
        }
        events.push({
          eventId: `${recon.action}-${updatedJob.id}-${pending.contentHash.slice(0, 8)}`,
          type:
            recon.action === 'corrigendum_cancellation'
              ? 'status_cancelled'
              : recon.action === 'corrigendum_deadline_change'
              ? 'deadline_extended'
              : 'corrigendum',
          jobId: updatedJob.id,
          jobTitle: updatedJob.title,
          shortOrg: updatedJob.shortOrg,
          summary: recon.reason,
          officialUrl: pending.officialUrl,
          date: today,
        });
      }
    }
    return appliedCount;
  };

  const runs: ScanRunRecord[] = [];
  const events: JobChangeEvent[] = [];
  const blockedSources: string[] = [];
  const pdfStats: PdfPipelineStats = {
    attempted: 0,
    extracted: 0,
    completeExtractions: 0,
    partialExtractions: 0,
    scannedOrEmpty: 0,
    failed: 0,
  };
  let newJobs = 0;
  let verifiedJobs = 0;
  let pendingJobs = 0;
  let rejectedJobs = 0;
  let updatedJobs = 0;
  let duplicatesSkipped = 0;

  const emitProgress = () => {
    if (!options.onProgress) return;
    const sourcesSkipped = runs.filter((r) => r.status === 'skipped_policy').length;
    const sourcesAttempted = runs.length - sourcesSkipped;
    const sourcesSucceeded = runs.filter((r) => r.status === 'success' || r.status === 'partial').length;
    const sourcesFailed = runs.filter((r) => r.status === 'failed' || r.status === 'blocked_access').length;
    const deferredUrlsCount = Array.from(deferredCountBySource.values()).reduce((sum, n) => sum + n, 0);
    const errorCategories: Record<string, number> = {};
    for (const [key, count] of Object.entries(errorClassifications)) {
      if (typeof count === 'number' && count > 0) errorCategories[key] = count;
    }
    options.onProgress({
      sourcesTotal: sources.length,
      sourcesAttempted,
      sourcesSucceeded,
      sourcesFailed,
      sourcesSkipped,
      deferredUrlsCount,
      deferredQueueTruncatedCount,
      newJobs,
      verifiedJobs,
      pendingJobs,
      updatedJobs,
      duplicatesSkipped,
      retriesTotal,
      errorCategories,
      ...(lastErrorSummary ? { lastErrorSummary } : {}),
      healthPersistenceFailed,
      summaryPersistenceFailed,
    });
  };

  if (!dryRun && repository.saveExecutionSummary) {
    try {
      await repository.saveExecutionSummary({
        executionId,
        trigger,
        startedAt,
        completedAt: startedAt,
        durationMs: 0,
        status: 'running',
        sourcesTotal: sources.length,
        sourcesAttempted: 0,
        sourcesSucceeded: 0,
        sourcesFailed: 0,
        sourcesSkipped: 0,
        deferredUrlsCount: 0,
        newJobs: 0,
        verifiedJobs: 0,
        pendingJobs: 0,
        updatedJobs: 0,
        duplicatesSkipped: 0,
        retriesTotal: 0,
        errorCategories: {},
        ...(options.lockOwnerId ? { lockOwnerId: options.lockOwnerId } : {}),
        ...(options.fencingToken !== undefined ? { fencingToken: options.fencingToken } : {}),
        schedulerActive: false,
        autoPublishAllowed: false,
      });
    } catch (initSummaryErr) {
      summaryPersistenceFailed = true;
      const msg = initSummaryErr instanceof Error ? initSummaryErr.message : 'initial summary persist failed';
      bumpError(classifyScannerError(msg));
      lastErrorSummary = redactSensitiveText(msg, 240);
    }
  }

  for (const source of sources) {
    if (options.signal?.aborted) {
      cancelled = true;
      lastErrorSummary = 'Execution cancelled before starting remaining source(s).';
      break;
    }
    try {
      await assertActiveExecution();
    } catch (guardErr) {
      cancelled = true;
      lastErrorSummary = redactSensitiveText(
        guardErr instanceof Error ? guardErr.message : 'Execution ownership lost.',
        240
      );
      break;
    }

    const runStartedAt = new Date().toISOString();
    const runId = `scan-${source.sourceId}-${Date.now().toString(36)}`;
    let resolvedAdapterId: string | undefined;

    if (!source.active || source.collectionMethod === 'Manual PDF Review') {
      const reason = !source.active
        ? 'Source is inactive.'
        : 'Source marked Manual PDF Review; skipped by automated fetcher.';
      skippedSourceReasons.push({
        sourceId: source.sourceId,
        reason,
        classification: !source.active ? 'policy_inactive' : 'policy_manual',
      });
      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: 'skipped_policy',
        noticesChecked: 0,
        newNoticesFound: 0,
        corrigendaDetected: 0,
        duplicatesSkipped: 0,
        errorMessage: reason,
      };
      await recordRun(run);
      await recordSourceHealth(source, {
        isInactive: !source.active,
        isManualOnly: source.collectionMethod === 'Manual PDF Review',
        reason,
      });
      continue;
    }

    const allowedHosts = getApprovedHostnamesForSource(source.sourceId);
    const targetUrl = source.feedUrl || source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, allowedHosts)) {
      const reason = `Source URL rejected by exact per-source domain allowlist: ${targetUrl}`;
      bumpError('allowlist_blocked');
      skippedSourceReasons.push({
        sourceId: source.sourceId,
        reason,
        classification: 'allowlist_blocked',
      });
      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: 'skipped_policy',
        noticesChecked: 0,
        newNoticesFound: 0,
        corrigendaDetected: 0,
        duplicatesSkipped: 0,
        errorMessage: reason,
      };
      await recordRun(run);
      await recordSourceHealth(source, {
        allowlistBlocked: true,
        reason,
      });
      emitProgress();
      continue;
    }

    const sourceFetchFn = getFetchForSource(source.sourceId, allowedHosts);
    let srcChecked = 0;
    let srcNew = 0;
    let srcCorr = 0;
    let srcDup = 0;
    let srcVerified = 0;
    let srcPending = 0;
    let srcDetailPagesFetched: number | undefined;
    let srcDeferredDetailUrls: string[] | undefined;

    try {
      const adapter = resolveSourceAdapter(source);
      resolvedAdapterId = adapter.adapterId;
      const priorDeferredEntries: DeferredUrlEntry[] = repository.listDeferredDetailEntries
        ? await repository.listDeferredDetailEntries(source.sourceId)
        : repository.listDeferredDetailUrls
        ? (await repository.listDeferredDetailUrls(source.sourceId)).map((url) => ({
            url,
            status: 'queued' as const,
            retryCount: 0,
            firstSeenAt: now.toISOString(),
          }))
        : [];
      const priorDeferredUrls = priorDeferredEntries
        .filter((e) => e.status === 'queued')
        .map((e) => e.url);
      if (priorDeferredUrls.length > 0) {
        deferredCountBySource.set(source.sourceId, priorDeferredUrls.length);
      }
      const adapterCtx = createAdapterContext(allowedHosts, sourceFetchFn, priorDeferredUrls);
      const discovery = await adapter.discover(source, adapterCtx);

      if (discovery.policySkippedReason) {
        const lowerPolicy = discovery.policySkippedReason.toLowerCase();
        const isDnsPolicyBlock = lowerPolicy.includes('blocked dns');
        const isAllowlistBlock = lowerPolicy.includes('allowlist') || lowerPolicy.includes('not approved');
        const robotsClass =
          !isDnsPolicyBlock && !isAllowlistBlock
            ? classifyRobotsOutcomeFromReason(discovery.policySkippedReason)
            : { isTransient: false as const };
        skippedSourceReasons.push({
          sourceId: source.sourceId,
          reason: discovery.policySkippedReason,
          classification: robotsClass.isTransient
            ? classifyTransientRobotsError(discovery.policySkippedReason, robotsClass.httpStatus)
            : robotsClass.robotsStatus === 'access_restricted'
            ? robotsClass.httpStatus === 401
              ? 'captcha_or_auth'
              : 'http_error'
            : classifyScannerError(discovery.policySkippedReason),
        });
        const run: ScanRunRecord = {
          runId,
          sourceId: source.sourceId,
          adapterId: discovery.adapterId,
          startedAt: runStartedAt,
          completedAt: new Date().toISOString(),
          status: 'skipped_policy',
          noticesChecked: 0,
          newNoticesFound: 0,
          corrigendaDetected: 0,
          duplicatesSkipped: 0,
          detailPagesFetched: discovery.detailPagesFetched,
          warnings: discovery.warnings.length > 0 ? discovery.warnings : undefined,
          errorMessage: discovery.policySkippedReason,
        };
        await recordRun(run);
        await recordSourceHealth(source, {
          ...(isDnsPolicyBlock ? { dnsPolicyBlocked: true } : {}),
          ...(isAllowlistBlock && !isDnsPolicyBlock ? { allowlistBlocked: true } : {}),
          ...(!isDnsPolicyBlock && !isAllowlistBlock && robotsClass.robotsStatus
            ? {
                robotsStatus: robotsClass.robotsStatus,
                ...(robotsClass.httpStatus != null ? { httpStatus: robotsClass.httpStatus } : {}),
              }
            : {}),
          reason: discovery.policySkippedReason,
        });
        emitProgress();
        continue;
      }

      if (discovery.blockedReason) {
        blockedSources.push(source.sourceId);
        bumpError('captcha_or_auth');
        const run: ScanRunRecord = {
          runId,
          sourceId: source.sourceId,
          adapterId: discovery.adapterId,
          startedAt: runStartedAt,
          completedAt: new Date().toISOString(),
          status: 'blocked_access',
          noticesChecked: 0,
          newNoticesFound: 0,
          corrigendaDetected: 0,
          duplicatesSkipped: 0,
          detailPagesFetched: discovery.detailPagesFetched,
          warnings: discovery.warnings.length > 0 ? discovery.warnings : undefined,
          errorMessage: `Stopped cleanly due to ${discovery.blockedReason} (no bypass attempted).`,
        };
        await recordRun(run);
        await recordSourceHealth(source, {
          captchaOrAuthDetected: true,
          reason: `Stopped cleanly due to ${discovery.blockedReason}.`,
        });
        continue;
      }

      if (discovery.httpErrorStatus) {
        const run: ScanRunRecord = {
          runId,
          sourceId: source.sourceId,
          adapterId: discovery.adapterId,
          startedAt: runStartedAt,
          completedAt: new Date().toISOString(),
          status: 'failed',
          noticesChecked: 0,
          newNoticesFound: 0,
          corrigendaDetected: 0,
          duplicatesSkipped: 0,
          healthIssue: discovery.healthIssue ?? 'http_error',
          detailPagesFetched: discovery.detailPagesFetched,
          warnings: discovery.warnings.length > 0 ? discovery.warnings : undefined,
          errorMessage: `Portal returned HTTP ${discovery.httpErrorStatus}.`,
        };
        await recordRun(run);
        await recordSourceHealth(source, {
          httpStatus: discovery.httpErrorStatus,
          reason: `Portal returned HTTP ${discovery.httpErrorStatus}.`,
        });
        // Preserve prior deferred detail URLs on transient/failed discovery!
        continue;
      }

      const rawItems: RawFeedItem[] = discovery.items;
      const runWarnings: string[] = [...discovery.warnings];
      srcChecked = rawItems.length;
      srcDetailPagesFetched = discovery.detailPagesFetched;
      srcDeferredDetailUrls = discovery.deferredDetailUrls;

      // Phase 4.15 deterministic batch processing:
      // 1. Extract all candidate advertisements and amendments first.
      // 2. Process parent advertisements BEFORE amendments (deferring Expired status for any new parent
      //    with a matching same-run deadline extension).
      // 3. Reconcile amendments chronologically.
      // 4. Finalize lifecycle status & verification decision after effective deadline is computed.
      type PreparedEntry = {
        idx: number;
        rawItem: RawFeedItem;
        extraction: ReturnType<typeof extractStructuredNotice>;
        pdfNote: string;
        resolvedTitle: string;
        replacedGenericAnchor: boolean;
        stableIdentityKey: string;
        contentHash: string;
        amendmentDetailsWithHash: ExtractedNoticeCandidate['amendmentDetails'];
        candidate: ExtractedNoticeCandidate & {
          mentionedOrganization?: string;
          contradictions?: string[];
          aiWarnings?: string[];
        };
      };

      const preparedEntries: PreparedEntry[] = [];
      let prepIdx = 0;

      for (const rawItem of rawItems) {
        await assertActiveExecution();
        extractionsAttempted++;
        const parentPageContext = `${rawItem.summaryText ?? ''}\n${rawItem.rawContent ?? ''}`.slice(0, 1_500);
        let extraction = extractStructuredNotice(rawItem, source, {
          extractedAt: now.toISOString(),
          pdfExtracted: false,
          parentPageContext,
        });
        let pdfNote = '';

        // Download & extract official notification PDF when critical fields are still missing.
        // Always enforces exact per-source allowlist, DNS pinning, robots.txt, and per-destination-host rate limit on every hop.
        if (
          enablePdfExtraction &&
          rawItem.officialPdfUrl &&
          extraction.uncertainFields.some((f) =>
            ['title', 'advtNumber', 'applicationEndDate', 'minEducation', 'ageLimit', 'vacancies'].includes(f)
          )
        ) {
          pdfStats.attempted++;
          const sourceMaxPages = getMaxPdfPagesForSource(source.sourceId);
          const pdfResult = await fetchAndExtractOfficialPdf(rawItem.officialPdfUrl, sourceFetchFn, {
            allowedHostnames: allowedHosts,
            maxPages: sourceMaxPages,
            signal: options.signal,
            beforeRequest: async (pdfHopUrl) => {
              if (!isAllowedOfficialUrl(pdfHopUrl, allowedHosts)) {
                bumpError('allowlist_blocked');
                return { allowed: false, reason: `PDF URL rejected by exact per-source allowlist: ${pdfHopUrl}` };
              }
              let crawlDelayMs: number | null = null;
              if (respectRobots) {
                const parsed = new URL(pdfHopUrl);
                const hostKey = parsed.hostname.toLowerCase();
                if (!robotsCache.has(hostKey)) {
                  robotsCache.set(
                    hostKey,
                    await fetchRobotsForOrigin(pdfHopUrl, sourceFetchFn, allowedHosts, retryOpts)
                  );
                }
                const robotsResult = robotsCache.get(hostKey)!;
                if (robotsResult.state === 'unavailable') {
                  const unavailableReason =
                    robotsResult.reason || `robots.txt unavailable for PDF host ${hostKey}.`;
                  const robotsClass = classifyRobotsOutcomeFromReason(unavailableReason);
                  bumpError(
                    robotsClass.isTransient
                      ? classifyTransientRobotsError(unavailableReason, robotsResult.httpStatus ?? robotsClass.httpStatus)
                      : 'robots_blocked'
                  );
                  return {
                    allowed: false,
                    reason: unavailableReason,
                  };
                }
                if (robotsResult.state === 'rules' && robotsResult.rules) {
                  crawlDelayMs = robotsResult.rules.crawlDelayMs;
                  const pathAndQuery = `${parsed.pathname}${parsed.search}`;
                  if (!isPathAllowedByRobots(pathAndQuery, robotsResult.rules)) {
                    bumpError('robots_blocked');
                    return {
                      allowed: false,
                      reason: `PDF blocked by robots.txt rule for ${pathAndQuery}`,
                    };
                  }
                }
              }
              if (options.signal?.aborted) {
                throw options.signal.reason instanceof Error
                  ? options.signal.reason
                  : new Error('EXECUTION_CANCELLED: aborted before PDF rate limit wait');
              }
              await rateLimiter.waitForDomain(pdfHopUrl, crawlDelayMs, options.signal);
              return { allowed: true };
            },
          });
          if (pdfResult.status === 'extracted' && pdfResult.text) {
            pdfStats.extracted++;
            const coverage: PdfCoverageSummary = {
              totalPages: pdfResult.totalPages,
              pagesExtracted: pdfResult.pagesExtracted,
              extractedPageNumbers:
                pdfResult.extractedPageNumbers ??
                Array.from({ length: pdfResult.pagesExtracted }, (_, i) => i + 1),
              isComplete: pdfResult.isComplete ?? pdfResult.pagesExtracted >= pdfResult.totalPages,
              truncated: pdfResult.truncated ?? pdfResult.pagesExtracted < pdfResult.totalPages,
              ...(pdfResult.selectionStrategy ? { selectionStrategy: pdfResult.selectionStrategy } : {}),
              ...(pdfResult.tocDetected !== undefined ? { tocDetected: pdfResult.tocDetected } : {}),
              ...(pdfResult.printedPageOffset !== undefined ? { printedPageOffset: pdfResult.printedPageOffset } : {}),
              ...(pdfResult.offsetCalibrationReason ? { offsetCalibrationReason: pdfResult.offsetCalibrationReason } : {}),
              ...(pdfResult.pageSelectionReasons ? { pageSelectionReasons: pdfResult.pageSelectionReasons } : {}),
            };
            if (coverage.isComplete) {
              pdfStats.completeExtractions++;
            } else {
              pdfStats.partialExtractions++;
            }
            rawItem.rawContent = `${rawItem.rawContent ?? ''}\n${pdfResult.text}`;
            extraction = extractStructuredNotice(rawItem, source, {
              extractedAt: now.toISOString(),
              pdfExtracted: true,
              pdfPages: pdfResult.pages,
              pdfCoverage: coverage,
              parentPageContext,
              pdfUnreadable: false,
            });
            const qualityLabel = pdfResult.pdfQuality ?? (coverage.isComplete ? 'readable' : 'partial');
            const strategyLabel = coverage.selectionStrategy ? `, strategy=${coverage.selectionStrategy}` : '';
            pdfNote = `PDF text extracted (${coverage.pagesExtracted}/${coverage.totalPages} pages, ${coverage.isComplete ? 'complete' : 'partial'}, quality=${qualityLabel}${strategyLabel}).`;
            if (coverage.truncated && pdfResult.reason) {
              runWarnings.push(pdfResult.reason);
            }
          } else if (pdfResult.status === 'scanned_or_empty') {
            pdfStats.scannedOrEmpty++;
            extraction = extractStructuredNotice(rawItem, source, {
              extractedAt: now.toISOString(),
              pdfExtracted: false,
              parentPageContext,
              pdfUnreadable: true,
            });
            const qualityLabel = pdfResult.pdfQuality ?? 'scanned_or_empty';
            pdfNote = `PDF appears scanned/image-only (quality=${qualityLabel}); manual or OCR verification required.`;
            runWarnings.push(pdfNote);
          } else if (pdfResult.failureKind === 'cancelled') {
            pdfStats.attempted = Math.max(0, pdfStats.attempted - 1);
            throw new Error(`EXECUTION_CANCELLED: ${pdfResult.reason || 'PDF extraction cancelled'}`);
          } else {
            pdfStats.failed++;
            extraction = extractStructuredNotice(rawItem, source, {
              extractedAt: now.toISOString(),
              pdfExtracted: false,
              parentPageContext,
              pdfUnreadable: true,
            });
            const kindLabel = pdfResult.failureKind ? `/${pdfResult.failureKind}` : '';
            const qualityLabel = pdfResult.pdfQuality ? `, quality=${pdfResult.pdfQuality}` : '';
            pdfNote = pdfResult.reason
              ? `PDF extraction skipped (${pdfResult.status}${kindLabel}${qualityLabel}): ${pdfResult.reason}`
              : '';
            if (pdfNote) runWarnings.push(pdfNote);
          }
        }

        if (options.enableGeminiExtraction && extraction.uncertainFields.length > 0) {
          extraction = await extractWithGeminiIfConfigured(
            rawItem.rawContent || rawItem.summaryText || '',
            extraction,
            rawItem.officialPdfUrl || rawItem.officialUrl,
            {
              limiter: geminiLimiter,
              baseBackoffMs: options.baseBackoffMs,
            }
          );
          if (extraction.aiWarnings?.length) {
            runWarnings.push(...extraction.aiWarnings);
          }
        }

        if (extraction.advtNumber || extraction.recruitmentCycleId || extraction.extractedJob?.applicationEndDate || extraction.extractedJob?.minEducation) {
          extractionsSucceeded++;
        } else {
          extractionsFailed++;
        }

        const resolvedTitle = extraction.extractedJob?.title?.trim() || rawItem.title;
        const replacedGenericAnchor = resolvedTitle !== rawItem.title;

        const stableIdentityKey = computeStableIdentityKey({
          sourceId: source.sourceId,
          advtNumber: extraction.advtNumber,
          recruitmentCycleId: extraction.recruitmentCycleId,
          officialPdfUrl: rawItem.officialPdfUrl,
          officialUrl: rawItem.officialUrl,
          title: resolvedTitle,
        });
        const contentHash = computeNoticeHash({
          sourceId: source.sourceId,
          advtNumber: extraction.advtNumber,
          recruitmentCycleId: extraction.recruitmentCycleId,
          title: resolvedTitle,
          officialUrl: rawItem.officialUrl,
          officialPdfUrl: rawItem.officialPdfUrl,
        });
        const amendmentDetailsWithHash = extraction.amendmentDetails
          ? {
              ...extraction.amendmentDetails,
              contentHash,
              amendmentKey: buildAmendmentKey({
                sourceId: source.sourceId,
                parentAdvtNumber: extraction.advtNumber,
                recruitmentCycleId: extraction.recruitmentCycleId,
                corrigendumIdentifier: extraction.amendmentDetails.corrigendumIdentifier,
                officialPdfUrl: rawItem.officialPdfUrl,
                officialUrl: rawItem.officialUrl,
                title: resolvedTitle,
                amendmentPublicationDate: extraction.amendmentDetails.amendmentPublicationDate,
              }),
            }
          : undefined;

        const candidate: PreparedEntry['candidate'] = {
          sourceId: source.sourceId,
          advtNumber: extraction.advtNumber,
          ...(extraction.recruitmentCycleId ? { recruitmentCycleId: extraction.recruitmentCycleId } : {}),
          ...(extraction.rawRecruitmentCycleId ? { rawRecruitmentCycleId: extraction.rawRecruitmentCycleId } : {}),
          title: resolvedTitle,
          officialUrl: rawItem.officialUrl,
          officialPdfUrl: rawItem.officialPdfUrl,
          contentHash,
          stableIdentityKey,
          isCorrigendum: extraction.isCorrigendum,
          noticeKind: extraction.noticeKind,
          amendmentDetails: amendmentDetailsWithHash,
          verificationStatus: 'Pending Verification',
          publicationDate: rawItem.publicationDate,
          extractedJob: extraction.extractedJob,
          evidence: extraction.evidence,
          uncertainFields: extraction.uncertainFields,
          usedAiExtraction: extraction.usedAiExtraction,
          mentionedOrganization: extraction.mentionedOrganization,
          contradictions: extraction.contradictions,
          aiWarnings: extraction.aiWarnings,
          pdfCoverage: extraction.pdfCoverage,
          ...(extraction.vacancyBreakdown ? { vacancyBreakdown: extraction.vacancyBreakdown } : {}),
          ...(extraction.nonRecruitmentReferences ? { nonRecruitmentReferences: extraction.nonRecruitmentReferences } : {}),
        };

        if (extraction.noticeKind === 'post_application_notice') {
          srcDup++;
          duplicatesSkipped++;
          knownHashes.add(contentHash);
          const roleNote = extraction.isSupplementaryEvidence
            ? ' (supplementary evidence only, not a new vacancy)'
            : '';
          const reasonSuffix =
            extraction.documentClassification?.reasons?.length
              ? ` [${extraction.documentClassification.reasons.join(' ')}]`
              : '';
          runWarnings.push(
            `Skipped post-application procedural notice${roleNote}: ${rawItem.title.slice(0, 100)}${reasonSuffix}`
          );
          continue;
        }

        preparedEntries.push({
          idx: prepIdx++,
          rawItem,
          extraction,
          pdfNote,
          resolvedTitle,
          replacedGenericAnchor,
          stableIdentityKey,
          contentHash,
          amendmentDetailsWithHash,
          candidate,
        });
      }

      const isEntryAmendment = (entry: PreparedEntry) =>
        entry.candidate.isCorrigendum ||
        entry.candidate.noticeKind === 'deadline_extension' ||
        entry.candidate.noticeKind === 'vacancy_revision' ||
        entry.candidate.noticeKind === 'vacancy_annexure' ||
        entry.candidate.noticeKind === 'cancellation';

      const parentEntries = preparedEntries.filter((e) => !isEntryAmendment(e));
      const amendmentEntries = preparedEntries
        .filter((e) => isEntryAmendment(e))
        .sort((a, b) => {
          const dtA = a.amendmentDetailsWithHash?.amendmentPublicationDate || a.candidate.publicationDate || '';
          const dtB = b.amendmentDetailsWithHash?.amendmentPublicationDate || b.candidate.publicationDate || '';
          if (dtA && dtB && dtA !== dtB) return dtA.localeCompare(dtB);
          if (dtA && !dtB) return -1;
          if (!dtA && dtB) return 1;
          return a.idx - b.idx;
        });

      const entryMatchesParent = (amend: PreparedEntry, parent: PreparedEntry): boolean => {
        const aAdvt = normalizeAdvtNumber(amend.candidate.advtNumber);
        const pAdvt = normalizeAdvtNumber(parent.candidate.advtNumber);
        if (aAdvt && pAdvt) return aAdvt === pAdvt;
        const aCycle = normalizeRecruitmentCycleId(amend.candidate.recruitmentCycleId);
        const pCycle = normalizeRecruitmentCycleId(parent.candidate.recruitmentCycleId);
        if (aCycle && pCycle) return aCycle === pCycle;
        const aPdf = normalizeOfficialPdfUrl(amend.candidate.officialPdfUrl);
        const pPdf = normalizeOfficialPdfUrl(parent.candidate.officialPdfUrl);
        return Boolean(aPdf && pPdf && aPdf === pPdf);
      };

      const deferredBatchParentIds = new Set<string>();
      const deferredParentMeta = new Map<
        string,
        {
          entry: PreparedEntry;
          originalEndDate: string;
          originalDecisionReasons: string[];
        }
      >();

      // Phase 4.15 Step 2: Materialize parent advertisements first (deferring Expired stamping if a same-run extension applies)
      for (const entry of parentEntries) {
        await assertActiveExecution();
        const { rawItem, pdfNote, contentHash, candidate, replacedGenericAnchor } = entry;
        const reconciliation = reconcileCandidateWithExisting(
          candidate,
          Array.from(jobsById.values()),
          knownHashes,
          { knownAmendmentKeys, latestAppliedAmendmentDateByJobId }
        );
        if (reconciliation.action === 'duplicate') {
          srcDup++;
          duplicatesSkipped++;
          knownHashes.add(contentHash);
          continue;
        }

        const initialDecision = verifyCandidateEvidence(candidate, source, now, allowedHosts);
        const origEndDate = candidate.extractedJob?.applicationEndDate ?? '';
        const hasSameRunExtension =
          initialDecision.verificationStatus === 'Expired' &&
          amendmentEntries.some(
            (a) =>
              entryMatchesParent(a, entry) &&
              !(a.amendmentDetailsWithHash?.conflicts?.length) &&
              Boolean(a.amendmentDetailsWithHash?.revisedApplicationEndDate) &&
              a.amendmentDetailsWithHash!.revisedApplicationEndDate! >= today
          );

        const decision = hasSameRunExtension
          ? {
              ...initialDecision,
              verificationStatus: 'Pending Verification' as const,
              decisionStatus: 'Pending Verification' as const,
              isPublished: false,
              reasons: [
                `Original deadline (${origEndDate}) passed, awaiting same-run extension evaluation before finalizing status.`,
              ],
            }
          : initialDecision;

        candidate.verificationStatus = decision.verificationStatus;
        const provenanceNotes: string[] = [];
        if (replacedGenericAnchor) {
          provenanceNotes.push(
            `Title derived from official PDF (original listing anchor: "${rawItem.title.slice(0, 60)}").`
          );
        }
        if (pdfNote) provenanceNotes.push(pdfNote);
        candidate.verificationNotes = [...decision.reasons, ...provenanceNotes];

        const jobRecord = materializeJobRecord(
          candidate,
          source,
          { ...decision, reasons: candidate.verificationNotes },
          now
        );
        if (!dryRun) {
          await repository.upsertJob(jobRecord, contentHash);
        }
        jobsById.set(jobRecord.id, jobRecord);
        knownHashes.add(contentHash);
        await captureOriginalSnapshot(
          jobRecord,
          replacedGenericAnchor ? rawItem.title : undefined,
          candidate.recruitmentCycleId
        );
        srcNew++;
        newJobs++;

        if (hasSameRunExtension) {
          deferredBatchParentIds.add(jobRecord.id);
          deferredParentMeta.set(jobRecord.id, {
            entry,
            originalEndDate: origEndDate,
            originalDecisionReasons: initialDecision.reasons,
          });
        } else {
          if (decision.decisionStatus === 'Rejected') rejectedJobs++;
          if (decision.verificationStatus === 'Verified Official Notification') {
            srcVerified++;
            verifiedJobs++;
            events.push({
              eventId: `new-${jobRecord.id}`,
              type: 'new_verified_job',
              jobId: jobRecord.id,
              jobTitle: jobRecord.title,
              shortOrg: jobRecord.shortOrg,
              summary: `Officially verified notification published (${jobRecord.advtNumber || jobRecord.sourceId}).`,
              officialUrl: jobRecord.officialUrl,
              date: today,
            });
          } else {
            srcPending++;
            pendingJobs++;
          }
        }

        const reconciledPending = await applyResolvedPendingAmendments(jobRecord);
        srcCorr += reconciledPending;
      }

      // Phase 4.15 Step 3: Reconcile same-run amendments chronologically
      for (const entry of amendmentEntries) {
        await assertActiveExecution();
        const { rawItem, extraction, resolvedTitle, contentHash, amendmentDetailsWithHash, candidate } = entry;
        const reconciliation = reconcileCandidateWithExisting(
          candidate,
          Array.from(jobsById.values()),
          knownHashes,
          { knownAmendmentKeys, latestAppliedAmendmentDateByJobId }
        );

        if (reconciliation.action === 'duplicate') {
          srcDup++;
          duplicatesSkipped++;
          knownHashes.add(contentHash);
          if (amendmentDetailsWithHash) {
            knownAmendmentKeys.add(amendmentDetailsWithHash.amendmentKey);
          }
          continue;
        }

        if (
          reconciliation.action === 'corrigendum_unresolved' ||
          reconciliation.action === 'corrigendum_ambiguous'
        ) {
          srcCorr++;
          knownHashes.add(contentHash);
          const baseAmend = amendmentDetailsWithHash ?? {
            sourceId: source.sourceId,
            contentHash,
            amendmentKey: buildAmendmentKey({
              sourceId: source.sourceId,
              parentAdvtNumber: extraction.advtNumber,
              recruitmentCycleId: extraction.recruitmentCycleId,
              officialPdfUrl: rawItem.officialPdfUrl,
              officialUrl: rawItem.officialUrl,
              title: resolvedTitle,
              amendmentPublicationDate: rawItem.publicationDate,
            }),
            amendmentType: (extraction.noticeKind === 'cancellation'
              ? 'cancellation'
              : extraction.noticeKind === 'deadline_extension'
              ? 'deadline_extension'
              : extraction.noticeKind === 'vacancy_revision'
              ? 'vacancy_revision'
              : extraction.noticeKind === 'vacancy_annexure'
              ? 'vacancy_annexure'
              : 'corrigendum') as AmendmentRecord['amendmentType'],
            parentAdvtNumber: extraction.advtNumber,
            ...(extraction.recruitmentCycleId ? { recruitmentCycleId: extraction.recruitmentCycleId } : {}),
            ...(extraction.rawRecruitmentCycleId ? { rawRecruitmentCycleId: extraction.rawRecruitmentCycleId } : {}),
            title: resolvedTitle.slice(0, 220),
            officialUrl: rawItem.officialUrl,
            officialPdfUrl: rawItem.officialPdfUrl,
            amendmentPublicationDate: rawItem.publicationDate,
            ...(extraction.vacancyBreakdown ? { vacancyBreakdown: extraction.vacancyBreakdown } : {}),
            otherChangedFields: [],
            evidenceSnippet: resolvedTitle.slice(0, 220),
            confidence: 'low' as const,
            uncertainty: 'needs_review' as const,
            conflicts: [],
          };
          await saveAmendmentRecord({
            ...baseAmend,
            amendmentId: `amd-${createHash('sha256').update(baseAmend.amendmentKey).digest('hex').slice(0, 12)}`,
            linkStatus:
              reconciliation.linkStatus ??
              (reconciliation.action === 'corrigendum_ambiguous'
                ? 'ambiguous_multiple_parents'
                : 'unresolved_parent_pending'),
            candidateParentIds: reconciliation.candidateParentIds ?? [],
            appliedToParent: false,
            discoveredAt: now.toISOString(),
          });
          runWarnings.push(reconciliation.reason);
          continue;
        }

        if (
          reconciliation.matchedJobId &&
          reconciliation.updatedFields &&
          (reconciliation.action === 'corrigendum_cancellation' ||
            reconciliation.action === 'corrigendum_deadline_change' ||
            reconciliation.action === 'corrigendum_update')
        ) {
          const existing = jobsById.get(reconciliation.matchedJobId);
          if (!existing) continue;
          srcCorr++;
          await captureOriginalSnapshot(existing, undefined, extraction.recruitmentCycleId);
          const mergedNote = mergeVerificationNotes(
            existing.verificationNotes ?? '',
            reconciliation.updatedFields.verificationNotes ?? '',
            1000
          );
          const updatedJob: JobNotification = {
            ...existing,
            ...reconciliation.updatedFields,
            verificationNotes: mergedNote,
            updatedAt: now.toISOString(),
            verificationHistory: [
              ...(existing.verificationHistory ?? []),
              {
                status: reconciliation.updatedFields.verificationStatus ?? existing.verificationStatus,
                action: (reconciliation.action === 'corrigendum_cancellation'
                  ? 'cancelled'
                  : 'updated') as 'cancelled' | 'updated',
                note: reconciliation.reason.slice(0, 300),
                byUid: 'system-automated-scanner',
                byEmail: 'automated-scanner@system',
                at: now.toISOString(),
              },
            ].slice(-25),
          };
          if (!dryRun) {
            await repository.upsertJob(updatedJob, contentHash);
          }
          jobsById.set(updatedJob.id, updatedJob);
          knownHashes.add(contentHash);
          updatedJobs++;

          const baseAmend = amendmentDetailsWithHash ?? {
            sourceId: source.sourceId,
            contentHash,
            amendmentKey: buildAmendmentKey({
              sourceId: source.sourceId,
              parentAdvtNumber: existing.advtNumber || extraction.advtNumber,
              recruitmentCycleId: extraction.recruitmentCycleId,
              officialPdfUrl: rawItem.officialPdfUrl,
              officialUrl: rawItem.officialUrl,
              title: resolvedTitle,
              amendmentPublicationDate: rawItem.publicationDate,
            }),
            amendmentType: (reconciliation.action === 'corrigendum_cancellation'
              ? 'cancellation'
              : reconciliation.action === 'corrigendum_deadline_change'
              ? 'deadline_extension'
              : extraction.noticeKind === 'vacancy_revision'
              ? 'vacancy_revision'
              : extraction.noticeKind === 'vacancy_annexure'
              ? 'vacancy_annexure'
              : 'corrigendum') as AmendmentRecord['amendmentType'],
            parentAdvtNumber: existing.advtNumber || extraction.advtNumber,
            ...(extraction.recruitmentCycleId ? { recruitmentCycleId: extraction.recruitmentCycleId } : {}),
            ...(extraction.rawRecruitmentCycleId ? { rawRecruitmentCycleId: extraction.rawRecruitmentCycleId } : {}),
            title: resolvedTitle.slice(0, 220),
            officialUrl: rawItem.officialUrl,
            officialPdfUrl: rawItem.officialPdfUrl,
            amendmentPublicationDate: rawItem.publicationDate,
            ...(extraction.vacancyBreakdown ? { vacancyBreakdown: extraction.vacancyBreakdown } : {}),
            otherChangedFields: [],
            evidenceSnippet: resolvedTitle.slice(0, 220),
            confidence: 'medium' as const,
            uncertainty: 'needs_review' as const,
            conflicts: reconciliation.conflicts ?? [],
          };
          const wasApplied =
            !(reconciliation.conflicts && reconciliation.conflicts.length > 0) &&
            (reconciliation.action === 'corrigendum_cancellation' ||
              reconciliation.action === 'corrigendum_deadline_change' ||
              reconciliation.updatedFields.vacancies !== undefined);
          await saveAmendmentRecord({
            ...baseAmend,
            amendmentId: `amd-${createHash('sha256').update(baseAmend.amendmentKey).digest('hex').slice(0, 12)}`,
            previousApplicationEndDate: baseAmend.previousApplicationEndDate ?? existing.applicationEndDate,
            previousVacancies:
              baseAmend.previousVacancies ?? (typeof existing.vacancies === 'number' ? existing.vacancies : undefined),
            conflicts: reconciliation.conflicts ?? baseAmend.conflicts,
            linkStatus: reconciliation.linkStatus ?? 'linked_exact_advt',
            matchedJobId: updatedJob.id,
            candidateParentIds: [updatedJob.id],
            appliedToParent: wasApplied,
            discoveredAt: now.toISOString(),
          });
          if (wasApplied && baseAmend.amendmentPublicationDate) {
            const prevDt = latestAppliedAmendmentDateByJobId.get(updatedJob.id) ?? '';
            if (!prevDt || baseAmend.amendmentPublicationDate > prevDt) {
              latestAppliedAmendmentDateByJobId.set(updatedJob.id, baseAmend.amendmentPublicationDate);
            }
          }

          events.push({
            eventId: `${reconciliation.action}-${updatedJob.id}-${contentHash.slice(0, 8)}`,
            type:
              reconciliation.action === 'corrigendum_cancellation'
                ? 'status_cancelled'
                : reconciliation.action === 'corrigendum_deadline_change'
                ? 'deadline_extended'
                : 'corrigendum',
            jobId: updatedJob.id,
            jobTitle: updatedJob.title,
            shortOrg: updatedJob.shortOrg,
            summary: reconciliation.reason,
            officialUrl: candidate.officialUrl,
            date: today,
          });
        }
      }

      // Phase 4.15 Step 4: Finalize lifecycle status & verification decision for any deferred same-run parents
      for (const jobId of deferredBatchParentIds) {
        const meta = deferredParentMeta.get(jobId);
        const currentJob = jobsById.get(jobId);
        if (!meta || !currentJob) continue;
        const appliedExtensions = Array.from(amendmentMap.values()).filter(
          (a) =>
            a.matchedJobId === jobId &&
            a.appliedToParent &&
            a.revisedApplicationEndDate === currentJob.applicationEndDate &&
            a.conflicts.length === 0
        );
        const authoritativePreDeadlineExt = appliedExtensions.find(
          (a) =>
            Boolean(a.amendmentPublicationDate) &&
            Boolean(meta.originalEndDate) &&
            a.amendmentPublicationDate! <= meta.originalEndDate &&
            currentJob.applicationEndDate >= today
        );
        let finalStatus = currentJob.verificationStatus;
        let finalPublished = currentJob.isPublished;
        let finalNoteSuffix = '';

        if (currentJob.verificationStatus === 'Cancelled') {
          finalStatus = 'Cancelled';
          finalPublished = false;
        } else if (authoritativePreDeadlineExt) {
          const recheck = verifyCandidateEvidence(
            {
              ...meta.entry.candidate,
              extractedJob: {
                ...meta.entry.candidate.extractedJob,
                applicationEndDate: currentJob.applicationEndDate,
              },
            },
            source,
            now,
            allowedHosts
          );
          finalStatus = recheck.verificationStatus;
          finalPublished = recheck.isPublished;
          finalNoteSuffix = `Effective deadline ${currentJob.applicationEndDate} verified from pre-deadline extension published ${authoritativePreDeadlineExt.amendmentPublicationDate} (original closing date: ${meta.originalEndDate}).`;
        } else if (currentJob.applicationEndDate && currentJob.applicationEndDate >= today) {
          finalStatus = 'Pending Verification';
          finalPublished = false;
          finalNoteSuffix = `Extended deadline (${currentJob.applicationEndDate}) applied in same batch, but extension publication date is missing or after original closing date (${meta.originalEndDate}); held Pending Verification for manual review.`;
        } else {
          finalStatus = 'Expired';
          finalPublished = false;
          finalNoteSuffix = `Application closing date (${currentJob.applicationEndDate || meta.originalEndDate}) has already passed (IST).`;
        }

        const finalizedJob: JobNotification = {
          ...currentJob,
          verificationStatus: finalStatus,
          recruitmentStatus:
            finalStatus === 'Expired'
              ? 'Closed'
              : finalStatus === 'Cancelled'
              ? 'Cancelled'
              : 'Active',
          isPublished: finalPublished,
          verificationNotes: mergeVerificationNotes(currentJob.verificationNotes ?? '', finalNoteSuffix, 1000),
          updatedAt: now.toISOString(),
        };
        await assertActiveExecution();
        if (!dryRun) {
          await repository.upsertJob(finalizedJob, meta.entry.contentHash);
        }
        jobsById.set(finalizedJob.id, finalizedJob);
        if (finalStatus === 'Verified Official Notification') {
          srcVerified++;
          verifiedJobs++;
        } else {
          srcPending++;
          pendingJobs++;
        }
      }

      // Persist deferred detail URL queue ONLY AFTER extraction and persistence succeed (at-least-once durability)
      await assertActiveExecution();
      const attemptTimestampIso = new Date().toISOString();
      const maxRetriesForUrl = SCANNER_CONFIG.automation.maxDeferredUrlRetries;
      const tracksDetailOutcomes =
        discovery.succeededDetailUrls !== undefined ||
        discovery.transientFailedDetailUrls !== undefined ||
        discovery.permanentFailedDetailUrls !== undefined;
      const succeededSet = new Set((discovery.succeededDetailUrls ?? []).map((u) => u.trim()).filter(Boolean));
      const transientMap = new Map(
        (discovery.transientFailedDetailUrls ?? [])
          .filter((r) => r.url?.trim())
          .map((r) => [r.url.trim(), r.reason])
      );
      const permanentMap = new Map(
        (discovery.permanentFailedDetailUrls ?? [])
          .filter((r) => r.url?.trim())
          .map((r) => [r.url.trim(), r.reason])
      );
      const newDeferredList = (discovery.deferredDetailUrls ?? []).map((u) => u.trim()).filter(Boolean);
      const newDeferredSet = new Set(newDeferredList);

      const mergeDeferredEntries = (existing: DeferredUrlEntry[]): DeferredUrlEntry[] => {
        const existingMap = new Map(existing.map((e) => [e.url, e]));
        const result: DeferredUrlEntry[] = [];
        const seen = new Set<string>();

        const pushEntry = (entry: DeferredUrlEntry) => {
          if (seen.has(entry.url)) return;
          seen.add(entry.url);
          result.push(entry);
        };

        // 1. Preserve existing FIFO queued entries unless explicitly succeeded, failed, or superseded by legacy list
        for (const prev of existing) {
          if (prev.status === 'failed_terminal') continue;
          if (succeededSet.has(prev.url) && !transientMap.has(prev.url) && !permanentMap.has(prev.url)) {
            continue;
          }
          if (permanentMap.has(prev.url)) {
            pushEntry({
              ...prev,
              status: 'failed_terminal',
              lastAttemptedAt: attemptTimestampIso,
              lastFailedAt: attemptTimestampIso,
              lastError: redactSensitiveText(permanentMap.get(prev.url) ?? 'Permanent detail failure', 240),
            });
            continue;
          }
          if (transientMap.has(prev.url)) {
            const nextRetry = prev.retryCount + 1;
            const exhausted = nextRetry > maxRetriesForUrl;
            pushEntry({
              ...prev,
              status: exhausted ? 'failed_terminal' : 'queued',
              retryCount: nextRetry,
              lastAttemptedAt: attemptTimestampIso,
              lastFailedAt: attemptTimestampIso,
              lastError: redactSensitiveText(transientMap.get(prev.url) ?? 'Transient detail failure', 240),
            });
            continue;
          }
          if (tracksDetailOutcomes || newDeferredSet.has(prev.url)) {
            pushEntry({ ...prev });
          }
        }

        // 2. Append newly deferred URLs (preserving FIFO)
        for (const url of newDeferredList) {
          if (seen.has(url)) continue;
          const prev = existingMap.get(url);
          if (prev?.status === 'failed_terminal') continue;
          pushEntry({
            url,
            status: 'queued',
            retryCount: prev?.retryCount ?? 0,
            firstSeenAt: prev?.firstSeenAt ?? attemptTimestampIso,
            ...(prev?.lastAttemptedAt ? { lastAttemptedAt: prev.lastAttemptedAt } : {}),
            ...(prev?.lastFailedAt ? { lastFailedAt: prev.lastFailedAt } : {}),
            ...(prev?.lastError ? { lastError: prev.lastError } : {}),
          });
        }

        // 3. Append newly transient-failed URLs
        for (const [url, reason] of transientMap.entries()) {
          if (seen.has(url)) continue;
          const prev = existingMap.get(url);
          const nextRetry = (prev?.retryCount ?? 0) + 1;
          const exhausted = nextRetry > maxRetriesForUrl;
          pushEntry({
            url,
            status: exhausted ? 'failed_terminal' : 'queued',
            retryCount: nextRetry,
            firstSeenAt: prev?.firstSeenAt ?? attemptTimestampIso,
            lastAttemptedAt: attemptTimestampIso,
            lastFailedAt: attemptTimestampIso,
            lastError: redactSensitiveText(reason, 240),
          });
        }

        // 4. Preserve existing terminal entries and append newly permanent-failed URLs
        for (const prev of existing) {
          if (prev.status === 'failed_terminal' && !seen.has(prev.url)) {
            pushEntry({ ...prev });
          }
        }
        for (const [url, reason] of permanentMap.entries()) {
          if (seen.has(url)) continue;
          const prev = existingMap.get(url);
          pushEntry({
            url,
            status: 'failed_terminal',
            retryCount: prev?.retryCount ?? 0,
            firstSeenAt: prev?.firstSeenAt ?? attemptTimestampIso,
            lastAttemptedAt: attemptTimestampIso,
            lastFailedAt: attemptTimestampIso,
            lastError: redactSensitiveText(reason, 240),
          });
        }

        return result;
      };

      const nextEntriesPreview = mergeDeferredEntries(priorDeferredEntries);
      const nextQueuedUrls = nextEntriesPreview.filter((e) => e.status === 'queued').map((e) => e.url);
      srcDeferredDetailUrls = nextQueuedUrls;
      deferredCountBySource.set(source.sourceId, nextQueuedUrls.length);

      if (!dryRun) {
        let saveResult: DeferredUrlQueueSaveResult | undefined;
        if (repository.updateDeferredDetailEntries) {
          saveResult = await repository.updateDeferredDetailEntries(source.sourceId, mergeDeferredEntries);
        } else if (repository.saveDeferredDetailEntries) {
          saveResult = await repository.saveDeferredDetailEntries(source.sourceId, nextEntriesPreview);
        } else if (repository.saveDeferredDetailUrls) {
          await repository.saveDeferredDetailUrls(source.sourceId, nextQueuedUrls);
          const cap = SCANNER_CONFIG.automation.maxDeferredUrlsPerSource;
          const truncated = Math.max(0, nextQueuedUrls.length - cap);
          saveResult = {
            savedCount: Math.min(nextQueuedUrls.length, cap),
            truncatedCount: truncated,
            terminalCount: nextEntriesPreview.filter((e) => e.status === 'failed_terminal').length,
          };
        }
        if (saveResult) {
          deferredCountBySource.set(source.sourceId, saveResult.savedCount);
          if (saveResult.truncatedCount > 0) {
            deferredQueueTruncatedCount += saveResult.truncatedCount;
            runWarnings.push(
              `Deferred detail URL queue truncated by ${saveResult.truncatedCount} item(s) due to cap (${SCANNER_CONFIG.automation.maxDeferredUrlsPerSource}).`
            );
          }
        }
      }

      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        adapterId: discovery.adapterId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: discovery.layoutDrift ? 'partial' : 'success',
        noticesChecked: srcChecked,
        newNoticesFound: srcNew,
        corrigendaDetected: srcCorr,
        duplicatesSkipped: srcDup,
        verifiedCount: srcVerified,
        pendingCount: srcPending,
        layoutDrift: discovery.layoutDrift || undefined,
        healthIssue: discovery.healthIssue ?? undefined,
        warnings: runWarnings.length > 0 ? runWarnings : undefined,
        detailPagesFetched: srcDetailPagesFetched,
        ...(srcDeferredDetailUrls && srcDeferredDetailUrls.length > 0
          ? { deferredDetailUrls: srcDeferredDetailUrls }
          : {}),
      };
      await recordRun(run);
      await recordSourceHealth(source, {
        listingStructureChanged: Boolean(discovery.layoutDrift),
        noticesDiscovered: srcChecked,
        httpStatus: 200,
      });
      emitProgress();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unexpected scanner error.';
      const safeMsg = redactSensitiveText(msg, 240);
      lastErrorSummary = safeMsg;
      const isCancelledErr =
        Boolean(options.signal?.aborted) ||
        msg.includes('EXECUTION_CANCELLED') ||
        msg.includes('EXECUTION_TIMEOUT');
      if (isCancelledErr) {
        cancelled = true;
      } else {
        bumpError(classifyScannerError(msg));
      }
      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        adapterId: resolvedAdapterId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: isCancelledErr ? 'cancelled' : srcNew + srcCorr > 0 ? 'partial' : 'failed',
        noticesChecked: srcChecked,
        newNoticesFound: srcNew,
        corrigendaDetected: srcCorr,
        duplicatesSkipped: srcDup,
        verifiedCount: srcVerified,
        pendingCount: srcPending,
        detailPagesFetched: srcDetailPagesFetched,
        ...(srcDeferredDetailUrls && srcDeferredDetailUrls.length > 0
          ? { deferredDetailUrls: srcDeferredDetailUrls }
          : {}),
        errorMessage: safeMsg,
      };
      try {
        await recordRun(run);
      } catch (recordErr) {
        const recordMsg = recordErr instanceof Error ? recordErr.message : '';
        if (recordMsg.includes('EXECUTION_CANCELLED') || isCancelledErr) {
          cancelled = true;
          runs.push(run);
        } else {
          throw recordErr;
        }
      }
      if (!isCancelledErr) {
        const lower = msg.toLowerCase();
        const httpMatch = msg.match(/\bHTTP\s+([45]\d{2})\b/i);
        const isDnsPolicyBlocked = lower.includes('blocked dns');
        const isAllowlistBlocked =
          lower.includes('blocked non-official') ||
          lower.includes('blocked unsafe redirect') ||
          lower.includes('blocked redirect to non-official') ||
          lower.includes('rejected by exact per-source');
        const robotsClass =
          !isDnsPolicyBlocked && !isAllowlistBlocked
            ? classifyRobotsOutcomeFromReason(msg)
            : { isTransient: false as const };
        await recordSourceHealth(source, {
          httpStatus: httpMatch ? Number(httpMatch[1]) : robotsClass.httpStatus ?? null,
          timeoutError: lower.includes('timed out') || lower.includes('timeout'),
          dnsPolicyBlocked: isDnsPolicyBlocked,
          allowlistBlocked: isAllowlistBlocked && !isDnsPolicyBlocked,
          dnsError: !isDnsPolicyBlocked && (lower.includes('enotfound') || lower.includes('eai_again')),
          tlsError: !robotsClass.isTransient && (lower.includes('tls') || lower.includes('cert')),
          robotsStatus: robotsClass.robotsStatus,
          captchaOrAuthDetected: lower.includes('captcha') || lower.includes('auth'),
          reason: safeMsg,
        });
      }
      emitProgress();
      if (isCancelledErr) {
        break;
      }
    }
  }

  // Skip expiry sweep, matching, alerts, and FCM dispatch if run was cancelled
  let sweepExpiredPersisted = 0;
  let alertsCreated = 0;
  let createdAlerts: DailyUserAlert[] = [];
  let dailyDigests: DailyDigestSummary[] = [];
  let matchRecords: MatchRecord[] = [];
  let fcmReport: FcmDeliveryReport | undefined;
  let alertStats: AlertGenerationStats = {
    totalGenerated: 0,
    newMatches: 0,
    deadlines: 0,
    corrigenda: 0,
    statusChanges: 0,
    duplicatesPrevented: 0,
    skippedByPreferences: 0,
    skippedUnpublishedOrInvalid: 0,
    insufficientInfoSkipped: 0,
    potentiallyEligibleSkipped: 0,
    cappedByDailyLimit: 0,
  };

  if (!cancelled) {
    // Check ownership right before expiry sweep / alert generation
    try {
      await assertActiveExecution();
    } catch (guardErr) {
      cancelled = true;
      lastErrorSummary = redactSensitiveText(
        guardErr instanceof Error ? guardErr.message : 'Execution cancelled before finalization.',
        240
      );
    }
  }

  if (!cancelled) {
    // Sweep expired open jobs after discovery (isolate single-job write failures so matching & alerts still run)
    const allJobs = Array.from(jobsById.values());
    const sweep = sweepExpiredJobs(allJobs, now);
    for (const expiredJob of sweep.updated) {
      if (options.signal?.aborted) {
        cancelled = true;
        lastErrorSummary = redactSensitiveText(
          options.signal.reason instanceof Error
            ? options.signal.reason.message
            : 'Execution cancelled during expiry sweep.',
          240
        );
        break;
      }
      if (!dryRun) {
        try {
          await assertActiveExecution();
          await repository.upsertJob(expiredJob, '');
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'unknown error';
          const isCancelErr =
            Boolean(options.signal?.aborted) ||
            msg.includes('EXECUTION_CANCELLED') ||
            msg.includes('EXECUTION_TIMEOUT');
          if (isCancelErr) {
            cancelled = true;
            lastErrorSummary = redactSensitiveText(msg, 240);
            break;
          }
          bumpError(classifyScannerError(msg));
          skippedSourceReasons.push({
            sourceId: expiredJob.sourceId || 'sweep-expired',
            reason: `Failed to persist expiry sweep for job ${expiredJob.id}: ${msg.slice(0, 140)}`,
            classification: classifyScannerError(msg),
          });
          continue;
        }
      }
      jobsById.set(expiredJob.id, expiredJob);
      sweepExpiredPersisted++;
    }
    if (!cancelled) {
      events.push(...sweep.events.filter((ev) => jobsById.get(ev.jobId)?.verificationStatus === 'Expired'));

      // Generate traceable match records and deduplicated personalized daily alerts
      const saveWithCreated =
        'saveUserAlertsWithCreated' in repository &&
        typeof (repository as { saveUserAlertsWithCreated?: unknown }).saveUserAlertsWithCreated === 'function'
          ? (
              repository as {
                saveUserAlertsWithCreated: (
                  alerts: DailyUserAlert[]
                ) => Promise<{ savedCount: number; createdAlerts: DailyUserAlert[] }>;
              }
            ).saveUserAlertsWithCreated.bind(repository)
          : null;

      if (repository.listRegisteredUsers) {
        const users = await repository.listRegisteredUsers();
        usersProcessed = users.length;
        const currentJobs = Array.from(jobsById.values());
        const currentSnapshots = Array.from(originalSnapshotMap.values());

        const isLivePushEnabled = Boolean(options.fcmDispatcher?.isLiveEnabled);

        // Load persistent notification ledger per user (independent of `/users/{uid}/notifications`).
        // Reuse already-fetched `u.notificationLedger` from `listRegisteredUsers()` to avoid duplicate reads.
        const ledgerByUserChannelAlert = new Map<string, NotificationLedgerRecord>();
        const unresolvedPushAlertIdsByUser = new Map<string, Set<string>>();
        for (const u of users) {
          const entries =
            u.notificationLedger !== undefined
              ? u.notificationLedger
              : repository.listNotificationLedgerEntries
              ? await repository.listNotificationLedgerEntries(u.uid, 2_000)
              : [];
          for (const entry of entries) {
            ledgerByUserChannelAlert.set(`${u.uid}:${entry.channel}:${entry.alertId}`, entry);
            if (
              entry.channel === 'push' &&
              (entry.status === 'partial' ||
                entry.status === 'failed_retryable' ||
                (entry.status === 'dry_run' && isLivePushEnabled))
            ) {
              const set = unresolvedPushAlertIdsByUser.get(u.uid) ?? new Set<string>();
              set.add(entry.alertId);
              unresolvedPushAlertIdsByUser.set(u.uid, set);
            }
          }
        }

        const ledgerKey = (userId: string, channel: NotificationDeliveryChannel, alertId: string) =>
          `${userId}:${channel}:${alertId}`;
        // Simulation (`dry_run`) is NEVER treated as permanently finalized for live delivery.
        const finalizedPushStatuses = new Set<NotificationDeliveryStatus>([
          'delivered',
          'failed_permanent',
        ]);
        const finalizedDigestStatuses = new Set<NotificationDeliveryStatus>([
          'delivered',
          'dry_run',
          'skipped_preferences',
        ]);

        // Unblock unresolved push retries (and prior dry-runs when live FCM is enabled) even if
        // the in-app doc was already created on an earlier scan; `saveWithCreated` still skips
        // creating duplicate in-app documents and preserves `read` state.
        const usersForAlerts: RegisteredUserRecord[] = users.map((u) => {
          const unresolved = unresolvedPushAlertIdsByUser.get(u.uid);
          if (!unresolved || unresolved.size === 0 || !u.existingAlertIds) return u;
          const filtered = new Set<string>();
          for (const id of u.existingAlertIds) {
            if (!unresolved.has(id)) filtered.add(id);
          }
          return { ...u, existingAlertIds: filtered };
        });

        matchRecords = generateMatchRecords(users, currentJobs, { now, includePending: false });
        const generated = generateDailyUserAlerts(usersForAlerts, currentJobs, events, now, {
          originalSnapshots: currentSnapshots,
        });
        alertStats = generated.stats;

        // Enforce independent channel gating: never persist in-app docs when channels.inApp === false
        const inAppAlerts = generated.alerts.filter(
          (a) => !a.channels || a.channels.includes('in_app')
        );
        if (dryRun) {
          alertsCreated = 0;
          createdAlerts = inAppAlerts;
        } else if (saveWithCreated) {
          const persisted = await saveWithCreated(inAppAlerts);
          alertsCreated = persisted.savedCount;
          createdAlerts = persisted.createdAlerts;
        } else if (repository.saveUserAlerts) {
          alertsCreated = await repository.saveUserAlerts(inAppAlerts);
          createdAlerts = inAppAlerts;
        }

        const inAppAlertKeys = new Set(inAppAlerts.map((a) => `${a.userId}:${a.id}`));

        // Digest deduplication strictly via persistent ledger (works even when inApp === false)
        const digestAlertsRaw = generated.alerts.filter(
          (a) => !a.channels || a.channels.includes('daily_digest')
        );
        const digestAlertsDeduped: DailyUserAlert[] = [];
        for (const a of digestAlertsRaw) {
          const existingDigestItem = ledgerByUserChannelAlert.get(ledgerKey(a.userId, 'daily_digest', a.id));
          if (existingDigestItem && finalizedDigestStatuses.has(existingDigestItem.status)) {
            digestsSkippedDuplicate++;
            continue;
          }
          digestAlertsDeduped.push(a);
        }

        const builtDigests = buildDailyDigestsForUsers(users, digestAlertsDeduped, now, {
          jobsById,
          originalSnapshots: currentSnapshots,
        });

        const recordLedgerFailure = (failedId: string, reason: string) => {
          deliveryLedgerPersistenceFailed = true;
          deliveryPersistenceFailures++;
          if (!deliveryPersistenceFailedAlertIds.includes(failedId)) {
            deliveryPersistenceFailedAlertIds.push(failedId);
          }
          bumpError(classifyScannerError(reason));
        };

        const freshDigests: DailyDigestSummary[] = [];
        for (const digest of builtDigests) {
          const existingDigest = ledgerByUserChannelAlert.get(
            ledgerKey(digest.userId, 'daily_digest', digest.digestId)
          );
          if (existingDigest && finalizedDigestStatuses.has(existingDigest.status) && digest.items.length === 0) {
            digestsSkippedDuplicate++;
            continue;
          }
          let digestPersistFailed = false;
          if (!dryRun && repository.recordNotificationLedgerStatus) {
            try {
              const nowIso = now.toISOString();
              const res = await repository.recordNotificationLedgerStatus(
                digest.userId,
                digest.digestId,
                {
                  jobId: digest.items[0]?.jobId || digest.digestId,
                  category: 'daily_digest',
                  channel: 'daily_digest',
                  status: digest.deliveryStatus === 'skipped_preferences' ? 'skipped_preferences' : 'dry_run',
                  attempts: 0,
                  attemptedAt: nowIso,
                  executionId,
                  deliveryGuarantee: 'dry_run',
                }
              );
              if (res.updated) {
                ledgerRecordsWritten++;
                digestsRecorded++;
              } else if (res.reason === 'already_delivered') {
                digestsSkippedDuplicate++;
              } else {
                digestPersistFailed = true;
                recordLedgerFailure(digest.digestId, `LEDGER_PERSIST_REJECTED: ${res.reason ?? 'unknown'}`);
              }
              for (const item of digest.items) {
                const itemRes = await repository.recordNotificationLedgerStatus(
                  digest.userId,
                  item.alertId,
                  {
                    jobId: item.jobId,
                    category: item.category,
                    channel: 'daily_digest',
                    status: 'dry_run',
                    attempts: 0,
                    attemptedAt: nowIso,
                    executionId,
                    deliveryGuarantee: 'dry_run',
                  }
                );
                if (itemRes.updated) {
                  ledgerRecordsWritten++;
                } else if (itemRes.reason === 'already_delivered') {
                  digestsSkippedDuplicate++;
                } else {
                  digestPersistFailed = true;
                  recordLedgerFailure(item.alertId, `LEDGER_PERSIST_REJECTED: ${itemRes.reason ?? 'unknown'}`);
                }
              }
            } catch (err) {
              if (
                err instanceof Error &&
                err.message.includes('EXECUTION_CANCELLED: fencing check failed')
              ) {
                throw err;
              }
              digestPersistFailed = true;
              recordLedgerFailure(
                digest.digestId,
                err instanceof Error ? err.message : 'ledger persist failed'
              );
            }
          }
          if (!digestPersistFailed) {
            freshDigests.push(digest);
          }
        }
        dailyDigests = freshDigests;

        // Push deduplication + resume state hydrated from persistent ledger (independent of inApp).
        // Simulation (`dry_run`) records are only skipped when the current run is also non-live.
        const pushCandidates = generated.alerts.filter(
          (a) => !a.channels || a.channels.includes('push')
        );
        const pushAlerts: DailyUserAlert[] = [];
        const pushAlertLookup = new Map<string, DailyUserAlert>();
        for (const a of pushCandidates) {
          const existingPush = ledgerByUserChannelAlert.get(ledgerKey(a.userId, 'push', a.id));
          if (existingPush && finalizedPushStatuses.has(existingPush.status)) {
            alertStats.duplicatesPrevented++;
            continue;
          }
          if (existingPush && existingPush.status === 'dry_run' && !isLivePushEnabled) {
            alertStats.duplicatesPrevented++;
            continue;
          }
          const hydrated: DailyUserAlert = existingPush
            ? {
                ...a,
                deliveryStatus: existingPush.status,
                deliveryAttempts: existingPush.attempts,
                ...(existingPush.deliveredTokenKeys
                  ? { deliveredTokenKeys: [...existingPush.deliveredTokenKeys] }
                  : {}),
                ...(existingPush.ambiguousTokenKeys
                  ? { ambiguousTokenKeys: [...existingPush.ambiguousTokenKeys] }
                  : {}),
              }
            : a;
          pushAlerts.push(hydrated);
          pushAlertLookup.set(`${hydrated.userId}:${hydrated.id}`, hydrated);
        }

        if (options.fcmDispatcher && pushAlerts.length > 0 && !cancelled) {
          let readyToDispatch = true;
          try {
            await assertActiveExecution();
          } catch (guardErr) {
            readyToDispatch = false;
            cancelled = true;
            lastErrorSummary = redactSensitiveText(
              guardErr instanceof Error ? guardErr.message : 'Execution cancelled before FCM dispatch.',
              240
            );
          }

          if (readyToDispatch) {
            // Automatically wire onDeliveryRecord into the persistent ledger + in-app alert status
            const autoPersistDeliveryRecord = async (
              record: import('./scannerConfig').NotificationDeliveryAttemptRecord
            ) => {
              if (dryRun) return;
              const alertMeta = pushAlertLookup.get(`${record.userId}:${record.alertId}`);
              const resolvedJobId = record.jobId ?? alertMeta?.jobId ?? 'unknown';
              const resolvedCategory = record.category ?? alertMeta?.category ?? 'match';

              if (repository.recordNotificationLedgerStatus) {
                const ledgerRes = await repository.recordNotificationLedgerStatus(
                  record.userId,
                  record.alertId,
                  {
                    jobId: resolvedJobId,
                    category: resolvedCategory,
                    channel: record.channel,
                    status: record.status,
                    attempts: record.attempts,
                    attemptedAt: record.lastAttemptedAt,
                    ...(record.deliveredAt ? { deliveredAt: record.deliveredAt } : {}),
                    ...(record.deliveredTokenKeys ? { deliveredTokenKeys: record.deliveredTokenKeys } : {}),
                    ...(record.ambiguousTokenKeys ? { ambiguousTokenKeys: record.ambiguousTokenKeys } : {}),
                    ...(record.deliveryGuarantee ? { deliveryGuarantee: record.deliveryGuarantee } : {}),
                    ...(record.errorClass ? { errorClass: record.errorClass } : {}),
                    ...(record.errorCode ? { errorCode: record.errorCode } : {}),
                    executionId,
                  }
                );
                if (ledgerRes.updated) {
                  ledgerRecordsWritten++;
                } else if (ledgerRes.reason !== 'already_delivered') {
                  throw new Error(`LEDGER_PERSIST_REJECTED: ${ledgerRes.reason ?? 'unknown'}`);
                }
              }

              if (
                repository.recordAlertDeliveryStatus &&
                inAppAlertKeys.has(`${record.userId}:${record.alertId}`)
              ) {
                await repository.recordAlertDeliveryStatus(record.userId, record.alertId, {
                  status: record.status,
                  attempts: record.attempts,
                  attemptedAt: record.lastAttemptedAt,
                  ...(record.deliveredAt ? { deliveredAt: record.deliveredAt } : {}),
                  ...(record.deliveredTokenKeys ? { deliveredTokenKeys: record.deliveredTokenKeys } : {}),
                  ...(record.ambiguousTokenKeys ? { ambiguousTokenKeys: record.ambiguousTokenKeys } : {}),
                  ...(record.errorClass ? { errorClass: record.errorClass } : {}),
                  ...(record.errorCode ? { errorCode: record.errorCode } : {}),
                  executionId,
                });
              }
            };

            try {
              const hasRepoTokenProvider =
                typeof repository.listUserFcmTokens === 'function' &&
                typeof repository.deleteStaleFcmTokens === 'function';
              const fencedTokenProvider = hasRepoTokenProvider
                ? {
                    listUserFcmTokens: (userId: string) => repository.listUserFcmTokens!(userId),
                    deleteStaleFcmTokens: async (userId: string, tokenIds: string[]) => {
                      await assertActiveExecution();
                      return repository.deleteStaleFcmTokens!(userId, tokenIds);
                    },
                  }
                : undefined;

              fcmReport = await options.fcmDispatcher.dispatchAlerts(pushAlerts, {
                executionId,
                onDeliveryRecord: autoPersistDeliveryRecord,
                signal: options.signal,
                assertOwnership: options.assertOwnership,
                ...(fencedTokenProvider ? { tokenProvider: fencedTokenProvider } : {}),
              });
              if ((fcmReport.deliveryPersistenceFailedCount ?? 0) > 0) {
                deliveryLedgerPersistenceFailed = true;
                deliveryPersistenceFailures += fcmReport.deliveryPersistenceFailedCount ?? 0;
                for (const aid of fcmReport.deliveryPersistenceFailedAlertIds ?? []) {
                  if (!deliveryPersistenceFailedAlertIds.includes(aid)) {
                    deliveryPersistenceFailedAlertIds.push(aid);
                  }
                }
              }
            } catch (dispatchErr) {
              const msg = dispatchErr instanceof Error ? dispatchErr.message : 'FCM dispatch cancelled';
              if (msg.includes('EXECUTION_CANCELLED:') || msg.includes('EXECUTION_TIMEOUT:')) {
                cancelled = true;
                lastErrorSummary = redactSensitiveText(msg, 240);
              } else {
                throw dispatchErr;
              }
            }
          }
        }
      }
    }
  }

  const completedAt = new Date().toISOString();
  const sourcesSkipped = runs.filter((r) => r.status === 'skipped_policy').length;
  const sourcesAttempted = runs.length - sourcesSkipped;
  const sourcesSucceeded = runs.filter((r) => r.status === 'success' || r.status === 'partial').length;
  const sourcesFailed = runs.filter((r) => r.status === 'failed' || r.status === 'blocked_access').length;
  const deferredUrlsCount = Array.from(deferredCountBySource.values()).reduce((sum, n) => sum + n, 0);

  const computeExecutionStatus = (): ScanExecutionStatus =>
    cancelled
      ? 'cancelled'
      : sourcesAttempted > 0 && sourcesSucceeded === 0 && sourcesFailed > 0
      ? 'failed'
      : sourcesFailed > 0 ||
        runs.some((r) => r.status === 'partial') ||
        healthPersistenceFailed ||
        summaryPersistenceFailed ||
        deliveryLedgerPersistenceFailed
      ? 'partial'
      : 'success';

  if (!dryRun && repository.saveExecutionSummary) {
    const errorCategories: Record<string, number> = {};
    for (const [key, count] of Object.entries(errorClassifications)) {
      if (typeof count === 'number' && count > 0) errorCategories[key] = count;
    }
    try {
      await repository.saveExecutionSummary({
        executionId,
        trigger,
        startedAt,
        completedAt,
        durationMs: Math.max(0, Date.now() - wallStartMs),
        status: computeExecutionStatus(),
        sourcesTotal: sources.length,
        sourcesAttempted,
        sourcesSucceeded,
        sourcesFailed,
        sourcesSkipped,
        deferredUrlsCount,
        ...(deferredQueueTruncatedCount > 0 ? { deferredQueueTruncatedCount } : {}),
        newJobs,
        verifiedJobs,
        pendingJobs,
        rejectedJobs,
        updatedJobs,
        duplicatesSkipped,
        usersProcessed,
        alertsCreated,
        ledgerRecordsWritten,
        digestsRecorded,
        digestsSkippedDuplicate,
        ...(fcmReport
          ? {
              fcmDeliveredCount: fcmReport.deliveredCount,
              fcmFailedCount: fcmReport.failedCount,
              fcmSkippedDuplicates: fcmReport.skippedDuplicates,
            }
          : {}),
        retriesTotal,
        errorCategories,
        ...(lastErrorSummary ? { lastErrorSummary } : {}),
        ...(options.lockOwnerId ? { lockOwnerId: options.lockOwnerId } : {}),
        ...(options.fencingToken !== undefined ? { fencingToken: options.fencingToken } : {}),
        ...(healthPersistenceFailed ? { healthPersistenceFailed: true } : {}),
        ...(summaryPersistenceFailed ? { summaryPersistenceFailed: true } : {}),
        ...(deliveryLedgerPersistenceFailed ? { deliveryLedgerPersistenceFailed: true } : {}),
        ...(deliveryPersistenceFailures > 0 ? { deliveryPersistenceFailures } : {}),
        schedulerActive: false,
        autoPublishAllowed: false,
      });
    } catch (sumErr) {
      summaryPersistenceFailed = true;
      const msg = sumErr instanceof Error ? sumErr.message : 'execution summary persist failed';
      bumpError(classifyScannerError(msg));
      lastErrorSummary = redactSensitiveText(msg, 240);
    }
  }

  const executionStatus = computeExecutionStatus();
  const summary: PipelineSummary = {
    executionId,
    status: executionStatus,
    cancelled,
    dryRun,
    startedAt,
    completedAt,
    durationMs: Math.max(0, Date.now() - wallStartMs),
    runs,
    sourcesAttempted,
    sourcesSucceeded,
    sourcesFailed,
    sourcesSkipped,
    deferredUrlsCount,
    deferredQueueTruncatedCount,
    healthPersistenceFailed,
    summaryPersistenceFailed,
    deliveryLedgerPersistenceFailed,
    deliveryPersistenceFailures,
    deliveryPersistenceFailedAlertIds,
    ledgerRecordsWritten,
    digestsRecorded,
    digestsSkippedDuplicate,
    usersProcessed,
    skippedSourceReasons,
    fetchesSucceeded,
    fetchesFailed,
    extractionsAttempted,
    extractionsSucceeded,
    extractionsFailed,
    retriesTotal,
    rateLimitWaits: rateLimiter.waitCount,
    errorClassifications,
    newJobs,
    verifiedJobs,
    pendingJobs,
    rejectedJobs,
    updatedJobs,
    duplicatesSkipped,
    blockedSources,
    expiredCount: sweepExpiredPersisted,
    events,
    matchRecords,
    alertsCreated,
    alertStats,
    dailyDigests,
    fcmReport,
    pdfStats,
    amendmentRecords: Array.from(amendmentMap.values()),
    pendingAmendments: Array.from(amendmentMap.values()).filter(
      (a) => a.linkStatus === 'unresolved_parent_pending' && !a.appliedToParent
    ),
    ambiguousAmendments: Array.from(amendmentMap.values()).filter(
      (a) => a.linkStatus === 'ambiguous_multiple_parents'
    ),
    originalSnapshots: Array.from(originalSnapshotMap.values()),
    sourceHealthUpdates,
    schedulerActive: false,
    autoPublishAllowed: false,
  };

  if (!cancelled && options.onAlertsSaved) {
    await options.onAlertsSaved(createdAlerts, summary);
  }

  return summary;
}
