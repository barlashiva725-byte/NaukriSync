/**
 * Evidence-Backed Official Source Intelligence Layer (Detailed Phase 4.11)
 *
 * Parent milestone: Original Phase 4.8 — Controlled Live Scanner Integration.
 *
 * Single-source-of-truth backend overlay built directly on top of
 * `OFFICIAL_SOURCES` (`src/data/officialSources.ts`), `VERIFIED_DEFAULT_FEED_URLS`,
 * `SOURCE_APPROVED_HOSTNAMES`, and `resolveSourceAdapter()`.
 * Does NOT duplicate or fork the master source registry.
 *
 * Core invariants:
 *   - Never invent official URLs, RSS feeds, API endpoints, or ownership claims.
 *   - Never classify a source as `verified_official` solely from a `.gov.in` name.
 *   - Source intelligence NEVER grants automatic vacancy publication (`autoPublishAllowed: false`).
 *   - Robots.txt 403/418/5xx/timeout fail closed (never treated as permission to crawl).
 *   - Third-party job sites, Telegram channels, and aggregators are never authoritative sources.
 *
 * Do NOT import this module from frontend React code.
 */

import { OFFICIAL_SOURCES } from '../../src/data/officialSources';
import { isAllowedOfficialUrl } from './compliance';
import { resolveSourceAdapter } from './adapters';
import {
  type CollectionMethod,
  type ScanSourceRecord,
  VERIFIED_DEFAULT_FEED_URLS,
  getApprovedHostnamesForSource,
  getMaxPdfPagesForSource,
} from './scannerConfig';

export type SourceIntelligenceClassification =
  | 'verified_official'
  | 'official_identity_unconfirmed'
  | 'official_access_restricted'
  | 'unsupported_format'
  | 'manual_review_required'
  | 'inactive_or_unavailable';

export type RobotsObservationStatus =
  | 'allowed_200'
  | 'missing_404_or_410'
  | 'blocked_403'
  | 'blocked_418'
  | 'server_error_5xx'
  | 'timeout_or_error'
  | 'not_checked';

export type SourceJurisdiction =
  | 'Central Government'
  | 'State Government'
  | 'Autonomous / Multi-State';

export type SourceConfidence = 'high' | 'medium' | 'low';

export type NoticeFormat = 'pdf' | 'html_listing' | 'html_detail_page' | 'rss_xml' | 'atom_xml' | 'json_api';

export interface PathPermissionCheck {
  listingPathAllowed: boolean | null;
  detailPathAllowed: boolean | null;
  pdfPathAllowed: boolean | null;
  extraHostRobotsStatus?: Record<string, RobotsObservationStatus>;
  notes?: string;
}

export interface SourceIntelligenceRecord {
  sourceId: string;
  organizationName: string;
  shortCode: string;
  jurisdiction: SourceJurisdiction;
  state: string;
  recruitmentCategories: string[];
  officialWebsiteUrl: string;
  recruitmentListingUrl: string;
  detailPageUrlPattern?: string;
  /** Official RSS/Atom URL ONLY when verified directly on an approved official host. */
  feedUrl?: string;
  /** Officially documented public JSON API ONLY when verified. None verified yet. */
  publicApiUrl?: string;
  documentPatterns: string[];
  expectedNoticeFormats: NoticeFormat[];
  collectionMethod: CollectionMethod;
  adapterId: string;
  hasSpecializedAdapter: boolean;
  adapterSupported: boolean;
  maxPdfPages: number;
  requiredHostnames: string[];
  active: boolean;
  /** Independent from crawling eligibility: true only when official organization identity is evidence-verified. */
  officialIdentityVerified: boolean;
  robotsStatus: RobotsObservationStatus;
  robotsObservedAt: string;
  robotsDisallowCount?: number;
  crawlDelayMs: number | null;
  /** Per-path robots.txt evaluation results (null = not checked / unverified). */
  pathPermissions: PathPermissionCheck;
  accessRestrictions: string[];
  rateLimitNotes: string;
  evidenceUrl: string;
  evidenceRetrievedAt: string;
  lastSuccessfulObservationAt: string;
  confidence: SourceConfidence;
  classification: SourceIntelligenceClassification;
  /** Independent crawling eligibility: requires active + verified identity + compatible adapter + permitted listing/detail/PDF paths. */
  allowAutomatedDiscovery: boolean;
  /** Invariant: official source status NEVER authorizes auto-publishing unverified notices. */
  autoPublishAllowed: false;
  knownLimitations: string[];
  nextRecommendedAction: string;
}

export interface SourceIntelligenceSummary {
  total: number;
  byClassification: Record<SourceIntelligenceClassification, number>;
  byJurisdiction: Record<SourceJurisdiction, number>;
  byRobotsStatus: Record<RobotsObservationStatus, number>;
  specializedAdapterCount: number;
  automatedDiscoveryEligibleCount: number;
  verifiedFeedCount: number;
  verifiedPublicApiCount: number;
  stateCountCovered: number;
  statesCovered: string[];
}

export interface DuplicateSourceFinding {
  kind: 'duplicate_source_id' | 'duplicate_website_url' | 'duplicate_recruitment_url';
  key: string;
  sourceIds: string[];
}

export interface SourceValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

interface SourceEvidenceOverlay {
  classification: SourceIntelligenceClassification;
  officialIdentityVerified?: boolean;
  confidence: SourceConfidence;
  robotsStatus: RobotsObservationStatus;
  robotsObservedAt: string;
  robotsDisallowCount?: number;
  crawlDelayMs?: number | null;
  pathPermissions?: PathPermissionCheck;
  lastSuccessfulObservationAt?: string;
  evidenceUrl?: string;
  evidenceRetrievedAt?: string;
  detailPageUrlPattern?: string;
  documentPatterns?: string[];
  expectedNoticeFormats?: NoticeFormat[];
  accessRestrictions?: string[];
  rateLimitNotes?: string;
  knownLimitations: string[];
  nextRecommendedAction: string;
}

const AUDIT_DATE = '2026-12-24';

/**
 * Evidence-backed observations from repository inspection and low-impact
 * read-only checks performed on 2026-12-22 through 2026-12-24.
 *
 * Sources NOT listed here default conservatively to `manual_review_required`
 * (or `inactive_or_unavailable` when `active === false`).
 */
const SOURCE_EVIDENCE_OVERLAYS: Readonly<Record<string, SourceEvidenceOverlay>> = {
  'src-upsc': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'blocked_403',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: false,
      detailPathAllowed: false,
      pdfPathAllowed: false,
      notes: 'Intermittent robots.txt: returned HTTP 200 (0 disallow) at 03:07Z and HTTP 403 at 05:21Z on 2026-12-24; failing closed while 403 is active.',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://www.upsc.gov.in/active-examinations/',
    evidenceRetrievedAt: AUDIT_DATE,
    detailPageUrlPattern: '/active-examinations/<slug>/',
    documentPatterns: ['/uploads/YYYY/MM/AdvtNo-*.pdf', 'RSS 2.0 XML at /rss-feed/'],
    expectedNoticeFormats: ['rss_xml', 'html_listing', 'html_detail_page', 'pdf'],
    accessRestrictions: ['Intermittent robots.txt HTTP 403 observed on 2026-12-24T05:21Z (was HTTP 200 at 03:07Z); automated discovery paused fail-closed.'],
    rateLimitNotes: 'Default 3s min same-domain delay; do not bypass HTTP 403.',
    knownLimitations: [
      'Official identity is confirmed, but robots.txt intermittently returns HTTP 403 so automated discovery is currently withheld.',
      'Listing anchors can emit generic titles (e.g., "Union Public Service Commission"); verifier holds those in Pending Verification.',
      'Long recruitment advertisements (22+ pages) require up to 30-page PDF extraction cap.',
    ],
    nextRecommendedAction: 'Confirm stable robots.txt HTTP 200 and improve per-item title extraction before re-enabling automated discovery in Phase 4.12.',
  },
  'src-isro': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'missing_404_or_410',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: true,
      detailPathAllowed: true,
      pdfPathAllowed: true,
      notes: 'robots.txt returned HTTP 404 (no robots.txt published; treated as permitted per existing compliance rules).',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://www.isro.gov.in/Careers.html',
    evidenceRetrievedAt: AUDIT_DATE,
    detailPageUrlPattern: '*(Recruitment|ICRB|URSC|VSSC|SHAR|NRSC|NESAC|DOS|LPSC|IPRC|SAC)*.html',
    documentPatterns: ['/media_isro/pdf/*.pdf (recruitment ads mixed with post-application forms/panels)'],
    expectedNoticeFormats: ['html_listing', 'html_detail_page', 'pdf'],
    accessRestrictions: ['No robots.txt published (HTTP 404 treated per existing compliance rules).'],
    rateLimitNotes: 'Default 3s min same-domain delay; cap detail pages per run.',
    knownLimitations: [
      'Detail pages bundle genuine advertisements alongside interview schedules, selection panels, bio-data, and TA claim forms.',
      'Some multi-page PDFs exceed 20 pages (44–53 pages observed) and are extracted partially.',
    ],
    nextRecommendedAction: 'Continue monitoring post-application filtering and partial PDF coverage in Phase 4.12.',
  },
  'src-csir': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'allowed_200',
    robotsObservedAt: AUDIT_DATE,
    robotsDisallowCount: 34,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: true,
      detailPathAllowed: true,
      pdfPathAllowed: true,
      notes: 'All 34 Disallow rules are Drupal system/auth paths (/core/, /admin/, /search/, /user/*); /en/career-opportunities, detail pages, and /sites/default/files/*.pdf are explicitly permitted.',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://www.csir.res.in/en/career-opportunities',
    evidenceRetrievedAt: AUDIT_DATE,
    detailPageUrlPattern: '/(en/)?career-opportunities/<slug>',
    documentPatterns: ['/sites/default/files/YYYY-MM/*.pdf'],
    expectedNoticeFormats: ['html_listing', 'html_detail_page', 'pdf'],
    accessRestrictions: ['robots.txt defines 34 Drupal system Disallow rules; listing, detail, and /sites/default/files/ PDF paths are permitted.'],
    rateLimitNotes: 'Default 3s min same-domain delay; respect all 34 robots.txt Disallow paths.',
    knownLimitations: [
      'Multiple PDFs are image-only scans (4 image_only_suspected observed on 2026-12-24).',
      'Some attachments exceed 5 MB cap (marks.pdf 5.61 MB, Annexure-22-9-2023.pdf 9.43 MB).',
      'Listing page can contain neighboring text mentioning UPSC Pratibha Setu portal.',
    ],
    nextRecommendedAction: 'Keep scanned/oversized PDFs flagged for manual review; expand listing selector isolation in Phase 4.12.',
  },
  'src-ibps': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'medium',
    robotsStatus: 'missing_404_or_410',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: true,
      detailPathAllowed: true,
      pdfPathAllowed: true,
      notes: 'robots.txt returned HTTP 404 (no robots.txt published; treated as permitted per existing compliance rules).',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://www.ibps.in/index.php/recruitment/',
    evidenceRetrievedAt: AUDIT_DATE,
    detailPageUrlPattern: '/index.php/(crp|common-recruitment|recruitment-|so-|po-|clerk-|rrb-)*',
    documentPatterns: ['Detail page links to PDFs and online registration portals'],
    expectedNoticeFormats: ['html_listing', 'html_detail_page', 'pdf'],
    accessRestrictions: ['Transient connection failure observed on one probe (2026-12-24); earlier Phase 4.10 run succeeded HTTP 200.'],
    rateLimitNotes: 'Default 3s min same-domain delay; avoid rapid retries on transient errors.',
    knownLimitations: [
      'Single-page listing links can carry noisy navigation text as anchor title.',
      'Intermittent network/timeout behavior observed across probes.',
    ],
    nextRecommendedAction: 'Refine IBPS link-title parsing and confirm stability during Phase 4.12 controlled runs.',
  },
  'src-uppsc': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'missing_404_or_410',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: true,
      detailPathAllowed: true,
      pdfPathAllowed: true,
      notes: 'robots.txt returned HTTP 404 (no robots.txt published; treated as permitted per existing compliance rules).',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://uppsc.up.nic.in/CandidatePages/Notifications.aspx',
    evidenceRetrievedAt: AUDIT_DATE,
    detailPageUrlPattern: '/View_Advertisement.aspx?ID=<id>',
    documentPatterns: ['ASP.NET WebForms notification table linking to View_Advertisement.aspx'],
    expectedNoticeFormats: ['html_listing', 'html_detail_page', 'pdf'],
    accessRestrictions: ['No robots.txt published (HTTP 404). Postback links are skipped cleanly.'],
    rateLimitNotes: 'Default 3s min same-domain delay.',
    knownLimitations: [
      'Anchor labels often read literally "View Advertisement"; verifier holds generic labels in Pending Verification.',
      'Some actions rely on ASP.NET postbacks which are not executed.',
    ],
    nextRecommendedAction: 'Extract row description (post/exam name) alongside View_Advertisement link in Phase 4.12.',
  },
  'src-keralapsc': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'allowed_200',
    robotsObservedAt: AUDIT_DATE,
    robotsDisallowCount: 22,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: true,
      detailPathAllowed: true,
      pdfPathAllowed: true,
      notes: 'All 22 Disallow rules are Drupal system/auth paths (/core/, /admin/, /search/, /user/*); /notifications, detail pages, and /sites/default/files/*.pdf are permitted.',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://www.keralapsc.gov.in/notifications',
    evidenceRetrievedAt: AUDIT_DATE,
    detailPageUrlPattern: '/(category-no|notifications/<slug>)',
    documentPatterns: ['Drupal-based notifications listing linking to category detail pages and PDFs'],
    expectedNoticeFormats: ['html_listing', 'html_detail_page', 'pdf'],
    accessRestrictions: ['robots.txt defines 22 Drupal system Disallow rules; listing, detail, and PDF paths are permitted.'],
    rateLimitNotes: 'Default 3s min same-domain delay; honor all 22 robots.txt Disallow rules.',
    knownLimitations: [
      'No full end-to-end live PDF extraction run completed yet in Phase 4.10–4.11 (only robots + listing HTTP 200 verified).',
    ],
    nextRecommendedAction: 'Run controlled read-only two-hop extraction validation in Phase 4.12.',
  },
  'src-sbi': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'missing_404_or_410',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: true,
      detailPathAllowed: true,
      pdfPathAllowed: true,
      notes: 'Latest robots.txt probe (05:21Z) returned HTTP 404 (no rules published); earlier probe (03:07Z) returned HTTP 200 with 1 Disallow rule allowing /web/careers/current-openings.',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://sbi.bank.in/web/careers/current-openings',
    evidenceRetrievedAt: AUDIT_DATE,
    documentPatterns: ['/documents/*ADVT*.pdf (mixed with biodata/CTC/handout PDFs)'],
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['Inconsistent robots.txt edge responses observed (200 with 1 rule at 03:07Z, 404 at 05:21Z). Legacy sbi.co.in redirects to sbi.bank.in.'],
    rateLimitNotes: 'Default 3s min same-domain delay.',
    knownLimitations: [
      'Current-openings page lists recruitment PDFs alongside biodata, CTC negotiation, and handout forms.',
      'No full end-to-end live PDF extraction run completed yet in Phase 4.10–4.11.',
    ],
    nextRecommendedAction: 'Verify live robots.txt rule stability and PDF extraction in Phase 4.12.',
  },
  'src-indiapost': {
    classification: 'verified_official',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'allowed_200',
    robotsObservedAt: AUDIT_DATE,
    robotsDisallowCount: 0,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: true,
      detailPathAllowed: true,
      pdfPathAllowed: false,
      extraHostRobotsStatus: {
        'indiapostgdsonline.gov.in': 'allowed_200',
        'indiapostgdsonline.cept.gov.in': 'server_error_5xx',
      },
      notes: 'Listing host indiapostgdsonline.gov.in robots.txt returns HTTP 200 (Allow: /), but extra PDF host indiapostgdsonline.cept.gov.in robots.txt returned HTTP 503 on 2026-12-24T05:21Z (fail closed).',
    },
    lastSuccessfulObservationAt: AUDIT_DATE,
    evidenceUrl: 'https://indiapostgdsonline.gov.in',
    evidenceRetrievedAt: AUDIT_DATE,
    documentPatterns: ['Notifications hosted on indiapostgdsonline.cept.gov.in/Notifications1/*.pdf'],
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['Extra PDF host indiapostgdsonline.cept.gov.in returned robots.txt HTTP 503 on 2026-12-24T05:21Z; PDF hops fail closed.'],
    rateLimitNotes: 'Default 3s min same-domain delay across both hostnames.',
    knownLimitations: [
      'Official identity and listing page are verified, but automated discovery is paused while the PDF host returns robots.txt HTTP 503.',
      'Standalone annexures and merit lists appear alongside recruitment notifications.',
    ],
    nextRecommendedAction: 'Re-check indiapostgdsonline.cept.gov.in robots.txt health in Phase 4.12 before enabling automated PDF discovery.',
  },
  'src-rbi': {
    classification: 'official_access_restricted',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'blocked_418',
    robotsObservedAt: '2026-12-23',
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: false,
      detailPathAllowed: false,
      pdfPathAllowed: false,
      notes: 'HTTP 418 returned on robots.txt / automated fetch; fail closed.',
    },
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://rbi.org.in/notifications_rss.xml',
    evidenceRetrievedAt: '2026-12-23',
    documentPatterns: ['Official RSS 2.0 XML at rbi.org.in/notifications_rss.xml (regulatory circulars + recruitment notices)'],
    expectedNoticeFormats: ['rss_xml', 'pdf'],
    accessRestrictions: ['HTTP 418 returned on robots.txt / automated fetch in prior audit; intentionally NOT retried in Phase 4.10–4.11.'],
    rateLimitNotes: 'Do not retry aggressively while HTTP 418 block is active.',
    knownLimitations: [
      'Blocked by server anti-bot / HTTP 418 response; automated crawler fails closed.',
      'RSS feed mixes regulatory circulars with occasional recruitment notices.',
    ],
    nextRecommendedAction: 'Keep in manual review / skipped_policy unless official access permission or feed status changes.',
  },
  'src-icar': {
    classification: 'official_access_restricted',
    officialIdentityVerified: true,
    confidence: 'high',
    robotsStatus: 'blocked_403',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: false,
      detailPathAllowed: false,
      pdfPathAllowed: false,
      notes: 'robots.txt returned HTTP 403 on 2026-12-24; fail closed.',
    },
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://icar.org.in/robots.txt',
    evidenceRetrievedAt: AUDIT_DATE,
    documentPatterns: ['/vacancies/<slug>, /recruitment/<slug>, /node/<id>'],
    expectedNoticeFormats: ['html_listing', 'html_detail_page', 'pdf'],
    accessRestrictions: ['robots.txt returned HTTP 403 on 2026-12-24; fail-closed compliance stops crawling without bypass.'],
    rateLimitNotes: 'Do not circumvent HTTP 403.',
    knownLimitations: [
      'Cannot verify live listing or detail pages while robots.txt returns HTTP 403.',
    ],
    nextRecommendedAction: 'Keep skipped_policy until robots.txt is publicly readable (HTTP 200/404) or official feed is published.',
  },
  'src-army': {
    classification: 'official_access_restricted',
    officialIdentityVerified: true,
    confidence: 'medium',
    robotsStatus: 'not_checked',
    robotsObservedAt: '',
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: false,
      detailPathAllowed: false,
      pdfPathAllowed: false,
      notes: 'CAPTCHA-gated portal documented in officialSources.ts.',
    },
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://joinindianarmy.nic.in',
    evidenceRetrievedAt: '',
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['CAPTCHA-gated portal documented in officialSources.ts; zero bypass permitted.'],
    rateLimitNotes: 'Manual review only; automated crawling prohibited.',
    knownLimitations: ['Entry gate requires interactive CAPTCHA solving.'],
    nextRecommendedAction: 'Keep Manual PDF Review; monitor Employment News / official press releases when authorized.',
  },
  'src-rrb': {
    classification: 'manual_review_required',
    officialIdentityVerified: true,
    confidence: 'medium',
    robotsStatus: 'missing_404_or_410',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: null,
      detailPathAllowed: null,
      pdfPathAllowed: null,
      notes: 'Root URL rrbapply.gov.in returned HTTP 404 (not proof the RRB network is inactive); unified portal rrb.indianrailways.gov.in timed out at 8s on 2026-12-24 and is NOT yet added to allowlist.',
    },
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://www.rrbapply.gov.in',
    evidenceRetrievedAt: AUDIT_DATE,
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['https://www.rrbapply.gov.in root returned HTTP 404; https://rrb.indianrailways.gov.in probe timed out at 8s on 2026-12-24.'],
    rateLimitNotes: 'Default 3s min same-domain delay; do not treat HTTP 404 as checked.',
    knownLimitations: [
      'Authoritative Ministry of Railways centralized notice portal (rrb.indianrailways.gov.in) is separate from application portal (rrbapply.gov.in) and was unreachable from this environment (8s timeout).',
      'No specialized RRB/RRC regional board adapter exists yet; no unverified hostname added to allowlist.',
    ],
    nextRecommendedAction: 'Verify reachable official RRB/RRC notice entry point(s) in Phase 4.12 before adding hosts or building an adapter.',
  },
  'src-s3waas': {
    classification: 'inactive_or_unavailable',
    officialIdentityVerified: false,
    confidence: 'medium',
    robotsStatus: 'not_checked',
    robotsObservedAt: '',
    crawlDelayMs: null,
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://igod.gov.in/sg/district/organizations',
    evidenceRetrievedAt: '',
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['Marked active: false in OFFICIAL_SOURCES (directory of district sites, not a direct recruitment feed).'],
    rateLimitNotes: 'Not scanned automatically.',
    knownLimitations: ['Meta-directory linking hundreds of district collectorate portals with heterogeneous layouts.'],
    nextRecommendedAction: 'Leave inactive until priority state/district portals are selected individually.',
  },
  'src-ssc': {
    classification: 'manual_review_required',
    officialIdentityVerified: false,
    confidence: 'medium',
    robotsStatus: 'timeout_or_error',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://ssc.gov.in/home/notice-board',
    evidenceRetrievedAt: AUDIT_DATE,
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['robots.txt probe timed out at 8s on 2026-12-24; portal is configured as Manual PDF Review.'],
    rateLimitNotes: 'Do not retry aggressively; respect portal availability.',
    knownLimitations: ['Client-side rendering / slow response behavior not yet validated for automated extraction.'],
    nextRecommendedAction: 'Re-check availability gently in Phase 4.12; confirm whether server-rendered HTML or official feed exists.',
  },
  'src-drdo': {
    classification: 'manual_review_required',
    officialIdentityVerified: false,
    confidence: 'low',
    robotsStatus: 'timeout_or_error',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://www.drdo.gov.in/drdo/careers',
    evidenceRetrievedAt: AUDIT_DATE,
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['Fetch failed (connection/network error) on 2026-12-24 probe.'],
    rateLimitNotes: 'Default 3s min same-domain delay; do not retry aggressively.',
    knownLimitations: [
      'No specialized DRDO/RAC adapter exists yet.',
      'RAC scientist notifications are often hosted separately from CEPTAM notices.',
    ],
    nextRecommendedAction: 'Verify official reachability and CEPTAM/RAC URL separation during Phase 4.12.',
  },
  'src-nabard': {
    classification: 'manual_review_required',
    officialIdentityVerified: false,
    confidence: 'low',
    robotsStatus: 'timeout_or_error',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://www.nabard.org/careers-notices1.aspx',
    evidenceRetrievedAt: AUDIT_DATE,
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['robots.txt probe timed out at 8s on 2026-12-24.'],
    rateLimitNotes: 'Default 3s min same-domain delay.',
    knownLimitations: ['No specialized NABARD adapter exists yet; fell back to genericFeedAdapter.'],
    nextRecommendedAction: 'Re-check reachability and inspect notice HTML structure in Phase 4.12.',
  },
  'src-tspsc': {
    classification: 'manual_review_required',
    officialIdentityVerified: true,
    confidence: 'medium',
    robotsStatus: 'blocked_403',
    robotsObservedAt: AUDIT_DATE,
    crawlDelayMs: null,
    pathPermissions: {
      listingPathAllowed: false,
      detailPathAllowed: false,
      pdfPathAllowed: false,
      notes: 'Legacy tspsc.gov.in failed to connect; authoritative renamed official website tgpsc.gov.in returned robots.txt HTTP 403 on 2026-12-24T05:22Z (fail closed; tgpsc.gov.in NOT added to allowlist).',
    },
    lastSuccessfulObservationAt: '',
    evidenceUrl: 'https://www.tspsc.gov.in',
    evidenceRetrievedAt: AUDIT_DATE,
    expectedNoticeFormats: ['html_listing', 'pdf'],
    accessRestrictions: ['Official Telangana PSC website migrated to tgpsc.gov.in (OTR at otr.tgpsc.gov.in); tgpsc.gov.in/robots.txt returned HTTP 403 on 2026-12-24.'],
    rateLimitNotes: 'Manual review only; do not bypass HTTP 403.',
    knownLimitations: [
      'src/data/officialSources.ts still lists legacy www.tspsc.gov.in (frozen in Phase 4.11).',
      'Authoritative domain www.tgpsc.gov.in returned HTTP 403 on robots.txt and is NOT added to the scanner allowlist yet.',
    ],
    nextRecommendedAction: 'Leave pending in manual review; revisit TGPSC once robots.txt is readable or official feed/API is documented.',
  },
};

function deriveJurisdiction(group: string, state: string): SourceJurisdiction {
  if (group === 'State Government' || (state && state !== 'All India')) {
    return 'State Government';
  }
  if (group === 'Central Government' || group === 'Defence' || group === 'Railways') {
    return 'Central Government';
  }
  return 'Autonomous / Multi-State';
}

function defaultExpectedFormats(method: CollectionMethod): NoticeFormat[] {
  if (method === 'RSS Feed') return ['rss_xml', 'pdf'];
  if (method === 'Official API') return ['json_api', 'pdf'];
  if (method === 'Permitted HTML') return ['html_listing', 'pdf'];
  return ['pdf'];
}

function buildSourceIntelligenceCatalogue(): SourceIntelligenceRecord[] {
  return OFFICIAL_SOURCES.map((src) => {
    const scanRecord: ScanSourceRecord = {
      sourceId: src.sourceId,
      organizationName: src.organizationName,
      shortCode: src.shortCode,
      officialWebsite: src.officialWebsite,
      officialRecruitmentPage: src.officialRecruitmentPage,
      feedUrl: VERIFIED_DEFAULT_FEED_URLS[src.sourceId] || undefined,
      collectionMethod: src.collectionMethod,
      active: src.active,
    };

    const adapter = resolveSourceAdapter(scanRecord);
    const hasSpecializedAdapter = adapter.adapterId !== 'generic-feed-adapter';
    const adapterSupported =
      src.active &&
      src.collectionMethod !== 'Manual PDF Review' &&
      (hasSpecializedAdapter ||
        src.collectionMethod === 'RSS Feed' ||
        src.collectionMethod === 'Official API' ||
        src.collectionMethod === 'Permitted HTML');

    const overlay = SOURCE_EVIDENCE_OVERLAYS[src.sourceId];
    const requiredHostnames = Array.from(getApprovedHostnamesForSource(src.sourceId)).sort();

    const classification: SourceIntelligenceClassification =
      overlay?.classification ??
      (!src.active ? 'inactive_or_unavailable' : 'manual_review_required');

    const robotsStatus: RobotsObservationStatus = overlay?.robotsStatus ?? 'not_checked';
    const robotsPermitsAccess =
      robotsStatus === 'allowed_200' || robotsStatus === 'missing_404_or_410';
    const pathPermissions: PathPermissionCheck = overlay?.pathPermissions ?? {
      listingPathAllowed: null,
      detailPathAllowed: null,
      pdfPathAllowed: null,
      notes: 'Not yet evaluated against robots.txt rules.',
    };
    const allPathsPermitted =
      pathPermissions.listingPathAllowed === true &&
      pathPermissions.detailPathAllowed === true &&
      pathPermissions.pdfPathAllowed === true;
    const officialIdentityVerified =
      overlay?.officialIdentityVerified ?? classification === 'verified_official';

    const allowAutomatedDiscovery =
      src.active &&
      officialIdentityVerified &&
      adapterSupported &&
      robotsPermitsAccess &&
      allPathsPermitted;

    const knownLimitations = overlay?.knownLimitations ?? [
      'Not yet probed live in Phase 4.10–4.11; kept out of automated discovery.',
      src.collectionMethod === 'Manual PDF Review'
        ? 'Configured for Manual PDF Review; no automated adapter verified.'
        : 'Pending live HTML/PDF structure validation.',
    ];

    return {
      sourceId: src.sourceId,
      organizationName: src.organizationName,
      shortCode: src.shortCode,
      jurisdiction: deriveJurisdiction(src.group, src.state),
      state: src.state,
      recruitmentCategories: [src.recruitmentCategory],
      officialWebsiteUrl: src.officialWebsite,
      recruitmentListingUrl: src.officialRecruitmentPage,
      ...(overlay?.detailPageUrlPattern ? { detailPageUrlPattern: overlay.detailPageUrlPattern } : {}),
      ...(scanRecord.feedUrl ? { feedUrl: scanRecord.feedUrl } : {}),
      documentPatterns: overlay?.documentPatterns ?? ['Official PDF notifications (layout not yet verified)'],
      expectedNoticeFormats: overlay?.expectedNoticeFormats ?? defaultExpectedFormats(src.collectionMethod),
      collectionMethod: src.collectionMethod,
      adapterId: adapter.adapterId,
      hasSpecializedAdapter,
      adapterSupported,
      maxPdfPages: getMaxPdfPagesForSource(src.sourceId),
      requiredHostnames,
      active: src.active,
      officialIdentityVerified,
      robotsStatus,
      robotsObservedAt: overlay?.robotsObservedAt ?? '',
      ...(overlay?.robotsDisallowCount !== undefined ? { robotsDisallowCount: overlay.robotsDisallowCount } : {}),
      crawlDelayMs: overlay?.crawlDelayMs ?? null,
      pathPermissions,
      accessRestrictions: overlay?.accessRestrictions ?? ['Not yet checked live; assume restricted until verified.'],
      rateLimitNotes: overlay?.rateLimitNotes ?? 'Default 3s min same-domain delay once approved.',
      evidenceUrl: overlay?.evidenceUrl ?? src.officialRecruitmentPage,
      evidenceRetrievedAt: overlay?.evidenceRetrievedAt ?? '',
      lastSuccessfulObservationAt: overlay?.lastSuccessfulObservationAt ?? '',
      confidence: overlay?.confidence ?? 'low',
      classification,
      allowAutomatedDiscovery,
      autoPublishAllowed: false,
      knownLimitations,
      nextRecommendedAction:
        overlay?.nextRecommendedAction ??
        'Perform compliant robots.txt and single-page read-only inspection in Phase 4.12.',
    };
  });
}

const SOURCE_INTELLIGENCE_CATALOGUE: readonly SourceIntelligenceRecord[] =
  buildSourceIntelligenceCatalogue();

const SOURCE_INTELLIGENCE_BY_ID: ReadonlyMap<string, SourceIntelligenceRecord> = new Map(
  SOURCE_INTELLIGENCE_CATALOGUE.map((r) => [r.sourceId, r])
);

export function getAllSourceIntelligence(): SourceIntelligenceRecord[] {
  return SOURCE_INTELLIGENCE_CATALOGUE.map((r) => ({ ...r }));
}

export function getSourceIntelligenceById(sourceId: string): SourceIntelligenceRecord | null {
  const found = SOURCE_INTELLIGENCE_BY_ID.get(sourceId);
  return found ? { ...found } : null;
}

export function getSourceIntelligenceSummary(
  records: readonly SourceIntelligenceRecord[] = SOURCE_INTELLIGENCE_CATALOGUE
): SourceIntelligenceSummary {
  const byClassification: Record<SourceIntelligenceClassification, number> = {
    verified_official: 0,
    official_identity_unconfirmed: 0,
    official_access_restricted: 0,
    unsupported_format: 0,
    manual_review_required: 0,
    inactive_or_unavailable: 0,
  };
  const byJurisdiction: Record<SourceJurisdiction, number> = {
    'Central Government': 0,
    'State Government': 0,
    'Autonomous / Multi-State': 0,
  };
  const byRobotsStatus: Record<RobotsObservationStatus, number> = {
    allowed_200: 0,
    missing_404_or_410: 0,
    blocked_403: 0,
    blocked_418: 0,
    server_error_5xx: 0,
    timeout_or_error: 0,
    not_checked: 0,
  };

  let specializedAdapterCount = 0;
  let automatedDiscoveryEligibleCount = 0;
  let verifiedFeedCount = 0;
  let verifiedPublicApiCount = 0;
  const statesSet = new Set<string>();

  for (const r of records) {
    byClassification[r.classification]++;
    byJurisdiction[r.jurisdiction]++;
    byRobotsStatus[r.robotsStatus]++;
    if (r.hasSpecializedAdapter) specializedAdapterCount++;
    if (r.allowAutomatedDiscovery) automatedDiscoveryEligibleCount++;
    if (r.feedUrl) verifiedFeedCount++;
    if (r.publicApiUrl) verifiedPublicApiCount++;
    if (r.state && r.state !== 'All India') statesSet.add(r.state);
  }

  const statesCovered = Array.from(statesSet).sort();
  return {
    total: records.length,
    byClassification,
    byJurisdiction,
    byRobotsStatus,
    specializedAdapterCount,
    automatedDiscoveryEligibleCount,
    verifiedFeedCount,
    verifiedPublicApiCount,
    stateCountCovered: statesCovered.length,
    statesCovered,
  };
}

function normalizeSourceUrlForDedup(rawUrl: string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    const pathname = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return `${host}${pathname}${parsed.search.toLowerCase()}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

export function detectDuplicateSources(
  sources: ReadonlyArray<{ sourceId: string; officialWebsiteUrl?: string; officialWebsite?: string; recruitmentListingUrl?: string; officialRecruitmentPage?: string }> = SOURCE_INTELLIGENCE_CATALOGUE
): DuplicateSourceFinding[] {
  const byId = new Map<string, string[]>();
  const byWebsite = new Map<string, string[]>();
  const byListing = new Map<string, string[]>();

  for (const s of sources) {
    const idKey = (s.sourceId ?? '').trim().toLowerCase();
    if (idKey) {
      byId.set(idKey, [...(byId.get(idKey) ?? []), s.sourceId]);
    }
    const webKey = normalizeSourceUrlForDedup(s.officialWebsiteUrl ?? s.officialWebsite ?? '');
    if (webKey) {
      byWebsite.set(webKey, [...(byWebsite.get(webKey) ?? []), s.sourceId]);
    }
    const listKey = normalizeSourceUrlForDedup(s.recruitmentListingUrl ?? s.officialRecruitmentPage ?? '');
    if (listKey) {
      byListing.set(listKey, [...(byListing.get(listKey) ?? []), s.sourceId]);
    }
  }

  const findings: DuplicateSourceFinding[] = [];
  for (const [key, ids] of byId.entries()) {
    if (ids.length > 1) findings.push({ kind: 'duplicate_source_id', key, sourceIds: ids });
  }
  for (const [key, ids] of byWebsite.entries()) {
    if (ids.length > 1) findings.push({ kind: 'duplicate_website_url', key, sourceIds: ids });
  }
  for (const [key, ids] of byListing.entries()) {
    if (ids.length > 1) findings.push({ kind: 'duplicate_recruitment_url', key, sourceIds: ids });
  }
  return findings;
}

export function validateSourceIntelligenceEntry(entry: SourceIntelligenceRecord): SourceValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!entry.sourceId || !/^src-[a-z0-9-]+$/.test(entry.sourceId)) {
    errors.push(`Invalid sourceId format: "${entry.sourceId}".`);
  }

  const hostSet = new Set(entry.requiredHostnames.map((h) => h.toLowerCase()));
  if (entry.requiredHostnames.length === 0) {
    errors.push(`Source ${entry.sourceId} has no approved requiredHostnames.`);
  }

  for (const [label, url] of [
    ['officialWebsiteUrl', entry.officialWebsiteUrl],
    ['recruitmentListingUrl', entry.recruitmentListingUrl],
    ['evidenceUrl', entry.evidenceUrl],
  ] as const) {
    if (!url) {
      errors.push(`Source ${entry.sourceId} is missing ${label}.`);
      continue;
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        errors.push(`Source ${entry.sourceId} ${label} uses unsupported protocol: ${parsed.protocol}`);
      }
    } catch {
      errors.push(`Source ${entry.sourceId} ${label} is malformed: ${url}`);
      continue;
    }
    if (!isAllowedOfficialUrl(url, hostSet)) {
      errors.push(`Source ${entry.sourceId} ${label} is not allowed by its exact hostname set: ${url}`);
    }
  }

  if (entry.feedUrl) {
    if (!isAllowedOfficialUrl(entry.feedUrl, hostSet)) {
      errors.push(`Source ${entry.sourceId} feedUrl is not on an approved official host: ${entry.feedUrl}`);
    }
    if (VERIFIED_DEFAULT_FEED_URLS[entry.sourceId] !== entry.feedUrl) {
      errors.push(`Source ${entry.sourceId} feedUrl is not listed in VERIFIED_DEFAULT_FEED_URLS.`);
    }
  }

  if (entry.publicApiUrl && !isAllowedOfficialUrl(entry.publicApiUrl, hostSet)) {
    errors.push(`Source ${entry.sourceId} publicApiUrl is not on an approved official host.`);
  }

  if (entry.collectionMethod === 'RSS Feed' && !entry.feedUrl) {
    warnings.push(`Source ${entry.sourceId} uses RSS Feed collection method without a verified feedUrl.`);
  }

  if (entry.autoPublishAllowed !== false) {
    errors.push(`Source ${entry.sourceId} violated invariant: autoPublishAllowed must always be false.`);
  }

  if (entry.classification === 'verified_official') {
    if (!entry.evidenceUrl || !entry.evidenceRetrievedAt) {
      errors.push(`Source ${entry.sourceId} is marked verified_official without dated evidence.`);
    }
    if (!entry.officialIdentityVerified) {
      errors.push(`Source ${entry.sourceId} cannot be verified_official when officialIdentityVerified is false.`);
    }
    if (!entry.adapterSupported) {
      errors.push(`Source ${entry.sourceId} cannot be verified_official without a supported adapter.`);
    }
  }

  if (entry.allowAutomatedDiscovery) {
    if (!entry.active) {
      errors.push(`Inactive source ${entry.sourceId} cannot allow automated discovery.`);
    }
    if (!entry.officialIdentityVerified) {
      errors.push(`Source ${entry.sourceId} cannot allow automated discovery without verified official identity.`);
    }
    if (entry.robotsStatus !== 'allowed_200' && entry.robotsStatus !== 'missing_404_or_410') {
      errors.push(`Source ${entry.sourceId} cannot allow automated discovery with robotsStatus=${entry.robotsStatus}.`);
    }
    if (
      entry.pathPermissions.listingPathAllowed !== true ||
      entry.pathPermissions.detailPathAllowed !== true ||
      entry.pathPermissions.pdfPathAllowed !== true
    ) {
      errors.push(`Source ${entry.sourceId} cannot allow automated discovery without permitted listing, detail, and PDF paths.`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Fail-closed classifier for unknown, unverified, third-party, or malformed source candidates.
 * Never authorizes automated discovery or auto-publishing without explicit registry evidence.
 */
export function classifyUnknownSourceCandidate(input: {
  sourceId?: string;
  url: string;
  robotsStatus?: RobotsObservationStatus;
  hasCaptchaOrAuth?: boolean;
  isSpaOrUnsupportedFormat?: boolean;
  evidenceVerified?: boolean;
}): {
  classification: SourceIntelligenceClassification;
  reasons: string[];
  allowAutomatedDiscovery: false;
  autoPublishAllowed: false;
} {
  const reasons: string[] = [];
  const rawUrl = (input.url ?? '').trim();

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        classification: 'official_identity_unconfirmed',
        reasons: [`Unsupported URL scheme (${parsed.protocol}); only http/https official domains accepted.`],
        allowAutomatedDiscovery: false,
        autoPublishAllowed: false,
      };
    }
  } catch {
    return {
      classification: 'official_identity_unconfirmed',
      reasons: ['Malformed or empty source URL.'],
      allowAutomatedDiscovery: false,
      autoPublishAllowed: false,
    };
  }

  const hostSet = input.sourceId ? getApprovedHostnamesForSource(input.sourceId) : new Set<string>();
  if (!input.sourceId || hostSet.size === 0 || !isAllowedOfficialUrl(rawUrl, hostSet)) {
    reasons.push('Domain is not registered in the approved per-source official hostname allowlist.');
    return {
      classification: 'official_identity_unconfirmed',
      reasons,
      allowAutomatedDiscovery: false,
      autoPublishAllowed: false,
    };
  }

  if (
    input.hasCaptchaOrAuth ||
    input.robotsStatus === 'blocked_403' ||
    input.robotsStatus === 'blocked_418' ||
    input.robotsStatus === 'server_error_5xx' ||
    input.robotsStatus === 'timeout_or_error'
  ) {
    reasons.push('Source access is restricted (CAPTCHA, auth gate, or fail-closed robots.txt status).');
    return {
      classification: 'official_access_restricted',
      reasons,
      allowAutomatedDiscovery: false,
      autoPublishAllowed: false,
    };
  }

  if (input.isSpaOrUnsupportedFormat) {
    reasons.push('Source format is unsupported (client-side SPA shell or non-parseable format).');
    return {
      classification: 'unsupported_format',
      reasons,
      allowAutomatedDiscovery: false,
      autoPublishAllowed: false,
    };
  }

  if (!input.evidenceVerified) {
    reasons.push('Insufficient official ownership/listing evidence; hold for manual review.');
    return {
      classification: 'manual_review_required',
      reasons,
      allowAutomatedDiscovery: false,
      autoPublishAllowed: false,
    };
  }

  reasons.push('Requires explicit registry review before enabling automated discovery.');
  return {
    classification: 'manual_review_required',
    reasons,
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
  };
}

export function canSourceRunAutomatedDiscovery(sourceId: string): {
  allowed: boolean;
  reason: string;
} {
  const entry = SOURCE_INTELLIGENCE_BY_ID.get(sourceId);
  if (!entry) {
    return { allowed: false, reason: `Unknown sourceId "${sourceId}" (fail closed).` };
  }
  if (!entry.active) {
    return { allowed: false, reason: `Source "${sourceId}" is inactive.` };
  }
  if (!entry.adapterSupported) {
    return { allowed: false, reason: `Source "${sourceId}" has no supported automated adapter (${entry.collectionMethod}).` };
  }
  if (!entry.officialIdentityVerified) {
    return { allowed: false, reason: `Source "${sourceId}" official identity is not yet evidence-verified.` };
  }
  if (entry.robotsStatus !== 'allowed_200' && entry.robotsStatus !== 'missing_404_or_410') {
    return {
      allowed: false,
      reason: `Source "${sourceId}" robots.txt status is "${entry.robotsStatus}" (fail closed).`,
    };
  }
  if (
    entry.pathPermissions.listingPathAllowed !== true ||
    entry.pathPermissions.detailPathAllowed !== true ||
    entry.pathPermissions.pdfPathAllowed !== true
  ) {
    return {
      allowed: false,
      reason: `Source "${sourceId}" does not have confirmed robots.txt permission for all required listing/detail/PDF paths.`,
    };
  }
  if (entry.requiredHostnames.length === 0) {
    return { allowed: false, reason: `Source "${sourceId}" has no approved hostnames.` };
  }
  return {
    allowed: true,
    reason: `Eligible for compliant discovery via ${entry.adapterId} (autoPublishAllowed remains false).`,
  };
}
