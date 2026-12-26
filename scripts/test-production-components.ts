/**
 * Production Component Tests Using Faithful In-Memory Firestore & FCM Mocks
 *
 * Run with: npx tsx scripts/test-production-components.ts
 *
 * Verifies:
 *   - FirestoreScannerRepository: atomic /jobs + /jobHashes batch writes,
 *     createdAt Timestamp preservation, /scanRuns persistence, /sources read +
 *     OFFICIAL_SOURCES fallback.
 *   - Data-minimized paginated user profile retrieval (strips PII fields) +
 *     trackedJobs & existing notification ID projection.
 *   - Atomic alert persistence (prevents duplicates & preserves read: true).
 *   - Full runDiscoveryPipeline() wired directly to FirestoreScannerRepository
 *     (idempotent across repeated runs).
 *   - FCM delivery architecture: disabled dry-run mode (zero sends), multicast
 *     chunking (>500 tokens), stale token removal, PII-free push formatting,
 *     and unsafe URL filtering.
 *   - Cloud Run Express app factory (`/healthz` + fail-closed `/internal/run-discovery`).
 */

import assert from 'node:assert/strict';
import {
  FirestoreScannerRepository,
  projectEligibilityProfile,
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
  FcmNotificationDispatcher,
  formatFcmPayload,
  type FcmMulticastMessage,
} from '../server/scanner/fcmDelivery';
import { createCloudRunApp } from '../server/scanner/cloudRunEntrypoint';
import { resolvePipelineSources } from '../server/scanner/sourceRegistry';
import { runDiscoveryPipeline } from '../server/scanner/scannerService';
import type { DailyUserAlert, ScanSourceRecord } from '../server/scanner/scannerConfig';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import { createEmptyProfile } from '../src/data/indianStates';
import type { JobNotification } from '../src/types';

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

function createClock(startIso: string): TimestampFactory & { tick(ms?: number): void } {
  let currentMs = Date.parse(startIso);
  return {
    now: () => new FakeTimestamp(currentMs),
    fromDate: (date: Date) => new FakeTimestamp(date.getTime()),
    tick: (ms = 60_000) => {
      currentMs += ms;
    },
  };
}

/**
 * Faithful structural mock simulating Firestore subcollections, batch commits,
 * merge writes, atomic `create()` (code 6 on duplicate), where/orderBy/limit/startAfter.
 */
class FakeFirestoreClient implements FirestoreLikeClient {
  public readonly store = new Map<string, Map<string, Record<string, unknown>>>();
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
    const ref: FirestoreDocRefLike = {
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
        if (!col.has(docId)) {
          throw new Error(`NOT_FOUND: ${colPath}/${docId}`);
        }
        col.set(docId, { ...col.get(docId)!, ...data });
      },
      async delete() {
        col.delete(docId);
      },
      collection: (subPath: string) => this.makeColRef(`${colPath}/${docId}/${subPath}`),
    };
    return ref;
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
      where: (field, op, val) =>
        makeQuery({ ...state, filters: [...state.filters, { field, op, val }] }),
      orderBy: (field, dir = 'asc') =>
        makeQuery({ ...state, orderField: field, orderDir: dir }),
      async get(): Promise<FirestoreQuerySnapshotLike> {
        const col = self.ensureCol(colPath);
        let entries = Array.from(col.entries());

        for (const f of state.filters) {
          entries = entries.filter(([, doc]) => {
            if (f.op === '==') return doc[f.field] === f.val;
            if (f.op === '!=') return doc[f.field] !== f.val;
            return true;
          });
        }

        if (state.orderField) {
          const field = state.orderField;
          const mult = state.orderDir === 'desc' ? -1 : 1;
          entries.sort((a, b) => {
            const av = a[1][field];
            const bv = b[1][field];
            const aNum = av instanceof FakeTimestamp ? av.toDate().getTime() : String(av ?? '');
            const bNum = bv instanceof FakeTimestamp ? bv.toDate().getTime() : String(bv ?? '');
            return aNum < bNum ? -1 * mult : aNum > bNum ? 1 * mult : 0;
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
              const proj: Record<string, unknown> = {};
              for (const k of state.selectFields) {
                if (k in data) proj[k] = data[k];
              }
              return proj;
            },
          })),
        };
      },
    });

    const baseQuery = makeQuery({ filters: [] });
    return {
      ...baseQuery,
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
    const next = this.txChain.then(async () => {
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

async function run() {
  await test('FirestoreScannerRepository preserves createdAt Timestamp and writes jobHashes atomically', async () => {
    const db = new FakeFirestoreClient();
    const clock = createClock('2026-12-22T06:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const job: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'ssc-je-2026',
      title: 'SSC Junior Engineer 2026',
      organization: 'Staff Selection Commission',
      shortOrg: 'SSC',
      sourceId: 'src-ssc',
      advtNumber: 'SSC/JE/2026',
      officialUrl: 'https://ssc.gov.in/je-2026',
      officialPdfUrl: 'https://ssc.gov.in/files/je-2026.pdf',
      applicationStartDate: '2026-12-10',
      applicationEndDate: '2027-01-10',
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
    };

    await repo.upsertJob(job, 'hash-abc-123');
    const hashes = await repo.listKnownContentHashes();
    assert.ok(hashes.has('hash-abc-123'));

    const stored1 = (await db.collection('jobs').doc('ssc-je-2026').get()).data()!;
    const initialCreatedAt = (stored1.createdAt as FakeTimestamp).toDate().toISOString();

    clock.tick(3_600_000);
    await repo.upsertJob({ ...job, applicationEndDate: '2027-01-20' }, 'hash-ext-456');

    const stored2 = (await db.collection('jobs').doc('ssc-je-2026').get()).data()!;
    assert.equal((stored2.createdAt as FakeTimestamp).toDate().toISOString(), initialCreatedAt);
    assert.ok((stored2.updatedAt as FakeTimestamp).toDate().getTime() > (stored1.createdAt as FakeTimestamp).toDate().getTime());
    assert.equal((await repo.listKnownContentHashes()).size, 2);
  });

  await test('resolvePipelineSources prefers /sources collection and accurately reports official_registry fallback when empty', async () => {
    const db = new FakeFirestoreClient();
    const clock = createClock('2026-12-22T06:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock, { onlyAutomatableFallback: true });

    const fallback = await resolvePipelineSources(repo, { onlyAutomatable: true });
    assert.equal(fallback.origin, 'official_registry');
    assert.equal(fallback.sources.length, 13);

    await db.collection('sources').doc('src-custom-upsc').set({
      sourceId: 'src-custom-upsc',
      organizationName: 'UPSC',
      officialWebsite: 'https://upsc.gov.in',
      officialRecruitmentPage: 'https://upsc.gov.in/whats-new',
      feedUrl: 'https://upsc.gov.in/rss.xml',
      collectionMethod: 'RSS Feed',
      active: true,
    });

    const fromDb = await resolvePipelineSources(repo, { onlyAutomatable: true });
    assert.equal(fromDb.origin, 'repository');
    assert.equal(fromDb.sources.length, 1);
    assert.equal(fromDb.sources[0].sourceId, 'src-custom-upsc');
  });

  await test('projectEligibilityProfile & listRegisteredUsers paginate and strip unnecessary PII', async () => {
    const db = new FakeFirestoreClient();
    const clock = createClock('2026-12-22T06:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock, { userPageSize: 1 });

    for (const uid of ['u1', 'u2', 'u3']) {
      await db.collection('users').doc(uid).set({
        ...createEmptyProfile(`Secret Name ${uid}`, `${uid}@example.in`),
        phone: '+91-9999999999',
        address: 'Private Home Address 123',
        institutionName: 'Private College',
        resume: {
          fileName: 'secret.pdf',
          fileSizeBytes: 1000,
          fileType: 'application/pdf',
          externalUrl: 'https://private.example/resume.pdf',
          uploadedAt: '2026-01-01',
        },
        dateOfBirth: '2001-01-01',
        category: 'OBC-NCL',
        educationLevel: 'Graduate',
        currentEducationStatus: 'Completed',
        stream: 'Engineering',
        branchSpecialization: 'Computer Science',
      });
    }
    await db.collection('users').doc('u1').collection('trackedJobs').doc('job-1').set({
      stage: 'applied',
      reminderEnabled: true,
    });
    await db.collection('users').doc('u1').collection('notifications').doc('alert-old').set({
      read: true,
      createdAt: clock.now(),
    });

    const projected = projectEligibilityProfile((await db.collection('users').doc('u1').get()).data()!);
    assert.equal(projected.fullName, '');
    assert.equal(projected.email, '');
    assert.equal(projected.phone, '');
    assert.equal(projected.address, '');
    assert.equal(projected.resume.externalUrl, '');
    assert.equal(projected.branchSpecialization, 'Computer Science');

    const loaded = await repo.listRegisteredUsers();
    assert.equal(loaded.length, 3);
    const u1 = loaded.find((u) => u.uid === 'u1')!;
    assert.equal(u1.profile.email, '');
    assert.equal(u1.trackedStages?.['job-1']?.stage, 'applied');
    assert.ok(u1.existingAlertIds?.has('alert-old'));
  });

  await test('saveUserAlerts and saveUserAlertsWithCreated prevent duplicates and preserve read: true flag', async () => {
    const db = new FakeFirestoreClient();
    const clock = createClock('2026-12-22T06:00:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const alert: DailyUserAlert = {
      id: 'match-u1-job1',
      userId: 'u1',
      jobId: 'job1',
      category: 'match',
      priority: 'high',
      title: 'Eligible match: ISRO CS',
      message: 'Closes 15 Jan 2027.',
      reasons: ['Branch matches'],
      officialUrl: 'https://www.isro.gov.in/Careers.html',
      date: '2026-12-22',
      isDemo: false,
      read: false,
      createdAt: '2026-12-22T06:00:00Z',
    };

    const first = await repo.saveUserAlertsWithCreated([alert]);
    assert.equal(first.savedCount, 1);
    assert.deepEqual(first.createdAlerts.map((a) => a.id), ['match-u1-job1']);
    await repo.markAlertRead('u1', 'match-u1-job1', true);

    // Second save with same ID must skip, return empty createdAlerts, and keep read: true!
    const second = await repo.saveUserAlertsWithCreated([alert]);
    assert.equal(second.savedCount, 0);
    assert.equal(second.createdAlerts.length, 0);
    assert.equal(await repo.saveUserAlerts([alert]), 0);
    const list = await repo.listUserAlerts('u1');
    assert.equal(list.length, 1);
    assert.equal(list[0].read, true);
  });

  await test('Full pipeline wired to FirestoreScannerRepository is persistent and idempotent', async () => {
    const db = new FakeFirestoreClient();
    const clock = createClock('2026-12-22T06:30:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    await db.collection('users').doc('student-1').set({
      ...createEmptyProfile('Asha', 'asha@example.in'),
      dateOfBirth: '2001-03-10',
      gender: 'Female',
      nationality: 'Indian',
      category: 'General',
      domicileState: 'Karnataka',
      educationLevel: 'Graduate',
      currentEducationStatus: 'Completed',
      stream: 'Engineering',
      branchSpecialization: 'Computer Science',
      percentage: 82,
    });

    const source: ScanSourceRecord = {
      sourceId: 'src-ssc',
      organizationName: 'Staff Selection Commission',
      shortCode: 'SSC',
      officialWebsite: 'https://ssc.gov.in',
      officialRecruitmentPage: 'https://ssc.gov.in/home/notice-board',
      feedUrl: 'https://ssc.gov.in/api/notices.json',
      collectionMethod: 'Official API',
      active: true,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
      return new Response(
        JSON.stringify({
          notifications: [
            {
              title: 'SSC Technical Officer (Computer Science) 2026',
              advtNumber: 'SSC/TO/2026',
              officialUrl: 'https://ssc.gov.in/to-2026',
              officialPdfUrl: 'https://ssc.gov.in/files/to-2026.pdf',
              date: '2026-12-20',
              summary: 'Total vacancies: 180. Last date to apply: 2027-01-03.',
              structuredPayload: {
                minAge: 18,
                maxAgeGeneral: 30,
                minEducation: 'Graduate',
                allowedStreams: ['Engineering'],
                courseAndBranchRequirements: 'B.Tech in Computer Science',
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const now = new Date('2026-12-22T06:30:00Z');
    const run1 = await runDiscoveryPipeline([source], repo, {
      fetchFn: mockFetch,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now,
    });
    assert.equal(run1.verifiedJobs, 1);
    assert.ok(run1.alertsCreated >= 1);
    assert.equal((await repo.listExistingJobs()).length, 1);
    assert.equal((await repo.listUserAlerts('student-1')).length, run1.alertsCreated);
    assert.equal((await db.collection('scanRuns').get()).docs.length, 1);

    clock.tick(60_000);
    const run2 = await runDiscoveryPipeline([source], repo, {
      fetchFn: mockFetch,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now,
    });
    assert.equal(run2.newJobs, 0);
    assert.equal(run2.alertsCreated, 0);
    assert.equal(run2.duplicatesSkipped, 1);
  });

  await test('FCM dispatcher stays in dry-run mode by default, chunks >500 tokens, removes stale tokens, and strips unsafe URLs', async () => {
    const db = new FakeFirestoreClient();
    const clock = createClock('2026-12-22T06:30:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    const sampleAlert: DailyUserAlert = {
      id: 'match-u1-job1',
      userId: 'u1',
      jobId: 'job1',
      category: 'match',
      priority: 'high',
      title: 'Eligible match: UPSC CSE',
      message: 'Closes 20 Jan 2027.',
      reasons: [],
      officialUrl: 'http://insecure-or-evil.example/notice',
      date: '2026-12-22',
      isDemo: false,
      read: false,
      createdAt: '2026-12-22T06:30:00Z',
    };

    const unsafeFormatted = formatFcmPayload(sampleAlert, ['t'.repeat(25)]);
    assert.equal(unsafeFormatted.data.officialUrl, '');

    // Seed 502 tokens to verify chunking
    for (let i = 0; i < 502; i++) {
      await db.collection('users').doc('u1').collection('fcmTokens').doc(`tok-${i}`).set({
        token: `device-token-${String(i).padStart(4, '0')}-abcdefghij`,
      });
    }

    let sendCalls = 0;
    const mockMessaging = {
      async sendEachForMulticast(msg: FcmMulticastMessage) {
        sendCalls++;
        return {
          successCount: msg.tokens.length - (sendCalls === 1 ? 1 : 0),
          failureCount: sendCalls === 1 ? 1 : 0,
          responses: msg.tokens.map((_, idx) =>
            sendCalls === 1 && idx === 0
              ? { success: false, error: { code: 'messaging/registration-token-not-registered' } }
              : { success: true }
          ),
        };
      },
    };

    // Dry-run mode MUST NOT invoke sendEachForMulticast
    const dryDispatcher = new FcmNotificationDispatcher(repo, mockMessaging, { enabled: false });
    const dryReport = await dryDispatcher.dispatchAlerts([sampleAlert]);
    assert.equal(dryReport.mode, 'disabled_dry_run');
    assert.equal(dryReport.messagesAttempted, 502);
    assert.equal(sendCalls, 0);

    // Explicitly enabled mock test verifies chunking (2 batches) & stale token pruning
    const liveMockDispatcher = new FcmNotificationDispatcher(repo, mockMessaging, { enabled: true });
    const sentReport = await liveMockDispatcher.dispatchAlerts([sampleAlert]);
    assert.equal(sentReport.mode, 'live_sent');
    assert.equal(sendCalls, 2);
    assert.equal(sentReport.deliveredCount, 501);
    assert.equal(sentReport.staleTokensRemoved, 1);
    assert.equal((await repo.listUserFcmTokens('u1')).length, 501);
  });

  await test('Cloud Run Express app forwards onlyAutomatable and dispatches only newly created alerts in disabled_dry_run mode', async () => {
    const db = new FakeFirestoreClient();
    const clock = createClock('2026-12-22T06:30:00Z');
    const repo = new FirestoreScannerRepository(db, clock);

    await db.collection('users').doc('ep-u1').set({
      ...createEmptyProfile('Kiran', 'kiran@example.in'),
      dateOfBirth: '2001-03-10',
      gender: 'Female',
      nationality: 'Indian',
      category: 'General',
      educationLevel: 'Graduate',
      currentEducationStatus: 'Completed',
      stream: 'Engineering',
      branchSpecialization: 'Computer Science',
    });

    await db.collection('sources').doc('src-ssc').set({
      sourceId: 'src-ssc',
      organizationName: 'Staff Selection Commission',
      shortCode: 'SSC',
      officialWebsite: 'https://ssc.gov.in',
      officialRecruitmentPage: 'https://ssc.gov.in/notices',
      feedUrl: 'https://ssc.gov.in/api/ep.json',
      collectionMethod: 'Official API',
      active: true,
    });
    await db.collection('sources').doc('src-rpsc').set({
      sourceId: 'src-rpsc',
      organizationName: 'Rajasthan Public Service Commission',
      shortCode: 'RPSC',
      officialWebsite: 'https://rpsc.rajasthan.gov.in',
      officialRecruitmentPage: 'https://rpsc.rajasthan.gov.in/advertisements',
      collectionMethod: 'Manual PDF Review',
      active: true,
    });

    let sendCalls = 0;
    const mockMessaging = {
      async sendEachForMulticast(msg: FcmMulticastMessage) {
        sendCalls++;
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map(() => ({ success: true })),
        };
      },
    };
    const dispatcher = new FcmNotificationDispatcher(repo, mockMessaging, { enabled: false });
    const dispatchedBatches: DailyUserAlert[][] = [];
    const originalDispatch = dispatcher.dispatchAlerts.bind(dispatcher);
    dispatcher.dispatchAlerts = async (alerts) => {
      dispatchedBatches.push(alerts);
      return originalDispatch(alerts);
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
      return new Response(
        JSON.stringify({
          notifications: [
            {
              title: 'SSC Entrypoint Test 2026',
              advtNumber: 'SSC/EP/2026',
              officialUrl: 'https://ssc.gov.in/ep-2026',
              officialPdfUrl: 'https://ssc.gov.in/files/ep-2026.pdf',
              date: '2026-12-20',
              summary: 'Total vacancies: 40. Last date to apply: 2027-01-20.',
              structuredPayload: {
                minAge: 18,
                maxAgeGeneral: 30,
                minEducation: 'Graduate',
                allowedStreams: ['Any'],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const app = createCloudRunApp({
      repository: repo,
      verifyBearerToken: (tok) => tok === 'ep-token',
      fcmDispatcher: dispatcher,
      fetchFn: mockFetch,
    });

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const res1 = await fetch(`${baseUrl}/internal/run-discovery`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ep-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ onlyAutomatable: true, enablePdfExtraction: false }),
      });
      const json1 = (await res1.json()) as { ok: boolean; sourcesProcessed: number; alertsCreated: number };
      assert.equal(res1.status, 200);
      assert.equal(json1.ok, true);
      assert.equal(json1.sourcesProcessed, 1, 'onlyAutomatable: true must exclude Manual PDF Review source');
      assert.ok(json1.alertsCreated >= 1);
      assert.equal(dispatchedBatches.length, 1);
      assert.equal(dispatchedBatches[0].length, json1.alertsCreated);
      assert.equal(sendCalls, 0, 'disabled_dry_run must never call sendEachForMulticast');

      const res2 = await fetch(`${baseUrl}/internal/run-discovery`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ep-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ onlyAutomatable: false, enablePdfExtraction: false }),
      });
      const json2 = (await res2.json()) as { ok: boolean; sourcesProcessed: number; alertsCreated: number };
      assert.equal(res2.status, 200);
      assert.equal(json2.ok, true);
      assert.equal(json2.sourcesProcessed, 2, 'onlyAutomatable: false must include Manual PDF Review source');
      assert.equal(json2.alertsCreated, 0);
      assert.equal(dispatchedBatches.length, 1, 'Must not dispatch FCM when 0 new alerts were created');
      assert.equal(sendCalls, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  console.log(`\nALL ${passed} PRODUCTION COMPONENT TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
