/**
 * Backend Portal Scanner Configuration (SCAFFOLD ONLY — NOT DEPLOYED)
 *
 * Scheduled target: Daily at 6:00 PM IST (18:00 Asia/Kolkata).
 * Cron expression: `0 18 * * *` with time zone `Asia/Kolkata`.
 *
 * Do NOT import this module from frontend React code.
 */

export const SCANNER_CONFIG = {
  deploymentStatus: 'NOT_DEPLOYED_SCAFFOLD_ONLY' as const,
  scheduleCron: '0 18 * * *',
  timeZone: 'Asia/Kolkata',
  firestoreCollections: {
    sources: 'sources',
    jobs: 'jobs',
    scanRuns: 'scanRuns',
  },
  http: {
    userAgent: 'SarkariPath-OfficialNoticeChecker/1.0 (+contact-email-required)',
    timeoutMs: 15_000,
    maxRetries: 3,
    baseBackoffMs: 2_000,
    minDelayBetweenSameDomainMs: 3_000,
  },
  compliance: {
    respectRobotsTxt: true,
    bypassCaptcha: false,
    bypassAuth: false,
    storeRawPdfBinariesInFirestore: false,
  },
} as const;

export interface ScanSourceRecord {
  sourceId: string;
  organizationName: string;
  officialWebsite: string;
  officialRecruitmentPage: string;
  collectionMethod: 'Official API' | 'RSS Feed' | 'Permitted HTML' | 'Manual PDF Review';
  active: boolean;
}

export interface ScanRunRecord {
  runId: string;
  sourceId: string;
  startedAt: string;
  completedAt: string;
  status: 'success' | 'partial' | 'failed';
  noticesChecked: number;
  newNoticesFound: number;
  corrigendaDetected: number;
  duplicatesSkipped: number;
  errorMessage?: string;
}

export interface ExtractedNoticeCandidate {
  sourceId: string;
  advtNumber: string;
  title: string;
  officialUrl: string;
  officialPdfUrl: string;
  contentHash: string;
  isCorrigendum: boolean;
  verificationStatus: 'Pending Verification';
}
