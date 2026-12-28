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

export interface CloudRunServerConfig {
  repository: ScannerRepository;
  verifyBearerToken?: (token: string) => Promise<boolean> | boolean;
  fcmDispatcher?: FcmNotificationDispatcher;
  onAlertsPersisted?: (
    createdAlerts: DailyUserAlert[],
    summary: PipelineSummary,
    dispatcher: FcmNotificationDispatcher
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
      getSources: async ({ onlyAutomatable }) => {
        const { sources } = await resolvePipelineSources(config.repository, {
          onlyAutomatable,
        });
        return sources;
      },
      onAlertsPersisted: async (createdAlerts, summary) => {
        if (config.fcmDispatcher && createdAlerts.length > 0) {
          if (config.onAlertsPersisted) {
            await config.onAlertsPersisted(createdAlerts, summary, config.fcmDispatcher);
          } else {
            await config.fcmDispatcher.dispatchAlerts(createdAlerts);
          }
        }
      },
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
