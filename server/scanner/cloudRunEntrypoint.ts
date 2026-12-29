/**
 * Standalone Cloud Run / Cloud Functions HTTP Entry Point
 *
 * Ready to deploy on a user-owned Blaze Google Cloud project AFTER wiring:
 *   1. `FirestoreScannerRepository` backed by `firebase-admin/firestore`
 *   2. `verifyBearerToken` validating Cloud Scheduler's Google OIDC ID token
 *   3. Optional `FcmNotificationDispatcher` (`enabled: false` until approved)
 *
 * NOT auto-started in AI Studio preview and contains zero `firebase-admin` imports.
 */

import express, { type Express } from 'express';
import {
  createDiscoveryHttpHandler,
  createHealthHandler,
  type StructuredLogEntry,
} from './cloudRunHandler';
import type { FcmNotificationDispatcher } from './fcmDelivery';
import type { DailyUserAlert, ScannerRepository } from './scannerConfig';
import type { PipelineSummary } from './scannerService';
import { resolvePipelineSources } from './sourceRegistry';

/**
 * Read-only notification summary provided to `onAlertsPersisted` callbacks.
 * Excludes any dispatcher instance so custom callbacks cannot bypass
 * `runDiscoveryPipeline()` fencing, cancellation, or delivery-ledger protections.
 */
export interface PersistedAlertsSummary {
  readonly executionId: string;
  readonly status: PipelineSummary['status'];
  readonly alertsCreated: number;
  readonly usersProcessed: number;
  readonly deliveryLedgerPersistenceFailed: boolean;
  readonly deliveryPersistenceFailures: number;
  readonly ledgerRecordsWritten: number;
  readonly fcm?: Readonly<{
    mode: 'disabled_dry_run' | 'live_sent';
    alertsConsidered: number;
    messagesAttempted: number;
    actualNetworkSends: number;
    deliveredCount: number;
    failedCount: number;
    skippedDuplicates: number;
    retriesPerformed: number;
    invalidTokensDetected: number;
    staleTokensRemoved: number;
  }>;
}

function freezeReadOnlyAlerts(alerts: readonly DailyUserAlert[]): readonly Readonly<DailyUserAlert>[] {
  return Object.freeze(
    alerts.map((alert) =>
      Object.freeze({
        ...alert,
        ...(Array.isArray(alert.reasons) ? { reasons: Object.freeze([...alert.reasons]) as unknown as string[] } : {}),
        ...(Array.isArray(alert.channels) ? { channels: Object.freeze([...alert.channels]) as unknown as DailyUserAlert['channels'] } : {}),
      })
    )
  );
}

function buildPersistedAlertsSummary(summary: PipelineSummary): Readonly<PersistedAlertsSummary> {
  const fcm = summary.fcmReport
    ? Object.freeze({
        mode: summary.fcmReport.mode,
        alertsConsidered: summary.fcmReport.alertsConsidered,
        messagesAttempted: summary.fcmReport.messagesAttempted,
        actualNetworkSends: summary.fcmReport.actualNetworkSends,
        deliveredCount: summary.fcmReport.deliveredCount,
        failedCount: summary.fcmReport.failedCount,
        skippedDuplicates: summary.fcmReport.skippedDuplicates,
        retriesPerformed: summary.fcmReport.retriesPerformed,
        invalidTokensDetected: summary.fcmReport.invalidTokensDetected,
        staleTokensRemoved: summary.fcmReport.staleTokensRemoved,
      })
    : undefined;

  return Object.freeze({
    executionId: summary.executionId,
    status: summary.status,
    alertsCreated: summary.alertsCreated,
    usersProcessed: summary.usersProcessed,
    deliveryLedgerPersistenceFailed: summary.deliveryLedgerPersistenceFailed,
    deliveryPersistenceFailures: summary.deliveryPersistenceFailures,
    ledgerRecordsWritten: summary.ledgerRecordsWritten,
    ...(fcm ? { fcm } : {}),
  });
}

export interface CloudRunServerConfig {
  repository: ScannerRepository;
  verifyBearerToken?: (token: string) => Promise<boolean> | boolean;
  fcmDispatcher?: FcmNotificationDispatcher;
  /**
   * Optional read-only hook invoked after `runDiscoveryPipeline()` persists alerts
   * and completes any fenced FCM dispatch. Receives frozen alerts and a minimal
   * read-only summary with no dispatcher access.
   */
  onAlertsPersisted?: (
    createdAlerts: readonly Readonly<DailyUserAlert>[],
    summary: Readonly<PersistedAlertsSummary>
  ) => Promise<void> | void;
  fetchFn?: typeof fetch;
  port?: number;
  minIntervalBetweenRunsMs?: number;
  maxRunDurationMs?: number;
  timeoutSettlementMs?: number;
  signal?: AbortSignal;
  lockKey?: string;
  lockTtlMs?: number;
  instanceId?: string;
  requireTransactionalFencing?: boolean;
  shutdownTimeoutMs?: number;
  log?: (entry: StructuredLogEntry) => void;
}

export function createCloudRunApp(config: CloudRunServerConfig): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb', strict: true }));

  // Malformed JSON error handler (never leaks stack traces)
  app.use((err: { type?: string } | undefined, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
      res.status(err.type === 'entity.too.large' ? 413 : 400).json({
        ok: false,
        error: err.type === 'entity.too.large' ? 'Request payload too large.' : 'Invalid JSON payload.',
      });
      return;
    }
    next(err);
  });

  app.get('/healthz', createHealthHandler());

  app.post(
    '/internal/run-discovery',
    createDiscoveryHttpHandler({
      repository: config.repository,
      verifyBearerToken: config.verifyBearerToken,
      fetchFn: config.fetchFn,
      minIntervalBetweenRunsMs: config.minIntervalBetweenRunsMs,
      maxRunDurationMs: config.maxRunDurationMs,
      timeoutSettlementMs: config.timeoutSettlementMs,
      signal: config.signal,
      lockKey: config.lockKey,
      lockTtlMs: config.lockTtlMs,
      instanceId: config.instanceId,
      requireTransactionalFencing: config.requireTransactionalFencing ?? true,
      log: config.log,
      ...(config.fcmDispatcher ? { fcmDispatcher: config.fcmDispatcher } : {}),
      getSources: async ({ onlyAutomatable }) => {
        const { sources } = await resolvePipelineSources(config.repository, {
          onlyAutomatable,
        });
        return sources;
      },
      ...(config.onAlertsPersisted
        ? {
            onAlertsPersisted: async (createdAlerts, summary) => {
              if (createdAlerts.length > 0) {
                await config.onAlertsPersisted!(
                  freezeReadOnlyAlerts(createdAlerts),
                  buildPersistedAlertsSummary(summary)
                );
              }
            },
          }
        : {}),
    })
  );

  return app;
}

/**
 * Starts the HTTP server with safe timeouts and graceful SIGTERM/SIGINT shutdown for Cloud Run.
 */
export function startCloudRunServer(config: CloudRunServerConfig) {
  const port = config.port ?? Number(process.env.PORT || 8080);
  const shutdownTimeoutMs = config.shutdownTimeoutMs ?? 10_000;
  const logger = config.log ?? ((entry: StructuredLogEntry) => console.log(JSON.stringify(entry)));
  const shutdownController = new AbortController();
  const app = createCloudRunApp({
    ...config,
    signal: shutdownController.signal,
  });

  const server = app.listen(port, '0.0.0.0', () => {
    logger({
      severity: 'INFO',
      event: 'scanner_server_started',
      timestamp: new Date().toISOString(),
      port,
      scheduled: false,
    });
  });

  // Align timeouts with Cloud Run (540s request timeout configured on service)
  server.headersTimeout = 30_000;
  server.requestTimeout = Math.max(30_000, (config.maxRunDurationMs ?? 480_000) + 15_000);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownController.abort(new Error(`EXECUTION_CANCELLED: server received ${signal}`));
    logger({
      severity: 'INFO',
      event: 'scanner_server_shutdown_started',
      timestamp: new Date().toISOString(),
      signal,
    });
    const forceTimer = setTimeout(() => {
      logger({
        severity: 'WARNING',
        event: 'scanner_server_shutdown_forced',
        timestamp: new Date().toISOString(),
        signal,
      });
      process.exit(1);
    }, shutdownTimeoutMs);
    forceTimer.unref?.();

    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return server;
}
