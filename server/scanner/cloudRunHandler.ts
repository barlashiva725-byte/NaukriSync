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

export interface StructuredLogEntry {
  severity: 'INFO' | 'WARNING' | 'ERROR';
  event: string;
  timestamp: string;
  executionId?: string;
  [key: string]: unknown;
}

export interface DiscoveryHandlerConfig {
  repository: ScannerRepository;
  getSources?: (options: { onlyAutomatable: boolean }) => Promise<ScanSourceRecord[]> | ScanSourceRecord[];
  /**
   * Required caller authentication check. Typically verifies the Google OIDC
   * ID token sent by Cloud Scheduler (`Authorization: Bearer <token>`).
   */
  verifyBearerToken?: (token: string) => Promise<boolean> | boolean;
  fetchFn?: typeof fetch;
  /** Optional minimum cooldown between consecutive completed discovery runs (ms). */
  minIntervalBetweenRunsMs?: number;
  /** Optional hard execution timeout guard for a single discovery invocation (ms). */
  maxRunDurationMs?: number;
  /** Optional structured log sink (defaults to JSON stdout). Never receives PII, tokens, or secrets. */
  log?: (entry: StructuredLogEntry) => void;
  onAlertsPersisted?: (createdAlerts: DailyUserAlert[], summary: PipelineSummary) => Promise<void> | void;
  onRunComplete?: (summary: PipelineSummary) => Promise<void> | void;
}

const ALLOWED_REQUEST_KEYS = new Set([
  'enableGeminiExtraction',
  'enablePdfExtraction',
  'onlyAutomatable',
]);

function defaultLog(entry: StructuredLogEntry) {
  console.log(JSON.stringify(entry));
}

function validateDiscoveryRequestBody(raw: unknown):
  | { ok: true; enableGeminiExtraction: boolean; enablePdfExtraction: boolean; onlyAutomatable: boolean }
  | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, enableGeminiExtraction: false, enablePdfExtraction: true, onlyAutomatable: false };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      return { ok: false, error: `Unsupported request field: ${key.slice(0, 40)}.` };
    }
    if (typeof body[key] !== 'boolean') {
      return { ok: false, error: `Field "${key}" must be a boolean.` };
    }
  }
  return {
    ok: true,
    enableGeminiExtraction: body.enableGeminiExtraction === true,
    enablePdfExtraction: body.enablePdfExtraction !== false,
    onlyAutomatable: body.onlyAutomatable === true,
  };
}

export function createHealthHandler(options?: {
  checkReady?: () => Promise<boolean> | boolean;
}) {
  return async (_req: Request, res: Response) => {
    if (options?.checkReady) {
      try {
        const ready = await options.checkReady();
        if (!ready) {
          res.status(503).json({ ok: false, status: 'not_ready' });
          return;
        }
      } catch {
        res.status(503).json({ ok: false, status: 'not_ready' });
        return;
      }
    }
    res.status(200).json({ ok: true, status: 'ready' });
  };
}

export function createDiscoveryHttpHandler(config: DiscoveryHandlerConfig) {
  const logger = config.log ?? defaultLog;
  const minIntervalMs = Math.max(0, config.minIntervalBetweenRunsMs ?? 0);
  const maxRunDurationMs = Math.max(100, config.maxRunDurationMs ?? 480_000);
  let runInProgress = false;
  let lastRunCompletedAtMs = 0;

  return async (req: Request, res: Response) => {
    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Method not allowed. Use POST.' });
      return;
    }

    // Fail closed if caller authentication is not configured
    if (!config.verifyBearerToken) {
      logger({
        severity: 'ERROR',
        event: 'discovery_auth_unconfigured',
        timestamp: new Date().toISOString(),
      });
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
      logger({
        severity: 'WARNING',
        event: 'discovery_auth_missing',
        timestamp: new Date().toISOString(),
      });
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
      logger({
        severity: 'WARNING',
        event: 'discovery_auth_rejected',
        timestamp: new Date().toISOString(),
      });
      res.status(401).json({ ok: false, error: 'Invalid authorization token.' });
      return;
    }

    const parsedBody = validateDiscoveryRequestBody(req.body);
    if (!parsedBody.ok) {
      res.status(400).json({ ok: false, error: parsedBody.error });
      return;
    }

    if (runInProgress) {
      res.status(409).json({ ok: false, error: 'A discovery run is already in progress.' });
      return;
    }

    if (minIntervalMs > 0 && lastRunCompletedAtMs > 0) {
      const elapsed = Date.now() - lastRunCompletedAtMs;
      if (elapsed < minIntervalMs) {
        const retryAfterSec = Math.max(1, Math.ceil((minIntervalMs - elapsed) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        res.status(429).json({
          ok: false,
          error: 'Discovery run requested too soon after previous run.',
          retryAfterSeconds: retryAfterSec,
        });
        return;
      }
    }

    runInProgress = true;
    const invocationStartMs = Date.now();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const sources = config.getSources
        ? await config.getSources({ onlyAutomatable: parsedBody.onlyAutomatable })
        : getOfficialScanSources({ onlyAutomatable: parsedBody.onlyAutomatable });

      const pipelinePromise = runDiscoveryPipeline(sources, config.repository, {
        fetchFn: config.fetchFn,
        enableGeminiExtraction: parsedBody.enableGeminiExtraction,
        enablePdfExtraction: parsedBody.enablePdfExtraction,
        onAlertsSaved: config.onAlertsPersisted,
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error(`EXECUTION_TIMEOUT: exceeded ${maxRunDurationMs}ms`)),
          maxRunDurationMs
        );
      });

      const summary = await Promise.race([pipelinePromise, timeoutPromise]);

      if (config.onRunComplete) {
        await config.onRunComplete(summary);
      }

      lastRunCompletedAtMs = Date.now();

      logger({
        severity: summary.sourcesFailed > 0 ? 'WARNING' : 'INFO',
        event: 'discovery_run_completed',
        timestamp: summary.completedAt,
        executionId: summary.executionId,
        durationMs: summary.durationMs,
        sourcesAttempted: summary.sourcesAttempted,
        sourcesSucceeded: summary.sourcesSucceeded,
        sourcesFailed: summary.sourcesFailed,
        sourcesSkipped: summary.sourcesSkipped,
        fetchesSucceeded: summary.fetchesSucceeded,
        fetchesFailed: summary.fetchesFailed,
        retriesTotal: summary.retriesTotal,
        rateLimitWaits: summary.rateLimitWaits,
        newJobs: summary.newJobs,
        verifiedJobs: summary.verifiedJobs,
        pendingJobs: summary.pendingJobs,
        updatedJobs: summary.updatedJobs,
        duplicatesSkipped: summary.duplicatesSkipped,
        alertsCreated: summary.alertsCreated,
        errorClassifications: summary.errorClassifications,
      });

      res.status(200).json({
        ok: true,
        executionId: summary.executionId,
        startedAt: summary.startedAt,
        completedAt: summary.completedAt,
        durationMs: summary.durationMs,
        sourcesProcessed: summary.runs.length,
        sourcesAttempted: summary.sourcesAttempted,
        sourcesSucceeded: summary.sourcesSucceeded,
        sourcesFailed: summary.sourcesFailed,
        sourcesSkipped: summary.sourcesSkipped,
        skippedSourceReasons: summary.skippedSourceReasons,
        fetchesSucceeded: summary.fetchesSucceeded,
        fetchesFailed: summary.fetchesFailed,
        extractionsAttempted: summary.extractionsAttempted,
        extractionsSucceeded: summary.extractionsSucceeded,
        extractionsFailed: summary.extractionsFailed,
        retriesTotal: summary.retriesTotal,
        rateLimitWaits: summary.rateLimitWaits,
        errorClassifications: summary.errorClassifications,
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
    } catch (err) {
      const isTimeout = err instanceof Error && err.message.startsWith('EXECUTION_TIMEOUT:');
      logger({
        severity: 'ERROR',
        event: isTimeout ? 'discovery_run_timeout' : 'discovery_run_failed',
        timestamp: new Date().toISOString(),
        durationMs: Math.max(0, Date.now() - invocationStartMs),
        errorClass: isTimeout ? 'timeout' : 'internal_error',
      });
      res.status(isTimeout ? 504 : 500).json({
        ok: false,
        error: isTimeout
          ? 'Discovery run exceeded execution time limit.'
          : 'Discovery run failed unexpectedly.',
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      runInProgress = false;
    }
  };
}
