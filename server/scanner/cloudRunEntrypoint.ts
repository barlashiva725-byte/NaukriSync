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
import { createDiscoveryHttpHandler, createHealthHandler } from './cloudRunHandler';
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
}

export function createCloudRunApp(config: CloudRunServerConfig): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/healthz', createHealthHandler());

  app.post(
    '/internal/run-discovery',
    createDiscoveryHttpHandler({
      repository: config.repository,
      verifyBearerToken: config.verifyBearerToken,
      fetchFn: config.fetchFn,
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
 * Starts the HTTP server with graceful SIGTERM shutdown for Cloud Run.
 */
export function startCloudRunServer(config: CloudRunServerConfig) {
  const port = config.port ?? Number(process.env.PORT || 8080);
  const app = createCloudRunApp(config);

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Scanner HTTP service listening on port ${port} (not live-scheduled until Cloud Scheduler is created).`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}; shutting down gracefully.`);
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return server;
}
