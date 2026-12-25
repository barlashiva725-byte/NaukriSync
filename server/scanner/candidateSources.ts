/**
 * Candidate Additional Official Government Recruitment Sources (Major Phase 4.12 — Wave 2)
 *
 * STRICT SEPARATION INVARIANT:
 *   - These records are NOT part of the original 36 registered sources in
 *     `src/data/officialSources.ts` (which remains frozen).
 *   - Every candidate catalog entry keeps `allowAutomatedDiscovery: false` and
 *     `autoPublishAllowed: false`. Promoted sources operate exclusively via
 *     `server/scanner/expandedSources.ts` (preserving their original candidate IDs).
 *   - Zero fabricated RSS/API endpoints are included.
 */

import { detectDuplicateSources, type SourceJurisdiction } from './sourceIntelligence';

export type CandidateVerificationStatus =
  | 'candidate_unverified'
  | 'candidate_needs_robots_audit'
  | 'candidate_spa_or_portal_review'
  | 'candidate_robots_denied'
  | 'candidate_access_restricted_captcha'
  | 'promoted_to_operational_registry';

export type Wave2PracticalOutcome =
  | 'operational'
  | 'operational_listing_only'
  | 'manual_review_required'
  | 'robots_denied'
  | 'access_restricted'
  | 'temporarily_unavailable'
  | 'identity_unverified'
  | 'listing_changed'
  | 'unsupported';

export type CandidateSector =
  | 'ssc_regional'
  | 'railways_rrc_rpf'
  | 'public_sector_banks_regulators'
  | 'research_atomic_defence'
  | 'central_psu_maharatna'
  | 'central_armed_police'
  | 'health_insurance_education'
  | 'central_ministries_judiciary';

export interface CandidateAdditionalSource {
  candidateId: string;
  organizationName: string;
  shortCode: string;
  sector: CandidateSector;
  jurisdiction: SourceJurisdiction;
  officialWebsiteUrl: string;
  expectedRecruitmentUrl: string;
  verificationStatus: CandidateVerificationStatus;
  wave2Outcome: Wave2PracticalOutcome;
  observedAt?: string;
  /** Strictly false in candidate catalog; promoted sources are activated in expandedSources.ts. */
  allowAutomatedDiscovery: false;
  /** Strictly false permanently for unverified notices. */
  autoPublishAllowed: false;
  justification: string;
  nextValidationStep: string;
}

export const CANDIDATE_ADDITIONAL_SOURCES: readonly CandidateAdditionalSource[] = [
  // Research, Atomic Energy & Defence R&D
  {
    candidateId: 'cand-drdo-rac',
    organizationName: 'DRDO Recruitment and Assessment Centre (RAC)',
    shortCode: 'DRDO-RAC',
    sector: 'research_atomic_defence',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://rac.gov.in',
    expectedRecruitmentUrl: 'https://rac.gov.in/index.php?lang=en&id=0',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'temporarily_unavailable',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification: 'Scientist B/C/D recruitment is published separately from DRDO CEPTAM main site.',
    nextValidationStep: '2026-12-25 sandbox proxy tunnel timed out (8.5s); not re-probed in Wave 2. Retry from authorized Cloud Run egress.',
  },
  {
    candidateId: 'cand-barc',
    organizationName: 'Bhabha Atomic Research Centre (BARC)',
    shortCode: 'BARC',
    sector: 'research_atomic_defence',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.barc.gov.in',
    expectedRecruitmentUrl: 'https://www.barc.gov.in/careers/recruitment.html',
    verificationStatus: 'promoted_to_operational_registry',
    wave2Outcome: 'operational',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Verified live 2026-12-25: robots.txt 200 (Disallow: /cgi-bin/), recruitment.html SSR 200, vacancy30.pdf %PDF-1.4 (897 KB). Promoted to server/scanner/expandedSources.ts preserving candidate ID.',
    nextValidationStep: 'Operational adapter barc-careers-html registered; keep autoPublishAllowed=false.',
  },
  {
    candidateId: 'cand-dae-npc',
    organizationName: 'Nuclear Power Corporation of India Limited (NPCIL)',
    shortCode: 'NPCIL',
    sector: 'research_atomic_defence',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.npcil.nic.in',
    expectedRecruitmentUrl: 'https://www.npcil.nic.in/content/328_1_Careers.aspx',
    verificationStatus: 'candidate_spa_or_portal_review',
    wave2Outcome: 'listing_changed',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Remaining-source probe (2026-12-25): npcil.nic.in/robots.txt 404; /content/328_1_Careers.aspx HTTP 200 (76,817 B) renders "Home:Nuclear Power Corporation of India Limited" (0 recruitment keyword hits, only About/Pay Structure/Career Growth/Liaison links, 0 links to npcilcareers.co.in). Separate parent ministry dae.gov.in (robots 200) exposes live S3WaaS vacancy notices at /notice-category/vacancy-notices/ (HTTP 200, tenant s35b8e4fd39d9786228649a8a8bec4e008, 4 PDFs, 0 NPCIL mentions). www.npcilcareers.co.in timed out (7s) from sandbox egress.',
    nextValidationStep: 'Keep NPCIL and DAE distinct conceptually (do not duplicate cand-dae-npc or cand-barc). Verify npcilcareers.co.in reachability & robots.txt from non-sandbox egress, and evaluate dae.gov.in/notice-category/vacancy-notices/ separately if a ministry source is authorized later.',
  },

  // Central PSUs (Maharatna / Navratna)
  {
    candidateId: 'cand-ntpc',
    organizationName: 'NTPC Limited',
    shortCode: 'NTPC',
    sector: 'central_psu_maharatna',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.ntpc.co.in',
    expectedRecruitmentUrl: 'https://careers.ntpc.co.in/',
    verificationStatus: 'candidate_robots_denied',
    wave2Outcome: 'robots_denied',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification: 'Flagship power-sector Maharatna PSU recruiting engineers and executives annually.',
    nextValidationStep: '2026-12-25 careers.ntpc.co.in/robots.txt returned HTTP 403; not re-probed in Wave 2. Manual review only.',
  },
  {
    candidateId: 'cand-ongc',
    organizationName: 'Oil and Natural Gas Corporation (ONGC)',
    shortCode: 'ONGC',
    sector: 'central_psu_maharatna',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://ongcindia.com',
    expectedRecruitmentUrl: 'https://ongcindia.com/web/eng/career/recruitment-notice',
    verificationStatus: 'promoted_to_operational_registry',
    wave2Outcome: 'operational',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Verified live 2026-12-25 (Wave 2): Maharatna CPSE under MoPNG (confirmed via sebi.gov.in/mopng.gov.in); robots.txt HTTP 200 (Disallow empty); 796 SSR list-group items; detail assetEntry=85545687 -> advt040826.pdf %PDF-1.7 (920,549 bytes). Promoted to server/scanner/expandedSources.ts.',
    nextValidationStep: 'Operational adapter ongc-liferay-two-hop registered; keep autoPublishAllowed=false.',
  },
  {
    candidateId: 'cand-iocl',
    organizationName: 'Indian Oil Corporation Limited (IOCL)',
    shortCode: 'IOCL',
    sector: 'central_psu_maharatna',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://iocl.com',
    expectedRecruitmentUrl: 'https://iocl.com/latest-job-opening',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'access_restricted',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live probe (2026-12-25): robots.txt HTTP 200 (0 disallows), but /latest-job-opening returned HTTP 307 with no Location header (WAF/anti-bot redirect). Zero bypass policy.',
    nextValidationStep: 'Manual review only unless IOCL provides an un-gated public recruitment feed or endpoint.',
  },
  {
    candidateId: 'cand-coalindia',
    organizationName: 'Coal India Limited (CIL)',
    shortCode: 'CIL',
    sector: 'central_psu_maharatna',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.coalindia.in',
    expectedRecruitmentUrl: 'https://www.coalindia.in/career-cil/jobs-coal-india/',
    verificationStatus: 'candidate_robots_denied',
    wave2Outcome: 'robots_denied',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live probe (2026-12-25): www.coalindia.in/robots.txt returned HTTP 403; stopped immediately (fail closed).',
    nextValidationStep: 'Manual review only; do not bypass HTTP 403 on robots.txt.',
  },
  {
    candidateId: 'cand-gail',
    organizationName: 'GAIL (India) Limited',
    shortCode: 'GAIL',
    sector: 'central_psu_maharatna',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://gailonline.com',
    expectedRecruitmentUrl: 'https://gailonline.com/CRApplyingGail.html',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'access_restricted',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live probe (2026-12-25): gailonline.com returned 307 -> www.gailonline.com; www.gailonline.com/robots.txt returned HTTP 406 (Not Acceptable / bot filter). Stopped immediately.',
    nextValidationStep: 'Manual review only; do not spoof user agents to bypass HTTP 406.',
  },
  {
    candidateId: 'cand-bel',
    organizationName: 'Bharat Electronics Limited (BEL)',
    shortCode: 'BEL',
    sector: 'central_psu_maharatna',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://bel-india.in',
    expectedRecruitmentUrl: 'https://bel-india.in/job-notifications/',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'temporarily_unavailable',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live probe (2026-12-25): TLS verification failed with UNABLE_TO_VERIFY_LEAF_SIGNATURE (incomplete certificate chain). Never bypass TLS validation.',
    nextValidationStep: 'Re-check once BEL fixes its intermediate TLS certificate chain.',
  },
  {
    candidateId: 'cand-hal',
    organizationName: 'Hindustan Aeronautics Limited (HAL)',
    shortCode: 'HAL',
    sector: 'central_psu_maharatna',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://hal-india.co.in',
    expectedRecruitmentUrl: 'https://hal-india.co.in/career',
    verificationStatus: 'candidate_spa_or_portal_review',
    wave2Outcome: 'unsupported',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live probe (2026-12-25): robots.txt HTTP 200 (1 disallow); /career HTTP 200 (20 KB) contains 0 anchors, 0 PDFs, and 0 recruitment keyword hits (client-side rendered shell). Remaining-source re-probe (2026-12-25): hal-india.co.in/robots.txt timed out (AbortError, 7s) from sandbox egress.',
    nextValidationStep: 'Manual review only unless HAL publishes an SSR listing or documented public JSON API (re-check robots.txt from non-sandbox egress).',
  },

  // Public Sector Banks & Financial Regulators
  {
    candidateId: 'cand-sebi',
    organizationName: 'Securities and Exchange Board of India (SEBI)',
    shortCode: 'SEBI',
    sector: 'public_sector_banks_regulators',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.sebi.gov.in',
    expectedRecruitmentUrl: 'https://www.sebi.gov.in/sebiweb/about/AboutAction.do?doVacancies=yes',
    verificationStatus: 'candidate_access_restricted_captcha',
    wave2Outcome: 'access_restricted',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Verified official listing (robots.txt 200, 142 rows), filtered 65 post-app rows, BUT live pipeline compliance gate detected captcha_detected on detail pages (careerdetail.jsp?careerId=448/447). Retained as candidate (never bypass CAPTCHA).',
    nextValidationStep: 'Manual review only unless SEBI provides an un-gated official feed or PDF index; sebi-two-hop-iframe adapter code kept ready offline.',
  },
  {
    candidateId: 'cand-irdai',
    organizationName: 'Insurance Regulatory and Development Authority of India (IRDAI)',
    shortCode: 'IRDAI',
    sector: 'public_sector_banks_regulators',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://irdai.gov.in',
    expectedRecruitmentUrl: 'https://irdai.gov.in/careers',
    verificationStatus: 'candidate_robots_denied',
    wave2Outcome: 'robots_denied',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live probe (2026-12-25): irdai.gov.in/robots.txt HTTP 200 explicitly specifies "User-Agent: * / Disallow: /". Stopped immediately.',
    nextValidationStep: 'Do not crawl; manual review only unless IRDAI changes its robots.txt policy.',
  },
  {
    candidateId: 'cand-sidbi',
    organizationName: 'Small Industries Development Bank of India (SIDBI)',
    shortCode: 'SIDBI',
    sector: 'public_sector_banks_regulators',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.sidbi.in',
    expectedRecruitmentUrl: 'https://www.sidbi.in/en/careers',
    verificationStatus: 'candidate_robots_denied',
    wave2Outcome: 'robots_denied',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live probe (2026-12-25): /en/careers renders an empty SSR table populated by /head/engine/json/JSONcareer.php?show=frontend, and robots.txt explicitly enforces "Disallow: /head/". Stopped before requesting JSON endpoint.',
    nextValidationStep: 'Do not fetch /head/; manual review only unless SIDBI exposes an allowed SSR listing or public feed.',
  },
  {
    candidateId: 'cand-pnb',
    organizationName: 'Punjab National Bank (PNB)',
    shortCode: 'PNB',
    sector: 'public_sector_banks_regulators',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://pnb.bank.in',
    expectedRecruitmentUrl: 'https://pnb.bank.in/Recruitments.aspx',
    verificationStatus: 'promoted_to_operational_registry',
    wave2Outcome: 'operational_listing_only',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live verified (2026-12-25): pnbindia.in/Recruitments.aspx 302 -> https://pnb.bank.in/Recruitments.aspx (RBI .bank.in mandate). robots.txt HTTP 404 (permitted). SSR rptGrid exposes 7 recruitment notices with dates, but PDFs require ASP.NET __doPostBack POST calls. Promoted as operational_listing_only.',
    nextValidationStep: 'Operational listing-only adapter pnb-aspx-listing-only registered; PDFs require manual download & verification.',
  },
  {
    candidateId: 'cand-bob',
    organizationName: 'Bank of Baroda (BoB)',
    shortCode: 'BOB',
    sector: 'public_sector_banks_regulators',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.bankofbaroda.in',
    expectedRecruitmentUrl: 'https://www.bankofbaroda.in/career/current-opportunities',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'temporarily_unavailable',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification: 'Wave 2 live probe (2026-12-25): robots.txt fetch timed out (AbortError, 8.5s) from sandbox egress.',
    nextValidationStep: 'Retry robots.txt once from authorized Cloud Run egress (note possible .bank.in migration).',
  },

  // Health, Insurance & National Education
  {
    candidateId: 'cand-esic',
    organizationName: 'Employees State Insurance Corporation (ESIC)',
    shortCode: 'ESIC',
    sector: 'health_insurance_education',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.esic.gov.in',
    expectedRecruitmentUrl: 'https://www.esic.gov.in/recruitments',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'temporarily_unavailable',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification: 'National healthcare, nursing, UDC, MTS, and medical officer recruitments.',
    nextValidationStep: '2026-12-25 sandbox proxy tunnel timed out (8.5s); not re-probed in Wave 2. Retry from authorized Cloud Run egress.',
  },
  {
    candidateId: 'cand-nvs',
    organizationName: 'Navodaya Vidyalaya Samiti (NVS)',
    shortCode: 'NVS',
    sector: 'health_insurance_education',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://navodaya.gov.in',
    expectedRecruitmentUrl: 'https://navodaya.gov.in/nvs/en/Recruitment/Notification-Vacancies/',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'temporarily_unavailable',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification: 'Wave 2 live probe (2026-12-25): robots.txt fetch timed out (AbortError, 8.5s) from sandbox egress.',
    nextValidationStep: 'Retry robots.txt from authorized Cloud Run egress and check for S3WaaS migration.',
  },

  // Central Armed Police Forces & Defence Civilian
  {
    candidateId: 'cand-crpf',
    organizationName: 'Central Reserve Police Force (CRPF)',
    shortCode: 'CRPF',
    sector: 'central_armed_police',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://rect.crpf.gov.in',
    expectedRecruitmentUrl: 'https://rect.crpf.gov.in/',
    verificationStatus: 'candidate_needs_robots_audit',
    wave2Outcome: 'temporarily_unavailable',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification: 'Wave 2 live probe (2026-12-25): robots.txt connection reset (ECONNRESET) from sandbox egress.',
    nextValidationStep: 'Retry robots.txt from authorized Cloud Run egress.',
  },
  {
    candidateId: 'cand-bsf',
    organizationName: 'Border Security Force (BSF)',
    shortCode: 'BSF',
    sector: 'central_armed_police',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://rectt.bsf.gov.in',
    expectedRecruitmentUrl: 'https://rectt.bsf.gov.in/',
    verificationStatus: 'candidate_robots_denied',
    wave2Outcome: 'robots_denied',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification: 'Wave 2 live probe (2026-12-25): rectt.bsf.gov.in/robots.txt returned HTTP 403; fail closed.',
    nextValidationStep: 'Manual review only; do not bypass HTTP 403.',
  },

  // Railways & SSC Regional Coverage
  {
    candidateId: 'cand-rrc-central',
    organizationName: 'Railway Recruitment Cell (RRC) Central Railway',
    shortCode: 'RRC-CR',
    sector: 'railways_rrc_rpf',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://rrccr.com',
    expectedRecruitmentUrl: 'https://rrccr.com/Home/Home',
    verificationStatus: 'candidate_unverified',
    wave2Outcome: 'identity_unverified',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Remaining-source probe (2026-12-25): rrccr.com robots.txt 404 (Wave 2); site:indianrailways.gov.in "rrccr.com" returned 0 parent-domain pages hosted on indianrailways.gov.in or cr.indianrailways.gov.in (only rrccr.com self-references), and cr.indianrailways.gov.in/robots.txt timed out (7s) from sandbox egress. Ownership of non-.gov.in rrccr.com remains unverified by an authoritative parent government link.',
    nextValidationStep: 'Retain candidate_unverified and allowAutomatedDiscovery=false until a direct authoritative link from cr.indianrailways.gov.in or indianrailways.gov.in is captured.',
  },
  {
    candidateId: 'cand-ssc-nr',
    organizationName: 'SSC Northern Region (NR)',
    shortCode: 'SSC-NR',
    sector: 'ssc_regional',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://sscnr.nic.in',
    expectedRecruitmentUrl: 'https://sscnr.nic.in/newlook/site/index.html',
    verificationStatus: 'candidate_spa_or_portal_review',
    wave2Outcome: 'manual_review_required',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Remaining-source probe (2026-12-25): robots.txt returned HTTP 302 redirecting to HTML /newlook/site/index.html (invalid plain robots file). Homepage HTTP 200 (253,132 B, <marquee>) has 363 anchors (212 PDF links, 187 keyword matches) where anchor text literally reads "Click" — including a misaligned label linking a Cancellation Notice to Typing_Test_Exemption_Notice_of_CHSLE_2025_(Tier-II).pdf — overwhelmingly post-application/exam/departmental notices overlapping central src-ssc.',
    nextValidationStep: 'Manual review only; evaluate central ssc.gov.in first rather than brittle marquee scraping of post-app/cancellation notices.',
  },
  {
    candidateId: 'cand-sci',
    organizationName: 'Supreme Court of India — Recruitment',
    shortCode: 'SCI',
    sector: 'central_ministries_judiciary',
    jurisdiction: 'Central Government',
    officialWebsiteUrl: 'https://www.sci.gov.in',
    expectedRecruitmentUrl: 'https://www.sci.gov.in/recruitments/',
    verificationStatus: 'promoted_to_operational_registry',
    wave2Outcome: 'operational',
    observedAt: '2026-12-25',
    allowAutomatedDiscovery: false,
    autoPublishAllowed: false,
    justification:
      'Wave 2 live verified (2026-12-25): official .gov.in S3WaaS portal; robots.txt HTTP 200 (Disallow: /wp-admin/, Allow: /wp-admin/admin-ajax.php); 111 SSR rows (22 recruitment-ad rows before final filter); tenant-locked S3WaaS PDFs verified %PDF-1.7 (77.6 KB & 233 KB). Promoted to server/scanner/expandedSources.ts.',
    nextValidationStep: 'Operational adapter sci-s3waas-html registered; keep autoPublishAllowed=false.',
  },
] as const;

export function getCandidateAdditionalSources(): readonly CandidateAdditionalSource[] {
  return CANDIDATE_ADDITIONAL_SOURCES;
}

export function getCandidateSourcesSummary(): {
  totalCandidates: number;
  promotedCount: number;
  unpromotedCount: number;
  bySector: Record<CandidateSector, number>;
  byOutcome: Record<Wave2PracticalOutcome, number>;
  allAutomatedDiscoveryDisabled: boolean;
  allAutoPublishDisabled: boolean;
  duplicateFindingsCount: number;
} {
  const bySector: Record<CandidateSector, number> = {
    ssc_regional: 0,
    railways_rrc_rpf: 0,
    public_sector_banks_regulators: 0,
    research_atomic_defence: 0,
    central_psu_maharatna: 0,
    central_armed_police: 0,
    health_insurance_education: 0,
    central_ministries_judiciary: 0,
  };
  const byOutcome: Record<Wave2PracticalOutcome, number> = {
    operational: 0,
    operational_listing_only: 0,
    manual_review_required: 0,
    robots_denied: 0,
    access_restricted: 0,
    temporarily_unavailable: 0,
    identity_unverified: 0,
    listing_changed: 0,
    unsupported: 0,
  };
  let promotedCount = 0;
  for (const c of CANDIDATE_ADDITIONAL_SOURCES) {
    bySector[c.sector]++;
    byOutcome[c.wave2Outcome]++;
    if (c.verificationStatus === 'promoted_to_operational_registry') promotedCount++;
  }
  const dups = detectDuplicateSources(
    CANDIDATE_ADDITIONAL_SOURCES.map((c) => ({
      sourceId: c.candidateId,
      officialWebsiteUrl: c.officialWebsiteUrl,
      recruitmentListingUrl: c.expectedRecruitmentUrl,
    }))
  );
  return {
    totalCandidates: CANDIDATE_ADDITIONAL_SOURCES.length,
    promotedCount,
    unpromotedCount: CANDIDATE_ADDITIONAL_SOURCES.length - promotedCount,
    bySector,
    byOutcome,
    allAutomatedDiscoveryDisabled: CANDIDATE_ADDITIONAL_SOURCES.every((c) => !c.allowAutomatedDiscovery),
    allAutoPublishDisabled: CANDIDATE_ADDITIONAL_SOURCES.every((c) => !c.autoPublishAllowed),
    duplicateFindingsCount: dups.length,
  };
}
