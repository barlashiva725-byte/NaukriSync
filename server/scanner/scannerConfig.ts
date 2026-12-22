/**
 * Backend Portal Scanner Configuration & Contracts
 *
 * Deployment note: Running this pipeline on a daily schedule against live Cloud
 * Firestore requires a user-owned Google Cloud / Firebase project with Cloud
 * Billing and IAM enabled (Cloud Functions v2 / Cloud Run + Cloud Scheduler).
 * It is NOT currently deployed against the Starter Tier project.
 *
 * Scheduled target: Daily at 6:00 PM IST (18:00 Asia/Kolkata).
 * Cron expression: `0 18 * * *` with time zone `Asia/Kolkata`.
 *
 * Do NOT import this module from frontend React code.
 */

import { OFFICIAL_SOURCES } from '../../src/data/officialSources';
import type { DataVerificationStatus, JobNotification, StudentProfile } from '../../src/types';

export const SCANNER_CONFIG = {
  deploymentStatus: 'CORE_PIPELINE_READY_NOT_DEPLOYED' as const,
  scheduleCron: '0 18 * * *',
  timeZone: 'Asia/Kolkata',
  firestoreCollections: {
    sources: 'sources',
    jobs: 'jobs',
    jobHashes: 'jobHashes',
    scanRuns: 'scanRuns',
    users: 'users',
    notificationsSubcollection: 'notifications',
    trackedJobsSubcollection: 'trackedJobs',
    fcmTokensSubcollection: 'fcmTokens',
  },
  http: {
    userAgent: 'SarkariPath-OfficialNoticeChecker/1.0 (+contact-email-required)',
    timeoutMs: 15_000,
    maxRetries: 3,
    baseBackoffMs: 2_000,
    minDelayBetweenSameDomainMs: 3_000,
    maxResponseBytes: 5 * 1024 * 1024, // 5 MB cap per response
    maxNoticesPerSource: 40,
  },
  compliance: {
    respectRobotsTxt: true,
    bypassCaptcha: false,
    bypassAuth: false,
    storeRawPdfBinariesInFirestore: false,
    allowAiAutoVerify: false, // AI-assisted extractions can never auto-promote to Verified Official
  },
  notifications: {
    closingSoonDays: 14,
    urgentClosingDays: 7,
  },
} as const;

/**
 * Exact hostname allowlist derived from verified entries in `OFFICIAL_SOURCES`,
 * plus standard Indian government top-level domains (`gov.in`, `nic.in`).
 */
export const ALLOWLISTED_OFFICIAL_HOSTNAMES: ReadonlySet<string> = new Set(
  OFFICIAL_SOURCES.flatMap((src) => {
    const hosts: string[] = [];
    for (const rawUrl of [src.officialWebsite, src.officialRecruitmentPage]) {
      try {
        hosts.push(new URL(rawUrl).hostname.toLowerCase());
      } catch {
        // Ignore malformed source URL
      }
    }
    return hosts;
  })
);

export const PERMITTED_GOV_SUFFIXES = ['.gov.in', '.nic.in'] as const;

export type CollectionMethod =
  | 'Official API'
  | 'RSS Feed'
  | 'Permitted HTML'
  | 'Manual PDF Review';

export interface ScanSourceRecord {
  sourceId: string;
  organizationName: string;
  shortCode?: string;
  officialWebsite: string;
  officialRecruitmentPage: string;
  feedUrl?: string;
  collectionMethod: CollectionMethod;
  active: boolean;
}

export interface ScanRunRecord {
  runId: string;
  sourceId: string;
  startedAt: string;
  completedAt: string;
  status: 'success' | 'partial' | 'failed' | 'skipped_policy' | 'blocked_access';
  noticesChecked: number;
  newNoticesFound: number;
  corrigendaDetected: number;
  duplicatesSkipped: number;
  verifiedCount?: number;
  pendingCount?: number;
  errorMessage?: string;
}

export type FieldConfidence = 'high' | 'medium' | 'low';

export type FieldExtractionMethod =
  | 'official_feed'
  | 'deterministic_rule'
  | 'gemini_assisted';

export interface FieldEvidence<T> {
  value: T;
  sourceUrl: string;
  snippet: string;
  confidence: FieldConfidence;
  extractionMethod: FieldExtractionMethod;
}

export type NoticeKind =
  | 'new_notification'
  | 'corrigendum'
  | 'deadline_extension'
  | 'vacancy_revision'
  | 'cancellation';

export interface RawFeedItem {
  sourceId: string;
  title: string;
  officialUrl: string;
  officialPdfUrl: string;
  publicationDate?: string;
  summaryText?: string;
  rawContent?: string;
  advtNumberHint?: string;
  structuredPayload?: Partial<JobNotification>;
  extractionSource: 'official_api' | 'rss_feed' | 'permitted_html';
}

export interface ExtractedNoticeCandidate {
  sourceId: string;
  advtNumber: string;
  title: string;
  officialUrl: string;
  officialPdfUrl: string;
  contentHash: string;
  isCorrigendum: boolean;
  noticeKind?: NoticeKind;
  verificationStatus: DataVerificationStatus;
  publicationDate?: string;
  extractedJob?: Partial<JobNotification>;
  evidence?: Record<string, FieldEvidence<unknown>>;
  uncertainFields?: string[];
  verificationNotes?: string[];
  usedAiExtraction?: boolean;
}

export type ReconciliationAction =
  | 'new'
  | 'duplicate'
  | 'corrigendum_deadline_change'
  | 'corrigendum_cancellation'
  | 'corrigendum_update';

export interface ReconciliationResult {
  action: ReconciliationAction;
  matchedJobId?: string;
  reason: string;
  updatedFields?: Partial<JobNotification>;
}

export interface JobChangeEvent {
  eventId: string;
  type: 'new_verified_job' | 'deadline_extended' | 'corrigendum' | 'status_cancelled' | 'status_expired';
  jobId: string;
  jobTitle: string;
  shortOrg: string;
  summary: string;
  officialUrl: string;
  date: string;
}

export interface DailyUserAlert {
  id: string;
  userId: string;
  jobId: string;
  category: 'match' | 'deadline' | 'corrigendum' | 'status_change';
  priority: 'high' | 'medium' | 'normal';
  title: string;
  message: string;
  reasons: string[];
  officialUrl: string;
  date: string;
  isDemo: boolean;
  read: boolean;
  createdAt: string;
}

export interface RegisteredUserRecord {
  uid: string;
  profile: StudentProfile;
  trackedStages?: Record<string, { stage: string; reminderEnabled: boolean }>;
  existingAlertIds?: Set<string>;
}

/**
 * Storage-agnostic repository contract.
 * - Use `InMemoryScannerRepository` for unit tests and local dry runs.
 * - Wire a `FirestoreAdminRepository` (Cloud Run / Cloud Functions v2) only after
 *   upgrading the Firebase project out of Starter Tier to enable IAM + Admin SDK.
 */
export interface ScannerRepository {
  listActiveSources?(): Promise<ScanSourceRecord[]>;
  listExistingJobs(): Promise<JobNotification[]>;
  listKnownContentHashes(): Promise<Set<string>>;
  upsertJob(job: JobNotification, contentHash: string): Promise<void>;
  recordScanRun(run: ScanRunRecord): Promise<void>;
  listRegisteredUsers?(): Promise<RegisteredUserRecord[]>;
  saveUserAlerts?(alerts: DailyUserAlert[]): Promise<number>;
}
