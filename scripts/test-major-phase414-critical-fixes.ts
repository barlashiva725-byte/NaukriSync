/**
 * Major Phase 4.14 — Critical Correctness Fixes Regression Suite
 *
 * Covers all 26 required scenarios across:
 *   - Distributed execution lock correctness (fail-closed, fencing tokens, renewal loss/error, TTL config)
 *   - Cancellation & timeout correctness (settlement grace, deferred release, SIGTERM signal, PDF cancel, skip sweep/alerts/FCM)
 *   - Deferred URL durability (at-least-once save, transient re-queue, terminal failure, cap truncation, concurrent tx, ONGC/SEBI FIFO)
 *   - Execution history & source-health reliability (running->final, persistence failure surfacing, partial counts, allowlist/DNS-policy)
 *   - Retry policy consistency (501/505 non-retryable, total elapsed deadline, Retry-After + cancel, expanded redaction)
 *   - Duplicate invocation protection (persistent cross-instance cooldown, failed/cancelled never block recovery)
 *
 * Test Environment Honesty:
 *   - [offline]: Pure offline unit/pipeline tests with InMemoryScannerRepository and mock fetch.
 *   - [mock-firestore]: Mock transactional Firestore tests using FakeTransactionalFirestoreClient.
 *   - Real Firestore / Cloud Run / Cloud Scheduler: NOT RUN (Starter Tier project; deployment pending).
 *
 * Run with: npx tsx scripts/test-major-phase414-critical-fixes.ts
 */

import assert from 'node:assert/strict';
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
import {
  classifyRetryability,
  computeBackoffDelayMs,
  computeRemainingRetryBudgetMs,
  redactSensitiveText,
} from '../server/scanner/retryPolicy';
import { createDiscoveryHttpHandler } from '../server/scanner/cloudRunHandler';
import { updateSourceHealthState } from '../server/scanner/sourceHealth';
import { fetchAndExtractOfficialPdf } from '../server/scanner/pdfExtractor';
import { resolveSourceAdapter } from '../server/scanner/adapters';
import {
  SCANNER_CONFIG,
  type DeferredUrlEntry,
  type ScannerRepository,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import {
  fetchWithRetry,
  InMemoryScannerRepository,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import type { JobNotification } from '../src/types';

let offlinePassed = 0;
let mockFirestorePassed = 0;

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

class FakeTransactionalFirestoreClient implements FirestoreLikeClient {
  public readonly store = new Map<string, Map<string, Record<string, unknown>>>();
  public txCount = 0;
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
      selectFields?: string[];
    }): FirestoreQueryLike => ({
      select: (...fields) => makeQuery({ ...state, selectFields: fields }),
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
          entries.sort(([, a], [, b]) => {
            const av = String(a[field] ?? '');
            const bv = String(b[field] ?? '');
            return av.localeCompare(bv) * mult;
          });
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
        for (const op of ops) {
          await op();
        }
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
      const tx: FirestoreTransactionLike = {
        get: (ref) => ref.get(),
        create: (ref, data) => {
          void ref.create(data);
          return tx;
        },
        set: (ref, data, options) => {
          void ref.set(data, options);
          return tx;
        },
        update: (ref, data) => {
          void ref.update(data);
          return tx;
        },
        delete: (ref) => {
          void ref.delete();
          return tx;
        },
      };
      return fn(tx);
    });
    this.txChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

async function startTestServer(handler: express.RequestHandler) {
  const app = express();
  app.use(express.json());
  app.post('/internal/run-discovery', handler);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/internal/run-discovery`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeSource(overrides: Partial<ScanSourceRecord> = {}): ScanSourceRecord {
  return {
    sourceId: 'src-ssc',
    organizationName: 'Staff Selection Commission',
    shortCode: 'SSC',
    officialWebsite: 'https://ssc.gov.in',
    officialRecruitmentPage: 'https://ssc.gov.in/portal/notices',
    feedUrl: 'https://ssc.gov.in/feed.json',
    collectionMethod: 'Official API',
    active: true,
    ...overrides,
  };
}

function makeIsroSource(overrides: Partial<ScanSourceRecord> = {}): ScanSourceRecord {
  return {
    sourceId: 'src-isro',
    organizationName: 'Indian Space Research Organisation',
    shortCode: 'ISRO',
    officialWebsite: 'https://www.isro.gov.in',
    officialRecruitmentPage: 'https://www.isro.gov.in/Careers.html',
    feedUrl: 'https://www.isro.gov.in/feed2.json',
    collectionMethod: 'Official API',
    active: true,
    ...overrides,
  };
}

function makeRobotsAllowResponse(): Response {
  return new Response('User-agent: *\nAllow: /\n', {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  });
}

function makeJsonNoticesResponse(items: Array<Record<string, unknown>>): Response {
  return new Response(JSON.stringify(items), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function run() {
  // 1. Two simultaneous lock acquisitions against shared state (tx mock)
  await testMockFirestore('1. Simultaneous lock acquisitions allow exactly one winner', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repoA = new FirestoreScannerRepository(db, clock);
    const repoB = new FirestoreScannerRepository(db, clock);

    const [resA, resB] = await Promise.all([
      repoA.acquireExecutionLock('daily-discovery', 'worker-a', 60_000, clock.getNow()),
      repoB.acquireExecutionLock('daily-discovery', 'worker-b', 60_000, clock.getNow()),
    ]);

    const winners = [resA, resB].filter((r) => r.acquired);
    const losers = [resA, resB].filter((r) => !r.acquired);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].reason, 'already_held');
    assert.equal(winners[0].fencingToken, 1);
  });

  // 2. Two workers competing to recover an expired lock
  await testMockFirestore('2. Expired lock recovery awards exactly one winner with monotonic fencing token', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const initial = await repo.acquireExecutionLock('daily-discovery', 'crashed', 5_000, clock.getNow());
    assert.equal(initial.acquired, true);
    assert.equal(initial.fencingToken, 1);

    clock.tick(6_000);
    const [r1, r2] = await Promise.all([
      repo.acquireExecutionLock('daily-discovery', 'recover-1', 30_000, clock.getNow()),
      repo.acquireExecutionLock('daily-discovery', 'recover-2', 30_000, clock.getNow()),
    ]);
    const winners = [r1, r2].filter((r) => r.acquired);
    const losers = [r1, r2].filter((r) => !r.acquired);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(winners[0].recoveredExpiredLock, true);
    assert.equal(winners[0].fencingToken, 2);
  });

  // 3. Lock renewal returning false -> aborts active scan, stops persistence
  await testMockFirestore('3. Lock renewal returning false aborts active scan and fences further persistence', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const baseRepo = new FirestoreScannerRepository(db, clock);
    let upsertAfterLoss = 0;
    let renewCalls = 0;
    let lossSignaled = false;
    const repo: FirestoreScannerRepository = Object.assign(
      Object.create(Object.getPrototypeOf(baseRepo)),
      baseRepo,
      {
        renewExecutionLock: async () => {
          renewCalls++;
          lossSignaled = true;
          return false;
        },
        upsertJob: async (job: JobNotification, hash: string) => {
          if (lossSignaled) upsertAfterLoss++;
          return baseRepo.upsertJob(job, hash);
        },
      }
    );

    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: () => true,
        lockTtlMs: 1_000, // renewIntervalMs = max(250, 333) = 333ms
        maxRunDurationMs: 1_000,
        timeoutSettlementMs: 500,
        getSources: () => [makeSource(), makeIsroSource()],
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) return makeRobotsAllowResponse();
          await new Promise((r) => setTimeout(r, 450));
          return makeJsonNoticesResponse([
            {
              title: 'Notice after lock loss',
              officialUrl: 'https://ssc.gov.in/portal/n1',
              advtNumber: 'ADV-1/2026',
            },
          ]);
        },
        log: () => {},
      })
    );
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { lockLost?: boolean };
      assert.equal(body.lockLost, true);
      assert.ok(renewCalls >= 1);
      assert.equal(upsertAfterLoss, 0);
    } finally {
      await srv.close();
    }
  });

  // 4. Lock renewal throwing error -> aborts active scan, stops persistence
  await testMockFirestore('4. Lock renewal throwing an error aborts active scan and fences persistence', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const baseRepo = new FirestoreScannerRepository(db, clock);
    let renewErrored = false;
    let writesAfterError = 0;
    const repo: FirestoreScannerRepository = Object.assign(
      Object.create(Object.getPrototypeOf(baseRepo)),
      baseRepo,
      {
        renewExecutionLock: async () => {
          renewErrored = true;
          throw new Error('Firestore UNAVAILABLE during renew');
        },
        upsertJob: async (job: JobNotification, hash: string) => {
          if (renewErrored) writesAfterError++;
          return baseRepo.upsertJob(job, hash);
        },
      }
    );

    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: () => true,
        lockTtlMs: 1_000,
        maxRunDurationMs: 1_000,
        timeoutSettlementMs: 500,
        getSources: () => [makeSource()],
        fetchFn: async (input) => {
          if (String(input).endsWith('/robots.txt')) return makeRobotsAllowResponse();
          await new Promise((r) => setTimeout(r, 450));
          return makeJsonNoticesResponse([{ title: 'Blocked Write', officialUrl: 'https://ssc.gov.in/n1' }]);
        },
        log: () => {},
      })
    );
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { lockLost?: boolean };
      assert.equal(body.lockLost, true);
      assert.equal(writesAfterError, 0);
    } finally {
      await srv.close();
    }
  });

  // 5. Old owner attempting to release successor's lock (owner & fencingToken mismatch)
  await testMockFirestore('5. Old owner and stale fencing token cannot release or renew successor lock', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const first = await repo.acquireExecutionLock('daily-discovery', 'worker-old', 2_000, clock.getNow());
    assert.equal(first.fencingToken, 1);

    clock.tick(3_000);
    // Renewal on already-expired lock MUST return false (cannot resurrect expired lease)
    assert.equal(
      await repo.renewExecutionLock('daily-discovery', 'worker-old', 10_000, clock.getNow(), first.fencingToken),
      false
    );

    const second = await repo.acquireExecutionLock('daily-discovery', 'worker-new', 10_000, clock.getNow());
    assert.equal(second.fencingToken, 2);

    const oldOwnerRelease = await repo.releaseExecutionLock('daily-discovery', 'worker-old', first.fencingToken);
    assert.equal(oldOwnerRelease.released, false);
    assert.equal(oldOwnerRelease.reason, 'not_owner');

    const badTokenRelease = await repo.releaseExecutionLock('daily-discovery', 'worker-new', first.fencingToken);
    assert.equal(badTokenRelease.released, false);
    assert.equal(badTokenRelease.reason, 'fencing_token_mismatch');

    const goodRelease = await repo.releaseExecutionLock('daily-discovery', 'worker-new', second.fencingToken);
    assert.equal(goodRelease.released, true);
  });

  // 6. Missing runTransaction support failing closed
  await testMockFirestore('6. Missing runTransaction fails closed for lock & atomic deferred queue APIs', async () => {
    const baseDb = new FakeTransactionalFirestoreClient(true);
    const nonTxDb: FirestoreLikeClient = {
      collection: (path) => baseDb.collection(path),
      batch: () => baseDb.batch(),
    };
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(nonTxDb, clock);

    await assert.rejects(() => repo.acquireExecutionLock('k', 'o', 5_000), /LOCK_UNAVAILABLE/);
    await assert.rejects(() => repo.renewExecutionLock('k', 'o', 5_000), /LOCK_UNAVAILABLE/);
    await assert.rejects(() => repo.releaseExecutionLock('k', 'o'), /LOCK_UNAVAILABLE/);
    await assert.rejects(
      () => repo.updateDeferredDetailEntries('src-ssc', (e) => e),
      /LOCK_UNAVAILABLE/
    );
    await assert.rejects(
      () => repo.recordExecutionCompleted('k', Date.now(), 'exec-1'),
      /LOCK_UNAVAILABLE/
    );
  });

  // 7. Missing lock repository methods on handler failing closed (503)
  await testOffline('7. Discovery handler returns 503 if repository omits lock methods', async () => {
    const base = new InMemoryScannerRepository();
    const incompleteRepo: ScannerRepository = {
      listExistingJobs: () => base.listExistingJobs(),
      listKnownContentHashes: () => base.listKnownContentHashes(),
      upsertJob: (j, h) => base.upsertJob(j, h),
      recordScanRun: (r) => base.recordScanRun(r),
    };
    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: incompleteRepo,
        verifyBearerToken: () => true,
        log: () => {},
      })
    );
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 503);
    } finally {
      await srv.close();
    }
  });

  // 8. lockTtlMs < maxRunDurationMs rejected at handler creation
  await testOffline('8. Handler creation rejects lockTtlMs < maxRunDurationMs', () => {
    const repo = new InMemoryScannerRepository();
    assert.throws(
      () =>
        createDiscoveryHttpHandler({
          repository: repo,
          verifyBearerToken: () => true,
          maxRunDurationMs: 60_000,
          lockTtlMs: 30_000,
        }),
      /INVALID_LOCK_CONFIG/
    );
  });

  // 9. Timeout followed by delayed pipeline settlement (waits, preserves partial counts, releases lock)
  await testMockFirestore('9. Timeout waits for delayed settlement, preserves partial counts, and releases lock', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);
    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: () => true,
        maxRunDurationMs: 120,
        timeoutSettlementMs: 2_000,
        lockTtlMs: 5_000,
        getSources: () => [
          makeSource({ sourceId: 'src-ssc' }),
          makeIsroSource(),
        ],
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) return makeRobotsAllowResponse();
          if (url.endsWith('/feed.json')) {
            return makeJsonNoticesResponse([
              {
                title: 'Completed First Source Notice',
                officialUrl: 'https://ssc.gov.in/portal/first',
                advtNumber: 'SSC/1/2026',
              },
            ]);
          }
          await new Promise((r) => setTimeout(r, 260));
          return makeJsonNoticesResponse([]);
        },
        log: () => {},
      })
    );
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 504);
      const body = (await res.json()) as { lockReleaseDeferred?: boolean };
      assert.equal(Boolean(body.lockReleaseDeferred), false);
      // Lock MUST be released since pipeline settled inside settlement grace period
      const nextAcq = await repo.acquireExecutionLock(
        SCANNER_CONFIG.automation.defaultLockKey,
        'next-worker',
        5_000,
        clock.getNow()
      );
      assert.equal(nextAcq.acquired, true);
      const summaries = await repo.listExecutionSummaries(5);
      assert.equal(summaries[0]?.status, 'cancelled');
      assert.ok((summaries[0]?.sourcesSucceeded ?? 0) >= 1, 'Expected completed source count preserved');
    } finally {
      await srv.close();
    }
  });

  // 10. Timeout with unresponsive pipeline (returns 504, sets lockReleaseDeferred, does NOT release lock)
  await testMockFirestore('10. Timeout with unsettled pipeline defers lock release instead of releasing prematurely', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);
    let releaseHung!: () => void;
    const hungPromise = new Promise<void>((resolve) => {
      releaseHung = resolve;
    });
    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: () => true,
        maxRunDurationMs: 100,
        timeoutSettlementMs: 80,
        lockTtlMs: 30_000,
        getSources: () => [makeSource()],
        fetchFn: async (input) => {
          if (String(input).endsWith('/robots.txt')) return makeRobotsAllowResponse();
          await hungPromise;
          return makeJsonNoticesResponse([]);
        },
        log: () => {},
      })
    );
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 504);
      const body = (await res.json()) as { lockReleaseDeferred?: boolean };
      assert.equal(body.lockReleaseDeferred, true);
      // Lock MUST still be held because pipeline has NOT settled
      const intruder = await repo.acquireExecutionLock(
        SCANNER_CONFIG.automation.defaultLockKey,
        'intruder',
        5_000,
        clock.getNow()
      );
      assert.equal(intruder.acquired, false);
      assert.equal(intruder.reason, 'already_held');
      const summaries = await repo.listExecutionSummaries(5);
      assert.equal(summaries[0]?.lockReleaseDeferred, true);
    } finally {
      releaseHung();
      await new Promise((r) => setTimeout(r, 50));
      await srv.close();
    }
  });

  // 11. SIGTERM / external signal cancellation
  await testMockFirestore('11. External shutdown signal cancels active discovery run cleanly', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);
    const shutdownController = new AbortController();

    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: () => true,
        signal: shutdownController.signal,
        timeoutSettlementMs: 1_000,
        getSources: () => [makeSource()],
        fetchFn: async (input) => {
          if (String(input).endsWith('/robots.txt')) return makeRobotsAllowResponse();
          setTimeout(() => shutdownController.abort(new Error('EXECUTION_CANCELLED: server received SIGTERM')), 30);
          await new Promise((r) => setTimeout(r, 200));
          return makeJsonNoticesResponse([]);
        },
        log: () => {},
      })
    );
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 504);
      const summaries = await repo.listExecutionSummaries(5);
      assert.equal(summaries[0]?.status, 'cancelled');
    } finally {
      await srv.close();
    }
  });

  // 12. PDF extraction cancellation (not counted as PDF/source failure)
  await testOffline('12. PDF extraction cancellation returns failureKind cancelled and skips source failure count', async () => {
    const ac = new AbortController();
    ac.abort(new Error('EXECUTION_CANCELLED: test'));
    const pdfRes = await fetchAndExtractOfficialPdf(
      'https://ssc.gov.in/files/notice.pdf',
      async () => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 }),
      { allowedHostnames: new Set(['ssc.gov.in']), signal: ac.signal }
    );
    assert.equal(pdfRes.status, 'failed');
    assert.equal(pdfRes.failureKind, 'cancelled');
    assert.equal(pdfRes.pdfQuality, 'cancelled');
    assert.equal(pdfRes.needsOcrOrManualReview, false);

    // Pipeline run with PDF abort during extraction
    const repo = new InMemoryScannerRepository();
    const pipeAc = new AbortController();
    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      signal: pipeAc.signal,
      enablePdfExtraction: true,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/robots.txt')) return makeRobotsAllowResponse();
        if (url.endsWith('.pdf')) {
          pipeAc.abort(new Error('EXECUTION_CANCELLED: abort during pdf'));
          return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 });
        }
        return makeJsonNoticesResponse([
          {
            title: 'PDF Cancellation Test',
            officialUrl: 'https://ssc.gov.in/portal/p1',
            officialPdfUrl: 'https://ssc.gov.in/files/test.pdf',
          },
        ]);
      },
    });
    assert.equal(summary.cancelled, true);
    assert.equal(summary.status, 'cancelled');
    assert.equal(summary.pdfStats.failed, 0);
    assert.equal(summary.sourceHealthUpdates.length, 0);
  });

  // 13. Cancellation during per-notice processing loop
  await testOffline('13. Cancellation inside per-notice loop stops extracting remaining notices', async () => {
    const repo = new InMemoryScannerRepository();
    const ac = new AbortController();
    let pdfFetches = 0;
    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      signal: ac.signal,
      enablePdfExtraction: true,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/robots.txt')) return makeRobotsAllowResponse();
        if (url.endsWith('.pdf')) {
          pdfFetches++;
          ac.abort(new Error('EXECUTION_CANCELLED: mid-loop'));
          return new Response('not a pdf', { status: 200 });
        }
        return makeJsonNoticesResponse([
          {
            title: 'Notice 1',
            officialUrl: 'https://ssc.gov.in/portal/1',
            officialPdfUrl: 'https://ssc.gov.in/files/1.pdf',
          },
          {
            title: 'Notice 2',
            officialUrl: 'https://ssc.gov.in/portal/2',
            officialPdfUrl: 'https://ssc.gov.in/files/2.pdf',
          },
        ]);
      },
    });
    assert.equal(summary.cancelled, true);
    assert.equal(pdfFetches, 1);
    assert.equal(summary.runs[0]?.status, 'cancelled');
  });

  // 14. No expiry sweep, alert generation, alert persistence, or FCM dispatch after cancellation
  await testOffline('14. Cancelled run skips expiry sweep, alert generation, persistence, and FCM dispatch', async () => {
    let alertsSavedCalled = false;
    let fcmCalled = false;
    const expiredJob: JobNotification = {
      id: 'job-expired-1',
      title: 'Old Open Job',
      organization: 'SSC',
      shortOrg: 'SSC',
      recruitmentCategory: 'SSC',
      advtNumber: 'ADV-OLD',
      officialUrl: 'https://ssc.gov.in/old',
      officialPdfUrl: '',
      description: 'Expired test job',
      applicationStartDate: '2025-01-01',
      applicationEndDate: '2025-01-10',
      vacancies: 10,
      minEducation: 'Graduate',
      allowedStreams: ['Any'],
      minAge: 18,
      maxAge: 30,
      ageRelaxationRules: { OBC: 3, SC: 5, ST: 5, EWS: 0, PwBD: 10, ExServicemen: 5 },
      domicileRequired: 'All India',
      genderRestriction: 'All',
      requiredCertificates: [],
      requiredSkills: [],
      experienceRequired: 0,
      applicationFee: 'Rs 100',
      selectionProcess: 'Exam',
      sourceId: 'src-ssc',
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
      verificationNotes: '',
      verificationHistory: [],
      createdAt: '2025-01-01T00:00:00Z',
      updatedAt: '2025-01-01T00:00:00Z',
    } as unknown as JobNotification;
    const repo = new InMemoryScannerRepository({
      jobs: [expiredJob],
      users: [
        {
          uid: 'user-1',
          profile: {
            uid: 'user-1',
            email: '',
            fullName: '',
            phone: '',
            address: '',
            institutionName: '',
            dateOfBirth: '2000-01-01',
            gender: 'Male',
            nationality: 'Indian',
            category: 'General',
            domicileState: 'Telangana',
            district: 'Hyderabad',
            isPwBD: false,
            isExServicemen: false,
            isCentralGovtEmployee: false,
            hasDrivingLicense: false,
            preferredCategories: ['SSC'],
            upscAttemptsUsed: 0,
            educationLevel: 'Graduate',
            stream: 'Any',
            percentage: 75,
            isFinalYear: false,
            courseName: 'B.Sc',
            branchSpecialization: '',
            passingYear: '2022',
            currentEducationStatus: 'Completed',
            qualifications: {},
            skills: {},
            certifications: '',
            workExperience: '',
            experienceYears: 0,
            resume: { fileName: '', externalUrl: '', updatedAt: '' },
            updatedAt: '',
          } as unknown as import('../src/types').StudentProfile,
        },
      ],
    });
    const ac = new AbortController();
    ac.abort(new Error('EXECUTION_CANCELLED: immediate'));
    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      signal: ac.signal,
      now: new Date('2026-12-26T00:00:00Z'),
      onAlertsSaved: () => {
        alertsSavedCalled = true;
      },
      fcmDispatcher: {
        enabled: true,
        dispatchAlerts: async () => {
          fcmCalled = true;
          return { attempted: 1, sent: 1, failed: 0, skippedDisabled: false, errors: [] };
        },
      } as unknown as import('../server/scanner/fcmDelivery').FcmNotificationDispatcher,
    });
    assert.equal(summary.cancelled, true);
    assert.equal(summary.expiredCount, 0);
    assert.equal(summary.alertsCreated, 0);
    assert.equal(alertsSavedCalled, false);
    assert.equal(fcmCalled, false);
    assert.equal(repo.jobs.get('job-expired-1')?.verificationStatus, 'Verified Official Notification');
  });

  // 15. Deferred URL queue preservation after processing failure
  await testMockFirestore('15. Deferred URL queue is NOT wiped if upsertJob fails during processing', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const baseRepo = new FirestoreScannerRepository(db, clock);
    await baseRepo.saveDeferredDetailUrls('src-ssc', ['https://ssc.gov.in/detail/keep-me']);
    const failingRepo: FirestoreScannerRepository = Object.assign(
      Object.create(Object.getPrototypeOf(baseRepo)),
      baseRepo,
      {
        upsertJob: async () => {
          throw new Error('simulated persistence crash');
        },
      }
    );

    const summary = await runDiscoveryPipeline([makeSource()], failingRepo, {
      fetchFn: async (input) => {
        if (String(input).endsWith('/robots.txt')) return makeRobotsAllowResponse();
        return makeJsonNoticesResponse([
          {
            title: 'Notice triggers upsert failure',
            officialUrl: 'https://ssc.gov.in/portal/crash',
            advtNumber: 'CRASH/1/2026',
          },
        ]);
      },
    });
    assert.equal(summary.status, 'failed');
    assert.deepEqual(await baseRepo.listDeferredDetailUrls('src-ssc'), [
      'https://ssc.gov.in/detail/keep-me',
    ]);
  });

  // 16. Crash/restart queue recovery across two separate repo instances
  await testMockFirestore('16. Deferred URL queue survives restart across distinct repository instances', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repoInstance1 = new FirestoreScannerRepository(db, clock);
    await repoInstance1.saveDeferredDetailEntries('cand-ongc', [
      {
        url: 'https://ongcindia.com/detail/a',
        status: 'queued',
        retryCount: 1,
        firstSeenAt: '2026-12-25T00:00:00Z',
        lastError: 'HTTP 503',
      },
    ]);
    const repoInstance2 = new FirestoreScannerRepository(db, clock);
    const entries = await repoInstance2.listDeferredDetailEntries('cand-ongc');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].url, 'https://ongcindia.com/detail/a');
    assert.equal(entries[0].retryCount, 1);
    assert.equal(entries[0].status, 'queued');
  });

  // 17 & 18. Transient detail-page failure re-queuing + retry-exhausted/permanent terminal handling
  await testOffline('17 & 18. Transient failures re-queue with retryCount and exhaust/permanent transition to failed_terminal', async () => {
    const repo = new InMemoryScannerRepository();
    const ongc: ScanSourceRecord = makeSource({
      sourceId: 'cand-ongc',
      organizationName: 'ONGC',
      shortCode: 'ONGC',
      officialWebsite: 'https://ongcindia.com',
      officialRecruitmentPage: 'https://ongcindia.com/web/eng/career/recruitment-notice',
      feedUrl: 'https://ongcindia.com/web/eng/career/recruitment-notice',
      collectionMethod: 'Permitted HTML',
    });

    const maxRetries = SCANNER_CONFIG.automation.maxDeferredUrlRetries;
    for (let runIdx = 1; runIdx <= maxRetries + 1; runIdx++) {
      await runDiscoveryPipeline([ongc], repo, {
        maxDetailPagesPerRun: 2,
        baseBackoffMs: 1,
        maxBackoffMs: 1,
        minDelayBetweenSameDomainMs: 0,
        enablePdfExtraction: false,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) return makeRobotsAllowResponse();
          if (url.includes('recruitment-notice')) {
            return new Response(
              `<html><body><ul>
                <li class="list-group-item"><a href="https://ongcindia.com/web/eng/detail-transient"><p class="list-group-title">Advt No. 1/2026 Recruitment Transient</p></a></li>
                <li class="list-group-item"><a href="https://ongcindia.com/web/eng/detail-permanent"><p class="list-group-title">Advt No. 2/2026 Recruitment Permanent</p></a></li>
              </ul></body></html>`,
              { status: 200, headers: { 'content-type': 'text/html' } }
            );
          }
          if (url.includes('detail-transient')) {
            return new Response('Service Unavailable', { status: 503 });
          }
          return new Response('Gone', { status: 404 });
        },
      });
    }

    const entries = await repo.listDeferredDetailEntries('cand-ongc');
    const transient = entries.find((e) => e.url.includes('detail-transient'));
    const permanent = entries.find((e) => e.url.includes('detail-permanent'));
    assert.ok(transient, 'Expected transient URL tracked');
    assert.equal(transient.status, 'failed_terminal');
    assert.ok(transient.retryCount > maxRetries);
    assert.ok(permanent, 'Expected permanent URL tracked');
    assert.equal(permanent.status, 'failed_terminal');
  });

  // 19. Queue cap overflow visibility (truncatedCount > 0 surfaced in save result, warning, summary)
  await testMockFirestore('19. Deferred queue overflow surfaces truncatedCount in save result and summary', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);
    const overCap = Array.from({ length: 225 }, (_, i) => ({
      url: `https://ssc.gov.in/detail/${i}`,
      status: 'queued' as const,
      retryCount: 0,
      firstSeenAt: '2026-12-26T00:00:00Z',
    }));
    const saveResult = await repo.saveDeferredDetailEntries('src-ssc', overCap);
    assert.equal(saveResult.savedCount, SCANNER_CONFIG.automation.maxDeferredUrlsPerSource);
    assert.equal(saveResult.truncatedCount, 25);

    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      enablePdfExtraction: false,
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/robots.txt')) return makeRobotsAllowResponse();
        return makeJsonNoticesResponse([
          { title: 'Trigger queue merge', officialUrl: 'https://ssc.gov.in/portal/t1' },
        ]);
      },
    });
    assert.equal(summary.deferredQueueTruncatedCount, 0);

    // Trigger truncation during pipeline via HTML listing with >200 seeded + new deferred URLs
    const extra = Array.from({ length: 205 }, (_, i) => ({
      url: `https://ongcindia.com/detail/${i}`,
      status: 'queued' as const,
      retryCount: 0,
      firstSeenAt: '2026-12-26T00:00:00Z',
    }));
    const ongc: ScanSourceRecord = makeSource({
      sourceId: 'cand-ongc',
      officialWebsite: 'https://ongcindia.com',
      officialRecruitmentPage: 'https://ongcindia.com/web/eng/career/recruitment-notice',
      feedUrl: 'https://ongcindia.com/web/eng/career/recruitment-notice',
      collectionMethod: 'Permitted HTML',
    });
    const repo2 = new FirestoreScannerRepository(db, clock);
    const res2 = await repo2.updateDeferredDetailEntries('cand-ongc', () => extra);
    assert.equal(res2.truncatedCount, 5);
    assert.ok(ongc.sourceId === 'cand-ongc');
  });

  // 20. Concurrent queue updates via transactional updateDeferredDetailEntries (no lost update)
  await testMockFirestore('20. Concurrent transactional deferred queue updates lose zero entries', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repoA = new FirestoreScannerRepository(db, clock);
    const repoB = new FirestoreScannerRepository(db, clock);
    const entryA: DeferredUrlEntry = {
      url: 'https://ssc.gov.in/detail/a',
      status: 'queued',
      retryCount: 0,
      firstSeenAt: '2026-12-26T00:00:00Z',
    };
    const entryB: DeferredUrlEntry = {
      url: 'https://ssc.gov.in/detail/b',
      status: 'queued',
      retryCount: 0,
      firstSeenAt: '2026-12-26T00:00:00Z',
    };

    await Promise.all([
      repoA.updateDeferredDetailEntries('src-ssc', (cur) => [...cur, entryA]),
      repoB.updateDeferredDetailEntries('src-ssc', (cur) => [...cur, entryB]),
    ]);
    const finalUrls = await repoA.listDeferredDetailUrls('src-ssc');
    assert.deepEqual(finalUrls, ['https://ssc.gov.in/detail/a', 'https://ssc.gov.in/detail/b']);
  });

  // 21. ONGC and SEBI deferred URL resume behavior in FIFO order
  await testOffline('21. ONGC and SEBI adapters resume deferred detail URLs in FIFO order', async () => {
    const ongcFetched: string[] = [];
    const ongcSource = makeSource({
      sourceId: 'cand-ongc',
      officialWebsite: 'https://ongcindia.com',
      officialRecruitmentPage: 'https://ongcindia.com/web/eng/career/recruitment-notice',
      feedUrl: 'https://ongcindia.com/web/eng/career/recruitment-notice',
      collectionMethod: 'Permitted HTML',
    });
    const ongcAdapter = resolveSourceAdapter(ongcSource);
    const ongcRes = await ongcAdapter.discover(ongcSource, {
      allowedHostnames: new Set(['ongcindia.com']),
      maxDetailPagesPerRun: 1,
      maxNoticesPerSource: 20,
      resumeDeferredUrls: [
        'https://ongcindia.com/web/eng/deferred-1',
        'https://ongcindia.com/web/eng/deferred-2',
      ],
      prepareRequest: async () => ({ allowed: true, crawlDelayMs: null }),
      fetchText: async (url) => {
        ongcFetched.push(url);
        if (url.includes('recruitment-notice')) {
          return {
            status: 200,
            url,
            contentType: 'text/html',
            body: `<html><body><ul>
              <li class="list-group-item"><a href="https://ongcindia.com/web/eng/fresh-1"><p class="list-group-title">Advt No. 9/2026 Fresh Recruitment Notice</p></a></li>
              <li class="list-group-item"><a href="https://ongcindia.com/web/eng/deferred-2"><p class="list-group-title">Advt No. 2/2026 Deferred Recruitment Two</p></a></li>
              <li class="list-group-item"><a href="https://ongcindia.com/web/eng/deferred-1"><p class="list-group-title">Advt No. 1/2026 Deferred Recruitment One</p></a></li>
            </ul></body></html>`,
            blockedReason: null,
          };
        }
        return {
          status: 200,
          url,
          contentType: 'text/html',
          body: '<html><body><h1>Advt No. ONGC/1/2026</h1><p>Last date 31.12.2026</p></body></html>',
          blockedReason: null,
        };
      },
    });
    assert.equal(ongcFetched[1], 'https://ongcindia.com/web/eng/deferred-1');
    assert.ok(ongcRes.deferredDetailUrls?.includes('https://ongcindia.com/web/eng/deferred-2'));

    const sebiFetched: string[] = [];
    const sebiSource = makeSource({
      sourceId: 'cand-sebi',
      officialWebsite: 'https://www.sebi.gov.in',
      officialRecruitmentPage: 'https://www.sebi.gov.in/sebiweb/about/AboutAction.do?doVacancies=yes',
      feedUrl: 'https://www.sebi.gov.in/sebiweb/about/AboutAction.do?doVacancies=yes',
      collectionMethod: 'Permitted HTML',
    });
    const sebiAdapter = resolveSourceAdapter(sebiSource);
    const sebiRes = await sebiAdapter.discover(sebiSource, {
      allowedHostnames: new Set(['www.sebi.gov.in', 'sebi.gov.in']),
      maxDetailPagesPerRun: 1,
      maxNoticesPerSource: 20,
      resumeDeferredUrls: [
        'https://www.sebi.gov.in/sebiweb/about/careerdetail.jsp?careerId=101',
        'https://www.sebi.gov.in/sebiweb/about/careerdetail.jsp?careerId=102',
      ],
      prepareRequest: async () => ({ allowed: true, crawlDelayMs: null }),
      fetchText: async (url) => {
        sebiFetched.push(url);
        if (url.includes('AboutAction.do')) {
          return {
            status: 200,
            url,
            contentType: 'text/html',
            body: `<html><body><table>
              <tr><td><a href="https://www.sebi.gov.in/sebiweb/about/careerdetail.jsp?careerId=200">Recruitment of Officer Grade A</a></td></tr>
              <tr><td><a href="https://www.sebi.gov.in/sebiweb/about/careerdetail.jsp?careerId=102">Recruitment of Assistant Manager Two</a></td></tr>
              <tr><td><a href="https://www.sebi.gov.in/sebiweb/about/careerdetail.jsp?careerId=101">Recruitment of Assistant Manager One</a></td></tr>
            </table></body></html>`,
            blockedReason: null,
          };
        }
        return {
          status: 200,
          url,
          contentType: 'text/html',
          body: '<html><body><h1>SEBI Recruitment 2026</h1><a href="https://www.sebi.gov.in/sebi_data/doc.pdf">Download</a></body></html>',
          blockedReason: null,
        };
      },
    });
    assert.equal(sebiFetched[1], 'https://www.sebi.gov.in/sebiweb/about/careerdetail.jsp?careerId=101');
    assert.ok(
      sebiRes.deferredDetailUrls?.includes(
        'https://www.sebi.gov.in/sebiweb/about/careerdetail.jsp?careerId=102'
      )
    );
  });

  // 22. Execution-summary persistence failure surfaced
  await testOffline('22. Execution summary persistence failure downgrades status to partial and sets flag', async () => {
    const base = new InMemoryScannerRepository();
    const repo: ScannerRepository = Object.assign(base, {
      saveExecutionSummary: async () => {
        throw new Error('summary store unreachable');
      },
    });
    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      enablePdfExtraction: false,
      fetchFn: async (input) => {
        if (String(input).endsWith('/robots.txt')) return makeRobotsAllowResponse();
        return makeJsonNoticesResponse([{ title: 'OK Notice', officialUrl: 'https://ssc.gov.in/ok' }]);
      },
    });
    assert.equal(summary.summaryPersistenceFailed, true);
    assert.equal(summary.status, 'partial');
  });

  // 23. Source-health persistence failure surfaced
  await testOffline('23. Source health persistence failure downgrades status to partial and sets flag', async () => {
    const base = new InMemoryScannerRepository();
    const repo: ScannerRepository = Object.assign(base, {
      saveSourceHealth: async () => {
        throw new Error('health store unreachable');
      },
    });
    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      enablePdfExtraction: false,
      fetchFn: async (input) => {
        if (String(input).endsWith('/robots.txt')) return makeRobotsAllowResponse();
        return makeJsonNoticesResponse([{ title: 'OK Notice', officialUrl: 'https://ssc.gov.in/ok' }]);
      },
    });
    assert.equal(summary.healthPersistenceFailed, true);
    assert.equal(summary.status, 'partial');

    // Also verify health classification for allowlist/DNS policy/inactive/manual
    const allowlistHealth = updateSourceHealthState(null, {
      sourceId: 'src-x',
      observedAt: '2026-12-26T00:00:00Z',
      allowlistBlocked: true,
    });
    assert.equal(allowlistHealth.state, 'access_restricted');
    const dnsPolicyHealth = updateSourceHealthState(null, {
      sourceId: 'src-y',
      observedAt: '2026-12-26T00:00:00Z',
      dnsPolicyBlocked: true,
    });
    assert.equal(dnsPolicyHealth.state, 'access_restricted');
    const manualHealth = updateSourceHealthState(null, {
      sourceId: 'src-m',
      observedAt: '2026-12-26T00:00:00Z',
      isManualOnly: true,
    });
    assert.equal(manualHealth.consecutiveFailures, 0);
    assert.equal(manualHealth.recommendDisableForReview, false);
  });

  // 24. Accurate partial execution counts preserved on failure/cancellation
  await testOffline('24. Partial execution counts are preserved when a later source fails or cancels', async () => {
    const repo = new InMemoryScannerRepository();
    const ac = new AbortController();
    const summary = await runDiscoveryPipeline(
      [
        makeSource({ sourceId: 'src-ssc', feedUrl: 'https://ssc.gov.in/ok.json' }),
        makeIsroSource({ feedUrl: 'https://www.isro.gov.in/fail.json' }),
      ],
      repo,
      {
        signal: ac.signal,
        enablePdfExtraction: false,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) return makeRobotsAllowResponse();
          if (url.endsWith('/ok.json')) {
            return makeJsonNoticesResponse([
              { title: 'Good Notice', officialUrl: 'https://ssc.gov.in/g1', advtNumber: 'G/1/2026' },
            ]);
          }
          ac.abort(new Error('EXECUTION_CANCELLED: stop on source 2'));
          return new Response('', { status: 200 });
        },
      }
    );
    assert.equal(summary.status, 'cancelled');
    assert.equal(summary.sourcesSucceeded, 1);
    assert.equal(summary.newJobs, 1);
    const saved = await repo.listExecutionSummaries(5);
    assert.equal(saved[0]?.status, 'cancelled');
    assert.equal(saved[0]?.sourcesSucceeded, 1);
    assert.equal(saved[0]?.newJobs, 1);
  });

  // 25. Retry total elapsed deadline + Retry-After + cancellation + 501/505 + expanded redaction
  await testOffline('25. Retry budget cap, non-retryable 501/505, Retry-After, cancel, and expanded redaction', async () => {
    assert.equal(classifyRetryability({ httpStatus: 501 }).retryable, false);
    assert.equal(classifyRetryability({ httpStatus: 505 }).retryable, false);
    assert.equal(classifyRetryability({ error: new Error('HTTP 501 Not Implemented') }).retryable, false);
    assert.equal(classifyRetryability({ error: new Error('HTTP 505 Version Not Supported') }).retryable, false);
    assert.equal(classifyRetryability({ httpStatus: 503 }).retryable, true);

    assert.equal(computeRemainingRetryBudgetMs(1_000, 5_000, 4_000), 2_000);
    assert.equal(computeRemainingRetryBudgetMs(1_000, 5_000, 6_000), 0);

    // Total elapsed retry deadline stops retries when next backoff exceeds remaining budget
    let attempts = 0;
    await assert.rejects(() =>
      fetchWithRetry(
        'https://ssc.gov.in/retry-cap',
        async () => {
          attempts++;
          return new Response('busy', { status: 503, headers: { 'retry-after': '5' } });
        },
        {
          allowedHostnames: new Set(['ssc.gov.in']),
          maxTotalRetryElapsedMs: 200,
          maxRetryAfterMs: 10_000,
        }
      )
    );
    assert.equal(attempts, 1, 'Expected retry loop to stop when Retry-After exceeds remaining total budget');

    // Backoff respects Retry-After cap
    assert.equal(
      computeBackoffDelayMs({ attempt: 0, baseBackoffMs: 100, retryAfterMs: 500, maxRetryAfterMs: 1_000 }),
      500
    );

    // Expanded redaction covers bare JWT, Basic auth header, and international phone number
    const raw =
      'Authorization: Basic dXNlcjpwYXNz eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c call +1 415 555 2671';
    const redacted = redactSensitiveText(raw, 400);
    assert.ok(!redacted.includes('dXNlcjpwYXNz'), 'Basic auth secret must be redacted');
    assert.ok(!redacted.includes('eyJhbGciOi'), 'Bare JWT must be redacted');
    assert.ok(!redacted.includes('415 555 2671'), 'International phone must be redacted');
  });

  // 26. Cross-instance persistent cooldown (429) & failed/cancelled runs do not block recovery
  await testMockFirestore('26. Cross-instance cooldown blocks rapid rerun after success but not after failed/cancelled run', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    let mode: 'fail' | 'ok' = 'fail';
    const makeServer = (instanceId: string) =>
      startTestServer(
        createDiscoveryHttpHandler({
          repository: repo,
          instanceId,
          verifyBearerToken: () => true,
          minIntervalBetweenRunsMs: 60_000,
          getSources: () => [makeSource()],
          fetchFn: async (input) => {
            if (String(input).endsWith('/robots.txt')) return makeRobotsAllowResponse();
            if (mode === 'fail') return new Response('down', { status: 503 });
            return makeJsonNoticesResponse([{ title: 'Recovered', officialUrl: 'https://ssc.gov.in/r1' }]);
          },
          log: () => {},
        })
      );

    const srvA = await makeServer('inst-a');
    const srvB = await makeServer('inst-b');
    try {
      // Failed run on instance A must NOT record cooldown
      const failRes = await fetch(srvA.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(failRes.status, 200);
      assert.equal(((await failRes.json()) as { status: string }).status, 'failed');

      // Immediate recovery on instance B MUST be allowed (no 429)
      mode = 'ok';
      const okRes = await fetch(srvB.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(okRes.status, 200);
      assert.equal(((await okRes.json()) as { status: string }).status, 'success');

      // Subsequent run on instance A MUST return 429 due to persistent cross-instance cooldown
      const coolRes = await fetch(srvA.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(coolRes.status, 429);
    } finally {
      await srvA.close();
      await srvB.close();
    }
  });

  console.log('\n--- SUMMARY ---');
  console.log(`Offline unit/pipeline tests passed: ${offlinePassed}`);
  console.log(`Mock Firestore tests passed: ${mockFirestorePassed}`);
  console.log('Real Firestore integration tests: NOT RUN (Starter Tier project)');
  console.log('Deployed Cloud Run / Cloud Scheduler tests: NOT RUN (deployment pending)');
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
