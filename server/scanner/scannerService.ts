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
import { extractStructuredNotice, extractWithGeminiIfConfigured } from './extractor';
import { parseOfficialHtmlNotices, parseOfficialJsonFeed, parseRssOrAtomFeed } from './feedParser';
import { generateDailyUserAlerts, type AlertGenerationStats } from './matchingService';
import { fetchAndExtractOfficialPdf } from './pdfExtractor';
import {
  SCANNER_CONFIG,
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

export async function fetchWithRetry(
  url: string,
  fetchFn: typeof fetch = fetch,
  options?: { maxResponseBytes?: number; baseBackoffMs?: number }
): Promise<Response> {
  if (!isAllowedOfficialUrl(url)) {
    throw new Error(`Blocked non-official or unsafe URL: ${url}`);
  }

  const maxBytes = options?.maxResponseBytes ?? SCANNER_CONFIG.http.maxResponseBytes;
  const baseBackoffMs = options?.baseBackoffMs ?? SCANNER_CONFIG.http.baseBackoffMs;
  let lastError: unknown;

  for (let attempt = 0; attempt <= SCANNER_CONFIG.http.maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SCANNER_CONFIG.http.timeoutMs);
    try {
      let currentUrl = url;
      let response: Response | null = null;

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!isAllowedOfficialUrl(currentUrl)) {
          throw new Error(`Blocked unsafe redirect target: ${currentUrl}`);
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
        if (response.url && !isAllowedOfficialUrl(response.url)) {
          throw new Error(`Blocked unsafe resolved response URL: ${response.url}`);
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) break;
          const nextUrl = new URL(location, currentUrl).toString();
          if (!isAllowedOfficialUrl(nextUrl)) {
            throw new Error(`Blocked redirect to non-official domain: ${nextUrl}`);
          }
          currentUrl = nextUrl;
          continue;
        }
        break;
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
        return response;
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

async function readResponseTextCapped(response: Response, maxBytes: number): Promise<string> {
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`Response body exceeded ${maxBytes} bytes.`);
  }
  return text;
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

  async saveUserAlerts(alerts: DailyUserAlert[]): Promise<number> {
    let added = 0;
    const usersById = new Map(this.users.map((u) => [u.uid, u]));
    for (const alert of alerts) {
      if (this.savedAlerts.has(alert.id)) continue;
      this.savedAlerts.set(alert.id, alert);
      const user = usersById.get(alert.userId);
      if (user) {
        if (!user.existingAlertIds) user.existingAlertIds = new Set();
        user.existingAlertIds.add(alert.id);
      }
      added++;
    }
    return added;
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
        note: (decision.reasons[0] || 'Processed by automated official notice pipeline.').slice(0, 500),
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

async function fetchRobotsForOrigin(
  targetUrl: string,
  fetchFn: typeof fetch,
  baseBackoffMs?: number
): Promise<RobotsRules | null> {
  try {
    const parsed = new URL(targetUrl);
    const robotsUrl = `${parsed.protocol}//${parsed.host}/robots.txt`;
    if (!isAllowedOfficialUrl(robotsUrl)) return null;
    const res = await fetchWithRetry(robotsUrl, fetchFn, {
      maxResponseBytes: 256 * 1024,
      baseBackoffMs,
    });
    if (!res.ok) return null;
    const text = await readResponseTextCapped(res, 256 * 1024);
    return parseRobotsTxt(text);
  } catch {
    return null;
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
  const respectRobots = options.respectRobotsTxt ?? SCANNER_CONFIG.compliance.respectRobotsTxt;
  const rateLimiter = new DomainRateLimiter(
    options.minDelayBetweenSameDomainMs ?? SCANNER_CONFIG.http.minDelayBetweenSameDomainMs
  );
  const robotsCache = new Map<string, RobotsRules | null>();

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

    const targetUrl = source.feedUrl || source.officialRecruitmentPage;
    if (!isAllowedOfficialUrl(targetUrl)) {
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
        errorMessage: `Source URL rejected by official domain allowlist: ${targetUrl}`,
      };
      await repository.recordScanRun(run);
      runs.push(run);
      continue;
    }

    try {
      const parsedTarget = new URL(targetUrl);
      let crawlDelayMs: number | null = null;
      if (respectRobots) {
        if (!robotsCache.has(parsedTarget.host)) {
          robotsCache.set(
            parsedTarget.host,
            await fetchRobotsForOrigin(targetUrl, fetchFn, options.baseBackoffMs)
          );
        }
        const rules = robotsCache.get(parsedTarget.host);
        if (rules) {
          crawlDelayMs = rules.crawlDelayMs;
          const pathAndQuery = `${parsedTarget.pathname}${parsedTarget.search}`;
          if (!isPathAllowedByRobots(pathAndQuery, rules)) {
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
              errorMessage: `Blocked by robots.txt rule for ${pathAndQuery}`,
            };
            await repository.recordScanRun(run);
            runs.push(run);
            continue;
          }
        }
      }

      await rateLimiter.waitForDomain(targetUrl, crawlDelayMs);

      const response = await fetchWithRetry(targetUrl, fetchFn, {
        baseBackoffMs: options.baseBackoffMs,
      });
      const bodyText = await readResponseTextCapped(response, SCANNER_CONFIG.http.maxResponseBytes);

      const challenge = detectAccessChallenge(bodyText, response.status);
      if (challenge) {
        blockedSources.push(source.sourceId);
        const run: ScanRunRecord = {
          runId,
          sourceId: source.sourceId,
          startedAt: runStartedAt,
          completedAt: new Date().toISOString(),
          status: 'blocked_access',
          noticesChecked: 0,
          newNoticesFound: 0,
          corrigendaDetected: 0,
          duplicatesSkipped: 0,
          errorMessage: `Stopped cleanly due to ${challenge} (no bypass attempted).`,
        };
        await repository.recordScanRun(run);
        runs.push(run);
        continue;
      }

      let rawItems: RawFeedItem[] = [];
      if (source.collectionMethod === 'RSS Feed') {
        rawItems = parseRssOrAtomFeed(bodyText, source.sourceId, targetUrl);
      } else if (source.collectionMethod === 'Official API') {
        const parsedJson = JSON.parse(bodyText) as unknown;
        rawItems = parseOfficialJsonFeed(parsedJson, source.sourceId, targetUrl);
      } else {
        const htmlResult = parseOfficialHtmlNotices(bodyText, source.sourceId, targetUrl, response.status);
        if (htmlResult.blockedReason) {
          blockedSources.push(source.sourceId);
          const run: ScanRunRecord = {
            runId,
            sourceId: source.sourceId,
            startedAt: runStartedAt,
            completedAt: new Date().toISOString(),
            status: 'blocked_access',
            noticesChecked: 0,
            newNoticesFound: 0,
            corrigendaDetected: 0,
            duplicatesSkipped: 0,
            errorMessage: `Stopped cleanly due to ${htmlResult.blockedReason}.`,
          };
          await repository.recordScanRun(run);
          runs.push(run);
          continue;
        }
        rawItems = htmlResult.items;
      }

      let srcNew = 0;
      let srcCorr = 0;
      let srcDup = 0;
      let srcVerified = 0;
      let srcPending = 0;

      for (const rawItem of rawItems) {
        let extraction = extractStructuredNotice(rawItem, source);
        let pdfNote = '';

        // Download & extract official notification PDF when critical fields are still missing
        if (
          options.enablePdfExtraction &&
          rawItem.officialPdfUrl &&
          extraction.uncertainFields.some((f) =>
            ['advtNumber', 'applicationEndDate', 'minEducation', 'ageLimit', 'vacancies'].includes(f)
          )
        ) {
          await rateLimiter.waitForDomain(rawItem.officialPdfUrl, crawlDelayMs);
          pdfStats.attempted++;
          const pdfResult = await fetchAndExtractOfficialPdf(rawItem.officialPdfUrl, fetchFn);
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
          }
        }

        if (options.enableGeminiExtraction && extraction.uncertainFields.length > 0) {
          extraction = await extractWithGeminiIfConfigured(
            rawItem.rawContent || rawItem.summaryText || '',
            extraction,
            rawItem.officialPdfUrl || rawItem.officialUrl
          );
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
          const mergedNote = [existing.verificationNotes, reconciliation.updatedFields.verificationNotes]
            .filter(Boolean)
            .join(' | ');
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
                note: reconciliation.reason,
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
        const decision = verifyCandidateEvidence(candidate, source, now);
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
        startedAt: runStartedAt,
        completedAt: new Date().toISOString(),
        status: 'success',
        noticesChecked: rawItems.length,
        newNoticesFound: srcNew,
        corrigendaDetected: srcCorr,
        duplicatesSkipped: srcDup,
        verifiedCount: srcVerified,
        pendingCount: srcPending,
      };
      await repository.recordScanRun(run);
      runs.push(run);
    } catch (err) {
      const run: ScanRunRecord = {
        runId,
        sourceId: source.sourceId,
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
  let alertStats: AlertGenerationStats = {
    totalGenerated: 0,
    newMatches: 0,
    deadlines: 0,
    corrigenda: 0,
    statusChanges: 0,
    duplicatesPrevented: 0,
  };
  if (repository.listRegisteredUsers && repository.saveUserAlerts) {
    const users = await repository.listRegisteredUsers();
    const generated = generateDailyUserAlerts(users, Array.from(jobsById.values()), events, now);
    alertStats = generated.stats;
    alertsCreated = await repository.saveUserAlerts(generated.alerts);
  }

  return {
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
}
