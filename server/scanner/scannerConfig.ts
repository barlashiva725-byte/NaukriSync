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
import type {
  DataVerificationStatus,
  EducationLevel,
  JobNotification,
  RecruitmentCategory,
  StudentProfile,
} from '../../src/types';
import type { SourceHealthSnapshot } from './sourceHealth';

export const SCANNER_CONFIG = {
  deploymentStatus: 'CORE_PIPELINE_READY_NOT_DEPLOYED' as const,
  scheduleCron: '0 18 * * *',
  timeZone: 'Asia/Kolkata',
  firestoreCollections: {
    sources: 'sources',
    jobs: 'jobs',
    jobHashes: 'jobHashes',
    scanRuns: 'scanRuns',
    scanAmendments: 'scanAmendments',
    scanOriginalSnapshots: 'scanOriginalSnapshots',
    scanDeferredUrls: 'scanDeferredUrls',
    scanExecutionLocks: 'scanExecutionLocks',
    scanExecutions: 'scanExecutions',
    sourceHealth: 'sourceHealth',
    users: 'users',
    notificationsSubcollection: 'notifications',
    notificationDeliveryLedger: 'notificationDeliveryLedger',
    trackedJobsSubcollection: 'trackedJobs',
    fcmTokensSubcollection: 'fcmTokens',
  },
  automation: {
    schedulerActive: false as const,
    autoPublishAllowed: false as const,
    defaultLockKey: 'daily-discovery',
    defaultLockTtlMs: 600_000, // 10 minutes bounded lease
    defaultTimeoutSettlementMs: 5_000, // bounded grace wait after timeout before deferring lock release
    maxDeferredUrlsPerSource: 200,
    maxDeferredUrlRetries: 3,
    maxTerminalDeferredUrlsPerSource: 50,
    maxTotalRetryElapsedMs: 60_000, // total elapsed retry budget per URL fetch
    maxBackoffMs: 30_000,
    maxRetryAfterMs: 60_000,
    jitterRatio: 0.25,
  },
  http: {
    userAgent: 'NaukriSync-OfficialNoticeChecker/1.0 (+contact-email-required)',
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
 * Official RSS 2.0 feed URLs verified HTTP 200 XML in the 2026-12-22 read-only audit.
 * Do NOT add unverified or third-party feed URLs here.
 */
export const VERIFIED_DEFAULT_FEED_URLS: Readonly<Record<string, string>> = {
  'src-upsc': 'https://www.upsc.gov.in/rss-feed/',
  'src-rbi': 'https://rbi.org.in/notifications_rss.xml',
};

/**
 * Explicitly approved additional EXACT hostnames per source ID.
 * No wildcard subdomains and no arbitrary `.gov.in` / `.nic.in` suffixes are allowed.
 */
export const SOURCE_APPROVED_EXTRA_HOSTNAMES: Readonly<Record<string, readonly string[]>> = {
  // India Post GDS official PDF host discovered in 2026-12-22 audit
  'src-indiapost': ['indiapostgdsonline.cept.gov.in'],
  // Official SBI legacy redirect hostname (canonical URL is sbi.bank.in)
  'src-sbi': ['sbi.co.in'],
  // Official RBI apex host serving notifications_rss.xml (opportunities.rbi.org.in is in officialSources.ts)
  'src-rbi': ['rbi.org.in'],
  // Official KVS redirect target + S3WaaS CDN PDF host (strictly tenant-prefix-locked
  // to /s32d2ca7eedf739ef4c3800713ec482e1a/ inside kvsAdapter; robots.txt 404 on CDN, 200 on kvs.gov.in)
  'src-kvs': ['kvs.gov.in', 'cdnbbsr.s3waas.gov.in'],
  // Official apex aliases for IBPS and DRDO
  'src-ibps': ['ibps.in'],
  'src-drdo': ['drdo.gov.in'],
};

/**
 * Exact approved hostnames for candidate sources validated in the 2026-12-25 audits:
 *   - `cand-barc`, `cand-sci`, `cand-ongc`: promoted operational sources (`expandedSources.ts`).
 *   - `cand-pnb`: promoted as `operational_listing_only` (RBI `.bank.in` migration; PDFs behind `__doPostBack`).
 *   - `cand-sebi`: listing-verified only; detail pages hit `captcha_detected` so retained as candidate.
 * Kept strictly separate from the frozen 36 `OFFICIAL_SOURCES`.
 */
export const PROMOTED_OPERATIONAL_HOSTNAMES: Readonly<Record<string, readonly string[]>> = {
  'cand-barc': ['www.barc.gov.in', 'barc.gov.in'],
  'cand-sebi': ['www.sebi.gov.in', 'sebi.gov.in'],
  'cand-sci': ['www.sci.gov.in', 'sci.gov.in', 'cdnbbsr.s3waas.gov.in'],
  'cand-ongc': ['ongcindia.com', 'www.ongcindia.com'],
  'cand-pnb': ['pnb.bank.in', 'www.pnbindia.in', 'pnbindia.in'],
};

function buildSourceApprovedHostnamesMap(): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, ReadonlySet<string>>();
  for (const src of OFFICIAL_SOURCES) {
    const hosts = new Set<string>();
    for (const rawUrl of [
      src.officialWebsite,
      src.officialRecruitmentPage,
      VERIFIED_DEFAULT_FEED_URLS[src.sourceId],
    ]) {
      if (!rawUrl) continue;
      try {
        hosts.add(new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, ''));
      } catch {
        // Ignore malformed source URL
      }
    }
    for (const extra of SOURCE_APPROVED_EXTRA_HOSTNAMES[src.sourceId] ?? []) {
      const norm = extra.trim().toLowerCase().replace(/\.$/, '');
      if (norm) hosts.add(norm);
    }
    map.set(src.sourceId, hosts);
  }
  for (const [promotedId, hostList] of Object.entries(PROMOTED_OPERATIONAL_HOSTNAMES)) {
    map.set(
      promotedId,
      new Set(hostList.map((h) => h.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))
    );
  }
  return map;
}

export const SOURCE_APPROVED_HOSTNAMES: ReadonlyMap<string, ReadonlySet<string>> =
  buildSourceApprovedHostnamesMap();

/**
 * Exact union of all explicitly approved official hostnames across the 36 curated
 * sources (zero wildcard subdomains, zero suffix matching).
 */
export const ALLOWLISTED_OFFICIAL_HOSTNAMES: ReadonlySet<string> = new Set(
  Array.from(SOURCE_APPROVED_HOSTNAMES.values()).flatMap((set) => Array.from(set))
);

/**
 * Returns the exact set of approved hostnames registered for a specific source ID.
 * Unknown/unregistered source IDs return an empty set (fail closed).
 */
export function getApprovedHostnamesForSource(sourceId: string): ReadonlySet<string> {
  return SOURCE_APPROVED_HOSTNAMES.get(sourceId) ?? new Set<string>();
}

export const MAX_PDF_PAGES_HARD_LIMIT = 40;
export const DEFAULT_SOURCE_PDF_MAX_PAGES = 16;

/**
 * Controlled per-source PDF page extraction caps for long official advertisements.
 * Never unlimited — always bounded by `MAX_PDF_PAGES_HARD_LIMIT`.
 */
export const SOURCE_PDF_MAX_PAGES: Readonly<Record<string, number>> = {
  'src-upsc': 30,
  'src-ssc': 30,
  'src-rrb': 30,
  'src-isro': 20,
  'src-ibps': 25,
  'src-sbi': 25,
  'src-uppsc': 25,
  'src-keralapsc': 20,
  'src-drdo': 24,
  'src-csir': 20,
  'src-icar': 20,
  'src-kvs': 20,
  'cand-barc': 20,
  'cand-sebi': 20,
  'cand-sci': 20,
  'cand-ongc': 20,
};

export function getMaxPdfPagesForSource(sourceId: string): number {
  const configured = SOURCE_PDF_MAX_PAGES[sourceId] ?? DEFAULT_SOURCE_PDF_MAX_PAGES;
  return Math.max(1, Math.min(Math.floor(configured), MAX_PDF_PAGES_HARD_LIMIT));
}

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
  status: 'success' | 'partial' | 'failed' | 'skipped_policy' | 'blocked_access' | 'cancelled';
  noticesChecked: number;
  newNoticesFound: number;
  corrigendaDetected: number;
  duplicatesSkipped: number;
  verifiedCount?: number;
  pendingCount?: number;
  adapterId?: string;
  layoutDrift?: boolean;
  healthIssue?: string;
  warnings?: string[];
  detailPagesFetched?: number;
  deferredDetailUrls?: string[];
  errorMessage?: string;
}

export interface ScanExecutionLock {
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
  expiresAtMs: number;
}

export interface AcquireLockResult {
  acquired: boolean;
  ownerId?: string;
  fencingToken?: number;
  lock?: ScanExecutionLock;
  recoveredExpiredLock?: boolean;
  existingOwnerId?: string;
  existingExpiresAt?: string;
  reason?: 'already_held' | 'error';
}

export interface ReleaseLockResult {
  released: boolean;
  reason?: 'not_found' | 'not_owner' | 'fencing_token_mismatch';
}

export interface ExecutionFenceContext {
  lockKey: string;
  ownerId: string;
  fencingToken: number;
  /** Optional clock provider (used by deterministic fencing tests). */
  nowFn?: () => Date;
}

export type DeferredUrlEntryStatus = 'queued' | 'failed_terminal';

export interface DeferredUrlEntry {
  url: string;
  status: DeferredUrlEntryStatus;
  retryCount: number;
  firstSeenAt: string;
  lastAttemptedAt?: string;
  lastFailedAt?: string;
  lastError?: string;
}

export interface DeferredUrlQueueSaveResult {
  savedCount: number;
  truncatedCount: number;
  terminalCount: number;
}

export interface ExecutionCooldownState {
  lastCompletedAtMs: number;
  lastExecutionId?: string;
}

export type ScanExecutionStatus = 'running' | 'success' | 'partial' | 'failed' | 'cancelled';

export interface ScanExecutionSummaryRecord {
  executionId: string;
  trigger: 'scheduled_http' | 'manual_local' | 'pipeline_direct';
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: ScanExecutionStatus;
  sourcesTotal: number;
  sourcesAttempted: number;
  sourcesSucceeded: number;
  sourcesFailed: number;
  sourcesSkipped: number;
  deferredUrlsCount: number;
  deferredQueueTruncatedCount?: number;
  newJobs: number;
  verifiedJobs: number;
  pendingJobs: number;
  rejectedJobs?: number;
  updatedJobs: number;
  duplicatesSkipped: number;
  usersProcessed?: number;
  alertsCreated?: number;
  ledgerRecordsWritten?: number;
  digestsRecorded?: number;
  digestsSkippedDuplicate?: number;
  fcmDeliveredCount?: number;
  fcmFailedCount?: number;
  fcmSkippedDuplicates?: number;
  retriesTotal: number;
  errorCategories: Record<string, number>;
  lastErrorSummary?: string;
  lockOwnerId?: string;
  fencingToken?: number;
  lockLost?: boolean;
  lockReleaseDeferred?: boolean;
  healthPersistenceFailed?: boolean;
  summaryPersistenceFailed?: boolean;
  deliveryLedgerPersistenceFailed?: boolean;
  deliveryPersistenceFailures?: number;
  schedulerActive: false;
  autoPublishAllowed: false;
}

export type FieldConfidence = 'high' | 'medium' | 'low';

export type FieldUncertainty =
  | 'verified_pattern'
  | 'needs_review'
  | 'ai_unverified'
  | 'incomplete_extraction';

export type FieldExtractionMethod =
  | 'official_feed'
  | 'deterministic_rule'
  | 'gemini_assisted';

export interface FieldEvidence<T> {
  fieldName?: string;
  value: T;
  sourceUrl: string;
  snippet: string;
  pageNumber?: number;
  location?: string;
  confidence: FieldConfidence;
  uncertainty?: FieldUncertainty;
  extractionMethod: FieldExtractionMethod;
}

export type NoticeKind =
  | 'new_notification'
  | 'corrigendum'
  | 'deadline_extension'
  | 'vacancy_revision'
  | 'vacancy_annexure'
  | 'cancellation'
  | 'post_application_notice';

export type DocumentReferenceKind =
  | 'advertisement_number'
  | 'office_memorandum'
  | 'file_number'
  | 'circular_or_policy'
  | 'gazette_or_order'
  | 'unknown_reference';

export interface DocumentReferenceClassification {
  raw: string;
  normalized: string;
  kind: DocumentReferenceKind;
  reason: string;
  snippet: string;
  confidence: FieldConfidence;
}

export interface VacancyBreakdownEntry {
  label: string;
  count: number;
}

export interface VacancyBreakdown {
  declaredTotal?: number;
  categoryWise: VacancyBreakdownEntry[];
  stateWise: VacancyBreakdownEntry[];
  regionWise: VacancyBreakdownEntry[];
  bankWise: VacancyBreakdownEntry[];
  postWise: VacancyBreakdownEntry[];
  isSupplementaryOnly: boolean;
  sourceEvidence: string;
  conflicts: string[];
}

export interface PdfCoverageSummary {
  totalPages: number;
  pagesExtracted: number;
  extractedPageNumbers: number[];
  isComplete: boolean;
  truncated: boolean;
  selectionStrategy?: PdfPageSelectionStrategy;
  tocDetected?: boolean;
  printedPageOffset?: number | null;
  offsetCalibrationReason?: string;
  pageSelectionReasons?: PdfPageSelectionReason[];
}

export type PdfPageSelectionStrategy =
  | 'full_document'
  | 'toc_guided'
  | 'heading_guided'
  | 'priority_explicit'
  | 'balanced_head_tail'
  | 'sequential_tiny_cap';

export interface PdfPageSelectionReason {
  pageNumber: number;
  reason: string;
  section?: string;
}

export type AmendmentType =
  | 'corrigendum'
  | 'revised_advertisement'
  | 'deadline_extension'
  | 'vacancy_revision'
  | 'vacancy_annexure'
  | 'cancellation'
  | 'other_amendment';

export type ParentLinkStatus =
  | 'linked_exact_advt'
  | 'linked_exact_cycle'
  | 'linked_pdf_url'
  | 'ambiguous_multiple_parents'
  | 'unresolved_parent_pending';

export interface AmendmentRecord {
  amendmentId: string;
  sourceId: string;
  contentHash: string;
  amendmentKey: string;
  amendmentType: AmendmentType;
  parentAdvtNumber: string;
  recruitmentCycleId?: string;
  rawRecruitmentCycleId?: string;
  corrigendumIdentifier?: string;
  title: string;
  officialUrl: string;
  officialPdfUrl: string;
  amendmentPublicationDate?: string;
  parentAdvertisementDate?: string;
  previousApplicationStartDate?: string;
  revisedApplicationStartDate?: string;
  previousApplicationEndDate?: string;
  revisedApplicationEndDate?: string;
  previousVacancies?: number;
  revisedVacancies?: number;
  vacancyBreakdown?: VacancyBreakdown;
  otherChangedFields: string[];
  evidencePageNumber?: number;
  evidenceSnippet: string;
  confidence: FieldConfidence;
  uncertainty: FieldUncertainty;
  conflicts: string[];
  linkStatus: ParentLinkStatus;
  matchedJobId?: string;
  candidateParentIds?: string[];
  appliedToParent: boolean;
  discoveredAt: string;
}

export interface OriginalJobSnapshot {
  jobId: string;
  sourceId: string;
  advtNumber: string;
  recruitmentCycleId?: string;
  title: string;
  originalListingTitle?: string;
  applicationStartDate: string;
  applicationEndDate: string;
  vacancies: number | null;
  officialUrl: string;
  officialPdfUrl: string;
  verificationStatus: DataVerificationStatus;
  capturedAt: string;
}

export interface RawFeedItem {
  sourceId: string;
  title: string;
  officialUrl: string;
  officialPdfUrl: string;
  publicationDate?: string;
  summaryText?: string;
  rawContent?: string;
  advtNumberHint?: string;
  recruitmentCycleIdHint?: string;
  structuredPayload?: Partial<JobNotification>;
  extractionSource: 'official_api' | 'rss_feed' | 'permitted_html';
}

export interface ExtractedNoticeCandidate {
  sourceId: string;
  advtNumber: string;
  recruitmentCycleId?: string;
  rawRecruitmentCycleId?: string;
  title: string;
  officialUrl: string;
  officialPdfUrl: string;
  contentHash: string;
  stableIdentityKey?: string;
  isCorrigendum: boolean;
  noticeKind?: NoticeKind;
  amendmentDetails?: Omit<AmendmentRecord, 'amendmentId' | 'linkStatus' | 'matchedJobId' | 'candidateParentIds' | 'appliedToParent' | 'discoveredAt'>;
  verificationStatus: DataVerificationStatus;
  publicationDate?: string;
  extractedJob?: Partial<JobNotification>;
  evidence?: Record<string, FieldEvidence<unknown>>;
  uncertainFields?: string[];
  verificationNotes?: string[];
  usedAiExtraction?: boolean;
  pdfCoverage?: PdfCoverageSummary;
  vacancyBreakdown?: VacancyBreakdown;
  nonRecruitmentReferences?: DocumentReferenceClassification[];
}

export type ReconciliationAction =
  | 'new'
  | 'duplicate'
  | 'corrigendum_deadline_change'
  | 'corrigendum_cancellation'
  | 'corrigendum_update'
  | 'corrigendum_unresolved'
  | 'corrigendum_ambiguous';

export interface ReconciliationResult {
  action: ReconciliationAction;
  matchedJobId?: string;
  candidateParentIds?: string[];
  linkStatus?: ParentLinkStatus;
  reason: string;
  updatedFields?: Partial<JobNotification>;
  conflicts?: string[];
  isIdempotentRepeat?: boolean;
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

export type NotificationDeliveryChannel = 'in_app' | 'push' | 'daily_digest';

export type NotificationFailureClass = 'retryable' | 'permanent';

export type NotificationDeliveryStatus =
  | 'pending'
  | 'dry_run'
  | 'delivered'
  | 'partial'
  | 'failed_retryable'
  | 'failed_permanent'
  | 'skipped_preferences'
  | 'skipped_no_tokens'
  | 'skipped_duplicate'
  | 'skipped_unverified'
  | 'skipped_rate_limited';

export interface NotificationAlertCategoryPreferences {
  match: boolean;
  deadline: boolean;
  corrigendum: boolean;
  status_change: boolean;
}

export interface NotificationChannelPreferences {
  inApp: boolean;
  push: boolean;
  dailyDigest: boolean;
}

/**
 * Canonical backend notification preference model (Major Phase 4.15).
 * Backward-compatible: missing fields resolve to safe defaults without mutating
 * or overwriting existing user profile documents.
 *
 * NOTE: Client-editable UI controls for fields beyond `profile.preferredCategories`
 * require a future UI update and matching `firestore.rules` allowlist change.
 */
export interface UserNotificationPreferenceModel {
  notificationsEnabled: boolean;
  dailyDigestEnabled: boolean;
  preferredRecruitmentCategories?: RecruitmentCategory[];
  preferredLevels?: Array<'Central' | 'State' | 'District'>;
  preferredStates?: string[];
  minQualificationFilter?: Exclude<EducationLevel, ''>;
  includePotentiallyEligible: boolean;
  includeInsufficientInformation: boolean;
  alertCategories: NotificationAlertCategoryPreferences;
  channels: NotificationChannelPreferences;
  maxAlertsPerDay: number;
}

export interface NotificationDeliveryAttemptRecord {
  alertId: string;
  userId: string;
  jobId?: string;
  category?: DailyUserAlert['category'] | 'daily_digest';
  channel: NotificationDeliveryChannel;
  status: NotificationDeliveryStatus;
  attempts: number;
  executionId?: string;
  firstAttemptedAt: string;
  lastAttemptedAt: string;
  deliveredAt?: string;
  deliveredTokenKeys?: string[];
  ambiguousTokenKeys?: string[];
  deliveryGuarantee?: 'at_least_once' | 'dry_run';
  errorClass?: NotificationFailureClass;
  errorCode?: string;
  updatedAt: string;
}

export interface NotificationDeliveryStatusUpdate {
  status: NotificationDeliveryStatus;
  attempts: number;
  attemptedAt: string;
  deliveredAt?: string;
  deliveredTokenKeys?: string[];
  ambiguousTokenKeys?: string[];
  errorClass?: NotificationFailureClass;
  errorCode?: string;
  executionId?: string;
}

export interface NotificationLedgerRecord {
  ledgerId: string;
  userId: string;
  alertId: string;
  jobId: string;
  category: DailyUserAlert['category'] | 'daily_digest';
  channel: NotificationDeliveryChannel;
  status: NotificationDeliveryStatus;
  attempts: number;
  executionId?: string;
  firstAttemptedAt: string;
  lastAttemptedAt: string;
  deliveredAt?: string;
  deliveredTokenKeys?: string[];
  ambiguousTokenKeys?: string[];
  deliveryGuarantee?: 'at_least_once' | 'dry_run';
  errorClass?: NotificationFailureClass;
  errorCode?: string;
  createdAt: string;
  updatedAt: string;
  /** Set strictly on resolved terminal/delivered records; omitted on unresolved/partial/ambiguous records. */
  retentionExpiresAt?: string;
}

export interface NotificationLedgerUpdate extends NotificationDeliveryStatusUpdate {
  jobId: string;
  category: DailyUserAlert['category'] | 'daily_digest';
  channel: NotificationDeliveryChannel;
  deliveryGuarantee?: 'at_least_once' | 'dry_run';
  retentionDays?: number;
}

export interface DailyDigestItem {
  alertId: string;
  jobId: string;
  category: DailyUserAlert['category'];
  priority: DailyUserAlert['priority'];
  title: string;
  officialUrl: string;
  matchClassification?: DailyUserAlert['matchClassification'];
}

export interface DailyDigestSummary {
  digestId: string;
  userId: string;
  date: string;
  generatedAt: string;
  channel: 'daily_digest';
  counts: {
    total: number;
    matches: number;
    deadlines: number;
    corrigenda: number;
    statusChanges: number;
  };
  items: DailyDigestItem[];
  deliveryStatus: 'pending' | 'dry_run' | 'skipped_preferences';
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
  /** Optional Phase 4.15 metadata — omitted or defaulted cleanly for legacy alerts. */
  matchClassification?: 'eligible' | 'potentially_eligible' | 'ineligible' | 'insufficient_information';
  channels?: NotificationDeliveryChannel[];
  deliveryStatus?: NotificationDeliveryStatus;
  deliveryAttempts?: number;
  firstAttemptedAt?: string;
  lastAttemptedAt?: string;
  deliveredAt?: string;
  deliveredTokenKeys?: string[];
  ambiguousTokenKeys?: string[];
  lastDeliveryErrorClass?: NotificationFailureClass;
  lastDeliveryErrorCode?: string;
  updatedAt?: string;
}

export interface RegisteredUserRecord {
  uid: string;
  profile: StudentProfile;
  trackedStages?: Record<string, { stage: string; reminderEnabled: boolean }>;
  existingAlertIds?: Set<string>;
  notificationLedger?: NotificationLedgerRecord[];
  notificationPreferences?: Partial<UserNotificationPreferenceModel>;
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
  listAmendments?(): Promise<AmendmentRecord[]>;
  saveAmendment?(record: AmendmentRecord): Promise<void>;
  listOriginalSnapshots?(): Promise<OriginalJobSnapshot[]>;
  saveOriginalSnapshot?(snapshot: OriginalJobSnapshot): Promise<void>;
  listRegisteredUsers?(): Promise<RegisteredUserRecord[]>;
  saveUserAlerts?(alerts: DailyUserAlert[]): Promise<number>;
  /** Optional transactional delivery-status updater preserving user read/unread state. */
  recordAlertDeliveryStatus?(
    userId: string,
    alertId: string,
    update: NotificationDeliveryStatusUpdate
  ): Promise<{ updated: boolean; reason?: string }>;
  /** Optional server-managed persistent notification ledger independent of `/users/{uid}/notifications`. */
  recordNotificationLedgerStatus?(
    userId: string,
    alertId: string,
    update: NotificationLedgerUpdate
  ): Promise<{ updated: boolean; ledgerId?: string; reason?: string }>;
  listNotificationLedgerEntries?(userId: string, maxItems?: number): Promise<NotificationLedgerRecord[]>;
  cleanupNotificationLedger?(now?: Date, maxDeletes?: number): Promise<{ deletedCount: number; skippedUnresolved: number }>;
  /** Optional FCM token store methods so fenced repositories govern stale-token cleanup. */
  listUserFcmTokens?(userId: string): Promise<Array<{ tokenId: string; token: string }>>;
  deleteStaleFcmTokens?(userId: string, tokenIds: string[]): Promise<number>;
  /** Optional persistent queue for two-hop detail URLs deferred beyond per-run cap. */
  listDeferredDetailUrls?(sourceId: string): Promise<string[]>;
  saveDeferredDetailUrls?(sourceId: string, urls: string[]): Promise<void>;
  /** Optional rich queue metadata APIs supporting retry tracking, terminal states, and atomic updates. */
  listDeferredDetailEntries?(sourceId: string): Promise<DeferredUrlEntry[]>;
  saveDeferredDetailEntries?(sourceId: string, entries: DeferredUrlEntry[]): Promise<DeferredUrlQueueSaveResult>;
  updateDeferredDetailEntries?(
    sourceId: string,
    updater: (existing: DeferredUrlEntry[]) => DeferredUrlEntry[]
  ): Promise<DeferredUrlQueueSaveResult>;
  /** Distributed execution lock preventing overlapping daily scan runs (atomic transactions required). */
  acquireExecutionLock?(lockKey: string, ownerId: string, ttlMs: number, now?: Date): Promise<AcquireLockResult>;
  renewExecutionLock?(
    lockKey: string,
    ownerId: string,
    ttlMs: number,
    now?: Date,
    expectedFencingToken?: number
  ): Promise<boolean>;
  releaseExecutionLock?(
    lockKey: string,
    ownerId: string,
    expectedFencingToken?: number
  ): Promise<ReleaseLockResult>;
  /** Optional persistent cross-instance cooldown state (only recorded on success/partial). */
  getExecutionState?(lockKey: string): Promise<ExecutionCooldownState | null>;
  recordExecutionCompleted?(lockKey: string, completedAtMs: number, executionId: string): Promise<void>;
  /** Optional execution-level scan history summary persistence (zero PII/secrets). */
  saveExecutionSummary?(record: ScanExecutionSummaryRecord): Promise<void>;
  listExecutionSummaries?(limit?: number): Promise<ScanExecutionSummaryRecord[]>;
  /** Optional persisted per-source health state snapshots. */
  getSourceHealth?(sourceId: string): Promise<SourceHealthSnapshot | null>;
  saveSourceHealth?(snapshot: SourceHealthSnapshot): Promise<void>;
  listSourceHealth?(): Promise<SourceHealthSnapshot[]>;
  /** Optional scoped repository wrapper enforcing transactional fencing on every mutating operation. */
  withExecutionFence?(fence: ExecutionFenceContext): ScannerRepository;
}
