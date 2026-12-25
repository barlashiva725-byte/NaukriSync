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
  type AmendmentRecord,
  type DailyUserAlert,
  type OriginalJobSnapshot,
  type RegisteredUserRecord,
  type ScannerRepository,
  type ScanRunRecord,
  type ScanSourceRecord,
} from './scannerConfig';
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

export interface FirestoreLikeClient {
  collection(path: string): FirestoreCollectionRefLike;
  batch(): FirestoreWriteBatchLike;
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
        const delay = this.baseBackoffMs * 2 ** attempt;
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
}
