import { DEGREE_STREAMS, EDUCATION_LEVELS, RECRUITMENT_CATEGORIES } from '../data/indianStates';
import { getDaysUntilIST, getTodayIST } from './eligibility';
import type {
  DataVerificationStatus,
  DegreeStream,
  EducationLevel,
  JobNotification,
  JobVerificationHistoryEntry,
  RecruitmentCategory,
} from '../types';

export const VERIFICATION_STATUSES: DataVerificationStatus[] = [
  'Sample / Demo Data',
  'Pending Verification',
  'Verified Official Notification',
  'Expired',
  'Cancelled',
];

export const RECRUITMENT_STATUSES: JobNotification['recruitmentStatus'][] = [
  'Active',
  'Upcoming',
  'Closed',
  'Cancelled',
];

export const JOB_LEVELS: JobNotification['level'][] = ['Central', 'State', 'District'];

export const MAX_VERIFICATION_HISTORY = 25;

export const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]{3,100}$/;
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates that a dynamic URL uses only http: or https: schemes, blocking
 * javascript:, data:, vbscript:, or malformed strings.
 */
export function isSafeHttpUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function sanitizeSafeUrl(raw: string | undefined | null): string {
  if (!raw) return '';
  const trimmed = raw.trim().slice(0, 500);
  return isSafeHttpUrl(trimmed) ? trimmed : '';
}

export function slugifyJobId(org: string, title: string, date?: string): string {
  const base = `${org}-${title}-${date || ''}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  const cleaned = base.replace(/-+$/g, '');
  if (cleaned.length >= 3) return cleaned;
  return `job-${Date.now().toString(36)}`;
}

export function createEmptyJobDraft(): JobNotification {
  const today = getTodayIST();
  return {
    id: '',
    title: '',
    department: '',
    postName: '',
    organization: '',
    shortOrg: '',
    recruitmentCategory: 'Central Government',
    advtNumber: '',
    level: 'Central',
    state: 'All India',
    district: '',
    jobLocation: 'All India',
    eligibleStates: 'All India',
    domicileRuleSummary: 'Indian citizens (verify domicile clauses in the official notification PDF).',
    vacancies: null,
    payScale: '',
    notificationDate: today,
    publicationDate: today,
    applicationStartDate: today,
    applicationEndDate: '',
    examDateLabel: 'To be notified',
    ageCutoffDate: today,
    educationCutoffDate: '',
    minAge: 18,
    maxAgeGeneral: 30,
    ageRelaxations: {
      'OBC-NCL': 3,
      SC: 5,
      ST: 5,
      EWS: 0,
      PwBD: 10,
      ExServicemen: 5,
    },
    minEducation: 'Graduate',
    allowedStreams: ['Any'],
    courseAndBranchRequirements: '',
    minPercentageGeneral: 0,
    minPercentageReserved: 0,
    allowsFinalYear: false,
    experienceRequiredYears: 0,
    experienceNote: '',
    requiredSkills: [],
    requiredDocuments: [],
    genderRestriction: 'Any',
    feeGeneral: null,
    feeOBC: null,
    feeEWS: null,
    feeSCST: null,
    feeFemaleExempt: false,
    feePwBDExempt: false,
    maxAttemptsGeneral: undefined,
    maxAttemptsOBC: undefined,
    selectionStages: [],
    physicalNote: '',
    summary: '',
    officialUrl: '',
    officialPdfUrl: '',
    applicationUrl: '',
    sourceId: '',
    portalSourceName: '',
    lastVerifiedDate: '',
    verificationStatus: 'Pending Verification',
    recruitmentStatus: 'Upcoming',
    isPublished: false,
    verificationNotes: '',
    verifiedByUid: '',
    verifiedByEmail: '',
    verificationHistory: [],
  };
}

export interface JobValidationResult {
  valid: boolean;
  errors: Record<string, string>;
}

/**
 * Validates a recruitment notification record before saving/publishing.
 * Enforces a strict verification gate for 'Verified Official Notification'.
 */
export function validateJobForm(
  job: JobNotification,
  actor?: { uid?: string; email?: string }
): JobValidationResult {
  const errors: Record<string, string> = {};

  if (!JOB_ID_PATTERN.test(job.id.trim())) {
    errors.id = 'Job ID must be 3–100 characters using only letters, numbers, hyphens, or underscores.';
  }
  if (job.title.trim().length < 3 || job.title.trim().length > 220) {
    errors.title = 'Enter a job title between 3 and 220 characters.';
  }
  if (job.organization.trim().length < 2 || job.organization.trim().length > 180) {
    errors.organization = 'Enter the recruiting organization name (2–180 characters).';
  }
  if (!RECRUITMENT_CATEGORIES.includes(job.recruitmentCategory)) {
    errors.recruitmentCategory = 'Select a valid recruitment category.';
  }
  if (!JOB_LEVELS.includes(job.level)) {
    errors.level = 'Select Central, State, or District level.';
  }
  if (!job.state.trim()) {
    errors.state = 'Enter a state/UT or "All India".';
  }
  if (!EDUCATION_LEVELS.includes(job.minEducation)) {
    errors.minEducation = 'Select a minimum educational qualification.';
  }
  if (!ISO_DATE_PATTERN.test(job.applicationStartDate)) {
    errors.applicationStartDate = 'Enter application start date (YYYY-MM-DD).';
  }
  if (!ISO_DATE_PATTERN.test(job.applicationEndDate)) {
    errors.applicationEndDate = 'Enter application closing date (YYYY-MM-DD).';
  } else if (
    ISO_DATE_PATTERN.test(job.applicationStartDate) &&
    job.applicationEndDate < job.applicationStartDate
  ) {
    errors.applicationEndDate = 'Closing date cannot be earlier than start date.';
  }
  if (!ISO_DATE_PATTERN.test(job.ageCutoffDate)) {
    errors.ageCutoffDate = 'Enter age cutoff date (YYYY-MM-DD).';
  }
  if (job.publicationDate && !ISO_DATE_PATTERN.test(job.publicationDate)) {
    errors.publicationDate = 'Publication date must be YYYY-MM-DD.';
  }
  if (job.notificationDate && !ISO_DATE_PATTERN.test(job.notificationDate)) {
    errors.notificationDate = 'Notification date must be YYYY-MM-DD.';
  }
  if (job.educationCutoffDate && !ISO_DATE_PATTERN.test(job.educationCutoffDate)) {
    errors.educationCutoffDate = 'Education cutoff date must be YYYY-MM-DD.';
  }
  if (job.lastVerifiedDate && !ISO_DATE_PATTERN.test(job.lastVerifiedDate)) {
    errors.lastVerifiedDate = 'Last verified date must be YYYY-MM-DD.';
  }

  // Numeric range checks
  if (job.vacancies !== null && (!Number.isFinite(job.vacancies) || job.vacancies < 0 || job.vacancies > 2000000)) {
    errors.vacancies = 'Vacancies must be a valid non-negative number (or leave blank).';
  }
  if (job.minAge !== null && (!Number.isFinite(job.minAge) || job.minAge < 14 || job.minAge > 65)) {
    errors.minAge = 'Minimum age must be between 14 and 65.';
  }
  if (
    job.maxAgeGeneral !== null &&
    (!Number.isFinite(job.maxAgeGeneral) || job.maxAgeGeneral < 14 || job.maxAgeGeneral > 70)
  ) {
    errors.maxAgeGeneral = 'Maximum age must be between 14 and 70.';
  }
  if (job.minAge !== null && job.maxAgeGeneral !== null && job.maxAgeGeneral < job.minAge) {
    errors.maxAgeGeneral = 'Maximum age cannot be lower than minimum age.';
  }
  if (job.minPercentageGeneral < 0 || job.minPercentageGeneral > 100) {
    errors.minPercentageGeneral = 'General percentage must be 0–100.';
  }
  if (job.minPercentageReserved < 0 || job.minPercentageReserved > 100) {
    errors.minPercentageReserved = 'Reserved percentage must be 0–100.';
  }
  if (job.experienceRequiredYears < 0 || job.experienceRequiredYears > 40) {
    errors.experienceRequiredYears = 'Experience years must be 0–40.';
  }

  const feeFields: Array<['feeGeneral' | 'feeOBC' | 'feeEWS' | 'feeSCST', string]> = [
    ['feeGeneral', 'General fee'],
    ['feeOBC', 'OBC fee'],
    ['feeEWS', 'EWS fee'],
    ['feeSCST', 'SC/ST fee'],
  ];
  for (const [field, label] of feeFields) {
    const val = job[field];
    if (val !== null && (!Number.isFinite(val) || val < 0 || val > 25000)) {
      errors[field] = `${label} must be between 0 and 25,000 (or blank).`;
    }
  }

  // URL safety checks (block javascript:, data:, malformed URLs)
  if (job.officialUrl.trim() && !isSafeHttpUrl(job.officialUrl)) {
    errors.officialUrl = 'Official source URL must start with https:// or http://';
  }
  if (job.officialPdfUrl.trim() && !isSafeHttpUrl(job.officialPdfUrl)) {
    errors.officialPdfUrl = 'Official PDF URL must start with https:// or http://';
  }
  if (job.applicationUrl.trim() && !isSafeHttpUrl(job.applicationUrl)) {
    errors.applicationUrl = 'Application URL must start with https:// or http://';
  }

  // Strict verification gate: Verified Official Notification requires evidence + verifier + date
  if (job.verificationStatus === 'Verified Official Notification') {
    if (!isSafeHttpUrl(job.officialUrl)) {
      errors.officialUrl = 'Verified notifications require a valid official source URL (https:// or http://).';
    }
    if (!isSafeHttpUrl(job.officialPdfUrl)) {
      errors.officialPdfUrl = 'Verified notifications require an official notification PDF or supporting evidence URL.';
    }
    if (!ISO_DATE_PATTERN.test(job.lastVerifiedDate)) {
      errors.lastVerifiedDate = 'Verified notifications require a verification date (YYYY-MM-DD).';
    }
    const verifierUid = job.verifiedByUid?.trim() || actor?.uid?.trim() || '';
    if (!verifierUid) {
      errors.verifiedByUid = 'A reviewing administrator account is required to mark a job as verified.';
    }
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

function clampNum(value: number | null | undefined, min: number, max: number): number | null {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return null;
  return Math.min(max, Math.max(min, Number(value)));
}

function cleanStringList(items: string[] | undefined, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const cleaned = String(item ?? '').trim().slice(0, maxLen);
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanDate(raw: string | undefined): string {
  const trimmed = String(raw ?? '').trim();
  return ISO_DATE_PATTERN.test(trimmed) ? trimmed : '';
}

export function buildHistoryEntry(
  status: DataVerificationStatus,
  action: JobVerificationHistoryEntry['action'],
  note: string,
  actor: { uid: string; email: string }
): JobVerificationHistoryEntry {
  return {
    status,
    action,
    note: note.trim().slice(0, 300),
    byUid: actor.uid.slice(0, 128),
    byEmail: actor.email.slice(0, 160),
    at: new Date().toISOString(),
  };
}

export function appendVerificationHistory(
  existing: JobVerificationHistoryEntry[] | undefined,
  entry: JobVerificationHistoryEntry
): JobVerificationHistoryEntry[] {
  const base = Array.isArray(existing) ? existing : [];
  return [...base, entry].slice(-MAX_VERIFICATION_HISTORY);
}

/**
 * Produces a strictly normalized Firestore payload matching `firestore.rules`.
 */
export function sanitizeJobForFirestore(
  job: JobNotification,
  actor: { uid: string; email: string },
  existing?: JobNotification | null
): Record<string, unknown> {
  const safeId = job.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 100);
  const safeCategory: RecruitmentCategory = RECRUITMENT_CATEGORIES.includes(job.recruitmentCategory)
    ? job.recruitmentCategory
    : 'Other government departments';
  const safeLevel: JobNotification['level'] = JOB_LEVELS.includes(job.level)
    ? job.level
    : 'Central';
  const safeMinEdu: Exclude<EducationLevel, ''> = EDUCATION_LEVELS.includes(job.minEducation)
    ? job.minEducation
    : 'Graduate';
  const safeStreams: Exclude<DegreeStream, ''>[] = (
    Array.isArray(job.allowedStreams) && job.allowedStreams.length > 0
      ? job.allowedStreams.filter((s): s is Exclude<DegreeStream, ''> =>
          (DEGREE_STREAMS as readonly string[]).includes(s)
        )
      : (['Any'] as Exclude<DegreeStream, ''>[])
  ).slice(0, 12);

  const safeVerificationStatus: DataVerificationStatus = VERIFICATION_STATUSES.includes(
    job.verificationStatus
  )
    ? job.verificationStatus
    : 'Pending Verification';

  const safeRecruitmentStatus: JobNotification['recruitmentStatus'] =
    RECRUITMENT_STATUSES.includes(job.recruitmentStatus) ? job.recruitmentStatus : 'Upcoming';

  const safeEligibleStates: 'All India' | string[] =
    job.eligibleStates === 'All India'
      ? 'All India'
      : cleanStringList(job.eligibleStates, 36, 60);

  const isVerified = safeVerificationStatus === 'Verified Official Notification';
  const verifiedByUid = isVerified
    ? (job.verifiedByUid?.trim() || existing?.verifiedByUid || actor.uid).slice(0, 128)
    : (job.verifiedByUid?.trim() || existing?.verifiedByUid || '').slice(0, 128);
  const verifiedByEmail = isVerified
    ? (job.verifiedByEmail?.trim() || existing?.verifiedByEmail || actor.email).slice(0, 160)
    : (job.verifiedByEmail?.trim() || existing?.verifiedByEmail || '').slice(0, 160);
  const lastVerifiedDate = cleanDate(job.lastVerifiedDate) || (isVerified ? getTodayIST() : '');

  const payload: Record<string, unknown> = {
    id: safeId,
    title: job.title.trim().slice(0, 220),
    department: (job.department ?? '').trim().slice(0, 160),
    postName: (job.postName ?? '').trim().slice(0, 160),
    organization: job.organization.trim().slice(0, 180),
    shortOrg: (job.shortOrg || job.organization.slice(0, 18)).trim().slice(0, 40),
    recruitmentCategory: safeCategory,
    advtNumber: job.advtNumber.trim().slice(0, 100),
    level: safeLevel,
    state: (job.state || 'All India').trim().slice(0, 80),
    district: (job.district ?? '').trim().slice(0, 80),
    jobLocation: (job.jobLocation || job.state || 'All India').trim().slice(0, 160),
    eligibleStates: safeEligibleStates,
    domicileRuleSummary: (job.domicileRuleSummary ?? '').trim().slice(0, 400),
    vacancies: clampNum(job.vacancies, 0, 2000000),
    payScale: (job.payScale ?? '').trim().slice(0, 200),
    notificationDate: cleanDate(job.notificationDate),
    publicationDate: cleanDate(job.publicationDate),
    applicationStartDate: cleanDate(job.applicationStartDate),
    applicationEndDate: cleanDate(job.applicationEndDate),
    examDateLabel: (job.examDateLabel || 'To be notified').trim().slice(0, 120),
    ageCutoffDate: cleanDate(job.ageCutoffDate),
    educationCutoffDate: cleanDate(job.educationCutoffDate),
    minAge: clampNum(job.minAge, 14, 65),
    maxAgeGeneral: clampNum(job.maxAgeGeneral, 14, 70),
    ageRelaxations: {
      'OBC-NCL': clampNum(job.ageRelaxations?.['OBC-NCL'], 0, 30) ?? 0,
      SC: clampNum(job.ageRelaxations?.SC, 0, 30) ?? 0,
      ST: clampNum(job.ageRelaxations?.ST, 0, 30) ?? 0,
      EWS: clampNum(job.ageRelaxations?.EWS, 0, 30) ?? 0,
      PwBD: clampNum(job.ageRelaxations?.PwBD, 0, 30) ?? 0,
      ExServicemen: clampNum(job.ageRelaxations?.ExServicemen, 0, 30) ?? 0,
    },
    minEducation: safeMinEdu,
    allowedStreams: safeStreams.length > 0 ? safeStreams : ['Any'],
    courseAndBranchRequirements: (job.courseAndBranchRequirements ?? '').trim().slice(0, 400),
    minPercentageGeneral: clampNum(job.minPercentageGeneral, 0, 100) ?? 0,
    minPercentageReserved: clampNum(job.minPercentageReserved, 0, 100) ?? 0,
    allowsFinalYear: Boolean(job.allowsFinalYear),
    experienceRequiredYears: clampNum(job.experienceRequiredYears, 0, 40) ?? 0,
    experienceNote: (job.experienceNote ?? '').trim().slice(0, 400),
    requiredSkills: cleanStringList(job.requiredSkills, 30, 80),
    requiredDocuments: cleanStringList(job.requiredDocuments, 30, 140),
    genderRestriction:
      job.genderRestriction === 'Male Only' || job.genderRestriction === 'Female Only'
        ? job.genderRestriction
        : 'Any',
    feeGeneral: clampNum(job.feeGeneral, 0, 25000),
    feeOBC: clampNum(job.feeOBC, 0, 25000),
    feeEWS: clampNum(job.feeEWS, 0, 25000),
    feeSCST: clampNum(job.feeSCST, 0, 25000),
    feeFemaleExempt: Boolean(job.feeFemaleExempt),
    feePwBDExempt: Boolean(job.feePwBDExempt),
    maxAttemptsGeneral:
      job.maxAttemptsGeneral !== undefined && job.maxAttemptsGeneral !== null
        ? clampNum(job.maxAttemptsGeneral, 1, 50)
        : null,
    maxAttemptsOBC:
      job.maxAttemptsOBC !== undefined && job.maxAttemptsOBC !== null
        ? clampNum(job.maxAttemptsOBC, 1, 50)
        : null,
    selectionStages: cleanStringList(job.selectionStages, 15, 160),
    physicalNote: (job.physicalNote ?? '').trim().slice(0, 500),
    summary: (job.summary ?? '').trim().slice(0, 2000),
    officialUrl: sanitizeSafeUrl(job.officialUrl),
    officialPdfUrl: sanitizeSafeUrl(job.officialPdfUrl),
    applicationUrl: sanitizeSafeUrl(job.applicationUrl),
    sourceId: (job.sourceId ?? '').trim().slice(0, 100),
    portalSourceName: (job.portalSourceName ?? '').trim().slice(0, 120),
    lastVerifiedDate,
    verificationStatus: safeVerificationStatus,
    recruitmentStatus: safeRecruitmentStatus,
    isPublished: Boolean(job.isPublished),
    verificationNotes: (job.verificationNotes ?? '').trim().slice(0, 1000),
    verifiedByUid,
    verifiedByEmail,
    verificationHistory: Array.isArray(job.verificationHistory)
      ? job.verificationHistory.slice(-MAX_VERIFICATION_HISTORY).map((entry) => ({
          status: VERIFICATION_STATUSES.includes(entry.status)
            ? entry.status
            : 'Pending Verification',
          action: entry.action,
          note: String(entry.note ?? '').trim().slice(0, 300),
          byUid: String(entry.byUid ?? '').slice(0, 128),
          byEmail: String(entry.byEmail ?? '').slice(0, 160),
          at: String(entry.at ?? new Date().toISOString()).slice(0, 40),
        }))
      : [],
    createdByUid: (existing?.createdByUid || job.createdByUid || actor.uid).slice(0, 128),
  };

  return payload;
}

export interface DuplicateMatch {
  jobId: string;
  title: string;
  organization: string;
  reasons: string[];
  score: number;
}

function normalizeTokenSet(text: string): Set<string> {
  const stopWords = new Set(['of', 'the', 'and', 'for', 'in', 'to', 'on', 'by', 'recruitment', 'notification', 'exam', 'examination', 'post', 'posts', 'vacancies', 'vacancy']);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopWords.has(t));
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function normalizeUrlForCompare(url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url.trim());
    const pathname = parsed.pathname.replace(/\/+$/, '');
    // Ignore bare domain roots (e.g., https://upsc.gov.in/)
    if (!pathname || pathname === '') return '';
    return `${parsed.hostname.toLowerCase()}${pathname.toLowerCase()}${parsed.search.toLowerCase()}`;
  } catch {
    return '';
  }
}

function daysBetweenDates(dateA: string, dateB: string): number | null {
  if (!ISO_DATE_PATTERN.test(dateA) || !ISO_DATE_PATTERN.test(dateB)) return null;
  const msA = Date.parse(`${dateA}T00:00:00Z`);
  const msB = Date.parse(`${dateB}T00:00:00Z`);
  if (Number.isNaN(msA) || Number.isNaN(msB)) return null;
  return Math.abs(Math.round((msA - msB) / 86400000));
}

/**
 * Flags likely duplicate government job notifications using advertisement number,
 * official PDF evidence URL, and org + title/deadline similarity.
 */
export function detectDuplicateJobs(
  candidate: Pick<
    JobNotification,
    'id' | 'title' | 'postName' | 'organization' | 'sourceId' | 'advtNumber' | 'officialPdfUrl' | 'applicationEndDate'
  >,
  allJobs: JobNotification[]
): DuplicateMatch[] {
  const matches: DuplicateMatch[] = [];
  const normAdvt = candidate.advtNumber.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const hasRealAdvt = normAdvt.length >= 4 && !normAdvt.startsWith('sample') && !normAdvt.startsWith('demo');
  const normPdf = normalizeUrlForCompare(candidate.officialPdfUrl);
  const candOrg = candidate.organization.trim().toLowerCase();
  const candTokens = normalizeTokenSet(`${candidate.title} ${candidate.postName ?? ''}`);

  for (const existing of allJobs) {
    if (existing.id === candidate.id) continue;

    const reasons: string[] = [];
    let score = 0;

    // 1. Exact normalized advertisement number match
    const exAdvt = existing.advtNumber.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (hasRealAdvt && exAdvt && normAdvt === exAdvt) {
      reasons.push(`Matching advertisement number (${existing.advtNumber})`);
      score += 60;
    }

    // 2. Identical official notification PDF URL (excluding bare roots, supports query strings like ?v=2)
    const exPdf = normalizeUrlForCompare(existing.officialPdfUrl);
    const isPdfCompare = /\.pdf(?:$|\?)/i.test(normPdf) || /[?&](?:file|doc|pdf)=[^&]*\.pdf(?:&|$)/i.test(normPdf);
    if (normPdf && exPdf && normPdf === exPdf && isPdfCompare) {
      reasons.push('Identical official notification PDF URL');
      score += 55;
    }

    // 3. Same organization/source + high title similarity + close deadline
    const sameOrg =
      (candidate.sourceId && existing.sourceId && candidate.sourceId === existing.sourceId) ||
      (candOrg.length >= 3 && existing.organization.trim().toLowerCase() === candOrg);

    if (sameOrg) {
      const exTokens = normalizeTokenSet(`${existing.title} ${existing.postName ?? ''}`);
      const sim = jaccardSimilarity(candTokens, exTokens);
      const dayDiff = daysBetweenDates(candidate.applicationEndDate, existing.applicationEndDate);
      if (sim >= 0.55) {
        reasons.push(`Similar title (${Math.round(sim * 100)}% match) under same organization`);
        score += 40;
      } else if (sim >= 0.4 && dayDiff !== null && dayDiff <= 7) {
        reasons.push(`Overlapping deadline (within ${dayDiff}d) and similar title under same organization`);
        score += 35;
      }
    }

    if (reasons.length > 0 && score >= 35) {
      matches.push({
        jobId: existing.id,
        title: existing.title,
        organization: existing.organization,
        reasons,
        score,
      });
    }
  }

  return matches.sort((a, b) => b.score - a.score);
}

/**
 * Returns true if the job is currently open for applications (not expired/cancelled/closed).
 */
export function isJobActive(job: JobNotification, now?: Date): boolean {
  if (
    job.verificationStatus === 'Expired' ||
    job.verificationStatus === 'Cancelled' ||
    job.recruitmentStatus === 'Closed' ||
    job.recruitmentStatus === 'Cancelled'
  ) {
    return false;
  }
  if (!job.applicationEndDate || !ISO_DATE_PATTERN.test(job.applicationEndDate)) {
    return false;
  }
  return getDaysUntilIST(job.applicationEndDate, now) >= 0;
}

/**
 * Returns true only when a record carries valid official-source evidence matching
 * the current active `firestore.rules` (lines 380–385) and `server/scanner/verifier.ts`:
 * non-empty safe `http(s)` `officialUrl` and `officialPdfUrl` plus ISO `lastVerifiedDate`.
 *
 * Current policy note:
 * - Requiring non-empty `officialPdfUrl` keeps genuine official HTML-only notices
 *   (where `feedParser.ts` leaves `officialPdfUrl === ''`) unpublished / `Pending Verification`
 *   under the current rules rather than weakening `firestore.rules` unilaterally.
 * - Coordinated future policy for HTML-only official notices (must be applied together
 *   across `firestore.rules`, `validateJobForm()`, `server/scanner/verifier.ts`, and this
 *   helper): retain `isPublished === true`, `verificationStatus === 'Verified Official Notification'`,
 *   ISO `lastVerifiedDate`, and non-empty `verifiedByUid`; require `officialUrl` to be a
 *   specific notice URL on an allowlisted official domain (not a bare homepage); and require
 *   `officialPdfUrl` (scheme + official-domain validated) whenever a PDF exists rather than
 *   forcing a synthetic PDF URL for HTML-only notices.
 */
export function hasOfficialVerificationEvidence(
  job: Pick<JobNotification, 'officialUrl' | 'officialPdfUrl' | 'lastVerifiedDate'>
): boolean {
  return (
    isSafeHttpUrl(job.officialUrl) &&
    isSafeHttpUrl(job.officialPdfUrl) &&
    ISO_DATE_PATTERN.test(job.lastVerifiedDate)
  );
}

/**
 * Returns true ONLY for genuinely verified, active official notifications.
 * Excludes Sample / Demo Data, Pending Verification, Expired, Cancelled,
 * missing official evidence, and past deadlines.
 */
export function isVerifiedActiveJob(job: JobNotification, now?: Date): boolean {
  return (
    job.verificationStatus === 'Verified Official Notification' &&
    hasOfficialVerificationEvidence(job) &&
    isJobActive(job, now)
  );
}

/**
 * Returns true only when a record is published, tagged as a Verified Official Notification,
 * and backed by official-source evidence (excludes Sample / Demo, Pending, Expired, Cancelled, and drafts).
 */
export function isVerifiedPublishedJob(job: JobNotification): boolean {
  return (
    job.isPublished === true &&
    job.verificationStatus === 'Verified Official Notification' &&
    hasOfficialVerificationEvidence(job)
  );
}

/**
 * Filters job records down to only published, genuinely verified, active official notifications
 * eligible for display to normal users in listings, counts, search, filters, and matching.
 */
export function filterVerifiedOpenJobs(
  jobs: JobNotification[],
  now?: Date
): JobNotification[] {
  return jobs.filter(
    (job) => job.isPublished === true && isVerifiedActiveJob(job, now)
  );
}

export interface VerifiedDashboardStats {
  eligibleVerifiedOpen: number;
  manualReviewOpen: number;
  closingSoon: number;
  saved: number;
  applied: number;
  verifiedCount: number;
}

/**
 * Computes dashboard KPI counts strictly from published, verified, active notifications.
 * Sample / Demo Data, Pending Verification, Expired, Cancelled, and unpublished records are never counted.
 */
export function computeVerifiedDashboardStats(
  jobs: JobNotification[],
  resultsMap: Record<
    string,
    { status: string; isClosed: boolean; isClosingSoon: boolean }
  >,
  trackedMap: Record<string, { stage: string }>,
  now?: Date
): VerifiedDashboardStats {
  let eligibleVerifiedOpen = 0;
  let manualReviewOpen = 0;
  let closingSoon = 0;
  let saved = 0;
  let applied = 0;
  let verifiedCount = 0;

  for (const job of filterVerifiedOpenJobs(jobs, now)) {
    const res = resultsMap[job.id];
    const rec = trackedMap[job.id];
    if (!res || res.isClosed) continue;

    verifiedCount++;
    if (res.status === 'eligible') eligibleVerifiedOpen++;
    if (res.status === 'manual_verification') manualReviewOpen++;
    if (res.status !== 'not_eligible' && res.isClosingSoon) closingSoon++;

    if (rec && rec.stage !== 'none') saved++;
    if (
      rec &&
      (rec.stage === 'applied' ||
        rec.stage === 'admit_card' ||
        rec.stage === 'result')
    ) {
      applied++;
    }
  }

  return {
    eligibleVerifiedOpen,
    manualReviewOpen,
    closingSoon,
    saved,
    applied,
    verifiedCount,
  };
}
