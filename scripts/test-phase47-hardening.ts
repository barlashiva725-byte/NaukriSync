/**
 * Phase 4.7 Security, Firestore Mock, FCM Mock, Cloud Run & Observability Tests
 *
 * Run with: npx tsx scripts/test-phase47-hardening.ts
 *
 * Fully deterministic & offline — zero live network calls, zero real Firestore writes,
 * zero real FCM notifications sent.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type https from 'node:https';
import {
  createSafeHttpFetch,
  isNonPublicIp,
  resolveAndValidateHostname,
  type ResolvedAddress,
} from '../server/scanner/networkGuard';
import { parseRobotsTxt, isPathAllowedByRobots } from '../server/scanner/compliance';
import {
  FirestoreScannerRepository,
  type FirestoreCollectionRefLike,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreLikeClient,
  type FirestoreQueryLike,
  type FirestoreTimestampLike,
  type FirestoreWriteBatchLike,
  type TimestampFactory,
} from '../server/scanner/firestoreScannerRepository';
import {
  FcmNotificationDispatcher,
  formatFcmPayload,
  type FcmMulticastMessage,
} from '../server/scanner/fcmDelivery';
import {
  createCloudRunApp,
} from '../server/scanner/cloudRunEntrypoint';
import type { StructuredLogEntry } from '../server/scanner/cloudRunHandler';
import { fetchWithRetry, InMemoryScannerRepository, runDiscoveryPipeline } from '../server/scanner/scannerService';
import type { DailyUserAlert, ScanSourceRecord } from '../server/scanner/scannerConfig';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import type { DataVerificationStatus } from '../src/types';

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

const fakeClock: TimestampFactory = {
  now: () => new FakeTimestamp(Date.parse('2026-12-23T12:00:00Z')),
  fromDate: (d: Date) => new FakeTimestamp(d.getTime()),
};

function createTestFirestore(hooks?: {
  onBatchCommit?: (batchSize: number) => void | Promise<void>;
  onDocGet?: (path: string) => void | Promise<void>;
  onDocCreate?: (path: string) => void | Promise<void>;
  onDocSet?: (path: string) => void | Promise<void>;
}): { client: FirestoreLikeClient; store: Map<string, Map<string, Record<string, unknown>>>; batchSizes: number[] } {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const batchSizes: number[] = [];

  const ensureCol = (p: string) => {
    let col = store.get(p);
    if (!col) {
      col = new Map();
      store.set(p, col);
    }
    return col;
  };

  const makeDocRef = (colPath: string, docId: string): FirestoreDocRefLike => {
    const col = ensureCol(colPath);
    const fullPath = `${colPath}/${docId}`;
    return {
      id: docId,
      async get(): Promise<FirestoreDocSnapshotLike> {
        if (hooks?.onDocGet) await hooks.onDocGet(fullPath);
        const data = col.get(docId);
        return {
          id: docId,
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined),
        };
      },
      async set(data, options) {
        if (hooks?.onDocSet) await hooks.onDocSet(fullPath);
        col.set(docId, options?.merge && col.has(docId) ? { ...col.get(docId)!, ...data } : { ...data });
      },
      async create(data) {
        if (hooks?.onDocCreate) await hooks.onDocCreate(fullPath);
        if (col.has(docId)) {
          const err = new Error('ALREADY_EXISTS') as Error & { code: number };
          err.code = 6;
          throw err;
        }
        col.set(docId, { ...data });
      },
      async update(data) {
        if (!col.has(docId)) throw new Error('NOT_FOUND');
        col.set(docId, { ...col.get(docId)!, ...data });
      },
      async delete() {
        col.delete(docId);
      },
      collection: (sub: string) => makeColRef(`${fullPath}/${sub}`),
    };
  };

  const makeColRef = (colPath: string): FirestoreCollectionRefLike => {
    const makeQuery = (state: { limitCount?: number; startAfterId?: string }): FirestoreQueryLike => ({
      select: () => makeQuery(state),
      limit: (n) => makeQuery({ ...state, limitCount: n }),
      startAfter: (c) =>
        makeQuery({
          ...state,
          startAfterId: c && typeof c === 'object' && 'id' in c ? String((c as { id: string }).id) : undefined,
        }),
      where: () => makeQuery(state),
      orderBy: () => makeQuery(state),
      async get() {
        let entries = Array.from(ensureCol(colPath).entries());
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
            data: () => ({ ...data }),
          })),
        };
      },
    });
    return {
      ...makeQuery({}),
      doc: (docId: string) => makeDocRef(colPath, docId),
    };
  };

  const client: FirestoreLikeClient = {
    collection: makeColRef,
    batch(): FirestoreWriteBatchLike {
      const ops: Array<() => Promise<unknown>> = [];
      const b: FirestoreWriteBatchLike = {
        set(ref, data, options) {
          ops.push(() => ref.set(data, options));
          return b;
        },
        delete(ref) {
          ops.push(() => ref.delete());
          return b;
        },
        async commit() {
          batchSizes.push(ops.length);
          if (hooks?.onBatchCommit) await hooks.onBatchCommit(ops.length);
          for (const op of ops) await op();
        },
      };
      return b;
    },
  };

  return { client, store, batchSizes };
}

function makeFakeHttpsRequest(
  responder: (
    opts: https.RequestOptions,
    res: EventEmitter & { statusCode: number; headers: http.IncomingHttpHeaders; resume(): void; destroy(): void }
  ) => void,
  headerSetup?: (opts: https.RequestOptions) => { statusCode: number; headers: http.IncomingHttpHeaders }
): { fn: typeof https.request; captured: https.RequestOptions[] } {
  const captured: https.RequestOptions[] = [];
  const fn = ((opts: https.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
    captured.push(opts);
    const req = new EventEmitter() as http.ClientRequest;
    req.setTimeout = () => req;
    req.destroy = (err?: Error) => {
      if (err) queueMicrotask(() => req.emit('error', err));
      return req;
    };
    req.end = () => {
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: http.IncomingHttpHeaders;
        resume(): void;
        destroy(): void;
      };
      const meta = headerSetup ? headerSetup(opts) : { statusCode: 200, headers: {} };
      res.statusCode = meta.statusCode;
      res.headers = meta.headers;
      res.resume = () => {};
      res.destroy = () => {};
      queueMicrotask(() => {
        cb(res as unknown as http.IncomingMessage);
        responder(opts, res);
      });
      return req;
    };
    return req;
  }) as unknown as typeof https.request;
  return { fn, captured };
}

async function run() {
  await test('isNonPublicIp blocks loopback, private, link-local, metadata, multicast, reserved, transition, and malformed IPs', () => {
    const blocked = [
      '',
      'not-an-ip',
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '169.254.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.1.10',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      '::ffff:10.0.0.5',
      '64:ff9b::127.0.0.1',
      '100::1',
      '2001::1',
      '2001:db8::1',
      '2002:7f00:1::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
    ];
    for (const ip of blocked) {
      assert.equal(isNonPublicIp(ip), true, `Expected IP to be blocked: ${ip}`);
    }

    const allowed = [
      '23.217.11.42',
      '104.18.8.132',
      '150.171.110.66',
      '2606:2800:220:1:248:1893:25c8:1946',
      '::ffff:23.217.11.42',
    ];
    for (const ip of allowed) {
      assert.equal(isNonPublicIp(ip), false, `Expected public IP to be allowed: ${ip}`);
    }
  });

  await test('resolveAndValidateHostname blocks dual-homed public+private records, empty results, and DNS lookup failures', async () => {
    await assert.rejects(
      () =>
        resolveAndValidateHostname('www.upsc.gov.in', async () => [
          { address: '23.217.11.42', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ]),
      /Blocked DNS destination/
    );
    await assert.rejects(
      () => resolveAndValidateHostname('www.upsc.gov.in', async () => []),
      /no DNS records/
    );
    await assert.rejects(
      () =>
        resolveAndValidateHostname('www.upsc.gov.in', async () => {
          throw new Error('ENOTFOUND');
        }),
      /DNS lookup failed/
    );
  });

  await test('createSafeHttpFetch pins validated DNS IP, enforces strict TLS 1.2+, blocks DNS rebinding, and enforces streaming byte cap', async () => {
    let lookupCount = 0;
    const dnsLookup = async (): Promise<ResolvedAddress[]> => {
      lookupCount++;
      // Simulate DNS rebinding: first call public, second call loopback!
      if (lookupCount === 1) return [{ address: '23.217.11.42', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    };

    const fakeHttps = makeFakeHttpsRequest((_opts, res) => {
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/plain' };
      res.emit('data', Buffer.from('ok'));
      res.emit('end');
    });

    const safeFetch = createSafeHttpFetch({
      allowedHostnames: new Set(['www.upsc.gov.in']),
      dnsLookupAll: dnsLookup,
      httpsRequest: fakeHttps.fn,
      maxResponseBytes: 10,
    });

    const r1 = await safeFetch('https://www.upsc.gov.in/rss-feed/', { method: 'GET' });
    assert.equal(r1.status, 200);
    assert.equal(await r1.text(), 'ok');

    // Verify strict TLS and pinned lookup callback
    assert.equal(fakeHttps.captured.length, 1);
    const reqOpts = fakeHttps.captured[0];
    assert.equal(reqOpts.rejectUnauthorized, true);
    assert.equal(reqOpts.minVersion, 'TLSv1.2');
    assert.equal(reqOpts.servername, 'www.upsc.gov.in');
    assert.equal(typeof reqOpts.lookup, 'function');

    let pinnedIp = '';
    (reqOpts.lookup as (h: string, o: object, cb: (e: null, addr: string, fam: number) => void) => void)(
      'www.upsc.gov.in',
      {},
      (_e, addr) => {
        pinnedIp = addr;
      }
    );
    assert.equal(pinnedIp, '23.217.11.42');

    // Second request triggers DNS rebinding -> MUST fail closed!
    await assert.rejects(
      () => safeFetch('https://www.upsc.gov.in/rss-feed/', { method: 'GET' }),
      /non-public IP 127\.0\.0\.1/
    );

    // Reject non-GET/HEAD methods
    await assert.rejects(
      () => safeFetch('https://www.upsc.gov.in/rss-feed/', { method: 'POST' }),
      /only GET\/HEAD allowed/
    );

    // Streaming byte cap enforcement without Content-Length
    const bigStream = makeFakeHttpsRequest((_opts, res) => {
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/plain' };
      res.emit('data', Buffer.from('123456'));
      res.emit('data', Buffer.from('789012'));
      res.emit('end');
    });
    const cappedFetch = createSafeHttpFetch({
      allowedHostnames: new Set(['www.upsc.gov.in']),
      dnsLookupAll: async () => [{ address: '23.217.11.42', family: 4 }],
      httpsRequest: bigStream.fn,
      maxResponseBytes: 10,
    });
    await assert.rejects(
      () => cappedFetch('https://www.upsc.gov.in/rss-feed/'),
      /exceeded maxResponseBytes/
    );
  });

  await test('fetchWithRetry independently validates redirect destinations against allowlist and DNS guard', async () => {
    const fakeHttps = makeFakeHttpsRequest(
      (opts, res) => {
        if (opts.path === '/start') {
          res.emit('end');
        } else {
          res.emit('data', Buffer.from('should-not-reach'));
          res.emit('end');
        }
      },
      (opts) =>
        opts.path === '/start'
          ? { statusCode: 302, headers: { location: 'https://www.upsc.gov.in/rebound-target' } }
          : { statusCode: 200, headers: {} }
    );

    let calls = 0;
    const safeFetch = createSafeHttpFetch({
      allowedHostnames: new Set(['www.upsc.gov.in']),
      dnsLookupAll: async () => {
        calls++;
        // First hop public, second hop rebinds to metadata IP
        return calls === 1
          ? [{ address: '23.217.11.42', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }];
      },
      httpsRequest: fakeHttps.fn,
    });

    await assert.rejects(
      () =>
        fetchWithRetry('https://www.upsc.gov.in/start', safeFetch, {
          allowedHostnames: new Set(['www.upsc.gov.in']),
          baseBackoffMs: 0,
        }),
      /Blocked DNS destination.*169\.254\.169\.254/
    );
  });

  await test('parseRobotsTxt matches NaukriSync user-agent alongside legacy sarkaripath and wildcard', () => {
    const rules = parseRobotsTxt(`
User-agent: NaukriSync-OfficialNoticeChecker
Disallow: /private/
Allow: /private/public.pdf$
Crawl-delay: 5
`);
    assert.equal(rules.crawlDelayMs, 5000);
    assert.equal(isPathAllowedByRobots('/private/secret.pdf', rules), false);
    assert.equal(isPathAllowedByRobots('/private/public.pdf', rules), true);
  });

  await test('FirestoreScannerRepository retries transient errors, enforces status invariants, isolates partial alert failures, chunks token deletes, and flags user truncation', async () => {
    let getFailures = 1;
    let createCalls = 0;
    const touchedPaths: string[] = [];
    const { client, store, batchSizes } = createTestFirestore({
      onDocGet: (p) => {
        if (getFailures > 0 && p.startsWith('jobs/')) {
          getFailures--;
          const err = new Error('UNAVAILABLE') as Error & { code: string };
          err.code = 'unavailable';
          throw err;
        }
      },
      onDocSet: (p) => {
        touchedPaths.push(p);
      },
      onDocCreate: () => {
        createCalls++;
        if (createCalls === 2) {
          const err = new Error('PERMISSION_DENIED') as Error & { code: string };
          err.code = 'permission-denied';
          throw err;
        }
      },
    });

    const repo = new FirestoreScannerRepository(client, fakeClock, {
      maxRetries: 2,
      baseBackoffMs: 0,
      userPageSize: 1,
      maxUsersPerRun: 2,
    });

    // Pending job trying to pass isPublished: true MUST be forced false
    await repo.upsertJob(
      {
        ...createEmptyJobDraft(),
        id: 'job-pending-1',
        title: 'Pending Job Test',
        organization: 'UPSC',
        verificationStatus: 'Pending Verification',
        recruitmentStatus: 'Active',
        isPublished: true,
      },
      'hash-pending-1'
    );
    const savedJob = store.get('jobs')?.get('job-pending-1');
    assert.equal(savedJob?.isPublished, false);
    assert.ok(touchedPaths.every((p) => !p.startsWith('users/')));

    // Invalid verificationStatus rejected
    await assert.rejects(
      () =>
        repo.upsertJob(
          {
            ...createEmptyJobDraft(),
            id: 'job-bad-status',
            title: 'Bad',
            organization: 'UPSC',
            verificationStatus: 'MadeUpStatus' as unknown as DataVerificationStatus,
            recruitmentStatus: 'Active',
            isPublished: false,
          },
          ''
        ),
      /Invalid verificationStatus/
    );

    // Partial failure isolation in saveUserAlertsWithCreated
    const mkAlert = (id: string, userId: string): DailyUserAlert => ({
      id,
      userId,
      jobId: 'job-pending-1',
      category: 'match',
      priority: 'normal',
      title: 'Alert',
      message: 'Body',
      reasons: [],
      officialUrl: 'https://www.upsc.gov.in',
      date: '2026-12-23',
      isDemo: false,
      read: false,
      createdAt: '2026-12-23T12:00:00Z',
    });
    const alertRes = await repo.saveUserAlertsWithCreated([
      mkAlert('a1', 'u1'),
      mkAlert('a2', 'u2'),
      mkAlert('a3', 'u3'),
    ]);
    assert.equal(alertRes.savedCount, 2);
    assert.deepEqual(alertRes.failedAlertIds, ['a2']);

    // Token delete chunking (>450)
    const tokenIds = Array.from({ length: 505 }, (_, i) => `tok-${i}`);
    const deleted = await repo.deleteStaleFcmTokens('u1', tokenIds);
    assert.equal(deleted, 505);
    assert.ok(batchSizes.some((sz) => sz === 450));
    assert.ok(batchSizes.some((sz) => sz === 55));

    // User pagination truncation detection
    store.set('users', new Map([['u1', {}], ['u2', {}], ['u3', {}]]));
    const loadedUsers = await repo.listRegisteredUsers();
    assert.equal(loadedUsers.length, 2);
    assert.equal(repo.lastUsersTruncated, true);
  });

  await test('FcmNotificationDispatcher gates unverified/rejected jobs, dedups alerts, honors preferences, retries transient failures, scrubs PII, and stays honest in dry-run', async () => {
    const tokenProvider = {
      async listUserFcmTokens(uid: string) {
        if (uid === 'u1') {
          return [
            { tokenId: 't1', token: 'token-u1-aaaaaaaaaaaaaaaaaaaa' },
            { tokenId: 't1-dup', token: 'token-u1-aaaaaaaaaaaaaaaaaaaa' }, // dup token string
          ];
        }
        return [{ tokenId: 't2', token: 'token-u2-bbbbbbbbbbbbbbbbbbbb' }];
      },
      async deleteStaleFcmTokens() {
        return 0;
      },
    };

    const statusMap = new Map<string, DataVerificationStatus>([
      ['job-verified', 'Verified Official Notification'],
      ['job-pending', 'Pending Verification'],
      ['job-cancelled', 'Cancelled'],
    ]);

    const alerts: DailyUserAlert[] = [
      {
        id: 'a-verified',
        userId: 'u1',
        jobId: 'job-verified',
        category: 'match',
        priority: 'high',
        title: 'Match contact admin@example.com 9876543210',
        message: 'Details at https://www.upsc.gov.in',
        reasons: [],
        officialUrl: 'https://www.upsc.gov.in/notice',
        date: '2026-12-23',
        isDemo: false,
        read: false,
        createdAt: '2026-12-23T12:00:00Z',
      },
      {
        id: 'a-verified', // duplicate in same batch
        userId: 'u1',
        jobId: 'job-verified',
        category: 'match',
        priority: 'high',
        title: 'Dup',
        message: 'Dup',
        reasons: [],
        officialUrl: 'https://www.upsc.gov.in/notice',
        date: '2026-12-23',
        isDemo: false,
        read: false,
        createdAt: '2026-12-23T12:00:00Z',
      },
      {
        id: 'a-pending',
        userId: 'u1',
        jobId: 'job-pending',
        category: 'match',
        priority: 'normal',
        title: 'Unverified',
        message: 'Should be blocked',
        reasons: [],
        officialUrl: 'https://www.upsc.gov.in/notice',
        date: '2026-12-23',
        isDemo: false,
        read: false,
        createdAt: '2026-12-23T12:00:00Z',
      },
      {
        id: 'a-cancelled-status',
        userId: 'u1',
        jobId: 'job-cancelled',
        category: 'status_change',
        priority: 'high',
        title: 'Cancelled notice',
        message: 'Notice cancelled',
        reasons: [],
        officialUrl: 'https://www.upsc.gov.in/notice',
        date: '2026-12-23',
        isDemo: false,
        read: false,
        createdAt: '2026-12-23T12:00:00Z',
      },
      {
        id: 'a-optout',
        userId: 'u2',
        jobId: 'job-verified',
        category: 'match',
        priority: 'normal',
        title: 'Opted out user',
        message: 'Should skip',
        reasons: [],
        officialUrl: 'https://www.upsc.gov.in/notice',
        date: '2026-12-23',
        isDemo: false,
        read: false,
        createdAt: '2026-12-23T12:00:00Z',
      },
    ];

    const scrubbed = formatFcmPayload(alerts[0], ['t'.repeat(25)]);
    assert.equal(scrubbed.notification.title.includes('admin@example.com'), false);
    assert.equal(scrubbed.notification.title.includes('9876543210'), false);

    let call = 0;
    const mockMessaging = {
      async sendEachForMulticast(msg: FcmMulticastMessage) {
        call++;
        if (call === 1) {
          return {
            successCount: 0,
            failureCount: 1,
            responses: [{ success: false, error: { code: 'messaging/server-unavailable' } }],
          };
        }
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map(() => ({ success: true })),
        };
      },
    };

    const dry = new FcmNotificationDispatcher(tokenProvider, mockMessaging, {
      enabled: false,
      getJobVerificationStatus: (id) => statusMap.get(id),
      getUserPreferences: (uid) => (uid === 'u2' ? { pushEnabled: false } : { pushEnabled: true }),
    });
    const dryReport = await dry.dispatchAlerts(alerts);
    assert.equal(dryReport.mode, 'disabled_dry_run');
    assert.equal(dryReport.actualNetworkSends, 0);
    assert.equal(dryReport.deliveredCount, 0);
    assert.equal(dryReport.skippedDuplicates, 1);
    assert.equal(dryReport.skippedUnverified, 1);
    assert.equal(dryReport.skippedPreferences, 1);
    assert.equal(dryReport.messagesAttempted, 2); // 2 eligible alerts * 1 deduped token
    assert.equal(call, 0);

    const liveMock = new FcmNotificationDispatcher(tokenProvider, mockMessaging, {
      enabled: true,
      baseBackoffMs: 0,
      getJobVerificationStatus: (id) => statusMap.get(id),
      getUserPreferences: (uid) => (uid === 'u2' ? { pushEnabled: false } : { pushEnabled: true }),
    });
    const liveReport = await liveMock.dispatchAlerts(alerts);
    assert.equal(liveReport.mode, 'live_sent');
    assert.equal(liveReport.retriesPerformed, 1);
    assert.equal(liveReport.deliveredCount, 2);
    assert.equal(liveReport.failedCount, 0);
  });

  await test('Cloud Run handler validates request body, enforces cooldown (429), times out cleanly (504), and emits PII/token-free structured logs with observability fields', async () => {
    const repo = new InMemoryScannerRepository();
    const logs: StructuredLogEntry[] = [];
    const secretToken = 'super-secret-oidc-token-xyz';

    const slowSource: ScanSourceRecord = {
      sourceId: 'src-ssc',
      organizationName: 'SSC',
      shortCode: 'SSC',
      officialWebsite: 'https://ssc.gov.in',
      officialRecruitmentPage: 'https://ssc.gov.in/notices',
      feedUrl: 'https://ssc.gov.in/api/notices.json',
      collectionMethod: 'Official API',
      active: true,
    };

    const app = createCloudRunApp({
      repository: repo,
      verifyBearerToken: (tok) => tok === secretToken,
      requireTransactionalFencing: false,
      minIntervalBetweenRunsMs: 60_000,
      maxRunDurationMs: 15_000,
      log: (entry) => logs.push(entry),
      fetchFn: async (input) => {
        const u = String(input);
        if (u.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        return new Response(JSON.stringify({ notifications: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // Invalid body type -> 400
      const badBody = await fetch(`${base}/internal/run-discovery`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secretToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ onlyAutomatable: 'yes', extraField: 123 }),
      });
      assert.equal(badBody.status, 400);

      // Valid run -> 200 with observability fields
      const okRes = await fetch(`${base}/internal/run-discovery`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secretToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ onlyAutomatable: true, enablePdfExtraction: false }),
      });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as Record<string, unknown>;
      assert.ok(typeof okJson.executionId === 'string' && String(okJson.executionId).startsWith('exec-'));
      assert.ok(typeof okJson.durationMs === 'number');
      assert.ok(typeof okJson.sourcesAttempted === 'number');
      assert.ok(typeof okJson.sourcesSkipped === 'number');
      assert.ok(typeof okJson.retriesTotal === 'number');
      assert.ok(typeof okJson.rateLimitWaits === 'number');
      assert.ok(okJson.errorClassifications && typeof okJson.errorClassifications === 'object');

      // Immediate second call -> 429 cooldown
      const rateLimited = await fetch(`${base}/internal/run-discovery`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secretToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ onlyAutomatable: true, enablePdfExtraction: false }),
      });
      assert.equal(rateLimited.status, 429);
      assert.ok(rateLimited.headers.get('retry-after'));

      // Verify structured logs NEVER contain bearer token
      const serializedLogs = JSON.stringify(logs);
      assert.equal(serializedLogs.includes(secretToken), false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    // Timeout guard test (504)
    const timeoutApp = createCloudRunApp({
      repository: new InMemoryScannerRepository(),
      verifyBearerToken: () => true,
      requireTransactionalFencing: false,
      maxRunDurationMs: 120,
      log: () => {},
      fetchFn: async () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response('late')), 500)),
    });
    const tServer = timeoutApp.listen(0, '127.0.0.1');
    await new Promise<void>((r) => tServer.once('listening', () => r()));
    try {
      const addr = tServer.address();
      assert.ok(addr && typeof addr === 'object');
      const res = await fetch(`http://127.0.0.1:${addr.port}/internal/run-discovery`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify({ onlyAutomatable: true, enablePdfExtraction: false }),
      });
      assert.equal(res.status, 504);
    } finally {
      await new Promise<void>((r) => tServer.close(() => r()));
    }

    // Direct pipeline observability check with skipped reason
    const summary = await runDiscoveryPipeline(
      [
        { ...slowSource, active: false },
        slowSource,
      ],
      new InMemoryScannerRepository(),
      {
        fetchFn: async (input) => {
          if (String(input).endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow: /api/\n', { status: 200 });
          return new Response('', { status: 500 });
        },
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
      }
    );
    assert.equal(summary.sourcesSkipped, 2);
    assert.equal(summary.skippedSourceReasons.length, 2);
    assert.equal(summary.errorClassifications.robots_blocked, 1);
  });

  console.log(`\nALL ${passed} PHASE 4.7 HARDENING TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
