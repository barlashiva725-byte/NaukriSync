/**
 * Production-Ready Firestore Scanner Repository (Admin-SDK-Compatible, Injectable)
 *
 * IMPORTANT (Starter Tier Project Compliance):
 *   This repository is designed to wrap `firebase-admin/firestore` (`getFirestore(app, dbId)`
 *   and `Timestamp`) without importing `firebase-admin` directly inside the Google-hosted
 *   Starter Tier project (`smooth-streamer-2c43l`). Once you upgrade to a user-owned Blaze
 *   project with IAM enabled, pass the Admin Firestore instance into this class with zero
 *   changes to repository logic.
 *
 * Security & Data Minimization:
 *   - Never imported from frontend React code.
 *   - Strips non-eligibility PII (phone, address, email, resume links) during profile loading.
 *   - Uses bounded pagination (`pageSize`) instead of unbounded user collection reads.
 *   - Uses atomic batch writes for `/jobs` + `/jobHashes` and `create()` for `/notifications`
 *     so duplicate alerts cannot be created or overwrite an existing `read: true` state.
 *   - Preserves existing `createdAt` timestamps on job updates.
 */

import { createHash } from 'node:crypto';
import { createEmptyProfile } from '../../src/data/indianStates';
import type { JobNotification, StudentProfile } from '../../src/types';
import {
  SCANNER_CONFIG,
  type AcquireLockResult,
  type AmendmentRecord,
  type DailyUserAlert,
  type DeferredUrlEntry,
  type DeferredUrlQueueSaveResult,
  type ExecutionCooldownState,
  type OriginalJobSnapshot,
  type RegisteredUserRecord,
  type ReleaseLockResult,
  type ScanExecutionLock,
  type ScanExecutionSummaryRecord,
  type ScannerRepository,
  type ScanRunRecord,
  type ScanSourceRecord,
} from './scannerConfig';
import { computeBackoffDelayMs, redactSensitiveText } from './retryPolicy';
import type { SourceHealthSnapshot } from './sourceHealth';
import { getOfficialScanSources } from './sourceRegistry';

/**
 * Minimal structural interfaces matching `firebase-admin/firestore` so this
 * module compiles and runs cleanly with either the real Admin SDK (post-upgrade)
 * or `FakeFirestoreClient` in automated tests.
 */
export interface FirestoreTimestampLike {
  toDate(): Date;
}

export interface FirestoreDocSnapshotLike {
  id: string;
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface FirestoreQuerySnapshotLike {
  docs: FirestoreDocSnapshotLike[];
}

export interface FirestoreDocRefLike {
  id: string;
  get(): Promise<FirestoreDocSnapshotLike>;
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
  create(data: Record<string, unknown>): Promise<unknown>;
  update(data: Record<string, unknown>): Promise<unknown>;
  delete(): Promise<unknown>;
  collection(path: string): FirestoreCollectionRefLike;
}

export interface FirestoreQueryLike {
  select(...fields: string[]): FirestoreQueryLike;
  limit(limit: number): FirestoreQueryLike;
  startAfter(cursor: FirestoreDocSnapshotLike | unknown): FirestoreQueryLike;
  where(fieldPath: string, opStr: '==' | '!=' | '<' | '<=' | '>' | '>=', value: unknown): FirestoreQueryLike;
  orderBy(fieldPath: string, directionStr?: 'asc' | 'desc'): FirestoreQueryLike;
  get(): Promise<FirestoreQuerySnapshotLike>;
}

export interface FirestoreCollectionRefLike extends FirestoreQueryLike {
  doc(docId: string): FirestoreDocRefLike;
}

export interface FirestoreWriteBatchLike {
  set(ref: FirestoreDocRefLike, data: Record<string, unknown>, options?: { merge?: boolean }): FirestoreWriteBatchLike;
  delete(ref: FirestoreDocRefLike): FirestoreWriteBatchLike;
  commit(): Promise<unknown>;
}

export interface FirestoreTransactionLike {
  get(ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike>;
  set(ref: FirestoreDocRefLike, data: Record<string, unknown>, options?: { merge?: boolean }): FirestoreTransactionLike;
  create(ref: FirestoreDocRefLike, data: Record<string, unknown>): FirestoreTransactionLike;
  update(ref: FirestoreDocRefLike, data: Record<string, unknown>): FirestoreTransactionLike;
  delete(ref: FirestoreDocRefLike): FirestoreTransactionLike;
}

export interface FirestoreLikeClient {
  collection(path: string): FirestoreCollectionRefLike;
  batch(): FirestoreWriteBatchLike;
  /** Optional Admin SDK transaction method for strictly atomic lock compare-and-swap. */
  runTransaction?<T>(updateFunction: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T>;
}

export interface TimestampFactory {
  now(): FirestoreTimestampLike;
  fromDate(date: Date): FirestoreTimestampLike;
}

export interface FirestoreRepositoryOptions {
  userPageSize?: number;
  maxUsersPerRun?: number;
  fallbackToStaticSources?: boolean;
  onlyAutomatableFallback?: boolean;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  randomFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

const VALID_VERIFICATION_STATUSES = new Set<JobNotification['verificationStatus']>([
  'Sample / Demo Data',
  'Pending Verification',
  'Verified Official Notification',
  'Expired',
  'Cancelled',
]);

const VALID_RECRUITMENT_STATUSES = new Set<JobNotification['recruitmentStatus']>([
  'Active',
  'Upcoming',
  'Closed',
  'Cancelled',
]);

const TRANSIENT_FIRESTORE_CODES = new Set<number | string>([
  4, // DEADLINE_EXCEEDED
  8, // RESOURCE_EXHAUSTED
  10, // ABORTED
  13, // INTERNAL
  14, // UNAVAILABLE
  'deadline-exceeded',
  'DEADLINE_EXCEEDED',
  'resource-exhausted',
  'RESOURCE_EXHAUSTED',
  'aborted',
  'ABORTED',
  'internal',
  'INTERNAL',
  'unavailable',
  'UNAVAILABLE',
]);

const FIRESTORE_BATCH_LIMIT = 450;

function isAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: number | string }).code;
  return code === 6 || code === 'already-exists' || code === 'ALREADY_EXISTS';
}

function isTransientFirestoreError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: number | string; message?: string };
  if (rec.code !== undefined && TRANSIENT_FIRESTORE_CODES.has(rec.code)) return true;
  const msg = String(rec.message ?? '').toUpperCase();
  return (
    msg.includes('UNAVAILABLE') ||
    msg.includes('DEADLINE_EXCEEDED') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT')
  );
}

function isTimestampLike(val: unknown): val is FirestoreTimestampLike {
  return Boolean(val && typeof val === 'object' && typeof (val as FirestoreTimestampLike).toDate === 'function');
}

function timestampToIso(val: unknown): string {
  if (typeof val === 'string') return val;
  if (isTimestampLike(val)) return val.toDate().toISOString();
  return '';
}

/**
 * Data-minimized projection converting a raw Firestore `/users/{uid}` document
 * into the eligibility-only `StudentProfile` shape (explicitly omitting phone,
 * address, email, and resume URLs).
 */
export function projectEligibilityProfile(raw: Record<string, unknown>): StudentProfile {
  const base = createEmptyProfile('', '');
  return {
    ...base,
    fullName: '', // Not needed for eligibility evaluation
    email: '', // Stripped for PII minimization
    phone: '', // Stripped for PII minimization
    address: '', // Stripped for PII minimization
    institutionName: '', // Stripped for PII minimization
    resume: {
      ...base.resume,
      fileName: '',
      externalUrl: '',
    },
    dateOfBirth: typeof raw.dateOfBirth === 'string' ? raw.dateOfBirth : '',
    gender: (raw.gender as StudentProfile['gender']) || '',
    nationality: (raw.nationality as StudentProfile['nationality']) || '',
    category: (raw.category as StudentProfile['category']) || '',
    domicileState: typeof raw.domicileState === 'string' ? raw.domicileState : '',
    district: typeof raw.district === 'string' ? raw.district : '',
    isPwBD: Boolean(raw.isPwBD),
    isExServicemen: Boolean(raw.isExServicemen),
    isCentralGovtEmployee: Boolean(raw.isCentralGovtEmployee),
    hasDrivingLicense: Boolean(raw.hasDrivingLicense),
    preferredCategories: Array.isArray(raw.preferredCategories)
      ? (raw.preferredCategories as StudentProfile['preferredCategories'])
      : [],
    upscAttemptsUsed: typeof raw.upscAttemptsUsed === 'number' ? raw.upscAttemptsUsed : 0,
    educationLevel: (raw.educationLevel as StudentProfile['educationLevel']) || '',
    stream: (raw.stream as StudentProfile['stream']) || '',
    percentage: typeof raw.percentage === 'number' ? raw.percentage : null,
    isFinalYear: Boolean(raw.isFinalYear),
    courseName: typeof raw.courseName === 'string' ? raw.courseName : '',
    branchSpecialization: typeof raw.branchSpecialization === 'string' ? raw.branchSpecialization : '',
    passingYear: typeof raw.passingYear === 'string' ? raw.passingYear : '',
    currentEducationStatus: (raw.currentEducationStatus as StudentProfile['currentEducationStatus']) || '',
    qualifications:
      raw.qualifications && typeof raw.qualifications === 'object'
        ? (raw.qualifications as StudentProfile['qualifications'])
        : base.qualifications,
    skills:
      raw.skills && typeof raw.skills === 'object'
        ? (raw.skills as StudentProfile['skills'])
        : base.skills,
    certifications: typeof raw.certifications === 'string' ? raw.certifications : '',
    workExperience: typeof raw.workExperience === 'string' ? raw.workExperience : '',
    experienceYears: typeof raw.experienceYears === 'number' ? raw.experienceYears : null,
    updatedAt: timestampToIso(raw.updatedAt),
  };
}

/**
 * Sanitizes a job record before persisting to Firestore so string bounds and
 * history caps stay aligned with `firestore.rules` (`isValidJobRecord`).
 */
function sanitizeJobPayload(
  job: JobNotification,
  createdAt: FirestoreTimestampLike,
  updatedAt: FirestoreTimestampLike
): Record<string, unknown> {
  if (!job.id || !/^[a-zA-Z0-9_-]{1,128}$/.test(job.id)) {
    throw new Error(`Invalid job document ID: ${String(job.id).slice(0, 40)}`);
  }
  if (!VALID_VERIFICATION_STATUSES.has(job.verificationStatus)) {
    throw new Error(`Invalid verificationStatus for job ${job.id}: ${String(job.verificationStatus)}`);
  }
  if (!VALID_RECRUITMENT_STATUSES.has(job.recruitmentStatus)) {
    throw new Error(`Invalid recruitmentStatus for job ${job.id}: ${String(job.recruitmentStatus)}`);
  }
  // Enforce invariant: Sample / Pending / Expired / Cancelled can never auto-publish as Verified
  const safeIsPublished =
    job.verificationStatus === 'Verified Official Notification' ? Boolean(job.isPublished) : false;

  return {
    ...job,
    title: job.title.slice(0, 220),
    organization: job.organization.slice(0, 180),
    department: (job.department ?? '').slice(0, 160),
    postName: (job.postName ?? '').slice(0, 160),
    shortOrg: (job.shortOrg ?? '').slice(0, 40),
    advtNumber: (job.advtNumber ?? '').slice(0, 100),
    officialUrl: (job.officialUrl ?? '').slice(0, 500),
    officialPdfUrl: (job.officialPdfUrl ?? '').slice(0, 500),
    applicationUrl: (job.applicationUrl ?? '').slice(0, 500),
    verificationNotes: (job.verificationNotes ?? '').slice(0, 1000),
    summary: (job.summary ?? '').slice(0, 2000),
    isPublished: safeIsPublished,
    verificationHistory: Array.isArray(job.verificationHistory)
      ? job.verificationHistory.slice(-25)
      : [],
    createdAt,
    updatedAt,
  };
}

export class FirestoreScannerRepository implements ScannerRepository {
  private readonly cols = SCANNER_CONFIG.firestoreCollections;
  private readonly userPageSize: number;
  private readonly maxUsersPerRun: number;
  private readonly fallbackToStaticSources: boolean;
  private readonly onlyAutomatableFallback: boolean;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly jitterRatio: number;
  private readonly randomFn?: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private _lastUsersTruncated = false;

  constructor(
    private readonly db: FirestoreLikeClient,
    private readonly timestamps: TimestampFactory,
    options?: FirestoreRepositoryOptions
  ) {
    this.userPageSize = Math.min(Math.max(options?.userPageSize ?? 200, 1), 500);
    this.maxUsersPerRun = Math.max(options?.maxUsersPerRun ?? 5_000, 1);
    this.fallbackToStaticSources = options?.fallbackToStaticSources ?? false;
    this.onlyAutomatableFallback = options?.onlyAutomatableFallback ?? true;
    this.maxRetries = Math.max(0, Math.min(options?.maxRetries ?? 2, 5));
    this.baseBackoffMs = Math.max(0, options?.baseBackoffMs ?? 250);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options?.maxBackoffMs ?? 10_000);
    this.jitterRatio = Math.max(0, Math.min(options?.jitterRatio ?? SCANNER_CONFIG.automation.jitterRatio, 0.5));
    this.randomFn = options?.randomFn;
    this.sleepFn =
      options?.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get lastUsersTruncated(): boolean {
    return this._lastUsersTruncated;
  }

  private async withRetry<T>(op: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        return await op();
      } catch (err) {
        lastErr = err;
        if (attempt >= this.maxRetries || !isTransientFirestoreError(err)) {
          throw err;
        }
        const delay = computeBackoffDelayMs({
          attempt,
          baseBackoffMs: this.baseBackoffMs,
          maxBackoffMs: this.maxBackoffMs,
          jitterRatio: this.jitterRatio,
          randomFn: this.randomFn,
        });
        if (delay > 0) await this.sleepFn(delay);
      }
    }
    throw lastErr;
  }

  async listActiveSources(): Promise<ScanSourceRecord[]> {
    const snap = await this.withRetry(() =>
      this.db.collection(this.cols.sources).where('active', '==', true).get()
    );

    const fromDb: ScanSourceRecord[] = [];
    for (const doc of snap.docs) {
      const data = doc.data();
      if (!data) continue;
      if (typeof data.officialWebsite !== 'string' || typeof data.officialRecruitmentPage !== 'string') {
        continue;
      }
      fromDb.push({
        sourceId: typeof data.sourceId === 'string' ? data.sourceId : doc.id,
        organizationName: typeof data.organizationName === 'string' ? data.organizationName : doc.id,
        shortCode: typeof data.shortCode === 'string' ? data.shortCode : undefined,
        officialWebsite: data.officialWebsite,
        officialRecruitmentPage: data.officialRecruitmentPage,
        feedUrl: typeof data.feedUrl === 'string' && data.feedUrl ? data.feedUrl : undefined,
        collectionMethod: (data.collectionMethod as ScanSourceRecord['collectionMethod']) || 'Manual PDF Review',
        active: Boolean(data.active),
      });
    }

    if (fromDb.length > 0) return fromDb;
    if (this.fallbackToStaticSources) {
      return getOfficialScanSources({ onlyAutomatable: this.onlyAutomatableFallback });
    }
    return [];
  }

  async listExistingJobs(): Promise<JobNotification[]> {
    const snap = await this.withRetry(() => this.db.collection(this.cols.jobs).get());
    return snap.docs.map((doc) => {
      const data = (doc.data() ?? {}) as Record<string, unknown>;
      return {
        ...(data as unknown as JobNotification),
        id: doc.id,
        createdAt: timestampToIso(data.createdAt),
        updatedAt: timestampToIso(data.updatedAt),
      };
    });
  }

  async listKnownContentHashes(): Promise<Set<string>> {
    const snap = await this.withRetry(() => this.db.collection(this.cols.jobHashes).select().get());
    return new Set(snap.docs.map((d) => d.id));
  }

  async upsertJob(job: JobNotification, contentHash: string): Promise<void> {
    const nowTs = this.timestamps.now();
    const jobRef = this.db.collection(this.cols.jobs).doc(job.id);
    const existing = await this.withRetry(() => jobRef.get());
    const existingCreated = existing.exists ? existing.data()?.createdAt : undefined;
    const createdAtTs = isTimestampLike(existingCreated) ? existingCreated : nowTs;

    const payload = sanitizeJobPayload(job, createdAtTs, nowTs);
    await this.withRetry(async () => {
      const batch = this.db.batch();
      batch.set(jobRef, payload, { merge: true });

      if (contentHash) {
        const hashRef = this.db.collection(this.cols.jobHashes).doc(contentHash);
        batch.set(hashRef, {
          jobId: job.id,
          sourceId: job.sourceId,
          updatedAt: nowTs,
        });
      }

      await batch.commit();
    });
  }

  async recordScanRun(run: ScanRunRecord): Promise<void> {
    const runRef = this.db.collection(this.cols.scanRuns).doc(run.runId);
    await this.withRetry(() =>
      runRef.set({
        ...run,
        recordedAt: this.timestamps.now(),
      })
    );
  }

  private toAmendmentDocId(amendmentKey: string): string {
    return `amd-${createHash('sha256').update(amendmentKey).digest('hex').slice(0, 32)}`;
  }

  async listAmendments(): Promise<AmendmentRecord[]> {
    const snap = await this.withRetry(() => this.db.collection(this.cols.scanAmendments).get());
    return snap.docs
      .map((doc) => doc.data() as unknown as AmendmentRecord)
      .filter((rec) => Boolean(rec && typeof rec.amendmentKey === 'string' && rec.amendmentKey.length > 0));
  }

  async saveAmendment(record: AmendmentRecord): Promise<void> {
    const docId = this.toAmendmentDocId(record.amendmentKey);
    const ref = this.db.collection(this.cols.scanAmendments).doc(docId);
    await this.withRetry(() =>
      ref.set(
        {
          ...record,
          updatedAt: this.timestamps.now(),
        },
        { merge: true }
      )
    );
  }

  async listOriginalSnapshots(): Promise<OriginalJobSnapshot[]> {
    const snap = await this.withRetry(() => this.db.collection(this.cols.scanOriginalSnapshots).get());
    return snap.docs
      .map((doc) => doc.data() as unknown as OriginalJobSnapshot)
      .filter((s) => Boolean(s && typeof s.jobId === 'string' && s.jobId.length > 0));
  }

  async saveOriginalSnapshot(snapshot: OriginalJobSnapshot): Promise<void> {
    if (!snapshot.jobId || !/^[a-zA-Z0-9_-]{1,128}$/.test(snapshot.jobId)) {
      throw new Error(`Invalid snapshot jobId: ${String(snapshot.jobId).slice(0, 40)}`);
    }
    const ref = this.db.collection(this.cols.scanOriginalSnapshots).doc(snapshot.jobId);
    try {
      await this.withRetry(() =>
        ref.create({
          ...snapshot,
          recordedAt: this.timestamps.now(),
        })
      );
    } catch (err) {
      // Snapshots are strictly immutable once captured for a jobId.
      if (!isAlreadyExistsError(err)) throw err;
    }
  }

  async listRegisteredUsers(): Promise<RegisteredUserRecord[]> {
    const results: RegisteredUserRecord[] = [];
    let cursor: FirestoreDocSnapshotLike | null = null;
    this._lastUsersTruncated = false;

    while (results.length < this.maxUsersPerRun) {
      const remaining = this.maxUsersPerRun - results.length;
      const take = Math.min(this.userPageSize, remaining);
      let query = this.db.collection(this.cols.users).limit(take);
      if (cursor) {
        query = query.startAfter(cursor);
      }

      const snap = await this.withRetry(() => query.get());
      if (snap.docs.length === 0) break;

      for (const userDoc of snap.docs) {
        const raw = userDoc.data();
        if (!raw) continue;
        const userRef = this.db.collection(this.cols.users).doc(userDoc.id);
        const [notifSnap, trackedSnap] = await Promise.all([
          this.withRetry(() => userRef.collection(this.cols.notificationsSubcollection).select().get()),
          this.withRetry(() => userRef.collection(this.cols.trackedJobsSubcollection).get()),
        ]);

        const trackedStages: Record<string, { stage: string; reminderEnabled: boolean }> = {};
        for (const t of trackedSnap.docs) {
          const td = t.data() ?? {};
          trackedStages[t.id] = {
            stage: typeof td.stage === 'string' ? td.stage : 'none',
            reminderEnabled: Boolean(td.reminderEnabled),
          };
        }

        results.push({
          uid: userDoc.id,
          profile: projectEligibilityProfile(raw),
          trackedStages,
          existingAlertIds: new Set(notifSnap.docs.map((d) => d.id)),
        });
      }

      if (snap.docs.length < take) break;
      cursor = snap.docs[snap.docs.length - 1];
      if (results.length >= this.maxUsersPerRun) {
        this._lastUsersTruncated = true;
      }
    }

    return results;
  }

  /**
   * Atomically creates each notification document using `create()`, returning
   * only the alerts that were actually created (never duplicates or existing read alerts).
   * Isolates partial failures so a single failing document does not abort other users.
   */
  async saveUserAlertsWithCreated(
    alerts: DailyUserAlert[]
  ): Promise<{ savedCount: number; createdAlerts: DailyUserAlert[]; failedAlertIds: string[]; duplicatesSkipped: number }> {
    const createdAlerts: DailyUserAlert[] = [];
    const failedAlertIds: string[] = [];
    let duplicatesSkipped = 0;
    const nowTs = this.timestamps.now();

    for (const alert of alerts) {
      if (alert.isDemo) continue;
      if (!alert.userId || !alert.id) {
        failedAlertIds.push(alert.id || 'unknown');
        continue;
      }
      const alertRef = this.db
        .collection(this.cols.users)
        .doc(alert.userId)
        .collection(this.cols.notificationsSubcollection)
        .doc(alert.id);

      try {
        await this.withRetry(() =>
          alertRef.create({
            ...alert,
            title: alert.title.slice(0, 200),
            message: alert.message.slice(0, 1000),
            reasons: alert.reasons.slice(0, 8),
            read: false,
            createdAt: nowTs,
            updatedAt: nowTs,
          })
        );
        createdAlerts.push(alert);
      } catch (err) {
        if (isAlreadyExistsError(err)) {
          duplicatesSkipped++;
        } else {
          failedAlertIds.push(alert.id);
        }
      }
    }

    return { savedCount: createdAlerts.length, createdAlerts, failedAlertIds, duplicatesSkipped };
  }

  /**
   * Atomically creates each notification document using `create()`, guaranteeing
   * duplicate alert IDs are skipped and existing `read: true` states are preserved.
   */
  async saveUserAlerts(alerts: DailyUserAlert[]): Promise<number> {
    const { savedCount } = await this.saveUserAlertsWithCreated(alerts);
    return savedCount;
  }

  async listUserAlerts(userId: string, maxItems = 50): Promise<DailyUserAlert[]> {
    const snap = await this.db
      .collection(this.cols.users)
      .doc(userId)
      .collection(this.cols.notificationsSubcollection)
      .orderBy('createdAt', 'desc')
      .limit(Math.min(Math.max(maxItems, 1), 200))
      .get();

    return snap.docs.map((doc) => {
      const d = (doc.data() ?? {}) as Record<string, unknown>;
      return {
        ...(d as unknown as DailyUserAlert),
        id: doc.id,
        createdAt: timestampToIso(d.createdAt),
      };
    });
  }

  async markAlertRead(userId: string, alertId: string, read = true): Promise<void> {
    await this.db
      .collection(this.cols.users)
      .doc(userId)
      .collection(this.cols.notificationsSubcollection)
      .doc(alertId)
      .update({
        read: Boolean(read),
        updatedAt: this.timestamps.now(),
      });
  }

  async listUserFcmTokens(userId: string): Promise<Array<{ tokenId: string; token: string }>> {
    const snap = await this.db
      .collection(this.cols.users)
      .doc(userId)
      .collection(this.cols.fcmTokensSubcollection)
      .get();

    return snap.docs
      .map((doc) => {
        const d = doc.data() ?? {};
        return {
          tokenId: doc.id,
          token: typeof d.token === 'string' ? d.token : '',
        };
      })
      .filter((row) => row.token.length >= 20);
  }

  async deleteStaleFcmTokens(userId: string, tokenIds: string[]): Promise<number> {
    if (tokenIds.length === 0) return 0;
    const uniqueIds = Array.from(new Set(tokenIds.filter(Boolean)));
    const col = this.db
      .collection(this.cols.users)
      .doc(userId)
      .collection(this.cols.fcmTokensSubcollection);

    let deleted = 0;
    for (let i = 0; i < uniqueIds.length; i += FIRESTORE_BATCH_LIMIT) {
      const chunk = uniqueIds.slice(i, i + FIRESTORE_BATCH_LIMIT);
      await this.withRetry(async () => {
        const batch = this.db.batch();
        for (const id of chunk) {
          batch.delete(col.doc(id));
        }
        await batch.commit();
      });
      deleted += chunk.length;
    }
    return deleted;
  }

  private sanitizeDocId(rawId: string, prefix: string): string {
    const cleaned = rawId.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
    if (!cleaned) {
      return `${prefix}-${createHash('sha256').update(rawId).digest('hex').slice(0, 16)}`;
    }
    return cleaned;
  }

  // --- C1: Durable FIFO Deferred Detail URL Queue (Atomic Transaction + Retry/Terminal Metadata) ---

  private normalizeDeferredEntries(
    rawEntries: readonly DeferredUrlEntry[],
    nowIso: string
  ): {
    queued: DeferredUrlEntry[];
    terminal: DeferredUrlEntry[];
    truncatedCount: number;
  } {
    const maxQueued = SCANNER_CONFIG.automation.maxDeferredUrlsPerSource;
    const maxTerminal = SCANNER_CONFIG.automation.maxTerminalDeferredUrlsPerSource;
    const seenQueued = new Set<string>();
    const seenTerminal = new Set<string>();
    const queued: DeferredUrlEntry[] = [];
    const terminal: DeferredUrlEntry[] = [];
    let truncatedCount = 0;

    for (const item of rawEntries) {
      if (!item || typeof item.url !== 'string') continue;
      const url = item.url.trim();
      if (!url) continue;
      const key = url.toLowerCase().replace(/\/+$/, '');
      const status = item.status === 'failed_terminal' ? 'failed_terminal' : 'queued';
      const entry: DeferredUrlEntry = {
        url,
        status,
        retryCount: Number.isFinite(item.retryCount) && item.retryCount >= 0 ? Math.floor(item.retryCount) : 0,
        firstSeenAt: typeof item.firstSeenAt === 'string' && item.firstSeenAt ? item.firstSeenAt : nowIso,
        ...(item.lastAttemptedAt ? { lastAttemptedAt: item.lastAttemptedAt } : {}),
        ...(item.lastFailedAt ? { lastFailedAt: item.lastFailedAt } : {}),
        ...(item.lastError ? { lastError: redactSensitiveText(item.lastError, 160) } : {}),
      };
      if (status === 'failed_terminal') {
        if (seenTerminal.has(key)) continue;
        seenTerminal.add(key);
        terminal.push(entry);
      } else {
        if (seenQueued.has(key)) continue;
        seenQueued.add(key);
        if (queued.length >= maxQueued) {
          truncatedCount++;
        } else {
          queued.push(entry);
        }
      }
    }

    const boundedTerminal =
      terminal.length > maxTerminal ? terminal.slice(terminal.length - maxTerminal) : terminal;
    return { queued, terminal: boundedTerminal, truncatedCount };
  }

  private parseStoredDeferredEntries(data: Record<string, unknown> | undefined, fallbackIso: string): DeferredUrlEntry[] {
    if (!data) return [];
    if (Array.isArray(data.entries)) {
      const out: DeferredUrlEntry[] = [];
      for (const raw of data.entries) {
        if (!raw || typeof raw !== 'object') continue;
        const obj = raw as Record<string, unknown>;
        if (typeof obj.url !== 'string' || !obj.url.trim()) continue;
        out.push({
          url: obj.url.trim(),
          status: obj.status === 'failed_terminal' ? 'failed_terminal' : 'queued',
          retryCount: typeof obj.retryCount === 'number' && Number.isFinite(obj.retryCount) ? Math.max(0, Math.floor(obj.retryCount)) : 0,
          firstSeenAt: typeof obj.firstSeenAt === 'string' && obj.firstSeenAt ? obj.firstSeenAt : fallbackIso,
          ...(typeof obj.lastAttemptedAt === 'string' ? { lastAttemptedAt: obj.lastAttemptedAt } : {}),
          ...(typeof obj.lastFailedAt === 'string' ? { lastFailedAt: obj.lastFailedAt } : {}),
          ...(typeof obj.lastError === 'string' ? { lastError: obj.lastError } : {}),
        });
      }
      return out;
    }
    if (Array.isArray(data.urls)) {
      return data.urls
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((url) => ({
          url: url.trim(),
          status: 'queued' as const,
          retryCount: 0,
          firstSeenAt: fallbackIso,
        }));
    }
    return [];
  }

  async listDeferredDetailEntries(sourceId: string): Promise<DeferredUrlEntry[]> {
    const docId = this.sanitizeDocId(sourceId, 'src');
    const ref = this.db.collection(this.cols.scanDeferredUrls).doc(docId);
    const snap = await this.withRetry(() => ref.get());
    if (!snap.exists) return [];
    const nowIso = this.timestamps.now().toDate().toISOString();
    const parsed = this.parseStoredDeferredEntries(snap.data(), nowIso);
    const normalized = this.normalizeDeferredEntries(parsed, nowIso);
    return [...normalized.queued, ...normalized.terminal];
  }

  async listDeferredDetailUrls(sourceId: string): Promise<string[]> {
    const entries = await this.listDeferredDetailEntries(sourceId);
    return entries.filter((e) => e.status === 'queued').map((e) => e.url);
  }

  async saveDeferredDetailEntries(
    sourceId: string,
    entries: DeferredUrlEntry[]
  ): Promise<DeferredUrlQueueSaveResult> {
    const docId = this.sanitizeDocId(sourceId, 'src');
    const ref = this.db.collection(this.cols.scanDeferredUrls).doc(docId);
    const nowTs = this.timestamps.now();
    const nowIso = nowTs.toDate().toISOString();
    const normalized = this.normalizeDeferredEntries(entries, nowIso);
    const urls = normalized.queued.map((e) => e.url);
    await this.withRetry(() =>
      ref.set(
        {
          sourceId: sourceId.slice(0, 120),
          urls,
          entries: [...normalized.queued, ...normalized.terminal],
          count: urls.length,
          terminalCount: normalized.terminal.length,
          truncatedCount: normalized.truncatedCount,
          updatedAt: nowTs,
        },
        { merge: false }
      )
    );
    return {
      savedCount: urls.length,
      truncatedCount: normalized.truncatedCount,
      terminalCount: normalized.terminal.length,
    };
  }

  async updateDeferredDetailEntries(
    sourceId: string,
    updater: (existing: DeferredUrlEntry[]) => DeferredUrlEntry[]
  ): Promise<DeferredUrlQueueSaveResult> {
    if (typeof this.db.runTransaction !== 'function') {
      throw new Error(
        'LOCK_UNAVAILABLE: Atomic Firestore runTransaction is required for concurrent deferred URL queue updates.'
      );
    }
    const docId = this.sanitizeDocId(sourceId, 'src');
    const ref = this.db.collection(this.cols.scanDeferredUrls).doc(docId);
    return this.withRetry(() =>
      this.db.runTransaction!(async (tx) => {
        const snap = await tx.get(ref);
        const nowTs = this.timestamps.now();
        const nowIso = nowTs.toDate().toISOString();
        const existing = snap.exists ? this.parseStoredDeferredEntries(snap.data(), nowIso) : [];
        const updated = updater(existing);
        const normalized = this.normalizeDeferredEntries(updated, nowIso);
        const urls = normalized.queued.map((e) => e.url);
        tx.set(
          ref,
          {
            sourceId: sourceId.slice(0, 120),
            urls,
            entries: [...normalized.queued, ...normalized.terminal],
            count: urls.length,
            terminalCount: normalized.terminal.length,
            truncatedCount: normalized.truncatedCount,
            updatedAt: nowTs,
          },
          { merge: false }
        );
        return {
          savedCount: urls.length,
          truncatedCount: normalized.truncatedCount,
          terminalCount: normalized.terminal.length,
        };
      })
    );
  }

  async saveDeferredDetailUrls(sourceId: string, urls: string[]): Promise<void> {
    const nowIso = this.timestamps.now().toDate().toISOString();
    const entries: DeferredUrlEntry[] = urls.map((url) => ({
      url,
      status: 'queued',
      retryCount: 0,
      firstSeenAt: nowIso,
    }));
    await this.saveDeferredDetailEntries(sourceId, entries);
  }

  // --- C2: Distributed Execution Lock (Strictly Atomic Transactions — Fail Closed) ---

  private normalizeLockTtlMs(ttlMs: number): number {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return SCANNER_CONFIG.automation.defaultLockTtlMs;
    }
    return Math.min(Math.max(Math.round(ttlMs), 1_000), 3_600_000);
  }

  private assertTransactionalClient(): NonNullable<FirestoreLikeClient['runTransaction']> {
    if (typeof this.db.runTransaction !== 'function') {
      throw new Error(
        'LOCK_UNAVAILABLE: Firestore client lacks atomic runTransaction support; failing closed.'
      );
    }
    return this.db.runTransaction.bind(this.db);
  }

  private parseStoredLock(data: Record<string, unknown> | undefined): ScanExecutionLock | null {
    if (!data || typeof data.ownerId !== 'string' || !data.ownerId) return null;
    const expiresAtMs =
      typeof data.expiresAtMs === 'number' && Number.isFinite(data.expiresAtMs)
        ? data.expiresAtMs
        : typeof data.expiresAt === 'string'
        ? Date.parse(data.expiresAt)
        : 0;
    if (!Number.isFinite(expiresAtMs)) return null;
    const fencingToken =
      typeof data.fencingToken === 'number' && Number.isFinite(data.fencingToken) && data.fencingToken >= 1
        ? Math.floor(data.fencingToken)
        : 0;
    return {
      lockKey: typeof data.lockKey === 'string' ? data.lockKey : '',
      ownerId: data.ownerId,
      fencingToken,
      acquiredAt: typeof data.acquiredAt === 'string' ? data.acquiredAt : timestampToIso(data.acquiredAt),
      heartbeatAt: typeof data.heartbeatAt === 'string' ? data.heartbeatAt : timestampToIso(data.heartbeatAt),
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
  }

  async acquireExecutionLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now?: Date
  ): Promise<AcquireLockResult> {
    const runTx = this.assertTransactionalClient();
    const safeOwner = ownerId.trim().slice(0, 160);
    if (!safeOwner) {
      return { acquired: false, reason: 'error' };
    }
    const safeKey = this.sanitizeDocId(lockKey || SCANNER_CONFIG.automation.defaultLockKey, 'lock');
    const safeTtl = this.normalizeLockTtlMs(ttlMs);
    const nowDate = now ?? this.timestamps.now().toDate();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const expiresAtMs = nowMs + safeTtl;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const lockRef = this.db.collection(this.cols.scanExecutionLocks).doc(safeKey);

    const buildLockDoc = (acquiredAtIso: string, fencingToken: number): ScanExecutionLock => ({
      lockKey: safeKey,
      ownerId: safeOwner,
      fencingToken,
      acquiredAt: acquiredAtIso,
      heartbeatAt: nowIso,
      expiresAt: expiresAtIso,
      expiresAtMs,
    });

    return this.withRetry(() =>
      runTx(async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists) {
          const lock = buildLockDoc(nowIso, 1);
          tx.set(lockRef, { ...lock, updatedAt: this.timestamps.fromDate(nowDate) });
          return {
            acquired: true,
            ownerId: safeOwner,
            fencingToken: lock.fencingToken,
            lock,
            recoveredExpiredLock: false,
          };
        }
        const existing = this.parseStoredLock(snap.data());
        if (!existing || existing.expiresAtMs <= nowMs) {
          const nextFence = (existing?.fencingToken ?? 0) + 1;
          const lock = buildLockDoc(nowIso, nextFence);
          tx.set(lockRef, { ...lock, updatedAt: this.timestamps.fromDate(nowDate) });
          return {
            acquired: true,
            ownerId: safeOwner,
            fencingToken: lock.fencingToken,
            lock,
            recoveredExpiredLock: Boolean(existing),
          };
        }
        if (existing.ownerId === safeOwner) {
          const lock = buildLockDoc(existing.acquiredAt || nowIso, existing.fencingToken || 1);
          tx.set(lockRef, { ...lock, updatedAt: this.timestamps.fromDate(nowDate) });
          return {
            acquired: true,
            ownerId: safeOwner,
            fencingToken: lock.fencingToken,
            lock,
            recoveredExpiredLock: false,
          };
        }
        return {
          acquired: false,
          reason: 'already_held' as const,
          existingOwnerId: existing.ownerId,
          existingExpiresAt: existing.expiresAt,
        };
      })
    );
  }

  async renewExecutionLock(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now?: Date,
    expectedFencingToken?: number
  ): Promise<boolean> {
    const runTx = this.assertTransactionalClient();
    const safeOwner = ownerId.trim().slice(0, 160);
    if (!safeOwner) return false;
    const safeKey = this.sanitizeDocId(lockKey || SCANNER_CONFIG.automation.defaultLockKey, 'lock');
    const safeTtl = this.normalizeLockTtlMs(ttlMs);
    const nowDate = now ?? this.timestamps.now().toDate();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const expiresAtMs = nowMs + safeTtl;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const lockRef = this.db.collection(this.cols.scanExecutionLocks).doc(safeKey);

    return this.withRetry(() =>
      runTx(async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists) return false;
        const existing = this.parseStoredLock(snap.data());
        if (!existing || existing.ownerId !== safeOwner) return false;
        // Expired leases cannot be resurrected silently — force fresh acquisition
        if (existing.expiresAtMs <= nowMs) return false;
        if (expectedFencingToken !== undefined && existing.fencingToken !== expectedFencingToken) {
          return false;
        }
        tx.set(lockRef, {
          ...existing,
          heartbeatAt: nowIso,
          expiresAt: expiresAtIso,
          expiresAtMs,
          updatedAt: this.timestamps.fromDate(nowDate),
        });
        return true;
      })
    );
  }

  async releaseExecutionLock(
    lockKey: string,
    ownerId: string,
    expectedFencingToken?: number
  ): Promise<ReleaseLockResult> {
    const runTx = this.assertTransactionalClient();
    const safeOwner = ownerId.trim().slice(0, 160);
    const safeKey = this.sanitizeDocId(lockKey || SCANNER_CONFIG.automation.defaultLockKey, 'lock');
    const lockRef = this.db.collection(this.cols.scanExecutionLocks).doc(safeKey);

    return this.withRetry(() =>
      runTx(async (tx) => {
        const snap = await tx.get(lockRef);
        if (!snap.exists) return { released: false, reason: 'not_found' as const };
        const existing = this.parseStoredLock(snap.data());
        if (!existing || existing.ownerId !== safeOwner) {
          return { released: false, reason: 'not_owner' as const };
        }
        if (expectedFencingToken !== undefined && existing.fencingToken !== expectedFencingToken) {
          return { released: false, reason: 'fencing_token_mismatch' as const };
        }
        tx.delete(lockRef);
        return { released: true };
      })
    );
  }

  // --- C3: Persistent Cross-Instance Cooldown State (Success/Partial Only) ---

  async getExecutionState(lockKey: string): Promise<ExecutionCooldownState | null> {
    const safeKey = this.sanitizeDocId(lockKey || SCANNER_CONFIG.automation.defaultLockKey, 'lock');
    const stateRef = this.db.collection(this.cols.scanExecutionLocks).doc(`__cooldown_${safeKey}`);
    const snap = await this.withRetry(() => stateRef.get());
    if (!snap.exists) return null;
    const data = snap.data();
    const lastCompletedAtMs =
      data && typeof data.lastCompletedAtMs === 'number' && Number.isFinite(data.lastCompletedAtMs)
        ? data.lastCompletedAtMs
        : 0;
    if (lastCompletedAtMs <= 0) return null;
    return {
      lastCompletedAtMs,
      ...(typeof data?.lastExecutionId === 'string' ? { lastExecutionId: data.lastExecutionId } : {}),
    };
  }

  async recordExecutionCompleted(
    lockKey: string,
    completedAtMs: number,
    executionId: string
  ): Promise<void> {
    const runTx = this.assertTransactionalClient();
    const safeKey = this.sanitizeDocId(lockKey || SCANNER_CONFIG.automation.defaultLockKey, 'lock');
    const stateRef = this.db.collection(this.cols.scanExecutionLocks).doc(`__cooldown_${safeKey}`);
    await this.withRetry(() =>
      runTx(async (tx) => {
        const snap = await tx.get(stateRef);
        const existingMs =
          snap.exists && typeof snap.data()?.lastCompletedAtMs === 'number'
            ? (snap.data()!.lastCompletedAtMs as number)
            : 0;
        if (completedAtMs < existingMs) return;
        tx.set(stateRef, {
          lockKey: safeKey,
          lastCompletedAtMs: Math.floor(completedAtMs),
          lastExecutionId: executionId.slice(0, 128),
          updatedAt: this.timestamps.now(),
        });
      })
    );
  }

  // --- C4: Execution-Level Scan History Summaries (Zero PII/Secrets) ---

  async saveExecutionSummary(record: ScanExecutionSummaryRecord): Promise<void> {
    const docId = this.sanitizeDocId(record.executionId, 'exec');
    const ref = this.db.collection(this.cols.scanExecutions).doc(docId);
    const safeErrorCategories: Record<string, number> = {};
    for (const [key, value] of Object.entries(record.errorCategories ?? {})) {
      const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
      if (safeKey && typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        safeErrorCategories[safeKey] = Math.floor(value);
      }
    }
    const payload: Record<string, unknown> = {
      executionId: record.executionId.slice(0, 128),
      trigger: record.trigger,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      durationMs: Math.max(0, Math.floor(record.durationMs)),
      status: record.status,
      sourcesTotal: Math.max(0, Math.floor(record.sourcesTotal)),
      sourcesAttempted: Math.max(0, Math.floor(record.sourcesAttempted)),
      sourcesSucceeded: Math.max(0, Math.floor(record.sourcesSucceeded)),
      sourcesFailed: Math.max(0, Math.floor(record.sourcesFailed)),
      sourcesSkipped: Math.max(0, Math.floor(record.sourcesSkipped)),
      deferredUrlsCount: Math.max(0, Math.floor(record.deferredUrlsCount)),
      ...(typeof record.deferredQueueTruncatedCount === 'number' && record.deferredQueueTruncatedCount > 0
        ? { deferredQueueTruncatedCount: Math.floor(record.deferredQueueTruncatedCount) }
        : {}),
      newJobs: Math.max(0, Math.floor(record.newJobs)),
      verifiedJobs: Math.max(0, Math.floor(record.verifiedJobs)),
      pendingJobs: Math.max(0, Math.floor(record.pendingJobs)),
      updatedJobs: Math.max(0, Math.floor(record.updatedJobs)),
      duplicatesSkipped: Math.max(0, Math.floor(record.duplicatesSkipped)),
      retriesTotal: Math.max(0, Math.floor(record.retriesTotal)),
      errorCategories: safeErrorCategories,
      ...(record.lastErrorSummary
        ? { lastErrorSummary: redactSensitiveText(record.lastErrorSummary, 240) }
        : {}),
      ...(record.lockOwnerId ? { lockOwnerId: record.lockOwnerId.slice(0, 160) } : {}),
      ...(typeof record.fencingToken === 'number' && record.fencingToken >= 1
        ? { fencingToken: Math.floor(record.fencingToken) }
        : {}),
      ...(record.lockLost ? { lockLost: true } : {}),
      ...(record.lockReleaseDeferred ? { lockReleaseDeferred: true } : {}),
      ...(record.healthPersistenceFailed ? { healthPersistenceFailed: true } : {}),
      ...(record.summaryPersistenceFailed ? { summaryPersistenceFailed: true } : {}),
      schedulerActive: false,
      autoPublishAllowed: false,
      recordedAt: this.timestamps.now(),
    };
    await this.withRetry(() => ref.set(payload));
  }

  async listExecutionSummaries(limit = 20): Promise<ScanExecutionSummaryRecord[]> {
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 100);
    const snap = await this.withRetry(() =>
      this.db
        .collection(this.cols.scanExecutions)
        .orderBy('startedAt', 'desc')
        .limit(safeLimit)
        .get()
    );
    return snap.docs
      .map((doc) => doc.data() as unknown as ScanExecutionSummaryRecord)
      .filter((rec) => Boolean(rec && typeof rec.executionId === 'string'));
  }

  // --- C5: Persisted Source Health Snapshots ---

  async getSourceHealth(sourceId: string): Promise<SourceHealthSnapshot | null> {
    const docId = this.sanitizeDocId(sourceId, 'src');
    const snap = await this.withRetry(() =>
      this.db.collection(this.cols.sourceHealth).doc(docId).get()
    );
    if (!snap.exists) return null;
    const data = snap.data();
    if (!data || typeof data.sourceId !== 'string' || typeof data.state !== 'string') return null;
    return {
      sourceId: data.sourceId,
      state: data.state as SourceHealthSnapshot['state'],
      lastCheckedAt: timestampToIso(data.lastCheckedAt),
      lastHealthyAt: data.lastHealthyAt ? timestampToIso(data.lastHealthyAt) : null,
      consecutiveFailures:
        typeof data.consecutiveFailures === 'number' ? Math.max(0, Math.floor(data.consecutiveFailures)) : 0,
      consecutiveTransientErrors:
        typeof data.consecutiveTransientErrors === 'number'
          ? Math.max(0, Math.floor(data.consecutiveTransientErrors))
          : 0,
      recommendDisableForReview: Boolean(data.recommendDisableForReview),
      active: data.active !== false,
      lastHttpStatus: typeof data.lastHttpStatus === 'number' ? data.lastHttpStatus : null,
      lastReason: typeof data.lastReason === 'string' ? redactSensitiveText(data.lastReason, 240) : '',
    };
  }

  async saveSourceHealth(snapshot: SourceHealthSnapshot): Promise<void> {
    const docId = this.sanitizeDocId(snapshot.sourceId, 'src');
    const ref = this.db.collection(this.cols.sourceHealth).doc(docId);
    await this.withRetry(() =>
      ref.set({
        sourceId: snapshot.sourceId.slice(0, 120),
        state: snapshot.state,
        lastCheckedAt: snapshot.lastCheckedAt,
        lastHealthyAt: snapshot.lastHealthyAt,
        consecutiveFailures: Math.max(0, Math.floor(snapshot.consecutiveFailures)),
        consecutiveTransientErrors: Math.max(0, Math.floor(snapshot.consecutiveTransientErrors)),
        recommendDisableForReview: Boolean(snapshot.recommendDisableForReview),
        active: Boolean(snapshot.active),
        lastHttpStatus: snapshot.lastHttpStatus ?? null,
        lastReason: redactSensitiveText(snapshot.lastReason ?? '', 240),
        updatedAt: this.timestamps.now(),
      })
    );
  }

  async listSourceHealth(): Promise<SourceHealthSnapshot[]> {
    const snap = await this.withRetry(() => this.db.collection(this.cols.sourceHealth).get());
    const out: SourceHealthSnapshot[] = [];
    for (const doc of snap.docs) {
      const data = doc.data();
      if (!data || typeof data.sourceId !== 'string' || typeof data.state !== 'string') continue;
      out.push({
        sourceId: data.sourceId,
        state: data.state as SourceHealthSnapshot['state'],
        lastCheckedAt: timestampToIso(data.lastCheckedAt),
        lastHealthyAt: data.lastHealthyAt ? timestampToIso(data.lastHealthyAt) : null,
        consecutiveFailures:
          typeof data.consecutiveFailures === 'number' ? Math.max(0, Math.floor(data.consecutiveFailures)) : 0,
        consecutiveTransientErrors:
          typeof data.consecutiveTransientErrors === 'number'
            ? Math.max(0, Math.floor(data.consecutiveTransientErrors))
            : 0,
        recommendDisableForReview: Boolean(data.recommendDisableForReview),
        active: data.active !== false,
        lastHttpStatus: typeof data.lastHttpStatus === 'number' ? data.lastHttpStatus : null,
        lastReason: typeof data.lastReason === 'string' ? redactSensitiveText(data.lastReason, 240) : '',
      });
    }
    return out;
  }
}
