/**
 * Major Phase 4.14 — Daily Automation Test Suite
 *
 * Test Environment Honesty:
 *   - Category A: Pure offline unit tests (retry policy, redaction, backoff, Retry-After).
 *   - Category B: Mock Firestore tests (`FakeTransactionalFirestoreClient` with and without `runTransaction`).
 *   - Real Firestore / Cloud Run / Cloud Scheduler tests: NOT RUN (Starter Tier project, deployment pending).
 *
 * Run with: npx tsx scripts/test-major-phase414-daily-automation.ts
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
  parseRetryAfterMs,
  redactSensitiveText,
} from '../server/scanner/retryPolicy';
import { createDiscoveryHttpHandler } from '../server/scanner/cloudRunHandler';
import { SCANNER_CONFIG, type ScanSourceRecord } from '../server/scanner/scannerConfig';
import {
  fetchWithRetry,
  InMemoryScannerRepository,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';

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
          entries.sort((a, b) => {
            const av = a[1][field];
            const bv = b[1][field];
            const aVal = av instanceof FakeTimestamp ? av.toDate().getTime() : String(av ?? '');
            const bVal = bv instanceof FakeTimestamp ? bv.toDate().getTime() : String(bv ?? '');
            return aVal < bVal ? -1 * mult : aVal > bVal ? 1 * mult : 0;
          });
        }
        if (state.startAfterId) {
          const idx = entries.findIndex(([id]) => id === state.startAfterId);
          entries = idx >= 0 ? entries.slice(idx + 1) : [];
        }
        if (typeof state.limitCount === 'number') {
          entries = entries.slice(0, state.limitCount);
        }
        return {
          docs: entries.map(([id, data]) => ({
            id,
            exists: true,
            data: () => {
              if (!state.selectFields) return { ...data };
              if (state.selectFields.length === 0) return {};
              const out: Record<string, unknown> = {};
              for (const k of state.selectFields) {
                if (k in data) out[k] = data[k];
              }
              return out;
            },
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

  // Serialized atomic transaction simulation (matches Firestore optimistic isolation)
  runTransaction = this.enableTransactions
    ? async <T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> => {
        const exec = async () => {
          this.txCount++;
          const stagedWrites: Array<() => Promise<unknown>> = [];
          const tx: FirestoreTransactionLike = {
            get: (ref) => ref.get(),
            set(ref, data, options) {
              stagedWrites.push(() => ref.set(data, options));
              return tx;
            },
            create(ref, data) {
              stagedWrites.push(() => ref.create(data));
              return tx;
            },
            update(ref, data) {
              stagedWrites.push(() => ref.update(data));
              return tx;
            },
            delete(ref) {
              stagedWrites.push(() => ref.delete());
              return tx;
            },
          };
          const result = await fn(tx);
          for (const write of stagedWrites) await write();
          return result;
        };
        const next = this.txChain.then(exec, exec);
        this.txChain = next.catch(() => {});
        return next;
      }
    : undefined;
}

const SSC_SOURCE: ScanSourceRecord = {
  sourceId: 'src-ssc',
  organizationName: 'Staff Selection Commission',
  shortCode: 'SSC',
  officialWebsite: 'https://ssc.gov.in',
  officialRecruitmentPage: 'https://ssc.gov.in/home/notice-board',
  feedUrl: 'https://ssc.gov.in/api/notices.json',
  collectionMethod: 'Official API',
  active: true,
};

const ISRO_SOURCE: ScanSourceRecord = {
  sourceId: 'src-isro',
  organizationName: 'Indian Space Research Organisation',
  shortCode: 'ISRO',
  officialWebsite: 'https://www.isro.gov.in',
  officialRecruitmentPage: 'https://www.isro.gov.in/Careers.html',
  feedUrl: 'https://www.isro.gov.in/api/careers.json',
  collectionMethod: 'Official API',
  active: true,
};

async function startTestServer(handler: express.RequestHandler) {
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.all('/internal/run-discovery', handler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}/internal/run-discovery`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function run() {
  // 1. Simultaneous invocations blocked by distributed lock across two separate handler instances
  await testMockFirestore('1. Simultaneous invocations across two instances are blocked (409)', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repoA = new FirestoreScannerRepository(db, clock);
    const repoB = new FirestoreScannerRepository(db, clock);

    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFetch = r;
    });
    const slowFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) {
        await gate;
        return new Response('User-agent: *\nAllow: /\n', { status: 200 });
      }
      return new Response(JSON.stringify({ notifications: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const handlerA = createDiscoveryHttpHandler({
      repository: repoA,
      verifyBearerToken: (t) => t === 'secret-ok',
      getSources: () => [SSC_SOURCE],
      fetchFn: slowFetch,
      instanceId: 'worker-a',
    });
    const handlerB = createDiscoveryHttpHandler({
      repository: repoB,
      verifyBearerToken: (t) => t === 'secret-ok',
      getSources: () => [SSC_SOURCE],
      fetchFn: slowFetch,
      instanceId: 'worker-b',
    });

    const srvA = await startTestServer(handlerA);
    const srvB = await startTestServer(handlerB);
    try {
      const reqA = fetch(srvA.url, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-ok', 'content-type': 'application/json' },
        body: JSON.stringify({ enablePdfExtraction: false }),
      });
      // Give worker A a moment to acquire distributed lock
      await new Promise((r) => setTimeout(r, 30));

      const resB = await fetch(srvB.url, {
        method: 'POST',
        headers: { authorization: 'Bearer secret-ok', 'content-type': 'application/json' },
        body: JSON.stringify({ enablePdfExtraction: false }),
      });
      assert.equal(resB.status, 409);

      releaseFetch();
      const resA = await reqA;
      assert.equal(resA.status, 200);
      assert.ok(db.txCount >= 3, 'Expected Firestore transactions for lock acquire/contention/release');
    } finally {
      await srvA.close();
      await srvB.close();
    }
  });

  // 2. Lock ownership enforcement (only owner can renew/release)
  await testMockFirestore('2. Lock ownership prevents non-owner renewal or release', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const acq1 = await repo.acquireExecutionLock('daily-discovery', 'owner-1', 60_000, clock.getNow());
    assert.equal(acq1.acquired, true);

    assert.equal(await repo.renewExecutionLock('daily-discovery', 'owner-2', 60_000, clock.getNow()), false);
    assert.equal(await repo.renewExecutionLock('daily-discovery', 'owner-1', 60_000, clock.getNow()), true);

    const badRelease = await repo.releaseExecutionLock('daily-discovery', 'owner-2');
    assert.equal(badRelease.released, false);
    assert.equal(badRelease.reason, 'not_owner');

    const goodRelease = await repo.releaseExecutionLock('daily-discovery', 'owner-1');
    assert.equal(goodRelease.released, true);
  });

  // 3. Expired lock recovery (transactional) & fail-closed when runTransaction is unavailable
  await testMockFirestore('3. Expired lock is safely recovered transactionally and fails closed without transactions', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const first = await repo.acquireExecutionLock('daily-discovery', 'crashed-owner', 5_000, clock.getNow());
    assert.equal(first.acquired, true);

    // Before expiry: blocked
    clock.tick(3_000);
    const blocked = await repo.acquireExecutionLock('daily-discovery', 'new-owner', 5_000, clock.getNow());
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.reason, 'already_held');

    // After expiry: recovered with higher fencing token
    clock.tick(3_000);
    const recovered = await repo.acquireExecutionLock('daily-discovery', 'new-owner', 5_000, clock.getNow());
    assert.equal(recovered.acquired, true);
    assert.equal(recovered.recoveredExpiredLock, true);
    assert.ok((recovered.fencingToken ?? 0) > (first.fencingToken ?? 0));

    // Without runTransaction support: must fail closed
    const nonTxDb = new FakeTransactionalFirestoreClient(false);
    const nonTxRepo = new FirestoreScannerRepository(nonTxDb, clock);
    await assert.rejects(
      () => nonTxRepo.acquireExecutionLock('daily-discovery', 'unsafe-owner', 5_000, clock.getNow()),
      /LOCK_UNAVAILABLE/
    );
  });

  // 4. Stale lock release refusal
  await testMockFirestore('4. Stale execution cannot release a lock later acquired by a newer owner', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    await repo.acquireExecutionLock('daily-discovery', 'stale-owner', 2_000, clock.getNow());
    clock.tick(5_000);
    const newer = await repo.acquireExecutionLock('daily-discovery', 'fresh-owner', 60_000, clock.getNow());
    assert.equal(newer.acquired, true);

    const staleRelease = await repo.releaseExecutionLock('daily-discovery', 'stale-owner');
    assert.equal(staleRelease.released, false);
    assert.equal(staleRelease.reason, 'not_owner');

    // Lock must STILL be held by fresh-owner
    const contender = await repo.acquireExecutionLock('daily-discovery', 'third-owner', 60_000, clock.getNow());
    assert.equal(contender.acquired, false);
    assert.equal(contender.existingOwnerId, 'fresh-owner');
  });

  // 5. Firestore deferred URL save/load & cap
  await testMockFirestore('5. Firestore deferred URL save/load deduplicates and caps queue size', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), []);
    const many = Array.from({ length: 240 }, (_, i) => `https://ongcindia.com/detail/${i}`);
    many.push('https://ongcindia.com/detail/0'); // duplicate
    await repo.saveDeferredDetailUrls('cand-ongc', many);

    const loaded = await repo.listDeferredDetailUrls('cand-ongc');
    assert.equal(loaded.length, SCANNER_CONFIG.automation.maxDeferredUrlsPerSource);
    assert.equal(loaded[0], 'https://ongcindia.com/detail/0');
    assert.equal(loaded[loaded.length - 1], 'https://ongcindia.com/detail/199');
  });

  // 6. FIFO ordering preserved across saves and reloads
  await testMockFirestore('6. FIFO ordering preserved in Firestore deferred URL queue', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const urls = [
      'https://ongcindia.com/job/first',
      'https://ongcindia.com/job/second',
      'https://ongcindia.com/job/third',
      'https://ongcindia.com/job/second', // duplicate later must NOT reorder
    ];
    await repo.saveDeferredDetailUrls('cand-ongc', urls);
    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), [
      'https://ongcindia.com/job/first',
      'https://ongcindia.com/job/second',
      'https://ongcindia.com/job/third',
    ]);
  });

  // 7. Deferred URL persistence preserved after HTTP 503 failure
  await testMockFirestore('7. Deferred detail URLs survive HTTP 503 discovery failure intact', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const queued = ['https://ssc.gov.in/detail/1', 'https://ssc.gov.in/detail/2'];
    await repo.saveDeferredDetailUrls('src-ssc', queued);

    const failFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
      return new Response('Service Unavailable', { status: 503 });
    };

    const summary = await runDiscoveryPipeline([SSC_SOURCE], repo, {
      fetchFn: failFetch,
      baseBackoffMs: 0,
      minDelayBetweenSameDomainMs: 0,
      now: clock.getNow(),
    });
    assert.equal(summary.sourcesFailed, 1);
    assert.deepEqual(await repo.listDeferredDetailUrls('src-ssc'), queued);
  });

  // 8. Retryable vs permanent error classification
  await testOffline('8. Retry policy retries transient errors and never retries policy/permanent errors', () => {
    for (const status of [429, 500, 502, 503, 504]) {
      assert.equal(classifyRetryability({ httpStatus: status }).retryable, true, `Expected ${status} retryable`);
    }
    for (const status of [400, 401, 403, 404, 410, 418, 451]) {
      assert.equal(classifyRetryability({ httpStatus: status }).retryable, false, `Expected ${status} permanent`);
    }
    for (const msg of [
      'Blocked by policy: robots.txt Disallow /admin',
      'Blocked non-official or unsafe URL: https://evil.example',
      'Blocked DNS resolution to private IP',
      'CAPTCHA challenge detected',
      'ERR_TLS_CERT_ALTNAME_INVALID hostname mismatch',
      'Response exceeded maxResponseBytes',
      'Blocked redirect loop (non-retryable)',
      'HTTP 403 for https://example.gov.in',
      'HTTP 418 for https://rbi.org.in',
    ]) {
      assert.equal(classifyRetryability({ error: new Error(msg) }).retryable, false, `Must not retry: ${msg}`);
    }
    for (const msg of ['ECONNRESET socket hang up', 'Request timed out after 15000ms', 'ETIMEDOUT', 'HTTP 503']) {
      assert.equal(classifyRetryability({ error: new Error(msg) }).retryable, true, `Should retry: ${msg}`);
    }
    assert.equal(classifyRetryability({ httpStatus: 503, parentAborted: true }).retryable, false);
  });

  // 9. Retry limits & bounded exponential backoff with jitter
  await testOffline('9. Exponential backoff is bounded with jitter and retry count stays capped', async () => {
    const low = computeBackoffDelayMs({ attempt: 0, baseBackoffMs: 1_000, maxBackoffMs: 10_000, jitterRatio: 0.25, randomFn: () => 0 });
    const high = computeBackoffDelayMs({ attempt: 0, baseBackoffMs: 1_000, maxBackoffMs: 10_000, jitterRatio: 0.25, randomFn: () => 1 });
    assert.equal(low, 750);
    assert.equal(high, 1250);

    const capped = computeBackoffDelayMs({ attempt: 9, baseBackoffMs: 2_000, maxBackoffMs: 30_000, jitterRatio: 0.25, randomFn: () => 1 });
    assert.equal(capped, 30_000);

    let attempts = 0;
    const sleeps: number[] = [];
    await assert.rejects(
      fetchWithRetry(
        'https://ssc.gov.in/api/notices.json',
        async () => {
          attempts++;
          return new Response('down', { status: 503 });
        },
        {
          baseBackoffMs: 100,
          maxBackoffMs: 500,
          jitterRatio: 0.2,
          randomFn: () => 0.5,
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
          allowedHostnames: new Set(['ssc.gov.in']),
        }
      )
    );
    assert.equal(attempts, SCANNER_CONFIG.http.maxRetries + 1);
    assert.deepEqual(sleeps, [100, 200, 400]);

    // Permanent 403 must NOT retry
    let forbiddenAttempts = 0;
    const res403 = await fetchWithRetry(
      'https://ssc.gov.in/api/notices.json',
      async () => {
        forbiddenAttempts++;
        return new Response('forbidden', { status: 403 });
      },
      { allowedHostnames: new Set(['ssc.gov.in']), sleepFn: async () => {} }
    );
    assert.equal(res403.status, 403);
    assert.equal(forbiddenAttempts, 1);
  });

  // 10. Retry-After parsing & enforcement (seconds + HTTP-date + cap)
  await testOffline('10. Retry-After header (seconds & HTTP-date) is parsed, bounded, and honored', async () => {
    const nowMs = Date.parse('2026-12-26T00:00:00Z');
    assert.equal(parseRetryAfterMs('12', nowMs, 60_000), 12_000);
    assert.equal(parseRetryAfterMs('999', nowMs, 30_000), 30_000);
    assert.equal(parseRetryAfterMs(new Date(nowMs + 7_000).toUTCString(), nowMs, 60_000), 7_000);
    assert.equal(parseRetryAfterMs(new Date(nowMs - 5_000).toUTCString(), nowMs, 60_000), 0);
    assert.equal(parseRetryAfterMs('not-a-date', nowMs, 60_000), null);

    let call = 0;
    const sleeps: number[] = [];
    const res = await fetchWithRetry(
      'https://ssc.gov.in/api/notices.json',
      async () => {
        call++;
        if (call === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } });
        }
        return new Response('{}', { status: 200 });
      },
      {
        baseBackoffMs: 100,
        maxBackoffMs: 10_000,
        maxRetryAfterMs: 30_000,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        allowedHostnames: new Set(['ssc.gov.in']),
      }
    );
    assert.equal(res.status, 200);
    assert.deepEqual(sleeps, [5_000]);
  });

  // 11. Partial source failures isolated
  await testMockFirestore('11. Partial source failures are isolated and reported as partial', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const mixedFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
      if (url.includes('ssc.gov.in')) return new Response('down', { status: 503 });
      return new Response(JSON.stringify({ notifications: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const summary = await runDiscoveryPipeline([SSC_SOURCE, ISRO_SOURCE], repo, {
      fetchFn: mixedFetch,
      baseBackoffMs: 0,
      minDelayBetweenSameDomainMs: 0,
      now: clock.getNow(),
    });
    assert.equal(summary.status, 'partial');
    assert.equal(summary.sourcesAttempted, 2);
    assert.equal(summary.sourcesSucceeded, 1);
    assert.equal(summary.sourcesFailed, 1);
  });

  // 12. Interrupted/cancelled execution recovery & handler timeout abort
  await testMockFirestore('12. Cancelled execution stops cleanly, preserves deferred URLs, and releases lock', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    await repo.saveDeferredDetailUrls('src-isro', ['https://www.isro.gov.in/pending-1']);
    const abortController = new AbortController();

    const abortingFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('ssc.gov.in')) {
        abortController.abort(new Error('EXECUTION_CANCELLED: simulated SIGTERM'));
        throw new Error('EXECUTION_CANCELLED: simulated SIGTERM');
      }
      return new Response('User-agent: *\nAllow: /\n', { status: 200 });
    };

    const summary = await runDiscoveryPipeline([SSC_SOURCE, ISRO_SOURCE], repo, {
      fetchFn: abortingFetch,
      signal: abortController.signal,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: clock.getNow(),
    });
    assert.equal(summary.cancelled, true);
    assert.equal(summary.status, 'cancelled');
    assert.equal(summary.runs.length, 1, 'Second source must not start after abort');
    assert.equal(summary.runs[0].status, 'cancelled');
    assert.deepEqual(await repo.listDeferredDetailUrls('src-isro'), ['https://www.isro.gov.in/pending-1']);

    // HTTP handler timeout must abort & release lock cleanly
    const handler = createDiscoveryHttpHandler({
      repository: repo,
      verifyBearerToken: (t) => t === 'ok',
      getSources: () => [SSC_SOURCE],
      maxRunDurationMs: 100,
      fetchFn: async (_input, init) => {
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('EXECUTION_TIMEOUT: aborted')));
        });
        return new Response('', { status: 200 });
      },
    });
    const srv = await startTestServer(handler);
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: JSON.stringify({ enablePdfExtraction: false }),
      });
      assert.equal(res.status, 504);
      // Lock must have been released so another owner can acquire immediately
      const reacquire = await repo.acquireExecutionLock('daily-discovery', 'after-timeout', 10_000, clock.getNow());
      assert.equal(reacquire.acquired, true);
      await repo.releaseExecutionLock('daily-discovery', 'after-timeout');
    } finally {
      await srv.close();
    }
  });

  // 13. Duplicate scheduled invocation rejected (cooldown 429 + Retry-After)
  await testMockFirestore('13. Duplicate scheduled invocation within cooldown returns 429 with Retry-After', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const handler = createDiscoveryHttpHandler({
      repository: repo,
      verifyBearerToken: (t) => t === 'ok',
      getSources: () => [SSC_SOURCE],
      minIntervalBetweenRunsMs: 60_000,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        return new Response(JSON.stringify({ notifications: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const srv = await startTestServer(handler);
    try {
      const r1 = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: JSON.stringify({ enablePdfExtraction: false }),
      });
      assert.equal(r1.status, 200);
      const r2 = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: JSON.stringify({ enablePdfExtraction: false }),
      });
      assert.equal(r2.status, 429);
      assert.ok(Number(r2.headers.get('retry-after')) >= 1);
    } finally {
      await srv.close();
    }
  });

  // 14. Scan-run execution history persistence with PII/secret redaction
  await testMockFirestore('14. Execution history persists aggregate metrics with zero PII/secrets', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const leaky =
      'Failed Bearer eyJhbGciOiJIUzI1NiJ9.secret token=abc123 user@example.in +91-9876543210 https://x.gov.in?api_key=AIzaSy1234567890abcd';
    const scrubbed = redactSensitiveText(leaky, 240);
    assert.equal(scrubbed.includes('eyJhbGciOi'), false);
    assert.equal(scrubbed.includes('abc123'), false);
    assert.equal(scrubbed.includes('user@example.in'), false);
    assert.equal(scrubbed.includes('9876543210'), false);
    assert.equal(scrubbed.includes('AIzaSy'), false);

    await repo.saveExecutionSummary({
      executionId: 'exec-audit-1',
      trigger: 'scheduled_http',
      startedAt: '2026-12-26T00:00:00Z',
      completedAt: '2026-12-26T00:01:00Z',
      durationMs: 60_000,
      status: 'partial',
      sourcesTotal: 2,
      sourcesAttempted: 2,
      sourcesSucceeded: 1,
      sourcesFailed: 1,
      sourcesSkipped: 0,
      deferredUrlsCount: 3,
      newJobs: 1,
      verifiedJobs: 0,
      pendingJobs: 1,
      updatedJobs: 0,
      duplicatesSkipped: 0,
      retriesTotal: 2,
      errorCategories: { http_error: 1 },
      lastErrorSummary: leaky,
      schedulerActive: false,
      autoPublishAllowed: false,
    });

    const listed = await repo.listExecutionSummaries(5);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].executionId, 'exec-audit-1');
    assert.equal(listed[0].deferredUrlsCount, 3);
    assert.equal(listed[0].schedulerActive, false);
    assert.equal(listed[0].autoPublishAllowed, false);
    assert.equal(listed[0].lastErrorSummary?.includes('user@example.in'), false);
    assert.equal(listed[0].lastErrorSummary?.includes('eyJhbGciOi'), false);
  });

  // 15. Source health tracking & recovery (fail-closed for robots, no auto-disable on single error)
  await testMockFirestore('15. Source health tracks transient failure without disabling and recovers on success', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    // Run 1: transient 503
    await runDiscoveryPipeline([SSC_SOURCE], repo, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        return new Response('down', { status: 503 });
      },
      baseBackoffMs: 0,
      minDelayBetweenSameDomainMs: 0,
      now: clock.getNow(),
    });
    const afterFail = await repo.getSourceHealth('src-ssc');
    assert.ok(afterFail);
    assert.equal(afterFail.state, 'temporarily_unavailable');
    assert.equal(afterFail.active, true);
    assert.equal(afterFail.recommendDisableForReview, false);
    assert.equal(afterFail.consecutiveFailures, 1);

    // Run 2: clean access recovers
    clock.tick(60_000);
    await runDiscoveryPipeline([SSC_SOURCE], repo, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        return new Response(JSON.stringify({ notifications: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      baseBackoffMs: 0,
      minDelayBetweenSameDomainMs: 0,
      now: clock.getNow(),
    });
    const afterRecover = await repo.getSourceHealth('src-ssc');
    assert.ok(afterRecover);
    assert.equal(afterRecover.state, 'no_new_recruitment');
    assert.equal(afterRecover.consecutiveFailures, 0);
    assert.equal(afterRecover.consecutiveTransientErrors, 0);
    assert.ok(afterRecover.lastHealthyAt);

    // Robots 403 remains fail-closed
    await runDiscoveryPipeline([ISRO_SOURCE], repo, {
      fetchFn: async () => new Response('Forbidden', { status: 403 }),
      baseBackoffMs: 0,
      minDelayBetweenSameDomainMs: 0,
      now: clock.getNow(),
    });
    const robotsDenied = await repo.getSourceHealth('src-isro');
    assert.ok(robotsDenied);
    assert.equal(robotsDenied.state, 'robots_denied');
  });

  // 16. No scheduler activation
  await testOffline('16. Scheduler remains strictly inactive across config and pipeline summaries', async () => {
    assert.equal(SCANNER_CONFIG.automation.schedulerActive, false);
    const repo = new InMemoryScannerRepository();
    const summary = await runDiscoveryPipeline([SSC_SOURCE], repo, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        return new Response(JSON.stringify({ notifications: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      baseBackoffMs: 0,
      minDelayBetweenSameDomainMs: 0,
    });
    assert.equal(summary.schedulerActive, false);
  });

  // 17. No auto-publishing
  await testOffline('17. Auto-publish remains strictly disabled and incomplete notices stay unpublished', async () => {
    assert.equal(SCANNER_CONFIG.automation.autoPublishAllowed, false);
    const repo = new InMemoryScannerRepository();
    const summary = await runDiscoveryPipeline([SSC_SOURCE], repo, {
      enablePdfExtraction: false,
      baseBackoffMs: 0,
      minDelayBetweenSameDomainMs: 0,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        return new Response(
          JSON.stringify({
            notifications: [
              {
                title: 'SSC Notice Without Closing Date',
                officialUrl: 'https://ssc.gov.in/incomplete',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });
    assert.equal(summary.autoPublishAllowed, false);
    assert.equal(summary.verifiedJobs, 0);
    for (const job of repo.jobs.values()) {
      assert.equal(job.isPublished, false);
    }
  });

  // 18. No unauthorized invocation (fail-closed auth + method + body validation)
  await testMockFirestore('18. Endpoint fails closed on unconfigured auth, missing/invalid token, GET, and bad body', async () => {
    const db = new FakeTransactionalFirestoreClient(true);
    const clock = createClock('2026-12-26T00:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const noAuthHandler = createDiscoveryHttpHandler({ repository: repo });
    const srvNoAuth = await startTestServer(noAuthHandler);
    try {
      const r503 = await fetch(srvNoAuth.url, { method: 'POST', headers: { authorization: 'Bearer any' } });
      assert.equal(r503.status, 503);
    } finally {
      await srvNoAuth.close();
    }

    const authHandler = createDiscoveryHttpHandler({
      repository: repo,
      verifyBearerToken: (t) => t === 'valid-oidc-token',
    });
    const srv = await startTestServer(authHandler);
    try {
      assert.equal((await fetch(srv.url, { method: 'GET' })).status, 405);
      assert.equal((await fetch(srv.url, { method: 'POST' })).status, 401);
      assert.equal(
        (await fetch(srv.url, { method: 'POST', headers: { authorization: 'Bearer wrong' } })).status,
        401
      );
      assert.equal(
        (
          await fetch(srv.url, {
            method: 'POST',
            headers: { authorization: 'Bearer valid-oidc-token', 'content-type': 'application/json' },
            body: JSON.stringify({ autoPublishAllowed: true }),
          })
        ).status,
        400
      );
    } finally {
      await srv.close();
    }
  });

  console.log(
    `\nALL ${offlinePassed + mockFirestorePassed} PHASE 4.14 TESTS PASSED ` +
      `(offline=${offlinePassed}, mock-firestore=${mockFirestorePassed}, real-firestore=0 NOT RUN, deployed-cloud=0 NOT RUN).`
  );
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
