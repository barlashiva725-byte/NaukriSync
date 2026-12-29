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
import { classifyScannerError } from './networkGuard';
import { redactSensitiveText } from './retryPolicy';
import type { FcmNotificationDispatcher } from './fcmDelivery';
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
  /** Optional bounded wait after timeout for the in-flight pipeline to settle before deciding whether to release the lock. */
  timeoutSettlementMs?: number;
  /** Optional external shutdown signal (e.g., SIGTERM/SIGINT from server entrypoint). */
  signal?: AbortSignal;
  /** Optional distributed lock key (defaults to SCANNER_CONFIG.automation.defaultLockKey). */
  lockKey?: string;
  /** Optional distributed lock lease TTL in ms (defaults to SCANNER_CONFIG.automation.defaultLockTtlMs; must be >= maxRunDurationMs). */
  lockTtlMs?: number;
  /** Optional instance identifier included in lock ownerId for debugging multi-instance contention. */
  instanceId?: string;
  /** When true, fails closed with HTTP 503 if repository lacks `withExecutionFence`. */
  requireTransactionalFencing?: boolean;
  /** Optional structured log sink (defaults to JSON stdout). Never receives PII, tokens, or secrets. */
  log?: (entry: StructuredLogEntry) => void;
  /** Optional FCM dispatcher routed directly through runDiscoveryPipeline with fencing, cancellation, and ledger persistence. */
  fcmDispatcher?: FcmNotificationDispatcher;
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

function isFenceViolationError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('EXECUTION_CANCELLED: fencing check failed');
}

function createFencedRepositoryProxy(
  repo: ScannerRepository,
  assertOwnership: () => void,
  onFenceViolation?: () => void
): ScannerRepository {
  const base = repo as ScannerRepository & {
    saveUserAlertsWithCreated?: (
      alerts: DailyUserAlert[]
    ) => Promise<{ savedCount: number; createdAlerts: DailyUserAlert[] }>;
  };

  const guardMutation = async <T>(fn: () => Promise<T>): Promise<T> => {
    assertOwnership();
    try {
      return await fn();
    } catch (err) {
      if (isFenceViolationError(err)) {
        onFenceViolation?.();
      }
      throw err;
    }
  };

  return {
    ...(repo.listActiveSources ? { listActiveSources: () => repo.listActiveSources!() } : {}),
    listExistingJobs: () => repo.listExistingJobs(),
    listKnownContentHashes: () => repo.listKnownContentHashes(),
    upsertJob: (job, contentHash) => guardMutation(() => repo.upsertJob(job, contentHash)),
    recordScanRun: (run) => guardMutation(() => repo.recordScanRun(run)),
    ...(repo.listAmendments ? { listAmendments: () => repo.listAmendments!() } : {}),
    ...(repo.saveAmendment
      ? { saveAmendment: (record) => guardMutation(() => repo.saveAmendment!(record)) }
      : {}),
    ...(repo.listOriginalSnapshots ? { listOriginalSnapshots: () => repo.listOriginalSnapshots!() } : {}),
    ...(repo.saveOriginalSnapshot
      ? { saveOriginalSnapshot: (snapshot) => guardMutation(() => repo.saveOriginalSnapshot!(snapshot)) }
      : {}),
    ...(repo.listRegisteredUsers ? { listRegisteredUsers: () => repo.listRegisteredUsers!() } : {}),
    ...(repo.saveUserAlerts
      ? { saveUserAlerts: (alerts) => guardMutation(() => repo.saveUserAlerts!(alerts)) }
      : {}),
    ...(typeof base.saveUserAlertsWithCreated === 'function'
      ? {
          saveUserAlertsWithCreated: (alerts: DailyUserAlert[]) =>
            guardMutation(() => base.saveUserAlertsWithCreated!(alerts)),
        }
      : {}),
    ...(repo.recordAlertDeliveryStatus
      ? {
          recordAlertDeliveryStatus: (userId, alertId, update) =>
            guardMutation(() => repo.recordAlertDeliveryStatus!(userId, alertId, update)),
        }
      : {}),
    ...(repo.recordNotificationLedgerStatus
      ? {
          recordNotificationLedgerStatus: (userId, alertId, update) =>
            guardMutation(() => repo.recordNotificationLedgerStatus!(userId, alertId, update)),
        }
      : {}),
    ...(repo.listNotificationLedgerEntries
      ? {
          listNotificationLedgerEntries: (userId, maxItems) =>
            repo.listNotificationLedgerEntries!(userId, maxItems),
        }
      : {}),
    ...(repo.cleanupNotificationLedger
      ? {
          cleanupNotificationLedger: (now, maxDeletes) =>
            guardMutation(() => repo.cleanupNotificationLedger!(now, maxDeletes)),
        }
      : {}),
    ...(repo.listUserFcmTokens
      ? {
          listUserFcmTokens: (userId) => repo.listUserFcmTokens!(userId),
        }
      : {}),
    ...(repo.deleteStaleFcmTokens
      ? {
          deleteStaleFcmTokens: (userId, tokenIds) =>
            guardMutation(() => repo.deleteStaleFcmTokens!(userId, tokenIds)),
        }
      : {}),
    ...(repo.listDeferredDetailUrls ? { listDeferredDetailUrls: (sourceId) => repo.listDeferredDetailUrls!(sourceId) } : {}),
    ...(repo.saveDeferredDetailUrls
      ? {
          saveDeferredDetailUrls: (sourceId, urls) =>
            guardMutation(() => repo.saveDeferredDetailUrls!(sourceId, urls)),
        }
      : {}),
    ...(repo.listDeferredDetailEntries
      ? { listDeferredDetailEntries: (sourceId) => repo.listDeferredDetailEntries!(sourceId) }
      : {}),
    ...(repo.saveDeferredDetailEntries
      ? {
          saveDeferredDetailEntries: (sourceId, entries) =>
            guardMutation(() => repo.saveDeferredDetailEntries!(sourceId, entries)),
        }
      : {}),
    ...(repo.updateDeferredDetailEntries
      ? {
          updateDeferredDetailEntries: (sourceId, updater) =>
            guardMutation(() => repo.updateDeferredDetailEntries!(sourceId, updater)),
        }
      : {}),
    ...(repo.recordExecutionCompleted
      ? {
          recordExecutionCompleted: (key, completedAtMs, execId) =>
            guardMutation(() => repo.recordExecutionCompleted!(key, completedAtMs, execId)),
        }
      : {}),
    // Allow summary persistence for this run's unique executionId even after lock loss so audit history is kept
    ...(repo.saveExecutionSummary
      ? { saveExecutionSummary: (record) => repo.saveExecutionSummary!(record) }
      : {}),
    ...(repo.listExecutionSummaries ? { listExecutionSummaries: (limit) => repo.listExecutionSummaries!(limit) } : {}),
    ...(repo.getSourceHealth ? { getSourceHealth: (sourceId) => repo.getSourceHealth!(sourceId) } : {}),
    ...(repo.saveSourceHealth
      ? { saveSourceHealth: (snapshot) => guardMutation(() => repo.saveSourceHealth!(snapshot)) }
      : {}),
    ...(repo.listSourceHealth ? { listSourceHealth: () => repo.listSourceHealth!() } : {}),
  } as ScannerRepository;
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
  const timeoutSettlementMs = Math.max(
    0,
    config.timeoutSettlementMs ?? SCANNER_CONFIG.automation.defaultTimeoutSettlementMs
  );
  const lockKey = config.lockKey?.trim() || SCANNER_CONFIG.automation.defaultLockKey;
  const requestedLockTtlMs = config.lockTtlMs ?? SCANNER_CONFIG.automation.defaultLockTtlMs;
  if (requestedLockTtlMs < maxRunDurationMs) {
    throw new Error(
      `INVALID_LOCK_CONFIG: lockTtlMs (${requestedLockTtlMs}) must be >= maxRunDurationMs (${maxRunDurationMs}).`
    );
  }
  const lockTtlMs = Math.max(1_000, Math.min(requestedLockTtlMs, 3_600_000));
  if (lockTtlMs < maxRunDurationMs) {
    throw new Error(
      `INVALID_LOCK_CONFIG: lockTtlMs (${lockTtlMs}) must be >= maxRunDurationMs (${maxRunDurationMs}).`
    );
  }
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

    // Fail closed if distributed execution lock methods are not implemented on the repository
    if (
      typeof config.repository.acquireExecutionLock !== 'function' ||
      typeof config.repository.renewExecutionLock !== 'function' ||
      typeof config.repository.releaseExecutionLock !== 'function'
    ) {
      logger({
        severity: 'ERROR',
        event: 'discovery_lock_unconfigured',
        timestamp: new Date().toISOString(),
        lockKey,
      });
      res.status(503).json({
        ok: false,
        error: 'Distributed execution lock repository methods are required.',
      });
      return;
    }

    if (typeof config.repository.withExecutionFence !== 'function') {
      if (config.requireTransactionalFencing) {
        logger({
          severity: 'ERROR',
          event: 'discovery_tx_fencing_unconfigured',
          timestamp: new Date().toISOString(),
          lockKey,
        });
        res.status(503).json({
          ok: false,
          error: 'Repository transactional fencing (withExecutionFence) is required.',
        });
        return;
      }
      logger({
        severity: 'WARNING',
        event: 'discovery_tx_fencing_unavailable',
        timestamp: new Date().toISOString(),
        lockKey,
      });
    }

    if (runInProgress) {
      res.status(409).json({ ok: false, error: 'A discovery run is already in progress.' });
      return;
    }

    const invocationStartMs = Date.now();
    const startedAtIso = new Date(invocationStartMs).toISOString();
    const executionId = `exec-${invocationStartMs.toString(36)}-${randomUUID().slice(0, 8)}`;
    const lockOwnerId = `${instanceId}:${executionId}`;
    let distributedLockAcquired = false;
    let fencingToken: number | undefined;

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
      fencingToken = lockResult.fencingToken ?? lockResult.lock?.fencingToken;
      if (typeof fencingToken !== 'number' || !Number.isInteger(fencingToken) || fencingToken < 1) {
        logger({
          severity: 'ERROR',
          event: 'discovery_lock_invalid_token',
          timestamp: new Date().toISOString(),
          executionId,
          lockKey,
        });
        try {
          await config.repository.releaseExecutionLock(lockKey, lockOwnerId);
        } catch {
          // Best-effort cleanup after invalid token response
        }
        distributedLockAcquired = false;
        res.status(503).json({
          ok: false,
          error: 'Distributed lock returned an invalid fencing token.',
        });
        return;
      }
      if (lockResult.recoveredExpiredLock) {
        logger({
          severity: 'WARNING',
          event: 'discovery_expired_lock_recovered',
          timestamp: new Date().toISOString(),
          executionId,
          lockKey,
          fencingToken,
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

    runInProgress = true;
    const abortController = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let renewHandle: ReturnType<typeof setInterval> | undefined;
    let renewInFlight = false;
    let lockLost = false;
    let lockReleaseDeferred = false;
    let pipelineSettled = true;
    let pipelinePersistedSummary = false;
    let totalSourcesCount = 0;
    let latestProgress: Partial<import('./scannerConfig').ScanExecutionSummaryRecord> = {};

    const onExternalAbort = () => {
      if (!abortController.signal.aborted) {
        abortController.abort(
          config.signal?.reason instanceof Error
            ? config.signal.reason
            : new Error('EXECUTION_CANCELLED: external shutdown signal received')
        );
      }
    };
    if (config.signal) {
      if (config.signal.aborted) {
        onExternalAbort();
      } else {
        config.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const assertOwnership = () => {
      if (lockLost) {
        throw new Error('EXECUTION_CANCELLED: distributed lock ownership lost');
      }
    };

    const onFenceViolation = () => {
      if (!lockLost) {
        lockLost = true;
        if (renewHandle) clearInterval(renewHandle);
        logger({
          severity: 'ERROR',
          event: 'discovery_fence_violation',
          timestamp: new Date().toISOString(),
          executionId,
          lockKey,
          fencingToken,
        });
      }
      if (!abortController.signal.aborted) {
        abortController.abort(new Error('EXECUTION_CANCELLED: transactional fencing validation failed'));
      }
    };

    const txFencedRepo =
      typeof config.repository.withExecutionFence === 'function' && fencingToken !== undefined
        ? config.repository.withExecutionFence({ lockKey, ownerId: lockOwnerId, fencingToken })
        : config.repository;

    try {
      // Cross-instance persistent cooldown check (serialized inside lock)
      if (minIntervalMs > 0) {
        let lastCompletedMs = lastRunCompletedAtMs;
        if (config.repository.getExecutionState) {
          const state = await config.repository.getExecutionState(lockKey);
          if (state && typeof state.lastCompletedAtMs === 'number') {
            lastCompletedMs = Math.max(lastCompletedMs, state.lastCompletedAtMs);
          }
        }
        if (lastCompletedMs > 0) {
          const elapsed = Date.now() - lastCompletedMs;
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
      }

      const renewIntervalMs = Math.max(250, Math.floor(lockTtlMs / 3));
      renewHandle = setInterval(() => {
        if (lockLost || renewInFlight || abortController.signal.aborted) return;
        renewInFlight = true;
        void config.repository
          .renewExecutionLock!(lockKey, lockOwnerId, lockTtlMs, new Date(), fencingToken)
          .then((renewed) => {
            if (!renewed) {
              lockLost = true;
              if (renewHandle) clearInterval(renewHandle);
              logger({
                severity: 'ERROR',
                event: 'discovery_lock_lost',
                timestamp: new Date().toISOString(),
                executionId,
                lockKey,
                fencingToken,
              });
              if (!abortController.signal.aborted) {
                abortController.abort(new Error('EXECUTION_CANCELLED: lock ownership lost during renewal'));
              }
            }
          })
          .catch((renewErr) => {
            lockLost = true;
            if (renewHandle) clearInterval(renewHandle);
            logger({
              severity: 'ERROR',
              event: 'discovery_lock_renewal_failed',
              timestamp: new Date().toISOString(),
              executionId,
              lockKey,
              fencingToken,
              error: redactSensitiveText(
                renewErr instanceof Error ? renewErr.message : 'renewal error',
                160
              ),
            });
            if (!abortController.signal.aborted) {
              abortController.abort(new Error('EXECUTION_CANCELLED: lock renewal failed'));
            }
          })
          .finally(() => {
            renewInFlight = false;
          });
      }, renewIntervalMs);
      renewHandle.unref?.();

      const sources = config.getSources
        ? await config.getSources({ onlyAutomatable: parsedBody.onlyAutomatable })
        : getOfficialScanSources({ onlyAutomatable: parsedBody.onlyAutomatable });
      totalSourcesCount = sources.length;

      timeoutHandle = setTimeout(() => {
        if (!abortController.signal.aborted) {
          abortController.abort(new Error(`EXECUTION_TIMEOUT: exceeded ${maxRunDurationMs}ms`));
        }
      }, maxRunDurationMs);
      timeoutHandle.unref?.();

      const fencedRepo = createFencedRepositoryProxy(txFencedRepo, assertOwnership, onFenceViolation);

      pipelineSettled = false;
      const pipelinePromise = runDiscoveryPipeline(sources, fencedRepo, {
        fetchFn: config.fetchFn,
        enableGeminiExtraction: parsedBody.enableGeminiExtraction,
        enablePdfExtraction: parsedBody.enablePdfExtraction,
        executionId,
        trigger: 'scheduled_http',
        lockOwnerId,
        fencingToken,
        assertOwnership,
        onProgress: (partial) => {
          latestProgress = { ...latestProgress, ...partial };
        },
        signal: abortController.signal,
        ...(config.fcmDispatcher ? { fcmDispatcher: config.fcmDispatcher } : {}),
        onAlertsSaved: async (alerts, runSummary) => {
          if (!lockLost && !abortController.signal.aborted && !runSummary.cancelled && config.onAlertsPersisted) {
            assertOwnership();
            await config.onAlertsPersisted(alerts, runSummary);
          }
        },
      });
      pipelinePromise
        .finally(() => {
          pipelineSettled = true;
        })
        // Prevent Node unhandledRejection from the derived finally() promise when pipeline rejects
        .catch(() => {});

      let onAbortReject: (() => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        onAbortReject = () => {
          reject(
            abortController.signal.reason instanceof Error
              ? abortController.signal.reason
              : new Error(`EXECUTION_TIMEOUT: exceeded ${maxRunDurationMs}ms`)
          );
        };
        if (abortController.signal.aborted) {
          onAbortReject();
        } else {
          abortController.signal.addEventListener('abort', onAbortReject, { once: true });
        }
      });

      let summary: PipelineSummary;
      try {
        summary = await Promise.race([pipelinePromise, abortPromise]).finally(() => {
          if (onAbortReject) abortController.signal.removeEventListener('abort', onAbortReject);
        });
      } catch (raceErr) {
        // Bounded grace period so we only release the lock once the pipeline has truly stopped mutating state
        if (!pipelineSettled && timeoutSettlementMs > 0) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            pipelinePromise.then(
              () => undefined,
              () => undefined
            ),
            new Promise<void>((resolve) => {
              settleTimer = setTimeout(resolve, timeoutSettlementMs);
              settleTimer.unref?.();
            }),
          ]).finally(() => {
            if (settleTimer) clearTimeout(settleTimer);
          });
        }
        throw raceErr;
      }

      if (!summary.summaryPersistenceFailed) {
        pipelinePersistedSummary = true;
      }

      if (lockLost) {
        const lostMsg = 'Discovery run lost distributed lock ownership before completion.';
        logger({
          severity: 'ERROR',
          event: 'discovery_run_lock_lost',
          timestamp: new Date().toISOString(),
          executionId: summary.executionId,
          lockKey,
          fencingToken,
        });
        res.status(409).json({
          ok: false,
          executionId: summary.executionId,
          status: 'cancelled',
          cancelled: true,
          lockLost: true,
          ...(summary.summaryPersistenceFailed ? { summaryPersistenceFailed: true } : {}),
          error: lostMsg,
        });
        return;
      }

      if (!summary.cancelled && config.onRunComplete) {
        await config.onRunComplete(summary);
      }

      // Only record cooldown for success or partial runs so failed/cancelled runs never block recovery
      if (summary.status === 'success' || summary.status === 'partial') {
        const completedAtMs = Date.now();
        lastRunCompletedAtMs = completedAtMs;
        if (fencedRepo.recordExecutionCompleted) {
          await fencedRepo.recordExecutionCompleted(lockKey, completedAtMs, summary.executionId);
        }
      }

      logger({
        severity:
          summary.sourcesFailed > 0 ||
          summary.cancelled ||
          summary.healthPersistenceFailed ||
          summary.summaryPersistenceFailed ||
          summary.deliveryLedgerPersistenceFailed
            ? 'WARNING'
            : 'INFO',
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
        deferredQueueTruncatedCount: summary.deferredQueueTruncatedCount,
        healthPersistenceFailed: summary.healthPersistenceFailed,
        summaryPersistenceFailed: summary.summaryPersistenceFailed,
        deliveryLedgerPersistenceFailed: summary.deliveryLedgerPersistenceFailed,
        deliveryPersistenceFailures: summary.deliveryPersistenceFailures,
        ledgerRecordsWritten: summary.ledgerRecordsWritten,
        digestsRecorded: summary.digestsRecorded,
        digestsSkippedDuplicate: summary.digestsSkippedDuplicate,
        usersProcessed: summary.usersProcessed,
        fencingToken,
        lockLost,
        fetchesSucceeded: summary.fetchesSucceeded,
        fetchesFailed: summary.fetchesFailed,
        retriesTotal: summary.retriesTotal,
        rateLimitWaits: summary.rateLimitWaits,
        newJobs: summary.newJobs,
        verifiedJobs: summary.verifiedJobs,
        pendingJobs: summary.pendingJobs,
        rejectedJobs: summary.rejectedJobs,
        updatedJobs: summary.updatedJobs,
        duplicatesSkipped: summary.duplicatesSkipped,
        alertsCreated: summary.alertsCreated,
        ...(summary.fcmReport
          ? {
              fcmDeliveredCount: summary.fcmReport.deliveredCount,
              fcmFailedCount: summary.fcmReport.failedCount,
              fcmSkippedDuplicates: summary.fcmReport.skippedDuplicates,
            }
          : {}),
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
        deferredQueueTruncatedCount: summary.deferredQueueTruncatedCount,
        healthPersistenceFailed: summary.healthPersistenceFailed,
        summaryPersistenceFailed: summary.summaryPersistenceFailed,
        deliveryLedgerPersistenceFailed: summary.deliveryLedgerPersistenceFailed,
        deliveryPersistenceFailures: summary.deliveryPersistenceFailures,
        ledgerRecordsWritten: summary.ledgerRecordsWritten,
        digestsRecorded: summary.digestsRecorded,
        digestsSkippedDuplicate: summary.digestsSkippedDuplicate,
        usersProcessed: summary.usersProcessed,
        fencingToken,
        lockLost,
        lockReleaseDeferred,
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
        rejectedJobs: summary.rejectedJobs,
        updatedJobs: summary.updatedJobs,
        duplicatesSkipped: summary.duplicatesSkipped,
        expiredCount: summary.expiredCount,
        blockedSources: summary.blockedSources,
        alertsCreated: summary.alertsCreated,
        ...(summary.fcmReport
          ? {
              fcmDeliveredCount: summary.fcmReport.deliveredCount,
              fcmFailedCount: summary.fcmReport.failedCount,
              fcmSkippedDuplicates: summary.fcmReport.skippedDuplicates,
            }
          : {}),
        pdfStats: summary.pdfStats,
        schedulerActive: false,
        autoPublishAllowed: false,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unexpected discovery failure';
      const isTimeoutOrCancel =
        errMsg.startsWith('EXECUTION_TIMEOUT:') ||
        errMsg.includes('EXECUTION_CANCELLED:') ||
        lockLost;
      const isTimeout = errMsg.startsWith('EXECUTION_TIMEOUT:');
      if (!abortController.signal.aborted) {
        abortController.abort(err instanceof Error ? err : new Error(errMsg));
      }
      if (!pipelineSettled && distributedLockAcquired) {
        lockReleaseDeferred = true;
      }

      const completedAtIso = new Date().toISOString();
      const durationMs = Math.max(0, Date.now() - invocationStartMs);
      let summaryPersistenceFailed = Boolean(latestProgress.summaryPersistenceFailed);
      if (!pipelinePersistedSummary && txFencedRepo.saveExecutionSummary) {
        try {
          await txFencedRepo.saveExecutionSummary({
            executionId,
            trigger: 'scheduled_http',
            startedAt: startedAtIso,
            completedAt: completedAtIso,
            durationMs,
            status: isTimeoutOrCancel ? 'cancelled' : 'failed',
            sourcesTotal: latestProgress.sourcesTotal ?? totalSourcesCount,
            sourcesAttempted: latestProgress.sourcesAttempted ?? 0,
            sourcesSucceeded: latestProgress.sourcesSucceeded ?? 0,
            sourcesFailed: latestProgress.sourcesFailed ?? (isTimeoutOrCancel ? 0 : 1),
            sourcesSkipped: latestProgress.sourcesSkipped ?? 0,
            deferredUrlsCount: latestProgress.deferredUrlsCount ?? 0,
            ...(latestProgress.deferredQueueTruncatedCount
              ? { deferredQueueTruncatedCount: latestProgress.deferredQueueTruncatedCount }
              : {}),
            newJobs: latestProgress.newJobs ?? 0,
            verifiedJobs: latestProgress.verifiedJobs ?? 0,
            pendingJobs: latestProgress.pendingJobs ?? 0,
            updatedJobs: latestProgress.updatedJobs ?? 0,
            duplicatesSkipped: latestProgress.duplicatesSkipped ?? 0,
            retriesTotal: latestProgress.retriesTotal ?? 0,
            errorCategories: {
              ...(latestProgress.errorCategories ?? {}),
              [lockLost ? 'lock_lost' : isTimeout ? 'timeout' : isTimeoutOrCancel ? 'cancelled' : 'internal_error']: 1,
            },
            lastErrorSummary: redactSensitiveText(errMsg, 240),
            lockOwnerId,
            ...(fencingToken !== undefined ? { fencingToken } : {}),
            ...(lockLost ? { lockLost: true } : {}),
            ...(lockReleaseDeferred ? { lockReleaseDeferred: true } : {}),
            ...(latestProgress.healthPersistenceFailed ? { healthPersistenceFailed: true } : {}),
            ...(summaryPersistenceFailed ? { summaryPersistenceFailed: true } : {}),
            schedulerActive: false,
            autoPublishAllowed: false,
          });
        } catch (summaryErr) {
          summaryPersistenceFailed = true;
          const summaryErrMsg =
            summaryErr instanceof Error ? summaryErr.message : 'execution summary persist failed';
          const sanitizedSummaryErr = redactSensitiveText(
            summaryErrMsg.replace(/https?:\/\/\S+/gi, '[url]'),
            160
          );
          logger({
            severity: 'ERROR',
            event: 'discovery_summary_persist_failed',
            timestamp: completedAtIso,
            executionId,
            fencingToken,
            lockLost,
            errorClass: classifyScannerError(summaryErrMsg),
            summaryError: sanitizedSummaryErr,
          });
        }
      }

      logger({
        severity: 'ERROR',
        event: lockLost
          ? 'discovery_run_lock_lost'
          : isTimeout
          ? 'discovery_run_timeout'
          : isTimeoutOrCancel
          ? 'discovery_run_cancelled'
          : 'discovery_run_failed',
        timestamp: completedAtIso,
        executionId,
        durationMs,
        fencingToken,
        lockLost,
        lockReleaseDeferred,
        ...(summaryPersistenceFailed ? { summaryPersistenceFailed: true } : {}),
        errorClass: lockLost ? 'lock_lost' : isTimeout ? 'timeout' : isTimeoutOrCancel ? 'cancelled' : 'internal_error',
      });
      res.status(lockLost ? 409 : isTimeoutOrCancel ? 504 : 500).json({
        ok: false,
        executionId,
        ...(lockLost ? { lockLost: true } : {}),
        ...(lockReleaseDeferred ? { lockReleaseDeferred: true } : {}),
        ...(summaryPersistenceFailed ? { summaryPersistenceFailed: true } : {}),
        error: lockLost
          ? 'Discovery run lost distributed lock ownership.'
          : isTimeout
          ? 'Discovery run exceeded execution time limit.'
          : isTimeoutOrCancel
          ? 'Discovery run was cancelled.'
          : 'Discovery run failed unexpectedly.',
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (renewHandle) clearInterval(renewHandle);
      if (config.signal) {
        config.signal.removeEventListener('abort', onExternalAbort);
      }
      if (distributedLockAcquired) {
        if (!pipelineSettled) {
          lockReleaseDeferred = true;
          logger({
            severity: 'WARNING',
            event: 'discovery_lock_release_deferred',
            timestamp: new Date().toISOString(),
            executionId,
            lockKey,
            fencingToken,
          });
        } else if (!lockLost) {
          try {
            const releaseRes = await config.repository.releaseExecutionLock!(
              lockKey,
              lockOwnerId,
              fencingToken
            );
            if (!releaseRes.released && releaseRes.reason !== 'not_found') {
              logger({
                severity: 'WARNING',
                event: 'discovery_lock_release_refused',
                timestamp: new Date().toISOString(),
                executionId,
                lockKey,
                fencingToken,
                reason: releaseRes.reason,
              });
            }
          } catch {
            logger({
              severity: 'WARNING',
              event: 'discovery_lock_release_error',
              timestamp: new Date().toISOString(),
              executionId,
              lockKey,
              fencingToken,
            });
          }
        }
      }
      runInProgress = false;
    }
  };
}
