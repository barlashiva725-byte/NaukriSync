/**
 * Source Health, Reliability State Machine & Daily Automation Metadata (Major Phase 4.12)
 *
 * Strictly separates distinct failure/health states so operators never confuse
 * `robots_denied`, `access_restricted`, `temporarily_unavailable`, `listing_changed`,
 * or `no_new_recruitment`.
 *
 * Safeguard:
 *   - A single transient failure NEVER marks a source inactive.
 *   - Daily automation metadata is strictly declarative (`schedulerActive: false`)
 *     until Major Phase 4.14 is explicitly authorized.
 */

export type SourceHealthState =
  | 'healthy'
  | 'temporarily_unavailable'
  | 'access_restricted'
  | 'robots_denied'
  | 'listing_changed'
  | 'detail_page_unavailable'
  | 'pdf_unavailable'
  | 'extraction_failed'
  | 'no_new_recruitment'
  | 'manual_review_required';

export type SourceScanFrequency =
  | 'twice_daily'
  | 'daily'
  | 'every_3_days'
  | 'weekly'
  | 'manual_only'
  | 'disabled';

export type SourcePriorityTier = 'tier_1_high' | 'tier_2_medium' | 'tier_3_low' | 'manual_queue' | 'inactive';

export interface SourceScheduleMetadata {
  scanFrequency: SourceScanFrequency;
  priorityTier: SourcePriorityTier;
  needsOcr: boolean;
  requiresSpecializedAdapter: boolean;
  persistentStateRequired: boolean;
  humanReviewFallback: boolean;
  /** Strictly false until Major Phase 4.14 activates a real scheduler. */
  schedulerActive: false;
}

export interface SourceHealthSnapshot {
  sourceId: string;
  state: SourceHealthState;
  lastCheckedAt: string;
  lastHealthyAt: string | null;
  consecutiveFailures: number;
  consecutiveTransientErrors: number;
  /** Never auto-set to true after a single error. */
  recommendDisableForReview: boolean;
  active: true | false;
  lastHttpStatus?: number | null;
  lastReason: string;
}

export interface SourceRunOutcomeInput {
  sourceId: string;
  observedAt: string;
  isManualOnly?: boolean;
  isInactive?: boolean;
  robotsStatus?:
    | 'allowed_200'
    | 'missing_404_allowed'
    | 'blocked_403'
    | 'blocked_418'
    | 'access_restricted'
    | 'server_error_5xx'
    | 'timeout_or_error'
    | 'not_checked';
  httpStatus?: number | null;
  captchaOrAuthDetected?: boolean;
  allowlistBlocked?: boolean;
  tlsError?: boolean;
  dnsError?: boolean;
  dnsPolicyBlocked?: boolean;
  timeoutError?: boolean;
  listingStructureChanged?: boolean;
  isSpaShell?: boolean;
  detailPagesAttempted?: number;
  detailPagesSucceeded?: number;
  pdfsAttempted?: number;
  pdfsExtracted?: number;
  noticesDiscovered?: number;
  extractionErrors?: number;
  reason?: string;
}

/**
 * Consecutive non-transient failures before recommending operator review
 * (never auto-deactivates a source silently).
 */
export const REVIEW_DISABLE_FAILURE_THRESHOLD = 5;

export function classifySourceHealthFromOutcome(input: SourceRunOutcomeInput): {
  state: SourceHealthState;
  isTransient: boolean;
  reason: string;
} {
  if (input.isInactive) {
    return {
      state: 'manual_review_required',
      isTransient: false,
      reason: input.reason || 'Source is inactive/non-listing directory.',
    };
  }
  if (input.robotsStatus === 'access_restricted') {
    return {
      state: 'access_restricted',
      isTransient: false,
      reason: input.reason || `Automated robots.txt check access restricted (status=${input.httpStatus ?? 'restricted'}).`,
    };
  }
  if (input.robotsStatus === 'blocked_403' || input.robotsStatus === 'blocked_418' || input.httpStatus === 418) {
    return {
      state: 'robots_denied',
      isTransient: false,
      reason: input.reason || `Automated access denied by policy/robots (status=${input.httpStatus ?? input.robotsStatus}).`,
    };
  }
  if (input.captchaOrAuthDetected || input.httpStatus === 401 || input.httpStatus === 403 || input.httpStatus === 451) {
    return {
      state: 'access_restricted',
      isTransient: false,
      reason: input.reason || `Source access restricted (CAPTCHA/auth/HTTP ${input.httpStatus ?? 'gate'}).`,
    };
  }
  if (input.isManualOnly && !input.robotsStatus) {
    return {
      state: 'manual_review_required',
      isTransient: false,
      reason: input.reason || 'Source requires manual review (no automated adapter validated).',
    };
  }
  if (input.allowlistBlocked || input.dnsPolicyBlocked) {
    return {
      state: 'access_restricted',
      isTransient: false,
      reason:
        input.reason ||
        (input.allowlistBlocked
          ? 'Source URL blocked by exact per-source domain allowlist.'
          : 'Source DNS resolution blocked by public-IP security policy.'),
    };
  }
  if (input.tlsError) {
    return {
      state: 'access_restricted',
      isTransient: false,
      reason: input.reason || 'TLS certificate validation failed (non-transient security error).',
    };
  }
  if (
    input.robotsStatus === 'server_error_5xx' ||
    input.robotsStatus === 'timeout_or_error' ||
    (input.httpStatus !== undefined && input.httpStatus !== null && input.httpStatus >= 500) ||
    input.timeoutError ||
    input.dnsError
  ) {
    const tag = input.dnsError
      ? 'DNS resolution error'
      : input.timeoutError
      ? 'network timeout'
      : `HTTP/robots ${input.httpStatus ?? input.robotsStatus}`;
    return {
      state: 'temporarily_unavailable',
      isTransient: true,
      reason: input.reason || `Source temporarily unavailable (${tag}).`,
    };
  }
  if (input.isSpaShell) {
    return {
      state: 'manual_review_required',
      isTransient: false,
      reason: input.reason || 'Client-side JS/SPA shell returned without server-rendered notices.',
    };
  }
  if (input.listingStructureChanged || input.httpStatus === 404) {
    return {
      state: 'listing_changed',
      isTransient: false,
      reason: input.reason || `Recruitment listing page changed or returned HTTP ${input.httpStatus ?? 'unexpected'}.`,
    };
  }
  if (
    (input.detailPagesAttempted ?? 0) > 0 &&
    (input.detailPagesSucceeded ?? 0) === 0
  ) {
    return {
      state: 'detail_page_unavailable',
      isTransient: true,
      reason: input.reason || 'All attempted official detail pages failed to load.',
    };
  }
  if (
    (input.pdfsAttempted ?? 0) > 0 &&
    (input.pdfsExtracted ?? 0) === 0
  ) {
    return {
      state: 'pdf_unavailable',
      isTransient: true,
      reason: input.reason || 'Official PDFs could not be downloaded or read.',
    };
  }
  if ((input.extractionErrors ?? 0) > 0 && (input.noticesDiscovered ?? 0) === 0) {
    return {
      state: 'extraction_failed',
      isTransient: false,
      reason: input.reason || 'Notice parsing/extraction failed with zero usable items.',
    };
  }
  if (input.isManualOnly) {
    return {
      state: 'manual_review_required',
      isTransient: false,
      reason: input.reason || 'Source remains manual-review pending adapter validation.',
    };
  }
  if ((input.noticesDiscovered ?? 0) === 0) {
    return {
      state: 'no_new_recruitment',
      isTransient: false,
      reason: input.reason || 'Listing loaded cleanly with no new recruitment notifications.',
    };
  }
  return {
    state: 'healthy',
    isTransient: false,
    reason: input.reason || `Discovered ${input.noticesDiscovered} official notice(s) cleanly.`,
  };
}

/**
 * Transitions a source's health snapshot safely.
 * Guarantee: a single error NEVER marks `active: false` or recommends disabling.
 */
export function updateSourceHealthState(
  previous: SourceHealthSnapshot | null,
  outcome: SourceRunOutcomeInput
): SourceHealthSnapshot {
  const classified = classifySourceHealthFromOutcome(outcome);
  const isPositive = classified.state === 'healthy' || classified.state === 'no_new_recruitment';
  const isPolicySkippedNonFailure =
    Boolean(outcome.isInactive) ||
    (Boolean(outcome.isManualOnly) && classified.state === 'manual_review_required');

  const prevConsecutive = previous?.consecutiveFailures ?? 0;
  const prevTransient = previous?.consecutiveTransientErrors ?? 0;
  const consecutiveFailures = isPositive
    ? 0
    : isPolicySkippedNonFailure
    ? prevConsecutive
    : prevConsecutive + 1;
  const consecutiveTransientErrors = isPositive
    ? 0
    : isPolicySkippedNonFailure
    ? prevTransient
    : classified.isTransient
    ? prevTransient + 1
    : 0;

  return {
    sourceId: outcome.sourceId,
    state: classified.state,
    lastCheckedAt: outcome.observedAt,
    lastHealthyAt: isPositive ? outcome.observedAt : previous?.lastHealthyAt ?? null,
    consecutiveFailures,
    consecutiveTransientErrors,
    // Strictly requires repeated failures — NEVER flips on 1 error or policy-skipped manual/inactive sources
    recommendDisableForReview:
      !isPolicySkippedNonFailure &&
      consecutiveFailures >= REVIEW_DISABLE_FAILURE_THRESHOLD &&
      !classified.isTransient &&
      classified.state !== 'manual_review_required',
    // Never automatically deactivates an official source
    active: previous ? previous.active : !outcome.isInactive,
    lastHttpStatus: outcome.httpStatus ?? null,
    lastReason: classified.reason,
  };
}

export interface DailyAutomationPlanSummary {
  totalSources: number;
  schedulerActive: false;
  byFrequency: Record<SourceScanFrequency, number>;
  byPriorityTier: Record<SourcePriorityTier, number>;
  needsOcrCount: number;
  requiresSpecializedAdapterCount: number;
  persistentStateRequiredCount: number;
  humanReviewFallbackCount: number;
}

export function buildDailyAutomationPlanSummary(
  entries: ReadonlyArray<{ scheduleMetadata: SourceScheduleMetadata }>
): DailyAutomationPlanSummary {
  const byFrequency: Record<SourceScanFrequency, number> = {
    twice_daily: 0,
    daily: 0,
    every_3_days: 0,
    weekly: 0,
    manual_only: 0,
    disabled: 0,
  };
  const byPriorityTier: Record<SourcePriorityTier, number> = {
    tier_1_high: 0,
    tier_2_medium: 0,
    tier_3_low: 0,
    manual_queue: 0,
    inactive: 0,
  };
  let needsOcrCount = 0;
  let requiresSpecializedAdapterCount = 0;
  let persistentStateRequiredCount = 0;
  let humanReviewFallbackCount = 0;

  for (const e of entries) {
    const m = e.scheduleMetadata;
    byFrequency[m.scanFrequency]++;
    byPriorityTier[m.priorityTier]++;
    if (m.needsOcr) needsOcrCount++;
    if (m.requiresSpecializedAdapter) requiresSpecializedAdapterCount++;
    if (m.persistentStateRequired) persistentStateRequiredCount++;
    if (m.humanReviewFallback) humanReviewFallbackCount++;
  }

  return {
    totalSources: entries.length,
    schedulerActive: false,
    byFrequency,
    byPriorityTier,
    needsOcrCount,
    requiresSpecializedAdapterCount,
    persistentStateRequiredCount,
    humanReviewFallbackCount,
  };
}
