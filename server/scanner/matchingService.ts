/**
 * Server-Side Personalized Eligibility Matching & Daily Alert Deduplication
 *
 * Reuses the exact `evaluateEligibility()` engine from `src/utils/eligibility.ts`
 * so backend batch matching and frontend explanations always agree.
 */

import { evaluateEligibility, formatIndianDate, getTodayIST } from '../../src/utils/eligibility';
import { isJobActive } from '../../src/utils/jobValidation';
import type { EligibilityResult, JobNotification } from '../../src/types';
import {
  SCANNER_CONFIG,
  type DailyUserAlert,
  type JobChangeEvent,
  type RegisteredUserRecord,
} from './scannerConfig';

export type MatchClassification =
  | 'eligible'
  | 'potentially_eligible'
  | 'ineligible'
  | 'insufficient_information';

export interface MatchRecord {
  userId: string;
  jobId: string;
  jobTitle: string;
  shortOrg: string;
  verificationStatus: JobNotification['verificationStatus'];
  classification: MatchClassification;
  eligibilityStatus: EligibilityResult['status'];
  headlineReason: string;
  matchedConditions: string[];
  failedConditions: string[];
  missingInformation: string[];
  conflicts: string[];
  officialUrl: string;
  authority: 'deterministic_rule_engine';
  evaluatedAt: string;
}

export interface UserJobMatch {
  jobId: string;
  jobTitle: string;
  shortOrg: string;
  verificationStatus: JobNotification['verificationStatus'];
  classification: MatchClassification;
  conflicts: string[];
  result: EligibilityResult;
}

/**
 * Checks whether a job record contains contradictory or incomplete mandatory
 * criteria that must never be silently treated as confirmed eligibility.
 */
export function detectConflictingJobRequirements(job: JobNotification): string[] {
  const conflicts: string[] = [];
  if (job.minAge !== null && job.maxAgeGeneral !== null && job.minAge > job.maxAgeGeneral) {
    conflicts.push(
      `Conflicting age limits: minimum age (${job.minAge}) exceeds maximum general age (${job.maxAgeGeneral}).`
    );
  }
  if (
    job.applicationStartDate &&
    job.applicationEndDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(job.applicationStartDate) &&
    /^\d{4}-\d{2}-\d{2}$/.test(job.applicationEndDate) &&
    job.applicationEndDate < job.applicationStartDate
  ) {
    conflicts.push(
      `Conflicting dates: closing date (${job.applicationEndDate}) precedes opening date (${job.applicationStartDate}).`
    );
  }
  if (
    (job.minAge !== null || job.maxAgeGeneral !== null) &&
    (!job.ageCutoffDate || !/^\d{4}-\d{2}-\d{2}$/.test(job.ageCutoffDate))
  ) {
    conflicts.push('Official age cutoff date is missing; age eligibility cannot be finalized.');
  }
  if (
    job.minPercentageGeneral > 0 &&
    job.minPercentageReserved > job.minPercentageGeneral
  ) {
    conflicts.push(
      `Unusual percentage threshold: reserved (${job.minPercentageReserved}%) exceeds general (${job.minPercentageGeneral}%).`
    );
  }
  return conflicts;
}

function isAgeFailureMessage(msg: string): boolean {
  return /\bage\b/i.test(msg);
}

function classifyMatchResult(
  job: JobNotification,
  rawResult: EligibilityResult,
  conflicts: string[]
): { classification: MatchClassification; headlineReason: string } {
  const hasAgeContradiction =
    job.minAge !== null && job.maxAgeGeneral !== null && job.minAge > job.maxAgeGeneral;
  const hasPercentageContradiction =
    job.minPercentageGeneral > 0 && job.minPercentageReserved > job.minPercentageGeneral;

  // Filter out failures that come solely from a contradictory rule on the job itself.
  // All trustworthy mandatory failures (branch, degree, nationality, gender, non-conflicting age/%)
  // remain strictly disqualifying.
  const trustworthyFailures = rawResult.failedConditions.filter((msg) => {
    if (hasAgeContradiction && isAgeFailureMessage(msg)) return false;
    if (hasPercentageContradiction && /\baggregate\b|\bpercentage\b/i.test(msg)) return false;
    return true;
  });

  if (
    trustworthyFailures.length > 0 ||
    (rawResult.status === 'not_eligible' && !hasAgeContradiction && !hasPercentageContradiction)
  ) {
    return {
      classification: 'ineligible',
      headlineReason: trustworthyFailures[0] || rawResult.headlineReason,
    };
  }

  if (rawResult.missingInformation.length > 0) {
    return {
      classification: 'insufficient_information',
      headlineReason: `Missing required profile information: ${rawResult.missingInformation.join(', ')}.`,
    };
  }

  if (
    conflicts.length > 0 ||
    rawResult.status === 'manual_verification' ||
    rawResult.status === 'not_eligible' ||
    job.verificationStatus !== 'Verified Official Notification'
  ) {
    let headlineReason = rawResult.headlineReason;
    if (conflicts.length > 0) {
      headlineReason = conflicts[0];
    } else if (job.verificationStatus !== 'Verified Official Notification') {
      headlineReason = `Notice status is ${job.verificationStatus}; requires verification before confirming eligibility.`;
    }
    return { classification: 'potentially_eligible', headlineReason };
  }

  return { classification: 'eligible', headlineReason: rawResult.headlineReason };
}

/**
 * Evaluates a single user profile against a job using the canonical
 * `evaluateEligibility()` engine, enforcing strict mandatory-failure priority,
 * unknown-data conservatism, and conflicting-requirement checks.
 */
export function evaluateMatchForUser(
  user: RegisteredUserRecord,
  job: JobNotification,
  now: Date = new Date()
): MatchRecord {
  const rawResult = evaluateEligibility(user.profile, job, now);
  const conflicts = detectConflictingJobRequirements(job);
  const { classification, headlineReason } = classifyMatchResult(job, rawResult, conflicts);
  const missingInformation = [...rawResult.missingInformation];

  return {
    userId: user.uid,
    jobId: job.id,
    jobTitle: job.title,
    shortOrg: job.shortOrg,
    verificationStatus: job.verificationStatus,
    classification,
    eligibilityStatus: rawResult.status,
    headlineReason,
    matchedConditions: [...rawResult.matchedConditions],
    failedConditions: [...rawResult.failedConditions],
    missingInformation,
    conflicts,
    officialUrl: job.officialUrl,
    authority: 'deterministic_rule_engine',
    evaluatedAt: now.toISOString(),
  };
}

export interface AlertGenerationStats {
  totalGenerated: number;
  newMatches: number;
  deadlines: number;
  corrigenda: number;
  statusChanges: number;
  duplicatesPrevented: number;
}

const SUBMITTED_STAGES = new Set(['applied', 'admit_card', 'result', 'archived']);

/**
 * Evaluates all active, non-demo official recruitment records against one user's profile.
 * By default, only `Verified Official Notification` records are returned as matchable jobs.
 */
export function matchJobsForUser(
  user: RegisteredUserRecord,
  jobs: JobNotification[],
  options?: { now?: Date; includePending?: boolean }
): UserJobMatch[] {
  const now = options?.now ?? new Date();
  const includePending = options?.includePending ?? false;
  const matches: UserJobMatch[] = [];

  for (const job of jobs) {
    if (job.verificationStatus === 'Sample / Demo Data') continue;
    if (job.verificationStatus === 'Expired' || job.verificationStatus === 'Cancelled') continue;
    if (!includePending && job.verificationStatus !== 'Verified Official Notification') continue;
    if (!isJobActive(job, now)) continue;

    const result = evaluateEligibility(user.profile, job, now);
    const conflicts = detectConflictingJobRequirements(job);
    const { classification } = classifyMatchResult(job, result, conflicts);
    matches.push({
      jobId: job.id,
      jobTitle: job.title,
      shortOrg: job.shortOrg,
      verificationStatus: job.verificationStatus,
      classification,
      conflicts,
      result,
    });
  }

  return matches;
}

/**
 * Generates traceable, deterministic MatchRecord entries across users and active
 * non-demo jobs without fabricating match percentages or overriding mandatory failures.
 */
export function generateMatchRecords(
  users: RegisteredUserRecord[],
  jobs: JobNotification[],
  options?: { now?: Date; includePending?: boolean }
): MatchRecord[] {
  const now = options?.now ?? new Date();
  const includePending = options?.includePending ?? false;
  const records: MatchRecord[] = [];

  for (const user of users) {
    for (const job of jobs) {
      if (job.verificationStatus === 'Sample / Demo Data') continue;
      if (job.verificationStatus === 'Expired' || job.verificationStatus === 'Cancelled') continue;
      if (!includePending && job.verificationStatus !== 'Verified Official Notification') continue;
      if (!isJobActive(job, now)) continue;
      records.push(evaluateMatchForUser(user, job, now));
    }
  }
  return records;
}

/**
 * Generates deterministic, deduplicated daily personalized alerts for registered users.
 * Running this repeatedly on the same day never duplicates previously emitted alerts.
 */
export function generateDailyUserAlerts(
  users: RegisteredUserRecord[],
  jobs: JobNotification[],
  changeEvents: JobChangeEvent[],
  now: Date = new Date()
): { alerts: DailyUserAlert[]; stats: AlertGenerationStats } {
  const today = getTodayIST(now);
  const createdAt = now.toISOString();
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const alerts: DailyUserAlert[] = [];
  const stats: AlertGenerationStats = {
    totalGenerated: 0,
    newMatches: 0,
    deadlines: 0,
    corrigenda: 0,
    statusChanges: 0,
    duplicatesPrevented: 0,
  };

  for (const user of users) {
    const existingIds = new Set(user.existingAlertIds ?? []);
    const tracked = user.trackedStages ?? {};

    const pushAlert = (alert: DailyUserAlert, bucket: 'newMatches' | 'deadlines' | 'corrigenda' | 'statusChanges') => {
      if (existingIds.has(alert.id)) {
        stats.duplicatesPrevented++;
        return;
      }
      existingIds.add(alert.id);
      alerts.push(alert);
      stats.totalGenerated++;
      stats[bucket]++;
    };

    // 1. Verified eligible new job matches + approaching deadline reminders
    const matches = matchJobsForUser(user, jobs, { now, includePending: false });
    for (const match of matches) {
      const job = jobsById.get(match.jobId);
      if (!job) continue;

      const tracking = tracked[job.id];
      const alreadySubmitted = tracking ? SUBMITTED_STAGES.has(tracking.stage) : false;

      if (match.classification === 'eligible' && match.result.status === 'eligible') {
        pushAlert(
          {
            id: `match-${user.uid}-${job.id}`,
            userId: user.uid,
            jobId: job.id,
            category: 'match',
            priority: match.result.daysLeft <= SCANNER_CONFIG.notifications.urgentClosingDays ? 'high' : 'normal',
            title: `Eligible match: ${job.title}`,
            message: `${job.shortOrg} (${job.advtNumber || 'Official Notice'}) closes on ${formatIndianDate(job.applicationEndDate)}. ${match.result.headlineReason}`,
            reasons: match.result.matchedConditions.slice(0, 6),
            officialUrl: job.officialUrl,
            date: today,
            isDemo: false,
            read: false,
            createdAt,
          },
          'newMatches'
        );
      }

      if (
        !alreadySubmitted &&
        match.result.status !== 'not_eligible' &&
        match.result.daysLeft >= 0 &&
        match.result.daysLeft <= SCANNER_CONFIG.notifications.closingSoonDays &&
        (match.result.status === 'eligible' || tracking?.reminderEnabled)
      ) {
        pushAlert(
          {
            id: `deadline-${user.uid}-${job.id}-${job.applicationEndDate}`,
            userId: user.uid,
            jobId: job.id,
            category: 'deadline',
            priority: match.result.daysLeft <= SCANNER_CONFIG.notifications.urgentClosingDays ? 'high' : 'medium',
            title: `Closing in ${match.result.daysLeft} day${match.result.daysLeft === 1 ? '' : 's'}: ${job.shortOrg}`,
            message: `Application window for ${job.title} closes on ${formatIndianDate(job.applicationEndDate)} (IST).`,
            reasons: [match.result.headlineReason],
            officialUrl: job.officialUrl,
            date: today,
            isDemo: false,
            read: false,
            createdAt,
          },
          'deadlines'
        );
      }
    }

    // 2. Corrigendum, deadline extension, cancellation, and tracked expiration events
    for (const event of changeEvents) {
      if (event.type === 'new_verified_job') continue; // covered by personalized match alert above

      const tracking = tracked[event.jobId];
      const job = jobsById.get(event.jobId);
      const isRelevantToUser = Boolean(tracking);

      if (event.type === 'status_expired' && !isRelevantToUser) continue;

      if (!isRelevantToUser && job) {
        // For non-tracked jobs, send corrigenda / deadline extensions / cancellations only to non-excluded profiles
        const eligibility = evaluateEligibility(user.profile, job, now);
        if (eligibility.status === 'not_eligible') continue;
      }

      if (event.type === 'deadline_extended' || event.type === 'corrigendum') {
        pushAlert(
          {
            id: `event-${user.uid}-${event.eventId}`,
            userId: user.uid,
            jobId: event.jobId,
            category: 'corrigendum',
            priority: event.type === 'deadline_extended' ? 'high' : 'medium',
            title:
              event.type === 'deadline_extended'
                ? `Deadline updated: ${event.jobTitle}`
                : `Official corrigendum: ${event.jobTitle}`,
            message: event.summary,
            reasons: [event.summary],
            officialUrl: event.officialUrl,
            date: event.date || today,
            isDemo: false,
            read: false,
            createdAt,
          },
          'corrigenda'
        );
      } else if (event.type === 'status_cancelled' || event.type === 'status_expired') {
        pushAlert(
          {
            id: `event-${user.uid}-${event.eventId}`,
            userId: user.uid,
            jobId: event.jobId,
            category: 'status_change',
            priority: event.type === 'status_cancelled' ? 'high' : 'normal',
            title:
              event.type === 'status_cancelled'
                ? `Notice cancelled: ${event.jobTitle}`
                : `Application closed: ${event.jobTitle}`,
            message: event.summary,
            reasons: [event.summary],
            officialUrl: event.officialUrl,
            date: event.date || today,
            isDemo: false,
            read: false,
            createdAt,
          },
          'statusChanges'
        );
      }
    }
  }

  return { alerts, stats };
}
