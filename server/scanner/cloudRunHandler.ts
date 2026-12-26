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

import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import {
  SCANNER_CONFIG,
  type DailyUserAlert,
  type ScannerRepository,
  type ScanSourceRecord,
} from './scannerConfig';
import { getOfficialScanSources } from './sourceRegistry';
import { redactSensitiveText } from './retryPolicy';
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
  /** Optional distributed lock key (defaults to SCANNER_CONFIG.automation.defaultLockKey). */
  lockKey?: string;
  /** Optional distributed lock lease TTL in ms (defaults to SCANNER_CONFIG.automation.defaultLockTtlMs). */
  lockTtlMs?: number;
  /** Optional instance identifier included in lock ownerId for debugging multi-instance contention. */
  instanceId?: string;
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
  const lockKey = config.lockKey?.trim() || SCANNER_CONFIG.automation.defaultLockKey;
  const lockTtlMs = Math.max(
    1_000,
    Math.min(config.lockTtlMs ?? SCANNER_CONFIG.automation.defaultLockTtlMs, 3_600_000)
  );
  const instanceId = (config.instanceId?.trim() || `inst-${randomUUID().slice(0, 8)}`).slice(0, 48);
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

    const invocationStartMs = Date.now();
    const startedAtIso = new Date(invocationStartMs).toISOString();
    const executionId = `exec-${invocationStartMs.toString(36)}-${randomUUID().slice(0, 8)}`;
    const lockOwnerId = `${instanceId}:${executionId}`;
    let distributedLockAcquired = false;

    if (config.repository.acquireExecutionLock) {
      try {
        const lockResult = await config.repository.acquireExecutionLock(
          lockKey,
          lockOwnerId,
          lockTtlMs,
          new Date(invocationStartMs)
        );
        if (!lockResult.acquired) {
          logger({
            severity: 'WARNING',
            event: 'discovery_lock_contention',
            timestamp: new Date().toISOString(),
            executionId,
            lockKey,
            existingExpiresAt: lockResult.existingExpiresAt,
          });
          res.status(409).json({
            ok: false,
            error: 'A discovery run is already in progress on another worker.',
          });
          return;
        }
        distributedLockAcquired = true;
        if (lockResult.recoveredExpiredLock) {
          logger({
            severity: 'WARNING',
            event: 'discovery_expired_lock_recovered',
            timestamp: new Date().toISOString(),
            executionId,
            lockKey,
          });
        }
      } catch {
        logger({
          severity: 'ERROR',
          event: 'discovery_lock_acquire_error',
          timestamp: new Date().toISOString(),
          executionId,
          lockKey,
        });
        res.status(503).json({
          ok: false,
          error: 'Unable to coordinate discovery execution lock.',
        });
        return;
      }
    }

    runInProgress = true;
    const abortController = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let renewHandle: ReturnType<typeof setInterval> | undefined;
    let pipelinePersistedSummary = false;
    let totalSourcesCount = 0;

    if (distributedLockAcquired && config.repository.renewExecutionLock) {
      const renewIntervalMs = Math.max(500, Math.floor(lockTtlMs / 3));
      renewHandle = setInterval(() => {
        void config.repository.renewExecutionLock?.(lockKey, lockOwnerId, lockTtlMs, new Date()).catch(() => {});
      }, renewIntervalMs);
      renewHandle.unref?.();
    }

    try {
      const sources = config.getSources
        ? await config.getSources({ onlyAutomatable: parsedBody.onlyAutomatable })
        : getOfficialScanSources({ onlyAutomatable: parsedBody.onlyAutomatable });
      totalSourcesCount = sources.length;

      timeoutHandle = setTimeout(() => {
        abortController.abort(new Error(`EXECUTION_TIMEOUT: exceeded ${maxRunDurationMs}ms`));
      }, maxRunDurationMs);
      timeoutHandle.unref?.();

      const pipelinePromise = runDiscoveryPipeline(sources, config.repository, {
        fetchFn: config.fetchFn,
        enableGeminiExtraction: parsedBody.enableGeminiExtraction,
        enablePdfExtraction: parsedBody.enablePdfExtraction,
        executionId,
        trigger: 'scheduled_http',
        lockOwnerId,
        signal: abortController.signal,
        onAlertsSaved: config.onAlertsPersisted,
      });
      // Prevent Node unhandledRejection if timeout wins Promise.race before pipeline settles
      pipelinePromise.catch(() => {});

      let onAbortReject: (() => void) | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        onAbortReject = () => {
          reject(
            abortController.signal.reason instanceof Error
              ? abortController.signal.reason
              : new Error(`EXECUTION_TIMEOUT: exceeded ${maxRunDurationMs}ms`)
          );
        };
        abortController.signal.addEventListener('abort', onAbortReject, { once: true });
      });

      const summary = await Promise.race([pipelinePromise, timeoutPromise]).finally(() => {
        if (onAbortReject) abortController.signal.removeEventListener('abort', onAbortReject);
      });
      pipelinePersistedSummary = true;

      if (config.onRunComplete) {
        await config.onRunComplete(summary);
      }

      lastRunCompletedAtMs = Date.now();

      logger({
        severity: summary.sourcesFailed > 0 || summary.cancelled ? 'WARNING' : 'INFO',
        event: summary.cancelled ? 'discovery_run_cancelled' : 'discovery_run_completed',
        timestamp: summary.completedAt,
        executionId: summary.executionId,
        status: summary.status,
        durationMs: summary.durationMs,
        sourcesAttempted: summary.sourcesAttempted,
        sourcesSucceeded: summary.sourcesSucceeded,
        sourcesFailed: summary.sourcesFailed,
        sourcesSkipped: summary.sourcesSkipped,
        deferredUrlsCount: summary.deferredUrlsCount,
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
        schedulerActive: false,
        autoPublishAllowed: false,
      });

      res.status(200).json({
        ok: true,
        executionId: summary.executionId,
        status: summary.status,
        cancelled: summary.cancelled,
        startedAt: summary.startedAt,
        completedAt: summary.completedAt,
        durationMs: summary.durationMs,
        sourcesProcessed: summary.runs.length,
        sourcesAttempted: summary.sourcesAttempted,
        sourcesSucceeded: summary.sourcesSucceeded,
        sourcesFailed: summary.sourcesFailed,
        sourcesSkipped: summary.sourcesSkipped,
        deferredUrlsCount: summary.deferredUrlsCount,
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
        schedulerActive: false,
        autoPublishAllowed: false,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unexpected discovery failure';
      const isTimeout = errMsg.startsWith('EXECUTION_TIMEOUT:') || errMsg.includes('EXECUTION_CANCELLED:');
      if (!abortController.signal.aborted) {
        abortController.abort(err instanceof Error ? err : new Error(errMsg));
      }

      const completedAtIso = new Date().toISOString();
      const durationMs = Math.max(0, Date.now() - invocationStartMs);
      if (!pipelinePersistedSummary && config.repository.saveExecutionSummary) {
        try {
          await config.repository.saveExecutionSummary({
            executionId,
            trigger: 'scheduled_http',
            startedAt: startedAtIso,
            completedAt: completedAtIso,
            durationMs,
            status: isTimeout ? 'cancelled' : 'failed',
            sourcesTotal: totalSourcesCount,
            sourcesAttempted: 0,
            sourcesSucceeded: 0,
            sourcesFailed: isTimeout ? 0 : 1,
            sourcesSkipped: 0,
            deferredUrlsCount: 0,
            newJobs: 0,
            verifiedJobs: 0,
            pendingJobs: 0,
            updatedJobs: 0,
            duplicatesSkipped: 0,
            retriesTotal: 0,
            errorCategories: { [isTimeout ? 'timeout' : 'internal_error']: 1 },
            lastErrorSummary: redactSensitiveText(errMsg, 240),
            lockOwnerId,
            schedulerActive: false,
            autoPublishAllowed: false,
          });
        } catch {
          // Do not mask primary error response if summary persistence fails
        }
      }

      logger({
        severity: 'ERROR',
        event: isTimeout ? 'discovery_run_timeout' : 'discovery_run_failed',
        timestamp: completedAtIso,
        executionId,
        durationMs,
        errorClass: isTimeout ? 'timeout' : 'internal_error',
      });
      res.status(isTimeout ? 504 : 500).json({
        ok: false,
        executionId,
        error: isTimeout
          ? 'Discovery run exceeded execution time limit.'
          : 'Discovery run failed unexpectedly.',
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (renewHandle) clearInterval(renewHandle);
      if (distributedLockAcquired && config.repository.releaseExecutionLock) {
        try {
          await config.repository.releaseExecutionLock(lockKey, lockOwnerId);
        } catch {
          logger({
            severity: 'WARNING',
            event: 'discovery_lock_release_error',
            timestamp: new Date().toISOString(),
            executionId,
            lockKey,
          });
        }
      }
      runInProgress = false;
    }
  };
}
