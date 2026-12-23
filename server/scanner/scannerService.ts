/**
 * Automated Indian Government Recruitment Discovery & Reconciliation Pipeline
 *
 * Core orchestration module (storage-agnostic, zero `firebase-admin` imports):
 *   1. Validates every source URL and every redirect target against the official
 *      Indian government domain allowlist (blocks private/loopback/metadata IPs).
 *   2. Checks `robots.txt` per domain and enforces per-domain rate limiting.
 *   3. Fetches permitted feeds (Official JSON API, RSS/Atom, permitted HTML).
 *      Stops cleanly on CAPTCHAs or login walls — never attempts bypass.
 *   4. Extracts structured recruitment fields with field-level source evidence
 *      (optional server-side Gemini fallback never auto-verifies AI guesses).
 *   5. Deduplicates via SHA-256 content hash + catalog similarity matching and
 *      reconciles corrigenda, deadline extensions, and cancellation notices.
 *   6. Promotes only deterministically complete official notices to
 *      `Verified Official Notification`; keeps uncertain/AI-assisted records in
 *      `Pending Verification` (`isPublished: false`).
 *   7. Runs daily expiration sweep and generates deduplicated personalized alerts.
 *
 * Deployment note: Running this on a schedule against live Firestore requires a
 * user-owned Google Cloud / Firebase project with Cloud Billing and IAM enabled
 * (see `server/scanner/DEPLOYMENT.md`).
 */

import { createHash } from 'node:crypto';
import { getTodayIST } from '../../src/utils/eligibility';
import { createEmptyJobDraft, slugifyJobId } from '../../src/utils/jobValidation';
import type { JobNotification, RecruitmentCategory } from '../../src/types';
import {
  DomainRateLimiter,
  detectAccessChallenge,
  isAllowedOfficialUrl,
  isPathAllowedByRobots,
  parseRobotsTxt,
  type RobotsRules,
} from './compliance';
import {
  createConcurrencyLimiter,
  extractStructuredNotice,
  extractWithGeminiIfConfigured,
} from './extractor';
import { resolveSourceAdapter, type AdapterExecutionContext } from './adapters';
import { generateDailyUserAlerts, type AlertGenerationStats } from './matchingService';
import { fetchAndExtractOfficialPdf } from './pdfExtractor';
import {
  SCANNER_CONFIG,
  getApprovedHostnamesForSource,
  type DailyUserAlert,
  type ExtractedNoticeCandidate,
  type JobChangeEvent,
  type RawFeedItem,
  type RegisteredUserRecord,
  type ScannerRepository,
  type ScanRunRecord,
  type ScanSourceRecord,
} from './scannerConfig';
import {
  reconcileCandidateWithExisting,
  sweepExpiredJobs,
  verifyCandidateEvidence,
} from './verifier';

export function computeNoticeHash(input: {
  sourceId: string;
  advtNumber: string;
  title: string;
  officialUrl: string;
}): string {
  const normalized = [
    input.sourceId.trim().toLowerCase(),
    input.advtNumber.trim().toLowerCase(),
    input.title.trim().toLowerCase().replace(/\s+/g, ' '),
    input.officialUrl.trim().toLowerCase(),
  ].join('|');
  return createHash('sha256').update(normalized).digest('hex');
}

export function detectCorrigendum(title: string): boolean {
  return /\b(corrigendum|addendum|amendment|extended|extension|revised|cancellation|cancelled)\b/i.test(
    title
  );
}

const MAX_REDIRECTS = 3;

export interface FetchWithRetryOptions {
  maxResponseBytes?: number;
  baseBackoffMs?: number;
  /** Optional strict per-source exact hostname allowlist. */
  allowedHostnames?: ReadonlySet<string>;
  /** Optional compliance hook (robots.txt + per-destination-host rate limit) invoked before each request and redirect hop. */
  beforeRequest?: (url: string) => Promise<{ allowed: boolean; reason?: string }>;
}

async function fetchAndReadWithTimeout<T>(
  url: string,
  fetchFn: typeof fetch,
  readBody: (response: Response) => Promise<T>,
  options?: FetchWithRetryOptions
): Promise<{ response: Response; body: T }> {
  const allowedHosts = options?.allowedHostnames;
  if (!isAllowedOfficialUrl(url, allowedHosts)) {
    throw new Error(`Blocked non-official or unsafe URL: ${url}`);
  }

  const maxBytes = options?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
  const baseBackoffMs = options?.baseBackoffMs ?? SCANNER_CONFIG.http.baseBackoffMs;
  let lastError: unknown;

  for (let attempt = 0; attempt <= SCANNER_CONFIG.http.maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${SCANNER_CONFIG.http.timeoutMs}ms`)), SCANNER_CONFIG.http.timeoutMs);
    try {
      let currentUrl = url;
      let response: Response | null = null;
      let redirectedTooMany = false;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!isAllowedOfficialUrl(currentUrl, allowedHosts)) {
          throw new Error(`Blocked unsafe redirect target: ${currentUrl}`);
        }
        if (options?.beforeRequest) {
          const prep = await options.beforeRequest(currentUrl);
          if (!prep.allowed) {
            throw new Error(`Blocked by policy: ${prep.reason || currentUrl}`);
          }
        }
        const contactEmail = process.env.SCANNER_CONTACT_EMAIL?.trim();
        const userAgent = contactEmail
          ? `SarkariPath-OfficialNoticeChecker/1.0 (+mailto:${contactEmail})`
          : SCANNER_CONFIG.http.userAgent;
        response = await fetchFn(currentUrl, {
          signal: controller.signal,
          redirect: 'manual',
          headers: {
            'User-Agent': userAgent,
            Accept: 'application/json, application/rss+xml, application/xml, text/html;q=0.9',
          },
        });

        // Re-validate final URL even if a mock fetch followed redirects internally
        if (response.url && !isAllowedOfficialUrl(response.url, allowedHosts)) {
          throw new Error(`Blocked unsafe resolved response URL: ${response.url}`);
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) break;
          if (hop === MAX_REDIRECTS) {
            redirectedTooMany = true;
            break;
          }
          const nextUrl = new URL(location, currentUrl).toString();
          if (!isAllowedOfficialUrl(nextUrl, allowedHosts)) {
            throw new Error(`Blocked redirect to non-official domain: ${nextUrl}`);
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
      }

      if (redirectedTooMany) {
        throw new Error(`Blocked redirect loop (non-retryable): too many redirects (>${MAX_REDIRECTS}) for ${url}`);
      }

      if (!response) {
        throw new Error(`No response received for ${url}`);
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const len = Number(contentLengthHeader);
        if (Number.isFinite(len) && len > maxBytes) {
          throw new Error(`Response exceeded maxResponseBytes (${len} > ${maxBytes}) for ${url}`);
        }
      }

      if (response.ok || response.status === 401 || response.status === 403 || response.status === 404) {
        // Read response body while the AbortController timer is STILL active!
        const body = await readBody(response);
        return { response, body };
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new Error(`HTTP ${response.status} (non-retryable) for ${url}`);
      }
      lastError = new Error(`HTTP ${response.status} for ${url}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.startsWith('Blocked ') || msg.includes('non-retryable') || msg.includes('maxResponseBytes')) {
        throw err;
      }
      lastError = err;
    } finally {
      clearTimeout(timer);
    }

    if (attempt < SCANNER_CONFIG.http.maxRetries) {
      const delay = baseBackoffMs * 2 ** attempt;
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Portal fetch failed after retries.');
}

export async function fetchWithRetry(
  url: string,
  fetchFn: typeof fetch = fetch,
  options?: FetchWithRetryOptions
): Promise<Response> {
  const { response } = await fetchAndReadWithTimeout(url, fetchFn, async (res) => res, options);
  return response;
}

async function readResponseTextCapped(response: Response, maxBytes: number): Promise<string> {
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Response body exceeded ${maxBytes} bytes.`);
  }
  return text;
}

function mergeVerificationNotes(existingNote: string, incomingNote: string, maxLen = 1000): string {
  const incoming = incomingNote.trim();
  const existing = existingNote.trim();
  if (!incoming) return existing.slice(-maxLen);
  if (!existing) return incoming.slice(0, maxLen);
  const sep = ' | ';
  const combined = `${existing}${sep}${incoming}`;
  if (combined.length <= maxLen) return combined;
  // Always preserve the NEWEST corrigendum note!
  if (incoming.length >= maxLen) return incoming.slice(0, maxLen);
  const keepExistingLen = Math.max(0, maxLen - incoming.length - sep.length - 1);
  if (keepExistingLen <= 0) return incoming.slice(0, maxLen);
  return `…${existing.slice(-keepExistingLen)}${sep}${incoming}`;
}

/**
 * Legacy dry-run helper preserved for existing unit tests (`scripts/test-eligibility.ts`).
 */
export async function dryRunScanSource(
  source: ScanSourceRecord,
  existingHashes: Set<string>,
  candidates: Array<{
    advtNumber: string;
    title: string;
    officialUrl: string;
    officialPdfUrl: string;
  }>
): Promise<{ accepted: ExtractedNoticeCandidate[]; run: ScanRunRecord }> {
  const startedAt = new Date().toISOString();
  const accepted: ExtractedNoticeCandidate[] = [];
  let duplicatesSkipped = 0;
  let corrigendaDetected = 0;

  for (const item of candidates) {
    const contentHash = computeNoticeHash({
      sourceId: source.sourceId,
      advtNumber: item.advtNumber,
      title: item.title,
      officialUrl: item.officialUrl,
    });
    if (existingHashes.has(contentHash)) {
      duplicatesSkipped++;
      continue;
    }
    const isCorrigendum = detectCorrigendum(item.title);
    if (isCorrigendum) corrigendaDetected++;

    accepted.push({
      sourceId: source.sourceId,
      advtNumber: item.advtNumber,
      title: item.title,
      officialUrl: item.officialUrl,
      officialPdfUrl: item.officialPdfUrl,
      contentHash,
      isCorrigendum,
      verificationStatus: 'Pending Verification',
    });
  }

  return {
    accepted,
    run: {
      runId: `dryrun-${source.sourceId}-${Date.now()}`,
      sourceId: source.sourceId,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'success',
      noticesChecked: candidates.length,
      newNoticesFound: accepted.length,
      corrigendaDetected,
      duplicatesSkipped,
    },
  };
}

/**
 * In-memory `ScannerRepository` implementation for deterministic tests and local dry runs.
 */
export class InMemoryScannerRepository implements ScannerRepository {
  public readonly jobs = new Map<string, JobNotification>();
  public readonly hashes = new Set<string>();
  public readonly scanRuns: ScanRunRecord[] = [];
  public readonly users: RegisteredUserRecord[];
  public readonly savedAlerts = new Map<string, DailyUserAlert>();

  constructor(seed?: {
    jobs?: JobNotification[];
    hashes?: string[];
    users?: RegisteredUserRecord[];
  }) {
    for (const job of seed?.jobs ?? []) {
      this.jobs.set(job.id, job);
    }
    for (const hash of seed?.hashes ?? []) {
      this.hashes.add(hash);
    }
    this.users = (seed?.users ?? []).map((u) => ({
      ...u,
      existingAlertIds: new Set(u.existingAlertIds ?? []),
    }));
  }

  async listExistingJobs(): Promise<JobNotification[]> {
    return Array.from(this.jobs.values());
  }

  async listKnownContentHashes(): Promise<Set<string>> {
    return new Set(this.hashes);
  }

  async upsertJob(job: JobNotification, contentHash: string): Promise<void> {
    this.jobs.set(job.id, job);
    if (contentHash) {
      this.hashes.add(contentHash);
    }
  }

  async recordScanRun(run: ScanRunRecord): Promise<void> {
    this.scanRuns.push(run);
  }

  async listRegisteredUsers(): Promise<RegisteredUserRecord[]> {
    return this.users;
  }

  async saveUserAlertsWithCreated(
    alerts: DailyUserAlert[]
  ): Promise<{ savedCount: number; createdAlerts: DailyUserAlert[] }> {
    const createdAlerts: DailyUserAlert[] = [];
    const usersById = new Map(this.users.map((u) => [u.uid, u]));
    for (const alert of alerts) {
      if (this.savedAlerts.has(alert.id)) continue;
      this.savedAlerts.set(alert.id, alert);
      const user = usersById.get(alert.userId);
      if (user) {
        if (!user.existingAlertIds) user.existingAlertIds = new Set();
        user.existingAlertIds.add(alert.id);
      }
      createdAlerts.push(alert);
    }
    return { savedCount: createdAlerts.length, createdAlerts };
  }

  async saveUserAlerts(alerts: DailyUserAlert[]): Promise<number> {
    const { savedCount } = await this.saveUserAlertsWithCreated(alerts);
    return savedCount;
  }
}

function inferRecruitmentCategory(source: ScanSourceRecord): RecruitmentCategory {
  const text = `${source.sourceId} ${source.shortCode ?? ''} ${source.organizationName}`.toLowerCase();
  if (text.includes('upsc')) return 'UPSC';
  if (text.includes('ssc')) return 'SSC';
  if (text.includes('rrb') || text.includes('railway')) return 'Indian Railways';
  if (text.includes('ibps') || text.includes('sbi') || text.includes('rbi') || text.includes('bank')) return 'Banking';
  if (text.includes('isro')) return 'ISRO';
  if (text.includes('drdo')) return 'DRDO';
  if (text.includes('army')) return 'Indian Army';
  if (text.includes('navy')) return 'Indian Navy';
  if (text.includes('air force') || text.includes('afcat')) return 'Indian Air Force';
  if (text.includes('coast guard')) return 'Indian Coast Guard';
  if (text.includes('police')) return 'Police and Uniformed Services';
  if (text.includes('aiims') || text.includes('health')) return 'Government Hospitals and Health Departments';
  if (text.includes('psc')) return 'State Public Service Commissions';
  if (text.includes('court')) return 'Courts and Judicial Recruitment';
  if (text.includes('university') || text.includes('ugc')) return 'Government Universities and Colleges';
  if (text.includes('psu') || text.includes('ntpc') || text.includes('ongc') || text.includes('bhel')) return 'Public Sector Undertakings';
  return 'Central Government';
}

function materializeJobRecord(
  candidate: ExtractedNoticeCandidate,
  source: ScanSourceRecord,
  decision: { verificationStatus: JobNotification['verificationStatus']; isPublished: boolean; reasons: string[] },
  now: Date
): JobNotification {
  const today = getTodayIST(now);
  const draft = createEmptyJobDraft();
  const ext = candidate.extractedJob ?? {};
  const generatedId =
    ext.id && /^[a-zA-Z0-9_-]{3,100}$/.test(ext.id)
      ? ext.id
      : slugifyJobId(source.shortCode || source.sourceId, candidate.advtNumber || candidate.title, candidate.publicationDate || today);

  const evidenceKeys = Object.keys(candidate.evidence ?? {});
  const evidenceSummary =
    evidenceKeys.length > 0 ? `Evidence fields captured: ${evidenceKeys.join(', ')}.` : 'Minimal metadata captured.';

  const recruitmentStatus: JobNotification['recruitmentStatus'] =
    decision.verificationStatus === 'Cancelled'
      ? 'Cancelled'
      : decision.verificationStatus === 'Expired'
      ? 'Closed'
      : ext.applicationStartDate && ext.applicationStartDate > today
      ? 'Upcoming'
      : 'Active';

  return {
    ...draft,
    ...ext,
    id: generatedId,
    title: candidate.title.slice(0, 220),
    organization: ext.organization || source.organizationName,
    shortOrg: ext.shortOrg || source.shortCode || source.organizationName.slice(0, 18),
    recruitmentCategory: ext.recruitmentCategory || inferRecruitmentCategory(source),
    advtNumber: candidate.advtNumber,
    notificationDate: ext.notificationDate || candidate.publicationDate || today,
    publicationDate: candidate.publicationDate || ext.publicationDate || today,
    applicationStartDate: ext.applicationStartDate || candidate.publicationDate || today,
    applicationEndDate: ext.applicationEndDate || '',
    ageCutoffDate: ext.ageCutoffDate || ext.applicationEndDate || today,
    minAge: ext.minAge ?? null,
    maxAgeGeneral: ext.maxAgeGeneral ?? null,
    officialUrl: candidate.officialUrl.slice(0, 500),
    officialPdfUrl: candidate.officialPdfUrl.slice(0, 500),
    applicationUrl: (ext.applicationUrl || candidate.officialUrl).slice(0, 500),
    sourceId: source.sourceId.slice(0, 100),
    portalSourceName: (source.shortCode || source.organizationName).slice(0, 120),
    lastVerifiedDate: decision.verificationStatus === 'Verified Official Notification' ? today : '',
    verificationStatus: decision.verificationStatus,
    recruitmentStatus,
    isPublished: decision.isPublished,
    verificationNotes: `${decision.reasons.join(' ')} ${evidenceSummary}`.trim().slice(0, 1000),
    verifiedByUid:
      decision.verificationStatus === 'Verified Official Notification'
        ? 'system-automated-scanner'
        : '',
    verifiedByEmail:
      decision.verificationStatus === 'Verified Official Notification'
        ? 'automated-scanner@system'
        : '',
    verificationHistory: [
      {
        status: decision.verificationStatus,
        action:
          decision.verificationStatus === 'Verified Official Notification'
            ? 'verified'
            : decision.verificationStatus === 'Cancelled'
            ? 'cancelled'
            : decision.verificationStatus === 'Expired'
            ? 'expired'
            : 'flagged_pending',
        note: (decision.reasons[0] || 'Processed by automated official notice pipeline.').slice(0, 300),
        byUid: 'system-automated-scanner',
        byEmail: 'automated-scanner@system',
        at: now.toISOString(),
      },
    ],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

export interface PdfPipelineStats {
  attempted: number;
  extracted: number;
  scannedOrEmpty: number;
  failed: number;
}

export interface PipelineOptions {
  fetchFn?: typeof fetch;
  enableGeminiExtraction?: boolean;
  enablePdfExtraction?: boolean;
  respectRobotsTxt?: boolean;
  minDelayBetweenSameDomainMs?: number;
  baseBackoffMs?: number;
  now?: Date;
  maxDetailPagesPerRun?: number;
  geminiMaxConcurrent?: number;
  onAlertsSaved?: (createdAlerts: DailyUserAlert[], summary: PipelineSummary) => Promise<void> | void;
}

export interface PipelineSummary {
  startedAt: string;
  completedAt: string;
  runs: ScanRunRecord[];
  newJobs: number;
  verifiedJobs: number;
  pendingJobs: number;
  updatedJobs: number;
  duplicatesSkipped: number;
  blockedSources: string[];
  expiredCount: number;
  events: JobChangeEvent[];
  alertsCreated: number;
  alertStats: AlertGenerationStats;
  pdfStats: PdfPipelineStats;
}

interface RobotsCheckResult {
  state: 'rules' | 'missing' | 'unavailable';
  rules: RobotsRules | null;
  reason?: string;
}

async function fetchRobotsForOrigin(
  targetUrl: string,
  fetchFn: typeof fetch,
  allowedHostnames: ReadonlySet<string>,
  baseBackoffMs?: number
): Promise<RobotsCheckResult> {
  try {
    const parsed = new URL(targetUrl);
    const robotsUrl = `${parsed.protocol}//${parsed.host}/robots.txt`;
    if (!isAllowedOfficialUrl(robotsUrl, allowedHostnames)) {
      return {
        state: 'unavailable',
        rules: null,
        reason: `robots.txt host not approved for source: ${robotsUrl}`,
      };
    }
    const { response, body } = await fetchAndReadWithTimeout(
      robotsUrl,
      fetchFn,
      (res) => readResponseTextCapped(res, 256 * 1024),
      {
        maxResponseBytes: 256 * 1024,
        baseBackoffMs,
        allowedHostnames,
      }
    );
    // Explicitly no robots.txt published
    if (response.status === 404 || response.status === 410) {
      return { state: 'missing', rules: null };
    }
    // Fail closed on 401/403 or any non-2xx status
    if (!response.ok) {
      return {
        state: 'unavailable',
        rules: null,
        reason: `robots.txt check returned HTTP ${response.status} for ${parsed.hostname}; refusing to crawl until retry succeeds.`,
      };
    }
    return {
      state: 'rules',
      rules: parseRobotsTxt(body),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown error';
    return {
      state: 'unavailable',
      rules: null,
      reason: `robots.txt unavailable for ${targetUrl} (${msg.slice(0, 140)}); refusing to crawl until retry succeeds.`,
    };
  }
}

/**
 * Runs a full automated discovery, verification, deduplication, corrigendum
 * reconciliation, expiration sweep, and personalized daily alert cycle.
 */
export async function runDiscoveryPipeline(
  sources: ScanSourceRecord[],
  repository: ScannerRepository,
  options: PipelineOptions = {}
): Promise<PipelineSummary> {
  const now = options.now ?? new Date();
  const today = getTodayIST(now);
  const startedAt = now.toISOString();
  const fetchFn = options.fetchFn ?? fetch;
  const enablePdfExtraction = options.enablePdfExtraction ?? true;
  const respectRobots = options.respectRobotsTxt ?? SCANNER_CONFIG.compliance.respectRobotsTxt;
  const rateLimiter = new DomainRateLimiter(
    options.minDelayBetweenSameDomainMs ?? SCANNER_CONFIG.http.minDelayBetweenSameDomainMs
  );
  const robotsCache = new Map<string, RobotsCheckResult>();
  const geminiLimiter = createConcurrencyLimiter(options.geminiMaxConcurrent ?? 2);
  const maxDetailPagesPerRun = options.maxDetailPagesPerRun ?? 8;

  const createAdapterContext = (allowedHostnames: ReadonlySet<string>): AdapterExecutionContext => {
    const checkRobotsAndRateLimit = async (
      url: string,
      applyDelay = true
    ): Promise<{ allowed: boolean; reason?: string; crawlDelayMs: number | null }> => {
      if (!isAllowedOfficialUrl(url, allowedHostnames)) {
        return {
          allowed: false,
          reason: `URL rejected by exact per-source domain allowlist: ${url}`,
          crawlDelayMs: null,
        };
      }
      let crawlDelayMs: number | null = null;
      if (respectRobots) {
        const parsed = new URL(url);
        const hostKey = parsed.hostname.toLowerCase();
        if (!robotsCache.has(hostKey)) {
          robotsCache.set(
            hostKey,
            await fetchRobotsForOrigin(url, fetchFn, allowedHostnames, options.baseBackoffMs)
          );
        }
        const robotsResult = robotsCache.get(hostKey)!;
        if (robotsResult.state === 'unavailable') {
          return {
            allowed: false,
            reason: robotsResult.reason || `robots.txt unavailable for ${hostKey}; refusing to crawl.`,
            crawlDelayMs: null,
          };
        }
        if (robotsResult.state === 'rules' && robotsResult.rules) {
          crawlDelayMs = robotsResult.rules.crawlDelayMs;
          const pathAndQuery = `${parsed.pathname}${parsed.search}`;
          if (!isPathAllowedByRobots(pathAndQuery, robotsResult.rules)) {
            return {
              allowed: false,
              reason: `Blocked by robots.txt rule for ${pathAndQuery}`,
              crawlDelayMs,
            };
          }
        }
      }
      if (applyDelay) {
        await rateLimiter.waitForDomain(url, crawlDelayMs);
      }
      return { allowed: true, crawlDelayMs };
    };

    return {
      allowedHostnames,
      maxDetailPagesPerRun,
      maxNoticesPerSource: SCANNER_CONFIG.http.maxNoticesPerSource,
      prepareRequest: (url: string) => checkRobotsAndRateLimit(url, false),
      fetchText: async (url: string, fetchOpts?: { maxResponseBytes?: number }) => {
        const maxBytes = fetchOpts?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
        const { response, body } = await fetchAndReadWithTimeout(
          url,
          fetchFn,
          (res) => readResponseTextCapped(res, maxBytes),
          {
            maxResponseBytes: maxBytes,
            baseBackoffMs: options.baseBackoffMs,
            allowedHostnames,
            // Enforces robots.txt & per-destination-host rate limit on EVERY hop and retry attempt
            beforeRequest: (hopUrl) => checkRobotsAndRateLimit(hopUrl, true),
          }
        );
        return {
          status: response.status,
          url: response.url || url,
          contentType: response.headers.get('content-type') || '',
          body,
          blockedReason: detectAccessChallenge(body, response.status),
        };
      },
    };
  };

  const existingJobs = await repository.listExistingJobs();
  const jobsById = new Map(existingJobs.map((j) => [j.id, j]));
  const knownHashes = await repository.listKnownContentHashes();

  const runs: ScanRunRecord[] = [];
  const events: JobChangeEvent[] = [];
  const blockedSources: string[] = [];
  const pdfStats: PdfPipelineStats = {
    attempted: 0,
    extracted: 0,
    scannedOrEmpty: 0,
    failed: 0,
  };
  let newJobs = 0;
  let verifiedJobs = 0;
  let pendingJobs = 0;
  let updatedJobs = 0;
  let duplicatesSkipped = 0;

  for (const source of sources) {
    const runStartedAt = new Date().toISOString();
    const runId = `scan-${source.sourceId}-${Date.now().toString(36)}`;
    let resolvedAdapterId: string | undefined;

    if (!source.active || source.collectionMethod === 'Manual PDF Review') {
      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: 'skipped_policy',
        noticesChecked: 0,
        newNoticesFound: 0,
        corrigendaDetected: 0,
        duplicatesSkipped: 0,
        errorMessage: !source.active
          ? 'Source is inactive.'
          : 'Source marked Manual PDF Review; skipped by automated fetcher.',
      };
      await repository.recordScanRun(run);
      runs.push(run);
      continue;
    }

    const allowedHosts = getApprovedHostnamesForSource(source.sourceId);
    const targetUrl = source.feedUrl || source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl, allowedHosts)) {
      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: 'skipped_policy',
        noticesChecked: 0,
        newNoticesFound: 0,
        corrigendaDetected: 0,
        duplicatesSkipped: 0,
        errorMessage: `Source URL rejected by exact per-source domain allowlist: ${targetUrl}`,
      };
      await repository.recordScanRun(run);
      runs.push(run);
      continue;
    }

    try {
      const adapter = resolveSourceAdapter(source);
      resolvedAdapterId = adapter.adapterId;
      const adapterCtx = createAdapterContext(allowedHosts);
      const discovery = await adapter.discover(source, adapterCtx);

      if (discovery.policySkippedReason) {
        const run: ScanRunRecord = {
          runId,
          sourceId: source.sourceId,
          adapterId: discovery.adapterId,
          startedAt: runStartedAt,
          completedAt: new Date().toISOString(),
          status: 'skipped_policy',
          noticesChecked: 0,
          newNoticesFound: 0,
          corrigendaDetected: 0,
          duplicatesSkipped: 0,
          detailPagesFetched: discovery.detailPagesFetched,
          warnings: discovery.warnings.length > 0 ? discovery.warnings : undefined,
          errorMessage: discovery.policySkippedReason,
        };
        await repository.recordScanRun(run);
        runs.push(run);
        continue;
      }

      if (discovery.blockedReason) {
        blockedSources.push(source.sourceId);
        const run: ScanRunRecord = {
          runId,
          sourceId: source.sourceId,
          adapterId: discovery.adapterId,
          startedAt: runStartedAt,
          completedAt: new Date().toISOString(),
          status: 'blocked_access',
          noticesChecked: 0,
          newNoticesFound: 0,
          corrigendaDetected: 0,
          duplicatesSkipped: 0,
          detailPagesFetched: discovery.detailPagesFetched,
          warnings: discovery.warnings.length > 0 ? discovery.warnings : undefined,
          errorMessage: `Stopped cleanly due to ${discovery.blockedReason} (no bypass attempted).`,
        };
        await repository.recordScanRun(run);
        runs.push(run);
        continue;
      }

      if (discovery.httpErrorStatus) {
        const run: ScanRunRecord = {
          runId,
          sourceId: source.sourceId,
          adapterId: discovery.adapterId,
          startedAt: runStartedAt,
          completedAt: new Date().toISOString(),
          status: 'failed',
          noticesChecked: 0,
          newNoticesFound: 0,
          corrigendaDetected: 0,
          duplicatesSkipped: 0,
          healthIssue: discovery.healthIssue ?? 'http_error',
          detailPagesFetched: discovery.detailPagesFetched,
          warnings: discovery.warnings.length > 0 ? discovery.warnings : undefined,
          errorMessage: `Portal returned HTTP ${discovery.httpErrorStatus}.`,
        };
        await repository.recordScanRun(run);
        runs.push(run);
        continue;
      }

      const rawItems: RawFeedItem[] = discovery.items;
      const runWarnings: string[] = [...discovery.warnings];
      let srcNew = 0;
      let srcCorr = 0;
      let srcDup = 0;
      let srcVerified = 0;
      let srcPending = 0;

      for (const rawItem of rawItems) {
        let extraction = extractStructuredNotice(rawItem, source);
        let pdfNote = '';

        // Download & extract official notification PDF when critical fields are still missing.
        // Always enforces exact per-source allowlist, robots.txt, and per-destination-host rate limit on every hop.
        if (
          enablePdfExtraction &&
          rawItem.officialPdfUrl &&
          extraction.uncertainFields.some((f) =>
            ['advtNumber', 'applicationEndDate', 'minEducation', 'ageLimit', 'vacancies'].includes(f)
          )
        ) {
          pdfStats.attempted++;
          const pdfResult = await fetchAndExtractOfficialPdf(rawItem.officialPdfUrl, fetchFn, {
            allowedHostnames: allowedHosts,
            beforeRequest: async (pdfHopUrl) => {
              if (!isAllowedOfficialUrl(pdfHopUrl, allowedHosts)) {
                return { allowed: false, reason: `PDF URL rejected by exact per-source allowlist: ${pdfHopUrl}` };
              }
              let crawlDelayMs: number | null = null;
              if (respectRobots) {
                const parsed = new URL(pdfHopUrl);
                const hostKey = parsed.hostname.toLowerCase();
                if (!robotsCache.has(hostKey)) {
                  robotsCache.set(
                    hostKey,
                    await fetchRobotsForOrigin(pdfHopUrl, fetchFn, allowedHosts, options.baseBackoffMs)
                  );
                }
                const robotsResult = robotsCache.get(hostKey)!;
                if (robotsResult.state === 'unavailable') {
                  return {
                    allowed: false,
                    reason: robotsResult.reason || `robots.txt unavailable for PDF host ${hostKey}.`,
                  };
                }
                if (robotsResult.state === 'rules' && robotsResult.rules) {
                  crawlDelayMs = robotsResult.rules.crawlDelayMs;
                  const pathAndQuery = `${parsed.pathname}${parsed.search}`;
                  if (!isPathAllowedByRobots(pathAndQuery, robotsResult.rules)) {
                    return {
                      allowed: false,
                      reason: `PDF blocked by robots.txt rule for ${pathAndQuery}`,
                    };
                  }
                }
              }
              await rateLimiter.waitForDomain(pdfHopUrl, crawlDelayMs);
              return { allowed: true };
            },
          });
          if (pdfResult.status === 'extracted' && pdfResult.text) {
            pdfStats.extracted++;
            rawItem.rawContent = `${rawItem.rawContent ?? ''}\n${pdfResult.text}`;
            extraction = extractStructuredNotice(rawItem, source);
            pdfNote = `PDF text extracted (${pdfResult.pagesExtracted}/${pdfResult.totalPages} pages).`;
          } else if (pdfResult.status === 'scanned_or_empty') {
            pdfStats.scannedOrEmpty++;
            pdfNote = 'PDF appears scanned/image-only; manual or OCR verification required.';
          } else {
            pdfStats.failed++;
            pdfNote = pdfResult.reason ? `PDF extraction skipped (${pdfResult.status}): ${pdfResult.reason}` : '';
            if (pdfNote) runWarnings.push(pdfNote);
          }
        }

        if (options.enableGeminiExtraction && extraction.uncertainFields.length > 0) {
          extraction = await extractWithGeminiIfConfigured(
            rawItem.rawContent || rawItem.summaryText || '',
            extraction,
            rawItem.officialPdfUrl || rawItem.officialUrl,
            {
              limiter: geminiLimiter,
              baseBackoffMs: options.baseBackoffMs,
            }
          );
          if (extraction.aiWarnings?.length) {
            runWarnings.push(...extraction.aiWarnings);
          }
        }

        const contentHash = computeNoticeHash({
          sourceId: source.sourceId,
          advtNumber: extraction.advtNumber,
          title: rawItem.title,
          officialUrl: rawItem.officialUrl,
        });

        const candidate: ExtractedNoticeCandidate = {
          sourceId: source.sourceId,
          advtNumber: extraction.advtNumber,
          title: rawItem.title,
          officialUrl: rawItem.officialUrl,
          officialPdfUrl: rawItem.officialPdfUrl,
          contentHash,
          isCorrigendum: extraction.isCorrigendum,
          noticeKind: extraction.noticeKind,
          verificationStatus: 'Pending Verification',
          publicationDate: rawItem.publicationDate,
          extractedJob: extraction.extractedJob,
          evidence: extraction.evidence,
          uncertainFields: extraction.uncertainFields,
          usedAiExtraction: extraction.usedAiExtraction,
        };

        const reconciliation = reconcileCandidateWithExisting(
          candidate,
          Array.from(jobsById.values()),
          knownHashes
        );

        if (reconciliation.action === 'duplicate') {
          srcDup++;
          duplicatesSkipped++;
          knownHashes.add(contentHash);
          continue;
        }

        if (
          reconciliation.matchedJobId &&
          reconciliation.updatedFields &&
          (reconciliation.action === 'corrigendum_cancellation' ||
            reconciliation.action === 'corrigendum_deadline_change' ||
            reconciliation.action === 'corrigendum_update')
        ) {
          const existing = jobsById.get(reconciliation.matchedJobId);
          if (!existing) continue;
          srcCorr++;
          const mergedNote = mergeVerificationNotes(
            existing.verificationNotes ?? '',
            reconciliation.updatedFields.verificationNotes ?? '',
            1000
          );
          const updatedJob: JobNotification = {
            ...existing,
            ...reconciliation.updatedFields,
            verificationNotes: mergedNote,
            updatedAt: now.toISOString(),
            verificationHistory: [
              ...(existing.verificationHistory ?? []),
              {
                status: reconciliation.updatedFields.verificationStatus ?? existing.verificationStatus,
                action: (reconciliation.action === 'corrigendum_cancellation'
                  ? 'cancelled'
                  : 'updated') as 'cancelled' | 'updated',
                note: reconciliation.reason.slice(0, 300),
                byUid: 'system-automated-scanner',
                byEmail: 'automated-scanner@system',
                at: now.toISOString(),
              },
            ].slice(-25),
          };
          await repository.upsertJob(updatedJob, contentHash);
          jobsById.set(updatedJob.id, updatedJob);
          knownHashes.add(contentHash);
          updatedJobs++;

          events.push({
            eventId: `${reconciliation.action}-${updatedJob.id}-${contentHash.slice(0, 8)}`,
            type:
              reconciliation.action === 'corrigendum_cancellation'
                ? 'status_cancelled'
                : reconciliation.action === 'corrigendum_deadline_change'
                ? 'deadline_extended'
                : 'corrigendum',
            jobId: updatedJob.id,
            jobTitle: updatedJob.title,
            shortOrg: updatedJob.shortOrg,
            summary: reconciliation.reason,
            officialUrl: candidate.officialUrl,
            date: today,
          });
          continue;
        }

        // New notification candidate
        const decision = verifyCandidateEvidence(candidate, source, now, allowedHosts);
        candidate.verificationStatus = decision.verificationStatus;
        candidate.verificationNotes = pdfNote ? [...decision.reasons, pdfNote] : decision.reasons;

        const jobRecord = materializeJobRecord(
          candidate,
          source,
          {
            ...decision,
            reasons: candidate.verificationNotes,
          },
          now
        );
        await repository.upsertJob(jobRecord, contentHash);
        jobsById.set(jobRecord.id, jobRecord);
        knownHashes.add(contentHash);
        srcNew++;
        newJobs++;

        if (decision.verificationStatus === 'Verified Official Notification') {
          srcVerified++;
          verifiedJobs++;
          events.push({
            eventId: `new-${jobRecord.id}`,
            type: 'new_verified_job',
            jobId: jobRecord.id,
            jobTitle: jobRecord.title,
            shortOrg: jobRecord.shortOrg,
            summary: `Officially verified notification published (${jobRecord.advtNumber || jobRecord.sourceId}).`,
            officialUrl: jobRecord.officialUrl,
            date: today,
          });
        } else {
          srcPending++;
          pendingJobs++;
        }
      }

      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        adapterId: discovery.adapterId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: discovery.layoutDrift ? 'partial' : 'success',
        noticesChecked: rawItems.length,
        newNoticesFound: srcNew,
        corrigendaDetected: srcCorr,
        duplicatesSkipped: srcDup,
        verifiedCount: srcVerified,
        pendingCount: srcPending,
        layoutDrift: discovery.layoutDrift || undefined,
        healthIssue: discovery.healthIssue ?? undefined,
        warnings: runWarnings.length > 0 ? runWarnings : undefined,
        detailPagesFetched: discovery.detailPagesFetched,
      };
      await repository.recordScanRun(run);
      runs.push(run);
    } catch (err) {
      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
        adapterId: resolvedAdapterId,
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: 'failed',
        noticesChecked: 0,
        newNoticesFound: 0,
        corrigendaDetected: 0,
        duplicatesSkipped: 0,
        errorMessage: err instanceof Error ? err.message : 'Unexpected scanner error.',
      };
      await repository.recordScanRun(run);
      runs.push(run);
    }
  }

  // Sweep expired open jobs after discovery
  const allJobs = Array.from(jobsById.values());
  const sweep = sweepExpiredJobs(allJobs, now);
  for (const expiredJob of sweep.updated) {
    await repository.upsertJob(expiredJob, '');
    jobsById.set(expiredJob.id, expiredJob);
  }
  events.push(...sweep.events);

  // Generate & persist deduplicated personalized daily alerts if repository supports user storage
  let alertsCreated = 0;
  let createdAlerts: DailyUserAlert[] = [];
  let alertStats: AlertGenerationStats = {
    totalGenerated: 0,
    newMatches: 0,
    deadlines: 0,
    corrigenda: 0,
    statusChanges: 0,
    duplicatesPrevented: 0,
  };
  const saveWithCreated =
    'saveUserAlertsWithCreated' in repository &&
    typeof (repository as { saveUserAlertsWithCreated?: unknown }).saveUserAlertsWithCreated === 'function'
      ? (
          repository as {
            saveUserAlertsWithCreated: (
              alerts: DailyUserAlert[]
            ) => Promise<{ savedCount: number; createdAlerts: DailyUserAlert[] }>;
          }
        ).saveUserAlertsWithCreated.bind(repository)
      : null;

  if (repository.listRegisteredUsers && (saveWithCreated || repository.saveUserAlerts)) {
    const users = await repository.listRegisteredUsers();
    const generated = generateDailyUserAlerts(users, Array.from(jobsById.values()), events, now);
    alertStats = generated.stats;
    if (saveWithCreated) {
      const persisted = await saveWithCreated(generated.alerts);
      alertsCreated = persisted.savedCount;
      createdAlerts = persisted.createdAlerts;
    } else if (repository.saveUserAlerts) {
      alertsCreated = await repository.saveUserAlerts(generated.alerts);
    }
  }

  const summary: PipelineSummary = {
    startedAt,
    completedAt: new Date().toISOString(),
    runs,
    newJobs,
    verifiedJobs,
    pendingJobs,
    updatedJobs,
    duplicatesSkipped,
    blockedSources,
    expiredCount: sweep.updated.length,
    events,
    alertsCreated,
    alertStats,
    pdfStats,
  };

  if (options.onAlertsSaved) {
    await options.onAlertsSaved(createdAlerts, summary);
  }

  return summary;
}
