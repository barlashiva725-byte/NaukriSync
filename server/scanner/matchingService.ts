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

export interface UserJobMatch {
  jobId: string;
  jobTitle: string;
  shortOrg: string;
  verificationStatus: JobNotification['verificationStatus'];
  result: EligibilityResult;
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
    matches.push({
      jobId: job.id,
      jobTitle: job.title,
      shortOrg: job.shortOrg,
      verificationStatus: job.verificationStatus,
      result,
    });
  }

  return matches;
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

      if (match.result.status === 'eligible') {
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
