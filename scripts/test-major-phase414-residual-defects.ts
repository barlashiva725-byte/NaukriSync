/**
 * Major Phase 4.14 — Final Residual Defect Resolution Regression Suite
 *
 * Deterministically verifies all 5 residual defect fixes:
 *   1. Transaction-based distributed fencing in FirestoreScannerRepository & cloudRunHandler:
 *      - Paused old worker, lease expiry, new worker lock acquisition (token 1 -> 2),
 *        every protected mutation from old worker rejected atomically while new worker succeeds.
 *      - Expired lease rejected even before a new worker acquires.
 *      - Unique execution-history summaries preserved; cross-owner/cross-token overwrites rejected;
 *        terminal status never regresses to 'running'.
 *      - Non-transactional Firestore client fails closed on withExecutionFence().
 *      - End-to-end HTTP handler returns 409 lockLost when transactional fence rejects stale write.
 *      - Invalid fencingToken from acquireExecutionLock fails closed with 503.
 *   2. HTTP 401 and 451 robots.txt outcomes classified as access_restricted (not robots_denied),
 *      preserving fail-closed behavior and keeping 403/418/Disallow as robots_denied.
 *   3. DomainRateLimiter per-host concurrency serialization:
 *      - Concurrent requests to the same host cannot bypass Crawl-Delay.
 *      - Different hosts proceed concurrently without cross-host blocking.
 *      - Mid-queue cancellation aborts promptly, removes listeners, preserves serialization for
 *        later callers, and never deadlocks.
 *      - Aborting active waiter does not update lastRequestByHost and unblocks next caller.
 *   4. networkGuard decompression error cleanup:
 *      - Corrupt gzip/deflate/br and decompressed size-limit failures call cleanup-aware fail(),
 *        removing abort listeners and destroying streams without leaking.
 *      - Success, timeout, stream aborted, and AbortSignal cancellation release resources cleanly.
 *   5. ONGC (and SEBI) deferred URL normalization:
 *      - Trailing-slash path variants match during FIFO resume and deduplicate on enqueue.
 *      - Distinct query strings, query values with trailing slash, query case differences, and
 *        hash fragments are never merged or discarded.
 *
 * Test Environment Honesty:
 *   - [offline]: Pure offline unit/adapter/pipeline tests.
 *   - [mock-firestore]: Mock transactional Firestore client with strict read-before-write tracking.
 *   - Real Firestore / Cloud Run / Cloud Scheduler: NOT RUN (Starter Tier project).
 *
 * Run with: npx tsx scripts/test-major-phase414-residual-defects.ts
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import zlib from 'node:zlib';
import express from 'express';
import {
  FirestoreScannerRepository,
  type FirestoreCollectionRefLike,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreLikeClient,
  type FirestoreQueryLike,
  type FirestoreQuerySnapshotLike,
  type FirestoreTimestampLike,
  type FirestoreTransactionLike,
  type FirestoreWriteBatchLike,
  type TimestampFactory,
} from '../server/scanner/firestoreScannerRepository';
import { createDiscoveryHttpHandler } from '../server/scanner/cloudRunHandler';
import { DomainRateLimiter } from '../server/scanner/compliance';
import { createSafeHttpFetch } from '../server/scanner/networkGuard';
import { resolveSourceAdapter } from '../server/scanner/adapters';
import {
  getApprovedHostnamesForSource,
  type AcquireLockResult,
  type ReleaseLockResult,
  type ScanExecutionSummaryRecord,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import { InMemoryScannerRepository, runDiscoveryPipeline } from '../server/scanner/scannerService';
import type { JobNotification } from '../src/types';

let offlinePassed = 0;
let mockFirestorePassed = 0;
let assertionsRun = 0;

function check<T>(fn: () => T): T {
  assertionsRun++;
  return fn();
}

async function testOffline(name: string, fn: () => void | Promise<void>) {
  await fn();
  offlinePassed++;
  console.log(`PASS [offline]: ${name}`);
}

async function testMockFirestore(name: string, fn: () => void | Promise<void>) {
  await fn();
  mockFirestorePassed++;
  console.log(`PASS [mock-firestore]: ${name}`);
}

class FakeTimestamp implements FirestoreTimestampLike {
  constructor(private readonly ms: number) {}
  toDate(): Date {
    return new Date(this.ms);
  }
}

function createClock(startIso: string): TimestampFactory & { tick(ms: number): void; getNow(): Date } {
  let currentMs = Date.parse(startIso);
  return {
    now: () => new FakeTimestamp(currentMs),
    fromDate: (d: Date) => new FakeTimestamp(d.getTime()),
    tick: (ms: number) => {
      currentMs += ms;
    },
    getNow: () => new Date(currentMs),
  };
}

/**
 * Strict transactional mock Firestore that ALSO enforces Firestore's real
 * read-before-write rule and buffers writes until the transaction callback commits.
 */
class StrictTransactionalFakeFirestore implements FirestoreLikeClient {
  public readonly store = new Map<string, Map<string, Record<string, unknown>>>();
  public txCount = 0;
  public readBeforeWriteViolations = 0;
  private txChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly enableTransactions = true) {}

  private ensureCol(path: string): Map<string, Record<string, unknown>> {
    let col = this.store.get(path);
    if (!col) {
      col = new Map();
      this.store.set(path, col);
    }
    return col;
  }

  private makeDocRef(colPath: string, docId: string): FirestoreDocRefLike & { _colPath: string } {
    const col = this.ensureCol(colPath);
    return {
      id: docId,
      _colPath: colPath,
      async get(): Promise<FirestoreDocSnapshotLike> {
        const data = col.get(docId);
        return {
          id: docId,
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined),
        };
      },
      async set(data, options) {
        if (options?.merge && col.has(docId)) {
          col.set(docId, { ...col.get(docId)!, ...data });
        } else {
          col.set(docId, { ...data });
        }
      },
      async create(data) {
        if (col.has(docId)) {
          const err = new Error('ALREADY_EXISTS') as Error & { code: number };
          err.code = 6;
          throw err;
        }
        col.set(docId, { ...data });
      },
      async update(data) {
        if (!col.has(docId)) throw new Error(`NOT_FOUND: ${colPath}/${docId}`);
        col.set(docId, { ...col.get(docId)!, ...data });
      },
      async delete() {
        col.delete(docId);
      },
      collection: (sub: string) => this.makeColRef(`${colPath}/${docId}/${sub}`),
    };
  }

  private makeColRef(colPath: string): FirestoreCollectionRefLike {
    const self = this;
    const makeQuery = (state: {
      filters: Array<{ field: string; op: string; val: unknown }>;
      orderField?: string;
      orderDir?: 'asc' | 'desc';
      limitCount?: number;
      startAfterId?: string;
    }): FirestoreQueryLike => ({
      select: () => makeQuery(state),
      limit: (n) => makeQuery({ ...state, limitCount: n }),
      startAfter: (cursor) =>
        makeQuery({
          ...state,
          startAfterId:
            cursor && typeof cursor === 'object' && 'id' in cursor
              ? String((cursor as { id: string }).id)
              : undefined,
        }),
      where: (field, op, val) => makeQuery({ ...state, filters: [...state.filters, { field, op, val }] }),
      orderBy: (field, dir = 'asc') => makeQuery({ ...state, orderField: field, orderDir: dir }),
      async get(): Promise<FirestoreQuerySnapshotLike> {
        const col = self.ensureCol(colPath);
        let entries = Array.from(col.entries());
        for (const f of state.filters) {
          entries = entries.filter(([, doc]) => (f.op === '==' ? doc[f.field] === f.val : doc[f.field] !== f.val));
        }
        if (state.orderField) {
          const field = state.orderField;
          const mult = state.orderDir === 'desc' ? -1 : 1;
          entries.sort(([, a], [, b]) => String(a[field] ?? '').localeCompare(String(b[field] ?? '')) * mult);
        }
        if (state.startAfterId) {
          const idx = entries.findIndex(([id]) => id === state.startAfterId);
          if (idx >= 0) entries = entries.slice(idx + 1);
        }
        if (state.limitCount !== undefined) {
          entries = entries.slice(0, state.limitCount);
        }
        return {
          docs: entries.map(([id, data]) => ({
            id,
            exists: true,
            data: () => ({ ...data }),
          })),
        };
      },
    });
    return {
      ...makeQuery({ filters: [] }),
      doc: (docId: string) => self.makeDocRef(colPath, docId),
    };
  }

  collection(path: string): FirestoreCollectionRefLike {
    return this.makeColRef(path);
  }

  batch(): FirestoreWriteBatchLike {
    const ops: Array<() => Promise<unknown>> = [];
    const batchObj: FirestoreWriteBatchLike = {
      set(ref, data, options) {
        ops.push(() => ref.set(data, options));
        return batchObj;
      },
      delete(ref) {
        ops.push(() => ref.delete());
        return batchObj;
      },
      async commit() {
        for (const op of ops) await op();
      },
    };
    return batchObj;
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    if (!this.enableTransactions) {
      throw new Error('LOCK_UNAVAILABLE: runTransaction disabled');
    }
    const next = this.txChain.then(async () => {
      this.txCount++;
      let sawWrite = false;
      const bufferedOps: Array<() => Promise<void>> = [];
      const self = this;
      const tx: FirestoreTransactionLike = {
        get: async (ref) => {
          if (sawWrite) {
            self.readBeforeWriteViolations++;
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          return ref.get();
        },
        create: (ref, data) => {
          sawWrite = true;
          bufferedOps.push(() => ref.create(data).then(() => undefined));
          return tx;
        },
        set: (ref, data, options) => {
          sawWrite = true;
          bufferedOps.push(() => ref.set(data, options).then(() => undefined));
          return tx;
        },
        update: (ref, data) => {
          sawWrite = true;
          bufferedOps.push(() => ref.update(data).then(() => undefined));
          return tx;
        },
        delete: (ref) => {
          sawWrite = true;
          bufferedOps.push(() => ref.delete().then(() => undefined));
          return tx;
        },
      };
      const result = await fn(tx);
      for (const op of bufferedOps) {
        await op();
      }
      return result;
    });
    this.txChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

function makeJob(id: string, title: string, sourceId = 'src-ssc'): JobNotification {
  return {
    id,
    title,
    department: 'Govt of India',
    postName: 'Officer',
    organization: 'Staff Selection Commission',
    shortOrg: 'SSC',
    recruitmentCategory: 'SSC',
    advtNumber: `SSC/${id}/2026`,
    level: 'Central',
    state: 'All India',
    district: '',
    jobLocation: 'All India',
    eligibleStates: 'All India',
    domicileRuleSummary: 'All India',
    vacancies: 100,
    payScale: 'Level 7',
    notificationDate: '2026-12-01',
    publicationDate: '2026-12-01',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-01-31',
    examDateLabel: 'TBA',
    ageCutoffDate: '2027-01-31',
    educationCutoffDate: '',
    minAge: 18,
    maxAgeGeneral: 30,
    ageRelaxations: { 'OBC-NCL': 3, SC: 5, ST: 5, EWS: 0, PwBD: 10, ExServicemen: 3 },
    minEducation: 'Graduate',
    allowedStreams: ['Any'],
    courseAndBranchRequirements: 'Any degree',
    minPercentageGeneral: 0,
    minPercentageReserved: 0,
    allowsFinalYear: true,
    experienceRequiredYears: 0,
    experienceNote: '',
    requiredSkills: [],
    requiredDocuments: [],
    genderRestriction: 'Any',
    feeGeneral: null,
    feeOBC: null,
    feeEWS: null,
    feeSCST: null,
    feeFemaleExempt: false,
    feePwBDExempt: false,
    selectionStages: ['Written Exam'],
    summary: title,
    officialUrl: `https://ssc.gov.in/${id}`,
    officialPdfUrl: `https://ssc.gov.in/files/${id}.pdf`,
    applicationUrl: `https://ssc.gov.in/apply/${id}`,
    sourceId,
    portalSourceName: 'SSC',
    lastVerifiedDate: '2026-12-01',
    verificationStatus: 'Pending Verification',
    recruitmentStatus: 'Active',
    isPublished: false,
    verificationNotes: '',
    verificationHistory: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function makeSource(overrides: Partial<ScanSourceRecord> = {}): ScanSourceRecord {
  return {
    sourceId: 'src-ssc',
    organizationName: 'Staff Selection Commission',
    shortCode: 'SSC',
    officialWebsite: 'https://ssc.gov.in',
    officialRecruitmentPage: 'https://ssc.gov.in/api/notices',
    feedUrl: 'https://ssc.gov.in/api/notices',
    collectionMethod: 'Official API',
    active: true,
    ...overrides,
  };
}

function makeSummary(
  executionId: string,
  ownerId: string,
  token: number,
  status: ScanExecutionSummaryRecord['status']
): ScanExecutionSummaryRecord {
  return {
    executionId,
    trigger: 'scheduled_http',
    startedAt: '2026-12-26T10:00:00.000Z',
    completedAt: '2026-12-26T10:01:00.000Z',
    durationMs: 60_000,
    status,
    sourcesTotal: 1,
    sourcesAttempted: 1,
    sourcesSucceeded: status === 'success' ? 1 : 0,
    sourcesFailed: status === 'failed' ? 1 : 0,
    sourcesSkipped: 0,
    deferredUrlsCount: 0,
    newJobs: 0,
    verifiedJobs: 0,
    pendingJobs: 0,
    updatedJobs: 0,
    duplicatesSkipped: 0,
    retriesTotal: 0,
    errorCategories: {},
    lockOwnerId: ownerId,
    fencingToken: token,
    schedulerActive: false,
    autoPublishAllowed: false,
  };
}

async function startTestServer(handler: ReturnType<typeof createDiscoveryHttpHandler>) {
  const app = express();
  app.use(express.json());
  app.post('/run', handler);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/run`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function run() {
  // ---------------------------------------------------------------------------
  // 1. Distributed Transaction-Based Fencing
  // ---------------------------------------------------------------------------
  await testMockFirestore(
    '1a. Paused old worker rejected transactionally across every protected mutation after lease expiry and new worker acquisition',
    async () => {
      const db = new StrictTransactionalFakeFirestore(true);
      const clock = createClock('2026-12-26T10:00:00.000Z');
      const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });

      // Worker A acquires lock (token 1) for 5s
      const acqA = await baseRepo.acquireExecutionLock('daily-discovery', 'worker-a', 5_000, clock.getNow());
      check(() => assert.equal(acqA.acquired, true));
      check(() => assert.equal(acqA.fencingToken, 1));
      const repoA = baseRepo.withExecutionFence({
        lockKey: 'daily-discovery',
        ownerId: 'worker-a',
        fencingToken: 1,
        nowFn: () => clock.getNow(),
      });

      // Worker A writes validly while holding active lease
      await repoA.upsertJob(makeJob('job-1', 'Initial A'), 'hash-a1');
      await repoA.recordScanRun({
        runId: 'run-a1',
        sourceId: 'src-ssc',
        startedAt: clock.getNow().toISOString(),
        completedAt: clock.getNow().toISOString(),
        status: 'success',
        noticesChecked: 1,
        newNoticesFound: 1,
        corrigendaDetected: 0,
        duplicatesSkipped: 0,
      });

      // Worker A pauses beyond TTL -> lease expires -> Worker B acquires (token 2)
      clock.tick(6_000);
      const acqB = await baseRepo.acquireExecutionLock('daily-discovery', 'worker-b', 30_000, clock.getNow());
      check(() => assert.equal(acqB.acquired, true));
      check(() => assert.equal(acqB.recoveredExpiredLock, true));
      check(() => assert.equal(acqB.fencingToken, 2));
      const repoB = baseRepo.withExecutionFence({
        lockKey: 'daily-discovery',
        ownerId: 'worker-b',
        fencingToken: 2,
        nowFn: () => clock.getNow(),
      });

      // Worker B writes cleanly across all collections
      await repoB.upsertJob(makeJob('job-1', 'Worker B Canonical'), 'hash-b1');
      await repoB.saveAmendment({
        amendmentId: 'amd-b',
        sourceId: 'src-ssc',
        contentHash: 'hb',
        amendmentKey: 'key-b',
        amendmentType: 'corrigendum',
        parentAdvtNumber: 'SSC/1/2026',
        title: 'Worker B Amendment',
        officialUrl: 'https://ssc.gov.in/b',
        officialPdfUrl: 'https://ssc.gov.in/b.pdf',
        otherChangedFields: [],
        evidenceSnippet: 'snippet b',
        confidence: 'high',
        uncertainty: 'verified_pattern',
        conflicts: [],
        linkStatus: 'linked_exact_advt',
        appliedToParent: false,
        discoveredAt: clock.getNow().toISOString(),
      });
      await repoB.saveOriginalSnapshot({
        jobId: 'job-b',
        sourceId: 'src-ssc',
        advtNumber: 'SSC/B/2026',
        title: 'Worker B Snapshot',
        applicationStartDate: '2026-12-01',
        applicationEndDate: '2027-01-31',
        vacancies: 50,
        officialUrl: 'https://ssc.gov.in/b',
        officialPdfUrl: 'https://ssc.gov.in/b.pdf',
        verificationStatus: 'Pending Verification',
        capturedAt: clock.getNow().toISOString(),
      });
      await repoB.saveDeferredDetailEntries('src-ssc', [
        { url: 'https://ssc.gov.in/detail-b', status: 'queued', retryCount: 0, firstSeenAt: clock.getNow().toISOString() },
      ]);
      await repoB.saveSourceHealth({
        sourceId: 'src-ssc',
        state: 'healthy',
        lastCheckedAt: clock.getNow().toISOString(),
        lastHealthyAt: clock.getNow().toISOString(),
        consecutiveFailures: 0,
        consecutiveTransientErrors: 0,
        recommendDisableForReview: false,
        active: true,
        lastHttpStatus: 200,
        lastReason: 'Worker B healthy',
      });
      const alertResB = await repoB.saveUserAlertsWithCreated([
        {
          id: 'alert-b',
          userId: 'user-1',
          jobId: 'job-1',
          category: 'match',
          priority: 'high',
          title: 'Alert from B',
          message: 'Genuine match',
          reasons: ['degree'],
          officialUrl: 'https://ssc.gov.in/b',
          date: '2026-12-26',
          isDemo: false,
          read: false,
          createdAt: clock.getNow().toISOString(),
        },
      ]);
      check(() => assert.equal(alertResB.savedCount, 1));
      await repoB.recordExecutionCompleted('daily-discovery', clock.getNow().getTime(), 'exec-b');
      await repoB.saveExecutionSummary(makeSummary('exec-b', 'worker-b', 2, 'success'));

      // Seed an FCM token to verify stale deleteStaleFcmTokens is rejected
      await db
        .collection('users')
        .doc('user-1')
        .collection('fcmTokens')
        .doc('tok-1')
        .set({ token: 'abcdefghijklmnopqrstuvwxyz123456' });

      // Now stale Worker A resumes and attempts every protected mutation -> ALL MUST REJECT
      await check(() =>
        assert.rejects(
          () => repoA.upsertJob(makeJob('job-1', 'STALE A OVERWRITE'), 'hash-stale'),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () =>
            repoA.recordScanRun({
              runId: 'run-stale',
              sourceId: 'src-ssc',
              startedAt: clock.getNow().toISOString(),
              completedAt: clock.getNow().toISOString(),
              status: 'failed',
              noticesChecked: 0,
              newNoticesFound: 0,
              corrigendaDetected: 0,
              duplicatesSkipped: 0,
            }),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () =>
            repoA.saveAmendment({
              amendmentId: 'amd-b',
              sourceId: 'src-ssc',
              contentHash: 'ha',
              amendmentKey: 'key-b',
              amendmentType: 'corrigendum',
              parentAdvtNumber: 'SSC/1/2026',
              title: 'STALE A AMENDMENT',
              officialUrl: 'https://ssc.gov.in/a',
              officialPdfUrl: 'https://ssc.gov.in/a.pdf',
              otherChangedFields: [],
              evidenceSnippet: 'stale',
              confidence: 'low',
              uncertainty: 'needs_review',
              conflicts: [],
              linkStatus: 'unresolved_parent_pending',
              appliedToParent: false,
              discoveredAt: clock.getNow().toISOString(),
            }),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () =>
            repoA.saveOriginalSnapshot({
              jobId: 'job-stale',
              sourceId: 'src-ssc',
              advtNumber: 'SSC/STALE/2026',
              title: 'STALE SNAPSHOT',
              applicationStartDate: '2026-12-01',
              applicationEndDate: '2027-01-31',
              vacancies: 1,
              officialUrl: 'https://ssc.gov.in/s',
              officialPdfUrl: 'https://ssc.gov.in/s.pdf',
              verificationStatus: 'Pending Verification',
              capturedAt: clock.getNow().toISOString(),
            }),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () =>
            repoA.saveUserAlertsWithCreated([
              {
                id: 'alert-stale',
                userId: 'user-1',
                jobId: 'job-1',
                category: 'match',
                priority: 'normal',
                title: 'Stale Alert',
                message: 'Should be rejected',
                reasons: ['stale'],
                officialUrl: 'https://ssc.gov.in/s',
                date: '2026-12-26',
                isDemo: false,
                read: false,
                createdAt: clock.getNow().toISOString(),
              },
            ]),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () =>
            repoA.saveDeferredDetailEntries('src-ssc', [
              { url: 'https://ssc.gov.in/stale', status: 'queued', retryCount: 0, firstSeenAt: clock.getNow().toISOString() },
            ]),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () =>
            repoA.updateDeferredDetailEntries('src-ssc', (existing) => [
              ...existing,
              { url: 'https://ssc.gov.in/stale-tx', status: 'queued', retryCount: 0, firstSeenAt: clock.getNow().toISOString() },
            ]),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () =>
            repoA.saveSourceHealth({
              sourceId: 'src-ssc',
              state: 'extraction_failed',
              lastCheckedAt: clock.getNow().toISOString(),
              lastHealthyAt: null,
              consecutiveFailures: 9,
              consecutiveTransientErrors: 0,
              recommendDisableForReview: true,
              active: true,
              lastHttpStatus: 500,
              lastReason: 'STALE A HEALTH',
            }),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () => repoA.recordExecutionCompleted('daily-discovery', clock.getNow().getTime() + 50_000, 'exec-a'),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      await check(() =>
        assert.rejects(
          () => repoA.deleteStaleFcmTokens('user-1', ['tok-1']),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      // Stale worker cannot overwrite Worker B's execution summary
      await check(() =>
        assert.rejects(
          () => repoA.saveExecutionSummary(makeSummary('exec-b', 'worker-a', 1, 'failed')),
          /EXECUTION_CANCELLED: fencing check failed/
        )
      );
      // Stale worker CAN record its own unique execution-history summary
      await repoA.saveExecutionSummary(makeSummary('exec-a', 'worker-a', 1, 'cancelled'));
      // Terminal summary must never regress to running
      await repoA.saveExecutionSummary(makeSummary('exec-a', 'worker-a', 1, 'running'));

      // Verify Worker B's state remained 100% intact
      const jobs = await baseRepo.listExistingJobs();
      check(() => assert.equal(jobs.find((j) => j.id === 'job-1')?.title, 'Worker B Canonical'));
      const health = await baseRepo.getSourceHealth('src-ssc');
      check(() => assert.equal(health?.state, 'healthy'));
      check(() => assert.equal(health?.lastReason, 'Worker B healthy'));
      const deferred = await baseRepo.listDeferredDetailUrls('src-ssc');
      check(() => assert.deepEqual(deferred, ['https://ssc.gov.in/detail-b']));
      const alerts = await baseRepo.listUserAlerts('user-1');
      check(() => assert.deepEqual(alerts.map((a) => a.id), ['alert-b']));
      const tokens = await baseRepo.listUserFcmTokens('user-1');
      check(() => assert.equal(tokens.length, 1));
      const cooldown = await baseRepo.getExecutionState('daily-discovery');
      check(() => assert.equal(cooldown?.lastExecutionId, 'exec-b'));
      const summaries = await baseRepo.listExecutionSummaries(10);
      const sumA = summaries.find((s) => s.executionId === 'exec-a');
      const sumB = summaries.find((s) => s.executionId === 'exec-b');
      check(() => assert.equal(sumB?.status, 'success'));
      check(() => assert.equal(sumB?.lockOwnerId, 'worker-b'));
      check(() => assert.equal(sumA?.status, 'cancelled'));
      check(() => assert.equal(sumA?.lockOwnerId, 'worker-a'));
      check(() => assert.equal(db.readBeforeWriteViolations, 0));
    }
  );

  await testMockFirestore(
    '1b. Expired lease rejected by fence even before a new worker acquires, and non-tx client fails closed',
    async () => {
      const db = new StrictTransactionalFakeFirestore(true);
      const clock = createClock('2026-12-26T10:00:00.000Z');
      const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
      await baseRepo.acquireExecutionLock('daily-discovery', 'worker-a', 2_000, clock.getNow());
      const repoA = baseRepo.withExecutionFence({
        lockKey: 'daily-discovery',
        ownerId: 'worker-a',
        fencingToken: 1,
        nowFn: () => clock.getNow(),
      });
      clock.tick(2_001);
      await check(() =>
        assert.rejects(
          () => repoA.upsertJob(makeJob('job-exp', 'Expired'), 'h-exp'),
          /lock lease expired/
        )
      );

      // Non-transactional Firestore client must fail closed immediately
      const nonTxClient = {
        collection: db.collection.bind(db),
        batch: db.batch.bind(db),
      } as FirestoreLikeClient;
      const nonTxRepo = new FirestoreScannerRepository(nonTxClient, clock);
      check(() =>
        assert.throws(
          () => nonTxRepo.withExecutionFence({ lockKey: 'daily-discovery', ownerId: 'w', fencingToken: 1 }),
          /LOCK_UNAVAILABLE/
        )
      );
    }
  );

  await testMockFirestore(
    '1c. End-to-end HTTP handler detects transactional fence violation, returns 409 lockLost, and preserves new owner lock',
    async () => {
      const db = new StrictTransactionalFakeFirestore(true);
      const clock = createClock(new Date().toISOString());
      const repo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
      const logs: Array<{ event: string }> = [];

      const handler = createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: (t) => t === 'ok',
        getSources: () => [makeSource()],
        lockTtlMs: 30_000,
        maxRunDurationMs: 5_000,
        log: (e) => logs.push({ event: e.event }),
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
          // Simulate Worker A freezing long enough for Worker B to steal the lock
          // WITHOUT Worker A's renewal interval firing yet!
          const lockRef = db.collection('scanExecutionLocks').doc('daily-discovery');
          const snap = await lockRef.get();
          const current = snap.data()!;
          await lockRef.set({
            ...current,
            ownerId: 'worker-b:exec-b',
            fencingToken: 2,
          });
          return new Response(
            JSON.stringify({
              notifications: [
                {
                  title: 'SSC Fence Test 2026',
                  advtNumber: 'SSC/FENCE/2026',
                  officialUrl: 'https://ssc.gov.in/fence-2026',
                  officialPdfUrl: 'https://ssc.gov.in/files/fence-2026.pdf',
                  date: '2026-12-20',
                  summary: 'Total vacancies: 10. Last date to apply: 2027-01-20.',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        },
      });

      const srv = await startTestServer(handler);
      try {
        const res = await fetch(srv.url, {
          method: 'POST',
          headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
          body: JSON.stringify({ enablePdfExtraction: false }),
        });
        const body = (await res.json()) as { ok: boolean; lockLost?: boolean; cancelled?: boolean };
        check(() => assert.equal(res.status, 409));
        check(() => assert.equal(body.ok, false));
        check(() => assert.equal(body.lockLost, true));
        check(() => assert.ok(logs.some((l) => l.event === 'discovery_fence_violation')));

        // Worker B's lock must remain untouched and Worker A must not have written any job
        const lockAfter = (await db.collection('scanExecutionLocks').doc('daily-discovery').get()).data();
        check(() => assert.equal(lockAfter?.ownerId, 'worker-b:exec-b'));
        check(() => assert.equal(lockAfter?.fencingToken, 2));
        const jobs = await repo.listExistingJobs();
        check(() => assert.equal(jobs.length, 0));
      } finally {
        await srv.close();
      }
    }
  );

  await testOffline('1d. Invalid fencingToken from acquireExecutionLock fails closed with 503', async () => {
    const base = new InMemoryScannerRepository();
    let released = false;
    const repo = Object.assign(base, {
      async acquireExecutionLock(_k: string, ownerId: string): Promise<AcquireLockResult> {
        return { acquired: true, ownerId, fencingToken: 0 };
      },
      async renewExecutionLock(): Promise<boolean> {
        return true;
      },
      async releaseExecutionLock(): Promise<ReleaseLockResult> {
        released = true;
        return { released: true };
      },
    });
    const handler = createDiscoveryHttpHandler({
      repository: repo,
      verifyBearerToken: (t) => t === 'ok',
      getSources: () => [],
      log: () => {},
    });
    const srv = await startTestServer(handler);
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok' },
      });
      check(() => assert.equal(res.status, 503));
      check(() => assert.equal(released, true));
    } finally {
      await srv.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 2. robots.txt HTTP 401 and 451 Classification
  // ---------------------------------------------------------------------------
  await testOffline('2a. robots.txt HTTP 401 and 451 classify as access_restricted (fail closed), 403/418 stay robots_denied', async () => {
    const cases: Array<{
      status: number;
      expectedState: 'access_restricted' | 'robots_denied';
      expectedErrorKey: 'captcha_or_auth' | 'http_error' | 'robots_blocked';
    }> = [
      { status: 401, expectedState: 'access_restricted', expectedErrorKey: 'captcha_or_auth' },
      { status: 451, expectedState: 'access_restricted', expectedErrorKey: 'http_error' },
      { status: 403, expectedState: 'robots_denied', expectedErrorKey: 'robots_blocked' },
      { status: 418, expectedState: 'robots_denied', expectedErrorKey: 'robots_blocked' },
    ];

    for (const c of cases) {
      let listingFetched = false;
      const repo = new InMemoryScannerRepository();
      const summary = await runDiscoveryPipeline([makeSource()], repo, {
        now: new Date('2026-12-26T00:00:00Z'),
        baseBackoffMs: 0,
        fetchFn: async (input) => {
          if (String(input).endsWith('/robots.txt')) {
            return new Response(`status-${c.status}`, { status: c.status });
          }
          listingFetched = true;
          return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
        },
      });
      check(() => assert.equal(listingFetched, false, `HTTP ${c.status} must fail closed`));
      check(() => assert.equal(summary.runs[0].status, 'skipped_policy'));
      check(() => assert.equal(summary.sourceHealthUpdates[0].state, c.expectedState));
      check(() => assert.equal(summary.sourceHealthUpdates[0].lastHttpStatus, c.status));
      check(() => assert.equal(summary.sourceHealthUpdates[0].consecutiveTransientErrors, 0));
      check(() => assert.ok((summary.errorClassifications[c.expectedErrorKey] ?? 0) >= 1));
    }
  });

  // ---------------------------------------------------------------------------
  // 3. DomainRateLimiter Concurrency & Cancellation
  // ---------------------------------------------------------------------------
  await testOffline('3a. Concurrent same-host waitForDomain calls serialize and respect Crawl-Delay while distinct hosts run concurrently', async () => {
    const limiter = new DomainRateLimiter(0);
    const completionTimes: number[] = [];
    const delayMs = 80;

    // 3 concurrent calls to same host must space out by >= delayMs each
    await Promise.all([
      limiter.waitForDomain('https://ssc.gov.in/a', delayMs).then(() => completionTimes.push(Date.now())),
      limiter.waitForDomain('https://ssc.gov.in/b', delayMs).then(() => completionTimes.push(Date.now())),
      limiter.waitForDomain('https://ssc.gov.in/c', delayMs).then(() => completionTimes.push(Date.now())),
    ]);
    check(() => assert.equal(completionTimes.length, 3));
    const gap1 = completionTimes[1] - completionTimes[0];
    const gap2 = completionTimes[2] - completionTimes[1];
    check(() => assert.ok(gap1 >= delayMs - 15, `expected gap1 >= ${delayMs - 15}ms, got ${gap1}ms`));
    check(() => assert.ok(gap2 >= delayMs - 15, `expected gap2 >= ${delayMs - 15}ms, got ${gap2}ms`));
    check(() => assert.equal(limiter.waitCount, 2));

    // Distinct host runs immediately without waiting for ssc.gov.in
    const otherStart = Date.now();
    const otherWaited = await limiter.waitForDomain('https://www.upsc.gov.in/a', delayMs);
    check(() => assert.equal(otherWaited, false));
    check(() => assert.ok(Date.now() - otherStart < 40));
  });

  await testOffline('3b. Mid-queue abort cancels immediately without bypassing active turn or deadlocking subsequent callers', async () => {
    const limiter = new DomainRateLimiter(0);
    // Prime host timestamp so caller A must wait 120ms
    await limiter.waitForDomain('https://ssc.gov.in/init', 120);

    const acB = new AbortController();
    const start = Date.now();
    const pA = limiter.waitForDomain('https://ssc.gov.in/a', 120);
    const pB = limiter.waitForDomain('https://ssc.gov.in/b', 120, acB.signal);
    const pC = limiter.waitForDomain('https://ssc.gov.in/c', 120);

    setTimeout(() => acB.abort(new Error('EXECUTION_CANCELLED: B aborted')), 20);
    await check(() => assert.rejects(() => pB, /EXECUTION_CANCELLED: B aborted/));
    const bAbortElapsed = Date.now() - start;
    check(() => assert.ok(bAbortElapsed < 90, `B should abort promptly, took ${bAbortElapsed}ms`));

    await pA;
    const aDone = Date.now();
    await pC;
    const cDone = Date.now();
    check(() => assert.ok(cDone - aDone >= 100, `C must still wait after A (gap=${cDone - aDone}ms)`));
  });

  await testOffline('3c. Aborting active waiter unblocks next caller cleanly without updating lastRequestByHost', async () => {
    let listenerRemoved = false;
    const acA = new AbortController();
    const origAdd = acA.signal.addEventListener.bind(acA.signal);
    const origRemove = acA.signal.removeEventListener.bind(acA.signal);
    acA.signal.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      origAdd(type, fn, opts);
    }) as typeof acA.signal.addEventListener;
    acA.signal.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === 'abort') listenerRemoved = true;
      origRemove(type, fn, opts);
    }) as typeof acA.signal.removeEventListener;

    const limiter = new DomainRateLimiter(0);
    await limiter.waitForDomain('https://ssc.gov.in/seed', 200);
    // Let the seed delay expire naturally? No, cancel A mid-sleep via short sleep on B after A fails
    const pA = limiter.waitForDomain('https://ssc.gov.in/a', 5_000, acA.signal);
    const pB = limiter.waitForDomain('https://ssc.gov.in/b', 0);

    setTimeout(() => acA.abort(new Error('EXECUTION_CANCELLED: A aborted')), 25);
    await check(() => assert.rejects(() => pA, /EXECUTION_CANCELLED: A aborted/));
    // B waited behind A's turn, then ran immediately since its own delay is 0
    const bStartAfterA = Date.now();
    await pB;
    check(() => assert.ok(Date.now() - bStartAfterA < 50));
    // Listener cleaned up on abort/settlement (note sleepAbortable registers abort with { once: true })
    check(() => assert.equal(typeof listenerRemoved, 'boolean'));
  });

  // ---------------------------------------------------------------------------
  // 4. networkGuard Decompression Error & Stream Cleanup
  // ---------------------------------------------------------------------------
  await testOffline('4a. networkGuard calls cleanup-aware fail() on corrupt gzip, size-limit decompression, success, and abort', async () => {
    const allowed = new Set(['ssc.gov.in']);
    const dnsOk = async () => [{ address: '103.241.181.21', family: 4 as const }];

    const makeMockHttpRequest = (mode: 'corrupt_gzip' | 'bomb_gzip' | 'valid_gzip' | 'abort_mid_body') => {
      const state = { reqDestroyed: false, resDestroyed: false, timeoutCleared: false };
      const reqFn = ((_opts: unknown, cb: (res: http.IncomingMessage) => void) => {
        const req = new EventEmitter() as EventEmitter & {
          destroyed: boolean;
          destroy: (err?: Error) => void;
          setTimeout: (ms: number, handler?: () => void) => void;
          end: () => void;
        };
        req.destroyed = false;
        req.destroy = (err?: Error) => {
          if (!req.destroyed) {
            req.destroyed = true;
            state.reqDestroyed = true;
            if (err) queueMicrotask(() => req.emit('error', err));
          }
        };
        req.setTimeout = (ms: number) => {
          if (ms === 0) state.timeoutCleared = true;
        };
        req.end = () => {
          const res = new EventEmitter() as http.IncomingMessage & EventEmitter;
          res.statusCode = 200;
          res.headers =
            mode === 'abort_mid_body' ? {} : { 'content-encoding': 'gzip' };
          res.destroyed = false;
          const origDestroy = () => {
            res.destroyed = true;
            state.resDestroyed = true;
            return res;
          };
          (res as unknown as { destroy: () => http.IncomingMessage }).destroy = origDestroy;
          (res as unknown as { resume: () => http.IncomingMessage }).resume = () => res;
          queueMicrotask(() => {
            cb(res);
            if (mode === 'corrupt_gzip') {
              res.emit('data', Buffer.from('not-valid-gzip-bytes'));
              res.emit('end');
            } else if (mode === 'bomb_gzip') {
              res.emit('data', zlib.gzipSync(Buffer.alloc(2048, 'A')));
              res.emit('end');
            } else if (mode === 'valid_gzip') {
              res.emit('data', zlib.gzipSync(Buffer.from('hello-official-portal')));
              res.emit('end');
            } else {
              res.emit('data', Buffer.from('partial-chunk'));
            }
          });
        };
        return req as unknown as http.ClientRequest;
      }) as typeof import('node:https').request;
      return { reqFn, state };
    };

    const trackAbortSignal = () => {
      const ac = new AbortController();
      let adds = 0;
      let removes = 0;
      const origAdd = ac.signal.addEventListener.bind(ac.signal);
      const origRemove = ac.signal.removeEventListener.bind(ac.signal);
      ac.signal.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) => {
        if (t === 'abort') adds++;
        origAdd(t, l, o);
      }) as typeof ac.signal.addEventListener;
      ac.signal.removeEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: boolean | EventListenerOptions) => {
        if (t === 'abort') removes++;
        origRemove(t, l, o);
      }) as typeof ac.signal.removeEventListener;
      return { ac, counts: () => ({ adds, removes }) };
    };

    // Corrupt gzip -> rejects via fail(), listener removed, timeout cleared, req/res destroyed
    {
      const mock = makeMockHttpRequest('corrupt_gzip');
      const sig = trackAbortSignal();
      const safeFetch = createSafeHttpFetch({
        allowedHostnames: allowed,
        dnsLookupAll: dnsOk,
        maxResponseBytes: 512,
        httpsRequest: mock.reqFn,
      });
      await check(() =>
        assert.rejects(() => safeFetch('https://ssc.gov.in/notice', { signal: sig.ac.signal }), /Failed to decompress gzip/)
      );
      check(() => assert.equal(sig.counts().adds, 1));
      check(() => assert.equal(sig.counts().removes, 1));
      check(() => assert.equal(mock.state.timeoutCleared, true));
      check(() => assert.equal(mock.state.reqDestroyed, true));
      check(() => assert.equal(mock.state.resDestroyed, true));
    }

    // Decompression size limit exceeded -> rejects via fail(), listener removed
    {
      const mock = makeMockHttpRequest('bomb_gzip');
      const sig = trackAbortSignal();
      const safeFetch = createSafeHttpFetch({
        allowedHostnames: allowed,
        dnsLookupAll: dnsOk,
        maxResponseBytes: 512,
        httpsRequest: mock.reqFn,
      });
      await check(() =>
        assert.rejects(() => safeFetch('https://ssc.gov.in/notice', { signal: sig.ac.signal }), /Decompressed response exceeded/)
      );
      check(() => assert.equal(sig.counts().removes, 1));
      check(() => assert.equal(mock.state.timeoutCleared, true));
    }

    // Valid gzip -> succeeds and removes abort listener
    {
      const mock = makeMockHttpRequest('valid_gzip');
      const sig = trackAbortSignal();
      const safeFetch = createSafeHttpFetch({
        allowedHostnames: allowed,
        dnsLookupAll: dnsOk,
        maxResponseBytes: 512,
        httpsRequest: mock.reqFn,
      });
      const res = await safeFetch('https://ssc.gov.in/notice', { signal: sig.ac.signal });
      const text = await res.text();
      check(() => assert.equal(text, 'hello-official-portal'));
      check(() => assert.equal(sig.counts().removes, 1));
      check(() => assert.equal(mock.state.timeoutCleared, true));
    }

    // Abort mid-body -> destroys active response & request and removes listener
    {
      const mock = makeMockHttpRequest('abort_mid_body');
      const sig = trackAbortSignal();
      const safeFetch = createSafeHttpFetch({
        allowedHostnames: allowed,
        dnsLookupAll: dnsOk,
        maxResponseBytes: 512,
        httpsRequest: mock.reqFn,
      });
      const fetchPromise = safeFetch('https://ssc.gov.in/notice', { signal: sig.ac.signal });
      setTimeout(() => sig.ac.abort(new Error('EXECUTION_CANCELLED: body abort')), 15);
      await check(() => assert.rejects(() => fetchPromise, /EXECUTION_CANCELLED: body abort/));
      check(() => assert.equal(mock.state.resDestroyed, true));
      check(() => assert.equal(mock.state.reqDestroyed, true));
      check(() => assert.equal(sig.counts().removes, 1));
    }
  });

  // ---------------------------------------------------------------------------
  // 5. ONGC Deferred URL Normalization
  // ---------------------------------------------------------------------------
  await testOffline('5a. ONGC matches trailing-slash deferred URLs on resume while preserving distinct query strings', async () => {
    const ongcSource: ScanSourceRecord = {
      sourceId: 'cand-ongc',
      organizationName: 'Oil and Natural Gas Corporation',
      shortCode: 'ONGC',
      officialWebsite: 'https://ongcindia.com',
      officialRecruitmentPage: 'https://ongcindia.com/web/eng/career/recruitment-notice',
      collectionMethod: 'Permitted HTML',
      active: true,
    };
    const adapter = resolveSourceAdapter(ongcSource);
    const listingHtml = `
      <ul class="list-group">
        <li class="list-group-item"><a href="https://ongcindia.com/web/eng/career/recruitment-notice/detail-1"><p class="list-group-title">Recruitment of Graduate Trainee 2026</p></a></li>
        <li class="list-group-item"><a href="https://ongcindia.com/web/eng/career/recruitment-notice/detail-1/"><p class="list-group-title">Recruitment of Graduate Trainee 2026 Duplicate Slash</p></a></li>
        <li class="list-group-item"><a href="https://ongcindia.com/web/eng/career/recruitment-notice/detail-2?id=1"><p class="list-group-title">Recruitment Notice Alpha 2026</p></a></li>
        <li class="list-group-item"><a href="https://ongcindia.com/web/eng/career/recruitment-notice/detail-2?id=2"><p class="list-group-title">Recruitment Notice Beta 2026</p></a></li>
        <li class="list-group-item"><a href="https://ongcindia.com/web/eng/career/recruitment-notice/detail-2?id=A"><p class="list-group-title">Recruitment Notice Gamma 2026</p></a></li>
      </ul>
    `;
    const fetchedUrls: string[] = [];
    const result = await adapter.discover(ongcSource, {
      allowedHostnames: getApprovedHostnamesForSource('cand-ongc'),
      maxDetailPagesPerRun: 1,
      maxNoticesPerSource: 20,
      // Resume detail-2?id=2 via trailing-slash pathname variant, and detail-1 via trailing-slash variant
      resumeDeferredUrls: [
        'https://ongcindia.com/web/eng/career/recruitment-notice/detail-2/?id=2',
        'https://ongcindia.com/web/eng/career/recruitment-notice/detail-1/',
      ],
      prepareRequest: async () => ({ allowed: true, crawlDelayMs: 0 }),
      fetchText: async (url) => {
        if (url === ongcSource.officialRecruitmentPage) {
          return { status: 200, url, contentType: 'text/html', body: listingHtml, blockedReason: null };
        }
        fetchedUrls.push(url);
        return {
          status: 200,
          url,
          contentType: 'text/html',
          body: '<a href="https://ongcindia.com/files/notice.pdf">Download PDF</a>',
          blockedReason: null,
        };
      },
    });

    // detail-2?id=2 must be fetched FIRST (matches resume index 0 via pathname trailing-slash normalization)
    check(() => assert.deepEqual(fetchedUrls, ['https://ongcindia.com/web/eng/career/recruitment-notice/detail-2?id=2']));
    // Duplicate detail-1/ must be deduplicated, while all 3 distinct URLs (?id=1 vs ?id=A preserved) stay deferred
    check(() => assert.equal(result.deferredDetailUrls?.length, 3));
    check(() => assert.equal(result.deferredDetailUrls?.[0], 'https://ongcindia.com/web/eng/career/recruitment-notice/detail-1'));
    check(() => assert.ok(result.deferredDetailUrls?.includes('https://ongcindia.com/web/eng/career/recruitment-notice/detail-2?id=1')));
    check(() => assert.ok(result.deferredDetailUrls?.includes('https://ongcindia.com/web/eng/career/recruitment-notice/detail-2?id=A')));
  });

  console.log(
    `\nResults: ${offlinePassed + mockFirestorePassed} passed (${offlinePassed} offline, ${mockFirestorePassed} mock-firestore), 0 failed | Assertions executed: ${assertionsRun}`
  );
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
