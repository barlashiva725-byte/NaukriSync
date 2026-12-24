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
 */

import type { DataVerificationStatus } from '../../src/types';
import { isAllowedOfficialUrl } from './compliance';
import type { DailyUserAlert } from './scannerConfig';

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

export interface FcmDeliveryOptions {
  /** Must be explicitly set `true` AND paired with a messaging client to transmit pushes. */
  enabled?: boolean;
  /** Optional cap on alerts delivered per user per run to prevent notification fatigue. */
  maxPerUserPerRun?: number;
  /** Optional map/lookup verifying the associated job status before pushing (blocks unverified/rejected/sample jobs). */
  getJobVerificationStatus?: (jobId: string) => DataVerificationStatus | undefined;
  /** Optional user preference provider to honor opt-outs and category preferences. */
  getUserPreferences?: (userId: string) => Promise<UserNotificationPreferences | null> | UserNotificationPreferences | null;
  /** Optional set of already-dispatched alert IDs for cross-run dedup. */
  alreadyDispatchedAlertIds?: ReadonlySet<string>;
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
  invalidTokensDetected: number;
  staleTokensRemoved: number;
  skippedNoTokens: number;
  skippedDuplicates: number;
  skippedUnverified: number;
  skippedPreferences: number;
  retriesPerformed: number;
  failedAlertIds: string[];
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
  'internal-error',
  'server-unavailable',
  'unavailable',
  'internal',
]);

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
  }

  private async sendBatchWithRetry(
    payload: FcmMulticastMessage,
    report: FcmDeliveryReport
  ): Promise<FcmBatchResponse | null> {
    if (!this.messagingClient) return null;

    let remainingTokens = payload.tokens;
    const aggregatedResponses: Array<{ token: string; response: FcmSendResponse }> = [];
    const indexMap = new Map<string, number>();
    payload.tokens.forEach((tok, idx) => indexMap.set(tok, idx));

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let res: FcmBatchResponse;
      try {
        res = await this.messagingClient.sendEachForMulticast({
          ...payload,
          tokens: remainingTokens,
        });
        report.actualNetworkSends += remainingTokens.length;
      } catch {
        if (attempt < this.maxRetries) {
          report.retriesPerformed++;
          const delay = this.baseBackoffMs * 2 ** attempt;
          if (delay > 0) await this.sleepFn(delay);
          continue;
        }
        // Final failure for remaining tokens
        for (const tok of remainingTokens) {
          aggregatedResponses.push({
            token: tok,
            response: { success: false, error: { code: 'messaging/internal-error', message: 'batch send failed' } },
          });
        }
        break;
      }

      const retryTokens: string[] = [];
      remainingTokens.forEach((tok, idx) => {
        const resp = res.responses[idx] ?? { success: false };
        const code = resp.error?.code ?? '';
        if (!resp.success && TRANSIENT_FCM_ERROR_CODES.has(code) && attempt < this.maxRetries) {
          retryTokens.push(tok);
        } else {
          aggregatedResponses.push({ token: tok, response: resp });
        }
      });

      if (retryTokens.length === 0) break;
      remainingTokens = retryTokens;
      report.retriesPerformed++;
      const delay = this.baseBackoffMs * 2 ** attempt;
      if (delay > 0) await this.sleepFn(delay);
    }

    const orderedResponses: FcmSendResponse[] = payload.tokens.map(() => ({ success: false }));
    for (const item of aggregatedResponses) {
      const idx = indexMap.get(item.token);
      if (idx !== undefined) orderedResponses[idx] = item.response;
    }

    const successCount = orderedResponses.filter((r) => r.success).length;
    return {
      successCount,
      failureCount: orderedResponses.length - successCount,
      responses: orderedResponses,
    };
  }

  async dispatchAlerts(alerts: DailyUserAlert[]): Promise<FcmDeliveryReport> {
    const report: FcmDeliveryReport = {
      mode: this.enabled ? 'live_sent' : 'disabled_dry_run',
      alertsConsidered: alerts.length,
      messagesAttempted: 0,
      actualNetworkSends: 0,
      deliveredCount: 0,
      failedCount: 0,
      invalidTokensDetected: 0,
      staleTokensRemoved: 0,
      skippedNoTokens: 0,
      skippedDuplicates: 0,
      skippedUnverified: 0,
      skippedPreferences: 0,
      retriesPerformed: 0,
      failedAlertIds: [],
    };

    if (alerts.length === 0) return report;

    const seenAlertIds = new Set<string>(this.options?.alreadyDispatchedAlertIds ?? []);
    const getJobStatus = this.options?.getJobVerificationStatus;
    const byUser = new Map<string, DailyUserAlert[]>();

    for (const alert of alerts) {
      if (alert.isDemo) {
        report.skippedUnverified++;
        continue;
      }
      if (!alert.userId || !alert.id) continue;

      if (seenAlertIds.has(alert.id)) {
        report.skippedDuplicates++;
        continue;
      }

      if (getJobStatus) {
        const status = getJobStatus(alert.jobId);
        if (!isAlertAllowedByJobStatus(alert, status)) {
          report.skippedUnverified++;
          continue;
        }
      }

      seenAlertIds.add(alert.id);
      const list = byUser.get(alert.userId) ?? [];
      if (list.length < this.maxPerUserPerRun) {
        list.push(alert);
        byUser.set(alert.userId, list);
      }
    }

    for (const [userId, userAlerts] of byUser.entries()) {
      // Honor user notification opt-out & category preferences if provider is supplied
      let prefs: UserNotificationPreferences | null = null;
      if (this.options?.getUserPreferences) {
        prefs = await this.options.getUserPreferences(userId);
        if (prefs && prefs.pushEnabled === false) {
          report.skippedPreferences += userAlerts.length;
          continue;
        }
      }

      const eligibleAlerts = userAlerts.filter((alert) => {
        const catAllowed = prefs?.enabledCategories?.[alert.category];
        if (catAllowed === false) {
          report.skippedPreferences++;
          return false;
        }
        return true;
      });
      if (eligibleAlerts.length === 0) continue;

      const tokenRows = await this.tokenProvider.listUserFcmTokens(userId);
      // Deduplicate token strings within the same user
      const uniqueTokenRows = Array.from(
        new Map(tokenRows.filter((t) => t.token.length >= 20).map((t) => [t.token, t])).values()
      );
      if (uniqueTokenRows.length === 0) {
        report.skippedNoTokens += eligibleAlerts.length;
        continue;
      }

      const staleTokenIds = new Set<string>();

      for (const alert of eligibleAlerts) {
        let alertHadFailure = false;
        // Chunk tokens in groups of 500 (FCM multicast limit)
        for (let i = 0; i < uniqueTokenRows.length; i += FCM_MULTICAST_LIMIT) {
          const chunk = uniqueTokenRows.slice(i, i + FCM_MULTICAST_LIMIT);
          const payload = formatFcmPayload(
            alert,
            chunk.map((c) => c.token)
          );
          report.messagesAttempted += chunk.length;

          if (!this.enabled || !this.messagingClient) {
            // Dry-run mode: payload validated and counted, zero external network calls, zero delivered claims
            continue;
          }

          const res = await this.sendBatchWithRetry(payload, report);
          if (!res) continue;

          report.deliveredCount += res.successCount;
          report.failedCount += res.failureCount;
          if (res.failureCount > 0) alertHadFailure = true;

          res.responses.forEach((resp, idx) => {
            if (!resp.success && resp.error?.code && STALE_TOKEN_ERROR_CODES.has(resp.error.code)) {
              const row = chunk[idx];
              if (row) staleTokenIds.add(row.tokenId);
            }
          });
        }
        if (alertHadFailure) report.failedAlertIds.push(alert.id);
      }

      report.invalidTokensDetected += staleTokenIds.size;
      if (this.enabled && staleTokenIds.size > 0) {
        report.staleTokensRemoved += await this.tokenProvider.deleteStaleFcmTokens(
          userId,
          Array.from(staleTokenIds)
        );
      }
    }

    return report;
  }
}
