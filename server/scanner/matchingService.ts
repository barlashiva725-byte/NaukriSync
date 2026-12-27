/**
 * Server-Side Personalized Eligibility Matching & Daily Alert Deduplication
 *
 * Reuses the exact `evaluateEligibility()` engine from `src/utils/eligibility.ts`
 * so backend batch matching and frontend explanations always agree.
 */

import { EDUCATION_RANK } from '../../src/data/indianStates';
import { evaluateEligibility, formatIndianDate, getTodayIST } from '../../src/utils/eligibility';
import { isJobActive, isVerifiedPublishedJob } from '../../src/utils/jobValidation';
import type { EligibilityResult, JobNotification } from '../../src/types';
import { isAllowedOfficialUrl } from './compliance';
import {
  SCANNER_CONFIG,
  type DailyDigestSummary,
  type DailyUserAlert,
  type JobChangeEvent,
  type NotificationDeliveryChannel,
  type OriginalJobSnapshot,
  type RegisteredUserRecord,
  type UserNotificationPreferenceModel,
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
  skippedByPreferences: number;
  skippedUnpublishedOrInvalid: number;
  insufficientInfoSkipped: number;
  potentiallyEligibleSkipped: number;
  cappedByDailyLimit: number;
}

const SUBMITTED_STAGES = new Set(['applied', 'admit_card', 'result', 'archived']);
const DEFAULT_MAX_ALERTS_PER_DAY = 10;

/**
 * Resolves effective notification preferences for a user with safe, conservative
 * defaults. Never mutates or overwrites the user's saved profile document.
 * Reuses `profile.preferredCategories` automatically when no notification-specific
 * category list is set.
 */
export function resolveUserNotificationPreferences(
  user: RegisteredUserRecord
): UserNotificationPreferenceModel {
  const raw = user.notificationPreferences;
  const profileCategories = Array.isArray(user.profile?.preferredCategories)
    ? user.profile.preferredCategories
    : [];
  const explicitCategories = Array.isArray(raw?.preferredRecruitmentCategories)
    ? raw!.preferredRecruitmentCategories
    : undefined;

  const preferredRecruitmentCategories =
    explicitCategories !== undefined
      ? explicitCategories.length > 0
        ? [...explicitCategories]
        : undefined
      : profileCategories.length > 0
      ? [...profileCategories]
      : undefined;

  const rawMax = raw?.maxAlertsPerDay;
  const maxAlertsPerDay =
    typeof rawMax === 'number' && Number.isFinite(rawMax)
      ? Math.max(1, Math.min(Math.floor(rawMax), 50))
      : DEFAULT_MAX_ALERTS_PER_DAY;

  const notificationsEnabled = raw?.notificationsEnabled !== false;
  const dailyDigestEnabled =
    notificationsEnabled && raw?.dailyDigestEnabled !== false && raw?.channels?.dailyDigest !== false;

  return {
    notificationsEnabled,
    dailyDigestEnabled,
    ...(preferredRecruitmentCategories ? { preferredRecruitmentCategories } : {}),
    ...(Array.isArray(raw?.preferredLevels) && raw!.preferredLevels.length > 0
      ? { preferredLevels: [...raw!.preferredLevels] }
      : {}),
    ...(Array.isArray(raw?.preferredStates) && raw!.preferredStates.length > 0
      ? { preferredStates: raw!.preferredStates.map((s) => s.trim()).filter(Boolean) }
      : {}),
    ...(raw?.minQualificationFilter ? { minQualificationFilter: raw.minQualificationFilter } : {}),
    // Conservative defaults: never claim eligibility or spam users on incomplete/uncertain records
    includePotentiallyEligible: raw?.includePotentiallyEligible === true,
    includeInsufficientInformation: raw?.includeInsufficientInformation === true,
    alertCategories: {
      match: raw?.alertCategories?.match !== false,
      deadline: raw?.alertCategories?.deadline !== false,
      corrigendum: raw?.alertCategories?.corrigendum !== false,
      status_change: raw?.alertCategories?.status_change !== false,
    },
    channels: {
      inApp: raw?.channels?.inApp !== false,
      push: raw?.channels?.push !== false,
      dailyDigest: raw?.channels?.dailyDigest !== false,
    },
    maxAlertsPerDay,
  };
}

/**
 * Checks whether a job satisfies a user's optional category, level, state, and
 * minimum-qualification notification preferences.
 */
export function isJobMatchingNotificationPreferences(
  job: JobNotification,
  prefs: UserNotificationPreferenceModel
): boolean {
  if (prefs.preferredRecruitmentCategories && prefs.preferredRecruitmentCategories.length > 0) {
    if (!prefs.preferredRecruitmentCategories.includes(job.recruitmentCategory)) {
      return false;
    }
  }
  if (prefs.preferredLevels && prefs.preferredLevels.length > 0) {
    if (!prefs.preferredLevels.includes(job.level)) {
      return false;
    }
  }
  if (prefs.preferredStates && prefs.preferredStates.length > 0) {
    const normalizedPrefs = new Set(prefs.preferredStates.map((s) => s.toLowerCase()));
    const isAllIndia =
      job.eligibleStates === 'All India' || job.state.trim().toLowerCase() === 'all india';
    if (!isAllIndia) {
      const jobStates = Array.isArray(job.eligibleStates)
        ? job.eligibleStates
        : job.state
        ? [job.state]
        : [];
      const anyMatch = jobStates.some((st) => normalizedPrefs.has(st.trim().toLowerCase()));
      if (!anyMatch) return false;
    }
  }
  if (prefs.minQualificationFilter) {
    const minRank = EDUCATION_RANK[prefs.minQualificationFilter];
    const jobRank = EDUCATION_RANK[job.minEducation];
    if (jobRank < minRank) {
      return false;
    }
  }
  return true;
}

function isMatchableJob(
  job: JobNotification,
  now: Date,
  includePending: boolean
): boolean {
  if (job.verificationStatus === 'Sample / Demo Data') return false;
  if (job.verificationStatus === 'Expired' || job.verificationStatus === 'Cancelled') return false;
  if (!includePending && !isVerifiedPublishedJob(job)) return false;
  return isJobActive(job, now);
}

/**
 * Evaluates all active, published, verified official recruitment records against one user's profile.
 * By default, only published `Verified Official Notification` records are returned as matchable jobs.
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
    if (!isMatchableJob(job, now, includePending)) continue;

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
 * published verified jobs without fabricating match percentages or overriding mandatory failures.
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
      if (!isMatchableJob(job, now, includePending)) continue;
      records.push(evaluateMatchForUser(user, job, now));
    }
  }
  return records;
}

function getEnabledDeliveryChannels(prefs: UserNotificationPreferenceModel): NotificationDeliveryChannel[] {
  if (!prefs.notificationsEnabled) return [];
  const channels: NotificationDeliveryChannel[] = [];
  if (prefs.channels.inApp) channels.push('in_app');
  if (prefs.channels.push) channels.push('push');
  if (prefs.dailyDigestEnabled && prefs.channels.dailyDigest) channels.push('daily_digest');
  return channels;
}

function isOfficialHttpsEvidenceUrl(url: string | undefined): boolean {
  return typeof url === 'string' && url.startsWith('https://') && isAllowedOfficialUrl(url);
}

function hasVerifiedCancellationEvidence(
  job: JobNotification,
  snapshot: OriginalJobSnapshot | undefined
): boolean {
  if (job.verificationStatus === 'Sample / Demo Data' || job.verificationStatus === 'Pending Verification') {
    return false;
  }
  if (
    snapshot &&
    snapshot.jobId === job.id &&
    snapshot.verificationStatus === 'Verified Official Notification' &&
    isOfficialHttpsEvidenceUrl(snapshot.officialUrl) &&
    isOfficialHttpsEvidenceUrl(snapshot.officialPdfUrl)
  ) {
    return true;
  }
  if (
    Array.isArray(job.verificationHistory) &&
    job.verificationHistory.some((h) => h.status === 'Verified Official Notification') &&
    isOfficialHttpsEvidenceUrl(job.officialUrl) &&
    isOfficialHttpsEvidenceUrl(job.officialPdfUrl)
  ) {
    return true;
  }
  if (
    isOfficialHttpsEvidenceUrl(job.officialUrl) &&
    isOfficialHttpsEvidenceUrl(job.officialPdfUrl) &&
    Boolean(job.lastVerifiedDate && job.verifiedByUid)
  ) {
    return true;
  }
  return false;
}

function isValidEventProvenance(event: JobChangeEvent): boolean {
  return isOfficialHttpsEvidenceUrl(event.officialUrl);
}

export interface AlertGenerationOptions {
  originalSnapshots?: OriginalJobSnapshot[];
}

export interface DailyDigestOptions {
  jobs?: JobNotification[];
  jobsById?: ReadonlyMap<string, JobNotification>;
  originalSnapshots?: OriginalJobSnapshot[];
}

/**
 * Generates deterministic, deduplicated daily personalized alerts for registered users.
 * Enforces:
 *   - Strict verified + published + active gating (excludes Sample/Demo, Pending, Expired, Cancelled, unpublished).
 *   - Fail-closed change events: missing jobs are never emitted; cancellations require prior verified evidence.
 *   - Canonical `evaluateEligibility()` matching preserving `eligible`, `potentially_eligible`,
 *     `ineligible`, and `insufficient_information` distinctions without inventing certainty.
 *   - Independent channel enforcement (`inApp`, `push`, `dailyDigest`) with master switch overriding all.
 *   - User notification preferences (category toggles, recruitment categories, level/state/qualification filters, daily cap).
 *   - Stable alert IDs so repeated runs never duplicate notifications.
 */
export function generateDailyUserAlerts(
  users: RegisteredUserRecord[],
  jobs: JobNotification[],
  changeEvents: JobChangeEvent[],
  now: Date = new Date(),
  options?: AlertGenerationOptions
): { alerts: DailyUserAlert[]; stats: AlertGenerationStats } {
  const today = getTodayIST(now);
  const createdAt = now.toISOString();
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const snapshotsByJobId = new Map((options?.originalSnapshots ?? []).map((s) => [s.jobId, s]));
  const alerts: DailyUserAlert[] = [];
  const stats: AlertGenerationStats = {
    totalGenerated: 0,
    newMatches: 0,
    deadlines: 0,
    corrigenda: 0,
    statusChanges: 0,
    duplicatesPrevented: 0,
    skippedByPreferences: 0,
    skippedUnpublishedOrInvalid: 0,
    insufficientInfoSkipped: 0,
    potentiallyEligibleSkipped: 0,
    cappedByDailyLimit: 0,
  };

  for (const user of users) {
    const prefs = resolveUserNotificationPreferences(user);
    const activeChannels = getEnabledDeliveryChannels(prefs);

    if (!prefs.notificationsEnabled || activeChannels.length === 0) {
      stats.skippedByPreferences++;
      continue;
    }

    const existingIds = new Set(user.existingAlertIds ?? []);
    const tracked = user.trackedStages ?? {};
    let userGeneratedCount = 0;

    const pushAlert = (
      alert: DailyUserAlert,
      bucket: 'newMatches' | 'deadlines' | 'corrigenda' | 'statusChanges'
    ) => {
      if (!prefs.alertCategories[alert.category]) {
        stats.skippedByPreferences++;
        return;
      }
      if (existingIds.has(alert.id)) {
        stats.duplicatesPrevented++;
        return;
      }
      if (userGeneratedCount >= prefs.maxAlertsPerDay) {
        stats.cappedByDailyLimit++;
        return;
      }
      existingIds.add(alert.id);
      alerts.push({
        ...alert,
        channels: [...activeChannels],
        deliveryStatus: 'pending',
        deliveryAttempts: 0,
      });
      userGeneratedCount++;
      stats.totalGenerated++;
      stats[bucket]++;
    };

    // 1. Published, verified, active job matches + approaching deadline reminders
    const matches = matchJobsForUser(user, jobs, { now, includePending: false });
    for (const match of matches) {
      const job = jobsById.get(match.jobId);
      if (!job) continue;

      const tracking = tracked[job.id];
      const isTracked = Boolean(tracking && tracking.stage !== 'none');
      const alreadySubmitted = tracking ? SUBMITTED_STAGES.has(tracking.stage) : false;
      const matchesPrefs = isJobMatchingNotificationPreferences(job, prefs);

      if (match.classification === 'eligible' && match.result.status === 'eligible') {
        if (!matchesPrefs) {
          stats.skippedByPreferences++;
        } else {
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
              matchClassification: 'eligible',
            },
            'newMatches'
          );
        }
      } else if (match.classification === 'insufficient_information') {
        if (prefs.includeInsufficientInformation && matchesPrefs) {
          const missingList = match.result.missingInformation.slice(0, 4).join(', ');
          pushAlert(
            {
              id: `match-info-${user.uid}-${job.id}`,
              userId: user.uid,
              jobId: job.id,
              category: 'match',
              priority: 'normal',
              title: `Verify eligibility: ${job.title}`,
              message: `${job.shortOrg} may require details missing from your profile (${missingList || 'profile details'}). Update your profile before applying.`,
              reasons: match.result.missingInformation.slice(0, 6),
              officialUrl: job.officialUrl,
              date: today,
              isDemo: false,
              read: false,
              createdAt,
              matchClassification: 'insufficient_information',
            },
            'newMatches'
          );
        } else {
          stats.insufficientInfoSkipped++;
        }
      } else if (match.classification === 'potentially_eligible') {
        if (prefs.includePotentiallyEligible && matchesPrefs) {
          pushAlert(
            {
              id: `match-check-${user.uid}-${job.id}`,
              userId: user.uid,
              jobId: job.id,
              category: 'match',
              priority: 'normal',
              title: `Manual review advised: ${job.title}`,
              message: `${job.shortOrg} (${job.advtNumber || 'Official Notice'}) requires manual verification against the official notification PDF.`,
              reasons: [match.conflicts[0] || match.result.headlineReason].filter(Boolean),
              officialUrl: job.officialUrl,
              date: today,
              isDemo: false,
              read: false,
              createdAt,
              matchClassification: 'potentially_eligible',
            },
            'newMatches'
          );
        } else {
          stats.potentiallyEligibleSkipped++;
        }
      }

      if (
        !alreadySubmitted &&
        match.classification !== 'ineligible' &&
        match.result.status !== 'not_eligible' &&
        match.result.daysLeft >= 0 &&
        match.result.daysLeft <= SCANNER_CONFIG.notifications.closingSoonDays &&
        (isTracked ? tracking?.reminderEnabled : match.classification === 'eligible' && matchesPrefs)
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
            matchClassification: match.classification,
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
      const isRelevantToUser = Boolean(tracking && tracking.stage !== 'none');

      // Fail closed when the referenced job is missing from jobsById
      if (!job) {
        stats.skippedUnpublishedOrInvalid++;
        continue;
      }

      // Never emit change alerts for Sample/Demo or Pending Verification notices
      if (
        job.verificationStatus === 'Sample / Demo Data' ||
        job.verificationStatus === 'Pending Verification'
      ) {
        stats.skippedUnpublishedOrInvalid++;
        continue;
      }

      // Require official HTTPS allowlisted provenance on external events; for internal
      // status_expired sweeps, allow empty URL while still rejecting non-empty untrusted URLs
      const isExternalEvent = event.type !== 'status_expired';
      if (
        isExternalEvent
          ? !isValidEventProvenance(event)
          : event.officialUrl !== '' && !isValidEventProvenance(event)
      ) {
        stats.skippedUnpublishedOrInvalid++;
        continue;
      }

      // Corrigenda and deadline extensions require a published, verified, active notice
      if (
        (event.type === 'deadline_extended' || event.type === 'corrigendum') &&
        (!isVerifiedPublishedJob(job) || !isJobActive(job, now))
      ) {
        stats.skippedUnpublishedOrInvalid++;
        continue;
      }

      // Cancellation events must reference either a formerly verified job (original snapshot / history)
      // or a verified notice with complete official evidence
      if (event.type === 'status_cancelled') {
        const snapshot = snapshotsByJobId.get(job.id);
        if (!hasVerifiedCancellationEvidence(job, snapshot)) {
          stats.skippedUnpublishedOrInvalid++;
          continue;
        }
      }

      if (event.type === 'status_expired') {
        if (!isRelevantToUser) continue;
        if (job.verificationStatus !== 'Expired') {
          stats.skippedUnpublishedOrInvalid++;
          continue;
        }
      }

      let eventClassification: DailyUserAlert['matchClassification'] | undefined;
      if (!isRelevantToUser) {
        // For non-tracked jobs, honor eligibility and user preferences strictly
        if (!isJobMatchingNotificationPreferences(job, prefs)) {
          stats.skippedByPreferences++;
          continue;
        }
        const evalRecord = evaluateMatchForUser(user, job, now);
        eventClassification = evalRecord.classification;
        if (evalRecord.classification === 'ineligible') continue;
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
            ...(eventClassification ? { matchClassification: eventClassification } : {}),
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
            ...(eventClassification ? { matchClassification: eventClassification } : {}),
          },
          'statusChanges'
        );
      }
    }
  }

  return { alerts, stats };
}

function isAlertJobValidForDigest(
  alert: DailyUserAlert,
  jobsById: ReadonlyMap<string, JobNotification>,
  snapshotsByJobId: ReadonlyMap<string, OriginalJobSnapshot>,
  now: Date
): boolean {
  const job = jobsById.get(alert.jobId);
  if (!job) return false;
  if (
    job.verificationStatus === 'Sample / Demo Data' ||
    job.verificationStatus === 'Pending Verification'
  ) {
    return false;
  }
  if (alert.category === 'status_change') {
    if (job.verificationStatus === 'Cancelled') {
      return hasVerifiedCancellationEvidence(job, snapshotsByJobId.get(job.id));
    }
    return job.verificationStatus === 'Expired';
  }
  return isVerifiedPublishedJob(job) && isJobActive(job, now);
}

/**
 * Builds PII-free, deterministic daily digest summaries per user for users with
 * notifications and daily digest enabled. Independently validates master preferences,
 * digest channel preference, alert categories, daily caps, strict user ownership,
 * deduplication, and underlying job validity when job evidence is supplied.
 * Always marks deliveryStatus honestly as `dry_run` (or `skipped_preferences`).
 */
export function buildDailyDigestsForUsers(
  users: RegisteredUserRecord[],
  alerts: DailyUserAlert[],
  now: Date = new Date(),
  options?: DailyDigestOptions
): DailyDigestSummary[] {
  const date = getTodayIST(now);
  const generatedAt = now.toISOString();
  const hasJobCatalog = Boolean(options?.jobsById || options?.jobs);
  const jobsById: ReadonlyMap<string, JobNotification> =
    options?.jobsById ?? new Map((options?.jobs ?? []).map((j) => [j.id, j]));
  const snapshotsByJobId = new Map((options?.originalSnapshots ?? []).map((s) => [s.jobId, s]));

  const alertsByUser = new Map<string, DailyUserAlert[]>();
  for (const alert of alerts) {
    if (alert.isDemo || !alert.userId || !alert.id) continue;
    const list = alertsByUser.get(alert.userId) ?? [];
    list.push(alert);
    alertsByUser.set(alert.userId, list);
  }

  const digests: DailyDigestSummary[] = [];
  for (const user of users) {
    const prefs = resolveUserNotificationPreferences(user);
    const userAlerts = alertsByUser.get(user.uid) ?? [];
    if (userAlerts.length === 0) continue;

    const digestEnabled =
      prefs.notificationsEnabled && prefs.dailyDigestEnabled && prefs.channels.dailyDigest;

    if (!digestEnabled) {
      digests.push({
        digestId: `digest-${user.uid}-${date}`,
        userId: user.uid,
        date,
        generatedAt,
        channel: 'daily_digest',
        counts: { total: 0, matches: 0, deadlines: 0, corrigenda: 0, statusChanges: 0 },
        items: [],
        deliveryStatus: 'skipped_preferences',
      });
      continue;
    }

    const dedupedMap = new Map<string, DailyUserAlert>();
    for (const alert of userAlerts) {
      if (alert.userId !== user.uid || alert.isDemo || !alert.id) continue;
      if (!prefs.alertCategories[alert.category]) continue;
      if (alert.channels && !alert.channels.includes('daily_digest')) continue;
      if (hasJobCatalog && !isAlertJobValidForDigest(alert, jobsById, snapshotsByJobId, now)) continue;
      if (!dedupedMap.has(alert.id)) {
        dedupedMap.set(alert.id, alert);
      }
    }

    const capped = Array.from(dedupedMap.values()).slice(0, prefs.maxAlertsPerDay);
    if (capped.length === 0) continue;

    digests.push({
      digestId: `digest-${user.uid}-${date}`,
      userId: user.uid,
      date,
      generatedAt,
      channel: 'daily_digest',
      counts: {
        total: capped.length,
        matches: capped.filter((a) => a.category === 'match').length,
        deadlines: capped.filter((a) => a.category === 'deadline').length,
        corrigenda: capped.filter((a) => a.category === 'corrigendum').length,
        statusChanges: capped.filter((a) => a.category === 'status_change').length,
      },
      items: capped.map((a) => ({
        alertId: a.id,
        jobId: a.jobId,
        category: a.category,
        priority: a.priority,
        title: a.title,
        officialUrl: a.officialUrl,
        ...(a.matchClassification ? { matchClassification: a.matchClassification } : {}),
      })),
      deliveryStatus: 'dry_run',
    });
  }

  return digests;
}
