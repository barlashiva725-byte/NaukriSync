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

export interface FcmDeliveryOptions {
  /** Must be explicitly set `true` AND paired with a messaging client to transmit pushes. */
  enabled?: boolean;
  /** Optional cap on alerts delivered per user per run to prevent notification fatigue. */
  maxPerUserPerRun?: number;
}

export interface FcmDeliveryReport {
  mode: 'disabled_dry_run' | 'live_sent';
  alertsConsidered: number;
  messagesAttempted: number;
  deliveredCount: number;
  failedCount: number;
  staleTokensRemoved: number;
  skippedNoTokens: number;
}

const FCM_MULTICAST_LIMIT = 500;
const STALE_TOKEN_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'registration-token-not-registered',
  'invalid-registration-token',
]);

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
      title: alert.title.slice(0, 120),
      body: alert.message.slice(0, 240),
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

export class FcmNotificationDispatcher {
  private readonly enabled: boolean;
  private readonly maxPerUserPerRun: number;

  constructor(
    private readonly tokenProvider: FcmTokenProvider,
    private readonly messagingClient: FcmMessagingClient | null,
    options?: FcmDeliveryOptions
  ) {
    this.enabled = Boolean(options?.enabled && messagingClient);
    this.maxPerUserPerRun = Math.min(Math.max(options?.maxPerUserPerRun ?? 10, 1), 50);
  }

  async dispatchAlerts(alerts: DailyUserAlert[]): Promise<FcmDeliveryReport> {
    const report: FcmDeliveryReport = {
      mode: this.enabled ? 'live_sent' : 'disabled_dry_run',
      alertsConsidered: alerts.length,
      messagesAttempted: 0,
      deliveredCount: 0,
      failedCount: 0,
      staleTokensRemoved: 0,
      skippedNoTokens: 0,
    };

    if (alerts.length === 0) return report;

    // Group non-demo alerts by user and cap per-user pushes per daily run
    const byUser = new Map<string, DailyUserAlert[]>();
    for (const alert of alerts) {
      if (alert.isDemo) continue;
      const list = byUser.get(alert.userId) ?? [];
      if (list.length < this.maxPerUserPerRun) {
        list.push(alert);
        byUser.set(alert.userId, list);
      }
    }

    for (const [userId, userAlerts] of byUser.entries()) {
      const tokenRows = await this.tokenProvider.listUserFcmTokens(userId);
      if (tokenRows.length === 0) {
        report.skippedNoTokens += userAlerts.length;
        continue;
      }

      const staleTokenIds = new Set<string>();

      for (const alert of userAlerts) {
        // Chunk tokens in groups of 500 (FCM multicast limit)
        for (let i = 0; i < tokenRows.length; i += FCM_MULTICAST_LIMIT) {
          const chunk = tokenRows.slice(i, i + FCM_MULTICAST_LIMIT);
          const payload = formatFcmPayload(
            alert,
            chunk.map((c) => c.token)
          );
          report.messagesAttempted += chunk.length;

          if (!this.enabled || !this.messagingClient) {
            // Dry-run mode: payload validated and counted, zero external network calls
            continue;
          }

          const res = await this.messagingClient.sendEachForMulticast(payload);
          report.deliveredCount += res.successCount;
          report.failedCount += res.failureCount;

          res.responses.forEach((resp, idx) => {
            if (!resp.success && resp.error?.code && STALE_TOKEN_ERROR_CODES.has(resp.error.code)) {
              const row = chunk[idx];
              if (row) staleTokenIds.add(row.tokenId);
            }
          });
        }
      }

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
