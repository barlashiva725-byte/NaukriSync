/**
 * Storage-Agnostic HTTP Entry Point for Cloud Run / Cloud Functions v2
 *
 * NOT mounted on the Vite dev server and NOT deployed against the Starter Tier
 * project. Wire this handler in your upgraded Google Cloud Run / Cloud Functions
 * service with:
 *   - A real `FirestoreAdminRepository` (see `server/scanner/DEPLOYMENT.md`)
 *   - A real OIDC bearer token verifier restricting calls to Cloud Scheduler's
 *     invoker service account (fail-closed: returns 503 if verifier is unset,
 *     401 if token is missing/invalid).
 *
 * Zero `firebase-admin` imports live in this module.
 */

import type { Request, Response } from 'express';
import type { DailyUserAlert, ScannerRepository, ScanSourceRecord } from './scannerConfig';
import { getOfficialScanSources } from './sourceRegistry';
import { runDiscoveryPipeline, type PipelineSummary } from './scannerService';

export interface DiscoveryHandlerConfig {
  repository: ScannerRepository;
  getSources?: (options: { onlyAutomatable: boolean }) => Promise<ScanSourceRecord[]> | ScanSourceRecord[];
  /**
   * Required caller authentication check. Typically verifies the Google OIDC
   * ID token sent by Cloud Scheduler (`Authorization: Bearer <token>`).
   */
  verifyBearerToken?: (token: string) => Promise<boolean> | boolean;
  fetchFn?: typeof fetch;
  onAlertsPersisted?: (createdAlerts: DailyUserAlert[], summary: PipelineSummary) => Promise<void> | void;
  onRunComplete?: (summary: PipelineSummary) => Promise<void> | void;
}

export function createHealthHandler() {
  return (_req: Request, res: Response) => {
    res.status(200).json({ ok: true, status: 'ready' });
  };
}

export function createDiscoveryHttpHandler(config: DiscoveryHandlerConfig) {
  let runInProgress = false;

  return async (req: Request, res: Response) => {
    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
      return;
    }

    // Fail closed if caller authentication is not configured
    if (!config.verifyBearerToken) {
      res.status(503).json({
        ok: false,
        error: 'Discovery endpoint authentication verifier is not configured.',
      });
      return;
    }

    const authHeader = req.headers.authorization;
    const token =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : '';

    if (!token) {
      res.status(401).json({ ok: false, error: 'Missing bearer authorization token.' });
      return;
    }

    let authorized = false;
    try {
      authorized = Boolean(await config.verifyBearerToken(token));
    } catch {
      authorized = false;
    }
    if (!authorized) {
      res.status(401).json({ ok: false, error: 'Invalid authorization token.' });
      return;
    }

    if (runInProgress) {
      res.status(409).json({ ok: false, error: 'A discovery run is already in progress.' });
      return;
    }

    runInProgress = true;
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const enableGeminiExtraction = body.enableGeminiExtraction === true;
      const enablePdfExtraction = body.enablePdfExtraction !== false;
      const onlyAutomatable = body.onlyAutomatable === true;

      const sources = config.getSources
        ? await config.getSources({ onlyAutomatable })
        : getOfficialScanSources({ onlyAutomatable });

      const summary = await runDiscoveryPipeline(sources, config.repository, {
        fetchFn: config.fetchFn,
        enableGeminiExtraction,
        enablePdfExtraction,
        onAlertsSaved: config.onAlertsPersisted,
      });

      if (config.onRunComplete) {
        await config.onRunComplete(summary);
      }

      res.status(200).json({
        ok: true,
        startedAt: summary.startedAt,
        completedAt: summary.completedAt,
        sourcesProcessed: summary.runs.length,
        newJobs: summary.newJobs,
        verifiedJobs: summary.verifiedJobs,
        pendingJobs: summary.pendingJobs,
        updatedJobs: summary.updatedJobs,
        duplicatesSkipped: summary.duplicatesSkipped,
        expiredCount: summary.expiredCount,
        blockedSources: summary.blockedSources,
        alertsCreated: summary.alertsCreated,
        pdfStats: summary.pdfStats,
      });
    } catch {
      res.status(500).json({ ok: false, error: 'Discovery run failed unexpectedly.' });
    } finally {
      runInProgress = false;
    }
  };
}
