/**
 * NaukriSync — Stage 1 Integrity & Security Regression Suite
 *
 * Covers all 11 required Stage 1 regression tests using deterministic mocks only:
 *   1. Stale-token deletion is rejected after a worker loses its fence
 *   2. Fencing errors propagate from stale-token cleanup and are never swallowed
 *   3. runDiscoveryPipeline passes the active fenced token provider (not raw constructor repo)
 *   4. Cloud Run dispatch routes through runDiscoveryPipeline preserving ownership, cancellation,
 *      delivery-ledger integration, and ledger persistence failure surfacing
 *   5. Firestore cleanupNotificationLedger reaches eligible expired records past >pageSize unresolved records
 *   6. Both Firestore and InMemory cleanup implementations preserve ineligible records
 *   7. Pagination advances deterministically and respects maxDeletes
 *   8. Fence loss mid-cleanup prevents subsequent deletions
 *   9. Cancellation during retry backoff prevents another network send while legitimate transient retries work
 *  10. Identical alert IDs belonging to different users are independently processed (userId:alertId dedup)
 *  11. Invalid token/user path IDs are rejected and stale-token error codes are normalized case-insensitively
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createEmptyProfile } from '../src/data/indianStates';
import type { JobNotification, StudentProfile } from '../src/types';
import { createCloudRunApp } from '../server/scanner/cloudRunEntrypoint';
import {
  FcmNotificationDispatcher,
  hashTokenKey,
  type FcmLogEntry,
  type FcmMessagingClient,
  type FcmTokenProvider,
} from '../server/scanner/fcmDelivery';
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
import type { DailyUserAlert, RegisteredUserRecord, ScanSourceRecord } from '../server/scanner/scannerConfig';
import { InMemoryScannerRepository, runDiscoveryPipeline } from '../server/scanner/scannerService';

const FIXED_NOW = new Date('2026-12-28T06:00:00.000Z');
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

class FakeTimestamp implements FirestoreTimestampLike {
  constructor(private readonly ms: number) {}
  toDate(): Date {
    return new Date(this.ms);
  }
}

function createClock(startIso: string): TimestampFactory & { tick(ms: number): void; getNow(): Date } {
  let ms = Date.parse(startIso);
  return {
    now: () => new FakeTimestamp(ms),
    fromDate: (d: Date) => new FakeTimestamp(d.getTime()),
    tick: (delta: number) => {
      ms += delta;
    },
    getNow: () => new Date(ms),
  };
}

class Stage1FakeFirestore implements FirestoreLikeClient {
  public readonly store = new Map<string, Map<string, Record<string, unknown>>>();
  public queryLog: Array<{
    path: string;
    filters: Array<{ field: string; op: string; value: unknown }>;
    orderField?: string;
    orderDir?: 'asc' | 'desc';
    startAfterId?: string;
    limitCount?: number;
  }> = [];
  private txChain: Promise<unknown> = Promise.resolve();

  private ensureCol(path: string): Map<string, Record<string, unknown>> {
    let col = this.store.get(path);
    if (!col) {
      col = new Map();
      this.store.set(path, col);
    }
    return col;
  }

  private makeDocRef(colPath: string, docId: string): FirestoreDocRefLike {
    const col = this.ensureCol(colPath);
    return {
      id: docId,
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
      limitCount?: number;
      startAfterId?: string;
      orderField?: string;
      orderDir?: 'asc' | 'desc';
      filters?: Array<{ field: string; op: string; value: unknown }>;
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
      where: (field, op, value) =>
        makeQuery({
          ...state,
          filters: [...(state.filters ?? []), { field, op, value }],
        }),
      orderBy: (field, dir = 'asc') => makeQuery({ ...state, orderField: field, orderDir: dir }),
      async get(): Promise<FirestoreQuerySnapshotLike> {
        self.queryLog.push({
          path: colPath,
          filters: state.filters ?? [],
          orderField: state.orderField,
          orderDir: state.orderDir,
          startAfterId: state.startAfterId,
          limitCount: state.limitCount,
        });
        const col = self.ensureCol(colPath);
        let entries = Array.from(col.entries());
        for (const f of state.filters ?? []) {
          entries = entries.filter(([, data]) => {
            const actual = data[f.field];
            if (actual === undefined || actual === null) return false;
            if (f.op === '==') return actual === f.value;
            if (f.op === '!=') return actual !== f.value;
            if (f.op === '<') return String(actual) < String(f.value);
            if (f.op === '<=') return String(actual) <= String(f.value);
            if (f.op === '>') return String(actual) > String(f.value);
            if (f.op === '>=') return String(actual) >= String(f.value);
            return true;
          });
        }
        if (state.orderField) {
          const field = state.orderField;
          const mult = state.orderDir === 'desc' ? -1 : 1;
          entries.sort(([idA, a], [idB, b]) => {
            const av =
              a[field] && typeof a[field] === 'object' && 'toDate' in (a[field] as object)
                ? (a[field] as FirestoreTimestampLike).toDate().toISOString()
                : String(a[field] ?? '');
            const bv =
              b[field] && typeof b[field] === 'object' && 'toDate' in (b[field] as object)
                ? (b[field] as FirestoreTimestampLike).toDate().toISOString()
                : String(b[field] ?? '');
            const cmp = av.localeCompare(bv);
            if (cmp !== 0) return cmp * mult;
            return idA.localeCompare(idB) * mult;
          });
        }
        if (state.startAfterId) {
          const idx = entries.findIndex(([id]) => id === state.startAfterId);
          if (idx >= 0) entries = entries.slice(idx + 1);
        }
        if (state.limitCount !== undefined) entries = entries.slice(0, state.limitCount);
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
      ...makeQuery({}),
      doc: (docId: string) => self.makeDocRef(colPath, docId),
    };
  }

  collection(path: string): FirestoreCollectionRefLike {
    return this.makeColRef(path);
  }

  batch(): FirestoreWriteBatchLike {
    const ops: Array<() => Promise<unknown>> = [];
    const batch: FirestoreWriteBatchLike = {
      set(ref, data, options) {
        ops.push(() => ref.set(data, options));
        return batch;
      },
      delete(ref) {
        ops.push(() => ref.delete());
        return batch;
      },
      async commit() {
        for (const op of ops) await op();
      },
    };
    return batch;
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = async () => {
      const staged: Array<() => Promise<unknown>> = [];
      const tx: FirestoreTransactionLike = {
        get: (ref) => ref.get(),
        set: (ref, data, options) => {
          staged.push(() => ref.set(data, options));
          return tx;
        },
        create: (ref, data) => {
          staged.push(() => ref.create(data));
          return tx;
        },
        update: (ref, data) => {
          staged.push(() => ref.update(data));
          return tx;
        },
        delete: (ref) => {
          staged.push(() => ref.delete());
          return tx;
        },
      };
      const result = await fn(tx);
      for (const op of staged) await op();
      return result;
    };
    const next = this.txChain.then(run, run);
    this.txChain = next.catch(() => {});
    return next;
  }
}

function makeEligibleProfile(): StudentProfile {
  return {
    ...createEmptyProfile(),
    fullName: 'Stage 1 Candidate',
    email: 'stage1@example.com',
    phone: '9876543210',
    dateOfBirth: '2000-05-15',
    gender: 'Male',
    nationality: 'Indian',
    category: 'General',
    domicileState: 'Maharashtra',
    educationLevel: 'Graduate',
    currentEducationStatus: 'Completed',
    stream: 'Engineering',
    courseName: 'B.Tech',
    branchSpecialization: 'Computer Science',
    percentage: 75,
    experienceYears: 2,
  };
}

function makeJob(overrides: Partial<JobNotification> = {}): JobNotification {
  return {
    id: 's1-ssc-2026',
    title: 'SSC Combined Graduate Level 2026',
    department: 'DoPT',
    postName: 'Inspector',
    organization: 'Staff Selection Commission',
    shortOrg: 'SSC',
    recruitmentCategory: 'SSC',
    advtNumber: 'SSC/CGL/2026',
    level: 'Central',
    state: 'All India',
    district: '',
    jobLocation: 'All India',
    eligibleStates: 'All India',
    domicileRuleSummary: 'Indian Citizens',
    vacancies: 1500,
    payScale: 'Level 7',
    notificationDate: '2026-12-01',
    publicationDate: '2026-12-01',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-01-20',
    examDateLabel: 'March 2027',
    ageCutoffDate: '2027-01-01',
    educationCutoffDate: '2027-01-01',
    minAge: 18,
    maxAgeGeneral: 30,
    ageRelaxations: { 'OBC-NCL': 3, SC: 5, ST: 5, EWS: 0, PwBD: 10, ExServicemen: 3 },
    minEducation: 'Graduate',
    allowedStreams: ['Any'],
    courseAndBranchRequirements: 'Any graduation degree',
    minPercentageGeneral: 60,
    minPercentageReserved: 55,
    allowsFinalYear: false,
    experienceRequiredYears: 0,
    experienceNote: '',
    requiredSkills: [],
    requiredDocuments: [],
    genderRestriction: 'Any',
    feeGeneral: 100,
    feeOBC: 100,
    feeEWS: 100,
    feeSCST: 0,
    feeFemaleExempt: true,
    feePwBDExempt: true,
    selectionStages: ['Tier-I'],
    summary: 'Official recruitment notification.',
    officialUrl: 'https://ssc.gov.in/notice/cgl-2026',
    officialPdfUrl: 'https://ssc.gov.in/files/cgl-2026.pdf',
    applicationUrl: 'https://ssc.gov.in/apply/cgl-2026',
    sourceId: 'src-ssc',
    portalSourceName: 'SSC',
    lastVerifiedDate: '2026-12-01',
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    verificationNotes: '',
    verifiedByUid: 'admin-1',
    verifiedByEmail: 'admin@example.com',
    verificationHistory: [],
    ...overrides,
  };
}

function makeAlert(userId: string, alertId: string, jobId = 's1-ssc-2026'): DailyUserAlert {
  return {
    id: alertId,
    userId,
    jobId,
    title: 'Official SSC Notice',
    message: 'Check official recruitment notification.',
    category: 'match',
    priority: 'high',
    date: '2026-12-28',
    officialUrl: 'https://ssc.gov.in/notice/cgl-2026',
    read: false,
    isDemo: false,
    reasons: ['Matches eligibility profile'],
    channels: ['push'],
    createdAt: FIXED_NOW.toISOString(),
  };
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const offlineMockFetch: typeof fetch = async (input) => {
  const u = String(input);
  if (u.endsWith('/robots.txt')) {
    return new Response('User-agent: *\nAllow: /\n', { status: 200 });
  }
  return new Response(JSON.stringify({ notifications: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

const SKIPPED_MANUAL_SOURCE: ScanSourceRecord = {
  sourceId: 'src-manual-noop',
  organizationName: 'Test Org',
  officialWebsite: 'https://ssc.gov.in/',
  officialRecruitmentPage: 'https://ssc.gov.in/recruitment',
  collectionMethod: 'Manual PDF Review',
  active: true,
};

async function run() {
  // 1 & 2. Stale-token deletion rejected after fence loss & fencing errors propagate (never swallowed)
  await test('1-2. Stale-token deletion is rejected after fence loss and EXECUTION_CANCELLED propagates without being swallowed', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const lockA = await baseRepo.acquireExecutionLock('daily-discovery', 'worker-a', 30_000, clock.getNow());
    assert.equal(lockA.acquired, true);
    if (!lockA.acquired) return;
    const fencedA = baseRepo.withExecutionFence({
      lockKey: 'daily-discovery',
      ownerId: 'worker-a',
      fencingToken: lockA.fencingToken!,
      nowFn: () => clock.getNow(),
    });

    await db.collection('users').doc('u1').collection('fcmTokens').doc('tok-stale').set({
      token: 'stale_fcm_token_abcdefghijklmnopqrstuvwxyz1234',
    });

    const logs: FcmLogEntry[] = [];
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        // Simulate worker-a losing its lock right after FCM returns a stale-token response
        clock.tick(60_000);
        await baseRepo.acquireExecutionLock('daily-discovery', 'worker-b', 30_000, clock.getNow());
        return {
          successCount: 0,
          failureCount: payload.tokens.length,
          responses: payload.tokens.map(() => ({
            success: false,
            error: { code: 'messaging/registration-token-not-registered' },
          })),
        };
      },
    };

    const dispatcher = new FcmNotificationDispatcher(baseRepo, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
      log: (e) => logs.push(e),
    });

    await assert.rejects(
      () => dispatcher.dispatchAlerts([makeAlert('u1', 'a1')], { tokenProvider: fencedA }),
      /EXECUTION_CANCELLED: fencing check failed/
    );

    // Token MUST remain intact in Firestore
    const tokSnap = await db.collection('users').doc('u1').collection('fcmTokens').doc('tok-stale').get();
    assert.equal(tokSnap.exists, true, 'Stale worker must NOT delete FCM token after losing fence');

    // Error must NOT be swallowed as fcm_stale_token_cleanup_failed or user_isolation_error
    assert.equal(logs.some((l) => l.event === 'fcm_stale_token_cleanup_failed'), false);
    assert.equal(logs.some((l) => l.event === 'fcm_user_dispatch_isolated'), false);
  });

  // 2b. assertDispatchActive prevents calling deleteStaleFcmTokens at all when assertOwnership fails
  await test('2b. assertDispatchActive blocks deleteStaleFcmTokens invocation when ownership is lost before cleanup', async () => {
    let owned = true;
    let deleteCalled = false;
    const provider: FcmTokenProvider = {
      async listUserFcmTokens() {
        return [{ tokenId: 'tok-1', token: 'fcm_token_abcdefghijklmnopqrstuvwxyz123456' }];
      },
      async deleteStaleFcmTokens() {
        deleteCalled = true;
        return 1;
      },
    };
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        owned = false; // displaced before cleanup step
        return {
          successCount: 0,
          failureCount: payload.tokens.length,
          responses: payload.tokens.map(() => ({
            success: false,
            error: { code: 'messaging/registration-token-not-registered' },
          })),
        };
      },
    };
    const dispatcher = new FcmNotificationDispatcher(provider, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
    });

    await assert.rejects(
      () =>
        dispatcher.dispatchAlerts([makeAlert('u1', 'a1')], {
          assertOwnership: () => {
            if (!owned) throw new Error('EXECUTION_CANCELLED: fencing check failed — lock lost');
          },
        }),
      /EXECUTION_CANCELLED: fencing check failed/
    );
    assert.equal(deleteCalled, false, 'deleteStaleFcmTokens must not even be invoked once ownership is lost');
  });

  // 3. runDiscoveryPipeline passes active fenced token provider instead of raw constructor-injected provider
  await test('3. runDiscoveryPipeline passes the active fenced token provider rather than raw constructor repo', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const lock = await baseRepo.acquireExecutionLock('daily-discovery', 'worker-a', 30_000, clock.getNow());
    assert.equal(lock.acquired, true);
    if (!lock.acquired) return;
    const fencedRepo = baseRepo.withExecutionFence({
      lockKey: 'daily-discovery',
      ownerId: 'worker-a',
      fencingToken: lock.fencingToken!,
      nowFn: () => clock.getNow(),
    });

    await baseRepo.upsertJob(makeJob(), 'hash-s1');
    await db.collection('users').doc('u-pipe').set({
      ...makeEligibleProfile(),
      fullName: 'Pipeline User',
      email: 'pipe@example.com',
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    });
    await db.collection('users').doc('u-pipe').collection('fcmTokens').doc('tok-bad').set({
      token: 'pipe_stale_token_abcdefghijklmnopqrstuvwxyz1234',
    });

    let rawProviderDeleteCalled = false;
    const rawProvider: FcmTokenProvider = {
      async listUserFcmTokens() {
        return [{ tokenId: 'tok-bad', token: 'pipe_stale_token_abcdefghijklmnopqrstuvwxyz1234' }];
      },
      async deleteStaleFcmTokens() {
        rawProviderDeleteCalled = true;
        return 1;
      },
    };
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        return {
          successCount: 0,
          failureCount: payload.tokens.length,
          responses: payload.tokens.map(() => ({
            success: false,
            error: { code: 'messaging/registration-token-not-registered' },
          })),
        };
      },
    };
    const dispatcher = new FcmNotificationDispatcher(rawProvider, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
    });

    const summary = await runDiscoveryPipeline([], fencedRepo, {
      now: FIXED_NOW,
      fcmDispatcher: dispatcher,
    });
    assert.equal(rawProviderDeleteCalled, false, 'Raw constructor provider must NOT be used when pipeline repo implements FCM token methods');
    assert.equal(summary.fcmReport?.staleTokensRemoved, 1);
    const snap = await db.collection('users').doc('u-pipe').collection('fcmTokens').doc('tok-bad').get();
    assert.equal(snap.exists, false, 'Fenced pipeline repo should delete the stale token while holding valid fence');
  });

  // 4. Cloud Run dispatch routes through runDiscoveryPipeline preserving ownership, cancellation, ledger & persistence failures
  await test('4. Cloud Run routes fcmDispatcher through runDiscoveryPipeline preserving executionId, signal, ownership, and ledger failure surfacing', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    await baseRepo.upsertJob(makeJob({ id: 'cr-job-1' }), 'cr-hash-1');
    await db.collection('users').doc('u-cr').set({
      ...makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    });
    await db.collection('users').doc('u-cr').collection('fcmTokens').doc('tok-cr').set({
      token: 'cloudrun_token_abcdefghijklmnopqrstuvwxyz123456',
    });

    // Wrap recordNotificationLedgerStatus to simulate a ledger write failure on the first push alert
    const origRecordLedger = baseRepo.recordNotificationLedgerStatus.bind(baseRepo);
    const origWithFence = baseRepo.withExecutionFence.bind(baseRepo);
    let ledgerCalls = 0;
    baseRepo.withExecutionFence = (fence) => {
      const scoped = origWithFence(fence);
      scoped.recordNotificationLedgerStatus = async (userId, alertId, update) => {
        ledgerCalls++;
        if (update.channel === 'push' && update.status === 'delivered') {
          return { updated: false, reason: 'injected_ledger_failure' };
        }
        return origRecordLedger(userId, alertId, update);
      };
      return scoped;
    };

    const capturedSignals: Array<AbortSignal | undefined> = [];
    const capturedExecIds: Array<string | undefined> = [];
    let sendCalls = 0;
    const rawUnusedProvider: FcmTokenProvider = {
      async listUserFcmTokens() {
        throw new Error('Should use fenced repo token provider via runDiscoveryPipeline!');
      },
      async deleteStaleFcmTokens() {
        throw new Error('Should use fenced repo token provider via runDiscoveryPipeline!');
      },
    };
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        sendCalls++;
        return {
          successCount: payload.tokens.length,
          failureCount: 0,
          responses: payload.tokens.map(() => ({ success: true, messageId: 'm-1' })),
        };
      },
    };
    const dispatcher = new FcmNotificationDispatcher(rawUnusedProvider, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
    });
    const origDispatch = dispatcher.dispatchAlerts.bind(dispatcher);
    dispatcher.dispatchAlerts = async (alerts, runtimeOptions) => {
      capturedSignals.push(runtimeOptions?.signal);
      capturedExecIds.push(runtimeOptions?.executionId);
      assert.equal(typeof runtimeOptions?.assertOwnership, 'function');
      assert.equal(typeof runtimeOptions?.onDeliveryRecord, 'function');
      assert.ok(runtimeOptions?.tokenProvider, 'Expected fenced tokenProvider from runDiscoveryPipeline');
      return origDispatch(alerts, runtimeOptions);
    };

    baseRepo.listActiveSources = async () => [SKIPPED_MANUAL_SOURCE];
    const app = createCloudRunApp({
      repository: baseRepo,
      verifyBearerToken: () => true,
      fcmDispatcher: dispatcher,
      fetchFn: offlineMockFetch,
      requireTransactionalFencing: true,
      log: () => {},
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await postJson(
        `http://127.0.0.1:${port}/internal/run-discovery`,
        { onlyAutomatable: true, enablePdfExtraction: false },
        { authorization: 'Bearer test-ok' }
      );
      assert.equal(res.status, 200);
      assert.equal(sendCalls, 1, 'Expected single pipeline-integrated dispatch');
      assert.equal(capturedSignals.length, 1);
      assert.ok(capturedSignals[0] instanceof AbortSignal, 'Expected AbortSignal propagated from Cloud Run');
      assert.ok(capturedExecIds[0], 'Expected executionId propagated from Cloud Run');
      assert.ok(ledgerCalls >= 1, 'Expected delivery ledger callback invoked');
      assert.equal(res.json.deliveryLedgerPersistenceFailed, true, 'Ledger persistence failure must surface in HTTP response');
      assert.ok(Number(res.json.deliveryPersistenceFailures) >= 1);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  // 5, 6, 7. Firestore cleanupNotificationLedger avoids starvation, preserves ineligible records, paginates deterministically, respects maxDeletes
  await test('5-7. Firestore cleanupNotificationLedger reaches expired records past >pageSize unresolved docs, preserves ineligible, paginates deterministically, and caps at maxDeletes', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const repo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const col = db.collection('notificationDeliveryLedger');
    const now = new Date('2027-06-01T00:00:00.000Z');

    // Seed 125 unresolved/ambiguous/missing-expiry/future docs that sort alphabetically BEFORE expired docs ("000-...")
    for (let i = 0; i < 40; i++) {
      const id = `000-pending-${String(i).padStart(3, '0')}`;
      await col.doc(id).set({ ledgerId: id, userId: 'u1', alertId: id, status: 'pending' });
    }
    for (let i = 0; i < 30; i++) {
      const id = `000-partial-${String(i).padStart(3, '0')}`;
      await col.doc(id).set({ ledgerId: id, userId: 'u1', alertId: id, status: 'partial' });
    }
    for (let i = 0; i < 25; i++) {
      const id = `000-retryable-${String(i).padStart(3, '0')}`;
      await col.doc(id).set({ ledgerId: id, userId: 'u1', alertId: id, status: 'failed_retryable' });
    }
    for (let i = 0; i < 15; i++) {
      const id = `000-ambig-${String(i).padStart(3, '0')}`;
      await col.doc(id).set({
        ledgerId: id,
        userId: 'u1',
        alertId: id,
        status: 'failed_permanent',
        ambiguousTokenKeys: [hashTokenKey(`tok_${i}_abcdefghijklmnopqrstuvwxyz123`)],
      });
    }
    for (let i = 0; i < 15; i++) {
      const id = `000-noexp-${String(i).padStart(3, '0')}`;
      await col.doc(id).set({ ledgerId: id, userId: 'u1', alertId: id, status: 'delivered' });
    }
    for (let i = 0; i < 5; i++) {
      const id = `000-emptyexp-${String(i).padStart(3, '0')}`;
      await col.doc(id).set({ ledgerId: id, userId: 'u1', alertId: id, status: 'delivered', retentionExpiresAt: '' });
    }
    await col.doc('000-future').set({
      ledgerId: '000-future',
      userId: 'u1',
      alertId: '000-future',
      status: 'delivered',
      retentionExpiresAt: '2028-01-01T00:00:00.000Z',
    });

    // Seed 120 expired resolved docs sorting AFTER ("zzz-...") with staggered retentionExpiresAt
    for (let i = 0; i < 120; i++) {
      const id = `zzz-exp-${String(i).padStart(3, '0')}`;
      const exp = new Date(Date.parse('2027-01-01T00:00:00.000Z') + i * 3_600_000).toISOString();
      await col.doc(id).set({
        ledgerId: id,
        userId: 'u1',
        alertId: id,
        status: 'delivered',
        retentionExpiresAt: exp,
      });
    }

    db.queryLog = [];
    // maxDeletes=105 triggers pagination (pageSize=100, then page 2 starting after cursor)
    const first = await repo.cleanupNotificationLedger(now, 105);
    assert.equal(first.deletedCount, 105, 'Must delete exactly maxDeletes expired records across pages');
    assert.ok(db.queryLog.length >= 2, 'Expected cursor pagination across multiple pages');
    assert.ok(db.queryLog[1].startAfterId, 'Expected second page to use startAfter cursor');
    assert.equal(db.queryLog[0].orderField, 'retentionExpiresAt');

    // Oldest 105 expired records deleted first; newest 15 remain
    assert.equal((await col.doc('zzz-exp-000').get()).exists, false);
    assert.equal((await col.doc('zzz-exp-104').get()).exists, false);
    assert.equal((await col.doc('zzz-exp-105').get()).exists, true);
    assert.equal((await col.doc('zzz-exp-119').get()).exists, true);

    // Every single ineligible record preserved
    assert.equal((await col.doc('000-pending-000').get()).exists, true);
    assert.equal((await col.doc('000-partial-000').get()).exists, true);
    assert.equal((await col.doc('000-retryable-000').get()).exists, true);
    assert.equal((await col.doc('000-ambig-000').get()).exists, true);
    assert.equal((await col.doc('000-noexp-000').get()).exists, true);
    assert.equal((await col.doc('000-emptyexp-000').get()).exists, true);
    assert.equal((await col.doc('000-future').get()).exists, true);

    // Second pass deletes remaining 15 expired records cleanly
    const second = await repo.cleanupNotificationLedger(now, 105);
    assert.equal(second.deletedCount, 15);
    assert.equal((await col.doc('zzz-exp-119').get()).exists, false);
  });

  // 5b & 6b. InMemoryScannerRepository cleanupNotificationLedger avoids starvation, sorts deterministically, preserves ineligible
  await test('5b-6b. InMemoryScannerRepository cleanupNotificationLedger reaches expired records past >maxDeletes unresolved docs and sorts deterministically', async () => {
    const repo = new InMemoryScannerRepository();
    const now = new Date('2027-06-01T00:00:00.000Z');

    for (let i = 0; i < 20; i++) {
      repo.notificationLedger.set(`pending-${i}`, {
        ledgerId: `pending-${i}`,
        userId: 'u1',
        alertId: `p-${i}`,
        jobId: 'j1',
        category: 'match',
        channel: 'push',
        status: i % 3 === 0 ? 'pending' : i % 3 === 1 ? 'partial' : 'failed_retryable',
        attempts: 1,
        firstAttemptedAt: '2026-12-01T00:00:00.000Z',
        lastAttemptedAt: '2026-12-01T00:00:00.000Z',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
    }
    repo.notificationLedger.set('exp-newer', {
      ledgerId: 'exp-newer',
      userId: 'u1',
      alertId: 'exp-newer',
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      firstAttemptedAt: '2026-12-01T00:00:00.000Z',
      lastAttemptedAt: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      retentionExpiresAt: '2027-03-01T00:00:00.000Z',
    });
    repo.notificationLedger.set('exp-older', {
      ledgerId: 'exp-older',
      userId: 'u1',
      alertId: 'exp-older',
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      firstAttemptedAt: '2026-12-01T00:00:00.000Z',
      lastAttemptedAt: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      retentionExpiresAt: '2027-01-01T00:00:00.000Z',
    });

    const res = await repo.cleanupNotificationLedger(now, 1);
    assert.equal(res.deletedCount, 1);
    assert.equal(res.skippedUnresolved, 20);
    assert.equal(repo.notificationLedger.has('exp-older'), false, 'Oldest expired record must be deleted first');
    assert.equal(repo.notificationLedger.has('exp-newer'), true, 'maxDeletes=1 must preserve newer expired record');
    assert.equal(repo.notificationLedger.has('pending-0'), true);
  });

  // 8. Fence loss mid-cleanup stops all subsequent deletions
  await test('8. Fence loss mid-cleanup stops all subsequent ledger deletions immediately', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2027-06-01T00:00:00.000Z');
    const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const lockA = await baseRepo.acquireExecutionLock('daily-discovery', 'worker-a', 30_000, clock.getNow());
    assert.equal(lockA.acquired, true);
    if (!lockA.acquired) return;
    const fencedA = baseRepo.withExecutionFence({
      lockKey: 'daily-discovery',
      ownerId: 'worker-a',
      fencingToken: lockA.fencingToken!,
      nowFn: () => clock.getNow(),
    });

    const col = db.collection('notificationDeliveryLedger');
    for (let i = 0; i < 5; i++) {
      const id = `exp-${i}`;
      await col.doc(id).set({
        ledgerId: id,
        userId: 'u1',
        alertId: id,
        status: 'delivered',
        retentionExpiresAt: new Date(Date.parse('2027-01-01T00:00:00.000Z') + i * 1_000).toISOString(),
      });
    }

    // Displace worker-a right after the first delete commits
    const origRunTx = db.runTransaction.bind(db);
    let txCount = 0;
    db.runTransaction = async <T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> => {
      txCount++;
      const res = await origRunTx(fn);
      if (txCount === 1) {
        clock.tick(60_000);
        await baseRepo.acquireExecutionLock('daily-discovery', 'worker-b', 30_000, clock.getNow());
      }
      return res;
    };

    await assert.rejects(
      () => fencedA.cleanupNotificationLedger(undefined, 10),
      /EXECUTION_CANCELLED: fencing check failed/
    );

    // Only exp-0 deleted; exp-1..exp-4 must remain untouched
    assert.equal((await col.doc('exp-0').get()).exists, false);
    for (let i = 1; i < 5; i++) {
      assert.equal((await col.doc(`exp-${i}`).get()).exists, true);
    }
  });

  // 9. Cancellation during retry backoff prevents another network send (and transient retries still succeed when active)
  await test('9. Cancellation during retry backoff aborts immediately without another network send, while active transient retries succeed', async () => {
    const provider: FcmTokenProvider = {
      async listUserFcmTokens() {
        return [{ tokenId: 't1', token: 'retry_token_abcdefghijklmnopqrstuvwxyz123456' }];
      },
      async deleteStaleFcmTokens() {
        return 0;
      },
    };

    // Case A: abort during retry backoff
    const ac = new AbortController();
    let abortSendCalls = 0;
    const abortMessaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        abortSendCalls++;
        return {
          successCount: 0,
          failureCount: payload.tokens.length,
          responses: payload.tokens.map(() => ({
            success: false,
            error: { code: 'messaging/server-unavailable' },
          })),
        };
      },
    };
    const abortDispatcher = new FcmNotificationDispatcher(provider, abortMessaging, {
      enabled: true,
      maxRetries: 2,
      baseBackoffMs: 500,
      sleepFn: async () => {
        ac.abort(new Error('EXECUTION_CANCELLED: aborted during backoff'));
      },
    });
    await assert.rejects(
      () => abortDispatcher.dispatchAlerts([makeAlert('u1', 'a-retry-abort')], { signal: ac.signal }),
      /EXECUTION_CANCELLED: aborted during backoff/
    );
    assert.equal(abortSendCalls, 1, 'No retry network send allowed after cancellation during backoff');

    // Case B: active legitimate transient retry still succeeds
    let okSendCalls = 0;
    const okMessaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        okSendCalls++;
        if (okSendCalls === 1) {
          return {
            successCount: 0,
            failureCount: payload.tokens.length,
            responses: payload.tokens.map(() => ({
              success: false,
              error: { code: 'messaging/server-unavailable' },
            })),
          };
        }
        return {
          successCount: payload.tokens.length,
          failureCount: 0,
          responses: payload.tokens.map(() => ({ success: true, messageId: 'ok-after-retry' })),
        };
      },
    };
    const okDispatcher = new FcmNotificationDispatcher(provider, okMessaging, {
      enabled: true,
      maxRetries: 2,
      baseBackoffMs: 1,
      sleepFn: async () => {},
    });
    const okReport = await okDispatcher.dispatchAlerts([makeAlert('u1', 'a-retry-ok')]);
    assert.equal(okSendCalls, 2);
    assert.equal(okReport.retriesPerformed, 1);
    assert.deepEqual(okReport.deliveredAlertIds, ['a-retry-ok']);
  });

  // 10. Identical alert IDs belonging to different users are independently processed
  await test('10. Identical alert IDs for different users are never suppressed across users by external alreadyDispatchedAlertIds', async () => {
    const provider: FcmTokenProvider = {
      async listUserFcmTokens(userId) {
        return [{ tokenId: `tok-${userId}`, token: `token_${userId}_abcdefghijklmnopqrstuvwxyz1234` }];
      },
      async deleteStaleFcmTokens() {
        return 0;
      },
    };
    const sentTo: string[] = [];
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        sentTo.push(...payload.tokens);
        return {
          successCount: payload.tokens.length,
          failureCount: 0,
          responses: payload.tokens.map(() => ({ success: true, messageId: 'ok' })),
        };
      },
    };
    const dispatcher = new FcmNotificationDispatcher(provider, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
      // User u-a already received shared-alert; bare "shared-alert" must NOT suppress u-b
      alreadyDispatchedAlertIds: new Set(['u-a:shared-alert', 'shared-alert']),
    });
    const report = await dispatcher.dispatchAlerts([
      makeAlert('u-a', 'shared-alert'),
      makeAlert('u-b', 'shared-alert'),
    ]);
    assert.equal(report.skippedDuplicates, 1, 'Only u-a:shared-alert should be skipped');
    assert.deepEqual(report.deliveredAlertIds, ['shared-alert']);
    assert.equal(sentTo.length, 1);
    assert.ok(sentTo[0].includes('u-b'), 'u-b must still receive shared-alert');
  });

  // 11. Invalid token/user path IDs are rejected & stale-token codes normalized case-insensitively
  await test('11. Invalid token/user path IDs are rejected and mixed-case stale-token error codes are normalized', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const repo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });

    assert.deepEqual(await repo.listUserFcmTokens('bad/user'), []);
    assert.equal(await repo.deleteStaleFcmTokens('bad/user', ['tok-1']), 0);
    await db.collection('users').doc('u-safe').collection('fcmTokens').doc('tok-good').set({
      token: 'safe_token_abcdefghijklmnopqrstuvwxyz123456',
    });
    assert.equal(await repo.deleteStaleFcmTokens('u-safe', ['../evil', 'a/b', '']), 0);
    assert.equal((await db.collection('users').doc('u-safe').collection('fcmTokens').doc('tok-good').get()).exists, true);

    const logs: FcmLogEntry[] = [];
    const deletedIds: string[] = [];
    const provider: FcmTokenProvider = {
      async listUserFcmTokens() {
        return [
          { tokenId: 'tok-mixed-case', token: 'mixed_case_token_abcdefghijklmnopqrstuvwxyz1' },
          { tokenId: 'bad/id', token: 'invalid_id_token_abcdefghijklmnopqrstuvwxyz1' },
        ];
      },
      async deleteStaleFcmTokens(_userId, ids) {
        deletedIds.push(...ids);
        return ids.length;
      },
    };
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        return {
          successCount: 0,
          failureCount: payload.tokens.length,
          responses: payload.tokens.map(() => ({
            success: false,
            error: { code: 'Messaging/Registration-Token-Not-Registered' },
          })),
        };
      },
    };
    const dispatcher = new FcmNotificationDispatcher(provider, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
      log: (e) => logs.push(e),
    });
    const report = await dispatcher.dispatchAlerts([makeAlert('u-safe', 'a-norm')]);
    assert.equal(report.invalidTokensDetected, 2);
    assert.deepEqual(deletedIds, ['tok-mixed-case'], 'Only safe tokenId should be passed to deleteStaleFcmTokens');
    assert.equal(logs.some((l) => l.event === 'fcm_invalid_path_id_rejected'), true);
  });

  // 12. Custom onAlertsPersisted receives only frozen read-only data (no dispatcher) while pipeline dispatch & ledger stay connected
  await test('12. Custom onAlertsPersisted cannot access or invoke raw FcmNotificationDispatcher while pipeline dispatch and ledger remain connected', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    await baseRepo.upsertJob(makeJob({ id: 'cb-job-1' }), 'cb-hash-1');
    await db.collection('users').doc('u-cb').set({
      ...makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: true, dailyDigest: false } },
    });
    await db.collection('users').doc('u-cb').collection('fcmTokens').doc('tok-cb').set({
      token: 'callback_safe_token_abcdefghijklmnopqrstuvwxyz123',
    });

    let sendCalls = 0;
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        sendCalls++;
        return {
          successCount: payload.tokens.length,
          failureCount: 0,
          responses: payload.tokens.map(() => ({ success: true, messageId: 'cb-msg-1' })),
        };
      },
    };
    const rawUnusedProvider: FcmTokenProvider = {
      async listUserFcmTokens() {
        throw new Error('Raw tokenProvider should never be used during pipeline execution');
      },
      async deleteStaleFcmTokens() {
        throw new Error('Raw tokenProvider should never be used during pipeline execution');
      },
    };
    const dispatcher = new FcmNotificationDispatcher(rawUnusedProvider, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
    });

    baseRepo.listActiveSources = async () => [SKIPPED_MANUAL_SOURCE];
    const receivedArgs: unknown[][] = [];
    const app = createCloudRunApp({
      repository: baseRepo,
      verifyBearerToken: () => true,
      fcmDispatcher: dispatcher,
      fetchFn: offlineMockFetch,
      requireTransactionalFencing: true,
      log: () => {},
      onAlertsPersisted: (...args: unknown[]) => {
        receivedArgs.push(args);
      },
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await postJson(
        `http://127.0.0.1:${port}/internal/run-discovery`,
        { onlyAutomatable: true, enablePdfExtraction: false },
        { authorization: 'Bearer test-ok' }
      );
      assert.equal(res.status, 200);
      assert.equal(sendCalls, 1, 'Standard pipeline dispatch must occur exactly once');
      assert.equal(receivedArgs.length, 1);

      const args = receivedArgs[0];
      assert.equal(args.length, 2, 'onAlertsPersisted must receive strictly 2 args (no dispatcher)');
      const alerts = args[0] as readonly Record<string, unknown>[];
      const summary = args[1] as Record<string, unknown>;
      assert.equal(Object.isFrozen(alerts), true);
      assert.ok(alerts.length >= 1);
      assert.equal(Object.isFrozen(alerts[0]), true);
      assert.equal(Object.isFrozen(summary), true);
      assert.equal('dispatchAlerts' in summary, false);
      assert.equal('tokenProvider' in summary, false);
      assert.equal(typeof (summary as { dispatchAlerts?: unknown }).dispatchAlerts, 'undefined');
      assert.ok(summary.executionId);
      assert.ok(Number(summary.alertsCreated) >= 1);
      assert.ok(Number(summary.ledgerRecordsWritten) >= 1);
      assert.equal(summary.deliveryLedgerPersistenceFailed, false);
      const fcm = summary.fcm as Record<string, unknown>;
      assert.ok(fcm && Object.isFrozen(fcm));
      assert.equal(fcm.mode, 'live_sent');
      assert.equal(fcm.deliveredCount, 1);

      // Delivery ledger persisted push delivery in Firestore
      const ledgerCol = db.store.get('notificationDeliveryLedger');
      assert.ok(ledgerCol && ledgerCol.size >= 1, 'Expected delivery ledger record in Firestore');
      const hasPushDelivered = Array.from(ledgerCol.values()).some(
        (doc) => doc.channel === 'push' && doc.status === 'delivered'
      );
      assert.equal(hasPushDelivered, true);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }

    // Verify onAlertsPersisted also runs safely when fcmDispatcher is omitted
    const db2 = new Stage1FakeFirestore();
    const repo2 = new FirestoreScannerRepository(db2, clock, { maxRetries: 0 });
    await repo2.upsertJob(makeJob({ id: 'cb-job-2' }), 'cb-hash-2');
    await db2.collection('users').doc('u-cb2').set({
      ...makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: false, dailyDigest: false } },
    });
    repo2.listActiveSources = async () => [SKIPPED_MANUAL_SOURCE];
    const noFcmArgs: unknown[][] = [];
    const appNoFcm = createCloudRunApp({
      repository: repo2,
      verifyBearerToken: () => true,
      fetchFn: offlineMockFetch,
      requireTransactionalFencing: true,
      log: () => {},
      onAlertsPersisted: (...args: unknown[]) => {
        noFcmArgs.push(args);
      },
    });
    const server2 = appNoFcm.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server2.once('listening', () => r()));
    try {
      const port = (server2.address() as AddressInfo).port;
      const res = await postJson(
        `http://127.0.0.1:${port}/internal/run-discovery`,
        { onlyAutomatable: true, enablePdfExtraction: false },
        { authorization: 'Bearer test-ok' }
      );
      assert.equal(res.status, 200);
      assert.equal(noFcmArgs.length, 1);
      assert.equal(noFcmArgs[0].length, 2);
      assert.equal('fcm' in (noFcmArgs[0][1] as Record<string, unknown>), false);
    } finally {
      server2.closeAllConnections?.();
      server2.close();
    }
  });

  // 13. Callback failures are surfaced and recorded without triggering extra dispatch
  await test('13. onAlertsPersisted failure is surfaced as HTTP 500 with failed summary and no extra FCM dispatch', async () => {
    const db = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const baseRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    await baseRepo.upsertJob(makeJob({ id: 'cbfail-job-1' }), 'cbfail-hash-1');
    await db.collection('users').doc('u-cbfail').set({
      ...makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: true, dailyDigest: false } },
    });
    await db.collection('users').doc('u-cbfail').collection('fcmTokens').doc('tok-cbfail').set({
      token: 'cbfail_token_abcdefghijklmnopqrstuvwxyz123456',
    });

    let sendCalls = 0;
    const messaging: FcmMessagingClient = {
      async sendEachForMulticast(payload) {
        sendCalls++;
        return {
          successCount: payload.tokens.length,
          failureCount: 0,
          responses: payload.tokens.map(() => ({ success: true, messageId: 'ok' })),
        };
      },
    };
    const dispatcher = new FcmNotificationDispatcher(baseRepo, messaging, {
      enabled: true,
      maxRetries: 0,
      sleepFn: async () => {},
    });
    baseRepo.listActiveSources = async () => [SKIPPED_MANUAL_SOURCE];
    const logs: Array<{ severity: string; event: string }> = [];
    const app = createCloudRunApp({
      repository: baseRepo,
      verifyBearerToken: () => true,
      fcmDispatcher: dispatcher,
      fetchFn: offlineMockFetch,
      requireTransactionalFencing: true,
      log: (entry) => logs.push({ severity: entry.severity, event: entry.event }),
      onAlertsPersisted: async () => {
        throw new Error('custom_callback_boom');
      },
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await postJson(
        `http://127.0.0.1:${port}/internal/run-discovery`,
        { onlyAutomatable: true, enablePdfExtraction: false },
        { authorization: 'Bearer test-ok' }
      );
      assert.equal(res.status, 500);
      assert.equal(res.json.ok, false);
      assert.equal(sendCalls, 1, 'Callback failure must not cause a second FCM dispatch');
      assert.equal(logs.some((l) => l.event === 'discovery_run_failed' && l.severity === 'ERROR'), true);
      const summaries = await baseRepo.listExecutionSummaries(5);
      assert.equal(summaries.length >= 1, true);
      assert.equal(summaries[0].status, 'failed');
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  // 14. Cancellation and fencing loss prevent both dispatch and onAlertsPersisted callback
  await test('14. Cancellation and fencing loss prevent FCM dispatch and onAlertsPersisted invocation', async () => {
    // Case A: external cancellation signal already aborted
    const dbCancel = new Stage1FakeFirestore();
    const clock = createClock('2026-12-28T06:00:00.000Z');
    const repoCancel = new FirestoreScannerRepository(dbCancel, clock, { maxRetries: 0 });
    await repoCancel.upsertJob(makeJob({ id: 'cancel-job-1' }), 'cancel-hash-1');
    await dbCancel.collection('users').doc('u-cancel').set({
      ...makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: true, dailyDigest: false } },
    });
    await dbCancel.collection('users').doc('u-cancel').collection('fcmTokens').doc('tok-cancel').set({
      token: 'cancel_token_abcdefghijklmnopqrstuvwxyz123456',
    });

    let cancelSendCalls = 0;
    let cancelCallbackCalls = 0;
    const cancelDispatcher = new FcmNotificationDispatcher(
      repoCancel,
      {
        async sendEachForMulticast(payload) {
          cancelSendCalls++;
          return {
            successCount: payload.tokens.length,
            failureCount: 0,
            responses: payload.tokens.map(() => ({ success: true, messageId: 'no' })),
          };
        },
      },
      { enabled: true, maxRetries: 0, sleepFn: async () => {} }
    );
    const ac = new AbortController();
    ac.abort(new Error('EXECUTION_CANCELLED: shutdown requested'));
    repoCancel.listActiveSources = async () => [SKIPPED_MANUAL_SOURCE];
    const appCancel = createCloudRunApp({
      repository: repoCancel,
      verifyBearerToken: () => true,
      fcmDispatcher: cancelDispatcher,
      fetchFn: offlineMockFetch,
      signal: ac.signal,
      timeoutSettlementMs: 50,
      requireTransactionalFencing: true,
      log: () => {},
      onAlertsPersisted: () => {
        cancelCallbackCalls++;
      },
    });
    const serverCancel = appCancel.listen(0, '127.0.0.1');
    await new Promise<void>((r) => serverCancel.once('listening', () => r()));
    try {
      const port = (serverCancel.address() as AddressInfo).port;
      const res = await postJson(
        `http://127.0.0.1:${port}/internal/run-discovery`,
        { onlyAutomatable: true, enablePdfExtraction: false },
        { authorization: 'Bearer test-ok' }
      );
      assert.equal(res.status, 504);
      assert.equal(cancelSendCalls, 0);
      assert.equal(cancelCallbackCalls, 0);
    } finally {
      serverCancel.closeAllConnections?.();
      serverCancel.close();
    }

    // Case B: distributed lock lost right after persisting alerts, before FCM dispatch / callback
    const dbFence = new Stage1FakeFirestore();
    const clockFence = createClock(new Date(Date.now()).toISOString());
    const repoFence = new FirestoreScannerRepository(dbFence, clockFence, { maxRetries: 0 });
    repoFence.listActiveSources = async () => [SKIPPED_MANUAL_SOURCE];
    await repoFence.upsertJob(makeJob({ id: 'fence-job-1' }), 'fence-hash-1');
    await dbFence.collection('users').doc('u-fence').set({
      ...makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: true, dailyDigest: false } },
    });
    await dbFence.collection('users').doc('u-fence').collection('fcmTokens').doc('tok-fence').set({
      token: 'fence_token_abcdefghijklmnopqrstuvwxyz123456',
    });

    const origWithFence = repoFence.withExecutionFence.bind(repoFence);
    repoFence.withExecutionFence = (fence) => {
      const scoped = origWithFence(fence);
      const origSaveWithCreated = scoped.saveUserAlertsWithCreated.bind(scoped);
      scoped.saveUserAlertsWithCreated = async (alerts) => {
        // Simulate another worker taking over the lock immediately before the fenced alert transaction commits
        const stealAt = new Date(Date.now() + 600_000);
        const stealLock = await repoFence.acquireExecutionLock('daily-discovery', 'worker-stealer', 300_000, stealAt);
        assert.equal(stealLock.acquired, true, 'Expected worker-stealer to displace expired lock');
        return origSaveWithCreated(alerts);
      };
      return scoped;
    };

    let fenceSendCalls = 0;
    let fenceCallbackCalls = 0;
    const fenceDispatcher = new FcmNotificationDispatcher(
      repoFence,
      {
        async sendEachForMulticast(payload) {
          fenceSendCalls++;
          return {
            successCount: payload.tokens.length,
            failureCount: 0,
            responses: payload.tokens.map(() => ({ success: true, messageId: 'no' })),
          };
        },
      },
      { enabled: true, maxRetries: 0, sleepFn: async () => {} }
    );
    const appFence = createCloudRunApp({
      repository: repoFence,
      verifyBearerToken: () => true,
      fcmDispatcher: fenceDispatcher,
      fetchFn: offlineMockFetch,
      requireTransactionalFencing: true,
      log: () => {},
      onAlertsPersisted: () => {
        fenceCallbackCalls++;
      },
    });
    const serverFence = appFence.listen(0, '127.0.0.1');
    await new Promise<void>((r) => serverFence.once('listening', () => r()));
    try {
      const port = (serverFence.address() as AddressInfo).port;
      const res = await postJson(
        `http://127.0.0.1:${port}/internal/run-discovery`,
        { onlyAutomatable: true, enablePdfExtraction: false },
        { authorization: 'Bearer test-ok' }
      );
      assert.equal(res.status, 409);
      assert.equal(res.json.lockLost, true);
      assert.equal(fenceSendCalls, 0, 'Lost fence must prevent FCM dispatch');
      assert.equal(fenceCallbackCalls, 0, 'Lost fence must prevent onAlertsPersisted callback');
    } finally {
      serverFence.closeAllConnections?.();
      serverFence.close();
    }
  });

  console.log(`\nALL ${passed} STAGE 1 INTEGRITY & SECURITY REGRESSION TESTS PASSED.`);
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
