/**
 * Automatic Verification, Deduplication, Corrigendum Reconciliation & Expiration
 *
 * Enforces strict truthfulness:
 *   - Official source hostname allowlist required.
 *   - AI-assisted extractions are NEVER auto-promoted to Verified Official.
 *   - Uncertain or incomplete notices are saved as `Pending Verification`
 *     with `isPublished: false`.
 *   - Sample / Demo Data is never converted into Verified Official Notification.
 */

import { detectDuplicateJobs, isJobActive } from '../../src/utils/jobValidation';
import { getTodayIST } from '../../src/utils/eligibility';
import type { DataVerificationStatus, JobNotification } from '../../src/types';
import { isAllowedOfficialUrl } from './compliance';
import {
  extractIbpsRecruitmentCycleId,
  normalizeAdvtNumber,
  normalizeOfficialPdfUrl,
  normalizeRecruitmentCycleId,
} from './extractor';
import type {
  ExtractedNoticeCandidate,
  JobChangeEvent,
  ParentLinkStatus,
  ReconciliationResult,
  ScanSourceRecord,
} from './scannerConfig';

export type VerificationOutcomeStatus =
  | 'Pending Verification'
  | 'Verified Official Notification'
  | 'Rejected'
  | 'Expired'
  | 'Cancelled';

export interface VerificationDecision {
  verificationStatus: DataVerificationStatus;
  /** Granular Phase 4.8 decision state including explicit 'Rejected' (keeps Firestore enum backward-compatible). */
  decisionStatus: VerificationOutcomeStatus;
  isPublished: boolean;
  reasons: string[];
  contradictions: string[];
  organizationConsistent: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isGenericRecruitmentTitle(
  rawTitle: string,
  source: Pick<ScanSourceRecord, 'organizationName' | 'shortCode'>
): boolean {
  const normalizedTitle = (rawTitle ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–:|]+|[\s\-–:|.]+$/g, '');
  if (normalizedTitle.length < 8) return true;

  const orgNorm = (source.organizationName ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const shortNorm = (source.shortCode ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

  if (normalizedTitle === orgNorm || (shortNorm.length > 0 && normalizedTitle === shortNorm)) {
    return true;
  }

  // Matches "<Org Name> (<SHORT>)" or "<Org/SHORT> Recruitment|Careers|Notifications|Advertisement|Archive"
  const escapedOrg = orgNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedShort = shortNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const genericSuffix = '(?:\\s+(?:recruitment|careers?|notifications?|advertisements?|advt\\.?|openings?|exams?|results?|archive|portal|website|latest\\s+news|current\\s+openings?))*';
  if (escapedOrg) {
    const orgPattern = escapedShort
      ? `^${escapedOrg}(?:\\s*\\(${escapedShort}\\))?${genericSuffix}$`
      : `^${escapedOrg}${genericSuffix}$`;
    if (new RegExp(orgPattern, 'i').test(normalizedTitle)) return true;
  }
  if (escapedShort && new RegExp(`^${escapedShort}${genericSuffix}$`, 'i').test(normalizedTitle)) {
    return true;
  }

  // Bare link labels, document labels, language/size fragments, or bare advt numbers without a post title
  if (
    /^(?:view\s+advertisement|view\s+advt\.?|view\s+details?|read\s+more|click\s+here|download(?:\s+pdf|\s+notification|\s+advt\.?)?|apply\s+online|detailed\s+(?:advertisement|notification)|official\s+(?:notification|advertisement)|online\s+(?:recruitment\s+)?application|notification|advertisement|recruitment|recruitment\s+results?(?:\s*&\s*archive)?|corrigend(?:um|a)(?:\s*\([^)]*\))*|addend(?:um|a)|amendment|archive|latest\s+news|current\s+openings?|home\s+recruitment\s+exams?|english|hindi)(?:\s*\(\s*\d+(?:\.\d+)?\s*(?:kb|mb)\s*\))*$/i.test(
      normalizedTitle
    )
  ) {
    return true;
  }

  // Bare advertisement/notification/category number with no post/exam title (e.g. "Advt. No. 15/2026", "Notification No. 01/2026")
  if (
    /^(?:(?:advt\.?|advertisement|notification|notice|cen|cat(?:egory)?|employment\s+notice|vacancy\s+notice)\s*(?:no\.?|number|#)?[:\s-]*[a-z0-9/\-.()]{1,35})(?:\s+dated\s+[0-9./-]{6,12})?$/i.test(
      normalizedTitle
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Evaluates whether a discovered candidate meets every criterion to be
 * labeled `Verified Official Notification` automatically.
 */
export function verifyCandidateEvidence(
  candidate: ExtractedNoticeCandidate & {
    mentionedOrganization?: string;
    contradictions?: string[];
    aiWarnings?: string[];
  },
  source: ScanSourceRecord,
  now: Date = new Date(),
  allowedHostnames?: ReadonlySet<string>
): VerificationDecision {
  const reasons: string[] = [];
  const rejectionReasons: string[] = [];
  const contradictions: string[] = [...(candidate.contradictions ?? [])];
  let organizationConsistent = true;
  const job = candidate.extractedJob;

  if (job?.verificationStatus === 'Sample / Demo Data') {
    return {
      verificationStatus: 'Sample / Demo Data',
      decisionStatus: 'Rejected',
      isPublished: false,
      reasons: ['Sample / Demo records can never be promoted as verified official notifications.'],
      contradictions,
      organizationConsistent: true,
    };
  }

  // Reject non-official / unapproved domains before cancellation or expiry early returns
  // so spoofed URLs can never register as official cancellations or expired official records.
  if (!isAllowedOfficialUrl(candidate.officialUrl, allowedHostnames) || candidate.officialUrl.length > 500) {
    return {
      verificationStatus: 'Pending Verification',
      decisionStatus: 'Rejected',
      isPublished: false,
      reasons: ['Official source URL is not on an approved official domain (or exceeds 500 chars).'],
      contradictions,
      organizationConsistent: true,
    };
  }
  if (
    candidate.officialPdfUrl &&
    (!isAllowedOfficialUrl(candidate.officialPdfUrl, allowedHostnames) || candidate.officialPdfUrl.length > 500)
  ) {
    return {
      verificationStatus: 'Pending Verification',
      decisionStatus: 'Rejected',
      isPublished: false,
      reasons: ['Non-approved official notification PDF evidence URL.'],
      contradictions,
      organizationConsistent: true,
    };
  }

  if (candidate.noticeKind === 'cancellation') {
    return {
      verificationStatus: 'Cancelled',
      decisionStatus: 'Cancelled',
      isPublished: false,
      reasons: ['Official notice indicates cancellation / withdrawal.'],
      contradictions,
      organizationConsistent: true,
    };
  }

  if (candidate.noticeKind === 'post_application_notice') {
    return {
      verificationStatus: 'Pending Verification',
      decisionStatus: 'Rejected',
      isPublished: false,
      reasons: [
        'Post-application procedural notice (interview schedule, panel, selection list, result, or admit card) cannot be published as a new recruitment advertisement.',
      ],
      contradictions,
      organizationConsistent: true,
    };
  }

  if (candidate.noticeKind === 'vacancy_annexure') {
    return {
      verificationStatus: 'Pending Verification',
      decisionStatus: 'Pending Verification',
      isPublished: false,
      reasons: [
        'Vacancy annexure is supplementary evidence linked to its parent advertisement and cannot be published as a standalone recruitment job.',
      ],
      contradictions,
      organizationConsistent: true,
    };
  }

  const endDate = job?.applicationEndDate ?? '';
  const startDate = job?.applicationStartDate ?? '';
  if (isValidIsoCalendarDate(endDate) && endDate < getTodayIST(now)) {
    return {
      verificationStatus: 'Expired',
      decisionStatus: 'Expired',
      isPublished: false,
      reasons: [`Application closing date (${endDate}) has already passed (IST).`],
      contradictions,
      organizationConsistent: true,
    };
  }

  if (!isAllowedOfficialUrl(candidate.officialUrl, allowedHostnames) || candidate.officialUrl.length > 500) {
    const msg = 'Official source URL is not on an approved official domain (or exceeds 500 chars).';
    reasons.push(msg);
    rejectionReasons.push(msg);
  }
  if (!candidate.officialPdfUrl) {
    reasons.push('Missing official notification PDF evidence URL.');
  } else if (!isAllowedOfficialUrl(candidate.officialPdfUrl, allowedHostnames) || candidate.officialPdfUrl.length > 500) {
    const msg = 'Non-approved official notification PDF evidence URL.';
    reasons.push(msg);
    rejectionReasons.push(msg);
  }
  if (!source.active) {
    reasons.push('Recruitment source is inactive.');
  }

  // Contradiction checks (never auto-verify conflicting age/date/notice fields)
  if (
    typeof job?.minAge === 'number' &&
    typeof job?.maxAgeGeneral === 'number' &&
    job.minAge > job.maxAgeGeneral
  ) {
    const msg = `Contradictory age limits: minAge (${job.minAge}) > maxAgeGeneral (${job.maxAgeGeneral}).`;
    contradictions.push(msg);
    reasons.push(msg);
  }
  if (isValidIsoCalendarDate(startDate) && isValidIsoCalendarDate(endDate) && endDate < startDate) {
    const msg = 'Application closing date precedes application start date.';
    if (!contradictions.includes(msg)) contradictions.push(msg);
    reasons.push(msg);
  }
  if (candidate.contradictions && candidate.contradictions.length > 0) {
    for (const c of candidate.contradictions) {
      if (!reasons.includes(c)) reasons.push(c);
    }
  }

  // Organization consistency check (flag when notice explicitly belongs to a different body)
  if (candidate.mentionedOrganization) {
    const mentionedNorm = candidate.mentionedOrganization.toLowerCase();
    const sourceNorm = `${source.organizationName} ${source.shortCode ?? ''}`.toLowerCase();
    const sameOrg =
      sourceNorm.includes(mentionedNorm) ||
      mentionedNorm.includes(source.organizationName.toLowerCase()) ||
      (source.shortCode ? mentionedNorm.includes(source.shortCode.toLowerCase()) : false) ||
      (source.sourceId === 'src-emp-news'); // Employment News aggregates multiple ministries legitimately
    if (!sameOrg) {
      organizationConsistent = false;
      reasons.push(
        `Organization mismatch: notice references "${candidate.mentionedOrganization}" but source is "${source.organizationName}".`
      );
    }
  }

  const hasAiEvidence = Object.values(candidate.evidence ?? {}).some(
    (entry) => entry && entry.extractionMethod === 'gemini_assisted'
  );
  if (candidate.usedAiExtraction || hasAiEvidence) {
    reasons.push('Contains AI-assisted field extraction; requires verification against official PDF before publishing.');
  }
  if (candidate.aiWarnings?.some((w) => /neutralized suspicious patterns/i.test(w))) {
    reasons.push('Suspicious prompt-injection patterns were detected and neutralized in source text.');
  }
  if (candidate.isCorrigendum) {
    reasons.push('Corrigendum / amendment notice must be reconciled before publishing as standalone verified job.');
  }
  if (!isValidIsoCalendarDate(endDate)) {
    reasons.push('Application closing date is missing, invalid, or uncertain.');
  }
  if (!candidate.advtNumber || candidate.advtNumber.length < 3) {
    reasons.push('Advertisement number could not be deterministically verified.');
  }
  if (
    !candidate.evidence?.title ||
    candidate.evidence.title.confidence !== 'high' ||
    !candidate.evidence?.officialPdfUrl ||
    !isAllowedOfficialUrl(candidate.evidence.title.sourceUrl, allowedHostnames) ||
    !isAllowedOfficialUrl(candidate.evidence.officialPdfUrl.sourceUrl, allowedHostnames)
  ) {
    reasons.push('Mandatory evidence snippets are incomplete or point outside approved official domains.');
  }
  if (isGenericRecruitmentTitle(candidate.title ?? '', source)) {
    reasons.push(
      `Notice title ("${(candidate.title ?? '').slice(0, 60)}") is too generic (organization name, advertisement label, or link label); manual title verification required before publishing.`
    );
  }
  if (
    candidate.evidence?.applicationEndDate &&
    !isAllowedOfficialUrl(candidate.evidence.applicationEndDate.sourceUrl, allowedHostnames)
  ) {
    const msg = 'Closing date evidence source URL is not on an approved official domain.';
    reasons.push(msg);
    rejectionReasons.push(msg);
  }
  if ((candidate.uncertainFields ?? []).some((f) => ['officialPdfUrl', 'applicationEndDate', 'advtNumber'].includes(f))) {
    reasons.push('One or more critical fields are flagged uncertain.');
  }
  if (candidate.pdfCoverage?.truncated && (!isValidIsoCalendarDate(endDate) || !candidate.advtNumber)) {
    reasons.push(
      `PDF extraction was incomplete (${candidate.pdfCoverage.pagesExtracted}/${candidate.pdfCoverage.totalPages} pages extracted); remaining pages require manual check before publishing.`
    );
  }

  if (rejectionReasons.length > 0) {
    return {
      verificationStatus: 'Pending Verification',
      decisionStatus: 'Rejected',
      isPublished: false,
      reasons,
      contradictions,
      organizationConsistent,
    };
  }

  if (reasons.length > 0) {
    return {
      verificationStatus: 'Pending Verification',
      decisionStatus: 'Pending Verification',
      isPublished: false,
      reasons,
      contradictions,
      organizationConsistent,
    };
  }

  return {
    verificationStatus: 'Verified Official Notification',
    decisionStatus: 'Verified Official Notification',
    isPublished: true,
    reasons: [
      `All critical fields deterministically verified against official source ${source.sourceId} (${source.officialWebsite}).`,
    ],
    contradictions: [],
    organizationConsistent: true,
  };
}

export interface ParentMatchResult {
  linkStatus: ParentLinkStatus;
  matchedJob?: JobNotification;
  candidateParentIds: string[];
  reason: string;
}

export interface ControlledExpiredCorrectionDecision {
  eligible: boolean;
  resultingStatus: DataVerificationStatus;
  isPublished: boolean;
  reason: string;
}

/**
 * Evaluates whether an authoritative deadline extension clearly explains an erroneous
 * `Expired` state. Never reactivates `Cancelled` records, never auto-publishes
 * (always yields `Pending Verification` for human sign-off), and requires an explicit
 * amendment publication date on or before the original deadline plus no conflicts.
 */
export function evaluateControlledExpiredCorrection(input: {
  existingJob: Pick<JobNotification, 'verificationStatus' | 'applicationEndDate'>;
  amendmentPublicationDate?: string;
  revisedApplicationEndDate?: string;
  conflicts?: readonly string[];
  now?: Date;
}): ControlledExpiredCorrectionDecision {
  const { existingJob, amendmentPublicationDate, revisedApplicationEndDate, conflicts } = input;
  const today = getTodayIST(input.now ?? new Date());

  if (existingJob.verificationStatus === 'Cancelled') {
    return {
      eligible: false,
      resultingStatus: 'Cancelled',
      isPublished: false,
      reason: 'Cancelled records must never be reactivated by a deadline extension.',
    };
  }
  if (existingJob.verificationStatus !== 'Expired') {
    return {
      eligible: false,
      resultingStatus: existingJob.verificationStatus,
      isPublished: false,
      reason: `Controlled expired correction applies only to Expired records (current status: ${existingJob.verificationStatus}).`,
    };
  }
  if (conflicts && conflicts.length > 0) {
    return {
      eligible: false,
      resultingStatus: 'Expired',
      isPublished: false,
      reason: `Conflicting amendment evidence blocks controlled correction: ${conflicts.join(' ')}`,
    };
  }
  if (!amendmentPublicationDate || !isValidIsoCalendarDate(amendmentPublicationDate)) {
    return {
      eligible: false,
      resultingStatus: 'Expired',
      isPublished: false,
      reason: 'Missing or invalid amendment publication date; cannot prove extension preceded original deadline.',
    };
  }
  if (!existingJob.applicationEndDate || !isValidIsoCalendarDate(existingJob.applicationEndDate)) {
    return {
      eligible: false,
      resultingStatus: 'Expired',
      isPublished: false,
      reason: 'Original closing date missing or invalid; kept Expired for manual review.',
    };
  }
  if (amendmentPublicationDate > existingJob.applicationEndDate) {
    return {
      eligible: false,
      resultingStatus: 'Expired',
      isPublished: false,
      reason: `Extension published (${amendmentPublicationDate}) after original closing date (${existingJob.applicationEndDate}); kept pending manual review without automatic reactivation.`,
    };
  }
  if (!revisedApplicationEndDate || !isValidIsoCalendarDate(revisedApplicationEndDate) || revisedApplicationEndDate < today) {
    return {
      eligible: false,
      resultingStatus: 'Expired',
      isPublished: false,
      reason: `Revised closing date (${revisedApplicationEndDate || 'unset'}) is invalid or already passed (${today}).`,
    };
  }
  return {
    eligible: true,
    resultingStatus: 'Pending Verification',
    isPublished: false,
    reason: `Authoritative extension published ${amendmentPublicationDate} (on/before original deadline ${existingJob.applicationEndDate}) extends deadline to ${revisedApplicationEndDate}; corrected from Expired to Pending Verification (never auto-published).`,
  };
}

function getJobCycleId(job: Pick<JobNotification, 'sourceId' | 'advtNumber' | 'title' | 'officialPdfUrl' | 'officialUrl'>): string {
  return (
    extractIbpsRecruitmentCycleId({
      sourceId: job.sourceId,
      title: job.title,
      officialPdfUrl: job.officialPdfUrl,
      officialUrl: job.officialUrl,
      bodyText: job.advtNumber,
    })?.canonicalId ?? ''
  );
}

/**
 * Matches a corrigendum / amendment notice to its parent recruitment advertisement.
 * Rules:
 *   1. Prefer EXACT normalized advertisement-number match scoped to same source/org.
 *   2. Next, EXACT canonical recruitment-cycle identifier match (e.g. `CRP-CSA-XVI`,
 *      `CRP-PO/MT-XVI`, `CRP-SPL-XVI`, `CRP-RRBs-XV`) scoped to same source/org,
 *      never linking across conflicting advertisement numbers.
 *   3. If > 1 parents match either exact key, report `ambiguous_multiple_parents`.
 *   4. Fall back to identical normalized official PDF URL ONLY when neither advtNumber
 *      nor recruitmentCycleId conflicts.
 *   5. NEVER link a corrigendum to a parent merely because their titles look similar.
 */
export function matchParentAdvertisement(
  candidate: Pick<
    ExtractedNoticeCandidate,
    'sourceId' | 'advtNumber' | 'recruitmentCycleId' | 'officialPdfUrl' | 'title' | 'extractedJob'
  >,
  existingJobs: JobNotification[]
): ParentMatchResult {
  const candSource = (candidate.sourceId ?? '').trim().toLowerCase();
  const candOrg = (candidate.extractedJob?.organization ?? '').trim().toLowerCase();
  const candAdvt = normalizeAdvtNumber(candidate.advtNumber);
  const candCycle =
    normalizeRecruitmentCycleId(candidate.recruitmentCycleId) ||
    extractIbpsRecruitmentCycleId({
      sourceId: candidate.sourceId,
      title: candidate.title,
      officialPdfUrl: candidate.officialPdfUrl,
    })?.canonicalId ||
    '';
  const candPdf = normalizeOfficialPdfUrl(candidate.officialPdfUrl);

  const sameSourceJobs = existingJobs.filter((j) => {
    const jobSource = (j.sourceId ?? '').trim().toLowerCase();
    const jobOrg = (j.organization ?? '').trim().toLowerCase();
    if (candSource && jobSource) return candSource === jobSource;
    return candOrg.length >= 3 && jobOrg === candOrg;
  });

  // 1. Exact normalized advertisement number matching (strictly same source/org)
  if (candAdvt) {
    const exactMatches = sameSourceJobs.filter((j) => normalizeAdvtNumber(j.advtNumber) === candAdvt);
    if (exactMatches.length === 1) {
      return {
        linkStatus: 'linked_exact_advt',
        matchedJob: exactMatches[0],
        candidateParentIds: [exactMatches[0].id],
        reason: `Exact advertisement-number match (${exactMatches[0].advtNumber}) under source ${candidate.sourceId}.`,
      };
    }
    if (exactMatches.length > 1) {
      return {
        linkStatus: 'ambiguous_multiple_parents',
        candidateParentIds: exactMatches.map((j) => j.id),
        reason: `Ambiguous parent: ${exactMatches.length} existing records share advertisement number ${candidate.advtNumber} under source ${candidate.sourceId}.`,
      };
    }
  }

  // 2. Exact canonical recruitment-cycle identifier match (strictly same source/org, no conflicting advtNumber)
  if (candCycle) {
    const cycleMatches = sameSourceJobs.filter((j) => {
      const exCycle = getJobCycleId(j);
      if (!exCycle || exCycle !== candCycle) return false;
      const exAdvt = normalizeAdvtNumber(j.advtNumber);
      if (candAdvt && exAdvt && candAdvt !== exAdvt) return false;
      return true;
    });
    if (cycleMatches.length === 1) {
      return {
        linkStatus: 'linked_exact_cycle',
        matchedJob: cycleMatches[0],
        candidateParentIds: [cycleMatches[0].id],
        reason: `Exact recruitment-cycle match (${candCycle}) under source ${candidate.sourceId}.`,
      };
    }
    if (cycleMatches.length > 1) {
      return {
        linkStatus: 'ambiguous_multiple_parents',
        candidateParentIds: cycleMatches.map((j) => j.id),
        reason: `Ambiguous parent: ${cycleMatches.length} existing records share recruitment cycle ${candCycle} under source ${candidate.sourceId}.`,
      };
    }
  }

  // 3. Identical normalized official PDF URL (ONLY if advtNumber and cycleId do not conflict)
  if (candPdf) {
    const pdfMatches = sameSourceJobs.filter((j) => {
      const exPdf = normalizeOfficialPdfUrl(j.officialPdfUrl);
      if (!exPdf || exPdf !== candPdf) return false;
      const exAdvt = normalizeAdvtNumber(j.advtNumber);
      if (candAdvt && exAdvt && candAdvt !== exAdvt) return false;
      const exCycle = getJobCycleId(j);
      if (candCycle && exCycle && candCycle !== exCycle) return false;
      return true;
    });
    if (pdfMatches.length === 1) {
      return {
        linkStatus: 'linked_pdf_url',
        matchedJob: pdfMatches[0],
        candidateParentIds: [pdfMatches[0].id],
        reason: `Exact official PDF URL match under source ${candidate.sourceId}.`,
      };
    }
    if (pdfMatches.length > 1) {
      return {
        linkStatus: 'ambiguous_multiple_parents',
        candidateParentIds: pdfMatches.map((j) => j.id),
        reason: `Ambiguous parent: ${pdfMatches.length} existing records share official PDF URL under source ${candidate.sourceId}.`,
      };
    }
  }

  // 4. Do NOT link merely because titles look similar!
  return {
    linkStatus: 'unresolved_parent_pending',
    candidateParentIds: [],
    reason: candAdvt
      ? `No existing parent advertisement found for ${candidate.advtNumber} under source ${candidate.sourceId}; held as pending amendment.`
      : candCycle
      ? `No existing parent notification found for recruitment cycle ${candCycle} under source ${candidate.sourceId}; held as pending amendment.`
      : `Amendment lacks an exact advertisement number or recruitment cycle matching an existing parent under source ${candidate.sourceId}; held unresolved for review (title-only linking prohibited).`,
  };
}

/**
 * Reconciles a newly extracted candidate against existing records to prevent
 * duplicates and automatically detect deadline extensions, cancellations, and corrigenda.
 */
export function reconcileCandidateWithExisting(
  candidate: ExtractedNoticeCandidate,
  existingJobs: JobNotification[],
  knownHashes: Set<string>,
  options?: {
    knownAmendmentKeys?: Set<string>;
    latestAppliedAmendmentDateByJobId?: ReadonlyMap<string, string>;
  }
): ReconciliationResult {
  if (knownHashes.has(candidate.contentHash)) {
    return {
      action: 'duplicate',
      reason: 'Exact SHA-256 content hash already exists in repository.',
      isIdempotentRepeat: true,
    };
  }

  // Post-application procedural documents (interview schedules, panels, results, admit cards)
  // must NEVER become new recruitment jobs or reactivate Expired/Cancelled notices.
  if (candidate.noticeKind === 'post_application_notice') {
    return {
      action: 'duplicate',
      reason:
        'Post-application procedural notice (interview schedule, panel, selection list, result, or admit card) ignored as a new recruitment advertisement.',
    };
  }

  const candAdvtNorm = normalizeAdvtNumber(candidate.advtNumber);
  const normalizedCandidatePdf = normalizeOfficialPdfUrl(candidate.officialPdfUrl);

  // Corrigenda / amendments follow strict parent-advertisement linking (NEVER standalone jobs, NEVER title-only links)
  const isAmendmentCandidate =
    candidate.isCorrigendum ||
    candidate.noticeKind === 'deadline_extension' ||
    candidate.noticeKind === 'vacancy_revision' ||
    candidate.noticeKind === 'vacancy_annexure' ||
    candidate.noticeKind === 'cancellation';
  if (isAmendmentCandidate) {
    const amendmentKey = candidate.amendmentDetails?.amendmentKey;
    if (amendmentKey && options?.knownAmendmentKeys?.has(amendmentKey)) {
      return {
        action: 'duplicate',
        reason: `Amendment already processed (idempotent key ${amendmentKey}).`,
        isIdempotentRepeat: true,
      };
    }

    const parentMatch = matchParentAdvertisement(candidate, existingJobs);
    if (parentMatch.linkStatus === 'ambiguous_multiple_parents') {
      return {
        action: 'corrigendum_ambiguous',
        linkStatus: 'ambiguous_multiple_parents',
        candidateParentIds: parentMatch.candidateParentIds,
        reason: parentMatch.reason,
      };
    }
    if (parentMatch.linkStatus === 'unresolved_parent_pending' || !parentMatch.matchedJob) {
      return {
        action: 'corrigendum_unresolved',
        linkStatus: 'unresolved_parent_pending',
        candidateParentIds: [],
        reason: parentMatch.reason,
      };
    }

    const existing = parentMatch.matchedJob;
    const amendmentConflicts = candidate.amendmentDetails?.conflicts ?? [];
    if (amendmentConflicts.length > 0) {
      return {
        action: 'corrigendum_update',
        matchedJobId: existing.id,
        linkStatus: parentMatch.linkStatus,
        conflicts: amendmentConflicts,
        reason: `Conflicting amendment values detected for ${existing.id}; held pending review without overwriting existing values: ${amendmentConflicts.join(' ')}`,
        updatedFields: {
          verificationNotes: `Conflicting corrigendum flagged for review (${candidate.title}): ${amendmentConflicts.join(' ')} (${candidate.officialUrl})`,
        },
      };
    }

    // Handle cancellation notice (high-confidence match only; never overwrite already Cancelled/Expired)
    if (candidate.noticeKind === 'cancellation') {
      if (existing.verificationStatus === 'Cancelled' || existing.verificationStatus === 'Expired') {
        return {
          action: 'duplicate',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          reason: `Cancellation notice matched already-${existing.verificationStatus} job ${existing.id}; status preserved.`,
        };
      }
      return {
        action: 'corrigendum_cancellation',
        matchedJobId: existing.id,
        linkStatus: parentMatch.linkStatus,
        reason: `Cancellation notice matched existing job ${existing.id} (${parentMatch.reason}).`,
        updatedFields: {
          verificationStatus: 'Cancelled',
          recruitmentStatus: 'Cancelled',
          isPublished: false,
          verificationNotes: `Cancelled via official notice: ${candidate.title} (${candidate.officialUrl})`,
        },
      };
    }

    // Handle supplementary vacancy annexure (associate with parent; NEVER double-add or overwrite on conflict)
    if (candidate.noticeKind === 'vacancy_annexure') {
      const breakdown = candidate.vacancyBreakdown ?? candidate.amendmentDetails?.vacancyBreakdown;
      const annexureConflicts: string[] = [...(breakdown?.conflicts ?? [])];
      if (
        breakdown?.declaredTotal !== undefined &&
        typeof existing.vacancies === 'number' &&
        existing.vacancies > 0 &&
        breakdown.declaredTotal !== existing.vacancies
      ) {
        annexureConflicts.push(
          `Vacancy annexure declared total (${breakdown.declaredTotal}) conflicts with parent advertisement vacancies (${existing.vacancies}) without explicit revision wording; held pending review without overwriting.`
        );
      }
      if (annexureConflicts.length > 0) {
        return {
          action: 'corrigendum_update',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          conflicts: annexureConflicts,
          reason: `Vacancy annexure conflict for ${existing.id}; existing vacancies (${existing.vacancies ?? 'unset'}) preserved: ${annexureConflicts.join(' ')}`,
          updatedFields: {
            verificationNotes: `Vacancy annexure conflict flagged for review (${candidate.title}): ${annexureConflicts.join(' ')} (${candidate.officialUrl})`,
          },
        };
      }
      const parts: string[] = [];
      if (breakdown?.declaredTotal !== undefined) parts.push(`declaredTotal=${breakdown.declaredTotal}`);
      if (breakdown?.categoryWise.length) parts.push(`categories=${breakdown.categoryWise.length}`);
      if (breakdown?.stateWise.length) parts.push(`states=${breakdown.stateWise.length}`);
      if (breakdown?.regionWise.length) parts.push(`regions=${breakdown.regionWise.length}`);
      if (breakdown?.bankWise.length) parts.push(`banks=${breakdown.bankWise.length}`);
      if (breakdown?.postWise.length) parts.push(`posts=${breakdown.postWise.length}`);
      const detail = parts.length > 0 ? parts.join(', ') : 'supplementary breakdown';
      return {
        action: 'corrigendum_update',
        matchedJobId: existing.id,
        linkStatus: parentMatch.linkStatus,
        reason: `Vacancy annexure associated with parent ${existing.id} (${detail}); existing total preserved without double-counting.`,
        updatedFields: {
          verificationNotes: `Supplementary vacancy annexure linked (${detail}): ${candidate.title} (${candidate.officialUrl})`,
        },
      };
    }

    // Chronological guard: if an older-dated amendment arrives after a newer applied amendment,
    // record it in history without rolling back the newer revision.
    const incomingDate = candidate.amendmentDetails?.amendmentPublicationDate || candidate.publicationDate || '';
    const latestAppliedDate = options?.latestAppliedAmendmentDateByJobId?.get(existing.id) ?? '';
    const isOlderThanLatest =
      Boolean(incomingDate && latestAppliedDate) &&
      isValidIsoCalendarDate(incomingDate) &&
      isValidIsoCalendarDate(latestAppliedDate) &&
      incomingDate < latestAppliedDate;

    // Handle deadline extension / revision with real calendar-date validation.
    const newEndDate =
      candidate.amendmentDetails?.revisedApplicationEndDate || candidate.extractedJob?.applicationEndDate;
    const isValidNewEndDate = Boolean(newEndDate && isValidIsoCalendarDate(newEndDate));
    const startDateValid =
      !existing.applicationStartDate ||
      !isValidIsoCalendarDate(existing.applicationStartDate) ||
      !newEndDate ||
      newEndDate >= existing.applicationStartDate;
    const hasExplicitRevisedDeadline = Boolean(candidate.amendmentDetails?.revisedApplicationEndDate);
    if ((candidate.noticeKind === 'deadline_extension' || hasExplicitRevisedDeadline) && newEndDate) {
      if (!isValidNewEndDate) {
        const msg = `Invalid revised closing calendar date (${newEndDate}); existing deadline (${existing.applicationEndDate || 'unset'}) preserved for manual review.`;
        return {
          action: 'corrigendum_update',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          conflicts: [msg],
          reason: msg,
          updatedFields: {
            verificationNotes: `Invalid corrigendum deadline flagged for review (${newEndDate}): ${candidate.title} (${candidate.officialUrl})`,
          },
        };
      }
      if (!startDateValid) {
        const msg = `Revised closing date (${newEndDate}) precedes parent application start date (${existing.applicationStartDate}); existing deadline preserved for manual review.`;
        return {
          action: 'corrigendum_update',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          conflicts: [msg],
          reason: msg,
          updatedFields: {
            verificationNotes: `Contradictory corrigendum deadline flagged for review (${newEndDate} < ${existing.applicationStartDate}): ${candidate.title} (${candidate.officialUrl})`,
          },
        };
      }
    }
    if (
      (candidate.noticeKind === 'deadline_extension' || (candidate.isCorrigendum && hasExplicitRevisedDeadline)) &&
      newEndDate &&
      isValidNewEndDate &&
      startDateValid &&
      newEndDate !== existing.applicationEndDate
    ) {
      if (isOlderThanLatest) {
        return {
          action: 'corrigendum_update',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          reason: `Earlier-dated amendment (${incomingDate} < ${latestAppliedDate}) mentions deadline ${newEndDate}; retained in history without rolling back newer revision on ${existing.id}.`,
          updatedFields: {
            verificationNotes: `Historical amendment (${incomingDate}) noted with deadline ${newEndDate}; newer revision (${latestAppliedDate}) preserved: ${candidate.title} (${candidate.officialUrl})`,
          },
        };
      }
      if (existing.verificationStatus === 'Cancelled' || existing.verificationStatus === 'Expired') {
        return {
          action: 'corrigendum_update',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          reason: `Corrigendum mentions new closing date ${newEndDate} for ${existing.verificationStatus} job ${existing.id}; refusing automatic reactivation (manual review required).`,
          updatedFields: {
            verificationNotes: `Deadline extension (${newEndDate}) detected on ${existing.verificationStatus} job; status NOT reactivated automatically: ${candidate.title} (${candidate.officialUrl})`,
          },
        };
      }
      return {
        action: 'corrigendum_deadline_change',
        matchedJobId: existing.id,
        linkStatus: parentMatch.linkStatus,
        reason: `Deadline changed from ${existing.applicationEndDate || 'unset'} to ${newEndDate}.`,
        updatedFields: {
          applicationEndDate: newEndDate,
          verificationNotes: `Deadline updated via corrigendum (${existing.applicationEndDate || 'unset'} -> ${newEndDate}): ${candidate.title} (${candidate.officialUrl})`,
        },
      };
    }

    // Handle deterministic vacancy revision (never update from AI-assisted guesses)
    const revisedVacancies =
      candidate.amendmentDetails?.revisedVacancies ?? candidate.extractedJob?.vacancies;
    const vacancyEv = candidate.evidence?.vacancies;
    const hasDeterministicVacEvidence =
      candidate.amendmentDetails?.revisedVacancies !== undefined ||
      (vacancyEv?.confidence === 'high' && vacancyEv.extractionMethod !== 'gemini_assisted');
    const hasExplicitRevisedVacancies = candidate.amendmentDetails?.revisedVacancies !== undefined;
    if (
      (candidate.noticeKind === 'vacancy_revision' || (candidate.isCorrigendum && hasExplicitRevisedVacancies)) &&
      typeof revisedVacancies === 'number' &&
      Number.isInteger(revisedVacancies) &&
      revisedVacancies > 0 &&
      revisedVacancies <= 2_000_000 &&
      revisedVacancies !== existing.vacancies &&
      !candidate.usedAiExtraction &&
      hasDeterministicVacEvidence
    ) {
      if (isOlderThanLatest) {
        return {
          action: 'corrigendum_update',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          reason: `Earlier-dated amendment (${incomingDate} < ${latestAppliedDate}) mentions vacancies ${revisedVacancies}; retained in history without rolling back newer revision on ${existing.id}.`,
          updatedFields: {
            verificationNotes: `Historical amendment (${incomingDate}) noted vacancies=${revisedVacancies}; newer revision (${latestAppliedDate}) preserved: ${candidate.title} (${candidate.officialUrl})`,
          },
        };
      }
      if (existing.verificationStatus === 'Cancelled' || existing.verificationStatus === 'Expired') {
        return {
          action: 'corrigendum_update',
          matchedJobId: existing.id,
          linkStatus: parentMatch.linkStatus,
          reason: `Vacancy revision (${revisedVacancies}) detected on ${existing.verificationStatus} job ${existing.id}; status and counts preserved for manual review.`,
          updatedFields: {
            verificationNotes: `Vacancy revision (${revisedVacancies}) noted on ${existing.verificationStatus} job; NOT reactivated: ${candidate.title} (${candidate.officialUrl})`,
          },
        };
      }
      return {
        action: 'corrigendum_update',
        matchedJobId: existing.id,
        linkStatus: parentMatch.linkStatus,
        reason: `Vacancies revised from ${existing.vacancies ?? 'unset'} to ${revisedVacancies}.`,
        updatedFields: {
          vacancies: revisedVacancies,
          verificationNotes: `Vacancies revised (${existing.vacancies ?? 'unset'} -> ${revisedVacancies}) via official notice: ${candidate.title} (${candidate.officialUrl})`,
        },
      };
    }

    return {
      action: 'corrigendum_update',
      matchedJobId: existing.id,
      linkStatus: parentMatch.linkStatus,
      reason: `Corrigendum matched existing job ${existing.id} (${parentMatch.reason}).`,
      updatedFields: {
        verificationNotes: `Corrigendum detected: ${candidate.title} (${candidate.officialUrl})`,
      },
    };
  }

  // Non-corrigendum stable-identity matching:
  // 1) Exact same source + same normalized advtNumber -> duplicate (even if title AND PDF path changed!)
  // 2) Exact same source + same normalized recruitmentCycleId (without conflicting advtNumbers) -> duplicate
  // 3) Different non-empty advtNumbers or recruitmentCycleIds -> NEVER merge even if titles look identical!
  const candCycleNormEarly = normalizeRecruitmentCycleId(candidate.recruitmentCycleId);
  const candSourceNorm = (candidate.sourceId ?? '').trim().toLowerCase();
  if (candSourceNorm && candAdvtNorm) {
    const exactAdvtExisting = existingJobs.find(
      (j) =>
        (j.sourceId ?? '').trim().toLowerCase() === candSourceNorm &&
        normalizeAdvtNumber(j.advtNumber) === candAdvtNorm
    );
    if (exactAdvtExisting) {
      return {
        action: 'duplicate',
        matchedJobId: exactAdvtExisting.id,
        reason: `Same source and normalized advertisement number (${candidate.advtNumber}); deduplicated against ${exactAdvtExisting.id}.`,
      };
    }
  }
  if (candSourceNorm && candCycleNormEarly) {
    const exactCycleExisting = existingJobs.find((j) => {
      if ((j.sourceId ?? '').trim().toLowerCase() !== candSourceNorm) return false;
      const exCycle = getJobCycleId(j);
      if (!exCycle || exCycle !== candCycleNormEarly) return false;
      const exAdvt = normalizeAdvtNumber(j.advtNumber);
      if (candAdvtNorm && exAdvt && candAdvtNorm !== exAdvt) return false;
      return true;
    });
    if (exactCycleExisting) {
      return {
        action: 'duplicate',
        matchedJobId: exactCycleExisting.id,
        reason: `Same source and normalized recruitment cycle (${candCycleNormEarly}); deduplicated against ${exactCycleExisting.id}.`,
      };
    }
  }

  const normalizedExistingJobs = existingJobs.map((j) =>
    j.officialPdfUrl
      ? { ...j, officialPdfUrl: normalizeOfficialPdfUrl(j.officialPdfUrl) || j.officialPdfUrl }
      : j
  );
  const matches = detectDuplicateJobs(
    {
      id: '__candidate__',
      title: candidate.title,
      postName: candidate.extractedJob?.postName,
      organization: candidate.extractedJob?.organization ?? '',
      sourceId: candidate.sourceId,
      advtNumber: candidate.advtNumber,
      officialPdfUrl: normalizedCandidatePdf || candidate.officialPdfUrl,
      applicationEndDate: candidate.extractedJob?.applicationEndDate ?? '',
    },
    normalizedExistingJobs
  );

  if (matches.length === 0) {
    return {
      action: 'new',
      reason: 'No matching notification found in existing records.',
    };
  }

  const best = matches[0];
  const existing = existingJobs.find((j) => j.id === best.jobId);
  if (!existing) {
    return { action: 'new', reason: 'Matched ID no longer present.' };
  }

  // Guard: two DISTINCT real advertisement numbers OR distinct recruitment cycles must NEVER be merged as duplicates
  const existingAdvtNorm = normalizeAdvtNumber(existing.advtNumber);
  if (candAdvtNorm && existingAdvtNorm && candAdvtNorm !== existingAdvtNorm) {
    return {
      action: 'new',
      reason: `Distinct advertisement numbers (${candidate.advtNumber} vs ${existing.advtNumber}); kept as separate recruitment records.`,
    };
  }
  const candCycleNorm = normalizeRecruitmentCycleId(candidate.recruitmentCycleId);
  const existingCycleNorm = getJobCycleId(existing);
  if (candCycleNorm && existingCycleNorm && candCycleNorm !== existingCycleNorm) {
    return {
      action: 'new',
      reason: `Distinct recruitment cycles (${candCycleNorm} vs ${existingCycleNorm}); kept as separate recruitment records.`,
    };
  }

  // Draft-followed-by-final with exact same normalized advtNumber under same source -> duplicate (no duplicate vacancy!)
  if (candAdvtNorm && existingAdvtNorm && candAdvtNorm === existingAdvtNorm && candidate.sourceId === existing.sourceId) {
    return {
      action: 'duplicate',
      matchedJobId: existing.id,
      reason: `Same source and normalized advertisement number (${candidate.advtNumber}); deduplicated against ${existing.id}.`,
    };
  }

  // Require a strong match (advtNumber=60 or identical PDF=55, or title+deadline>=55)
  if (best.score < 55) {
    return {
      action: 'new',
      reason: `Weak similarity only (score ${best.score} < 55); refusing to mutate existing job ${existing.id}.`,
    };
  }

  // High-confidence non-corrigendum match is a duplicate
  return {
    action: 'duplicate',
    matchedJobId: existing.id,
    reason: `Duplicate of ${existing.id}: ${best.reasons.join('; ')}.`,
  };
}

/**
 * Automatically sweeps open records whose closing date (IST) has passed,
 * marking them Expired and recording an audit entry in verificationHistory.
 */
export function sweepExpiredJobs(
  jobs: JobNotification[],
  now: Date = new Date()
): { updated: JobNotification[]; events: JobChangeEvent[] } {
  const today = getTodayIST(now);
  const updated: JobNotification[] = [];
  const events: JobChangeEvent[] = [];

  for (const job of jobs) {
    if (
      job.verificationStatus === 'Sample / Demo Data' ||
      job.verificationStatus === 'Expired' ||
      job.verificationStatus === 'Cancelled'
    ) {
      continue;
    }
    if (!isJobActive(job, now) && job.applicationEndDate && job.applicationEndDate < today) {
      const expiredNote = `Application window closed on ${job.applicationEndDate} (IST).`;
      updated.push({
        ...job,
        verificationStatus: 'Expired',
        recruitmentStatus: 'Closed',
        updatedAt: now.toISOString(),
        verificationHistory: [
          ...(job.verificationHistory ?? []),
          {
            status: 'Expired' as const,
            action: 'expired' as const,
            note: expiredNote.slice(0, 300),
            byUid: 'system-automated-scanner',
            byEmail: 'automated-scanner@system',
            at: now.toISOString(),
          },
        ].slice(-25),
      });
      events.push({
        eventId: `expired-${job.id}`,
        type: 'status_expired',
        jobId: job.id,
        jobTitle: job.title,
        shortOrg: job.shortOrg,
        summary: expiredNote,
        officialUrl: job.officialUrl,
        date: today,
      });
    }
  }

  return { updated, events };
}
