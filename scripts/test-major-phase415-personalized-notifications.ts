/**
 * Major Phase 4.15 — Personalized Notifications Regression Suite
 *
 * Tests the existing NaukriSync backend notification architecture end-to-end:
 *   - Canonical eligibility matching (`evaluateEligibility`) + strict published/verified filtering
 *   - User notification preference model with safe backward-compatible defaults
 *   - `eligible`, `potentially_eligible`, `ineligible`, `insufficient_information` distinctions
 *   - Stable alert IDs, deduplication, daily caps, and daily digest summaries
 *   - Retryable vs permanent FCM failure classification, bounded retries, per-user isolation
 *   - Privacy-safe structured logs (zero raw emails, phones, DOB, or FCM tokens)
 *   - Transactional Firestore delivery-status tracking preserving read/unread state
 *   - Strict multi-user isolation and invalid path ID rejection
 *   - Dry-run honesty (`deliveredCount === 0`, `actualNetworkSends === 0`, `schedulerActive === false`)
 *
 * Run with: npx tsx scripts/test-major-phase415-personalized-notifications.ts
 */

import assert from 'node:assert/strict';
import { createEmptyProfile } from '../src/data/indianStates';
import type { JobNotification, StudentProfile } from '../src/types';
import {
  buildDailyDigestsForUsers,
  generateDailyUserAlerts,
  generateMatchRecords,
  matchJobsForUser,
  resolveUserNotificationPreferences,
} from '../server/scanner/matchingService';
import {
  FcmNotificationDispatcher,
  classifyFcmError,
  hashTokenKey,
  type FcmLogEntry,
  type FcmMessagingClient,
  type FcmTokenProvider,
} from '../server/scanner/fcmDelivery';
import {
  FirestoreScannerRepository,
  buildNotificationLedgerDocId,
  projectNotificationPreferences,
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
  SCANNER_CONFIG,
  type DailyUserAlert,
  type JobChangeEvent,
  type OriginalJobSnapshot,
  type RegisteredUserRecord,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import { InMemoryScannerRepository, runDiscoveryPipeline } from '../server/scanner/scannerService';

const FIXED_NOW = new Date('2026-12-27T06:00:00.000Z');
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

function makeEligibleProfile(overrides: Partial<StudentProfile> = {}): StudentProfile {
  return {
    ...createEmptyProfile('Test Candidate', 'candidate@example.com'),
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
    ...overrides,
  };
}

function makeJob(overrides: Partial<JobNotification> = {}): JobNotification {
  return {
    id: 'ssc-cgl-2026-01',
    title: 'SSC Combined Graduate Level 2026',
    department: 'Department of Personnel',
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
    applicationEndDate: '2027-01-05', // 9 days away from FIXED_NOW -> closing soon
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
    selectionStages: ['Tier-I', 'Tier-II'],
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

class StrictFakeFirestore implements FirestoreLikeClient {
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
        const col = self.ensureCol(colPath);
        let entries = Array.from(col.entries());
        for (const f of state.filters ?? []) {
          entries = entries.filter(([, data]) => {
            const actual = data[f.field];
            if (f.op === '==') return actual === f.value;
            if (f.op === '!=') return actual !== f.value;
            if (f.op === '<') return String(actual ?? '') < String(f.value ?? '');
            if (f.op === '<=') return String(actual ?? '') <= String(f.value ?? '');
            if (f.op === '>') return String(actual ?? '') > String(f.value ?? '');
            if (f.op === '>=') return String(actual ?? '') >= String(f.value ?? '');
            return true;
          });
        }
        if (state.orderField) {
          const field = state.orderField;
          const mult = state.orderDir === 'desc' ? -1 : 1;
          entries.sort(([, a], [, b]) => {
            const av = a[field] && typeof a[field] === 'object' && 'toDate' in (a[field] as object)
              ? (a[field] as FirestoreTimestampLike).toDate().toISOString()
              : String(a[field] ?? '');
            const bv = b[field] && typeof b[field] === 'object' && 'toDate' in (b[field] as object)
              ? (b[field] as FirestoreTimestampLike).toDate().toISOString()
              : String(b[field] ?? '');
            return av.localeCompare(bv) * mult;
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

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const next = this.txChain.then(async () => {
      let sawWrite = false;
      const buffered: Array<() => Promise<void>> = [];
      const tx: FirestoreTransactionLike = {
        get: async (ref) => {
          if (sawWrite) throw new Error('READ_AFTER_WRITE');
          return ref.get();
        },
        create: (ref, data) => {
          sawWrite = true;
          buffered.push(() => ref.create(data).then(() => undefined));
          return tx;
        },
        set: (ref, data, options) => {
          sawWrite = true;
          buffered.push(() => ref.set(data, options).then(() => undefined));
          return tx;
        },
        update: (ref, data) => {
          sawWrite = true;
          buffered.push(() => ref.update(data).then(() => undefined));
          return tx;
        },
        delete: (ref) => {
          sawWrite = true;
          buffered.push(() => ref.delete().then(() => undefined));
          return tx;
        },
      };
      const result = await fn(tx);
      for (const op of buffered) await op();
      return result;
    });
    this.txChain = next.then(() => undefined, () => undefined);
    return next;
  }
}

async function run() {
  // 1. Eligible vs Ineligible users
  await testOffline('1. Eligible user receives personalized match + deadline alert; ineligible user receives none', () => {
    const job = makeJob();
    const eligibleUser: RegisteredUserRecord = { uid: 'u-elig', profile: makeEligibleProfile() };
    const overAgeUser: RegisteredUserRecord = {
      uid: 'u-overage',
      profile: makeEligibleProfile({ dateOfBirth: '1988-01-01', category: 'General' }),
    };
    const lowEduUser: RegisteredUserRecord = {
      uid: 'u-12th',
      profile: makeEligibleProfile({ educationLevel: '12th' }),
    };
    const wrongBranchUser: RegisteredUserRecord = {
      uid: 'u-civil',
      profile: makeEligibleProfile({ branchSpecialization: 'Civil Engineering' }),
    };
    const engJob = makeJob({
      id: 'isro-cs-2026',
      recruitmentCategory: 'ISRO',
      allowedStreams: ['Engineering'],
      courseAndBranchRequirements: 'B.Tech in Computer Science',
    });

    const { alerts } = generateDailyUserAlerts(
      [eligibleUser, overAgeUser, lowEduUser, wrongBranchUser],
      [job, engJob],
      [],
      FIXED_NOW
    );

    const eligAlerts = alerts.filter((a) => a.userId === 'u-elig');
    assert.equal(eligAlerts.some((a) => a.id === 'match-u-elig-ssc-cgl-2026-01' && a.matchClassification === 'eligible'), true);
    assert.equal(eligAlerts.some((a) => a.id === 'deadline-u-elig-ssc-cgl-2026-01-2027-01-05'), true);
    assert.equal(eligAlerts.some((a) => a.id === 'match-u-elig-isro-cs-2026'), true);
    assert.equal(eligAlerts.every((a) => a.deliveryStatus === 'pending' && a.deliveryAttempts === 0), true);
    assert.equal(alerts.filter((a) => a.userId === 'u-overage').length, 0);
    assert.equal(alerts.filter((a) => a.userId === 'u-12th').length, 0);
    assert.equal(alerts.filter((a) => a.userId === 'u-civil' && a.jobId === 'isro-cs-2026').length, 0);
  });

  // 2. Insufficient profile info & potentially_eligible distinctions
  await testOffline('2. Insufficient profile info and potentially_eligible never falsely claim eligibility', () => {
    const job = makeJob();
    const conflictJob = makeJob({
      id: 'conflict-job-1',
      minAge: 35,
      maxAgeGeneral: 25, // contradictory limits -> potentially_eligible
    });
    const incompleteUser: RegisteredUserRecord = {
      uid: 'u-incomplete',
      profile: {
        ...createEmptyProfile('', ''),
        educationLevel: 'Graduate',
        currentEducationStatus: 'Completed',
        // Missing dateOfBirth, percentage, nationality
      },
    };
    const conflictUser: RegisteredUserRecord = {
      uid: 'u-conflict',
      profile: makeEligibleProfile(),
    };

    // Default conservative preferences: do NOT emit match alerts claiming certainty
    const defaultRes = generateDailyUserAlerts([incompleteUser, conflictUser], [job, conflictJob], [], FIXED_NOW);
    assert.equal(defaultRes.alerts.filter((a) => a.userId === 'u-incomplete').length, 0);
    assert.equal(defaultRes.alerts.filter((a) => a.userId === 'u-conflict' && a.jobId === 'conflict-job-1').length, 0);
    assert.ok(defaultRes.stats.insufficientInfoSkipped >= 1);
    assert.ok(defaultRes.stats.potentiallyEligibleSkipped >= 1);

    // Explicit opt-in emits clearly worded non-claiming verification alerts
    const optInIncomplete: RegisteredUserRecord = {
      ...incompleteUser,
      notificationPreferences: { includeInsufficientInformation: true },
    };
    const optInConflict: RegisteredUserRecord = {
      ...conflictUser,
      notificationPreferences: { includePotentiallyEligible: true },
    };
    const optInRes = generateDailyUserAlerts([optInIncomplete, optInConflict], [job, conflictJob], [], FIXED_NOW);
    const infoAlert = optInRes.alerts.find((a) => a.userId === 'u-incomplete' && a.jobId === job.id);
    assert.ok(infoAlert);
    assert.equal(infoAlert.matchClassification, 'insufficient_information');
    assert.ok(infoAlert.title.startsWith('Verify eligibility:'));
    assert.equal(infoAlert.title.includes('Eligible match'), false);

    const potAlert = optInRes.alerts.find((a) => a.userId === 'u-conflict' && a.jobId === conflictJob.id);
    assert.ok(potAlert);
    assert.equal(potAlert.matchClassification, 'potentially_eligible');
    assert.ok(potAlert.title.startsWith('Manual review advised:'));
  });

  // 3. Disabled preferences prevent generation and delivery
  await testOffline('3. Disabled preferences prevent alert generation, category delivery, and push dispatch', () => {
    const job = makeJob();
    const masterOff: RegisteredUserRecord = {
      uid: 'u-off',
      profile: makeEligibleProfile(),
      notificationPreferences: { notificationsEnabled: false },
    };
    const channelsOff: RegisteredUserRecord = {
      uid: 'u-noch',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: false, dailyDigest: false } },
    };
    const noMatchCat: RegisteredUserRecord = {
      uid: 'u-nomatch',
      profile: makeEligibleProfile(),
      notificationPreferences: { alertCategories: { match: false, deadline: true, corrigendum: true, status_change: true } },
    };
    const pushOnlyOff: RegisteredUserRecord = {
      uid: 'u-nopush',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: false, dailyDigest: true } },
    };

    const { alerts, stats } = generateDailyUserAlerts(
      [masterOff, channelsOff, noMatchCat, pushOnlyOff],
      [job],
      [],
      FIXED_NOW
    );
    assert.equal(alerts.filter((a) => a.userId === 'u-off').length, 0);
    assert.equal(alerts.filter((a) => a.userId === 'u-noch').length, 0);
    assert.equal(alerts.some((a) => a.userId === 'u-nomatch' && a.category === 'match'), false);
    assert.equal(alerts.some((a) => a.userId === 'u-nomatch' && a.category === 'deadline'), true);
    const noPushAlert = alerts.find((a) => a.userId === 'u-nopush' && a.category === 'match');
    assert.ok(noPushAlert);
    assert.deepEqual(noPushAlert.channels, ['in_app', 'daily_digest']);
    assert.ok(stats.skippedByPreferences >= 3);
  });

  // 4. Category, level, state, qualification preferences & daily cap
  await testOffline('4. Category, level, state, minQualification preferences and daily cap are respected without mutating profile', () => {
    const sscJob = makeJob({ id: 'j-ssc', recruitmentCategory: 'SSC', level: 'Central', minEducation: 'Graduate' });
    const bankJob = makeJob({ id: 'j-bank', recruitmentCategory: 'Banking', shortOrg: 'IBPS', level: 'Central', minEducation: 'Graduate' });
    const stateJob = makeJob({
      id: 'j-mh',
      recruitmentCategory: 'State Public Service Commissions',
      shortOrg: 'MPSC',
      level: 'State',
      state: 'Maharashtra',
      eligibleStates: ['Maharashtra'],
      minEducation: '10th',
    });
    const otherStateJob = makeJob({
      id: 'j-kl',
      recruitmentCategory: 'State Public Service Commissions',
      shortOrg: 'KPSC',
      level: 'State',
      state: 'Kerala',
      eligibleStates: ['Kerala'],
      minEducation: 'Graduate',
    });

    const user: RegisteredUserRecord = {
      uid: 'u-pref',
      profile: makeEligibleProfile({ preferredCategories: ['Banking'] }),
      trackedStages: { 'j-ssc': { stage: 'preparing', reminderEnabled: true } },
    };
    const origCats = [...user.profile.preferredCategories];

    const res1 = generateDailyUserAlerts([user], [sscJob, bankJob, stateJob, otherStateJob], [], FIXED_NOW);
    assert.equal(res1.alerts.some((a) => a.jobId === 'j-bank' && a.category === 'match'), true);
    assert.equal(res1.alerts.some((a) => a.jobId === 'j-ssc' && a.category === 'match'), false);
    // Explicitly tracked job still gets its deadline reminder even outside preferredCategories
    assert.equal(res1.alerts.some((a) => a.jobId === 'j-ssc' && a.category === 'deadline'), true);
    assert.deepEqual(user.profile.preferredCategories, origCats);

    // State + minQualification filter + daily cap
    const filteredUser: RegisteredUserRecord = {
      uid: 'u-filt',
      profile: makeEligibleProfile(),
      notificationPreferences: {
        preferredRecruitmentCategories: [],
        preferredStates: ['Maharashtra'],
        minQualificationFilter: 'Graduate',
        maxAlertsPerDay: 1,
      },
    };
    const res2 = generateDailyUserAlerts([filteredUser], [sscJob, bankJob, stateJob, otherStateJob], [], FIXED_NOW);
    assert.equal(res2.alerts.filter((a) => a.userId === 'u-filt').length, 1);
    assert.ok(res2.stats.cappedByDailyLimit >= 1);
    assert.equal(res2.alerts.some((a) => a.jobId === 'j-mh'), false); // filtered out by minQualificationFilter: Graduate vs 10th
    assert.equal(res2.alerts.some((a) => a.jobId === 'j-kl'), false); // filtered out by preferredStates
  });

  // 5. Sample, Pending, Unpublished, Expired, Cancelled exclusion
  await testOffline('5. Sample, Pending, unpublished, Expired, and Cancelled jobs never generate match/deadline alerts', () => {
    const user: RegisteredUserRecord = { uid: 'u1', profile: makeEligibleProfile() };
    const sample = makeJob({ id: 'j-sample', verificationStatus: 'Sample / Demo Data', isPublished: true });
    const pending = makeJob({ id: 'j-pending', verificationStatus: 'Pending Verification', isPublished: true });
    const unpublished = makeJob({ id: 'j-draft', verificationStatus: 'Verified Official Notification', isPublished: false });
    const omittedPub = makeJob({ id: 'j-undef', verificationStatus: 'Verified Official Notification', isPublished: undefined });
    const expired = makeJob({ id: 'j-exp', verificationStatus: 'Expired', recruitmentStatus: 'Closed', applicationEndDate: '2026-12-01' });
    const cancelled = makeJob({ id: 'j-can', verificationStatus: 'Cancelled', recruitmentStatus: 'Cancelled' });
    const valid = makeJob({ id: 'j-valid' });

    const allJobs = [sample, pending, unpublished, omittedPub, expired, cancelled, valid];
    assert.deepEqual(
      matchJobsForUser(user, allJobs, { now: FIXED_NOW }).map((m) => m.jobId),
      ['j-valid']
    );
    assert.deepEqual(
      generateMatchRecords([user], allJobs, { now: FIXED_NOW }).map((m) => m.jobId),
      ['j-valid']
    );

    const bogusEvents: JobChangeEvent[] = [
      { eventId: 'e-sample', type: 'corrigendum', jobId: 'j-sample', jobTitle: 'Sample', shortOrg: 'SSC', summary: 'x', officialUrl: 'https://ssc.gov.in', date: '2026-12-27' },
      { eventId: 'e-pending', type: 'deadline_extended', jobId: 'j-pending', jobTitle: 'Pending', shortOrg: 'SSC', summary: 'x', officialUrl: 'https://ssc.gov.in', date: '2026-12-27' },
      { eventId: 'e-draft', type: 'corrigendum', jobId: 'j-draft', jobTitle: 'Draft', shortOrg: 'SSC', summary: 'x', officialUrl: 'https://ssc.gov.in', date: '2026-12-27' },
      { eventId: 'e-exp', type: 'status_expired', jobId: 'j-exp', jobTitle: 'Expired', shortOrg: 'SSC', summary: 'Closed', officialUrl: 'https://ssc.gov.in', date: '2026-12-27' },
    ];
    const { alerts, stats } = generateDailyUserAlerts([user], allJobs, bogusEvents, FIXED_NOW);
    assert.equal(alerts.every((a) => a.jobId === 'j-valid'), true);
    assert.equal(stats.skippedUnpublishedOrInvalid, 3);
  });

  // 6. Tracked cancellation & duplicate scan idempotency + Daily digest
  await testOffline('6. Duplicate scans produce zero duplicates, meaningful status change creates one alert, and daily digest stays dry-run', () => {
    const valid = makeJob({ id: 'j-valid' });
    const cancelled = makeJob({ id: 'j-can', verificationStatus: 'Cancelled', recruitmentStatus: 'Cancelled' });
    const user: RegisteredUserRecord = {
      uid: 'u-track',
      profile: makeEligibleProfile(),
      trackedStages: { 'j-can': { stage: 'preparing', reminderEnabled: true } },
    };
    const cancelEvent: JobChangeEvent = {
      eventId: 'cancel-j-can-2026',
      type: 'status_cancelled',
      jobId: 'j-can',
      jobTitle: cancelled.title,
      shortOrg: 'SSC',
      summary: 'Cancelled via official notice.',
      officialUrl: cancelled.officialUrl,
      date: '2026-12-27',
    };

    const run1 = generateDailyUserAlerts([user], [valid, cancelled], [cancelEvent], FIXED_NOW);
    assert.equal(run1.alerts.some((a) => a.category === 'status_change' && a.jobId === 'j-can'), true);

    user.existingAlertIds = new Set(run1.alerts.map((a) => a.id));
    const run2 = generateDailyUserAlerts([user], [valid, cancelled], [cancelEvent], FIXED_NOW);
    assert.equal(run2.alerts.length, 0);
    assert.equal(run2.stats.duplicatesPrevented, run1.alerts.length);

    // Daily digest respects opt-out and stays strictly dry_run
    const digestOffUser: RegisteredUserRecord = {
      uid: 'u-nodigest',
      profile: makeEligibleProfile(),
      notificationPreferences: { dailyDigestEnabled: false },
    };
    const digests = buildDailyDigestsForUsers(
      [user, digestOffUser],
      [
        ...run1.alerts,
        { ...run1.alerts[0], id: 'match-u-nodigest-j-valid', userId: 'u-nodigest' },
      ],
      FIXED_NOW
    );
    assert.equal(digests.find((d) => d.userId === 'u-track')?.deliveryStatus, 'dry_run');
    assert.equal(digests.find((d) => d.userId === 'u-nodigest')?.deliveryStatus, 'skipped_preferences');
    assert.equal(JSON.stringify(digests).includes('9876543210'), false);
    assert.equal(JSON.stringify(digests).includes('candidate@example.com'), false);
  });

  // 7. Retryable vs permanent FCM failures, bounded retries, per-user isolation, privacy-safe logs
  await testOffline('7. FcmNotificationDispatcher classifies retryable/permanent failures, isolates failing users, protects duplicates, and scrubs logs', async () => {
    assert.equal(classifyFcmError('messaging/server-unavailable'), 'retryable');
    assert.equal(classifyFcmError('messaging/quota-exceeded'), 'retryable');
    assert.equal(classifyFcmError('messaging/deadline-exceeded'), 'retryable');
    assert.equal(classifyFcmError('messaging/invalid-registration-token'), 'permanent');
    assert.equal(classifyFcmError('messaging/registration-token-not-registered'), 'permanent');
    assert.equal(classifyFcmError('messaging/invalid-argument'), 'permanent');

    const logs: FcmLogEntry[] = [];
    const removedTokens: Array<{ userId: string; tokenIds: string[] }> = [];
    const tokenProvider: FcmTokenProvider = {
      async listUserFcmTokens(userId) {
        if (userId === 'u-boom') throw new Error('simulated token lookup failure for u-boom');
        if (userId === 'u-perm') {
          const err = new Error('invalid credential') as Error & { code: string };
          err.code = 'permission-denied';
          throw err;
        }
        if (userId === 'u-ok') {
          return [{ tokenId: 't-ok', token: 'token_ok_abcdefghijklmnopqrstuvwxyz1234' }];
        }
        if (userId === 'u-fail') {
          return [
            { tokenId: 't-stale', token: 'token_stale_abcdefghijklmnopqrstuvwxyz12' },
            { tokenId: 't-temp', token: 'token_temp_abcdefghijklmnopqrstuvwxyz123' },
          ];
        }
        return [];
      },
      async deleteStaleFcmTokens(userId, tokenIds) {
        removedTokens.push({ userId, tokenIds });
        return tokenIds.length;
      },
    };

    let tempAttempts = 0;
    const messagingClient: FcmMessagingClient = {
      async sendEachForMulticast(msg) {
        return {
          successCount: msg.tokens.filter((t) => t.startsWith('token_ok_')).length,
          failureCount: msg.tokens.filter((t) => !t.startsWith('token_ok_')).length,
          responses: msg.tokens.map((t) => {
            if (t.startsWith('token_ok_')) return { success: true };
            if (t.startsWith('token_stale_')) {
              return { success: false, error: { code: 'messaging/registration-token-not-registered' } };
            }
            tempAttempts++;
            return tempAttempts >= 2
              ? { success: true }
              : { success: false, error: { code: 'messaging/server-unavailable' } };
          }),
        };
      },
    };

    const baseAlert = (id: string, userId: string, extra: Partial<DailyUserAlert> = {}): DailyUserAlert => ({
      id,
      userId,
      jobId: 'j-valid',
      category: 'match',
      priority: 'normal',
      title: 'Eligible match: SSC CGL',
      message: 'Contact candidate@example.com or 9876543210 for info',
      reasons: ['Graduate'],
      officialUrl: 'https://ssc.gov.in/notice/cgl-2026',
      date: '2026-12-27',
      isDemo: false,
      read: false,
      createdAt: FIXED_NOW.toISOString(),
      ...extra,
    });

    const dispatcher = new FcmNotificationDispatcher(tokenProvider, messagingClient, {
      enabled: true, // mock client only — zero real network sends
      maxRetries: 1,
      baseBackoffMs: 0,
      nowFn: () => FIXED_NOW,
      getJobVerificationStatus: () => 'Verified Official Notification',
      log: (entry) => logs.push(entry),
    });

    const report = await dispatcher.dispatchAlerts([
      baseAlert('a-boom', 'u-boom'),
      baseAlert('a-perm', 'u-perm'),
      baseAlert('a-ok', 'u-ok'),
      baseAlert('a-already', 'u-ok', { deliveryStatus: 'delivered' }),
      baseAlert('a-fail', 'u-fail'),
      baseAlert('a-push-off', 'u-ok', { channels: ['in_app'] }),
    ]);

    assert.equal(report.userErrorsIsolated, 2);
    assert.equal(report.skippedDuplicates, 1);
    assert.equal(report.skippedPreferences, 1);
    assert.deepEqual(report.deliveredAlertIds, ['a-ok']);
    assert.deepEqual(report.partialAlertIds, ['a-fail']);
    assert.equal(report.retriesPerformed, 1);
    assert.equal(report.staleTokensRemoved, 1);
    assert.deepEqual(removedTokens, [{ userId: 'u-fail', tokenIds: ['t-stale'] }]);
    assert.equal(report.deliveryRecords.find((r) => r.alertId === 'a-ok')?.deliveredAt, FIXED_NOW.toISOString());
    assert.equal(report.deliveryRecords.find((r) => r.alertId === 'a-boom')?.deliveredAt, undefined);
    // Generic lookup error defaults to retryable; explicit permission-denied is permanent
    assert.equal(report.deliveryRecords.find((r) => r.alertId === 'a-boom')?.status, 'failed_retryable');
    assert.equal(report.deliveryRecords.find((r) => r.alertId === 'a-perm')?.status, 'failed_permanent');
    assert.equal(report.deliveryRecords.find((r) => r.alertId === 'a-fail')?.status, 'partial');
    assert.equal(report.deliveryRecords.find((r) => r.alertId === 'a-fail')?.errorClass, 'permanent');

    // Privacy-safe log check
    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes('u-boom'), false);
    assert.equal(serializedLogs.includes('candidate@example.com'), false);
    assert.equal(serializedLogs.includes('9876543210'), false);
    assert.equal(serializedLogs.includes('token_ok_'), false);
  });

  // 8. Dry-run honesty and read-state consistency in pipeline
  await testOffline('8. Pipeline keeps FCM in dry-run, generates dailyDigests, and enforces schedulerActive=false / autoPublishAllowed=false', async () => {
    const repo = new InMemoryScannerRepository({
      jobs: [makeJob({ id: 'j-live' })],
      users: [{ uid: 'u-1', profile: makeEligibleProfile() }],
    });
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_dryrun_abcdefghijklmnopqrstuvwxyz1' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      null,
      { enabled: false, nowFn: () => FIXED_NOW }
    );

    const summary = await runDiscoveryPipeline([], repo, {
      now: FIXED_NOW,
      fcmDispatcher: fcm,
    });
    assert.equal(summary.schedulerActive, false);
    assert.equal(summary.autoPublishAllowed, false);
    assert.equal(SCANNER_CONFIG.automation.schedulerActive, false);
    assert.equal(SCANNER_CONFIG.automation.autoPublishAllowed, false);
    assert.ok(summary.alertsCreated >= 1);
    assert.equal(summary.fcmReport?.mode, 'disabled_dry_run');
    assert.equal(summary.fcmReport?.actualNetworkSends, 0);
    assert.equal(summary.fcmReport?.deliveredCount, 0);
    assert.ok((summary.dailyDigests?.length ?? 0) >= 1);
    assert.equal(summary.dailyDigests?.[0].deliveryStatus, 'dry_run');
  });

  // 9. Firestore persistence, backward compatibility, multi-user isolation, read-state consistency
  await testMockFirestore('9. FirestoreScannerRepository preserves read state, enforces multi-user isolation, handles legacy profiles, and rejects invalid IDs', async () => {
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const repo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });

    // Seed legacy user (NO notificationPreferences field) and user with explicit prefs
    await db.collection('users').doc('user-a').set({
      fullName: 'Alice Private',
      email: 'alice@example.com',
      phone: '9999988888',
      dateOfBirth: '2000-01-01',
      nationality: 'Indian',
      educationLevel: 'Graduate',
      currentEducationStatus: 'Completed',
      preferredCategories: ['SSC'],
    });
    await db.collection('users').doc('user-b').set({
      fullName: 'Bob Private',
      email: 'bob@example.com',
      notificationPreferences: {
        notificationsEnabled: false,
        maxAlertsPerDay: 999, // clamped to 50
      },
    });

    const users = await repo.listRegisteredUsers();
    const ua = users.find((u) => u.uid === 'user-a')!;
    const ub = users.find((u) => u.uid === 'user-b')!;
    assert.equal(ua.notificationPreferences, undefined); // never fabricated!
    assert.equal(ua.profile.email, ''); // PII minimized
    assert.deepEqual(resolveUserNotificationPreferences(ua).preferredRecruitmentCategories, ['SSC']);
    assert.equal(ub.notificationPreferences?.notificationsEnabled, false);
    assert.equal(ub.notificationPreferences?.maxAlertsPerDay, 50);
    assert.equal(projectNotificationPreferences({}), undefined);

    // Invalid path traversal IDs must be rejected cleanly
    const badRes = await repo.saveUserAlertsWithCreated([
      {
        id: '../escape',
        userId: 'user-a',
        jobId: 'j1',
        category: 'match',
        priority: 'normal',
        title: 'Bad',
        message: 'Bad',
        reasons: [],
        officialUrl: 'https://ssc.gov.in',
        date: '2026-12-27',
        isDemo: false,
        read: false,
        createdAt: clock.getNow().toISOString(),
      },
    ]);
    assert.equal(badRes.savedCount, 0);
    assert.deepEqual(badRes.failedAlertIds, ['../escape']);

    // Save alert for user-a, mark read=true, re-save duplicate -> read stays true
    const alertA: DailyUserAlert = {
      id: 'match-user-a-j1',
      userId: 'user-a',
      jobId: 'j1',
      category: 'match',
      priority: 'normal',
      title: 'Match A',
      message: 'Valid',
      reasons: ['Graduate'],
      officialUrl: 'https://ssc.gov.in',
      date: '2026-12-27',
      isDemo: false,
      read: false,
      createdAt: clock.getNow().toISOString(),
    };
    const first = await repo.saveUserAlertsWithCreated([alertA]);
    assert.equal(first.savedCount, 1);
    await repo.markAlertRead('user-a', alertA.id, true);
    const dup = await repo.saveUserAlertsWithCreated([alertA]);
    assert.equal(dup.savedCount, 0);
    assert.equal(dup.duplicatesSkipped, 1);

    // Cross-user delivery status update must be rejected (multi-user isolation)
    const crossUser = await repo.recordAlertDeliveryStatus('user-b', alertA.id, {
      status: 'delivered',
      attempts: 1,
      attemptedAt: clock.getNow().toISOString(),
      deliveredAt: clock.getNow().toISOString(),
    });
    assert.equal(crossUser.updated, false);

    // Dry-run status update never sets deliveredAt and preserves read=true
    const dryUpd = await repo.recordAlertDeliveryStatus('user-a', alertA.id, {
      status: 'dry_run',
      attempts: 0,
      attemptedAt: clock.getNow().toISOString(),
    });
    assert.equal(dryUpd.updated, true);
    const afterDry = (await repo.listUserAlerts('user-a'))[0];
    assert.equal(afterDry.read, true);
    assert.equal(afterDry.deliveryStatus, 'dry_run');
    assert.equal(afterDry.deliveredAt, undefined);

    // Retryable failure -> delivered -> cannot regress back to failed_retryable
    clock.tick(1000);
    await repo.recordAlertDeliveryStatus('user-a', alertA.id, {
      status: 'failed_retryable',
      attempts: 1,
      attemptedAt: clock.getNow().toISOString(),
      errorClass: 'retryable',
      errorCode: 'messaging/server-unavailable',
    });
    clock.tick(1000);
    const deliveredIso = clock.getNow().toISOString();
    await repo.recordAlertDeliveryStatus('user-a', alertA.id, {
      status: 'delivered',
      attempts: 2,
      attemptedAt: deliveredIso,
      deliveredAt: deliveredIso,
    });
    clock.tick(1000);
    const regressed = await repo.recordAlertDeliveryStatus('user-a', alertA.id, {
      status: 'failed_retryable',
      attempts: 3,
      attemptedAt: clock.getNow().toISOString(),
    });
    assert.equal(regressed.updated, false);
    assert.equal(regressed.reason, 'already_delivered');

    const finalAlert = (await repo.listUserAlerts('user-a'))[0];
    assert.equal(finalAlert.read, true);
    assert.equal(finalAlert.deliveryStatus, 'delivered');
    assert.equal(finalAlert.deliveryAttempts, 2);
    assert.equal(finalAlert.deliveredAt, deliveredIso);
    assert.equal((await repo.listUserAlerts('user-b')).length, 0);
  });

  // 10. Transactional fencing enforced on recordAlertDeliveryStatus
  await testMockFirestore('10. Fenced FirestoreScannerRepository rejects stale worker delivery-status writes', async () => {
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const base = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    await base.acquireExecutionLock('daily-discovery', 'worker-a', 5_000, clock.getNow());
    const repoA = base.withExecutionFence({ lockKey: 'daily-discovery', ownerId: 'worker-a', fencingToken: 1, nowFn: () => clock.getNow() });
    await repoA.saveUserAlertsWithCreated([
      {
        id: 'alert-fenced-1',
        userId: 'user-a',
        jobId: 'j1',
        category: 'match',
        priority: 'normal',
        title: 'Fenced',
        message: 'Fenced',
        reasons: [],
        officialUrl: 'https://ssc.gov.in',
        date: '2026-12-27',
        isDemo: false,
        read: false,
        createdAt: clock.getNow().toISOString(),
      },
    ]);
    clock.tick(6_000);
    await base.acquireExecutionLock('daily-discovery', 'worker-b', 30_000, clock.getNow());
    await assert.rejects(
      () =>
        repoA.recordAlertDeliveryStatus('user-a', 'alert-fenced-1', {
          status: 'delivered',
          attempts: 1,
          attemptedAt: clock.getNow().toISOString(),
          deliveredAt: clock.getNow().toISOString(),
        }),
      /EXECUTION_CANCELLED: fencing check failed/
    );
    // Persisted document must remain completely unchanged after fenced rejection
    const storedAfter = (await base.listUserAlerts('user-a')).find((a) => a.id === 'alert-fenced-1');
    assert.ok(storedAfter);
    assert.equal(storedAfter.deliveryStatus, 'pending');
    assert.equal(storedAfter.deliveryAttempts, 0);
    assert.equal(storedAfter.deliveredAt, undefined);
    assert.equal(storedAfter.read, false);
  });

  // 11. Independent channel enforcement: push-only & digest-only & master off
  await testOffline('11. Independent channels: inApp:false/push:true never persists in-app; digest-only builds digest; master-off blocks tracked reminders', async () => {
    const job = makeJob({ id: 'j-ch' });
    const pushOnlyUser: RegisteredUserRecord = {
      uid: 'u-pushonly',
      profile: makeEligibleProfile(),
      trackedStages: { 'j-ch': { stage: 'preparing', reminderEnabled: true } },
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const digestOnlyUser: RegisteredUserRecord = {
      uid: 'u-digestonly',
      profile: makeEligibleProfile(),
      trackedStages: { 'j-ch': { stage: 'preparing', reminderEnabled: true } },
      notificationPreferences: { channels: { inApp: false, push: false, dailyDigest: true } },
    };
    const masterOffTracked: RegisteredUserRecord = {
      uid: 'u-masteroff',
      profile: makeEligibleProfile(),
      trackedStages: { 'j-ch': { stage: 'preparing', reminderEnabled: true } },
      notificationPreferences: { notificationsEnabled: false, channels: { inApp: true, push: true, dailyDigest: true } },
    };

    const repo = new InMemoryScannerRepository({
      jobs: [job],
      users: [pushOnlyUser, digestOnlyUser, masterOffTracked],
    });
    const dispatched: DailyUserAlert[] = [];
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens(uid) {
          return [{ tokenId: `tok-${uid}`, token: `token_${uid}_abcdefghijklmnopqrstuvwxyz1234` }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      null,
      {
        enabled: false,
        nowFn: () => FIXED_NOW,
        onDeliveryRecord: (rec) => {
          dispatched.push({
            id: rec.alertId,
            userId: rec.userId,
            jobId: job.id,
            category: 'match',
            priority: 'normal',
            title: '',
            message: '',
            reasons: [],
            officialUrl: job.officialUrl,
            date: '2026-12-27',
            isDemo: false,
            read: false,
            createdAt: rec.firstAttemptedAt,
          });
        },
      }
    );

    const summary = await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: fcm });
    const persisted = Array.from(repo.savedAlerts.values());
    assert.equal(persisted.length, 0); // zero in-app docs persisted for any of these 3 users
    assert.equal(summary.alertsCreated, 0);
    assert.equal(dispatched.some((a) => a.userId === 'u-pushonly'), true);
    assert.equal(dispatched.some((a) => a.userId === 'u-digestonly'), false);
    assert.equal(dispatched.some((a) => a.userId === 'u-masteroff'), false);
    assert.equal(summary.dailyDigests?.some((d) => d.userId === 'u-digestonly' && d.deliveryStatus === 'dry_run' && d.items.length >= 1), true);
    assert.equal(summary.dailyDigests?.some((d) => d.userId === 'u-pushonly'), false);
    assert.equal(summary.dailyDigests?.some((d) => d.userId === 'u-masteroff'), false);
  });

  // 12. Fail-closed missing-job events & cancellation with preserved original evidence
  await testOffline('12. Change events missing from jobsById fail closed; cancellations with valid original snapshot succeed while unverified fail closed', () => {
    const user: RegisteredUserRecord = {
      uid: 'u-ev',
      profile: makeEligibleProfile(),
      trackedStages: {
        'j-missing-cancel': { stage: 'applied', reminderEnabled: true },
        'j-cancel-valid': { stage: 'applied', reminderEnabled: true },
        'j-cancel-noev': { stage: 'applied', reminderEnabled: true },
      },
    };
    const cancelledWithSnapshot = makeJob({
      id: 'j-cancel-valid',
      verificationStatus: 'Cancelled',
      recruitmentStatus: 'Cancelled',
      isPublished: false,
      lastVerifiedDate: '',
      verifiedByUid: '',
    });
    const cancelledNoEvidence = makeJob({
      id: 'j-cancel-noev',
      verificationStatus: 'Cancelled',
      recruitmentStatus: 'Cancelled',
      isPublished: false,
      lastVerifiedDate: '',
      verifiedByUid: '',
      verificationHistory: [],
    });
    const snapshot: OriginalJobSnapshot = {
      jobId: 'j-cancel-valid',
      sourceId: 'src-ssc',
      advtNumber: 'SSC/CGL/2026',
      title: cancelledWithSnapshot.title,
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2027-01-05',
      vacancies: 100,
      officialUrl: 'https://ssc.gov.in/notice/cgl-2026',
      officialPdfUrl: 'https://ssc.gov.in/files/cgl-2026.pdf',
      verificationStatus: 'Verified Official Notification',
      capturedAt: FIXED_NOW.toISOString(),
    };
    const events: JobChangeEvent[] = [
      { eventId: 'ev-miss-corr', type: 'corrigendum', jobId: 'j-missing', jobTitle: 'Ghost', shortOrg: 'SSC', summary: 'x', officialUrl: 'https://ssc.gov.in/notice/ghost', date: '2026-12-27' },
      { eventId: 'ev-miss-ext', type: 'deadline_extended', jobId: 'j-missing', jobTitle: 'Ghost', shortOrg: 'SSC', summary: 'x', officialUrl: 'https://ssc.gov.in/notice/ghost', date: '2026-12-27' },
      { eventId: 'ev-miss-can', type: 'status_cancelled', jobId: 'j-missing-cancel', jobTitle: 'Ghost', shortOrg: 'SSC', summary: 'x', officialUrl: 'https://ssc.gov.in/notice/ghost', date: '2026-12-27' },
      { eventId: 'ev-bad-url', type: 'status_cancelled', jobId: 'j-cancel-valid', jobTitle: 'BadUrl', shortOrg: 'SSC', summary: 'x', officialUrl: 'https://evil.example/cancel', date: '2026-12-27' },
      { eventId: 'ev-valid-can', type: 'status_cancelled', jobId: 'j-cancel-valid', jobTitle: 'Valid Cancel', shortOrg: 'SSC', summary: 'Cancelled officially', officialUrl: 'https://ssc.gov.in/notice/cancel', date: '2026-12-27' },
      { eventId: 'ev-noev-can', type: 'status_cancelled', jobId: 'j-cancel-noev', jobTitle: 'No Evidence Cancel', shortOrg: 'SSC', summary: 'Unverified cancel', officialUrl: 'https://ssc.gov.in/notice/noev', date: '2026-12-27' },
    ];

    const { alerts, stats } = generateDailyUserAlerts(
      [user],
      [cancelledWithSnapshot, cancelledNoEvidence],
      events,
      FIXED_NOW,
      { originalSnapshots: [snapshot] }
    );
    assert.deepEqual(
      alerts.map((a) => a.id),
      ['event-u-ev-ev-valid-can']
    );
    assert.equal(stats.skippedUnpublishedOrInvalid, 5);
  });

  // 13. Partial status cannot regress & delivered requires valid timestamp (both repos)
  await testMockFirestore('13. Partial delivery status cannot regress and delivered requires valid deliveredAt in Firestore and InMemory repos', async () => {
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const fsRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const memRepo = new InMemoryScannerRepository({ users: [{ uid: 'user-a', profile: makeEligibleProfile() }] });

    const alert: DailyUserAlert = {
      id: 'alert-state-1',
      userId: 'user-a',
      jobId: 'j1',
      category: 'match',
      priority: 'normal',
      title: 'State check',
      message: 'Valid',
      reasons: [],
      officialUrl: 'https://ssc.gov.in',
      date: '2026-12-27',
      isDemo: false,
      read: false,
      createdAt: clock.getNow().toISOString(),
    };
    await fsRepo.saveUserAlertsWithCreated([alert]);
    await memRepo.saveUserAlertsWithCreated([alert]);

    for (const repo of [fsRepo, memRepo]) {
      const noTs = await repo.recordAlertDeliveryStatus('user-a', alert.id, {
        status: 'delivered',
        attempts: 1,
        attemptedAt: clock.getNow().toISOString(),
      });
      assert.equal(noTs.updated, false);
      assert.equal(noTs.reason, 'missing_delivered_at');

      const badTs = await repo.recordAlertDeliveryStatus('user-a', alert.id, {
        status: 'delivered',
        attempts: 1,
        attemptedAt: clock.getNow().toISOString(),
        deliveredAt: 'not-a-timestamp',
      });
      assert.equal(badTs.updated, false);
      assert.equal(badTs.reason, 'missing_delivered_at');

      const partialOk = await repo.recordAlertDeliveryStatus('user-a', alert.id, {
        status: 'partial',
        attempts: 1,
        attemptedAt: clock.getNow().toISOString(),
        deliveredAt: clock.getNow().toISOString(),
        deliveredTokenKeys: ['t_aaa'],
      });
      assert.equal(partialOk.updated, true);

      for (const badStatus of ['pending', 'dry_run', 'failed_retryable', 'failed_permanent'] as const) {
        const reg = await repo.recordAlertDeliveryStatus('user-a', alert.id, {
          status: badStatus,
          attempts: 2,
          attemptedAt: clock.getNow().toISOString(),
        });
        assert.equal(reg.updated, false);
        assert.equal(reg.reason, 'cannot_regress_partial');
      }

      const promoted = await repo.recordAlertDeliveryStatus('user-a', alert.id, {
        status: 'delivered',
        attempts: 2,
        attemptedAt: clock.getNow().toISOString(),
        deliveredAt: clock.getNow().toISOString(),
        deliveredTokenKeys: ['t_bbb'],
      });
      assert.equal(promoted.updated, true);
    }

    const storedFs = (await fsRepo.listUserAlerts('user-a'))[0];
    assert.equal(storedFs.deliveryStatus, 'delivered');
    assert.deepEqual(storedFs.deliveredTokenKeys, ['t_aaa', 't_bbb']);
    const storedMem = memRepo.savedAlerts.get('user-a:alert-state-1');
    assert.equal(storedMem?.deliveryStatus, 'delivered');
    assert.deepEqual(storedMem?.deliveredTokenKeys, ['t_aaa', 't_bbb']);
  });

  // 14. Per-token idempotency + ambiguous timeout handling (never resend confirmed tokens; never mark delivered on timeout)
  await testOffline('14. Per-token retry skips confirmed tokens and ambiguous timeouts never blind-retry or claim delivered', async () => {
    const tok1 = 'token_confirmed_abcdefghijklmnopqrstuvwxyz1';
    const tok2 = 'token_retry_abcdefghijklmnopqrstuvwxyz1234';
    const tok3 = 'token_timeout_abcdefghijklmnopqrstuvwxyz12';
    const sentBatches: string[][] = [];

    const client: FcmMessagingClient = {
      async sendEachForMulticast(msg) {
        sentBatches.push([...msg.tokens]);
        if (msg.tokens.includes(tok3)) {
          throw new Error('Request timed out after 10000ms');
        }
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map(() => ({ success: true })),
        };
      },
    };
    const tokenProvider: FcmTokenProvider = {
      async listUserFcmTokens(uid) {
        if (uid === 'u-part') {
          return [
            { tokenId: 't1', token: tok1 },
            { tokenId: 't2', token: tok2 },
          ];
        }
        return [{ tokenId: 't3', token: tok3 }];
      },
      async deleteStaleFcmTokens() {
        return 0;
      },
    };

    const dispatcher = new FcmNotificationDispatcher(tokenProvider, client, {
      enabled: true,
      maxRetries: 2,
      baseBackoffMs: 0,
      nowFn: () => FIXED_NOW,
      getJobVerificationStatus: () => 'Verified Official Notification',
    });

    const partialAlert: DailyUserAlert = {
      id: 'a-resume',
      userId: 'u-part',
      jobId: 'j1',
      category: 'match',
      priority: 'normal',
      title: 'Resume',
      message: 'msg',
      reasons: [],
      officialUrl: 'https://ssc.gov.in',
      date: '2026-12-27',
      isDemo: false,
      read: false,
      createdAt: FIXED_NOW.toISOString(),
      deliveryStatus: 'partial',
      deliveredTokenKeys: [hashTokenKey(tok1)],
    };
    const timeoutAlert: DailyUserAlert = {
      ...partialAlert,
      id: 'a-timeout',
      userId: 'u-to',
      deliveryStatus: 'pending',
      deliveredTokenKeys: undefined,
    };

    const report = await dispatcher.dispatchAlerts([partialAlert, timeoutAlert]);
    // tok1 was already confirmed so it must NEVER be resent; only tok2 is sent
    assert.deepEqual(sentBatches, [[tok2], [tok3]]);
    assert.deepEqual(report.deliveredAlertIds, ['a-resume']);
    assert.equal(report.retriesPerformed, 0); // ambiguous timeout must NOT blind-retry in-loop
    const timeoutRec = report.deliveryRecords.find((r) => r.alertId === 'a-timeout');
    assert.equal(timeoutRec?.status, 'failed_retryable');
    assert.equal(timeoutRec?.deliveredAt, undefined);
    assert.deepEqual(timeoutRec?.ambiguousTokenKeys, [hashTokenKey(tok3)]);
    assert.equal(JSON.stringify(report).includes(tok1), false);
    assert.equal(JSON.stringify(report).includes(tok3), false);
  });

  // 15. Direct buildDailyDigestsForUsers enforces categories, caps, ownership, and job validity
  await testOffline('15. Direct buildDailyDigestsForUsers independently enforces categories, daily caps, ownership, and job validity', () => {
    const validJob = makeJob({ id: 'j-ok' });
    const pendingJob = makeJob({ id: 'j-pend', verificationStatus: 'Pending Verification', isPublished: false });
    const user: RegisteredUserRecord = {
      uid: 'u-dig',
      profile: makeEligibleProfile(),
      notificationPreferences: {
        alertCategories: { match: true, deadline: false, corrigendum: true, status_change: true },
        maxAlertsPerDay: 2,
      },
    };
    const mkAlert = (id: string, jobId: string, category: DailyUserAlert['category'], userId = 'u-dig'): DailyUserAlert => ({
      id,
      userId,
      jobId,
      category,
      priority: 'normal',
      title: `Alert ${id}`,
      message: 'msg',
      reasons: [],
      officialUrl: 'https://ssc.gov.in',
      date: '2026-12-27',
      isDemo: false,
      read: false,
      createdAt: FIXED_NOW.toISOString(),
    });

    const digests = buildDailyDigestsForUsers(
      [user],
      [
        mkAlert('a-deadline-blocked', 'j-ok', 'deadline'), // category disabled
        mkAlert('a-pending-blocked', 'j-pend', 'match'), // pending job
        mkAlert('a-missing-blocked', 'j-ghost', 'match'), // missing job
        mkAlert('a-other-user', 'j-ok', 'match', 'u-other'), // cross-user
        mkAlert('a-1', 'j-ok', 'match'),
        mkAlert('a-1', 'j-ok', 'match'), // duplicate
        mkAlert('a-2', 'j-ok', 'corrigendum'),
        mkAlert('a-3-capped', 'j-ok', 'match'), // exceeds maxAlertsPerDay=2
      ],
      FIXED_NOW,
      { jobs: [validJob, pendingJob] }
    );
    assert.equal(digests.length, 1);
    assert.deepEqual(
      digests[0].items.map((i) => i.alertId),
      ['a-1', 'a-2']
    );
    assert.equal(digests[0].counts.total, 2);
    assert.equal(digests[0].deliveryStatus, 'dry_run');
  });

  // 16. maxPerUserPerRun accounting & invalid path ID rejection before onDeliveryRecord & InMemory multi-user isolation
  await testOffline('16. Excess maxPerUserPerRun alerts are accounted for, invalid IDs never emit onDeliveryRecord, and InMemory repo isolates identical alert IDs across users', async () => {
    const emitted: Array<{ userId: string; alertId: string; status: string }> = [];
    const dispatcher = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_cap_abcdefghijklmnopqrstuvwxyz12345' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      null,
      {
        enabled: false,
        maxPerUserPerRun: 1,
        nowFn: () => FIXED_NOW,
        onDeliveryRecord: (rec) => {
          emitted.push({ userId: rec.userId, alertId: rec.alertId, status: rec.status });
        },
      }
    );

    const mk = (id: string, userId: string): DailyUserAlert => ({
      id,
      userId,
      jobId: 'j1',
      category: 'match',
      priority: 'normal',
      title: 'T',
      message: 'M',
      reasons: [],
      officialUrl: 'https://ssc.gov.in',
      date: '2026-12-27',
      isDemo: false,
      read: false,
      createdAt: FIXED_NOW.toISOString(),
    });

    const report = await dispatcher.dispatchAlerts([
      mk('../bad-alert', 'u-1'),
      mk('ok-1', '../bad-user'),
      mk('ok-1', 'u-1'),
      mk('ok-2', 'u-1'),
    ]);
    assert.equal(report.skippedInvalidId, 2);
    assert.equal(report.skippedRateLimited, 1);
    assert.equal(emitted.some((e) => e.alertId.includes('..') || e.userId.includes('..')), false);
    assert.equal(emitted.some((e) => e.alertId === 'ok-2' && e.status === 'skipped_rate_limited'), true);

    // Same alert ID for two distinct users must NOT collide in InMemoryScannerRepository
    const mem = new InMemoryScannerRepository({
      users: [
        { uid: 'u-alpha', profile: makeEligibleProfile() },
        { uid: 'u-beta', profile: makeEligibleProfile() },
      ],
    });
    const res = await mem.saveUserAlertsWithCreated([mk('shared-id', 'u-alpha'), mk('shared-id', 'u-beta')]);
    assert.equal(res.savedCount, 2);
    const updAlpha = await mem.recordAlertDeliveryStatus('u-alpha', 'shared-id', {
      status: 'dry_run',
      attempts: 0,
      attemptedAt: FIXED_NOW.toISOString(),
    });
    assert.equal(updAlpha.updated, true);
    assert.equal(mem.savedAlerts.get('u-alpha:shared-id')?.deliveryStatus, 'dry_run');
    assert.equal(mem.savedAlerts.get('u-beta:shared-id')?.deliveryStatus, 'pending');
  });

  // 17. Push-only alerts are not duplicated across two separate pipeline executions
  await testOffline('17. Push-only alerts are not duplicated across two separate pipeline executions', async () => {
    const job = makeJob({ id: 'j-push-dedup', applicationEndDate: '2027-02-28' });
    const user: RegisteredUserRecord = {
      uid: 'u-push-dedup',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [user] });
    const tok = 'token_push_dedup_abcdefghijklmnopqrstuvwxyz1';
    const sent: string[][] = [];
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: tok }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
          sent.push([...msg.tokens]);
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

    const run1 = await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: fcm });
    assert.equal(repo.savedAlerts.size, 0);
    assert.equal(run1.alertsCreated, 0);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], [tok]);
    assert.ok(run1.ledgerRecordsWritten >= 1);
    const ledgerAfter1 = await repo.listNotificationLedgerEntries('u-push-dedup');
    assert.equal(ledgerAfter1.length, 1);
    assert.equal(ledgerAfter1[0].channel, 'push');
    assert.equal(ledgerAfter1[0].status, 'delivered');
    assert.equal(ledgerAfter1[0].executionId, run1.executionId);
    assert.equal(ledgerAfter1[0].jobId, job.id);

    const run2 = await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
      fcmDispatcher: fcm,
    });
    assert.equal(repo.savedAlerts.size, 0);
    assert.equal(sent.length, 1); // zero duplicate send on run 2
    assert.equal(run2.fcmReport, undefined);
    assert.ok((run2.alertStats?.duplicatesPrevented ?? 0) >= 1);
  });

  // 18. Digest-only generation is idempotent across repeated executions
  await testOffline('18. Digest-only generation is idempotent across repeated executions', async () => {
    const job = makeJob({ id: 'j-dig-idem', applicationEndDate: '2027-02-28' });
    const user: RegisteredUserRecord = {
      uid: 'u-dig-idem',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: false, dailyDigest: true } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [user] });

    const run1 = await runDiscoveryPipeline([], repo, { now: FIXED_NOW });
    assert.equal(repo.savedAlerts.size, 0);
    assert.equal(run1.dailyDigests?.length, 1);
    assert.equal(run1.dailyDigests?.[0].items.length, 1);
    assert.equal(run1.dailyDigests?.[0].deliveryStatus, 'dry_run');
    assert.ok(run1.digestsRecorded >= 1);
    const ledgerAfter1 = await repo.listNotificationLedgerEntries('u-dig-idem');
    assert.ok(ledgerAfter1.some((e) => e.channel === 'daily_digest' && e.status === 'dry_run' && e.alertId === run1.dailyDigests?.[0].digestId));
    assert.ok(ledgerAfter1.some((e) => e.channel === 'daily_digest' && e.status === 'dry_run' && e.alertId === run1.dailyDigests?.[0].items[0].alertId));

    const run2 = await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
    });
    assert.equal(repo.savedAlerts.size, 0);
    assert.equal(run2.dailyDigests?.length, 0);
    assert.ok(run2.digestsSkippedDuplicate >= 1);
  });

  // 19. In-app-disabled users still receive correctly tracked push alerts in dry-run
  await testOffline('19. In-app-disabled users still receive correctly tracked push alerts in dry-run', async () => {
    const job = makeJob({ id: 'j-dry-track', applicationEndDate: '2027-02-28' });
    const user: RegisteredUserRecord = {
      uid: 'u-dry-track',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [user] });
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_dry_track_abcdefghijklmnopqrstuvwxyz' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      null,
      { enabled: false, nowFn: () => FIXED_NOW }
    );

    const summary = await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: fcm });
    assert.equal(repo.savedAlerts.size, 0);
    assert.equal(summary.fcmReport?.mode, 'disabled_dry_run');
    assert.equal(summary.fcmReport?.actualNetworkSends, 0);
    assert.equal(summary.fcmReport?.deliveredCount, 0);
    assert.equal(summary.fcmReport?.dryRunAlertIds.length, 1);
    const ledger = await repo.listNotificationLedgerEntries('u-dry-track');
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].status, 'dry_run');
    assert.equal(ledger[0].deliveryGuarantee, 'dry_run');
    assert.equal(ledger[0].jobId, job.id);
    assert.equal(ledger[0].category, 'match');
    assert.equal(ledger[0].executionId, summary.executionId);
    assert.equal(ledger[0].deliveredAt, undefined);
  });

  // 20. Successful token delivery is not repeated on later scans (both push-only and in-app+push)
  await testOffline('20. Successful token delivery is not repeated on later scans for push-only and in-app+push users', async () => {
    const job = makeJob({ id: 'j-tok-resume', applicationEndDate: '2027-02-28' });
    const pushOnly: RegisteredUserRecord = {
      uid: 'u-tok-push',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const bothUser: RegisteredUserRecord = {
      uid: 'u-tok-both',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [pushOnly, bothUser] });
    const tokensByUser: Record<string, [string, string]> = {
      'u-tok-push': [
        'token_push_ok_abcdefghijklmnopqrstuvwxyz12',
        'token_push_flaky_abcdefghijklmnopqrstuvwxyz',
      ],
      'u-tok-both': [
        'token_both_ok_abcdefghijklmnopqrstuvwxyz12',
        'token_both_flaky_abcdefghijklmnopqrstuvwxyz',
      ],
    };
    const sentPerUser: Record<string, string[][]> = { 'u-tok-push': [], 'u-tok-both': [] };
    let flakyShouldFail = true;

    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens(uid) {
          const [t1, t2] = tokensByUser[uid];
          return [
            { tokenId: 't1', token: t1 },
            { tokenId: 't2', token: t2 },
          ];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
          const uid = msg.tokens[0].includes('_push_') ? 'u-tok-push' : 'u-tok-both';
          sentPerUser[uid].push([...msg.tokens]);
          const responses = msg.tokens.map((tok) => {
            if (tok.includes('_flaky_') && flakyShouldFail) {
              return { success: false, error: { code: 'messaging/server-unavailable', message: 'unavailable' } };
            }
            return { success: true };
          });
          return {
            successCount: responses.filter((r) => r.success).length,
            failureCount: responses.filter((r) => !r.success).length,
            responses,
          };
        },
      },
      {
        enabled: true,
        maxRetries: 0,
        nowFn: () => FIXED_NOW,
        getJobVerificationStatus: () => 'Verified Official Notification',
      }
    );

    // Run 1: t1 succeeds, t2 fails transiently -> partial
    await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: fcm });
    for (const uid of ['u-tok-push', 'u-tok-both']) {
      const l1 = await repo.listNotificationLedgerEntries(uid);
      assert.equal(l1.length, 1);
      assert.equal(l1[0].status, 'partial');
      assert.deepEqual(l1[0].deliveredTokenKeys, [hashTokenKey(tokensByUser[uid][0])]);
      assert.equal(l1[0].retentionExpiresAt, undefined);
    }

    // Run 2: t2 succeeds -> ONLY t2 is sent; ledger promoted to delivered
    flakyShouldFail = false;
    await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
      fcmDispatcher: fcm,
    });
    for (const uid of ['u-tok-push', 'u-tok-both']) {
      assert.deepEqual(sentPerUser[uid], [
        [tokensByUser[uid][0], tokensByUser[uid][1]],
        [tokensByUser[uid][1]],
      ]);
      const l2 = await repo.listNotificationLedgerEntries(uid);
      assert.equal(l2[0].status, 'delivered');
      assert.deepEqual(
        [...(l2[0].deliveredTokenKeys ?? [])].sort(),
        [hashTokenKey(tokensByUser[uid][0]), hashTokenKey(tokensByUser[uid][1])].sort()
      );
      assert.ok(l2[0].retentionExpiresAt);
    }
    const inAppBoth = Array.from(repo.savedAlerts.values()).find((a) => a.userId === 'u-tok-both');
    assert.ok(inAppBoth);
    assert.equal(inAppBoth.deliveryStatus, 'delivered');

    // Run 3: already delivered -> ZERO sends
    await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 120_000),
      fcmDispatcher: fcm,
    });
    assert.equal(sentPerUser['u-tok-push'].length, 2);
    assert.equal(sentPerUser['u-tok-both'].length, 2);
  });

  // 21. Ambiguous delivery remains unresolved rather than being falsely marked delivered or blindly retried
  await testOffline('21. Ambiguous delivery stays unresolved across scans and is never deleted by cleanup', async () => {
    const job = makeJob({ id: 'j-ambig', applicationEndDate: '2027-02-28' });
    const user: RegisteredUserRecord = {
      uid: 'u-ambig',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [user] });
    const tok = 'token_ambig_abcdefghijklmnopqrstuvwxyz1234';
    let calls = 0;

    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: tok }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast() {
          calls++;
          throw new Error('Request timed out after 10000ms');
        },
      },
      {
        enabled: true,
        maxRetries: 2,
        baseBackoffMs: 0,
        nowFn: () => FIXED_NOW,
        getJobVerificationStatus: () => 'Verified Official Notification',
      }
    );

    const run1 = await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: fcm });
    assert.equal(calls, 1);
    assert.equal(run1.fcmReport?.deliveredAlertIds.length, 0);
    const l1 = await repo.listNotificationLedgerEntries('u-ambig');
    assert.equal(l1[0].status, 'failed_retryable');
    assert.equal(l1[0].deliveredAt, undefined);
    assert.deepEqual(l1[0].ambiguousTokenKeys, [hashTokenKey(tok)]);
    assert.equal(l1[0].retentionExpiresAt, undefined);

    // Run 2: ambiguous token is held back from blind resend
    const run2 = await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
      fcmDispatcher: fcm,
    });
    assert.equal(calls, 1);
    assert.equal(run2.fcmReport?.deliveredAlertIds.length, 0);
    const l2 = await repo.listNotificationLedgerEntries('u-ambig');
    assert.equal(l2[0].status, 'failed_retryable');
    assert.equal(l2[0].errorCode, 'ambiguous_delivery_unresolved');
    assert.equal(l2[0].retentionExpiresAt, undefined);

    // Cleanup far in future must NEVER remove unresolved ambiguous record
    const cleanup = await repo.cleanupNotificationLedger(new Date('2030-01-01T00:00:00.000Z'));
    assert.equal(cleanup.deletedCount, 0);
    assert.equal(cleanup.skippedUnresolved, 1);
    assert.equal((await repo.listNotificationLedgerEntries('u-ambig')).length, 1);
  });

  // 22. Callback persistence failure appears in pipeline summary and isolates other users
  await testOffline('22. Callback persistence failure surfaces in pipeline summary, sets partial status, and isolates other users', async () => {
    const job = makeJob({ id: 'j-persist-fail', applicationEndDate: '2027-02-28' });
    const users: RegisteredUserRecord[] = [
      {
        uid: 'u-fail',
        profile: makeEligibleProfile(),
        notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
      },
      {
        uid: 'u-ok',
        profile: makeEligibleProfile(),
        notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
      },
    ];
    const baseRepo = new InMemoryScannerRepository({ jobs: [job], users });
    const origRecord = baseRepo.recordNotificationLedgerStatus.bind(baseRepo);
    baseRepo.recordNotificationLedgerStatus = async (userId, alertId, update) => {
      if (userId === 'u-fail') {
        throw new Error('Injected ledger write failure');
      }
      return origRecord(userId, alertId, update);
    };

    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens(uid) {
          return [{ tokenId: `t-${uid}`, token: `token_${uid}_abcdefghijklmnopqrstuvwxyz1234` }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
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

    const summary = await runDiscoveryPipeline([], baseRepo, { now: FIXED_NOW, fcmDispatcher: fcm });
    assert.equal(summary.deliveryLedgerPersistenceFailed, true);
    assert.ok(summary.deliveryPersistenceFailures >= 1);
    assert.ok(summary.deliveryPersistenceFailedAlertIds.some((id) => id.includes('u-fail')));
    assert.equal(summary.status, 'partial');
    assert.equal(summary.fcmReport?.deliveredAlertIds.some((id) => id.includes('u-fail')), false);
    assert.equal(summary.fcmReport?.deliveredAlertIds.some((id) => id.includes('u-ok')), true);
    assert.equal((await baseRepo.listNotificationLedgerEntries('u-fail')).length, 0);
    assert.equal((await baseRepo.listNotificationLedgerEntries('u-ok'))[0].status, 'delivered');
  });

  // 23. Fenced stale-worker writes are rejected without changing ledger records
  await testMockFirestore('23. Fenced stale-worker writes to ledger status and cleanup are rejected without altering stored ledger documents', async () => {
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const base = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    await base.acquireExecutionLock('daily-discovery', 'worker-a', 5_000, clock.getNow());
    const repoA = base.withExecutionFence({
      lockKey: 'daily-discovery',
      ownerId: 'worker-a',
      fencingToken: 1,
      nowFn: () => clock.getNow(),
    });

    const first = await repoA.recordNotificationLedgerStatus('u-fence', 'a-fence-1', {
      jobId: 'j-fence',
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      attemptedAt: clock.getNow().toISOString(),
      deliveredAt: clock.getNow().toISOString(),
      deliveredTokenKeys: [hashTokenKey('token_fence_abcdefghijklmnopqrstuvwxyz12')],
      executionId: 'exec-1',
    });
    assert.equal(first.updated, true);
    const ledgerId = first.ledgerId!;
    const beforeSnap = await db.collection('notificationDeliveryLedger').doc(ledgerId).get();
    const beforeData = JSON.stringify(beforeSnap.data());

    // Lease expires and worker-b takes over with newer fencing token
    clock.tick(6_000);
    await base.acquireExecutionLock('daily-discovery', 'worker-b', 30_000, clock.getNow());

    await assert.rejects(
      () =>
        repoA.recordNotificationLedgerStatus('u-fence', 'a-fence-1', {
          jobId: 'j-fence',
          category: 'match',
          channel: 'push',
          status: 'delivered',
          attempts: 2,
          attemptedAt: clock.getNow().toISOString(),
          deliveredAt: clock.getNow().toISOString(),
          executionId: 'exec-stale',
        }),
      /EXECUTION_CANCELLED: fencing check failed/
    );

    const afterWriteSnap = await db.collection('notificationDeliveryLedger').doc(ledgerId).get();
    assert.equal(JSON.stringify(afterWriteSnap.data()), beforeData);

    // Advance past retention expiry and verify stale worker cannot delete ledger entry
    clock.tick(120 * 86_400_000);
    await base.acquireExecutionLock('daily-discovery', 'worker-c', 30_000, clock.getNow());
    await assert.rejects(
      () => repoA.cleanupNotificationLedger(clock.getNow(), 10),
      /EXECUTION_CANCELLED: fencing check failed/
    );
    const afterCleanupSnap = await db.collection('notificationDeliveryLedger').doc(ledgerId).get();
    assert.equal(afterCleanupSnap.exists, true);
    assert.equal(JSON.stringify(afterCleanupSnap.data()), beforeData);
  });

  // 24. Different users safely use identical job/event IDs without collisions
  await testMockFirestore('24. Identical job and alert IDs for distinct users never collide in Firestore or InMemory ledgers', async () => {
    const idA = buildNotificationLedgerDocId('u-one', 'push', 'shared-alert-id');
    const idB = buildNotificationLedgerDocId('u-two', 'push', 'shared-alert-id');
    const idDigA = buildNotificationLedgerDocId('u-one', 'daily_digest', 'shared-alert-id');
    assert.notEqual(idA, idB);
    assert.notEqual(idA, idDigA);

    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const fsRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const memRepo = new InMemoryScannerRepository();
    const nowIso = clock.getNow().toISOString();

    for (const repo of [fsRepo, memRepo]) {
      const rA = await repo.recordNotificationLedgerStatus('u-one', 'shared-alert-id', {
        jobId: 'shared-job',
        category: 'match',
        channel: 'push',
        status: 'delivered',
        attempts: 1,
        attemptedAt: nowIso,
        deliveredAt: nowIso,
      });
      const rB = await repo.recordNotificationLedgerStatus('u-two', 'shared-alert-id', {
        jobId: 'shared-job',
        category: 'match',
        channel: 'push',
        status: 'dry_run',
        attempts: 0,
        attemptedAt: nowIso,
      });
      assert.equal(rA.updated, true);
      assert.equal(rB.updated, true);
      assert.notEqual(rA.ledgerId, rB.ledgerId);

      const listA = await repo.listNotificationLedgerEntries('u-one');
      const listB = await repo.listNotificationLedgerEntries('u-two');
      assert.equal(listA.length, 1);
      assert.equal(listB.length, 1);
      assert.equal(listA[0].userId, 'u-one');
      assert.equal(listA[0].status, 'delivered');
      assert.equal(listB[0].userId, 'u-two');
      assert.equal(listB[0].status, 'dry_run');
    }
  });

  // 25. Legitimate new corrigendum creates a distinct event record
  await testOffline('25. A legitimate new corrigendum event creates a distinct ledger record after the initial match alert', async () => {
    const baseJob = makeJob({ id: 'j-corr-base', vacancies: 1500, applicationEndDate: '2027-02-28' });
    const user: RegisteredUserRecord = {
      uid: 'u-corr',
      profile: makeEligibleProfile(),
      trackedStages: { 'j-corr-base': { stage: 'applied', reminderEnabled: true } },
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [baseJob], users: [user] });
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_corr_abcdefghijklmnopqrstuvwxyz123' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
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

    // Run 1: initial match alert recorded in ledger
    await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: fcm });
    const after1 = await repo.listNotificationLedgerEntries('u-corr');
    assert.equal(after1.length, 1);
    assert.equal(after1[0].category, 'match');

    // Run 2: legitimate corrigendum event on same job produces a distinct event ledger record
    const corrEvent: JobChangeEvent = {
      eventId: 'corr-2026-01',
      type: 'corrigendum',
      jobId: baseJob.id,
      jobTitle: baseJob.title,
      shortOrg: baseJob.shortOrg,
      summary: 'Vacancies revised from 1500 to 1800',
      officialUrl: 'https://ssc.gov.in/notice/corrigendum-1',
      date: '2026-12-27',
    };
    const generated = generateDailyUserAlerts(
      [user],
      [baseJob],
      [corrEvent],
      new Date(FIXED_NOW.getTime() + 60_000)
    );
    const corrAlert = generated.alerts.find((a) => a.category === 'corrigendum');
    assert.ok(corrAlert);
    assert.equal(corrAlert.id, 'event-u-corr-corr-2026-01');
    const corrRes = await repo.recordNotificationLedgerStatus('u-corr', corrAlert.id, {
      jobId: corrAlert.jobId,
      category: 'corrigendum',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      attemptedAt: new Date(FIXED_NOW.getTime() + 60_000).toISOString(),
      deliveredAt: new Date(FIXED_NOW.getTime() + 60_000).toISOString(),
      deliveredTokenKeys: [hashTokenKey('token_corr_abcdefghijklmnopqrstuvwxyz123')],
    });
    assert.equal(corrRes.updated, true);

    const after2 = await repo.listNotificationLedgerEntries('u-corr');
    assert.equal(after2.length, 2);
    assert.notEqual(after2[0].ledgerId, after2[1].ledgerId);
    assert.equal(after2.some((e) => e.category === 'match'), true);
    assert.equal(after2.some((e) => e.category === 'corrigendum' && e.alertId === 'event-u-corr-corr-2026-01'), true);
  });

  // 26. Zero raw FCM tokens or sensitive profile PII enter persistent ledger records
  await testMockFirestore('26. No raw FCM tokens or sensitive profile PII enter persistent ledger records', async () => {
    const rawToken = 'fCmRaWtOkEn_SECRET_1234567890abcdefghijklmnop';
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const fsRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const memRepo = new InMemoryScannerRepository();
    const nowIso = clock.getNow().toISOString();

    for (const repo of [fsRepo, memRepo]) {
      await repo.recordNotificationLedgerStatus('u-pii', 'a-pii-1', {
        jobId: 'j-pii',
        category: 'match',
        channel: 'push',
        status: 'delivered',
        attempts: 1,
        attemptedAt: nowIso,
        deliveredAt: nowIso,
        deliveredTokenKeys: [rawToken, hashTokenKey(rawToken)],
        ambiguousTokenKeys: ['anotherRawTokenThatDoesNotMatchHashFormat'],
      });
      const rec = (await repo.listNotificationLedgerEntries('u-pii'))[0];
      const serialized = JSON.stringify(rec);
      assert.equal(serialized.includes(rawToken), false);
      assert.equal(serialized.includes('anotherRawTokenThatDoesNotMatchHashFormat'), false);
      assert.deepEqual(rec.deliveredTokenKeys, [hashTokenKey(rawToken)]);
      assert.equal(rec.ambiguousTokenKeys, undefined);
      for (const forbidden of ['email', 'phone', 'dateOfBirth', 'fullName', 'candidate@example.com', '9876543210']) {
        assert.equal(serialized.includes(forbidden), false);
      }
    }

    // Verify raw Firestore doc also contains zero raw tokens or PII
    const rawDocId = buildNotificationLedgerDocId('u-pii', 'push', 'a-pii-1');
    const rawSnap = await db.collection('notificationDeliveryLedger').doc(rawDocId).get();
    const rawSerialized = JSON.stringify(rawSnap.data());
    assert.equal(rawSerialized.includes(rawToken), false);
    assert.equal(rawSerialized.includes('anotherRawTokenThatDoesNotMatchHashFormat'), false);
  });

  // 27. Dry-run followed by genuine live delivery, then duplicate prevention (push-only & in-app+push)
  await testOffline('27. Dry-run never permanently blocks later live delivery; third run skips already-delivered alerts (push-only & in-app+push)', async () => {
    const job = makeJob({ id: 'j-dry-to-live', applicationEndDate: '2027-02-28' });
    const pushOnlyUser: RegisteredUserRecord = {
      uid: 'u-dtl-push',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const bothUser: RegisteredUserRecord = {
      uid: 'u-dtl-both',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: true, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [pushOnlyUser, bothUser] });
    const sent: string[][] = [];
    const tokenProvider: FcmTokenProvider = {
      async listUserFcmTokens(uid) {
        return [{ tokenId: `t-${uid}`, token: `token_${uid}_abcdefghijklmnopqrstuvwxyz1234` }];
      },
      async deleteStaleFcmTokens() {
        return 0;
      },
    };
    const dryFcm = new FcmNotificationDispatcher(tokenProvider, null, {
      enabled: false,
      nowFn: () => FIXED_NOW,
      getJobVerificationStatus: () => 'Verified Official Notification',
    });
    const liveFcm = new FcmNotificationDispatcher(
      tokenProvider,
      {
        async sendEachForMulticast(msg) {
          sent.push([...msg.tokens]);
          return {
            successCount: msg.tokens.length,
            failureCount: 0,
            responses: msg.tokens.map(() => ({ success: true })),
          };
        },
      },
      {
        enabled: true,
        nowFn: () => new Date(FIXED_NOW.getTime() + 60_000),
        getJobVerificationStatus: () => 'Verified Official Notification',
      }
    );

    // Run 1: dry-run
    const r1 = await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: dryFcm });
    assert.equal(r1.fcmReport?.mode, 'disabled_dry_run');
    assert.equal(r1.fcmReport?.actualNetworkSends, 0);
    assert.equal(sent.length, 0);
    assert.equal((await repo.listNotificationLedgerEntries('u-dtl-push'))[0].status, 'dry_run');
    assert.equal((await repo.listNotificationLedgerEntries('u-dtl-both'))[0].status, 'dry_run');
    assert.equal(Array.from(repo.savedAlerts.values()).filter((a) => a.userId === 'u-dtl-push').length, 0);
    assert.equal(Array.from(repo.savedAlerts.values()).filter((a) => a.userId === 'u-dtl-both').length, 1);

    // Run 2: live FCM enabled — MUST dispatch both users (never blocked by prior dry_run)
    const r2 = await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
      fcmDispatcher: liveFcm,
    });
    assert.equal(r2.fcmReport?.mode, 'live_sent');
    assert.equal(sent.length, 2);
    assert.equal(r2.fcmReport?.deliveredAlertIds.length, 2);
    assert.equal((await repo.listNotificationLedgerEntries('u-dtl-push'))[0].status, 'delivered');
    assert.equal((await repo.listNotificationLedgerEntries('u-dtl-both'))[0].status, 'delivered');
    // Still only 1 in-app doc for bothUser and 0 for pushOnlyUser
    assert.equal(Array.from(repo.savedAlerts.values()).filter((a) => a.userId === 'u-dtl-push').length, 0);
    assert.equal(Array.from(repo.savedAlerts.values()).filter((a) => a.userId === 'u-dtl-both').length, 1);

    // Run 3: live FCM again — already delivered must NOT be duplicated
    const r3 = await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 120_000),
      fcmDispatcher: liveFcm,
    });
    assert.equal(sent.length, 2);
    assert.equal(r3.fcmReport, undefined);
    assert.ok((r3.alertStats?.duplicatesPrevented ?? 0) >= 2);
  });

  // 28. Ambiguous old token + successful new token must NEVER falsely become delivered (in-memory & mock Firestore)
  await testMockFirestore('28. Ambiguous old token plus successful new token remains partial/unresolved in both InMemory and Firestore repos', async () => {
    const job = makeJob({ id: 'j-amb-newtok', applicationEndDate: '2027-02-28' });
    const tok1 = 'token_old_ambig_abcdefghijklmnopqrstuvwxyz12';
    const tok2 = 'token_new_good_abcdefghijklmnopqrstuvwxyz123';
    const user: RegisteredUserRecord = {
      uid: 'u-amb-new',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };

    const memRepo = new InMemoryScannerRepository({ jobs: [job], users: [user] });
    const sentBatches: string[][] = [];
    let includeTok2 = false;
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return includeTok2
            ? [
                { tokenId: 't1', token: tok1 },
                { tokenId: 't2', token: tok2 },
              ]
            : [{ tokenId: 't1', token: tok1 }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
          sentBatches.push([...msg.tokens]);
          if (msg.tokens.includes(tok1)) {
            throw new Error('Request timed out after 10000ms');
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
        maxRetries: 1,
        baseBackoffMs: 0,
        nowFn: () => FIXED_NOW,
        getJobVerificationStatus: () => 'Verified Official Notification',
      }
    );

    // Run 1: tok1 times out -> ambiguous
    await runDiscoveryPipeline([], memRepo, { now: FIXED_NOW, fcmDispatcher: fcm });
    const l1 = (await memRepo.listNotificationLedgerEntries('u-amb-new'))[0];
    assert.equal(l1.status, 'failed_retryable');
    assert.deepEqual(l1.ambiguousTokenKeys, [hashTokenKey(tok1)]);

    // Run 2: tok2 added and succeeds -> tok1 held back, status MUST be partial (NOT delivered!)
    includeTok2 = true;
    const r2 = await runDiscoveryPipeline([], memRepo, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
      fcmDispatcher: fcm,
    });
    assert.deepEqual(sentBatches, [[tok1], [tok2]]);
    assert.equal(r2.fcmReport?.deliveredAlertIds.length, 0);
    assert.equal(r2.fcmReport?.partialAlertIds?.length, 1);
    const l2 = (await memRepo.listNotificationLedgerEntries('u-amb-new'))[0];
    assert.equal(l2.status, 'partial');
    assert.equal(l2.errorCode, 'ambiguous_delivery_unresolved');
    assert.deepEqual(l2.ambiguousTokenKeys, [hashTokenKey(tok1)]);
    assert.deepEqual(l2.deliveredTokenKeys, [hashTokenKey(tok2)]);
    assert.equal(l2.retentionExpiresAt, undefined);

    // Run 3: neither tok1 (ambiguous) nor tok2 (delivered) is resent
    await runDiscoveryPipeline([], memRepo, {
      now: new Date(FIXED_NOW.getTime() + 120_000),
      fcmDispatcher: fcm,
    });
    assert.equal(sentBatches.length, 2);

    // Direct repository guard check on BOTH InMemory and Mock Firestore:
    // transitioning to 'delivered' while ambiguousTokenKeys is non-empty MUST be rejected
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const fsRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const nowIso = clock.getNow().toISOString();

    for (const repo of [memRepo, fsRepo]) {
      const aid = 'a-guard-ambig';
      await repo.recordNotificationLedgerStatus('u-guard', aid, {
        jobId: job.id,
        category: 'match',
        channel: 'push',
        status: 'failed_retryable',
        attempts: 1,
        attemptedAt: nowIso,
        ambiguousTokenKeys: [hashTokenKey(tok1)],
      });
      const rejected = await repo.recordNotificationLedgerStatus('u-guard', aid, {
        jobId: job.id,
        category: 'match',
        channel: 'push',
        status: 'delivered',
        attempts: 2,
        attemptedAt: nowIso,
        deliveredAt: nowIso,
        deliveredTokenKeys: [hashTokenKey(tok2)],
      });
      assert.equal(rejected.updated, false);
      assert.equal(rejected.reason, 'unresolved_ambiguous_tokens');

      const stored = (await repo.listNotificationLedgerEntries('u-guard')).find((e) => e.alertId === aid)!;
      assert.notEqual(stored.status, 'delivered');
      assert.deepEqual(stored.ambiguousTokenKeys, [hashTokenKey(tok1)]);
      assert.equal(stored.retentionExpiresAt, undefined);

      // Clean record with NO unresolved ambiguous tokens CAN become delivered
      const cleanAid = 'a-guard-clean';
      const cleanRes = await repo.recordNotificationLedgerStatus('u-guard', cleanAid, {
        jobId: job.id,
        category: 'match',
        channel: 'push',
        status: 'delivered',
        attempts: 1,
        attemptedAt: nowIso,
        deliveredAt: nowIso,
        deliveredTokenKeys: [hashTokenKey(tok2)],
      });
      assert.equal(cleanRes.updated, true);
    }
  });

  // 29. Same alert ID belonging to two distinct users in one dispatchAlerts() call
  await testOffline('29. FcmNotificationDispatcher scopes deduplication by userId:alertId so identical alert IDs across users are processed independently', async () => {
    const sentTo: string[] = [];
    const dispatcher = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens(uid) {
          return [{ tokenId: `t-${uid}`, token: `token_${uid}_abcdefghijklmnopqrstuvwxyz1234` }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
          sentTo.push(...msg.tokens);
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

    const mk = (userId: string): DailyUserAlert => ({
      id: 'shared-event-id',
      userId,
      jobId: 'j1',
      category: 'match',
      priority: 'normal',
      title: 'Shared',
      message: 'msg',
      reasons: [],
      officialUrl: 'https://ssc.gov.in',
      date: '2026-12-27',
      isDemo: false,
      read: false,
      createdAt: FIXED_NOW.toISOString(),
    });

    const report = await dispatcher.dispatchAlerts([mk('u-one'), mk('u-two'), mk('u-one')]);
    assert.equal(sentTo.length, 2);
    assert.equal(sentTo.some((t) => t.includes('u-one')), true);
    assert.equal(sentTo.some((t) => t.includes('u-two')), true);
    assert.equal(report.deliveredAlertIds.length, 2);
    assert.equal(report.skippedDuplicates, 1); // duplicate u-one:shared-event-id skipped
    assert.equal(
      report.deliveryRecords.some((r) => r.userId === 'u-one' && r.status === 'delivered'),
      true
    );
    assert.equal(
      report.deliveryRecords.some((r) => r.userId === 'u-two' && r.status === 'delivered'),
      true
    );
    assert.equal(
      report.deliveryRecords.some((r) => r.userId === 'u-one' && r.status === 'skipped_duplicate'),
      true
    );
  });

  // 30. >500 ledger entries paginated stably without skipped records, strict isolation, and zero duplicate reads
  await testMockFirestore('30. Firestore ledger pagination reads >500 entries stably in bounded pages with strict isolation and zero duplicate reads in pipeline', async () => {
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const fsRepo = new FirestoreScannerRepository(db, clock, {
      maxRetries: 0,
      ledgerPageSize: 200,
      maxLedgerEntriesPerUser: 2_000,
    });
    const nowIso = clock.getNow().toISOString();

    await db.collection('users').doc('u-big').set({
      ...makeEligibleProfile({ fullName: 'Big Ledger' }),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    });
    await db.collection('users').doc('u-other').set({
      fullName: 'Other User',
      educationLevel: 'Graduate',
    });

    // Seed 650 ledger entries for u-big and 20 for u-other directly into StrictFakeFirestore
    const expectedIds = new Set<string>();
    for (let i = 0; i < 650; i++) {
      const alertId = `old-alert-${i}`;
      const ledgerId = buildNotificationLedgerDocId('u-big', 'push', alertId);
      expectedIds.add(ledgerId);
      await db.collection('notificationDeliveryLedger').doc(ledgerId).set({
        ledgerId,
        userId: 'u-big',
        alertId,
        jobId: `j-${i}`,
        category: 'match',
        channel: 'push',
        status: 'delivered',
        attempts: 1,
        firstAttemptedAt: nowIso,
        lastAttemptedAt: nowIso,
        deliveredAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }
    for (let i = 0; i < 20; i++) {
      const alertId = `other-alert-${i}`;
      const ledgerId = buildNotificationLedgerDocId('u-other', 'push', alertId);
      await db.collection('notificationDeliveryLedger').doc(ledgerId).set({
        ledgerId,
        userId: 'u-other',
        alertId,
        jobId: `jo-${i}`,
        category: 'match',
        channel: 'push',
        status: 'delivered',
        attempts: 1,
        firstAttemptedAt: nowIso,
        lastAttemptedAt: nowIso,
        deliveredAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    const fetched = await fsRepo.listNotificationLedgerEntries('u-big', 2_000);
    assert.equal(fetched.length, 650);
    assert.equal(new Set(fetched.map((e) => e.ledgerId)).size, 650);
    assert.equal(fetched.every((e) => e.userId === 'u-big' && expectedIds.has(e.ledgerId)), true);

    // Ensure runDiscoveryPipeline reuses u.notificationLedger loaded by listRegisteredUsers() with ZERO duplicate calls
    let directLedgerCalls = 0;
    const origListLedger = fsRepo.listNotificationLedgerEntries.bind(fsRepo);
    fsRepo.listNotificationLedgerEntries = async (uid, maxItems) => {
      directLedgerCalls++;
      return origListLedger(uid, maxItems);
    };

    // Add a delivered record for job 'j-dedup-651' for u-big so pipeline must dedup it across page boundary
    const targetJob = makeJob({ id: 'j-dedup-651', applicationEndDate: '2027-02-28' });
    await fsRepo.upsertJob(targetJob, 'hash-651');
    const dedupAlertId = `match-u-big-${targetJob.id}`;
    await fsRepo.recordNotificationLedgerStatus('u-big', dedupAlertId, {
      jobId: targetJob.id,
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      attemptedAt: nowIso,
      deliveredAt: nowIso,
    });
    directLedgerCalls = 0;

    const sent: string[][] = [];
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_big_abcdefghijklmnopqrstuvwxyz123456' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
          sent.push([...msg.tokens]);
          return { successCount: 1, failureCount: 0, responses: [{ success: true }] };
        },
      },
      {
        enabled: true,
        nowFn: () => clock.getNow(),
        getJobVerificationStatus: () => 'Verified Official Notification',
      }
    );

    const summary = await runDiscoveryPipeline([], fsRepo, {
      now: clock.getNow(),
      fcmDispatcher: fcm,
    });
    // Exactly 1 call per user (2 users total from listRegisteredUsers), ZERO duplicate pipeline calls
    assert.equal(directLedgerCalls, 2);
    assert.equal(sent.length, 0);
    assert.ok((summary.alertStats?.duplicatesPrevented ?? 0) >= 1);
  });

  // 31. Transactional unfenced & fenced cleanupNotificationLedger safety + retry count accuracy
  await testMockFirestore('31. cleanupNotificationLedger deletes expired resolved records transactionally, preserves unresolved/ambiguous/future, handles concurrent race, and does not double-count on tx retry', async () => {
    const db = new StrictFakeFirestore();
    const clock = createClock('2026-12-27T06:00:00.000Z');
    const fsRepo = new FirestoreScannerRepository(db, clock, { maxRetries: 0 });
    const baseIso = clock.getNow().toISOString();
    const futureNow = new Date('2027-06-01T00:00:00.000Z'); // ~156 days later

    // Seed: expired resolved, pending, partial, failed_retryable, ambiguous, missing expiry, future expiry
    await fsRepo.recordNotificationLedgerStatus('u-cln', 'expired-ok', {
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      attemptedAt: baseIso,
      deliveredAt: baseIso,
      retentionDays: 30,
    });
    await fsRepo.recordNotificationLedgerStatus('u-cln', 'keep-pending', {
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'pending',
      attempts: 0,
      attemptedAt: baseIso,
    });
    await fsRepo.recordNotificationLedgerStatus('u-cln', 'keep-partial', {
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'partial',
      attempts: 1,
      attemptedAt: baseIso,
      deliveredAt: baseIso,
      deliveredTokenKeys: [hashTokenKey('token_part_abcdefghijklmnopqrstuvwxyz12')],
    });
    await fsRepo.recordNotificationLedgerStatus('u-cln', 'keep-retryable', {
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'failed_retryable',
      attempts: 1,
      attemptedAt: baseIso,
    });
    await fsRepo.recordNotificationLedgerStatus('u-cln', 'keep-ambiguous', {
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'failed_permanent',
      attempts: 1,
      attemptedAt: baseIso,
      ambiguousTokenKeys: [hashTokenKey('token_amb_abcdefghijklmnopqrstuvwxyz123')],
    });
    await fsRepo.recordNotificationLedgerStatus('u-cln', 'keep-future', {
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      attemptedAt: baseIso,
      deliveredAt: baseIso,
      retentionDays: 365,
    });
    const missingExpId = buildNotificationLedgerDocId('u-cln', 'push', 'keep-no-expiry');
    await db.collection('notificationDeliveryLedger').doc(missingExpId).set({
      ledgerId: missingExpId,
      userId: 'u-cln',
      alertId: 'keep-no-expiry',
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      firstAttemptedAt: baseIso,
      lastAttemptedAt: baseIso,
      createdAt: baseIso,
      updatedAt: baseIso,
    });

    // Also seed a record that looks expired in the initial scan, then flips ambiguous concurrently before tx.get
    const raceId = buildNotificationLedgerDocId('u-cln', 'push', 'race-expired');
    await db.collection('notificationDeliveryLedger').doc(raceId).set({
      ledgerId: raceId,
      userId: 'u-cln',
      alertId: 'race-expired',
      jobId: 'j1',
      category: 'match',
      channel: 'push',
      status: 'delivered',
      attempts: 1,
      firstAttemptedAt: baseIso,
      lastAttemptedAt: baseIso,
      createdAt: baseIso,
      updatedAt: baseIso,
      retentionExpiresAt: '2027-01-10T00:00:00.000Z',
    });

    const origRunTx = db.runTransaction!.bind(db);
    let racedOnce = false;
    let retriedOnce = false;
    db.runTransaction = async <T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> => {
      if (!racedOnce) {
        racedOnce = true;
        // Simulate concurrent writer adding ambiguity to race-expired before transaction reads it
        await db.collection('notificationDeliveryLedger').doc(raceId).set(
          { ambiguousTokenKeys: [hashTokenKey('token_race_abcdefghijklmnopqrstuvwxyz12')], retentionExpiresAt: '' },
          { merge: true }
        );
      }
      if (!retriedOnce) {
        retriedOnce = true;
        // Simulate Firestore aborting & retrying a tx attempt (writes from aborted attempt are discarded)
        const abortedTx: FirestoreTransactionLike = {
          get: async (ref) => ref.get(),
          set: () => abortedTx,
          create: () => abortedTx,
          update: () => abortedTx,
          delete: () => abortedTx,
        };
        await fn(abortedTx);
      }
      return origRunTx(fn);
    };

    const res = await fsRepo.cleanupNotificationLedger(futureNow, 100);
    assert.equal(res.deletedCount, 1); // ONLY expired-ok deleted (no double count!)
    // Only race-expired entered the expired-only query and was skipped transactionally;
    // the 5 non-expiring records (pending, partial, retryable, ambiguous, no-expiry) are never scanned.
    assert.equal(res.skippedUnresolved, 1);
    const remaining = new Set(
      (await fsRepo.listNotificationLedgerEntries('u-cln', 100)).map((r) => r.alertId)
    );
    assert.equal(remaining.has('expired-ok'), false);
    for (const keep of ['keep-pending', 'keep-partial', 'keep-retryable', 'keep-ambiguous', 'keep-future', 'keep-no-expiry', 'race-expired']) {
      assert.equal(remaining.has(keep), true, `Expected ${keep} to be preserved`);
    }
  });

  // 32. Digest ledger persistence failures surfaced honestly & isolated per user
  await testOffline('32. Digest ledger persistence failures (rejected updated:false and thrown errors) surface in pipeline summary while valid users succeed', async () => {
    const job = makeJob({ id: 'j-dig-fail', applicationEndDate: '2027-02-28' });
    const users: RegisteredUserRecord[] = [
      {
        uid: 'u-dig-badid',
        profile: makeEligibleProfile(),
        notificationPreferences: { channels: { inApp: false, push: false, dailyDigest: true } },
      },
      {
        uid: 'u-dig-throw',
        profile: makeEligibleProfile(),
        notificationPreferences: { channels: { inApp: false, push: false, dailyDigest: true } },
      },
      {
        uid: 'u-dig-good',
        profile: makeEligibleProfile(),
        notificationPreferences: { channels: { inApp: false, push: false, dailyDigest: true } },
      },
    ];
    const repo = new InMemoryScannerRepository({ jobs: [job], users });
    const origRecord = repo.recordNotificationLedgerStatus.bind(repo);
    repo.recordNotificationLedgerStatus = async (userId, alertId, update) => {
      if (userId === 'u-dig-badid' && update.channel === 'daily_digest') {
        return { updated: false, reason: 'invalid_id' };
      }
      if (userId === 'u-dig-throw' && update.channel === 'daily_digest') {
        throw new Error('Injected digest write failure');
      }
      return origRecord(userId, alertId, update);
    };

    const summary = await runDiscoveryPipeline([], repo, { now: FIXED_NOW });
    assert.equal(summary.deliveryLedgerPersistenceFailed, true);
    assert.ok(summary.deliveryPersistenceFailures >= 2);
    assert.equal(summary.status, 'partial');
    assert.equal(summary.dailyDigests?.length, 1);
    assert.equal(summary.dailyDigests?.[0].userId, 'u-dig-good');
    assert.equal(summary.deliveryPersistenceFailedAlertIds.some((id) => id.includes('u-dig-badid')), true);
    assert.equal(summary.deliveryPersistenceFailedAlertIds.some((id) => id.includes('u-dig-throw')), true);
    assert.ok((await repo.listNotificationLedgerEntries('u-dig-good')).length >= 1);
  });

  // 33. Constructor callback composed with automatic pipeline callback (both awaited, errors isolated)
  await testOffline('33. Constructor onDeliveryRecord composes with automatic pipeline callback; both are awaited and constructor errors surface honestly', async () => {
    const job = makeJob({ id: 'j-compose', applicationEndDate: '2027-02-28' });
    const user: RegisteredUserRecord = {
      uid: 'u-compose',
      profile: makeEligibleProfile(),
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [job], users: [user] });
    const customEvents: Array<{ alertId: string; executionId?: string }> = [];
    const customFcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_comp_abcdefghijklmnopqrstuvwxyz1234' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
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
        onDeliveryRecord: async (rec) => {
          await new Promise((r) => setTimeout(r, 5));
          customEvents.push({ alertId: rec.alertId, executionId: rec.executionId });
          throw new Error('Custom sink failed');
        },
      }
    );

    const summary = await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: customFcm });
    // Constructor callback WAS awaited and executed with executionId
    assert.equal(customEvents.length, 1);
    assert.equal(customEvents[0].executionId, summary.executionId);
    // Automatic ledger write STILL succeeded
    assert.equal((await repo.listNotificationLedgerEntries('u-compose'))[0].status, 'delivered');
    // Constructor callback failure STILL surfaced honestly in summary
    assert.equal(summary.deliveryLedgerPersistenceFailed, true);
    assert.equal(summary.deliveryPersistenceFailures, 1);
    assert.equal(summary.status, 'partial');
    assert.equal(summary.fcmReport?.deliveredAlertIds.length, 0);
  });

  // 34. Deadline & corrigendum event identity and deduplication through runDiscoveryPipeline()
  await testOffline('34. Deadline alerts deduplicate cleanly and distinct corrigendum/extension updates create separate ledger entries through runDiscoveryPipeline()', async () => {
    const closingSoonJob = makeJob({
      id: 'j-dl-corr',
      applicationEndDate: '2027-01-05', // 9 days away -> match + deadline alerts
    });
    const user: RegisteredUserRecord = {
      uid: 'u-dl-corr',
      profile: makeEligibleProfile(),
      trackedStages: { 'j-dl-corr': { stage: 'saved', reminderEnabled: true } },
      notificationPreferences: { channels: { inApp: false, push: true, dailyDigest: false } },
    };
    const repo = new InMemoryScannerRepository({ jobs: [closingSoonJob], users: [user] });
    const fcm = new FcmNotificationDispatcher(
      {
        async listUserFcmTokens() {
          return [{ tokenId: 't1', token: 'token_dl_abcdefghijklmnopqrstuvwxyz123456' }];
        },
        async deleteStaleFcmTokens() {
          return 0;
        },
      },
      {
        async sendEachForMulticast(msg) {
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

    // Run 1: generates match + deadline alerts and persists both in ledger
    await runDiscoveryPipeline([], repo, { now: FIXED_NOW, fcmDispatcher: fcm });
    const after1 = await repo.listNotificationLedgerEntries('u-dl-corr');
    assert.equal(after1.length, 2);
    assert.equal(after1.some((e) => e.category === 'match'), true);
    assert.equal(after1.some((e) => e.category === 'deadline'), true);

    // Run 2: repeated pipeline run deduplicates both match and deadline alerts
    const r2 = await runDiscoveryPipeline([], repo, {
      now: new Date(FIXED_NOW.getTime() + 60_000),
      fcmDispatcher: fcm,
    });
    assert.equal(r2.fcmReport, undefined);
    assert.equal((await repo.listNotificationLedgerEntries('u-dl-corr')).length, 2);

    // Run 3: feed a mocked official source page announcing a corrigendum/deadline extension for the same job
    const corrSource: ScanSourceRecord = {
      sourceId: 'src-ssc',
      organizationName: 'Staff Selection Commission',
      shortCode: 'SSC',
      officialWebsite: 'https://ssc.gov.in',
      officialRecruitmentPage: 'https://ssc.gov.in/home',
      collectionMethod: 'Permitted HTML',
      active: true,
    };
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('robots.txt')) {
        return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      const html = `<html><body><a href="https://ssc.gov.in/notice/cgl-2026-corr">Corrigendum SSC Combined Graduate Level 2026 Advt No SSC/CGL/2026 Last Date Extended to 2027-01-20 Vacancies 1800</a></body></html>`;
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    };
    await runDiscoveryPipeline([corrSource], repo, {
      now: new Date(FIXED_NOW.getTime() + 120_000),
      fetchFn: mockFetch,
      fcmDispatcher: fcm,
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
    });
    const after3 = await repo.listNotificationLedgerEntries('u-dl-corr');
    assert.equal(after3.length, 3);
    // Original match & deadline ledger records remain preserved alongside the new delivered corrigendum record
    assert.equal(after3.some((e) => e.category === 'match' && e.status === 'delivered'), true);
    assert.equal(after3.some((e) => e.category === 'deadline' && e.status === 'delivered'), true);
    assert.equal(after3.some((e) => e.category === 'corrigendum' && e.status === 'delivered'), true);
  });

  console.log(
    `\nALL PHASE 4.15 TESTS PASSED (${offlinePassed} offline, ${mockFirestorePassed} mock-firestore, real-firestore=0 NOT RUN, real-fcm=0 NOT RUN).`
  );
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
