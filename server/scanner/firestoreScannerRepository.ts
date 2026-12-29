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
  type ExecutionFenceContext,
  type NotificationDeliveryChannel,
  type NotificationDeliveryStatus,
  type NotificationDeliveryStatusUpdate,
  type NotificationLedgerRecord,
  type NotificationLedgerUpdate,
  type OriginalJobSnapshot,
  type RegisteredUserRecord,
  type ReleaseLockResult,
  type ScanExecutionLock,
  type ScanExecutionSummaryRecord,
  type ScannerRepository,
  type ScanRunRecord,
  type ScanSourceRecord,
  type UserNotificationPreferenceModel,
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
  ledgerPageSize?: number;
  maxLedgerEntriesPerUser?: number;
  fallbackToStaticSources?: boolean;
  onlyAutomatableFallback?: boolean;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  randomFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  /** Optional active execution fence enforced transactionally on every protected mutation. */
  fence?: ExecutionFenceContext;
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

const SAFE_PATH_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_TOKEN_KEY_RE = /^t_[a-zA-Z0-9_-]{1,32}$/;
const UNRESOLVED_LEDGER_STATUSES = new Set<NotificationDeliveryStatus>([
  'pending',
  'partial',
  'failed_retryable',
]);
const DEFAULT_LEDGER_RETENTION_DAYS = 90;

function isSafePathId(id: string | undefined): id is string {
  return typeof id === 'string' && SAFE_PATH_ID_RE.test(id);
}

/**
 * Deterministic, PII-free document ID for the server-managed persistent notification
 * ledger, scoped strictly by `(userId, channel, alertId)`.
 */
export function buildNotificationLedgerDocId(
  userId: string,
  channel: NotificationDeliveryChannel,
  alertId: string
): string {
  const hash = createHash('sha256')
    .update(`${userId}\0${channel}\0${alertId}`)
    .digest('hex')
    .slice(0, 40);
  return `nl_${hash}`;
}

function sanitizeHashedTokenKeys(prev: unknown, next: string[] | undefined): string[] | undefined {
  const merged = new Set<string>();
  const addFrom = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const k of arr) {
      if (typeof k === 'string' && SAFE_TOKEN_KEY_RE.test(k)) {
        merged.add(k);
      }
    }
  };
  addFrom(prev);
  addFrom(next);
  return merged.size > 0 ? Array.from(merged).slice(0, 500) : undefined;
}

function isValidIsoTimestamp(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0 && !Number.isNaN(Date.parse(v));
}

/**
 * Safely projects optional `notificationPreferences` from a raw `/users/{uid}` doc.
 * Returns `undefined` when absent so existing user profiles are never silently altered
 * or fabricated. Does not require any immediate `firestore.rules` change.
 */
export function projectNotificationPreferences(
  raw: Record<string, unknown>
): Partial<UserNotificationPreferenceModel> | undefined {
  const np = raw.notificationPreferences;
  if (!np || typeof np !== 'object' || Array.isArray(np)) {
    return undefined;
  }
  const rec = np as Record<string, unknown>;
  const out: Partial<UserNotificationPreferenceModel> = {};

  if (typeof rec.notificationsEnabled === 'boolean') {
    out.notificationsEnabled = rec.notificationsEnabled;
  }
  if (typeof rec.dailyDigestEnabled === 'boolean') {
    out.dailyDigestEnabled = rec.dailyDigestEnabled;
  }
  if (typeof rec.includePotentiallyEligible === 'boolean') {
    out.includePotentiallyEligible = rec.includePotentiallyEligible;
  }
  if (typeof rec.includeInsufficientInformation === 'boolean') {
    out.includeInsufficientInformation = rec.includeInsufficientInformation;
  }
  if (Array.isArray(rec.preferredRecruitmentCategories)) {
    out.preferredRecruitmentCategories = rec.preferredRecruitmentCategories.filter(
      (c): c is NonNullable<UserNotificationPreferenceModel['preferredRecruitmentCategories']>[number] =>
        typeof c === 'string' && c.trim().length > 0
    );
  }
  if (Array.isArray(rec.preferredLevels)) {
    out.preferredLevels = rec.preferredLevels.filter(
      (l): l is 'Central' | 'State' | 'District' => l === 'Central' || l === 'State' || l === 'District'
    );
  }
  if (Array.isArray(rec.preferredStates)) {
    out.preferredStates = rec.preferredStates
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .slice(0, 36);
  }
  if (
    rec.minQualificationFilter === '10th' ||
    rec.minQualificationFilter === '12th' ||
    rec.minQualificationFilter === 'ITI' ||
    rec.minQualificationFilter === 'Diploma' ||
    rec.minQualificationFilter === 'Graduate' ||
    rec.minQualificationFilter === 'Postgraduate' ||
    rec.minQualificationFilter === 'Doctorate'
  ) {
    out.minQualificationFilter = rec.minQualificationFilter;
  }
  if (rec.alertCategories && typeof rec.alertCategories === 'object' && !Array.isArray(rec.alertCategories)) {
    const ac = rec.alertCategories as Record<string, unknown>;
    out.alertCategories = {
      match: ac.match !== false,
      deadline: ac.deadline !== false,
      corrigendum: ac.corrigendum !== false,
      status_change: ac.status_change !== false,
    };
  }
  if (rec.channels && typeof rec.channels === 'object' && !Array.isArray(rec.channels)) {
    const ch = rec.channels as Record<string, unknown>;
    out.channels = {
      inApp: ch.inApp !== false,
      push: ch.push !== false,
      dailyDigest: ch.dailyDigest !== false,
    };
  }
  if (typeof rec.maxAlertsPerDay === 'number' && Number.isFinite(rec.maxAlertsPerDay)) {
    out.maxAlertsPerDay = Math.max(1, Math.min(Math.floor(rec.maxAlertsPerDay), 50));
  }

  return Object.keys(out).length > 0 ? out : undefined;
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
  private readonly ledgerPageSize: number;
  private readonly maxLedgerEntriesPerUser: number;
  private readonly fallbackToStaticSources: boolean;
  private readonly onlyAutomatableFallback: boolean;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly jitterRatio: number;
  private readonly randomFn?: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly fence: ExecutionFenceContext | null;
  private _lastUsersTruncated = false;

  constructor(
    private readonly db: FirestoreLikeClient,
    private readonly timestamps: TimestampFactory,
    options?: FirestoreRepositoryOptions
  ) {
    this.userPageSize = Math.min(Math.max(options?.userPageSize ?? 200, 1), 500);
    this.maxUsersPerRun = Math.max(options?.maxUsersPerRun ?? 5_000, 1);
    this.ledgerPageSize = Math.min(Math.max(options?.ledgerPageSize ?? 200, 1), 500);
    this.maxLedgerEntriesPerUser = Math.min(Math.max(options?.maxLedgerEntriesPerUser ?? 2_000, 1), 5_000);
    this.fallbackToStaticSources = options?.fallbackToStaticSources ?? false;
    this.onlyAutomatableFallback = options?.onlyAutomatableFallback ?? true;
    this.maxRetries = Math.max(0, Math.min(options?.maxRetries ?? 2, 5));
    this.baseBackoffMs = Math.max(0, options?.baseBackoffMs ?? 250);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options?.maxBackoffMs ?? 10_000);
    this.jitterRatio = Math.max(0, Math.min(options?.jitterRatio ?? SCANNER_CONFIG.automation.jitterRatio, 0.5));
    this.randomFn = options?.randomFn;
    this.sleepFn =
      options?.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    if (options?.fence) {
      const safeOwner = options.fence.ownerId?.trim();
      if (!safeOwner) {
        throw new Error('INVALID_FENCE_CONTEXT: ownerId is required for execution fencing.');
      }
      if (!Number.isInteger(options.fence.fencingToken) || options.fence.fencingToken < 1) {
        throw new Error(
          `INVALID_FENCE_CONTEXT: fencingToken must be a positive integer (received ${String(options.fence.fencingToken)}).`
        );
      }
      this.fence = {
        lockKey: options.fence.lockKey?.trim() || SCANNER_CONFIG.automation.defaultLockKey,
        ownerId: safeOwner,
        fencingToken: options.fence.fencingToken,
        ...(options.fence.nowFn ? { nowFn: options.fence.nowFn } : {}),
      };
    } else {
      this.fence = null;
    }
  }

  /**
   * Returns a scoped repository instance sharing the same Firestore client and
   * options, bound to the provided execution fence. Every protected mutation
   * verifies lock ownership, ownerId, fencingToken, and lease validity inside
   * a Firestore transaction before committing writes.
   */
  withExecutionFence(fence: ExecutionFenceContext): FirestoreScannerRepository {
    // Fail closed immediately if the underlying client cannot execute atomic transactions
    this.assertTransactionalClient();
    return new FirestoreScannerRepository(this.db, this.timestamps, {
      userPageSize: this.userPageSize,
      maxUsersPerRun: this.maxUsersPerRun,
      ledgerPageSize: this.ledgerPageSize,
      maxLedgerEntriesPerUser: this.maxLedgerEntriesPerUser,
      fallbackToStaticSources: this.fallbackToStaticSources,
      onlyAutomatableFallback: this.onlyAutomatableFallback,
      maxRetries: this.maxRetries,
      baseBackoffMs: this.baseBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
      jitterRatio: this.jitterRatio,
      randomFn: this.randomFn,
      sleepFn: this.sleepFn,
      fence,
    });
  }

  private getFenceNowDate(): Date {
    return this.fence?.nowFn ? this.fence.nowFn() : this.timestamps.now().toDate();
  }

  private isFencingOrLockError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    return (
      err.message.includes('EXECUTION_CANCELLED: fencing check failed') ||
      err.message.includes('LOCK_UNAVAILABLE:')
    );
  }

  private async assertFenceInTransaction(tx: FirestoreTransactionLike, nowMs: number): Promise<void> {
    const fence = this.fence;
    if (!fence) return;
    const safeKey = this.sanitizeDocId(fence.lockKey || SCANNER_CONFIG.automation.defaultLockKey, 'lock');
    const lockRef = this.db.collection(this.cols.scanExecutionLocks).doc(safeKey);
    const snap = await tx.get(lockRef);
    if (!snap.exists) {
      throw new Error(
        `EXECUTION_CANCELLED: fencing check failed — lock "${safeKey}" no longer exists (owner=${fence.ownerId}, token=${fence.fencingToken}).`
      );
    }
    const current = this.parseStoredLock(snap.data());
    if (!current) {
      throw new Error(
        `EXECUTION_CANCELLED: fencing check failed — lock "${safeKey}" metadata is invalid.`
      );
    }
    if (current.ownerId !== fence.ownerId) {
      throw new Error(
        `EXECUTION_CANCELLED: fencing check failed — lock "${safeKey}" is held by another owner (expected=${fence.ownerId}, actual=${current.ownerId}).`
      );
    }
    if (current.fencingToken !== fence.fencingToken) {
      throw new Error(
        `EXECUTION_CANCELLED: fencing check failed — fencing token mismatch for "${safeKey}" (expected=${fence.fencingToken}, actual=${current.fencingToken}).`
      );
    }
    if (current.expiresAtMs <= nowMs) {
      throw new Error(
        `EXECUTION_CANCELLED: fencing check failed — lock lease expired for "${safeKey}" (expiresAt=${current.expiresAt}, token=${fence.fencingToken}).`
      );
    }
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
    const jobRef = this.db.collection(this.cols.jobs).doc(job.id);
    if (this.fence) {
      const runTx = this.assertTransactionalClient();
      await this.withRetry(() =>
        runTx(async (tx) => {
          const nowDate = this.getFenceNowDate();
          const nowTs = this.timestamps.fromDate(nowDate);
          await this.assertFenceInTransaction(tx, nowDate.getTime());
          const existing = await tx.get(jobRef);
          const existingCreated = existing.exists ? existing.data()?.createdAt : undefined;
          const createdAtTs = isTimestampLike(existingCreated) ? existingCreated : nowTs;
          const payload = sanitizeJobPayload(job, createdAtTs, nowTs);
          tx.set(jobRef, payload, { merge: true });
          if (contentHash) {
            const hashRef = this.db.collection(this.cols.jobHashes).doc(contentHash);
            tx.set(hashRef, {
              jobId: job.id,
              sourceId: job.sourceId,
              updatedAt: nowTs,
            });
          }
        })
      );
      return;
    }

    const nowTs = this.timestamps.now();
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
    if (this.fence) {
      const runTx = this.assertTransactionalClient();
      await this.withRetry(() =>
        runTx(async (tx) => {
          const nowDate = this.getFenceNowDate();
          await this.assertFenceInTransaction(tx, nowDate.getTime());
          tx.set(runRef, {
            ...run,
            recordedAt: this.timestamps.fromDate(nowDate),
          });
        })
      );
      return;
    }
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
    if (this.fence) {
      const runTx = this.assertTransactionalClient();
      await this.withRetry(() =>
        runTx(async (tx) => {
          const nowDate = this.getFenceNowDate();
          await this.assertFenceInTransaction(tx, nowDate.getTime());
          tx.set(
            ref,
            {
              ...record,
              updatedAt: this.timestamps.fromDate(nowDate),
            },
            { merge: true }
          );
        })
      );
      return;
    }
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
    if (this.fence) {
      const runTx = this.assertTransactionalClient();
      await this.withRetry(() =>
        runTx(async (tx) => {
          const nowDate = this.getFenceNowDate();
          await this.assertFenceInTransaction(tx, nowDate.getTime());
          const existing = await tx.get(ref);
          // Snapshots are strictly immutable once captured for a jobId.
          if (existing.exists) return;
          tx.set(ref, {
            ...snapshot,
            recordedAt: this.timestamps.fromDate(nowDate),
          });
        })
      );
      return;
    }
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

        const notificationPreferences = projectNotificationPreferences(raw);
        const notificationLedger = await this.listNotificationLedgerEntries(
          userDoc.id,
          this.maxLedgerEntriesPerUser
        );
        results.push({
          uid: userDoc.id,
          profile: projectEligibilityProfile(raw),
          trackedStages,
          existingAlertIds: new Set(notifSnap.docs.map((d) => d.id)),
          // Always attach loaded ledger array (even when empty) so runDiscoveryPipeline reuses it without duplicate reads
          notificationLedger,
          ...(notificationPreferences ? { notificationPreferences } : {}),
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
      if (!isSafePathId(alert.userId) || !isSafePathId(alert.id)) {
        failedAlertIds.push(alert.id || 'unknown');
        continue;
      }
      const alertRef = this.db
        .collection(this.cols.users)
        .doc(alert.userId)
        .collection(this.cols.notificationsSubcollection)
        .doc(alert.id);

      const safeDeliveryStatus = alert.deliveryStatus ?? 'pending';
      const safeDeliveryAttempts =
        typeof alert.deliveryAttempts === 'number' && Number.isFinite(alert.deliveryAttempts)
          ? Math.max(0, Math.floor(alert.deliveryAttempts))
          : 0;

      try {
        if (this.fence) {
          const runTx = this.assertTransactionalClient();
          const result = await this.withRetry(() =>
            runTx(async (tx) => {
              const nowDate = this.getFenceNowDate();
              const txNowTs = this.timestamps.fromDate(nowDate);
              await this.assertFenceInTransaction(tx, nowDate.getTime());
              const existing = await tx.get(alertRef);
              if (existing.exists) {
                return 'duplicate' as const;
              }
              tx.set(alertRef, {
                ...alert,
                title: alert.title.slice(0, 200),
                message: alert.message.slice(0, 1000),
                reasons: alert.reasons.slice(0, 8),
                read: false,
                deliveryStatus: safeDeliveryStatus,
                deliveryAttempts: safeDeliveryAttempts,
                createdAt: txNowTs,
                updatedAt: txNowTs,
              });
              return 'created' as const;
            })
          );
          if (result === 'duplicate') {
            duplicatesSkipped++;
          } else {
            createdAlerts.push(alert);
          }
        } else {
          await this.withRetry(() =>
            alertRef.create({
              ...alert,
              title: alert.title.slice(0, 200),
              message: alert.message.slice(0, 1000),
              reasons: alert.reasons.slice(0, 8),
              read: false,
              deliveryStatus: safeDeliveryStatus,
              deliveryAttempts: safeDeliveryAttempts,
              createdAt: nowTs,
              updatedAt: nowTs,
            })
          );
          createdAlerts.push(alert);
        }
      } catch (err) {
        if (this.isFencingOrLockError(err)) {
          throw err;
        }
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
   * Transactionally updates delivery tracking metadata on an existing notification
   * document WITHOUT modifying `read`/`updatedAt` state, without leaking across users,
   * without regressing `delivered` or `partial` alerts, and requiring a valid `deliveredAt`
   * timestamp for `delivered` status.
   */
  async recordAlertDeliveryStatus(
    userId: string,
    alertId: string,
    update: NotificationDeliveryStatusUpdate
  ): Promise<{ updated: boolean; reason?: string }> {
    if (!isSafePathId(userId) || !isSafePathId(alertId)) {
      return { updated: false, reason: 'invalid_id' };
    }
    const isValidIsoTimestamp = (v: unknown): v is string =>
      typeof v === 'string' && v.trim().length > 0 && !Number.isNaN(Date.parse(v));

    if (update.status === 'delivered' && !isValidIsoTimestamp(update.deliveredAt)) {
      return { updated: false, reason: 'missing_delivered_at' };
    }

    const alertRef = this.db
      .collection(this.cols.users)
      .doc(userId)
      .collection(this.cols.notificationsSubcollection)
      .doc(alertId);

    const mergeTokenKeys = (prev: unknown, next: string[] | undefined): string[] | undefined => {
      const merged = new Set<string>();
      if (Array.isArray(prev)) {
        for (const k of prev) {
          if (typeof k === 'string' && k.length > 0 && k.length <= 64) merged.add(k);
        }
      }
      if (Array.isArray(next)) {
        for (const k of next) {
          if (typeof k === 'string' && k.length > 0 && k.length <= 64) merged.add(k);
        }
      }
      return merged.size > 0 ? Array.from(merged).slice(0, 500) : undefined;
    };

    const applyUpdate = (
      existingData: Record<string, unknown>,
      nowIso: string
    ): { ok: true; patch: Record<string, unknown> } | { ok: false; reason: string } => {
      if (typeof existingData.userId === 'string' && existingData.userId !== userId) {
        return { ok: false, reason: 'owner_mismatch' };
      }
      const currentStatus = typeof existingData.deliveryStatus === 'string' ? existingData.deliveryStatus : '';
      if (currentStatus === 'delivered' && update.status !== 'delivered') {
        return { ok: false, reason: 'already_delivered' };
      }
      if (
        currentStatus === 'partial' &&
        update.status !== 'partial' &&
        update.status !== 'delivered'
      ) {
        return { ok: false, reason: 'cannot_regress_partial' };
      }
      const prevAttempts =
        typeof existingData.deliveryAttempts === 'number' && Number.isFinite(existingData.deliveryAttempts)
          ? Math.max(0, Math.floor(existingData.deliveryAttempts))
          : 0;
      const safeAttempts = Math.max(prevAttempts, Math.max(0, Math.floor(update.attempts)));
      const firstAttemptedAt =
        typeof existingData.firstAttemptedAt === 'string' && existingData.firstAttemptedAt
          ? existingData.firstAttemptedAt
          : update.attemptedAt;
      const allowDeliveredAt = update.status === 'delivered' || update.status === 'partial';
      const patch: Record<string, unknown> = {
        deliveryStatus: update.status,
        deliveryAttempts: safeAttempts,
        firstAttemptedAt,
        lastAttemptedAt: update.attemptedAt,
        deliveryUpdatedAt: nowIso,
      };
      if (allowDeliveredAt && isValidIsoTimestamp(update.deliveredAt)) {
        patch.deliveredAt = update.deliveredAt;
      }
      const mergedDelivered = mergeTokenKeys(existingData.deliveredTokenKeys, update.deliveredTokenKeys);
      if (mergedDelivered) {
        patch.deliveredTokenKeys = mergedDelivered;
      }
      const mergedAmbiguous = mergeTokenKeys(existingData.ambiguousTokenKeys, update.ambiguousTokenKeys);
      if (mergedAmbiguous) {
        patch.ambiguousTokenKeys = mergedAmbiguous;
      }
      if (update.errorClass) {
        patch.lastDeliveryErrorClass = update.errorClass;
      }
      if (update.errorCode) {
        patch.lastDeliveryErrorCode = redactSensitiveText(update.errorCode, 80);
      }
      return { ok: true, patch };
    };

    if (this.fence || typeof this.db.runTransaction === 'function') {
      const runTx = this.assertTransactionalClient();
      return this.withRetry(() =>
        runTx(async (tx) => {
          const nowDate = this.getFenceNowDate();
          if (this.fence) {
            await this.assertFenceInTransaction(tx, nowDate.getTime());
          }
          const snap = await tx.get(alertRef);
          if (!snap.exists) {
            return { updated: false, reason: 'not_found' };
          }
          const data = snap.data() ?? {};
          const outcome = applyUpdate(data, nowDate.toISOString());
          if (!outcome.ok) {
            return { updated: false, reason: outcome.reason };
          }
          tx.update(alertRef, outcome.patch);
          return { updated: true };
        })
      );
    }

    const snap = await this.withRetry(() => alertRef.get());
    if (!snap.exists) return { updated: false, reason: 'not_found' };
    const data = snap.data() ?? {};
    const outcome = applyUpdate(data, this.timestamps.now().toDate().toISOString());
    if (!outcome.ok) return { updated: false, reason: outcome.reason };
    await this.withRetry(() => alertRef.update(outcome.patch));
    return { updated: true };
  }

  /**
   * Atomically records a minimal, PII-free, user-scoped entry in the server-managed
   * `notificationDeliveryLedger` collection (independent of `/users/{uid}/notifications`).
   * Enforces safe path IDs, hashed token keys only, strict user ownership, forward-only
   * status transitions (`delivered` and `partial` cannot regress), valid `deliveredAt`
   * requirement, bounded retention strictly on resolved records, and Phase 4.14 fencing.
   */
  async recordNotificationLedgerStatus(
    userId: string,
    alertId: string,
    update: NotificationLedgerUpdate
  ): Promise<{ updated: boolean; ledgerId?: string; reason?: string }> {
    if (!isSafePathId(userId) || !isSafePathId(alertId) || !isSafePathId(update.jobId)) {
      return { updated: false, reason: 'invalid_id' };
    }
    if (update.status === 'delivered' && !isValidIsoTimestamp(update.deliveredAt)) {
      return { updated: false, reason: 'missing_delivered_at' };
    }

    const ledgerId = buildNotificationLedgerDocId(userId, update.channel, alertId);
    const ref = this.db.collection(this.cols.notificationDeliveryLedger).doc(ledgerId);
    const retentionDays = Math.min(
      Math.max(Math.floor(update.retentionDays ?? DEFAULT_LEDGER_RETENTION_DAYS), 7),
      365
    );

    const buildRecord = (
      existingData: Record<string, unknown> | undefined,
      nowDate: Date
    ): { ok: true; record: Record<string, unknown> } | { ok: false; reason: string } => {
      const nowIso = nowDate.toISOString();
      if (existingData) {
        if (existingData.userId !== userId || existingData.channel !== update.channel) {
          return { ok: false, reason: 'owner_mismatch' };
        }
        const currentStatus = typeof existingData.status === 'string' ? existingData.status : '';
        if (currentStatus === 'delivered' && update.status !== 'delivered') {
          return { ok: false, reason: 'already_delivered' };
        }
        if (
          currentStatus === 'partial' &&
          update.status !== 'partial' &&
          update.status !== 'delivered'
        ) {
          return { ok: false, reason: 'cannot_regress_partial' };
        }
      }

      const prevAttempts =
        typeof existingData?.attempts === 'number' && Number.isFinite(existingData.attempts)
          ? Math.max(0, Math.floor(existingData.attempts))
          : 0;
      const safeAttempts = Math.max(prevAttempts, Math.max(0, Math.floor(update.attempts)));
      const firstAttemptedAt =
        typeof existingData?.firstAttemptedAt === 'string' && existingData.firstAttemptedAt
          ? existingData.firstAttemptedAt
          : update.attemptedAt;
      const createdAt =
        typeof existingData?.createdAt === 'string' && existingData.createdAt
          ? existingData.createdAt
          : nowIso;
      const allowDeliveredAt = update.status === 'delivered' || update.status === 'partial';
      const deliveredTokenKeys = sanitizeHashedTokenKeys(
        existingData?.deliveredTokenKeys,
        update.deliveredTokenKeys
      );
      const ambiguousTokenKeys = sanitizeHashedTokenKeys(
        existingData?.ambiguousTokenKeys,
        update.ambiguousTokenKeys
      );
      const hasAmbiguous = Boolean(ambiguousTokenKeys && ambiguousTokenKeys.length > 0);
      if (update.status === 'delivered' && hasAmbiguous) {
        return { ok: false, reason: 'unresolved_ambiguous_tokens' };
      }
      const isResolved =
        !UNRESOLVED_LEDGER_STATUSES.has(update.status) && !hasAmbiguous;

      const record: Record<string, unknown> = {
        ledgerId,
        userId,
        alertId,
        jobId: update.jobId.slice(0, 128),
        category: update.category,
        channel: update.channel,
        status: update.status,
        attempts: safeAttempts,
        firstAttemptedAt,
        lastAttemptedAt: update.attemptedAt,
        createdAt,
        updatedAt: nowIso,
      };
      if (update.executionId) {
        record.executionId = redactSensitiveText(update.executionId, 80);
      } else if (typeof existingData?.executionId === 'string') {
        record.executionId = existingData.executionId;
      }
      if (allowDeliveredAt && isValidIsoTimestamp(update.deliveredAt)) {
        record.deliveredAt = update.deliveredAt;
      } else if (
        allowDeliveredAt &&
        typeof existingData?.deliveredAt === 'string' &&
        isValidIsoTimestamp(existingData.deliveredAt)
      ) {
        record.deliveredAt = existingData.deliveredAt;
      }
      if (deliveredTokenKeys) {
        record.deliveredTokenKeys = deliveredTokenKeys;
      }
      if (ambiguousTokenKeys) {
        record.ambiguousTokenKeys = ambiguousTokenKeys;
      }
      if (update.deliveryGuarantee) {
        record.deliveryGuarantee = update.deliveryGuarantee;
      } else if (typeof existingData?.deliveryGuarantee === 'string') {
        record.deliveryGuarantee = existingData.deliveryGuarantee;
      }
      if (update.errorClass) {
        record.errorClass = update.errorClass;
      }
      if (update.errorCode) {
        record.errorCode = redactSensitiveText(update.errorCode, 80);
      }
      // Bounded retention ONLY on resolved records; unresolved/partial/ambiguous never expire automatically
      if (isResolved) {
        record.retentionExpiresAt = new Date(
          nowDate.getTime() + retentionDays * 86_400_000
        ).toISOString();
      }
      return { ok: true, record };
    };

    const runTx = this.assertTransactionalClient();
    return this.withRetry(() =>
      runTx(async (tx) => {
        const nowDate = this.getFenceNowDate();
        if (this.fence) {
          await this.assertFenceInTransaction(tx, nowDate.getTime());
        }
        const snap = await tx.get(ref);
        const outcome = buildRecord(snap.exists ? snap.data() : undefined, nowDate);
        if (!outcome.ok) {
          return { updated: false, ledgerId, reason: outcome.reason };
        }
        tx.set(ref, outcome.record);
        return { updated: true, ledgerId };
      })
    );
  }

  /**
   * Lists a user's persistent ledger entries with deterministic, bounded cursor pagination.
   *
   * Composite Firestore index required in production (do NOT rely on unordered limit queries):
   *   Collection: `notificationDeliveryLedger`
   *   Fields: `userId` (ASC), `ledgerId` (ASC)
   */
  async listNotificationLedgerEntries(
    userId: string,
    maxItems = this.maxLedgerEntriesPerUser
  ): Promise<NotificationLedgerRecord[]> {
    if (!isSafePathId(userId)) return [];
    const safeMax = Math.min(Math.max(Math.floor(maxItems), 1), 5_000);
    const out: NotificationLedgerRecord[] = [];
    let cursor: FirestoreDocSnapshotLike | undefined;

    while (out.length < safeMax) {
      const remaining = safeMax - out.length;
      const take = Math.min(this.ledgerPageSize, remaining);
      let query = this.db
        .collection(this.cols.notificationDeliveryLedger)
        .where('userId', '==', userId)
        .orderBy('ledgerId', 'asc')
        .limit(take);
      if (cursor) {
        query = query.startAfter(cursor);
      }

      const snap = await this.withRetry(() => query.get());
      if (snap.docs.length === 0) break;

      for (const doc of snap.docs) {
        const d = doc.data();
        if (!d || d.userId !== userId || typeof d.alertId !== 'string' || typeof d.channel !== 'string') {
          continue;
        }
        out.push({
          ...(d as unknown as NotificationLedgerRecord),
          ledgerId: doc.id,
        });
      }

      if (snap.docs.length < take) break;
      cursor = snap.docs[snap.docs.length - 1];
    }

    return out;
  }

  /**
   * Deletes expired resolved ledger entries inside atomic Firestore transactions
   * (in BOTH fenced and unfenced modes), querying strictly on `retentionExpiresAt`
   * with deterministic ascending order and bounded cursor pagination so unresolved,
   * ambiguous, missing-expiry, and future records never starve eligible cleanup.
   *
   * Uses the automatic single-field index on `retentionExpiresAt` (no composite index required).
   */
  async cleanupNotificationLedger(
    now?: Date,
    maxDeletes = 100
  ): Promise<{ deletedCount: number; skippedUnresolved: number }> {
    const safeMax = Math.min(Math.max(Math.floor(maxDeletes), 1), 500);
    const hasExplicitNow = now !== undefined;
    const queryNowDate = now ?? this.getFenceNowDate();
    const nowIso = queryNowDate.toISOString();
    const pageSize = Math.min(safeMax, 100);
    const maxPages = Math.max(5, Math.ceil(safeMax / pageSize) * 5);
    const runTx = this.assertTransactionalClient();

    let deletedCount = 0;
    let skippedUnresolved = 0;
    let cursor: FirestoreDocSnapshotLike | undefined;
    let pagesScanned = 0;

    while (deletedCount < safeMax && pagesScanned < maxPages) {
      pagesScanned++;
      let q = this.db
        .collection(this.cols.notificationDeliveryLedger)
        .where('retentionExpiresAt', '>', '')
        .where('retentionExpiresAt', '<=', nowIso)
        .orderBy('retentionExpiresAt', 'asc')
        .limit(pageSize);
      if (cursor) {
        q = q.startAfter(cursor);
      }

      const snap = await this.withRetry(() => q.get());
      if (snap.docs.length === 0) break;

      for (const doc of snap.docs) {
        if (deletedCount >= safeMax) break;
        const d = doc.data() ?? {};
        const status = typeof d.status === 'string' ? (d.status as NotificationDeliveryStatus) : 'pending';
        const ambiguous = Array.isArray(d.ambiguousTokenKeys) ? d.ambiguousTokenKeys : [];
        const expiresAt = typeof d.retentionExpiresAt === 'string' ? d.retentionExpiresAt : '';
        if (UNRESOLVED_LEDGER_STATUSES.has(status) || ambiguous.length > 0 || !expiresAt) {
          skippedUnresolved++;
          continue;
        }
        if (expiresAt >= nowIso) continue;
        const ref = this.db.collection(this.cols.notificationDeliveryLedger).doc(doc.id);
        const outcome = await this.withRetry(() =>
          runTx(async (tx): Promise<'deleted' | 'skipped' | 'missing'> => {
            const txNowDate = this.getFenceNowDate();
            if (this.fence) {
              await this.assertFenceInTransaction(tx, txNowDate.getTime());
            }
            const evalNowIso = hasExplicitNow ? nowIso : txNowDate.toISOString();
            const fresh = await tx.get(ref);
            if (!fresh.exists) return 'missing';
            const fd = fresh.data() ?? {};
            const fs = typeof fd.status === 'string' ? (fd.status as NotificationDeliveryStatus) : 'pending';
            const fAmb = Array.isArray(fd.ambiguousTokenKeys) ? fd.ambiguousTokenKeys : [];
            const fExp = typeof fd.retentionExpiresAt === 'string' ? fd.retentionExpiresAt : '';
            if (UNRESOLVED_LEDGER_STATUSES.has(fs) || fAmb.length > 0 || !fExp || fExp >= evalNowIso) {
              return 'skipped';
            }
            tx.delete(ref);
            return 'deleted';
          })
        );
        if (outcome === 'deleted') deletedCount++;
        else if (outcome === 'skipped') skippedUnresolved++;
      }

      if (snap.docs.length < pageSize) break;
      cursor = snap.docs[snap.docs.length - 1];
    }

    return { deletedCount, skippedUnresolved };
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
    if (!isSafePathId(userId)) return [];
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
      .filter((row) => isSafePathId(row.tokenId) && row.token.length >= 20);
  }

  async deleteStaleFcmTokens(userId: string, tokenIds: string[]): Promise<number> {
    if (!isSafePathId(userId) || tokenIds.length === 0) return 0;
    const uniqueIds = Array.from(new Set(tokenIds.filter((id) => isSafePathId(id))));
    if (uniqueIds.length === 0) return 0;
    const col = this.db
      .collection(this.cols.users)
      .doc(userId)
      .collection(this.cols.fcmTokensSubcollection);

    let deleted = 0;
    for (let i = 0; i < uniqueIds.length; i += FIRESTORE_BATCH_LIMIT) {
      const chunk = uniqueIds.slice(i, i + FIRESTORE_BATCH_LIMIT);
      if (this.fence) {
        const runTx = this.assertTransactionalClient();
        await this.withRetry(() =>
          runTx(async (tx) => {
            await this.assertFenceInTransaction(tx, this.getFenceNowDate().getTime());
            for (const id of chunk) {
              tx.delete(col.doc(id));
            }
          })
        );
      } else {
        await this.withRetry(async () => {
          const batch = this.db.batch();
          for (const id of chunk) {
            batch.delete(col.doc(id));
          }
          await batch.commit();
        });
      }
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
    if (this.fence) {
      const runTx = this.assertTransactionalClient();
      return this.withRetry(() =>
        runTx(async (tx) => {
          const nowDate = this.getFenceNowDate();
          const nowTs = this.timestamps.fromDate(nowDate);
          const nowIso = nowDate.toISOString();
          await this.assertFenceInTransaction(tx, nowDate.getTime());
          const normalized = this.normalizeDeferredEntries(entries, nowIso);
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
        const nowDate = this.fence ? this.getFenceNowDate() : this.timestamps.now().toDate();
        const nowTs = this.timestamps.fromDate(nowDate);
        const nowIso = nowDate.toISOString();
        await this.assertFenceInTransaction(tx, nowDate.getTime());
        const snap = await tx.get(ref);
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
        const nowDate = this.fence ? this.getFenceNowDate() : this.timestamps.now().toDate();
        await this.assertFenceInTransaction(tx, nowDate.getTime());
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
          updatedAt: this.timestamps.fromDate(nowDate),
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
    if (this.fence || typeof this.db.runTransaction === 'function') {
      const runTx = this.assertTransactionalClient();
      const TERMINAL_STATUSES = new Set(['success', 'partial', 'failed', 'cancelled']);
      await this.withRetry(() =>
        runTx(async (tx) => {
          const existing = await tx.get(ref);
          if (existing.exists) {
            const data = existing.data() ?? {};
            const existingOwner = typeof data.lockOwnerId === 'string' ? data.lockOwnerId : undefined;
            const existingToken =
              typeof data.fencingToken === 'number' && Number.isFinite(data.fencingToken)
                ? Math.floor(data.fencingToken)
                : undefined;
            const incomingOwner =
              typeof payload.lockOwnerId === 'string' ? payload.lockOwnerId : this.fence?.ownerId;
            const incomingToken =
              typeof payload.fencingToken === 'number' ? payload.fencingToken : this.fence?.fencingToken;

            // Preserve unique execution-history records: never let another owner/token overwrite an existing execution doc
            if (existingOwner && incomingOwner && existingOwner !== incomingOwner) {
              throw new Error(
                `EXECUTION_CANCELLED: fencing check failed — cannot overwrite summary owned by "${existingOwner}" (attempted by "${incomingOwner}").`
              );
            }
            if (existingOwner && !incomingOwner && this.fence) {
              throw new Error(
                `EXECUTION_CANCELLED: fencing check failed — cannot overwrite summary owned by "${existingOwner}".`
              );
            }
            if (existingToken !== undefined && incomingToken !== undefined && existingToken !== incomingToken) {
              throw new Error(
                `EXECUTION_CANCELLED: fencing check failed — cannot overwrite summary with fencingToken=${existingToken} using token=${incomingToken}.`
              );
            }
            if (
              this.fence &&
              existingOwner &&
              existingOwner !== this.fence.ownerId
            ) {
              throw new Error(
                `EXECUTION_CANCELLED: fencing check failed — fenced worker "${this.fence.ownerId}" cannot modify summary owned by "${existingOwner}".`
              );
            }
            if (
              this.fence &&
              existingToken !== undefined &&
              existingToken !== this.fence.fencingToken
            ) {
              throw new Error(
                `EXECUTION_CANCELLED: fencing check failed — fenced worker token=${this.fence.fencingToken} cannot modify summary token=${existingToken}.`
              );
            }
            const existingStatus = typeof data.status === 'string' ? data.status : '';
            if (TERMINAL_STATUSES.has(existingStatus) && payload.status === 'running') {
              // Never regress a finalized execution summary back to running
              return;
            }
            if (typeof data.startedAt === 'string' && data.startedAt) {
              payload.startedAt = data.startedAt;
            }
          } else if (this.fence) {
            // A fenced worker creating a new summary record must stamp its own ownerId/token if unset
            if (!payload.lockOwnerId) payload.lockOwnerId = this.fence.ownerId.slice(0, 160);
            if (payload.fencingToken === undefined) payload.fencingToken = this.fence.fencingToken;
          }
          tx.set(ref, payload);
        })
      );
      return;
    }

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
    if (this.fence) {
      const runTx = this.assertTransactionalClient();
      await this.withRetry(() =>
        runTx(async (tx) => {
          const nowDate = this.getFenceNowDate();
          await this.assertFenceInTransaction(tx, nowDate.getTime());
          tx.set(ref, {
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
            updatedAt: this.timestamps.fromDate(nowDate),
          });
        })
      );
      return;
    }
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
