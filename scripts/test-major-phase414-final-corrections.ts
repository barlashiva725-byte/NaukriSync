/**
 * Major Phase 4.14 — Final Corrections Regression Suite
 *
 * Verifies all four audit corrections through real call paths:
 *   1. robots.txt transient vs denial classification & repeated-transient safety
 *   2. Abortable DomainRateLimiter.waitForDomain (unit + HTML & PDF pipeline paths)
 *   3. Immediate cancellation propagation during expiry sweep (direct + fenced handler)
 *   4. Execution summary persistence observability (pipeline + handler error path redaction)
 *
 * Run with: npx tsx scripts/test-major-phase414-final-corrections.ts
 */

import assert from 'node:assert/strict';
import express from 'express';
import { DomainRateLimiter } from '../server/scanner/compliance';
import {
  createDiscoveryHttpHandler,
  type StructuredLogEntry,
} from '../server/scanner/cloudRunHandler';
import type {
  AcquireLockResult,
  DailyUserAlert,
  ReleaseLockResult,
  ScanExecutionSummaryRecord,
  ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import type { FcmNotificationDispatcher } from '../server/scanner/fcmDelivery';
import {
  InMemoryScannerRepository,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import type { JobNotification } from '../src/types';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

function makeSource(overrides: Partial<ScanSourceRecord> = {}): ScanSourceRecord {
  return {
    sourceId: 'src-ssc',
    organizationName: 'Staff Selection Commission',
    officialWebsite: 'https://ssc.gov.in',
    officialRecruitmentPage: 'https://ssc.gov.in/api/notices',
    feedUrl: 'https://ssc.gov.in/api/notices',
    collectionMethod: 'Official API',
    active: true,
    ...overrides,
  };
}

function makeExpiredJob(id: string, sourceId = 'src-ssc'): JobNotification {
  return {
    id,
    title: `Expired Notice ${id}`,
    organization: 'Staff Selection Commission',
    category: 'SSC',
    advtNumber: `ADVT-${id}`,
    vacancies: 10,
    qualification: 'Graduate',
    requiredDegrees: [],
    ageMin: 18,
    ageMax: 30,
    applicationFee: '100',
    location: 'All India',
    state: 'All India',
    applicationStartDate: '2026-01-01',
    applicationEndDate: '2026-01-31',
    officialUrl: `https://ssc.gov.in/notices/${id}`,
    officialPdfUrl: '',
    sourceId,
    sourceName: 'Staff Selection Commission',
    sourceDomain: 'ssc.gov.in',
    verificationStatus: 'Verified Official Notification',
    isPublished: true,
    isCorrigendum: false,
    version: 1,
    publishedDate: '2026-01-01',
    lastVerifiedAt: '2026-01-02T00:00:00Z',
    description: 'Sample expired job for sweep cancellation test.',
    shortSummary: 'Expired test notice.',
    selectionProcess: 'CBT',
    salaryPayScale: 'Level 7',
    importantDates: [],
    documentChecklist: [],
    ageRelaxationNotes: '',
    categoryVacancies: {},
    evidence: {},
    extractionSource: 'official_api',
  } as unknown as JobNotification;
}

function makeMockLockMethods(opts?: {
  onRenew?: (callIndex: number) => Promise<boolean> | boolean;
}) {
  let renewCalls = 0;
  let token = 0;
  let owner: string | null = null;
  return {
    async acquireExecutionLock(_key: string, ownerId: string): Promise<AcquireLockResult> {
      token++;
      owner = ownerId;
      return { acquired: true, ownerId, fencingToken: token };
    },
    async renewExecutionLock(_key: string, ownerId: string, expectedToken?: number): Promise<boolean> {
      renewCalls++;
      if (owner !== ownerId || (expectedToken !== undefined && expectedToken !== token)) return false;
      if (opts?.onRenew) return await opts.onRenew(renewCalls);
      return true;
    },
    async releaseExecutionLock(
      _key: string,
      ownerId: string,
      expectedToken?: number
    ): Promise<ReleaseLockResult> {
      if (owner !== ownerId) return { released: false, reason: 'not_owner' };
      if (expectedToken !== undefined && expectedToken !== token) {
        return { released: false, reason: 'fencing_token_mismatch' };
      }
      owner = null;
      return { released: true };
    },
  };
}

async function startTestServer(handler: ReturnType<typeof createDiscoveryHttpHandler>) {
  const app = express();
  app.use(express.json());
  app.all('/run-discovery', handler);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    url: `http://127.0.0.1:${addr.port}/run-discovery`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function run() {
  // ---------------------------------------------------------------------------
  // 1. robots.txt failure classification (real runDiscoveryPipeline path)
  // ---------------------------------------------------------------------------
  await test('1a. robots.txt denial (403, 418, Disallow) vs transient (408, 429, 503, timeout, network, TLS)', async () => {
    const cases: Array<{
      name: string;
      robotsHandler: () => Promise<Response>;
      expectedState: 'robots_denied' | 'temporarily_unavailable';
      expectedTransientCount: number;
      expectedRobotsBlockedError: boolean;
    }> = [
      {
        name: 'HTTP 403',
        robotsHandler: async () => new Response('forbidden', { status: 403 }),
        expectedState: 'robots_denied',
        expectedTransientCount: 0,
        expectedRobotsBlockedError: true,
      },
      {
        name: 'HTTP 418',
        robotsHandler: async () => new Response('teapot', { status: 418 }),
        expectedState: 'robots_denied',
        expectedTransientCount: 0,
        expectedRobotsBlockedError: true,
      },
      {
        name: 'Disallow rule',
        robotsHandler: async () =>
          new Response('User-agent: *\nDisallow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
        expectedState: 'robots_denied',
        expectedTransientCount: 0,
        expectedRobotsBlockedError: true,
      },
      {
        name: 'HTTP 408',
        robotsHandler: async () => new Response('timeout', { status: 408 }),
        expectedState: 'temporarily_unavailable',
        expectedTransientCount: 1,
        expectedRobotsBlockedError: false,
      },
      {
        name: 'HTTP 429',
        robotsHandler: async () => new Response('rate limited', { status: 429 }),
        expectedState: 'temporarily_unavailable',
        expectedTransientCount: 1,
        expectedRobotsBlockedError: false,
      },
      {
        name: 'HTTP 503',
        robotsHandler: async () => new Response('unavailable', { status: 503 }),
        expectedState: 'temporarily_unavailable',
        expectedTransientCount: 1,
        expectedRobotsBlockedError: false,
      },
      {
        name: 'timeout throw',
        robotsHandler: async () => {
          throw new Error('Request timed out after 15000ms');
        },
        expectedState: 'temporarily_unavailable',
        expectedTransientCount: 1,
        expectedRobotsBlockedError: false,
      },
      {
        name: 'network error',
        robotsHandler: async () => {
          throw new Error('ECONNRESET: socket hang up');
        },
        expectedState: 'temporarily_unavailable',
        expectedTransientCount: 1,
        expectedRobotsBlockedError: false,
      },
      {
        name: 'TLS error',
        robotsHandler: async () => {
          throw new Error('CERT_HAS_EXPIRED: unable to verify the first certificate');
        },
        expectedState: 'temporarily_unavailable',
        expectedTransientCount: 1,
        expectedRobotsBlockedError: false,
      },
    ];

    for (const c of cases) {
      const repo = new InMemoryScannerRepository();
      let listingFetched = false;
      const summary = await runDiscoveryPipeline([makeSource()], repo, {
        now: new Date('2026-12-26T00:00:00Z'),
        baseBackoffMs: 0,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) return c.robotsHandler();
          listingFetched = true;
          return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
        },
      });
      assert.equal(listingFetched, false, `${c.name}: must fail closed and never crawl listing`);
      assert.equal(summary.runs[0].status, 'skipped_policy', `${c.name}: must record skipped_policy`);
      const health = summary.sourceHealthUpdates[0];
      assert.equal(health.state, c.expectedState, `${c.name}: unexpected health state ${health.state}`);
      assert.equal(
        health.consecutiveTransientErrors,
        c.expectedTransientCount,
        `${c.name}: unexpected consecutiveTransientErrors`
      );
      assert.equal(health.recommendDisableForReview, false, `${c.name}: single failure must not disable`);
      assert.equal(
        Boolean((summary.errorClassifications.robots_blocked ?? 0) > 0),
        c.expectedRobotsBlockedError,
        `${c.name}: unexpected robots_blocked classification count`
      );
    }
  });

  await test('1b. Repeated transient robots.txt failures (6x) do NOT recommend disabling source', async () => {
    const repo = new InMemoryScannerRepository();
    const transientResponders: Array<() => Promise<Response>> = [
      async () => {
        throw new Error('Request timed out after 15000ms');
      },
      async () => new Response('request timeout', { status: 408 }),
      async () => new Response('too many requests', { status: 429 }),
      async () => {
        throw new Error('ECONNRESET');
      },
      async () => {
        throw new Error('TLS handshake error: CERT_HAS_EXPIRED');
      },
      async () => new Response('service unavailable', { status: 503 }),
    ];

    for (let i = 0; i < transientResponders.length; i++) {
      let crawled = false;
      const summary = await runDiscoveryPipeline([makeSource()], repo, {
        now: new Date(Date.parse('2026-12-26T00:00:00Z') + i * 86_400_000),
        baseBackoffMs: 0,
        fetchFn: async (input) => {
          if (String(input).endsWith('/robots.txt')) return transientResponders[i]();
          crawled = true;
          return new Response('{}', { status: 200 });
        },
      });
      assert.equal(crawled, false);
      const health = summary.sourceHealthUpdates[0];
      assert.equal(health.state, 'temporarily_unavailable');
      assert.equal(health.consecutiveTransientErrors, i + 1);
      assert.equal(health.consecutiveFailures, i + 1);
      assert.equal(health.recommendDisableForReview, false);
      assert.equal(health.active, true);
      assert.equal(summary.errorClassifications.robots_blocked ?? 0, 0);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Abortable DomainRateLimiter.waitForDomain (unit + HTML & PDF paths)
  // ---------------------------------------------------------------------------
  await test('2a. DomainRateLimiter normal wait, pre-aborted cancel, timer abort cleanup, and 1-arg sleepFn compat', async () => {
    // Normal wait succeeds and removes abort listener
    const normalCtrl = new AbortController();
    const normalLimiter = new DomainRateLimiter(20);
    const first = await normalLimiter.waitForDomain('https://ssc.gov.in/a', null, normalCtrl.signal);
    const second = await normalLimiter.waitForDomain('https://ssc.gov.in/b', 20, normalCtrl.signal);
    assert.equal(first, false);
    assert.equal(second, true);
    assert.equal(normalLimiter.waitCount, 1);

    // Pre-aborted signal throws immediately without waiting
    const preCtrl = new AbortController();
    preCtrl.abort(new Error('EXECUTION_CANCELLED: pre-aborted'));
    await assert.rejects(
      () => normalLimiter.waitForDomain('https://ssc.gov.in/c', 5000, preCtrl.signal),
      /EXECUTION_CANCELLED: pre-aborted/
    );
    assert.equal(normalLimiter.waitCount, 1);

    // Active long timer aborts promptly and clears pending timer
    let removedListeners = 0;
    const fakeSignalCtrl = new AbortController();
    const origAdd = fakeSignalCtrl.signal.addEventListener.bind(fakeSignalCtrl.signal);
    const origRemove = fakeSignalCtrl.signal.removeEventListener.bind(fakeSignalCtrl.signal);
    let addedListeners = 0;
    fakeSignalCtrl.signal.addEventListener = (...args: Parameters<typeof origAdd>) => {
      addedListeners++;
      return origAdd(...args);
    };
    fakeSignalCtrl.signal.removeEventListener = (...args: Parameters<typeof origRemove>) => {
      removedListeners++;
      return origRemove(...args);
    };
    const abortLimiter = new DomainRateLimiter(5_000);
    await abortLimiter.waitForDomain('https://ssc.gov.in/first', 5_000, fakeSignalCtrl.signal);
    const started = Date.now();
    setTimeout(() => fakeSignalCtrl.abort(new Error('EXECUTION_CANCELLED: aborted mid-wait')), 25);
    await assert.rejects(
      () => abortLimiter.waitForDomain('https://ssc.gov.in/second', 5_000, fakeSignalCtrl.signal),
      /EXECUTION_CANCELLED: aborted mid-wait/
    );
    assert.ok(Date.now() - started < 500, 'Expected prompt abort during domain wait');
    assert.ok(addedListeners >= 1);

    // Normal wait with tracked listener removes abort listener cleanly
    const cleanupCtrl = new AbortController();
    const cleanupOrigRemove = cleanupCtrl.signal.removeEventListener.bind(cleanupCtrl.signal);
    let cleanupRemoved = 0;
    cleanupCtrl.signal.removeEventListener = (...args: Parameters<typeof cleanupOrigRemove>) => {
      cleanupRemoved++;
      return cleanupOrigRemove(...args);
    };
    const cleanupLimiter = new DomainRateLimiter(15);
    await cleanupLimiter.waitForDomain('https://upsc.gov.in/1', 15, cleanupCtrl.signal);
    await cleanupLimiter.waitForDomain('https://upsc.gov.in/2', 15, cleanupCtrl.signal);
    assert.equal(cleanupRemoved, 1, 'Expected abort listener cleanup after normal wait');

    // Backward-compatible 1-arg sleepFn still aborts promptly
    const compatCtrl = new AbortController();
    const compatLimiter = new DomainRateLimiter(5_000, () => new Promise<void>(() => {}));
    await compatLimiter.waitForDomain('https://rbi.org.in/1', 5_000, compatCtrl.signal);
    const compatStart = Date.now();
    setTimeout(() => compatCtrl.abort(new Error('EXECUTION_CANCELLED: compat abort')), 20);
    await assert.rejects(
      () => compatLimiter.waitForDomain('https://rbi.org.in/2', 5_000, compatCtrl.signal),
      /EXECUTION_CANCELLED: compat abort/
    );
    assert.ok(Date.now() - compatStart < 500);
    assert.equal(removedListeners, 0);
  });

  await test('2b. HTML crawl-delay wait aborts promptly inside runDiscoveryPipeline', async () => {
    const repo = new InMemoryScannerRepository();
    const controller = new AbortController();
    const start = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const summary = await runDiscoveryPipeline([makeSource()], repo, {
        now: new Date('2026-12-26T00:00:00Z'),
        signal: controller.signal,
        baseBackoffMs: 0,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) {
            return new Response('User-agent: *\nAllow: /\nCrawl-delay: 5\n', {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            });
          }
          // Trigger redirect on the same host so hop 2 enters rateLimiter.waitForDomain(5000ms)
          if (url.includes('/api/notices')) {
            timer = setTimeout(
              () => controller.abort(new Error('EXECUTION_CANCELLED: html rate-limit abort')),
              25
            );
            return new Response(null, {
              status: 302,
              headers: { location: 'https://ssc.gov.in/api/notices-final' },
            });
          }
          return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
        },
      });
      assert.ok(Date.now() - start < 1000, 'HTML rate-limit wait must abort promptly');
      assert.equal(summary.cancelled, true);
      assert.equal(summary.status, 'cancelled');
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  await test('2c. PDF beforeRequest crawl-delay wait aborts promptly inside runDiscoveryPipeline', async () => {
    const repo = new InMemoryScannerRepository();
    const controller = new AbortController();
    const start = Date.now();
    let pdfRequests = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const summary = await runDiscoveryPipeline([makeSource()], repo, {
        now: new Date('2026-12-26T00:00:00Z'),
        signal: controller.signal,
        enablePdfExtraction: true,
        baseBackoffMs: 0,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/robots.txt')) {
            return new Response('User-agent: *\nAllow: /\nCrawl-delay: 5\n', {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            });
          }
          if (url.includes('/api/notices')) {
            timer = setTimeout(
              () => controller.abort(new Error('EXECUTION_CANCELLED: pdf rate-limit abort')),
              25
            );
            return new Response(
              JSON.stringify({
                notifications: [
                  {
                    title: 'SSC CGL 2026 Recruitment Notice',
                    officialUrl: 'https://ssc.gov.in/cgl-2026',
                    officialPdfUrl: 'https://ssc.gov.in/pdfs/cgl-2026.pdf',
                    advtNumber: 'SSC/CGL/2026',
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (url.endsWith('.pdf')) {
            pdfRequests++;
            return new Response('%PDF-1.4\n', { status: 200, headers: { 'content-type': 'application/pdf' } });
          }
          return new Response('', { status: 404 });
        },
      });
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 20 && elapsed < 1000, `PDF rate-limit wait must abort promptly (elapsed=${elapsed}ms)`);
      assert.equal(pdfRequests, 0, 'PDF fetch must not proceed after abort during rate-limit wait');
      assert.equal(summary.pdfStats.attempted, 0, 'Cancelled PDF wait must not count as failed PDF extraction');
      assert.equal(summary.cancelled, true);
      assert.equal(summary.status, 'cancelled');
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Cancellation during expiry sweep (direct + fenced HTTP handler)
  // ---------------------------------------------------------------------------
  await test('3a. EXECUTION_CANCELLED thrown by upsertJob mid-sweep halts sweep and skips matching/alerts/FCM', async () => {
    const baseRepo = new InMemoryScannerRepository({
      jobs: [
        makeExpiredJob('exp-1'),
        makeExpiredJob('exp-2'),
        makeExpiredJob('exp-3'),
      ],
    });
    const sweptIds: string[] = [];
    let usersListed = 0;
    let alertsSaved = 0;
    let fcmCalled = 0;

    const repo = {
      listExistingJobs: () => baseRepo.listExistingJobs(),
      listKnownContentHashes: () => baseRepo.listKnownContentHashes(),
      recordScanRun: (r: Parameters<typeof baseRepo.recordScanRun>[0]) => baseRepo.recordScanRun(r),
      async upsertJob(job: JobNotification, hash: string) {
        sweptIds.push(job.id);
        if (sweptIds.length === 2) {
          throw new Error('EXECUTION_CANCELLED: distributed lock ownership lost');
        }
        await baseRepo.upsertJob(job, hash);
      },
      async listRegisteredUsers() {
        usersListed++;
        return [];
      },
      async saveUserAlerts(_alerts: DailyUserAlert[]) {
        alertsSaved++;
        return 0;
      },
    };

    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      now: new Date('2026-12-26T00:00:00Z'),
      baseBackoffMs: 0,
      fcmDispatcher: {
        async dispatchAlerts() {
          fcmCalled++;
          return {
            mode: 'disabled_dry_run' as const,
            alertsConsidered: 0,
            messagesAttempted: 0,
            actualNetworkSends: 0,
            deliveredCount: 0,
            failedCount: 0,
            invalidTokensDetected: 0,
            staleTokensRemoved: 0,
            skippedNoTokens: 0,
            skippedDuplicates: 0,
            skippedUnverified: 0,
            skippedPreferences: 0,
            retriesPerformed: 0,
            failedAlertIds: [],
          };
        },
      } as unknown as FcmNotificationDispatcher,
      fetchFn: async (input) => {
        if (String(input).endsWith('/robots.txt')) {
          return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        }
        return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
      },
    });

    assert.deepEqual(sweptIds, ['exp-1', 'exp-2'], 'Sweep must stop immediately on 2nd job cancellation');
    assert.equal(summary.cancelled, true);
    assert.equal(summary.status, 'cancelled');
    assert.equal(summary.skippedSourceReasons.length, 0, 'Cancellation must not count as per-job failure');
    assert.equal(summary.errorClassifications.other ?? 0, 0);
    assert.equal(usersListed, 0);
    assert.equal(alertsSaved, 0);
    assert.equal(fcmCalled, 0);
    assert.equal(summary.matchRecords.length, 0);
  });

  await test('3b. Mid-sweep lock loss through createDiscoveryHttpHandler stops sweep and returns 409', async () => {
    const baseRepo = new InMemoryScannerRepository({
      jobs: [
        makeExpiredJob('h-exp-1'),
        makeExpiredJob('h-exp-2'),
        makeExpiredJob('h-exp-3'),
      ],
    });
    const sweptIds: string[] = [];
    let usersListed = 0;
    let triggerRenewLoss!: () => void;
    const lockMethods = makeMockLockMethods({
      onRenew: async () => {
        if (!lostFlag) return true;
        return false;
      },
    });
    let lostFlag = false;
    triggerRenewLoss = () => {
      lostFlag = true;
    };

    const summaryStatuses: string[] = [];
    const repo = {
      listExistingJobs: () => baseRepo.listExistingJobs(),
      listKnownContentHashes: () => baseRepo.listKnownContentHashes(),
      recordScanRun: (r: Parameters<typeof baseRepo.recordScanRun>[0]) => baseRepo.recordScanRun(r),
      async upsertJob(job: JobNotification, hash: string) {
        sweptIds.push(job.id);
        if (sweptIds.length === 1) {
          triggerRenewLoss();
          // Wait past the clamped 1000ms TTL / 3 = 333ms renewal interval so lockLost ticks
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        await baseRepo.upsertJob(job, hash);
      },
      async listRegisteredUsers() {
        usersListed++;
        return [];
      },
      async saveExecutionSummary(s: ScanExecutionSummaryRecord) {
        summaryStatuses.push(s.status);
        await baseRepo.saveExecutionSummary(s);
      },
      ...lockMethods,
    };

    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: () => true,
        lockTtlMs: 1_000,
        maxRunDurationMs: 1_000,
        getSources: () => [makeSource()],
        fetchFn: async (input) => {
          if (String(input).endsWith('/robots.txt')) {
            return new Response('User-agent: *\nAllow: /\n', { status: 200 });
          }
          return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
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
      const body = (await res.json()) as { ok: boolean; lockLost?: boolean; cancelled?: boolean };
      assert.equal(res.status, 409);
      assert.equal(body.ok, false);
      assert.equal(body.lockLost, true);
      assert.equal(sweptIds.length, 1, 'fencedRepo must block 2nd expired job write after lock loss');
      assert.equal(usersListed, 0);
      assert.equal(summaryStatuses[0], 'running');
      assert.ok(summaryStatuses.length >= 2 && summaryStatuses.slice(1).every((s) => s === 'cancelled'));
      assert.equal(baseRepo.executionSummaries.length, 1);
      assert.equal(baseRepo.executionSummaries[0].status, 'cancelled');
    } finally {
      await srv.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Execution summary persistence observability
  // ---------------------------------------------------------------------------
  await test('4a. Successful summary persistence sets summaryPersistenceFailed=false and omits error flag', async () => {
    const baseRepo = new InMemoryScannerRepository();
    const observedStatuses: string[] = [];
    const repo = {
      listExistingJobs: () => baseRepo.listExistingJobs(),
      listKnownContentHashes: () => baseRepo.listKnownContentHashes(),
      recordScanRun: (r: Parameters<typeof baseRepo.recordScanRun>[0]) => baseRepo.recordScanRun(r),
      upsertJob: (j: JobNotification, h: string) => baseRepo.upsertJob(j, h),
      async saveExecutionSummary(s: ScanExecutionSummaryRecord) {
        observedStatuses.push(s.status);
        await baseRepo.saveExecutionSummary(s);
      },
    };
    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      now: new Date('2026-12-26T00:00:00Z'),
      baseBackoffMs: 0,
      fetchFn: async (input) => {
        if (String(input).endsWith('/robots.txt')) {
          return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        }
        return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
      },
    });
    assert.equal(summary.summaryPersistenceFailed, false);
    assert.equal(summary.status, 'success');
    assert.deepEqual(observedStatuses, ['running', 'success']);
    assert.equal(baseRepo.executionSummaries.length, 1);
    assert.equal(baseRepo.executionSummaries[0].status, 'success');
    assert.equal(baseRepo.executionSummaries[0].summaryPersistenceFailed, undefined);
  });

  await test('4b. Initial running summary failure is persisted as summaryPersistenceFailed=true on final summary', async () => {
    const baseRepo = new InMemoryScannerRepository();
    const savedDocs: ScanExecutionSummaryRecord[] = [];
    let calls = 0;
    const repo = {
      listExistingJobs: () => baseRepo.listExistingJobs(),
      listKnownContentHashes: () => baseRepo.listKnownContentHashes(),
      recordScanRun: (r: Parameters<typeof baseRepo.recordScanRun>[0]) => baseRepo.recordScanRun(r),
      upsertJob: (j: JobNotification, h: string) => baseRepo.upsertJob(j, h),
      async saveExecutionSummary(rec: ScanExecutionSummaryRecord) {
        calls++;
        if (calls === 1) throw new Error('initial summary write failed');
        savedDocs.push(rec);
      },
    };

    const summary = await runDiscoveryPipeline([makeSource()], repo, {
      now: new Date('2026-12-26T00:00:00Z'),
      baseBackoffMs: 0,
      fetchFn: async (input) => {
        if (String(input).endsWith('/robots.txt')) {
          return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        }
        return new Response(JSON.stringify({ notifications: [] }), { status: 200 });
      },
    });
    assert.equal(summary.summaryPersistenceFailed, true);
    assert.equal(summary.status, 'partial');
    assert.equal(savedDocs.length, 1);
    assert.equal(savedDocs[0].status, 'partial');
    assert.equal(savedDocs[0].summaryPersistenceFailed, true);
  });

  await test('4c. Cloud Run handler error path logs sanitized summary error and surfaces summaryPersistenceFailed', async () => {
    const logs: StructuredLogEntry[] = [];
    const baseRepo = new InMemoryScannerRepository();
    const lockMethods = makeMockLockMethods();
    const repo = {
      async listExistingJobs(): Promise<JobNotification[]> {
        throw new Error('Primary database read failed');
      },
      listKnownContentHashes: () => baseRepo.listKnownContentHashes(),
      recordScanRun: (r: Parameters<typeof baseRepo.recordScanRun>[0]) => baseRepo.recordScanRun(r),
      upsertJob: (j: JobNotification, h: string) => baseRepo.upsertJob(j, h),
      async saveExecutionSummary() {
        throw new Error(
          'Summary write failed Bearer super-secret-tok-123 at https://private.gov.in/admin?token=xyz999 email=officer@gov.in phone=9876543210'
        );
      },
      ...lockMethods,
    };

    const srv = await startTestServer(
      createDiscoveryHttpHandler({
        repository: repo,
        verifyBearerToken: () => true,
        getSources: () => [makeSource()],
        log: (entry) => logs.push(entry),
      })
    );
    try {
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { authorization: 'Bearer ok', 'content-type': 'application/json' },
        body: '{}',
      });
      const body = (await res.json()) as {
        ok: boolean;
        error: string;
        summaryPersistenceFailed?: boolean;
      };
      assert.equal(res.status, 500, 'Primary scan failure status must be preserved');
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Discovery run failed unexpectedly.');
      assert.equal(body.summaryPersistenceFailed, true);

      const persistLog = logs.find((l) => l.event === 'discovery_summary_persist_failed');
      assert.ok(persistLog, 'Must emit discovery_summary_persist_failed structured log');
      assert.equal(persistLog.severity, 'ERROR');
      const serialized = JSON.stringify(persistLog);
      assert.ok(!serialized.includes('super-secret-tok-123'), 'Must redact Bearer token');
      assert.ok(!serialized.includes('private.gov.in'), 'Must redact sensitive URL');
      assert.ok(!serialized.includes('token=xyz999'), 'Must redact query secret');
      assert.ok(!serialized.includes('officer@gov.in'), 'Must redact email PII');
      assert.ok(!serialized.includes('9876543210'), 'Must redact phone PII');

      const mainFailLog = logs.find((l) => l.event === 'discovery_run_failed');
      assert.ok(mainFailLog);
      assert.equal(mainFailLog.summaryPersistenceFailed, true);
    } finally {
      await srv.close();
    }
  });

  console.log(`\nALL ${passed} FINAL-CORRECTION TESTS PASSED (offline=8, mock-lock=2, real-firestore=0 NOT RUN, deployed-cloud=0 NOT RUN).`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
