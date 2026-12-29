/**
 * Firebase Cloud Messaging (FCM) Push Notification Delivery Architecture
 *
 * DISABLED / DRY-RUN BY DEFAULT — NO REAL NOTIFICATIONS ARE SENT YET.
 *
 * Design:
 *   - Storage- and SDK-agnostic (`FcmMessagingClient` matches `firebase-admin/messaging`'s
 *     `sendEachForMulticast` surface without importing `firebase-admin` on Starter Tier).
 *   - Enforces safe push content: strict title/body length caps, zero personal profile
 *     data in notification payloads, and `https://` official links only.
 *   - Batches sends in chunks of 500 tokens (FCM multicast limit).
 *   - Detects stale/unregistered tokens so the repository can prune them cleanly.
 *   - Tracks hashed per-token delivery outcomes (`deliveredTokenKeys`, `ambiguousTokenKeys`)
 *     so already-confirmed tokens are never resent during retries.
 *
 * Delivery guarantee limitation:
 *   FCM does not guarantee exactly-once delivery across network partitions/timeouts.
 *   Explicit per-token retryable responses use safe at-least-once retries; thrown
 *   ambiguous network/timeout errors are NOT blindly retried in the same run and are
 *   recorded in `ambiguousTokenKeys` so alerts are never marked fully `delivered`
 *   while any token outcome remains unresolved.
 */

import { createHash } from 'node:crypto';
import type { DataVerificationStatus } from '../../src/types';
import { isAllowedOfficialUrl } from './compliance';
import type {
  DailyUserAlert,
  NotificationDeliveryAttemptRecord,
  NotificationFailureClass,
} from './scannerConfig';

export interface FcmMulticastMessage {
  tokens: string[];
  notification: {
    title: string;
    body: string;
  };
  data: Record<string, string>;
}

export interface FcmSendResponse {
  success: boolean;
  error?: {
    code?: string;
    message?: string;
  };
}

export interface FcmBatchResponse {
  successCount: number;
  failureCount: number;
  responses: FcmSendResponse[];
}

export interface FcmMessagingClient {
  sendEachForMulticast(message: FcmMulticastMessage): Promise<FcmBatchResponse>;
}

export interface FcmTokenProvider {
  listUserFcmTokens(userId: string): Promise<Array<{ tokenId: string; token: string }>>;
  deleteStaleFcmTokens(userId: string, tokenIds: string[]): Promise<number>;
}

export interface UserNotificationPreferences {
  pushEnabled: boolean;
  enabledCategories?: Partial<Record<DailyUserAlert['category'], boolean>>;
}

export interface FcmLogEntry {
  severity: 'INFO' | 'WARNING' | 'ERROR';
  event: string;
  timestamp: string;
  userRef?: string;
  alertId?: string;
  errorClass?: NotificationFailureClass;
  errorCode?: string;
  count?: number;
}

export interface FcmDeliveryOptions {
  /** Must be explicitly set `true` AND paired with a messaging client to transmit pushes. */
  enabled?: boolean;
  /** Optional cap on alerts delivered per user per run to prevent notification fatigue. */
  maxPerUserPerRun?: number;
  /** Optional map/lookup verifying the associated job status before pushing (blocks unverified/rejected/sample jobs). */
  getJobVerificationStatus?: (jobId: string) => DataVerificationStatus | undefined;
  /** Optional user preference provider to honor opt-outs and category preferences. */
  getUserPreferences?: (userId: string) => Promise<UserNotificationPreferences | null> | UserNotificationPreferences | null;
  /** Optional set of already-dispatched keys scoped strictly as `${userId}:${alertId}` for cross-run dedup. */
  alreadyDispatchedAlertIds?: ReadonlySet<string>;
  /** Optional callback receiving per-alert delivery attempt tracking records. */
  onDeliveryRecord?: (record: NotificationDeliveryAttemptRecord) => Promise<void> | void;
  /** Optional privacy-safe structured logger (zero raw emails, phones, DOB, or FCM tokens). */
  log?: (entry: FcmLogEntry) => void;
  /** Optional deterministic clock provider for timestamps in tests. */
  nowFn?: () => Date;
  /** Optional retry config for transient FCM backend errors. */
  maxRetries?: number;
  baseBackoffMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface FcmDeliveryReport {
  mode: 'disabled_dry_run' | 'live_sent';
  alertsConsidered: number;
  messagesAttempted: number;
  actualNetworkSends: number;
  deliveredCount: number;
  failedCount: number;
  retryableFailures: number;
  permanentFailures: number;
  userErrorsIsolated: number;
  invalidTokensDetected: number;
  staleTokensRemoved: number;
  skippedNoTokens: number;
  skippedDuplicates: number;
  skippedUnverified: number;
  skippedPreferences: number;
  skippedRateLimited?: number;
  skippedInvalidId?: number;
  deliveryPersistenceFailedCount?: number;
  deliveryPersistenceFailedAlertIds?: string[];
  retriesPerformed: number;
  deliveredAlertIds: string[];
  partialAlertIds?: string[];
  dryRunAlertIds: string[];
  failedAlertIds: string[];
  deliveryRecords: NotificationDeliveryAttemptRecord[];
}

export interface FcmDispatchRuntimeOptions {
  /** Optional runtime callback wired automatically by `runDiscoveryPipeline`. */
  onDeliveryRecord?: (record: NotificationDeliveryAttemptRecord) => Promise<void> | void;
  /** Optional execution correlation ID stamped onto emitted delivery records. */
  executionId?: string;
  /** Optional cancellation signal checked before each user, alert, and FCM batch chunk. */
  signal?: AbortSignal;
  /** Optional distributed lock ownership check invoked before each user, alert, and FCM batch chunk. */
  assertOwnership?: () => Promise<void> | void;
  /** Optional per-execution fenced token provider (falls back to constructor-injected provider if omitted). */
  tokenProvider?: FcmTokenProvider;
}

const FCM_MULTICAST_LIMIT = 500;

const STALE_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'registration-token-not-registered',
  'invalid-registration-token',
]);

const TRANSIENT_FCM_ERROR_CODES = new Set([
  'messaging/internal-error',
  'messaging/server-unavailable',
  'messaging/quota-exceeded',
  'messaging/message-rate-exceeded',
  'messaging/deadline-exceeded',
  'internal-error',
  'server-unavailable',
  'quota-exceeded',
  'message-rate-exceeded',
  'deadline-exceeded',
  'unavailable',
  'internal',
]);

const PERMANENT_LOOKUP_ERROR_CODES = new Set([
  'invalid-argument',
  'permission-denied',
  'unauthenticated',
  'invalid-credential',
  'sender-id-mismatch',
  'mismatched-credential',
  'third-party-auth-error',
  'messaging/invalid-argument',
  'messaging/authentication-error',
  'messaging/mismatched-credential',
  'messaging/third-party-auth-error',
]);

const SAFE_PATH_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function isSafePathId(id: string | undefined): id is string {
  return typeof id === 'string' && SAFE_PATH_ID_RE.test(id);
}

/**
 * Produces an opaque, privacy-safe user identifier prefix for structured logs.
 */
export function hashUserRef(userId: string): string {
  return `u_${createHash('sha256').update(userId).digest('hex').slice(0, 12)}`;
}

/**
 * Produces an opaque, privacy-safe token key for per-token delivery idempotency tracking.
 * Raw FCM tokens are never stored in delivery records or structured logs.
 */
export function hashTokenKey(token: string): string {
  return `t_${createHash('sha256').update(token).digest('hex').slice(0, 20)}`;
}

/**
 * Classifies an FCM error code/message as `retryable` (transient backend/rate/network issue)
 * or `permanent` (invalid token, bad credential, malformed payload, unknown fatal error).
 */
export function classifyFcmError(code?: string, message?: string): NotificationFailureClass {
  const normCode = (code ?? '').trim().toLowerCase();
  if (normCode && STALE_TOKEN_ERROR_CODES.has(normCode)) {
    return 'permanent';
  }
  if (normCode && PERMANENT_LOOKUP_ERROR_CODES.has(normCode)) {
    return 'permanent';
  }
  if (normCode && TRANSIENT_FCM_ERROR_CODES.has(normCode)) {
    return 'retryable';
  }
  const lowerMsg = (message ?? '').toLowerCase();
  if (
    lowerMsg.includes('unavailable') ||
    lowerMsg.includes('deadline exceeded') ||
    lowerMsg.includes('timed out') ||
    lowerMsg.includes('timeout') ||
    lowerMsg.includes('etimedout') ||
    lowerMsg.includes('econnreset') ||
    lowerMsg.includes('econnrefused') ||
    lowerMsg.includes('enotfound') ||
    lowerMsg.includes('socket hang up') ||
    lowerMsg.includes('network') ||
    lowerMsg.includes('rate exceeded') ||
    lowerMsg.includes('internal error') ||
    lowerMsg.includes('temporarily') ||
    lowerMsg.includes('overloaded')
  ) {
    return 'retryable';
  }
  return 'permanent';
}

function classifyUserLookupError(err: unknown): NotificationFailureClass {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '').trim().toLowerCase()
      : '';
  const msg = err instanceof Error ? err.message : '';
  if (code && (PERMANENT_LOOKUP_ERROR_CODES.has(code) || STALE_TOKEN_ERROR_CODES.has(code))) {
    return 'permanent';
  }
  const lowerMsg = msg.toLowerCase();
  if (
    lowerMsg.includes('invalid-argument') ||
    lowerMsg.includes('permission-denied') ||
    lowerMsg.includes('unauthenticated') ||
    lowerMsg.includes('invalid credential') ||
    lowerMsg.includes('mismatched credential')
  ) {
    return 'permanent';
  }
  // Default unknown token-provider/lookup errors to retryable so transient failures are not dropped permanently
  return 'retryable';
}

const ALLOWED_PUSH_STATUSES = new Set<DataVerificationStatus>([
  'Verified Official Notification',
]);

const ALLOWED_STATUS_CHANGE_STATUSES = new Set<DataVerificationStatus>([
  'Verified Official Notification',
  'Cancelled',
  'Expired',
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /(?:\+91[-\s]?)?[6-9]\d{9}\b/g;

function scrubPushText(input: string, maxLen: number): string {
  return input
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(EMAIL_RE, '[redacted]')
    .replace(PHONE_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Formats a PII-free FCM multicast payload from a persisted `DailyUserAlert`.
 * Only allowlisted `https://` official links are included in `data.officialUrl`.
 */
export function formatFcmPayload(
  alert: DailyUserAlert,
  tokens: string[]
): FcmMulticastMessage {
  const safeOfficialUrl =
    isAllowedOfficialUrl(alert.officialUrl) && alert.officialUrl.startsWith('https://')
      ? alert.officialUrl.slice(0, 500)
      : '';

  return {
    tokens,
    notification: {
      title: scrubPushText(alert.title, 120),
      body: scrubPushText(alert.message, 240),
    },
    data: {
      alertId: alert.id.slice(0, 120),
      jobId: alert.jobId.slice(0, 100),
      category: alert.category,
      priority: alert.priority,
      date: alert.date,
      officialUrl: safeOfficialUrl,
    },
  };
}

function isAlertAllowedByJobStatus(
  alert: DailyUserAlert,
  status: DataVerificationStatus | undefined
): boolean {
  if (!status) return false;
  if (alert.category === 'status_change') {
    return ALLOWED_STATUS_CHANGE_STATUSES.has(status);
  }
  return ALLOWED_PUSH_STATUSES.has(status);
}

export class FcmNotificationDispatcher {
  private readonly enabled: boolean;
  private readonly maxPerUserPerRun: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private readonly nowFn: () => Date;

  constructor(
    private readonly tokenProvider: FcmTokenProvider,
    private readonly messagingClient: FcmMessagingClient | null,
    private readonly options?: FcmDeliveryOptions
  ) {
    this.enabled = Boolean(options?.enabled && messagingClient);
    this.maxPerUserPerRun = Math.min(Math.max(options?.maxPerUserPerRun ?? 10, 1), 50);
    this.maxRetries = Math.max(0, Math.min(options?.maxRetries ?? 2, 4));
    this.baseBackoffMs = Math.max(0, options?.baseBackoffMs ?? 250);
    this.sleepFn =
      options?.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = options?.nowFn ?? (() => new Date());
  }

  /** Read-only indicator showing whether live FCM network transmission is enabled (false in dry-run). */
  get isLiveEnabled(): boolean {
    return this.enabled;
  }

  private getActiveTokenProvider(runtimeOptions?: FcmDispatchRuntimeOptions): FcmTokenProvider {
    return runtimeOptions?.tokenProvider ?? this.tokenProvider;
  }

  private isFencingError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    return (
      err.message.includes('EXECUTION_CANCELLED:') ||
      err.message.includes('EXECUTION_TIMEOUT:')
    );
  }

  private async assertDispatchActive(runtimeOptions?: FcmDispatchRuntimeOptions): Promise<void> {
    if (runtimeOptions?.signal?.aborted) {
      throw runtimeOptions.signal.reason instanceof Error
        ? runtimeOptions.signal.reason
        : new Error('EXECUTION_CANCELLED: FCM dispatch aborted by signal');
    }
    if (runtimeOptions?.assertOwnership) {
      await runtimeOptions.assertOwnership();
    }
  }

  private async sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error('EXECUTION_CANCELLED: FCM dispatch aborted by signal');
      }
      return;
    }
    if (!signal) {
      await this.sleepFn(ms);
      return;
    }
    if (signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error('EXECUTION_CANCELLED: FCM dispatch aborted by signal');
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('EXECUTION_CANCELLED: FCM dispatch aborted during retry backoff')
        );
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(this.sleepFn(ms))
        .then(() => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        });
    });
  }

  private async emitDeliveryRecord(
    report: FcmDeliveryReport,
    record: NotificationDeliveryAttemptRecord,
    runtimeOptions?: FcmDispatchRuntimeOptions
  ): Promise<boolean> {
    if (!isSafePathId(record.userId) || !isSafePathId(record.alertId)) {
      report.skippedInvalidId = (report.skippedInvalidId ?? 0) + 1;
      this.options?.log?.({
        severity: 'WARNING',
        event: 'fcm_invalid_path_id_rejected',
        timestamp: this.nowFn().toISOString(),
      });
      return false;
    }
    const enriched: NotificationDeliveryAttemptRecord = {
      ...record,
      ...(runtimeOptions?.executionId && !record.executionId
        ? { executionId: runtimeOptions.executionId }
        : {}),
    };
    report.deliveryRecords.push(enriched);

    const callbacks: Array<(r: NotificationDeliveryAttemptRecord) => Promise<void> | void> = [];
    if (runtimeOptions?.onDeliveryRecord) callbacks.push(runtimeOptions.onDeliveryRecord);
    if (this.options?.onDeliveryRecord) callbacks.push(this.options.onDeliveryRecord);

    let allPersisted = true;
    for (const cb of callbacks) {
      try {
        await cb(enriched);
      } catch (err) {
        if (this.isFencingError(err) || runtimeOptions?.signal?.aborted) {
          throw err;
        }
        allPersisted = false;
        report.deliveryPersistenceFailedCount = (report.deliveryPersistenceFailedCount ?? 0) + 1;
        if (!report.deliveryPersistenceFailedAlertIds) {
          report.deliveryPersistenceFailedAlertIds = [];
        }
        if (!report.deliveryPersistenceFailedAlertIds.includes(record.alertId)) {
          report.deliveryPersistenceFailedAlertIds.push(record.alertId);
        }
        this.options?.log?.({
          severity: 'ERROR',
          event: 'fcm_delivery_record_persist_failed',
          timestamp: this.nowFn().toISOString(),
          userRef: hashUserRef(record.userId),
          alertId: record.alertId,
        });
      }
    }
    return allPersisted;
  }

  private async sendBatchWithRetry(
    payload: FcmMulticastMessage,
    report: FcmDeliveryReport,
    runtimeOptions?: FcmDispatchRuntimeOptions
  ): Promise<{ response: FcmBatchResponse | null; attemptsUsed: number; ambiguousTokens: string[] }> {
    if (!this.messagingClient) return { response: null, attemptsUsed: 0, ambiguousTokens: [] };

    let remainingTokens = payload.tokens;
    const ambiguousTokens: string[] = [];
    const aggregatedResponses: Array<{ token: string; response: FcmSendResponse }> = [];
    const indexMap = new Map<string, number>();
    payload.tokens.forEach((tok, idx) => indexMap.set(tok, idx));
    let attemptsUsed = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.assertDispatchActive(runtimeOptions);
      attemptsUsed++;
      let res: FcmBatchResponse;
      try {
        res = await this.messagingClient.sendEachForMulticast({
          ...payload,
          tokens: remainingTokens,
        });
        report.actualNetworkSends += remainingTokens.length;
      } catch (err) {
        if (this.isFencingError(err) || runtimeOptions?.signal?.aborted) {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : 'batch send failed';
        const errCode =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code ?? '')
            : '';
        const errClass = classifyFcmError(errCode || '', errMsg);
        const isExplicitPermanent =
          Boolean(errCode) &&
          (PERMANENT_LOOKUP_ERROR_CODES.has(errCode.trim().toLowerCase()) ||
            STALE_TOKEN_ERROR_CODES.has(errCode.trim().toLowerCase()));

        if (!isExplicitPermanent) {
          // Thrown network/timeout/unknown error: FCM may have accepted the batch already.
          // Do NOT blindly retry in-loop; record tokens as ambiguous so callers never mark them delivered.
          const finalCode = errCode || 'ambiguous_delivery_timeout';
          for (const tok of remainingTokens) {
            ambiguousTokens.push(tok);
            aggregatedResponses.push({
              token: tok,
              response: { success: false, error: { code: finalCode, message: scrubPushText(errMsg, 120) } },
            });
          }
          break;
        }

        const finalCode = errCode || (errClass === 'retryable' ? 'messaging/internal-error' : 'messaging/send-failed');
        for (const tok of remainingTokens) {
          aggregatedResponses.push({
            token: tok,
            response: { success: false, error: { code: finalCode, message: scrubPushText(errMsg, 120) } },
          });
        }
        break;
      }

      const retryTokens: string[] = [];
      remainingTokens.forEach((tok, idx) => {
        const resp = res.responses[idx] ?? { success: false };
        const code = resp.error?.code ?? '';
        const errClass = resp.success ? null : classifyFcmError(code, resp.error?.message);
        if (!resp.success && errClass === 'retryable' && attempt < this.maxRetries) {
          retryTokens.push(tok);
        } else {
          // Confirmed success or non-retried response — never resend confirmed tokens
          aggregatedResponses.push({ token: tok, response: resp });
        }
      });

      if (retryTokens.length === 0) break;
      remainingTokens = retryTokens;
      report.retriesPerformed++;
      const delay = this.baseBackoffMs * 2 ** attempt;
      await this.assertDispatchActive(runtimeOptions);
      if (delay > 0) await this.sleepWithSignal(delay, runtimeOptions?.signal);
      await this.assertDispatchActive(runtimeOptions);
    }

    const orderedResponses: FcmSendResponse[] = payload.tokens.map(() => ({ success: false }));
    for (const item of aggregatedResponses) {
      const idx = indexMap.get(item.token);
      if (idx !== undefined) orderedResponses[idx] = item.response;
    }

    const successCount = orderedResponses.filter((r) => r.success).length;
    return {
      response: {
        successCount,
        failureCount: orderedResponses.length - successCount,
        responses: orderedResponses,
      },
      attemptsUsed,
      ambiguousTokens,
    };
  }

  async dispatchAlerts(
    alerts: DailyUserAlert[],
    runtimeOptions?: FcmDispatchRuntimeOptions
  ): Promise<FcmDeliveryReport> {
    const report: FcmDeliveryReport = {
      mode: this.enabled ? 'live_sent' : 'disabled_dry_run',
      alertsConsidered: alerts.length,
      messagesAttempted: 0,
      actualNetworkSends: 0,
      deliveredCount: 0,
      failedCount: 0,
      retryableFailures: 0,
      permanentFailures: 0,
      userErrorsIsolated: 0,
      invalidTokensDetected: 0,
      staleTokensRemoved: 0,
      skippedNoTokens: 0,
      skippedDuplicates: 0,
      skippedUnverified: 0,
      skippedPreferences: 0,
      skippedRateLimited: 0,
      skippedInvalidId: 0,
      deliveryPersistenceFailedCount: 0,
      deliveryPersistenceFailedAlertIds: [],
      retriesPerformed: 0,
      deliveredAlertIds: [],
      partialAlertIds: [],
      dryRunAlertIds: [],
      failedAlertIds: [],
      deliveryRecords: [],
    };

    if (alerts.length === 0) return report;

    const externalAlreadyDispatched = new Set<string>(this.options?.alreadyDispatchedAlertIds ?? []);
    const seenUserAlertKeys = new Set<string>();
    const alertDedupKey = (uid: string, aid: string) => `${uid}:${aid}`;
    const getJobStatus = this.options?.getJobVerificationStatus;
    const byUser = new Map<string, DailyUserAlert[]>();
    const tsNow = () => this.nowFn().toISOString();

    for (const alert of alerts) {
      if (!isSafePathId(alert.userId) || !isSafePathId(alert.id)) {
        report.skippedInvalidId = (report.skippedInvalidId ?? 0) + 1;
        this.options?.log?.({
          severity: 'WARNING',
          event: 'fcm_invalid_path_id_rejected',
          timestamp: tsNow(),
        });
        continue;
      }

      if (alert.isDemo) {
        report.skippedUnverified++;
        const nowIso = tsNow();
        await this.emitDeliveryRecord(
          report,
          {
            alertId: alert.id,
            userId: alert.userId,
            jobId: alert.jobId,
            category: alert.category,
            channel: 'push',
            status: 'skipped_unverified',
            attempts: 0,
            firstAttemptedAt: nowIso,
            lastAttemptedAt: nowIso,
            updatedAt: nowIso,
          },
          runtimeOptions
        );
        continue;
      }

      const dedupKey = alertDedupKey(alert.userId, alert.id);
      if (
        seenUserAlertKeys.has(dedupKey) ||
        externalAlreadyDispatched.has(dedupKey) ||
        alert.deliveryStatus === 'delivered'
      ) {
        report.skippedDuplicates++;
        const nowIso = tsNow();
        await this.emitDeliveryRecord(
          report,
          {
            alertId: alert.id,
            userId: alert.userId,
            jobId: alert.jobId,
            category: alert.category,
            channel: 'push',
            status: 'skipped_duplicate',
            attempts: 0,
            firstAttemptedAt: nowIso,
            lastAttemptedAt: nowIso,
            updatedAt: nowIso,
          },
          runtimeOptions
        );
        continue;
      }

      if (getJobStatus) {
        const status = getJobStatus(alert.jobId);
        if (!isAlertAllowedByJobStatus(alert, status)) {
          report.skippedUnverified++;
          const nowIso = tsNow();
          await this.emitDeliveryRecord(
            report,
            {
              alertId: alert.id,
              userId: alert.userId,
              jobId: alert.jobId,
              category: alert.category,
              channel: 'push',
              status: 'skipped_unverified',
              attempts: 0,
              firstAttemptedAt: nowIso,
              lastAttemptedAt: nowIso,
              updatedAt: nowIso,
            },
            runtimeOptions
          );
          continue;
        }
      }

      seenUserAlertKeys.add(dedupKey);
      const list = byUser.get(alert.userId) ?? [];
      if (list.length < this.maxPerUserPerRun) {
        list.push(alert);
        byUser.set(alert.userId, list);
      } else {
        report.skippedRateLimited = (report.skippedRateLimited ?? 0) + 1;
        const nowIso = tsNow();
        await this.emitDeliveryRecord(
          report,
          {
            alertId: alert.id,
            userId: alert.userId,
            jobId: alert.jobId,
            category: alert.category,
            channel: 'push',
            status: 'skipped_rate_limited',
            attempts: 0,
            firstAttemptedAt: nowIso,
            lastAttemptedAt: nowIso,
            updatedAt: nowIso,
          },
          runtimeOptions
        );
      }
    }

    for (const [userId, userAlerts] of byUser.entries()) {
      await this.assertDispatchActive(runtimeOptions);
      const userRef = hashUserRef(userId);
      try {
        // Honor user notification opt-out & category preferences if provider is supplied
        let prefs: UserNotificationPreferences | null = null;
        if (this.options?.getUserPreferences) {
          prefs = await this.options.getUserPreferences(userId);
          if (prefs && prefs.pushEnabled === false) {
            report.skippedPreferences += userAlerts.length;
            const nowIso = tsNow();
            for (const a of userAlerts) {
              await this.emitDeliveryRecord(
                report,
                {
                  alertId: a.id,
                  userId,
                  jobId: a.jobId,
                  category: a.category,
                  channel: 'push',
                  status: 'skipped_preferences',
                  attempts: 0,
                  firstAttemptedAt: nowIso,
                  lastAttemptedAt: nowIso,
                  updatedAt: nowIso,
                },
                runtimeOptions
              );
            }
            continue;
          }
        }

        const eligibleAlerts: DailyUserAlert[] = [];
        for (const alert of userAlerts) {
          const catAllowed = prefs?.enabledCategories?.[alert.category];
          const channelAllowed = !alert.channels || alert.channels.includes('push');
          if (catAllowed === false || !channelAllowed) {
            report.skippedPreferences++;
            const nowIso = tsNow();
            await this.emitDeliveryRecord(
              report,
              {
                alertId: alert.id,
                userId,
                jobId: alert.jobId,
                category: alert.category,
                channel: 'push',
                status: 'skipped_preferences',
                attempts: 0,
                firstAttemptedAt: nowIso,
                lastAttemptedAt: nowIso,
                updatedAt: nowIso,
              },
              runtimeOptions
            );
          } else {
            eligibleAlerts.push(alert);
          }
        }
        if (eligibleAlerts.length === 0) continue;

        const tokenProvider = this.getActiveTokenProvider(runtimeOptions);
        const tokenRows = await tokenProvider.listUserFcmTokens(userId);
        // Deduplicate token strings strictly within this user
        const uniqueTokenRows = Array.from(
          new Map(tokenRows.filter((t) => t.token.length >= 20).map((t) => [t.token, t])).values()
        );
        if (uniqueTokenRows.length === 0) {
          report.skippedNoTokens += eligibleAlerts.length;
          const nowIso = tsNow();
          for (const a of eligibleAlerts) {
            await this.emitDeliveryRecord(
              report,
              {
                alertId: a.id,
                userId,
                jobId: a.jobId,
                category: a.category,
                channel: 'push',
                status: 'skipped_no_tokens',
                attempts: 0,
                firstAttemptedAt: nowIso,
                lastAttemptedAt: nowIso,
                updatedAt: nowIso,
              },
              runtimeOptions
            );
          }
          continue;
        }

        const staleTokenIds = new Set<string>();

        for (const alert of eligibleAlerts) {
          await this.assertDispatchActive(runtimeOptions);
          const firstAttemptedAt = tsNow();
          const priorDeliveredKeys = new Set<string>(alert.deliveredTokenKeys ?? []);
          const priorAmbiguousKeys = new Set<string>(alert.ambiguousTokenKeys ?? []);
          const deliveredKeysThisAlert = new Set<string>(priorDeliveredKeys);
          const ambiguousKeysThisAlert = new Set<string>(priorAmbiguousKeys);
          // Never resend to tokens already confirmed delivered OR held back as ambiguous
          const pendingTokenRows = uniqueTokenRows.filter((row) => {
            const key = hashTokenKey(row.token);
            return !priorDeliveredKeys.has(key) && !priorAmbiguousKeys.has(key);
          });

          if (pendingTokenRows.length === 0) {
            if (priorAmbiguousKeys.size > 0) {
              // Keep ambiguous outcomes unresolved instead of falsely marking delivered or blind-retrying
              report.failedAlertIds.push(alert.id);
              const unresolvedStatus = priorDeliveredKeys.size > 0 ? 'partial' : 'failed_retryable';
              if (unresolvedStatus === 'partial') {
                report.partialAlertIds?.push(alert.id);
              }
              await this.emitDeliveryRecord(
                report,
                {
                  alertId: alert.id,
                  userId,
                  jobId: alert.jobId,
                  category: alert.category,
                  channel: 'push',
                  status: unresolvedStatus,
                  attempts: 0,
                  deliveryGuarantee: 'at_least_once',
                  firstAttemptedAt,
                  lastAttemptedAt: firstAttemptedAt,
                  ...(deliveredKeysThisAlert.size > 0
                    ? { deliveredTokenKeys: Array.from(deliveredKeysThisAlert) }
                    : {}),
                  ambiguousTokenKeys: Array.from(ambiguousKeysThisAlert),
                  errorClass: 'retryable',
                  errorCode: 'ambiguous_delivery_unresolved',
                  updatedAt: firstAttemptedAt,
                },
                runtimeOptions
              );
              continue;
            }
            report.skippedDuplicates++;
            await this.emitDeliveryRecord(
              report,
              {
                alertId: alert.id,
                userId,
                jobId: alert.jobId,
                category: alert.category,
                channel: 'push',
                status: 'skipped_duplicate',
                attempts: 0,
                firstAttemptedAt,
                lastAttemptedAt: firstAttemptedAt,
                ...(deliveredKeysThisAlert.size > 0
                  ? { deliveredTokenKeys: Array.from(deliveredKeysThisAlert) }
                  : {}),
                updatedAt: firstAttemptedAt,
              },
              runtimeOptions
            );
            continue;
          }

          let alertDelivered = 0;
          let alertFailed = 0;
          let alertAmbiguous = 0;
          let alertAttempts = 0;
          let firstErrorClass: NotificationFailureClass | undefined;
          let firstErrorCode: string | undefined;

          // Chunk pending (not-yet-confirmed) tokens in groups of 500 (FCM multicast limit)
          for (let i = 0; i < pendingTokenRows.length; i += FCM_MULTICAST_LIMIT) {
            await this.assertDispatchActive(runtimeOptions);
            const chunk = pendingTokenRows.slice(i, i + FCM_MULTICAST_LIMIT);
            const payload = formatFcmPayload(
              alert,
              chunk.map((c) => c.token)
            );
            report.messagesAttempted += chunk.length;

            if (!this.enabled || !this.messagingClient) {
              // Dry-run mode: payload validated and counted, zero external network calls, zero delivered claims
              alertAttempts = Math.max(alertAttempts, 1);
              continue;
            }

            const { response: res, attemptsUsed, ambiguousTokens } = await this.sendBatchWithRetry(
              payload,
              report,
              runtimeOptions
            );
            alertAttempts = Math.max(alertAttempts, attemptsUsed);
            if (!res) continue;

            const ambiguousSet = new Set(ambiguousTokens);
            for (const tok of ambiguousTokens) {
              ambiguousKeysThisAlert.add(hashTokenKey(tok));
            }
            alertAmbiguous += ambiguousTokens.length;

            report.deliveredCount += res.successCount;
            report.failedCount += res.failureCount;
            alertDelivered += res.successCount;
            alertFailed += res.failureCount;

            res.responses.forEach((resp, idx) => {
              const row = chunk[idx];
              if (resp.success) {
                if (row) {
                  const key = hashTokenKey(row.token);
                  deliveredKeysThisAlert.add(key);
                  ambiguousKeysThisAlert.delete(key);
                }
                return;
              }
              const code = resp.error?.code;
              const isAmbiguous = row ? ambiguousSet.has(row.token) : false;
              const cls: NotificationFailureClass = isAmbiguous
                ? 'retryable'
                : classifyFcmError(code, resp.error?.message);
              if (cls === 'retryable') {
                report.retryableFailures++;
              } else {
                report.permanentFailures++;
              }
              if (!firstErrorClass) {
                firstErrorClass = cls;
                firstErrorCode = code ? scrubPushText(code, 80) : undefined;
              }
              const normCode = code ? code.trim().toLowerCase() : '';
              if (normCode && STALE_TOKEN_ERROR_CODES.has(normCode) && row) {
                staleTokenIds.add(row.tokenId);
              }
            });
          }

          const lastAttemptedAt = tsNow();
          const deliveredKeyList =
            deliveredKeysThisAlert.size > 0 ? Array.from(deliveredKeysThisAlert).slice(0, 500) : undefined;
          const ambiguousKeyList =
            ambiguousKeysThisAlert.size > 0 ? Array.from(ambiguousKeysThisAlert).slice(0, 500) : undefined;

          if (!this.enabled || !this.messagingClient) {
            const persisted = await this.emitDeliveryRecord(
              report,
              {
                alertId: alert.id,
                userId,
                jobId: alert.jobId,
                category: alert.category,
                channel: 'push',
                status: 'dry_run',
                attempts: 0,
                deliveryGuarantee: 'dry_run',
                firstAttemptedAt,
                lastAttemptedAt,
                updatedAt: lastAttemptedAt,
              },
              runtimeOptions
            );
            if (persisted) {
              report.dryRunAlertIds.push(alert.id);
            } else {
              report.failedAlertIds.push(alert.id);
            }
          } else if (
            alertDelivered > 0 &&
            alertFailed === 0 &&
            alertAmbiguous === 0 &&
            ambiguousKeysThisAlert.size === 0
          ) {
            const persisted = await this.emitDeliveryRecord(
              report,
              {
                alertId: alert.id,
                userId,
                jobId: alert.jobId,
                category: alert.category,
                channel: 'push',
                status: 'delivered',
                attempts: alertAttempts,
                deliveryGuarantee: 'at_least_once',
                firstAttemptedAt,
                lastAttemptedAt,
                deliveredAt: lastAttemptedAt,
                ...(deliveredKeyList ? { deliveredTokenKeys: deliveredKeyList } : {}),
                updatedAt: lastAttemptedAt,
              },
              runtimeOptions
            );
            // Do not claim confirmed delivery if ledger persistence failed
            if (persisted) {
              report.deliveredAlertIds.push(alert.id);
            } else {
              report.failedAlertIds.push(alert.id);
            }
          } else if (alertDelivered > 0 || priorDeliveredKeys.size > 0) {
            // Never mark an alert fully delivered while any token outcome failed or remained ambiguous
            report.partialAlertIds?.push(alert.id);
            report.failedAlertIds.push(alert.id);
            const hasUnresolvedAmbiguity = ambiguousKeysThisAlert.size > 0;
            const resolvedErrClass = firstErrorClass ?? (hasUnresolvedAmbiguity ? 'retryable' : undefined);
            const resolvedErrCode = firstErrorCode ?? (hasUnresolvedAmbiguity ? 'ambiguous_delivery_unresolved' : undefined);
            await this.emitDeliveryRecord(
              report,
              {
                alertId: alert.id,
                userId,
                jobId: alert.jobId,
                category: alert.category,
                channel: 'push',
                status: 'partial',
                attempts: alertAttempts,
                deliveryGuarantee: 'at_least_once',
                firstAttemptedAt,
                lastAttemptedAt,
                deliveredAt: lastAttemptedAt,
                ...(deliveredKeyList ? { deliveredTokenKeys: deliveredKeyList } : {}),
                ...(ambiguousKeyList ? { ambiguousTokenKeys: ambiguousKeyList } : {}),
                ...(resolvedErrClass ? { errorClass: resolvedErrClass } : {}),
                ...(resolvedErrCode ? { errorCode: resolvedErrCode } : {}),
                updatedAt: lastAttemptedAt,
              },
              runtimeOptions
            );
          } else {
            report.failedAlertIds.push(alert.id);
            const failClass = alertAmbiguous > 0 ? 'retryable' : firstErrorClass ?? 'permanent';
            await this.emitDeliveryRecord(
              report,
              {
                alertId: alert.id,
                userId,
                jobId: alert.jobId,
                category: alert.category,
                channel: 'push',
                status: failClass === 'retryable' ? 'failed_retryable' : 'failed_permanent',
                attempts: alertAttempts,
                deliveryGuarantee: 'at_least_once',
                firstAttemptedAt,
                lastAttemptedAt,
                ...(ambiguousKeyList ? { ambiguousTokenKeys: ambiguousKeyList } : {}),
                errorClass: failClass,
                ...(firstErrorCode ? { errorCode: firstErrorCode } : {}),
                updatedAt: lastAttemptedAt,
              },
              runtimeOptions
            );
          }
        }

        report.invalidTokensDetected += staleTokenIds.size;
        if (this.enabled && staleTokenIds.size > 0) {
          const safeStaleIds = Array.from(staleTokenIds).filter((id) => isSafePathId(id));
          if (safeStaleIds.length < staleTokenIds.size) {
            this.options?.log?.({
              severity: 'WARNING',
              event: 'fcm_invalid_path_id_rejected',
              timestamp: tsNow(),
              userRef,
              count: staleTokenIds.size - safeStaleIds.length,
            });
          }
          if (safeStaleIds.length > 0) {
            await this.assertDispatchActive(runtimeOptions);
            try {
              report.staleTokensRemoved += await tokenProvider.deleteStaleFcmTokens(
                userId,
                safeStaleIds
              );
            } catch (cleanupErr) {
              if (this.isFencingError(cleanupErr) || runtimeOptions?.signal?.aborted) {
                throw cleanupErr;
              }
              this.options?.log?.({
                severity: 'WARNING',
                event: 'fcm_stale_token_cleanup_failed',
                timestamp: tsNow(),
                userRef,
                count: safeStaleIds.length,
              });
            }
          }
        }
      } catch (userErr) {
        if (this.isFencingError(userErr) || runtimeOptions?.signal?.aborted) {
          throw userErr;
        }
        // Strict per-user failure isolation: never allow one user's error to stop other users
        report.userErrorsIsolated++;
        const errClass = classifyUserLookupError(userErr);
        const nowIso = tsNow();
        for (const a of userAlerts) {
          report.failedAlertIds.push(a.id);
          await this.emitDeliveryRecord(
            report,
            {
              alertId: a.id,
              userId,
              jobId: a.jobId,
              category: a.category,
              channel: 'push',
              status: errClass === 'retryable' ? 'failed_retryable' : 'failed_permanent',
              attempts: 1,
              firstAttemptedAt: nowIso,
              lastAttemptedAt: nowIso,
              errorClass: errClass,
              errorCode: 'user_isolation_error',
              updatedAt: nowIso,
            },
            runtimeOptions
          );
        }
        this.options?.log?.({
          severity: 'ERROR',
          event: 'fcm_user_dispatch_isolated',
          timestamp: nowIso,
          userRef,
          errorClass: errClass,
          errorCode: 'user_isolation_error',
          count: userAlerts.length,
        });
      }
    }

    this.options?.log?.({
      severity: report.userErrorsIsolated > 0 || report.permanentFailures > 0 ? 'WARNING' : 'INFO',
      event: 'fcm_dispatch_summary',
      timestamp: tsNow(),
      count: report.alertsConsidered,
    });

    return report;
  }
}
