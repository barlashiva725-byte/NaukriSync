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
import type {
  ExtractedNoticeCandidate,
  JobChangeEvent,
  ReconciliationResult,
  ScanSourceRecord,
} from './scannerConfig';

export interface VerificationDecision {
  verificationStatus: DataVerificationStatus;
  isPublished: boolean;
  reasons: string[];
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

/**
 * Evaluates whether a discovered candidate meets every criterion to be
 * labeled `Verified Official Notification` automatically.
 */
export function verifyCandidateEvidence(
  candidate: ExtractedNoticeCandidate,
  source: ScanSourceRecord,
  now: Date = new Date(),
  allowedHostnames?: ReadonlySet<string>
): VerificationDecision {
  const reasons: string[] = [];
  const job = candidate.extractedJob;

  if (job?.verificationStatus === 'Sample / Demo Data') {
    return {
      verificationStatus: 'Sample / Demo Data',
      isPublished: false,
      reasons: ['Sample / Demo records can never be promoted as verified official notifications.'],
    };
  }

  if (candidate.noticeKind === 'cancellation') {
    return {
      verificationStatus: 'Cancelled',
      isPublished: false,
      reasons: ['Official notice indicates cancellation / withdrawal.'],
    };
  }

  const endDate = job?.applicationEndDate ?? '';
  const startDate = job?.applicationStartDate ?? '';
  if (isValidIsoCalendarDate(endDate) && endDate < getTodayIST(now)) {
    return {
      verificationStatus: 'Expired',
      isPublished: false,
      reasons: [`Application closing date (${endDate}) has already passed (IST).`],
    };
  }

  if (!isAllowedOfficialUrl(candidate.officialUrl, allowedHostnames) || candidate.officialUrl.length > 500) {
    reasons.push('Official source URL is not on an approved official domain (or exceeds 500 chars).');
  }
  if (!isAllowedOfficialUrl(candidate.officialPdfUrl, allowedHostnames) || candidate.officialPdfUrl.length > 500) {
    reasons.push('Missing or non-approved official notification PDF evidence URL.');
  }
  if (!source.active) {
    reasons.push('Recruitment source is inactive.');
  }
  const hasAiEvidence = Object.values(candidate.evidence ?? {}).some(
    (entry) => entry && entry.extractionMethod === 'gemini_assisted'
  );
  if (candidate.usedAiExtraction || hasAiEvidence) {
    reasons.push('Contains AI-assisted field extraction; requires verification against official PDF before publishing.');
  }
  if (candidate.isCorrigendum) {
    reasons.push('Corrigendum / amendment notice must be reconciled before publishing as standalone verified job.');
  }
  if (!isValidIsoCalendarDate(endDate)) {
    reasons.push('Application closing date is missing, invalid, or uncertain.');
  }
  if (isValidIsoCalendarDate(startDate) && isValidIsoCalendarDate(endDate) && endDate < startDate) {
    reasons.push('Application closing date precedes application start date.');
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
  if (
    candidate.evidence?.applicationEndDate &&
    !isAllowedOfficialUrl(candidate.evidence.applicationEndDate.sourceUrl, allowedHostnames)
  ) {
    reasons.push('Closing date evidence source URL is not on an approved official domain.');
  }
  if ((candidate.uncertainFields ?? []).some((f) => ['officialPdfUrl', 'applicationEndDate', 'advtNumber'].includes(f))) {
    reasons.push('One or more critical fields are flagged uncertain.');
  }

  if (reasons.length > 0) {
    return {
      verificationStatus: 'Pending Verification',
      isPublished: false,
      reasons,
    };
  }

  return {
    verificationStatus: 'Verified Official Notification',
    isPublished: true,
    reasons: [
      `All critical fields deterministically verified against official source ${source.sourceId} (${source.officialWebsite}).`,
    ],
  };
}

/**
 * Reconciles a newly extracted candidate against existing records to prevent
 * duplicates and automatically detect deadline extensions, cancellations, and corrigenda.
 */
export function reconcileCandidateWithExisting(
  candidate: ExtractedNoticeCandidate,
  existingJobs: JobNotification[],
  knownHashes: Set<string>
): ReconciliationResult {
  if (knownHashes.has(candidate.contentHash)) {
    return {
      action: 'duplicate',
      reason: 'Exact SHA-256 content hash already exists in repository.',
    };
  }

  // Match against existing catalog records using advtNumber, PDF URL, and org+title similarity
  const matches = detectDuplicateJobs(
    {
      id: '__candidate__',
      title: candidate.title,
      postName: candidate.extractedJob?.postName,
      organization: candidate.extractedJob?.organization ?? '',
      sourceId: candidate.sourceId,
      advtNumber: candidate.advtNumber,
      officialPdfUrl: candidate.officialPdfUrl,
      applicationEndDate: candidate.extractedJob?.applicationEndDate ?? '',
    },
    existingJobs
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

  // Require a strong match (advtNumber=60 or identical PDF=55, or title+deadline>=55)
  // before modifying, extending, or cancelling an existing job record.
  if (best.score < 55) {
    return {
      action: 'new',
      reason: `Weak similarity only (score ${best.score} < 55); refusing to mutate existing job ${existing.id}.`,
    };
  }

  // Handle cancellation notice (high-confidence match only; never overwrite already Cancelled/Expired)
  if (candidate.noticeKind === 'cancellation') {
    if (existing.verificationStatus === 'Cancelled' || existing.verificationStatus === 'Expired') {
      return {
        action: 'duplicate',
        matchedJobId: existing.id,
        reason: `Cancellation notice matched already-${existing.verificationStatus} job ${existing.id}; status preserved.`,
      };
    }
    return {
      action: 'corrigendum_cancellation',
      matchedJobId: existing.id,
      reason: `Cancellation notice matched existing job ${existing.id} (score ${best.score}; ${best.reasons.join('; ')}).`,
      updatedFields: {
        verificationStatus: 'Cancelled',
        recruitmentStatus: 'Cancelled',
        isPublished: false,
        verificationNotes: `Cancelled via official notice: ${candidate.title} (${candidate.officialUrl})`,
      },
    };
  }

  // Handle deadline extension / revision with real calendar-date validation.
  // Never silently reactivate Expired or Cancelled jobs!
  const newEndDate = candidate.extractedJob?.applicationEndDate;
  const startDateValid =
    !existing.applicationStartDate ||
    !isValidIsoCalendarDate(existing.applicationStartDate) ||
    !newEndDate ||
    newEndDate >= existing.applicationStartDate;
  if (
    candidate.noticeKind === 'deadline_extension' &&
    newEndDate &&
    isValidIsoCalendarDate(newEndDate) &&
    startDateValid &&
    newEndDate !== existing.applicationEndDate
  ) {
    if (existing.verificationStatus === 'Cancelled' || existing.verificationStatus === 'Expired') {
      return {
        action: 'corrigendum_update',
        matchedJobId: existing.id,
        reason: `Corrigendum mentions new closing date ${newEndDate} for ${existing.verificationStatus} job ${existing.id}; refusing automatic reactivation (manual review required).`,
        updatedFields: {
          verificationNotes: `Deadline extension (${newEndDate}) detected on ${existing.verificationStatus} job; status NOT reactivated automatically: ${candidate.title} (${candidate.officialUrl})`,
        },
      };
    }
    return {
      action: 'corrigendum_deadline_change',
      matchedJobId: existing.id,
      reason: `Deadline changed from ${existing.applicationEndDate || 'unset'} to ${newEndDate}.`,
      updatedFields: {
        applicationEndDate: newEndDate,
        verificationNotes: `Deadline updated via corrigendum: ${candidate.title} (${candidate.officialUrl})`,
      },
    };
  }

  // Handle deterministic vacancy revision (never update from AI-assisted guesses)
  const revisedVacancies = candidate.extractedJob?.vacancies;
  const vacancyEv = candidate.evidence?.vacancies;
  if (
    candidate.noticeKind === 'vacancy_revision' &&
    typeof revisedVacancies === 'number' &&
    Number.isInteger(revisedVacancies) &&
    revisedVacancies > 0 &&
    revisedVacancies <= 2_000_000 &&
    revisedVacancies !== existing.vacancies &&
    !candidate.usedAiExtraction &&
    vacancyEv?.confidence === 'high' &&
    vacancyEv.extractionMethod !== 'gemini_assisted'
  ) {
    return {
      action: 'corrigendum_update',
      matchedJobId: existing.id,
      reason: `Vacancies revised from ${existing.vacancies ?? 'unset'} to ${revisedVacancies}.`,
      updatedFields: {
        vacancies: revisedVacancies,
        verificationNotes: `Vacancies revised to ${revisedVacancies} via official notice: ${candidate.title} (${candidate.officialUrl})`,
      },
    };
  }

  // Handle general corrigendum / addendum
  if (candidate.isCorrigendum) {
    return {
      action: 'corrigendum_update',
      matchedJobId: existing.id,
      reason: `Corrigendum matched existing job ${existing.id} (score ${best.score}; ${best.reasons.join('; ')}).`,
      updatedFields: {
        verificationNotes: `Corrigendum detected: ${candidate.title} (${candidate.officialUrl})`,
      },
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
