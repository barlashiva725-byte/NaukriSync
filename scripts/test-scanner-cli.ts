/**
 * NaukriSync — Stage 2 Offline Scanner CLI Regression Suite
 *
 * Verifies safety defaults and behavior of `server/scanner/runScannerCli.ts`
 * using deterministic in-memory mocks only (zero external portal requests,
 * zero Firestore/FCM access).
 *
 * Covers:
 *   1. Dry-run is the default even with zero CLI args
 *   2. Live execution flags and env overrides are rejected (fail-closed)
 *   3. InMemoryScannerRepository is used by default
 *   4. FCM remains strictly disabled
 *   5. Gemini extraction remains strictly disabled
 *   6. Cancellation (AbortSignal) propagates and returns non-zero exit code
 *   7. Internal timeout aborts a hung run and returns exit code 124
 *   8. Error and summary output are redacted (no tokens, PII, keys, or secrets)
 *   9. Pipeline failures (status='failed' or thrown error) return non-zero exit code
 *  10. Zero Firestore/production writes and zero Firebase imports in CLI module
 *  11. Offline mode runs the real pipeline on deterministic fixtures with zero HTTP requests
 *  12. Offline mode blocks non-fixture network attempts and direct global fetch calls (fail-closed)
 *  13. Offline mode rejects incompatible/unsafe flags and env overrides and never falls back to live network
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ScanSourceRecord } from '../server/scanner/scannerConfig';
import {
  InMemoryScannerRepository,
  type PipelineOptions,
  type PipelineSummary,
} from '../server/scanner/scannerService';
import {
  DEFAULT_OFFLINE_FIXTURES,
  OFFLINE_FIXTURE_SOURCES,
  parseCliArgs,
  runScannerCli,
} from '../server/scanner/runScannerCli';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const MOCK_SOURCE: ScanSourceRecord = {
  sourceId: 'src-mock-cli',
  organizationName: 'Mock Test Commission',
  officialWebsite: 'https://ssc.gov.in/',
  officialRecruitmentPage: 'https://ssc.gov.in/recruitment',
  collectionMethod: 'Permitted HTML',
  active: true,
};

function makeFakeSummary(overrides: Partial<PipelineSummary> = {}): PipelineSummary {
  return {
    executionId: 'exec-cli-test',
    status: 'success',
    cancelled: false,
    dryRun: true,
    startedAt: '2026-12-29T12:30:00.000Z',
    completedAt: '2026-12-29T12:30:01.000Z',
    durationMs: 1000,
    runs: [],
    sourcesAttempted: 1,
    sourcesSucceeded: 1,
    sourcesFailed: 0,
    sourcesSkipped: 0,
    deferredUrlsCount: 0,
    deferredQueueTruncatedCount: 0,
    healthPersistenceFailed: false,
    summaryPersistenceFailed: false,
    deliveryLedgerPersistenceFailed: false,
    deliveryPersistenceFailures: 0,
    deliveryPersistenceFailedAlertIds: [],
    ledgerRecordsWritten: 0,
    digestsRecorded: 0,
    digestsSkippedDuplicate: 0,
    usersProcessed: 0,
    skippedSourceReasons: [],
    fetchesSucceeded: 1,
    fetchesFailed: 0,
    extractionsAttempted: 0,
    extractionsSucceeded: 0,
    extractionsFailed: 0,
    retriesTotal: 0,
    rateLimitWaits: 0,
    errorClassifications: {},
    newJobs: 0,
    verifiedJobs: 0,
    pendingJobs: 0,
    rejectedJobs: 0,
    updatedJobs: 0,
    duplicatesSkipped: 0,
    blockedSources: [],
    expiredCount: 0,
    events: [],
    matchRecords: [],
    alertsCreated: 0,
    alertStats: {
      totalGenerated: 0,
      newMatches: 0,
      deadlines: 0,
      corrigenda: 0,
      statusChanges: 0,
      duplicatesPrevented: 0,
      skippedByPreferences: 0,
      skippedUnpublishedOrInvalid: 0,
      insufficientInfoSkipped: 0,
      potentiallyEligibleSkipped: 0,
      cappedByDailyLimit: 0,
    },
    pdfStats: {
      attempted: 0,
      extracted: 0,
      completeExtractions: 0,
      partialExtractions: 0,
      scannedOrEmpty: 0,
      failed: 0,
    },
    amendmentRecords: [],
    pendingAmendments: [],
    ambiguousAmendments: [],
    originalSnapshots: [],
    sourceHealthUpdates: [],
    schedulerActive: false,
    autoPublishAllowed: false,
    ...overrides,
  };
}

async function run() {
  await test('1. Dry-run is the default even with zero CLI arguments', async () => {
    const parsed = parseCliArgs([]);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.onlyAutomatable, false);
    assert.equal(parsed.enablePdfExtraction, true);

    let capturedOpts: PipelineOptions | undefined;
    const stdout: string[] = [];
    const stderr: string[] = [];

    const result = await runScannerCli({
      argv: [],
      env: {},
      sources: [MOCK_SOURCE],
      attachProcessSignals: false,
      writeOut: (l) => stdout.push(l),
      writeErr: (l) => stderr.push(l),
      runPipelineFn: async (_sources, _repo, opts) => {
        capturedOpts = opts;
        return makeFakeSummary();
      },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(stderr.length, 0);
    assert.equal(stdout.length, 1);
    assert.equal(capturedOpts?.dryRun, true);
    const json = JSON.parse(stdout[0]);
    assert.equal(json.ok, true);
    assert.equal(json.mode, 'dry_run');
    assert.equal(json.dryRun, true);
    assert.equal(json.schedulerActive, false);
    assert.equal(json.autoPublishAllowed, false);
  });

  await test('2. Live execution flags and unsafe environment overrides are rejected', async () => {
    for (const flag of [
      '--live',
      '--no-dry-run',
      '--dry-run=false',
      '--write',
      '--production',
      '--enable-fcm',
      '--enable-gemini',
      '--firestore',
      '--unknown-flag',
    ]) {
      const stderr: string[] = [];
      let pipelineCalled = false;
      const res = await runScannerCli({
        argv: [flag],
        env: {},
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: (l) => stderr.push(l),
        runPipelineFn: async () => {
          pipelineCalled = true;
          return makeFakeSummary();
        },
      });
      assert.equal(res.exitCode, 1, `Expected exitCode 1 for ${flag}`);
      assert.equal(pipelineCalled, false, `Pipeline must not run for ${flag}`);
      assert.equal(stderr.length, 1);
    }

    for (const badEnv of [
      { SCANNER_MODE: 'live' },
      { DRY_RUN: 'false' },
      { ENABLE_FCM: 'true' },
      { ENABLE_GEMINI_EXTRACTION: 'true' },
    ]) {
      let pipelineCalled = false;
      const res = await runScannerCli({
        argv: [],
        env: badEnv,
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: () => {},
        runPipelineFn: async () => {
          pipelineCalled = true;
          return makeFakeSummary();
        },
      });
      assert.equal(res.exitCode, 1);
      assert.equal(pipelineCalled, false);
    }
  });

  await test('3-5 & 10. Uses InMemoryScannerRepository, keeps FCM and Gemini disabled, and produces zero writes', async () => {
    const repo = new InMemoryScannerRepository();
    let seenRepo: unknown;
    let seenOpts: PipelineOptions | undefined;
    const stdout: string[] = [];

    const mockFetch: typeof fetch = async () =>
      new Response('<html><body>No notices</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });

    const result = await runScannerCli({
      argv: ['--only-automatable', '--no-pdf'],
      env: {},
      repository: repo,
      sources: [MOCK_SOURCE],
      fetchFn: mockFetch,
      attachProcessSignals: false,
      writeOut: (l) => stdout.push(l),
      writeErr: () => {},
      runPipelineFn: async (sources, r, opts) => {
        seenRepo = r;
        seenOpts = opts;
        assert.equal(sources.length, 1);
        return makeFakeSummary();
      },
    });

    assert.equal(result.exitCode, 0);
    assert.ok(seenRepo instanceof InMemoryScannerRepository);
    assert.equal(seenOpts?.dryRun, true);
    assert.equal(seenOpts?.fcmDispatcher, undefined);
    assert.equal(seenOpts?.enableGeminiExtraction, false);
    assert.equal(seenOpts?.enablePdfExtraction, false);
    assert.equal(seenOpts?.trigger, 'manual_local');

    const json = JSON.parse(stdout[0]);
    assert.equal(json.repositoryType, 'in_memory');
    assert.equal(json.fcmEnabled, false);
    assert.equal(json.geminiExtractionEnabled, false);
    assert.equal(json.pdfExtractionEnabled, false);
    assert.equal(json.onlyAutomatable, true);

    assert.equal(repo.jobs.size, 0);
    assert.equal(repo.scanRuns.length, 0);
    assert.equal(repo.savedAlerts.size, 0);
    assert.equal(repo.notificationLedger.size, 0);
  });

  await test('6. Cancellation via AbortSignal propagates to pipeline and returns non-zero exit code', async () => {
    const ac = new AbortController();
    let sawSignal = false;
    const stderr: string[] = [];

    const result = await runScannerCli({
      argv: [],
      env: {},
      sources: [MOCK_SOURCE],
      signal: ac.signal,
      attachProcessSignals: false,
      writeOut: () => {},
      writeErr: (l) => stderr.push(l),
      runPipelineFn: async (_sources, _repo, opts) => {
        sawSignal = opts?.signal instanceof AbortSignal;
        ac.abort(new Error('EXECUTION_CANCELLED: test abort'));
        throw new Error('EXECUTION_CANCELLED: test abort');
      },
    });

    assert.equal(sawSignal, true);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    assert.equal(stderr.length, 1);
  });

  await test('7. Internal timeout aborts a hung run and returns exit code 124', async () => {
    let signalAborted = false;
    const stderr: string[] = [];

    const result = await runScannerCli({
      argv: [],
      env: {},
      sources: [MOCK_SOURCE],
      timeoutMs: 60,
      attachProcessSignals: false,
      writeOut: () => {},
      writeErr: (l) => stderr.push(l),
      runPipelineFn: async (_sources, _repo, opts) =>
        new Promise<PipelineSummary>((_resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              signalAborted = true;
              reject(opts.signal?.reason ?? new Error('EXECUTION_TIMEOUT'));
            },
            { once: true }
          );
        }),
    });

    assert.equal(signalAborted, true);
    assert.equal(result.exitCode, 124);
    assert.equal(result.timedOut, true);
    assert.equal(result.cancelled, true);
    const parsed = JSON.parse(stderr[0]);
    assert.equal(parsed.timedOut, true);
    assert.equal(parsed.ok, false);
  });

  await test('8. Output redacts tokens, JWTs, API keys, emails, phone numbers, and secret params', async () => {
    const stderr: string[] = [];
    const secretToken = 'super_secret_token_987654';
    const fakeKey = 'AIzaSyTestFakeKeyValue1234567890';
    const fakeEmail = 'private.user@example.com';
    const fakePhone = '9876543210';

    const result = await runScannerCli({
      argv: [],
      env: { SECRET_SHOULD_NEVER_PRINT: secretToken },
      sources: [MOCK_SOURCE],
      attachProcessSignals: false,
      writeOut: () => {},
      writeErr: (l) => stderr.push(l),
      runPipelineFn: async () => {
        throw new Error(
          `Request failed Authorization: Bearer ${secretToken} apiKey=${fakeKey} user=${fakeEmail} phone=${fakePhone}`
        );
      },
    });

    assert.equal(result.exitCode, 1);
    const out = stderr.join('\n');
    assert.equal(out.includes(secretToken), false);
    assert.equal(out.includes(fakeKey), false);
    assert.equal(out.includes(fakeEmail), false);
    assert.equal(out.includes(fakePhone), false);
    assert.equal(out.includes('SECRET_SHOULD_NEVER_PRINT'), false);
    assert.match(out, /\[redacted/);
  });

  await test('9. Pipeline failure (status=failed) returns non-zero exit code', async () => {
    const stderr: string[] = [];
    const stdout: string[] = [];

    const result = await runScannerCli({
      argv: [],
      env: {},
      sources: [MOCK_SOURCE],
      attachProcessSignals: false,
      writeOut: (l) => stdout.push(l),
      writeErr: (l) => stderr.push(l),
      runPipelineFn: async () =>
        makeFakeSummary({
          status: 'failed',
          sourcesFailed: 1,
          sourcesSucceeded: 0,
          fetchesFailed: 1,
          fetchesSucceeded: 0,
        }),
    });

    assert.equal(result.exitCode, 1);
    assert.equal(stdout.length, 0);
    assert.equal(stderr.length, 1);
    const parsed = JSON.parse(stderr[0]);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 'failed');
  });

  await test('10b. CLI module has zero firebase, firebase-admin, or Firestore repository imports', () => {
    const cliSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'server/scanner/runScannerCli.ts'),
      'utf8'
    );
    assert.equal(/from\s+['"]firebase/.test(cliSrc), false);
    assert.equal(/FirestoreScannerRepository/.test(cliSrc), false);
    assert.equal(/FcmNotificationDispatcher/.test(cliSrc), false);
  });

  await test('10c. GitHub workflow is manual-only, offline-only, least-privilege, concurrency-safe, and has no active schedule', () => {
    const wfPath = path.resolve(process.cwd(), '.github/workflows/scanner-daily.yml');
    const wf = fs.readFileSync(wfPath, 'utf8');
    assert.match(wf, /workflow_dispatch:/);
    assert.equal(/^\s*schedule:/m.test(wf), false, 'schedule trigger must remain inactive');
    assert.match(wf, /contents:\s*read/);
    assert.equal(/id-token:\s*write/.test(wf), false);
    assert.equal(/pull_request_target/.test(wf), false);
    assert.match(wf, /cancel-in-progress:\s*false/);
    assert.match(wf, /timeout-minutes:\s*10/);
    assert.match(wf, /node-version:\s*['"]?22['"]?/);
    assert.match(wf, /bun install --frozen-lockfile/);
    assert.match(wf, /check-scanner-readiness\.ts/);
    assert.match(wf, /test-scanner-cli\.ts/);
    assert.match(wf, /SCANNER_MODE:\s*offline/);
    assert.match(wf, /OFFLINE_MODE:\s*['"]?true['"]?/);
    assert.match(wf, /ALLOW_NETWORK:\s*['"]?false['"]?/);
    assert.match(wf, /DRY_RUN:\s*['"]?true['"]?/);
    assert.match(wf, /ENABLE_FCM:\s*['"]?false['"]?/);
    assert.match(wf, /ENABLE_GEMINI_EXTRACTION:\s*['"]?false['"]?/);
    assert.match(wf, /--offline\s+--dry-run/);
    assert.match(wf, /runScannerCli\.ts/);
  });

  await test('11. Offline mode runs real pipeline on deterministic fixtures with zero HTTP requests and zero writes', async () => {
    const savedFetch = globalThis.fetch;
    let globalFetchCalls = 0;
    let resolveSourcesCalls = 0;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const repo = new InMemoryScannerRepository();

    globalThis.fetch = async (input) => {
      globalFetchCalls++;
      throw new Error(`Unexpected live HTTP request to ${String(input)}`);
    };

    try {
      const result = await runScannerCli({
        argv: ['--offline', '--dry-run', '--only-automatable'],
        env: {
          SCANNER_MODE: 'offline',
          OFFLINE_MODE: 'true',
          ALLOW_NETWORK: 'false',
          DRY_RUN: 'true',
          ENABLE_FCM: 'false',
          ENABLE_GEMINI_EXTRACTION: 'false',
        },
        repository: repo,
        attachProcessSignals: false,
        resolveSourcesFn: async () => {
          resolveSourcesCalls++;
          return { sources: [], origin: 'official_registry' };
        },
        writeOut: (l) => stdout.push(l),
        writeErr: (l) => stderr.push(l),
      });

      assert.equal(result.exitCode, 0, stderr.join('\n'));
      assert.equal(stderr.length, 0);
      assert.equal(stdout.length, 1);
      assert.equal(globalFetchCalls, 0, 'Offline mode must make zero live HTTP requests');
      assert.equal(resolveSourcesCalls, 0, 'Offline mode must use deterministic fixtures, not resolve live sources');
      assert.ok(Object.keys(DEFAULT_OFFLINE_FIXTURES).length >= 2);

      const json = JSON.parse(stdout[0]);
      assert.equal(json.ok, true);
      assert.equal(json.mode, 'offline_dry_run');
      assert.equal(json.offline, true);
      assert.equal(json.fixtureMode, true);
      assert.equal(json.networkAccessAllowed, false);
      assert.equal(json.blockedNetworkAttempts, 0);
      assert.equal(json.dryRun, true);
      assert.equal(json.repositoryType, 'in_memory');
      assert.equal(json.fcmEnabled, false);
      assert.equal(json.geminiExtractionEnabled, false);
      assert.equal(json.schedulerActive, false);
      assert.equal(json.autoPublishAllowed, false);
      assert.equal(json.sourcesTotal, OFFLINE_FIXTURE_SOURCES.length);
      assert.equal(json.sourcesAttempted, OFFLINE_FIXTURE_SOURCES.length);
      assert.equal(json.sourcesSucceeded, OFFLINE_FIXTURE_SOURCES.length);
      assert.equal(json.sourcesFailed, 0);
      assert.ok(json.newJobs >= 1, 'Expected at least 1 synthetic job parsed from offline fixture');

      // Dry-run guarantees zero persisted writes even in the in-memory repository
      assert.equal(repo.jobs.size, 0);
      assert.equal(repo.scanRuns.length, 0);
      assert.equal(repo.savedAlerts.size, 0);
      assert.equal(repo.notificationLedger.size, 0);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  await test('12. Offline mode blocks non-fixture external URLs and fails closed with no live fallback', async () => {
    const savedFetch = globalThis.fetch;
    let globalFetchCalls = 0;
    const stderr: string[] = [];
    const stdout: string[] = [];

    const nonFixtureOfficialSource: ScanSourceRecord = {
      sourceId: 'src-ssc',
      organizationName: 'Staff Selection Commission',
      shortCode: 'SSC',
      officialWebsite: 'https://ssc.gov.in',
      officialRecruitmentPage: 'https://ssc.gov.in/home/notice-board',
      collectionMethod: 'Permitted HTML',
      active: true,
    };

    globalThis.fetch = async () => {
      globalFetchCalls++;
      throw new Error('Live network must never be called');
    };

    try {
      const result = await runScannerCli({
        argv: ['--offline'],
        env: {},
        sources: [nonFixtureOfficialSource], // ssc.gov.in passes allowlist but is NOT in DEFAULT_OFFLINE_FIXTURES
        attachProcessSignals: false,
        writeOut: (l) => stdout.push(l),
        writeErr: (l) => stderr.push(l),
      });

      assert.equal(result.exitCode, 1);
      assert.equal(stdout.length, 0);
      assert.equal(stderr.length, 1);
      assert.equal(globalFetchCalls, 0);
      assert.ok((result.blockedNetworkAttempts ?? 0) >= 1);
      const parsed = JSON.parse(stderr[0]);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.offline, true);
      assert.match(String(parsed.error), /OFFLINE_NETWORK_BLOCKED/);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  await test('13. Offline mode blocks direct globalThis.fetch attempts and restores fetch cleanly', async () => {
    const savedFetch = globalThis.fetch;
    const stderr: string[] = [];
    let leakedGlobalCall = false;

    const spyFetch: typeof fetch = async () => {
      leakedGlobalCall = true;
      throw new Error('Unblocked global fetch invoked');
    };
    globalThis.fetch = spyFetch;

    try {
      const result = await runScannerCli({
        argv: ['--offline'],
        env: {},
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: (l) => stderr.push(l),
        runPipelineFn: async () => {
          await globalThis.fetch('https://ssc.gov.in/home/notice-board');
          return makeFakeSummary();
        },
      });

      assert.equal(result.exitCode, 1);
      assert.equal(leakedGlobalCall, false, 'globalThis.fetch guard must intercept direct calls');
      assert.ok((result.blockedNetworkAttempts ?? 0) >= 1);
      assert.match(String(result.errorMessage), /OFFLINE_NETWORK_BLOCKED/);
      assert.equal(globalThis.fetch, spyFetch, 'globalThis.fetch must be restored after offline run');
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  await test('14. Offline mode rejects empty/invalid fixtures and live fetch injection without falling back', async () => {
    const savedFetch = globalThis.fetch;
    let liveFetchCalls = 0;
    globalThis.fetch = async () => {
      liveFetchCalls++;
      throw new Error('Should never fall back to live network');
    };

    try {
      // Empty fixtures -> fail closed
      const emptyFixtureRes = await runScannerCli({
        argv: ['--offline'],
        env: {},
        offlineFixtures: {},
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: () => {},
      });
      assert.equal(emptyFixtureRes.exitCode, 1);
      assert.ok((emptyFixtureRes.blockedNetworkAttempts ?? 0) >= 1);
      assert.equal(liveFetchCalls, 0);

      // Invalid fixture object -> fail closed
      const invalidFixtureRes = await runScannerCli({
        argv: ['--offline'],
        env: {},
        offlineFixtures: {
          'https://rbi.org.in/robots.txt': { status: 999, contentType: 'text/plain', body: 'bad' },
        },
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: () => {},
      });
      assert.equal(invalidFixtureRes.exitCode, 1);
      assert.ok((invalidFixtureRes.blockedNetworkAttempts ?? 0) >= 1);
      assert.equal(liveFetchCalls, 0);

      // Direct injection of globalThis.fetch -> rejected
      const injectedLiveFetchRes = await runScannerCli({
        argv: ['--offline'],
        env: {},
        fetchFn: globalThis.fetch,
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: () => {},
      });
      assert.equal(injectedLiveFetchRes.exitCode, 1);
      assert.match(String(injectedLiveFetchRes.errorMessage), /OFFLINE_NETWORK_BLOCKED/);
      assert.equal(liveFetchCalls, 0);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  await test('15. Offline mode rejects incompatible and unsafe CLI flags and env overrides', async () => {
    for (const flag of [
      '--offline=false',
      '--no-offline',
      '--network',
      '--allow-network',
      '--live-fetch',
      '--fetch-live',
      '--external-fetch',
    ]) {
      let pipelineCalled = false;
      const res = await runScannerCli({
        argv: ['--offline', flag],
        env: {},
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: () => {},
        runPipelineFn: async () => {
          pipelineCalled = true;
          return makeFakeSummary();
        },
      });
      assert.equal(res.exitCode, 1, `Expected exitCode 1 for ${flag}`);
      assert.equal(pipelineCalled, false);
    }

    for (const badEnv of [
      { SCANNER_MODE: 'offline', OFFLINE_MODE: 'false' },
      { OFFLINE_MODE: 'maybe' },
      { ALLOW_NETWORK: 'true' },
      { ENABLE_FCM: 'yes' },
      { ENABLE_GEMINI_EXTRACTION: 'yes' },
    ]) {
      let pipelineCalled = false;
      const res = await runScannerCli({
        argv: [],
        env: badEnv,
        attachProcessSignals: false,
        writeOut: () => {},
        writeErr: () => {},
        runPipelineFn: async () => {
          pipelineCalled = true;
          return makeFakeSummary();
        },
      });
      assert.equal(res.exitCode, 1, `Expected exitCode 1 for env ${JSON.stringify(badEnv)}`);
      assert.equal(pipelineCalled, false);
    }

    const conflictRes = await runScannerCli({
      argv: ['--offline'],
      env: { OFFLINE_MODE: 'false' },
      attachProcessSignals: false,
      writeOut: () => {},
      writeErr: () => {},
    });
    assert.equal(conflictRes.exitCode, 1);
    assert.match(String(conflictRes.errorMessage), /INCOMPATIBLE_OPTIONS/);
  });

  console.log(`\nALL ${passed} SCANNER CLI REGRESSION TESTS PASSED.`);
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
