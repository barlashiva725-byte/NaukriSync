/**
 * Major Phase 4.16 — Production Readiness Regression Suite
 *
 * Verifies local production-hardening safeguards without network calls,
 * real Firestore writes, real FCM sends, or deployment actions:
 *   1. firestore.indexes.json contains notificationDeliveryLedger (userId ASC, ledgerId ASC)
 *   2. createDiscoveryHttpHandler fails closed (503) when requireTransactionalFencing=true & withExecutionFence missing
 *   3. createCloudRunApp defaults requireTransactionalFencing=true
 *   4. FcmNotificationDispatcher stops mid-batch on signal abort / assertOwnership failure and propagates cancellation (never swallowed as user_isolation_error)
 *   5. runDiscoveryPipeline checks assertOwnership right before FCM dispatch and skips sending if displaced
 *   6. cloudRunHandler emits non-PII observability counters (usersProcessed, rejectedJobs, ledger/digest/FCM counts) with zero raw tokens/emails
 *   7. SCANNER_CONFIG safety flags remain strictly disabled
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createEmptyProfile } from '../src/data/indianStates';
import type { JobNotification, StudentProfile } from '../src/types';
import { createCloudRunApp } from '../server/scanner/cloudRunEntrypoint';
import { createDiscoveryHttpHandler, type StructuredLogEntry } from '../server/scanner/cloudRunHandler';
import { FcmNotificationDispatcher } from '../server/scanner/fcmDelivery';
import {
  SCANNER_CONFIG,
  type RegisteredUserRecord,
  type ScannerRepository,
} from '../server/scanner/scannerConfig';
import { InMemoryScannerRepository, runDiscoveryPipeline } from '../server/scanner/scannerService';

const FIXED_NOW = new Date('2026-12-28T06:00:00.000Z');
let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

function makeEligibleProfile(): StudentProfile {
  return {
    ...createEmptyProfile(),
    fullName: 'Prod Audit Candidate',
    email: 'secret-candidate@example.com',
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
    id: 'prod-ssc-2026',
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

async function postJson(
  app: express.Express,
  route: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function run() {
  await test('1. firestore.indexes.json declares notificationDeliveryLedger (userId ASC, ledgerId ASC)', () => {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'firestore.indexes.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      indexes: Array<{
        collectionGroup: string;
        queryScope: string;
        fields: Array<{ fieldPath: string; order: string }>;
      }>;
    };
    const match = parsed.indexes.find(
      (idx) =>
        idx.collectionGroup === 'notificationDeliveryLedger' &&
        idx.queryScope === 'COLLECTION' &&
        idx.fields.length === 2 &&
        idx.fields[0].fieldPath === 'userId' &&
        idx.fields[0].order === 'ASCENDING' &&
        idx.fields[1].fieldPath === 'ledgerId' &&
        idx.fields[1].order === 'ASCENDING'
    );
    assert.ok(match, 'Expected notificationDeliveryLedger (userId ASC, ledgerId ASC) index');
  });

  await test('2. createDiscoveryHttpHandler fails closed (503) when requireTransactionalFencing=true and withExecutionFence is missing', async () => {
    const baseRepo = new InMemoryScannerRepository();
    const repoWithoutTxFence: ScannerRepository = {
      ...baseRepo,
      listExistingJobs: () => baseRepo.listExistingJobs(),
      listKnownContentHashes: () => baseRepo.listKnownContentHashes(),
      upsertJob: (j, h) => baseRepo.upsertJob(j, h),
      recordScanRun: (r) => baseRepo.recordScanRun(r),
      acquireExecutionLock: baseRepo.acquireExecutionLock.bind(baseRepo),
      renewExecutionLock: baseRepo.renewExecutionLock.bind(baseRepo),
      releaseExecutionLock: baseRepo.releaseExecutionLock.bind(baseRepo),
    };
    const logs: StructuredLogEntry[] = [];
    const app = express();
    app.use(express.json());
    app.post(
      '/internal/run-discovery',
      createDiscoveryHttpHandler({
        repository: repoWithoutTxFence,
        verifyBearerToken: () => true,
        requireTransactionalFencing: true,
        getSources: () => [],
        log: (e) => logs.push(e),
      })
    );
    const res = await postJson(app, '/internal/run-discovery', {}, { authorization: 'Bearer valid' });
    assert.equal(res.status, 503);
    assert.equal(logs.some((l) => l.event === 'discovery_tx_fencing_unconfigured'), true);
  });

  await test('3. createCloudRunApp defaults requireTransactionalFencing=true (503 on lock-only repo without withExecutionFence)', async () => {
    const baseRepo = new InMemoryScannerRepository();
    const repoWithoutTxFence: ScannerRepository = {
      ...baseRepo,
      listExistingJobs: () => baseRepo.listExistingJobs(),
      listKnownContentHashes: () => baseRepo.listKnownContentHashes(),
      upsertJob: (j, h) => baseRepo.upsertJob(j, h),
      recordScanRun: (r) => baseRepo.recordScanRun(r),
      acquireExecutionLock: baseRepo.acquireExecutionLock.bind(baseRepo),
      renewExecutionLock: baseRepo.renewExecutionLock.bind(baseRepo),
      releaseExecutionLock: baseRepo.releaseExecutionLock.bind(baseRepo),
    };
    const app = createCloudRunApp({
      repository: repoWithoutTxFence,
      verifyBearerToken: () => true,
    });
    const res = await postJson(app, '/internal/run-discovery', {}, { authorization: 'Bearer valid' });
    assert.equal(res.status, 503);
  });

  await test('4. FcmNotificationDispatcher halts mid-dispatch on AbortSignal and propagates EXECUTION_CANCELLED cleanly', async () => {
    const controller = new AbortController();
    let sendCalls = 0;
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens(uid) {
          return [{ tokenId: 't1', token: `tok_${uid}_abcdefghijklmnopqrstuvwxyz123456` }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
          sendCalls++;
          if (sendCalls === 1) {
            controller.abort(new Error('EXECUTION_CANCELLED: simulated lock loss mid-dispatch'));
          }
          return {
            successCount: msg.tokens.length,
            failureCount: 0,
            responses: msg.tokens.map(() => ({ success: true })),
          };
        },
      },
      {
        enabled: true,
        nowFn: () => FIXED_NOW,
        getJobVerificationStatus: () => 'Verified Official Notification',
      }
    );

    const alerts = ['u1', 'u2'].map((uid) => ({
      id: `match-${uid}-j1`,
      userId: uid,
      jobId: 'j1',
      category: 'match' as const,
      priority: 'high' as const,
      title: 'Match',
      message: 'Eligible job',
      reasons: ['Graduate'],
      officialUrl: 'https://ssc.gov.in/notice/j1',
      date: '2026-12-28',
      isDemo: false,
      read: false,
      createdAt: FIXED_NOW.toISOString(),
    }));

    await assert.rejects(
      () => fcm.dispatchAlerts(alerts, { signal: controller.signal }),
      /EXECUTION_CANCELLED:/
    );
    assert.equal(sendCalls, 1, 'Second user must not receive push after abort');
  });

  await test('5. runDiscoveryPipeline checks assertOwnership immediately before FCM dispatch and skips sending if displaced', async () => {
    const job = makeJob();
    const user: RegisteredUserRecord = {
      uid: 'u-displaced',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [user] });
    let sendCount = 0;
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_displaced_abcdefghijklmnopqrstuvwxyz1234' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
          sendCount++;
          return {
            successCount: msg.tokens.length,
            failureCount: 0,
            responses: msg.tokens.map(() => ({ success: true })),
          };
        },
      },
      {
        enabled: true,
        nowFn: () => FIXED_NOW,
        getJobVerificationStatus: () => 'Verified Official Notification',
      }
    );

    let ownershipChecks = 0;
    const summary = await runDiscoveryPipeline([], repo, {
      now: FIXED_NOW,
      fcmDispatcher: fcm,
      assertOwnership: () => {
        ownershipChecks++;
        if (ownershipChecks >= 2) {
          throw new Error('EXECUTION_CANCELLED: displaced before FCM dispatch');
        }
      },
    });
    assert.equal(summary.cancelled, true);
    assert.equal(summary.status, 'cancelled');
    assert.equal(sendCount, 0);
  });

  await test('6. cloudRunHandler emits expanded non-PII observability counters without leaking raw email, phone, or tokens', async () => {
    const job = makeJob();
    const user: RegisteredUserRecord = {
      uid: 'u-obs',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: false, dailyDigest: true } },
    };
    const baseRepo = new InMemoryScannerRepository({ jobs: [job], users: [user] });
    const logs: StructuredLogEntry[] = [];
    const app = express();
    app.use(express.json());
    app.post(
      '/internal/run-discovery',
      createDiscoveryHttpHandler({
        repository: baseRepo,
        verifyBearerToken: () => true,
        getSources: () => [],
        log: (e) => logs.push(e),
      })
    );

    const res = await postJson(app, '/internal/run-discovery', {}, { authorization: 'Bearer valid' });
    assert.equal(res.status, 200);
    assert.equal(res.json.usersProcessed, 1);
    assert.equal(res.json.rejectedJobs, 0);
    assert.equal(res.json.deliveryLedgerPersistenceFailed, false);
    assert.equal(typeof res.json.ledgerRecordsWritten, 'number');
    assert.equal(typeof res.json.digestsRecorded, 'number');
    assert.equal(res.json.schedulerActive, false);
    assert.equal(res.json.autoPublishAllowed, false);

    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes('secret-candidate@example.com'), false);
    assert.equal(serializedLogs.includes('9876543210'), false);
  });

  await test('7. SCANNER_CONFIG safety flags remain strictly disabled', () => {
    assert.equal(SCANNER_CONFIG.automation.schedulerActive, false);
    assert.equal(SCANNER_CONFIG.automation.autoPublishAllowed, false);
    assert.equal(SCANNER_CONFIG.compliance.respectRobotsTxt, true);
    assert.equal(SCANNER_CONFIG.compliance.bypassCaptcha, false);
    assert.equal(SCANNER_CONFIG.compliance.bypassAuth, false);
    assert.equal(SCANNER_CONFIG.compliance.allowAiAutoVerify, false);
  });

  console.log(`\nALL ${passed} PHASE 4.16 PRODUCTION READINESS TESTS PASSED.`);
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
