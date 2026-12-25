/**
 * Major Phase 4.12 — 36-Source Live Audit Observations & Daily Automation Schedule Metadata
 *
 * Strictly read-only evidence overlay built on top of `OFFICIAL_SOURCES` and
 * `getAllSourceIntelligence()`. Does NOT alter `src/data/officialSources.ts`
 * or Phase 4.11's snapshot invariants (`autoPublishAllowed: false` on every source).
 *
 * All live observations below were recorded on 2026-12-25 via safe single-GET
 * read-only checks honoring robots.txt (strictly skipping `src-rbi` HTTP 418,
 * `src-army` CAPTCHA, and inactive `src-s3waas`).
 *
 * Daily automation metadata is strictly declarative (`schedulerActive: false`)
 * until Major Phase 4.14 is explicitly authorized.
 */

import { getAllSourceIntelligence, type SourceIntelligenceRecord } from './sourceIntelligence';
import { CANDIDATE_ADDITIONAL_SOURCES } from './candidateSources';
import { KVS_OPERATIONAL_OVERRIDE, PROMOTED_OPERATIONAL_SOURCES } from './expandedSources';
import {
  buildDailyAutomationPlanSummary,
  type DailyAutomationPlanSummary,
  type SourceHealthState,
  type SourceScheduleMetadata,
} from './sourceHealth';

export interface Major412LiveProbeRecord {
  observedAt: string;
  probeExecuted: boolean;
  robotsHttpStatus: number | null;
  robotsOutcome: string;
  listingHttpStatus: number | null;
  listingOutcome: string;
  renderingMode: 'ssr_html' | 'spa_js_shell' | 'rss_xml' | 'blocked_before_listing' | 'unreachable' | 'skipped_policy' | 'inactive';
  latestHealthState: SourceHealthState;
  evidenceNote: string;
  alternateHostHint?: string;
}

export interface SourceCoverageMatrixRow {
  sourceId: string;
  shortCode: string;
  organizationName: string;
  jurisdiction: string;
  state: string;
  active: boolean;
  officialIdentityVerified: boolean;
  phase411Classification: string;
  adapterId: string;
  hasSpecializedAdapter: boolean;
  robotsStatus2026_12_25: string;
  listingStatus2026_12_25: string;
  pdfStatus: string;
  latestHealthState: SourceHealthState;
  allowAutomatedDiscovery: boolean;
  autoPublishAllowed: false;
  scheduleMetadata: SourceScheduleMetadata;
  evidenceNote: string;
  alternateHostHint?: string;
}

const AUDIT_DATE = '2026-12-25';

function makeSchedule(
  partial: Omit<SourceScheduleMetadata, 'schedulerActive'>
): SourceScheduleMetadata {
  return { ...partial, schedulerActive: false };
}

export const MAJOR_412_SOURCE_AUDIT: Readonly<
  Record<string, { probe: Major412LiveProbeRecord; schedule: SourceScheduleMetadata }>
> = {
  // === CENTRAL GOVERNMENT (4) ===
  'src-upsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 200,
      robotsOutcome: 'HTTP 200 (disallow: 0; allowed listing & rss.xml)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SSR HTML (97.9 KB, 123 recruitment keyword hits, 0 inline PDFs)',
      renderingMode: 'ssr_html',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote:
        'Intermittent robots 403 observed in Phase 4.11; HTTP 200 on 2026-12-25. Keep automated discovery paused pending sustained stability check.',
    },
    schedule: makeSchedule({
      scanFrequency: 'daily',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-ssc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s & 8s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Consistent timeout from sandbox egress; also known JS-driven portal requiring API/SPA review.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-emp-news': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 200,
      robotsOutcome: 'HTTP 200 (disallow: 0; listing permitted)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SPA shell (1,119 B, <div id="root"></div>, 0 anchors, 0 PDFs, 0 RSS/Atom links)',
      renderingMode: 'spa_js_shell',
      latestHealthState: 'manual_review_required',
      evidenceNote:
        'Re-verified 2026-12-25: robots.txt 200 (Disallow empty), but / returns empty client-side React SPA shell with no public RSS feed or documented API. Keep manual_review_required.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: true,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-indiapost': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 200,
      robotsOutcome: 'Main host 200 (disallow: 0); PDF host indiapostgdsonline.cept.gov.in robots HTTP 503',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SSR HTML (83.5 KB, 152 PDF refs)',
      renderingMode: 'ssr_html',
      latestHealthState: 'pdf_unavailable',
      evidenceNote:
        'Listing host healthy, but secondary PDF host indiapostgdsonline.cept.gov.in still returned robots HTTP 503 on 2026-12-25. Fail closed.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },

  // === DEFENCE (4) ===
  'src-army': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: false,
      robotsHttpStatus: null,
      robotsOutcome: 'Skipped (known CAPTCHA gate; zero bypass policy)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (CAPTCHA-gated)',
      renderingMode: 'skipped_policy',
      latestHealthState: 'access_restricted',
      evidenceNote: 'Preserved restriction from Phase 4.11: official CAPTCHA gate; manual review only.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: false,
      persistentStateRequired: false,
      humanReviewFallback: true,
    }),
  },
  'src-navy': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Unreachable from current sandbox network egress; retry only from authorized Cloud Run egress.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-iaf': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'DNS lookup failed for afcat.cdac.in',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (DNS resolution failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Sandbox DNS failed to resolve afcat.cdac.in.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-icg': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out on robots.txt fetch; fail closed.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },

  // === RAILWAYS (1) ===
  'src-rrb': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 404,
      robotsOutcome: 'HTTP 404 on rrbapply.gov.in (37,652 B Angular shell); rrb.indianrailways.gov.in & rrbcdg.gov.in timed out (7s)',
      listingHttpStatus: 404,
      listingOutcome: 'HTTP 404 (37,652 B Angular shell, 0 anchors, 0 PDFs)',
      renderingMode: 'ssr_html',
      latestHealthState: 'listing_changed',
      evidenceNote:
        'Re-verified 2026-12-25: rrbapply.gov.in is an application portal whose / and /robots.txt both return HTTP 404 Angular shell. Centralized notice portal rrb.indianrailways.gov.in and rrbcdg.gov.in timed out from sandbox egress (7s); do NOT add to allowlist until reachable & robots-verified.',
      alternateHostHint: 'https://rrb.indianrailways.gov.in (central notice portal; timed out 7s — NOT allowlisted)',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },

  // === BANKING (4) ===
  'src-ibps': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: false,
      robotsHttpStatus: 200,
      robotsOutcome: 'Verified permitted in Major 4.13 live read-only check (2026-12-24/25)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200; crp-updates hub + 3 detail pages + 26/26 PDFs extracted in Major 4.13',
      renderingMode: 'ssr_html',
      latestHealthState: 'healthy',
      evidenceNote:
        'Major 4.12 hardened CRP-CSA-XV vs CRP-CSA-XVI ambiguity detection and concatenated em-dash/Scores filtering.',
    },
    schedule: makeSchedule({
      scanFrequency: 'daily',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-sbi': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: false,
      robotsHttpStatus: 200,
      robotsOutcome: 'Verified permitted in Major 4.13 live read-only check',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200; 14/14 PDFs extracted, CRPD/SCO/2026-27/32 linked & applied',
      renderingMode: 'ssr_html',
      latestHealthState: 'healthy',
      evidenceNote: 'Eligible & healthy specialized adapter.',
    },
    schedule: makeSchedule({
      scanFrequency: 'daily',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-rbi': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: false,
      robotsHttpStatus: 418,
      robotsOutcome: 'Skipped (known HTTP 418 bot restriction; zero bypass/retry policy)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (HTTP 418 restriction preserved)',
      renderingMode: 'skipped_policy',
      latestHealthState: 'robots_denied',
      evidenceNote: 'Strictly preserved Phase 4.11 restriction: never retry aggressively or bypass HTTP 418.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-nabard': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s & 8s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out on robots.txt from sandbox egress; keep manual review until reachable.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'tier_2_medium',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },

  // === RESEARCH (4) ===
  'src-isro': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 404,
      robotsOutcome: 'HTTP 404 (permitted)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SSR HTML (48 KB, 127 recruitment keyword hits)',
      renderingMode: 'ssr_html',
      latestHealthState: 'healthy',
      evidenceNote: 'Healthy two-hop SSR recruitment listing.',
    },
    schedule: makeSchedule({
      scanFrequency: 'daily',
      priorityTier: 'tier_2_medium',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-drdo': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 502,
      robotsOutcome: 'Proxy tunnel HTTP 502 error',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Failed to establish tunnel (HTTP 502); also track DRDO RAC as separate candidate source.',
      alternateHostHint: 'https://rac.gov.in (tracked separately in candidateSources.ts)',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-csir': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 200,
      robotsOutcome: 'HTTP 200 (34 Drupal disallows; listing path permitted)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SSR HTML (91.5 KB, 2 PDF refs, 39 keyword hits)',
      renderingMode: 'ssr_html',
      latestHealthState: 'healthy',
      evidenceNote: 'Healthy listing; historically includes image-only scanned PDFs flagged for OCR readiness.',
    },
    schedule: makeSchedule({
      scanFrequency: 'every_3_days',
      priorityTier: 'tier_2_medium',
      needsOcr: true,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-icar': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'DNS lookup failed for icar.org.in (previously robots HTTP 403)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (fail closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'access_restricted',
      evidenceNote: 'Previously HTTP 403 on robots.txt; DNS error in sandbox on 2026-12-25. Keep restricted.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },

  // === PSUs (1) ===
  'src-bhel': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 403,
      robotsOutcome: 'HTTP 403 on robots.txt',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots 403 fail closed)',
      renderingMode: 'blocked_before_listing',
      latestHealthState: 'robots_denied',
      evidenceNote: 'robots.txt returned HTTP 403; automated discovery prohibited without official permission.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: false,
      persistentStateRequired: false,
      humanReviewFallback: true,
    }),
  },

  // === STATE PSCs (13) ===
  'src-uppsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 404,
      robotsOutcome: 'HTTP 404 (permitted)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SSR HTML (51.1 KB, 18 keyword hits)',
      renderingMode: 'ssr_html',
      latestHealthState: 'healthy',
      evidenceNote: 'Healthy ASP.NET GridView notification listing.',
    },
    schedule: makeSchedule({
      scanFrequency: 'daily',
      priorityTier: 'tier_2_medium',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-keralapsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 403,
      robotsOutcome: 'HTTP 403 on 2026-12-25 (was HTTP 200 with 22 Drupal disallows on 2026-12-24)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped on 2026-12-25 (fail-closed robots 403)',
      renderingMode: 'blocked_before_listing',
      latestHealthState: 'robots_denied',
      evidenceNote:
        'Intermittent robots 403 observed on 2026-12-25; runtime fail-closed robots check automatically pauses crawling whenever 403 occurs.',
    },
    schedule: makeSchedule({
      scanFrequency: 'every_3_days',
      priorityTier: 'tier_2_medium',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-tspsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 403,
      robotsOutcome: 'tspsc.gov.in DNS failed; migrated tgpsc.gov.in robots HTTP 403',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots 403 fail closed)',
      renderingMode: 'blocked_before_listing',
      latestHealthState: 'robots_denied',
      evidenceNote: 'TGPSC migrated host confirmed robots HTTP 403 again on 2026-12-25; keep disabled.',
      alternateHostHint: 'https://www.tgpsc.gov.in (HTTP 403 on robots.txt)',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: false,
      persistentStateRequired: false,
      humanReviewFallback: true,
    }),
  },
  'src-mpsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 200,
      robotsOutcome: 'HTTP 200 (Disallow: /mpscadmin/, Disallow: /web/api/; Allow: /)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SPA shell on / & /adv_notification (4,363 B, <div id="root"></div>, 0 anchors, 0 PDFs, 0 RSS)',
      renderingMode: 'spa_js_shell',
      latestHealthState: 'manual_review_required',
      evidenceNote:
        'Re-verified 2026-12-25: robots.txt explicitly enforces "Disallow: /web/api/", prohibiting API discovery; both / and /adv_notification serve empty client-side SPA shells. Keep manual_review_required.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-bpsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out on robots.txt from sandbox egress.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-kpsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'TLS error: certificate has expired',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (never bypass TLS certificate validation)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Expired TLS certificate on kpsc.kar.nic.in observed 2026-12-25; fail closed (no insecure TLS bypass).',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-tnpsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s & 8s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out twice from sandbox egress; manual review only.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-appsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'DNS lookup failed for psc.ap.gov.in',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (DNS error fail closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Sandbox DNS could not resolve psc.ap.gov.in.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-rpsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out from sandbox egress.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-mppsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out from sandbox egress.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-gpsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out from sandbox egress.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-wbpsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out from sandbox egress.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-opsc': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'Proxy tunnel timeout (4.5s)',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots check failed closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Timed out from sandbox egress.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },

  // === HEALTH, EDUCATION & COURTS (4) ===
  'src-kvs': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 200,
      robotsOutcome: 'kvsangathan.nic.in 301 -> kvs.gov.in (robots 200: Disallow /wp-admin/, Allow admin-ajax.php); cdnbbsr.s3waas.gov.in robots 404 (permitted)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 SSR table at https://kvs.gov.in/en/interview-notice/ (37 tenant-locked S3WaaS PDFs; 2026122499.pdf %PDF-1.7 verified)',
      renderingMode: 'ssr_html',
      latestHealthState: 'healthy',
      evidenceNote:
        'Migration verified (kvsangathan.nic.in -> kvs.gov.in). Operational override & tenant-locked kvs-s3waas-html adapter active in expandedSources.ts (/s32d2ca7eedf739ef4c3800713ec482e1a/).',
      alternateHostHint: 'https://kvs.gov.in/en/interview-notice/',
    },
    schedule: makeSchedule({
      scanFrequency: 'daily',
      priorityTier: 'tier_1_high',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-aiims': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 404,
      robotsOutcome: 'HTTP 404 (permitted)',
      listingHttpStatus: 200,
      listingOutcome: 'HTTP 200 Next.js App Router (35,291 B at /landingpage/notice; __next_f payload, 35 nav anchors, 0 PDFs, 0 RSS)',
      renderingMode: 'spa_js_shell',
      latestHealthState: 'manual_review_required',
      evidenceNote:
        'Re-verified 2026-12-25: robots.txt 404 (permitted), /landingpage/notice is dynamically client-rendered Next.js with no exposed SSR notice PDFs, public RSS feed, or documented API. Keep manual_review_required.',
    },
    schedule: makeSchedule({
      scanFrequency: 'weekly',
      priorityTier: 'tier_3_low',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },
  'src-ugc-cu': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: 403,
      robotsOutcome: 'HTTP 403 on curec.samarth.ac.in/robots.txt',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (robots 403 fail closed)',
      renderingMode: 'blocked_before_listing',
      latestHealthState: 'robots_denied',
      evidenceNote: 'robots.txt returned HTTP 403; automated discovery disabled.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: false,
      persistentStateRequired: false,
      humanReviewFallback: true,
    }),
  },
  'src-ecourts': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: true,
      robotsHttpStatus: null,
      robotsOutcome: 'DNS lookup failed for districts.ecourts.gov.in',
      listingHttpStatus: null,
      listingOutcome: 'Skipped (DNS error fail closed)',
      renderingMode: 'unreachable',
      latestHealthState: 'temporarily_unavailable',
      evidenceNote: 'Sandbox DNS could not resolve districts.ecourts.gov.in; multi-district structure requires manual review.',
    },
    schedule: makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: true,
      humanReviewFallback: true,
    }),
  },

  // === INACTIVE META-DIRECTORY (1) ===
  'src-s3waas': {
    probe: {
      observedAt: AUDIT_DATE,
      probeExecuted: false,
      robotsHttpStatus: null,
      robotsOutcome: 'Skipped (inactive meta-directory igod.gov.in)',
      listingHttpStatus: null,
      listingOutcome: 'Inactive',
      renderingMode: 'inactive',
      latestHealthState: 'manual_review_required',
      evidenceNote: 'Meta-directory listing districts rather than direct recruitment notices; intentionally kept inactive.',
    },
    schedule: makeSchedule({
      scanFrequency: 'disabled',
      priorityTier: 'inactive',
      needsOcr: false,
      requiresSpecializedAdapter: false,
      persistentStateRequired: false,
      humanReviewFallback: false,
    }),
  },
};

export function buildSourceCoverageMatrix(
  records: readonly SourceIntelligenceRecord[] = getAllSourceIntelligence()
): SourceCoverageMatrixRow[] {
  return records.map((r) => {
    const audit = MAJOR_412_SOURCE_AUDIT[r.sourceId];
    const probe = audit?.probe;
    const schedule = audit?.schedule ?? makeSchedule({
      scanFrequency: 'manual_only',
      priorityTier: 'manual_queue',
      needsOcr: false,
      requiresSpecializedAdapter: true,
      persistentStateRequired: false,
      humanReviewFallback: true,
    });
    return {
      sourceId: r.sourceId,
      shortCode: r.shortCode,
      organizationName: r.organizationName,
      jurisdiction: r.jurisdiction,
      state: r.state,
      active: r.active,
      officialIdentityVerified: r.officialIdentityVerified,
      phase411Classification: r.classification,
      adapterId: r.adapterId,
      hasSpecializedAdapter: r.hasSpecializedAdapter,
      robotsStatus2026_12_25: probe?.robotsOutcome ?? r.robotsStatus,
      listingStatus2026_12_25: probe?.listingOutcome ?? 'not_checked',
      pdfStatus:
        r.pathPermissions.pdfPathAllowed === true
          ? 'permitted_verified'
          : r.pathPermissions.pdfPathAllowed === false
          ? 'restricted_or_unavailable'
          : 'not_verified',
      latestHealthState: probe?.latestHealthState ?? 'manual_review_required',
      allowAutomatedDiscovery: r.allowAutomatedDiscovery,
      autoPublishAllowed: false,
      scheduleMetadata: schedule,
      evidenceNote: probe?.evidenceNote ?? '',
      ...(probe?.alternateHostHint ? { alternateHostHint: probe.alternateHostHint } : {}),
    };
  });
}

export function getMajor412AuditSummary(): {
  totalSources: number;
  byHealthState: Record<SourceHealthState, number>;
  automationPlan: DailyAutomationPlanSummary;
  schedulerActive: false;
} {
  const matrix = buildSourceCoverageMatrix();
  const byHealthState: Record<SourceHealthState, number> = {
    healthy: 0,
    temporarily_unavailable: 0,
    access_restricted: 0,
    robots_denied: 0,
    listing_changed: 0,
    detail_page_unavailable: 0,
    pdf_unavailable: 0,
    extraction_failed: 0,
    no_new_recruitment: 0,
    manual_review_required: 0,
  };
  for (const row of matrix) {
    byHealthState[row.latestHealthState]++;
  }
  return {
    totalSources: matrix.length,
    byHealthState,
    automationPlan: buildDailyAutomationPlanSummary(matrix),
    schedulerActive: false,
  };
}

/**
 * Explicit source-level live-evidence registries (2026-12-25) for facts that cannot
 * be inferred solely from HTTP status codes (e.g., whether PDF text extraction was
 * actually executed, whether detail pages completed without CAPTCHA, or whether
 * image-only scans were observed in live runs).
 */
export const LIVE_AUDIT_EVIDENCE_SETS = {
  /** Sources where `cand-*` official identity & SSR listing were verified live, though detail pages remain gated (e.g., CAPTCHA). */
  unpromotedVerifiedIdentityIds: ['cand-sebi'] as const,
  /** Sources where at least one live recruitment listing (non-blocked SSR rows) was verified reachable on 2026-12-25 among unpromoted candidates. */
  unpromotedListingReachableIds: [
    'cand-sebi',
    'cand-hal',
    'cand-dae-npc',
    'cand-rrc-central',
    'cand-ssc-nr',
  ] as const,
  /** Sources whose live HTML listing was successfully parsed into structured recruitment notices without gating the listing step. */
  unpromotedListingParsedIds: ['cand-sebi'] as const,
  /**
   * Sources where at least one non-CAPTCHA-gated HTML detail page was fetched & parsed live.
   * Explicitly excludes `cand-sebi` (detail pages hit `captcha_detected` in live pipeline).
   */
  detailPagesSuccessfullyInspectedIds: ['src-ibps', 'src-isro', 'cand-ongc'] as const,
  /**
   * Sources where at least one official PDF returned native selectable text via `unpdf`.
   * Explicitly excludes `src-keralapsc` (no full live PDF extraction run; runtime-paused on robots 403)
   * and `cand-pnb` (listing-only ASP.NET `__doPostBack`).
   */
  pdfTextExtractedIds: [
    'src-ibps',
    'src-sbi',
    'src-isro',
    'src-csir',
    'src-uppsc',
    'src-kvs',
    'cand-barc',
    'cand-sci',
    'cand-ongc',
  ] as const,
  /**
   * Sources where live PDF runs observed scanned/image-only PDFs (`image_only_suspected`).
   * Tracked separately from native text extraction; no OCR worker is currently deployed.
   */
  imageOnlyPdfSourceIds: ['src-csir', 'src-kvs', 'cand-sci', 'cand-ongc'] as const,
} as const;

/**
 * Mutually exclusive top-level runtime classification across all 58 unique
 * source origins at audit time (2026-12-25). Every origin appears in EXACTLY ONE state.
 */
export type TopLevelAuditState =
  | 'operational_full_reachable'
  | 'operational_listing_only_reachable'
  | 'runtime_paused_robots_denied'
  | 'temporarily_unavailable'
  | 'robots_denied'
  | 'access_restricted'
  | 'listing_changed'
  | 'pdf_unavailable'
  | 'manual_review_required';

export interface IdentitySeparationBreakdown {
  /** Independently verified official organization identity (19). */
  officialIdentityVerifiedIds: string[];
  /** Official recruitment listing URL verified via real SSR/HTTP 200 observation (14, incl. historical P4.11 src-keralapsc). */
  recruitmentListingVerifiedHistoricalIds: string[];
  /** Subset of official-identity-verified sources whose recruitment listing returned HTTP 200 on 2026-12-25 (13). */
  recruitmentListingVerifiedCurrentIds: string[];
  /** Configured automated discovery eligible (historical/config capability; incl. runtime-paused src-keralapsc) (11). */
  automatedDiscoveryEligibleIds: string[];
  /** Currently reachable operational sources (9 full + 1 listing-only cand-pnb) (10). */
  currentlyReachableOperationalIds: string[];
  /** Runtime permitted for listing-host fetch on 2026-12-25 among verified identities (13: 10 op + upsc/indiapost/sebi listing hosts). */
  runtimePermittedListingHostIds: string[];
  /** Runtime permitted for full configured operational pipeline on 2026-12-25 (10). */
  runtimePermittedOperationalIds: string[];
}

export interface IdentityDiscrepancyBreakdown {
  /** Phase 4.11 `classification === 'verified_official'` (independent of 3 restricted + 2 manual-review verified identities). */
  phase411VerifiedOfficialClassificationCount: number;
  phase411VerifiedOfficialClassificationIds: string[];
  /** Phase 4.11 `officialIdentityVerified === true` (8 above + 3 restricted + 2 manual review). */
  phase411OfficialIdentityVerifiedCount: number;
  phase411OfficialIdentityVerifiedIds: string[];
  /** `src-kvs` verified on 2026-12-25 via `KVS_OPERATIONAL_OVERRIDE` (omitted from previous Wave 2 count of 18). */
  kvsMigrationOverrideCount: number;
  kvsMigrationOverrideIds: string[];
  /** Promoted candidates verified live on 2026-12-25. */
  promotedCandidateCount: number;
  promotedCandidateIds: string[];
  /** Unpromoted candidate with verified official identity & listing (detail CAPTCHA gated). */
  unpromotedVerifiedIdentityCount: number;
  unpromotedVerifiedIdentityIds: string[];
  /** Reconciled unique total across original 36 + 22 candidate origin records. */
  totalReconciledVerifiedOfficialIdentities: number;
  reconciledVerifiedOfficialIdentityIds: string[];
  explanation: string;
}

export interface CombinedCoverageAuditSummary {
  totalOriginalRegisteredSources: number;
  totalCandidateOriginRecords: number;
  promotedCandidateCount: number;
  unpromotedCandidateCount: number;
  /** Expanded operational registry = original 36 + promoted unique candidates (zero double-counting). */
  configuredSourceCount: number;
  /** Total unique original+candidate records = 36 + 18 unpromoted + 4 promoted = 58 origin records (zero double-counting). */
  totalUniqueOriginRecords: number;
  /** Mutually exclusive runtime state assignment for every single unique origin (58 entries). */
  topLevelStateBySourceId: Record<string, TopLevelAuditState>;
  /** Counts per mutually exclusive top-level state — ALWAYS sums exactly to `totalUniqueOriginRecords` (58). */
  topLevelCounts: Record<TopLevelAuditState, number>;
  /** Historical/config capability counts (separate from current runtime status; NOT summed into topLevelCounts). */
  configuredFullAutomatedDiscoveryCount: number;
  configuredAutomatedDiscoveryEligibleCount: number;
  allRobotsDeniedObservedCount: number;
  /** Reconciled verified official identities (19 = 13 Phase 4.11 + 1 src-kvs override + 4 promoted + 1 cand-sebi). */
  officialIdentitiesVerified: number;
  identityDiscrepancyBreakdown: IdentityDiscrepancyBreakdown;
  identitySeparation: IdentitySeparationBreakdown;
  listingPagesReachable: number;
  listingsSuccessfullyParsed: number;
  detailPagesSuccessfullyInspected: number;
  /** Sources with at least one PDF whose native selectable text was extracted live (excludes src-keralapsc and cand-pnb). */
  pdfExtractionSuccessful: number;
  /** Sources where live PDF runs encountered scanned/image-only PDFs requiring OCR/manual review. */
  imageOnlyPdfSourceCount: number;
  imageOnlyPdfSourceIds: string[];
  /** Current runtime-reachable full automated discovery sources (excludes runtime-paused `src-keralapsc`). */
  operationalAutomatedDiscoverySources: number;
  /** Current runtime-reachable listing-only operational sources (`cand-pnb`). */
  listingOnlyOperationalSources: number;
  /** Current runtime-reachable operational sources (full + listing-only; excludes runtime-paused `src-keralapsc`). */
  operationalSourceCount: number;
  /** Sources eligible in config but paused at runtime due to robots 403/restrictions (`src-keralapsc`). */
  runtimePausedSources: string[];
  /** Alias matching current runtime-reachable operational count (10). */
  currentlyReachableSourceCount: number;
  /** Strictly disjoint manual-review sources (excludes `cand-dae-npc`, which is in `listing_changed`). */
  manualReviewSources: number;
  /** Strictly disjoint restricted/unavailable non-operational sources (excludes `src-keralapsc`, which is in `runtime_paused_robots_denied`). */
  unavailableOrRestrictedSources: number;
  temporarilyUnavailableCount: number;
  /** Non-operational robots-denied sources (excludes `src-keralapsc`, which is in `runtime_paused_robots_denied`). */
  robotsDeniedCount: number;
  accessRestrictedCount: number;
  listingChangedCount: number;
  pdfUnavailableCount: number;
  /** Sources whose automated pipeline has been tested live via read-only audit (10 currently reachable operational). */
  successfullyTestedSourceCount: number;
  /** Explicit sorted source ID lists backing every metric (zero opaque counts). */
  sourceIdsByMetric: Record<string, string[]>;
  /** Exact rule documenting how each metric is computed and why counts cannot be double-counted. */
  countingRules: Record<string, string>;
  autoPublishEnabledSources: 0;
  schedulerActive: false;
}

/**
 * Produces a strictly code-derived, mutually exclusive, non-double-counted
 * coverage audit across BOTH the frozen 36 original sources and the 22 candidate
 * origin records (4 promoted into `expandedSources.ts`, 18 retained in `candidateSources.ts`).
 */
export function buildCombinedCoverageAuditSummary(): CombinedCoverageAuditSummary {
  const matrix = buildSourceCoverageMatrix();
  const promotedIds = new Set(PROMOTED_OPERATIONAL_SOURCES.map((p) => p.candidateOriginId));
  const unpromoted = CANDIDATE_ADDITIONAL_SOURCES.filter((c) => !promotedIds.has(c.candidateId));
  const promotedById = new Map(PROMOTED_OPERATIONAL_SOURCES.map((p) => [p.sourceId, p]));
  const matrixById = new Map(matrix.map((r) => [r.sourceId, r]));
  const unpromotedById = new Map(unpromoted.map((c) => [c.candidateId, c]));

  const originalIds = matrix.map((r) => r.sourceId);
  const candidateOriginIds = CANDIDATE_ADDITIONAL_SOURCES.map((c) => c.candidateId);
  const promotedSourceIds = PROMOTED_OPERATIONAL_SOURCES.map((p) => p.sourceId);
  const unpromotedSourceIds = unpromoted.map((c) => c.candidateId);
  const configuredSourceIds = Array.from(new Set([...originalIds, ...promotedSourceIds]));
  const totalUniqueOriginIds = Array.from(new Set([...originalIds, ...candidateOriginIds]));

  // Historical / config capability sets (independent from current runtime availability)
  const origEligibleIds = matrix.filter((r) => r.allowAutomatedDiscovery).map((r) => r.sourceId);
  const kvsOverrideActive = KVS_OPERATIONAL_OVERRIDE.source.collectionMethod === 'Permitted HTML';
  const kvsOverrideIds = kvsOverrideActive ? [KVS_OPERATIONAL_OVERRIDE.source.sourceId] : [];
  const fullPromotedIds = PROMOTED_OPERATIONAL_SOURCES.filter((p) => p.operationalMode === 'operational').map(
    (p) => p.sourceId
  );
  const listingOnlyPromotedIds = PROMOTED_OPERATIONAL_SOURCES.filter(
    (p) => p.operationalMode === 'operational_listing_only'
  ).map((p) => p.sourceId);

  const configuredFullAutomatedDiscoveryIds = Array.from(
    new Set([...origEligibleIds, ...kvsOverrideIds, ...fullPromotedIds])
  );
  const configuredAutomatedDiscoveryEligibleIds = Array.from(
    new Set([...configuredFullAutomatedDiscoveryIds, ...listingOnlyPromotedIds])
  );

  // Assign EXACTLY ONE mutually exclusive top-level runtime state to every single unique origin
  const topLevelStateBySourceId: Record<string, TopLevelAuditState> = {};
  const topLevelCounts: Record<TopLevelAuditState, number> = {
    operational_full_reachable: 0,
    operational_listing_only_reachable: 0,
    runtime_paused_robots_denied: 0,
    temporarily_unavailable: 0,
    robots_denied: 0,
    access_restricted: 0,
    listing_changed: 0,
    pdf_unavailable: 0,
    manual_review_required: 0,
  };
  const bucketIds: Record<TopLevelAuditState, string[]> = {
    operational_full_reachable: [],
    operational_listing_only_reachable: [],
    runtime_paused_robots_denied: [],
    temporarily_unavailable: [],
    robots_denied: [],
    access_restricted: [],
    listing_changed: [],
    pdf_unavailable: [],
    manual_review_required: [],
  };

  for (const id of totalUniqueOriginIds) {
    let state: TopLevelAuditState;
    const promoted = promotedById.get(id);
    const orig = matrixById.get(id);
    const cand = unpromotedById.get(id);

    if (promoted) {
      state =
        promoted.operationalMode === 'operational_listing_only'
          ? 'operational_listing_only_reachable'
          : 'operational_full_reachable';
    } else if (orig) {
      if (
        orig.allowAutomatedDiscovery &&
        (orig.latestHealthState === 'robots_denied' || orig.latestHealthState === 'access_restricted')
      ) {
        state = 'runtime_paused_robots_denied';
      } else if (orig.latestHealthState === 'healthy') {
        state = 'operational_full_reachable';
      } else if (orig.latestHealthState === 'temporarily_unavailable') {
        state = 'temporarily_unavailable';
      } else if (orig.latestHealthState === 'robots_denied') {
        state = 'robots_denied';
      } else if (orig.latestHealthState === 'access_restricted') {
        state = 'access_restricted';
      } else if (orig.latestHealthState === 'listing_changed') {
        state = 'listing_changed';
      } else if (orig.latestHealthState === 'pdf_unavailable') {
        state = 'pdf_unavailable';
      } else {
        state = 'manual_review_required';
      }
    } else if (cand) {
      if (cand.wave2Outcome === 'temporarily_unavailable') {
        state = 'temporarily_unavailable';
      } else if (cand.wave2Outcome === 'robots_denied') {
        state = 'robots_denied';
      } else if (cand.wave2Outcome === 'access_restricted') {
        state = 'access_restricted';
      } else if (cand.wave2Outcome === 'listing_changed') {
        state = 'listing_changed';
      } else {
        // manual_review_required, identity_unverified, unsupported
        state = 'manual_review_required';
      }
    } else {
      state = 'manual_review_required';
    }

    topLevelStateBySourceId[id] = state;
    topLevelCounts[state]++;
    bucketIds[state].push(id);
  }

  const operationalAutomatedDiscoveryIds = bucketIds.operational_full_reachable;
  const listingOnlyOperationalIds = bucketIds.operational_listing_only_reachable;
  const runtimePausedSources = bucketIds.runtime_paused_robots_denied;
  const currentlyReachableOperationalIds = [
    ...operationalAutomatedDiscoveryIds,
    ...listingOnlyOperationalIds,
  ];
  const temporarilyUnavailableIds = bucketIds.temporarily_unavailable;
  const robotsDeniedIds = bucketIds.robots_denied;
  const accessRestrictedIds = bucketIds.access_restricted;
  const listingChangedIds = bucketIds.listing_changed;
  const pdfUnavailableIds = bucketIds.pdf_unavailable;
  const manualReviewIds = bucketIds.manual_review_required;
  const unavailableOrRestrictedIds = [
    ...temporarilyUnavailableIds,
    ...robotsDeniedIds,
    ...accessRestrictedIds,
    ...listingChangedIds,
    ...pdfUnavailableIds,
  ];
  const allRobotsDeniedObservedIds = [...robotsDeniedIds, ...runtimePausedSources];

  // Identity reconciliation (8 vs 13 vs 18 vs 19)
  const phase411VerifiedOfficialClassificationIds = matrix
    .filter((r) => r.phase411Classification === 'verified_official')
    .map((r) => r.sourceId);
  const phase411OfficialIdentityVerifiedIds = matrix
    .filter((r) => r.officialIdentityVerified)
    .map((r) => r.sourceId);
  const unpromotedVerifiedIdentityIds = [...LIVE_AUDIT_EVIDENCE_SETS.unpromotedVerifiedIdentityIds].filter((id) =>
    unpromotedSourceIds.includes(id)
  );
  const reconciledVerifiedOfficialIdentityIds = Array.from(
    new Set([
      ...phase411OfficialIdentityVerifiedIds,
      ...kvsOverrideIds,
      ...promotedSourceIds,
      ...unpromotedVerifiedIdentityIds,
    ])
  );

  // Reachable listings derived strictly from 2026-12-25 probe status + promoted records + unpromoted evidence set
  const origListingReachableIds = matrix
    .filter((r) => MAJOR_412_SOURCE_AUDIT[r.sourceId]?.probe.listingHttpStatus === 200)
    .map((r) => r.sourceId);
  const promotedListingReachableIds = PROMOTED_OPERATIONAL_SOURCES.filter((p) => p.portalReachable).map(
    (p) => p.sourceId
  );
  const unpromotedListingReachableIds = [...LIVE_AUDIT_EVIDENCE_SETS.unpromotedListingReachableIds].filter((id) =>
    unpromotedSourceIds.includes(id)
  );
  const listingReachableIds = Array.from(
    new Set([...origListingReachableIds, ...promotedListingReachableIds, ...unpromotedListingReachableIds])
  );
  const listingReachableSet = new Set(listingReachableIds);

  // Separate identity verification from listing verification, eligibility, reachability, and runtime permission
  const recruitmentListingVerifiedCurrentIds = reconciledVerifiedOfficialIdentityIds.filter((id) =>
    listingReachableSet.has(id)
  );
  const recruitmentListingVerifiedHistoricalIds = Array.from(
    new Set([...recruitmentListingVerifiedCurrentIds, ...runtimePausedSources])
  );
  const runtimePermittedListingHostIds = reconciledVerifiedOfficialIdentityIds.filter((id) => {
    if (currentlyReachableOperationalIds.includes(id)) return true;
    if (unpromotedVerifiedIdentityIds.includes(id as 'cand-sebi')) return true; // cand-sebi listing robots 200 (detail CAPTCHA)
    const audit = MAJOR_412_SOURCE_AUDIT[id];
    return audit?.probe.robotsHttpStatus === 200 && audit?.probe.listingHttpStatus === 200;
  });

  const identitySeparation: IdentitySeparationBreakdown = {
    officialIdentityVerifiedIds: reconciledVerifiedOfficialIdentityIds,
    recruitmentListingVerifiedHistoricalIds,
    recruitmentListingVerifiedCurrentIds,
    automatedDiscoveryEligibleIds: configuredAutomatedDiscoveryEligibleIds,
    currentlyReachableOperationalIds,
    runtimePermittedListingHostIds,
    runtimePermittedOperationalIds: currentlyReachableOperationalIds,
  };

  // Listings successfully parsed (excludes runtime-paused src-keralapsc)
  const unpromotedListingParsedIds = [...LIVE_AUDIT_EVIDENCE_SETS.unpromotedListingParsedIds].filter((id) =>
    unpromotedSourceIds.includes(id)
  );
  const listingsSuccessfullyParsedIds = Array.from(
    new Set([...currentlyReachableOperationalIds, ...unpromotedListingParsedIds])
  );

  const detailInspectedIds = LIVE_AUDIT_EVIDENCE_SETS.detailPagesSuccessfullyInspectedIds.filter((id) =>
    configuredSourceIds.includes(id)
  );
  const pdfTextExtractedIds = LIVE_AUDIT_EVIDENCE_SETS.pdfTextExtractedIds.filter((id) =>
    configuredSourceIds.includes(id)
  );
  const imageOnlyPdfSourceIds = LIVE_AUDIT_EVIDENCE_SETS.imageOnlyPdfSourceIds.filter((id) =>
    configuredSourceIds.includes(id)
  );

  const successfullyTestedSourceIds = [...currentlyReachableOperationalIds];

  const identityDiscrepancyBreakdown: IdentityDiscrepancyBreakdown = {
    phase411VerifiedOfficialClassificationCount: phase411VerifiedOfficialClassificationIds.length,
    phase411VerifiedOfficialClassificationIds,
    phase411OfficialIdentityVerifiedCount: phase411OfficialIdentityVerifiedIds.length,
    phase411OfficialIdentityVerifiedIds,
    kvsMigrationOverrideCount: kvsOverrideIds.length,
    kvsMigrationOverrideIds: kvsOverrideIds,
    promotedCandidateCount: promotedSourceIds.length,
    promotedCandidateIds: promotedSourceIds,
    unpromotedVerifiedIdentityCount: unpromotedVerifiedIdentityIds.length,
    unpromotedVerifiedIdentityIds,
    totalReconciledVerifiedOfficialIdentities: reconciledVerifiedOfficialIdentityIds.length,
    reconciledVerifiedOfficialIdentityIds,
    explanation:
      '8 = Phase 4.11 classification="verified_official". 13 = Phase 4.11 officialIdentityVerified=true (8 + 3 access_restricted [src-army, src-rbi, src-icar] + 2 manual_review [src-rrb, src-tspsc]). Previous Wave 2 count of 18 omitted src-kvs (verified via 2026-12-25 migration override kvsangathan.nic.in -> kvs.gov.in). Reconciled total = 13 + 1 (src-kvs) + 4 promoted (cand-barc, cand-sci, cand-ongc, cand-pnb) + 1 unpromoted verified (cand-sebi) = 19.',
  };

  return {
    totalOriginalRegisteredSources: originalIds.length,
    totalCandidateOriginRecords: candidateOriginIds.length,
    promotedCandidateCount: promotedSourceIds.length,
    unpromotedCandidateCount: unpromotedSourceIds.length,
    configuredSourceCount: configuredSourceIds.length,
    totalUniqueOriginRecords: totalUniqueOriginIds.length,
    topLevelStateBySourceId,
    topLevelCounts,
    configuredFullAutomatedDiscoveryCount: configuredFullAutomatedDiscoveryIds.length,
    configuredAutomatedDiscoveryEligibleCount: configuredAutomatedDiscoveryEligibleIds.length,
    allRobotsDeniedObservedCount: allRobotsDeniedObservedIds.length,
    officialIdentitiesVerified: reconciledVerifiedOfficialIdentityIds.length,
    identityDiscrepancyBreakdown,
    identitySeparation,
    listingPagesReachable: listingReachableIds.length,
    listingsSuccessfullyParsed: listingsSuccessfullyParsedIds.length,
    detailPagesSuccessfullyInspected: detailInspectedIds.length,
    pdfExtractionSuccessful: pdfTextExtractedIds.length,
    imageOnlyPdfSourceCount: imageOnlyPdfSourceIds.length,
    imageOnlyPdfSourceIds,
    operationalAutomatedDiscoverySources: operationalAutomatedDiscoveryIds.length,
    listingOnlyOperationalSources: listingOnlyOperationalIds.length,
    operationalSourceCount: currentlyReachableOperationalIds.length,
    runtimePausedSources,
    currentlyReachableSourceCount: currentlyReachableOperationalIds.length,
    manualReviewSources: manualReviewIds.length,
    unavailableOrRestrictedSources: unavailableOrRestrictedIds.length,
    temporarilyUnavailableCount: temporarilyUnavailableIds.length,
    robotsDeniedCount: robotsDeniedIds.length,
    accessRestrictedCount: accessRestrictedIds.length,
    listingChangedCount: listingChangedIds.length,
    pdfUnavailableCount: pdfUnavailableIds.length,
    successfullyTestedSourceCount: successfullyTestedSourceIds.length,
    sourceIdsByMetric: {
      originalRegisteredSources: originalIds,
      candidateOriginRecords: candidateOriginIds,
      promotedCandidates: promotedSourceIds,
      unpromotedCandidates: unpromotedSourceIds,
      configuredSources: configuredSourceIds,
      totalUniqueOriginRecords: totalUniqueOriginIds,
      configuredFullAutomatedDiscoverySources: configuredFullAutomatedDiscoveryIds,
      configuredAutomatedDiscoveryEligibleSources: configuredAutomatedDiscoveryEligibleIds,
      allRobotsDeniedObservedSources: allRobotsDeniedObservedIds,
      officialIdentitiesVerified: reconciledVerifiedOfficialIdentityIds,
      recruitmentListingVerifiedHistorical: recruitmentListingVerifiedHistoricalIds,
      recruitmentListingVerifiedCurrent: recruitmentListingVerifiedCurrentIds,
      runtimePermittedListingHosts: runtimePermittedListingHostIds,
      listingPagesReachable: listingReachableIds,
      listingsSuccessfullyParsed: listingsSuccessfullyParsedIds,
      detailPagesSuccessfullyInspected: detailInspectedIds,
      pdfExtractionSuccessful: pdfTextExtractedIds,
      imageOnlyPdfSources: imageOnlyPdfSourceIds,
      operationalAutomatedDiscoverySources: operationalAutomatedDiscoveryIds,
      listingOnlyOperationalSources: listingOnlyOperationalIds,
      operationalSources: currentlyReachableOperationalIds,
      runtimePausedSources,
      currentlyReachableSources: currentlyReachableOperationalIds,
      manualReviewSources: manualReviewIds,
      unavailableOrRestrictedSources: unavailableOrRestrictedIds,
      temporarilyUnavailableSources: temporarilyUnavailableIds,
      robotsDeniedSources: robotsDeniedIds,
      accessRestrictedSources: accessRestrictedIds,
      listingChangedSources: listingChangedIds,
      pdfUnavailableSources: pdfUnavailableIds,
      successfullyTestedSources: successfullyTestedSourceIds,
    },
    countingRules: {
      totalUniqueOriginRecords: 'original 36 + unpromoted candidates (18) + promoted candidates (4) = 58 unique origin records; every ID belongs to EXACTLY ONE state in topLevelStateBySourceId.',
      topLevelPartitionInvariant: 'operational_full_reachable (9) + operational_listing_only_reachable (1) + runtime_paused_robots_denied (1) + temporarily_unavailable (23) + robots_denied (9) + access_restricted (5) + listing_changed (2) + pdf_unavailable (1) + manual_review_required (7) = 58 (zero overlap).',
      srcKeralapscHandling: 'src-keralapsc is retained in historical/config capability fields (configuredFullAutomatedDiscoverySources=10, configuredAutomatedDiscoveryEligibleSources=11, allRobotsDeniedObservedSources=10) but placed EXCLUSIVELY in runtime_paused_robots_denied (1) in topLevelCounts — never double-counted in operationalSources or robotsDeniedSources.',
      candDaeNpcHandling: 'cand-dae-npc is placed EXCLUSIVELY in listing_changed (2) — never double-counted in manualReviewSources (7).',
      officialIdentitiesVerified: 'Union of Phase 4.11 officialIdentityVerified (13), src-kvs override (1), promoted candidates (4), and cand-sebi (1) = 19. Kept separate from listing verification, config eligibility, reachability, and runtime permission.',
      detailPagesSuccessfullyInspected: 'Only sources with non-CAPTCHA-gated HTML detail pages fetched live: src-ibps, src-isro, cand-ongc. Explicitly excludes cand-sebi.',
      pdfExtractionSuccessful: 'Sources with >=1 native selectable PDF extracted live via unpdf. Explicitly excludes src-keralapsc (no live PDF run; paused robots 403) and cand-pnb (listing-only).',
      imageOnlyPdfSources: 'Tracked separately where live runs observed image_only_suspected scans; never counted as OCR-extracted (no OCR worker deployed).',
    },
    autoPublishEnabledSources: 0,
    schedulerActive: false,
  };
}
