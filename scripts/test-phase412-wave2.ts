/**
 * Major Phase 4.12 Wave 2 Regression Suite
 * Candidate Source Validation, Adapter Expansion (SCI, ONGC, PNB),
 * Strict Tenant/Host/Robots Guards, Coverage Non-Double-Counting & Health Isolation.
 *
 * Strictly offline (zero live HTTP calls, zero Firestore writes, zero notifications).
 */

import assert from 'node:assert/strict';
import { resolveSourceAdapter } from '../server/scanner/adapters';
import {
  KVS_S3WAAS_TENANT_PREFIX,
  ONGC_RECRUITMENT_LISTING_URL,
  PNB_RECRUITMENT_LISTING_URL,
  SCI_RECRUITMENT_LISTING_URL,
  SCI_S3WAAS_TENANT_PREFIX,
  classifyOngcNotice,
  classifyPnbNotice,
  classifySciNotice,
  extractOngcDetailPdfUrls,
  isAllowedSciS3WaasPdfUrl,
  ongcAdapter,
  parseOngcRecruitmentItems,
  parsePnbListingBlocks,
  parseSciRecruitmentRows,
  pnbAdapter,
  sciAdapter,
} from '../server/scanner/adapters/expandedPortalAdapters';
import type { AdapterExecutionContext } from '../server/scanner/adapters/types';
import {
  CANDIDATE_ADDITIONAL_SOURCES,
  getCandidateSourcesSummary,
} from '../server/scanner/candidateSources';
import {
  isAllowedOfficialUrl,
  isPathAllowedByRobots,
  parseRobotsTxt,
} from '../server/scanner/compliance';
import { PROMOTED_OPERATIONAL_SOURCES } from '../server/scanner/expandedSources';
import { fetchAndExtractOfficialPdf, type PdfExtractionResult } from '../server/scanner/pdfExtractor';
import { UnavailableOcrAdapter, resolveTextWithOcrFallback } from '../server/scanner/ocrAdapter';
import { getApprovedHostnamesForSource } from '../server/scanner/scannerConfig';
import { buildCombinedCoverageAuditSummary } from '../server/scanner/sourceCoverageAudit';
import {
  REVIEW_DISABLE_FAILURE_THRESHOLD,
  updateSourceHealthState,
} from '../server/scanner/sourceHealth';
import {
  getAllSourceIntelligence,
  getExpandedOperationalScanSources,
  getOfficialScanSources,
} from '../server/scanner/sourceRegistry';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

function makeMockCtx(
  sourceId: string,
  responder: (url: string) => {
    status: number;
    body: string;
    blockedReason?: 'captcha_detected' | 'auth_required' | null;
  },
  options?: { denyUrls?: Set<string>; maxDetailPagesPerRun?: number; maxNoticesPerSource?: number }
): AdapterExecutionContext {
  return {
    allowedHostnames: getApprovedHostnamesForSource(sourceId),
    maxDetailPagesPerRun: options?.maxDetailPagesPerRun ?? 3,
    maxNoticesPerSource: options?.maxNoticesPerSource ?? 10,
    async prepareRequest(url: string) {
      if (options?.denyUrls?.has(url)) {
        return { allowed: false, reason: 'robots_disallow', crawlDelayMs: null };
      }
      return { allowed: true, crawlDelayMs: null };
    },
    async fetchText(url: string) {
      const r = responder(url);
      return {
        status: r.status,
        url,
        contentType: 'text/html',
        body: r.body,
        blockedReason: r.blockedReason ?? null,
      };
    },
  };
}

async function main() {
  // === 1. Candidate Inventory & Identity Validation ===
  await test('1. All 22 candidate records have documented Wave 2 outcomes with strict separation and zero unverified promotions', () => {
    const summary = getCandidateSourcesSummary();
    assert.equal(summary.totalCandidates, 22);
    assert.equal(summary.promotedCount, 4); // cand-barc, cand-sci, cand-ongc, cand-pnb
    assert.equal(summary.unpromotedCount, 18);
    assert.equal(summary.duplicateFindingsCount, 0);
    assert.equal(summary.allAutomatedDiscoveryDisabled, true);
    assert.equal(summary.allAutoPublishDisabled, true);

    const byId = new Map(CANDIDATE_ADDITIONAL_SOURCES.map((c) => [c.candidateId, c]));
    assert.equal(byId.get('cand-rrc-central')?.wave2Outcome, 'identity_unverified');
    assert.equal(byId.get('cand-rrc-central')?.verificationStatus, 'candidate_unverified');
    assert.equal(byId.get('cand-irdai')?.wave2Outcome, 'robots_denied');
    assert.equal(byId.get('cand-sidbi')?.wave2Outcome, 'robots_denied');
    assert.equal(byId.get('cand-coalindia')?.wave2Outcome, 'robots_denied');
    assert.equal(byId.get('cand-bsf')?.wave2Outcome, 'robots_denied');
    assert.equal(byId.get('cand-ntpc')?.wave2Outcome, 'robots_denied');
    assert.equal(byId.get('cand-sebi')?.wave2Outcome, 'access_restricted');
    assert.equal(byId.get('cand-gail')?.wave2Outcome, 'access_restricted');
    assert.equal(byId.get('cand-iocl')?.wave2Outcome, 'access_restricted');
    assert.equal(byId.get('cand-bel')?.wave2Outcome, 'temporarily_unavailable');
    assert.equal(byId.get('cand-dae-npc')?.wave2Outcome, 'listing_changed');
    assert.equal(byId.get('cand-hal')?.wave2Outcome, 'unsupported');
    assert.equal(byId.get('cand-ssc-nr')?.wave2Outcome, 'manual_review_required');

    // No non-promoted candidate can appear in the operational registry
    const opIds = new Set(getExpandedOperationalScanSources().map((s) => s.sourceId));
    for (const c of CANDIDATE_ADDITIONAL_SOURCES) {
      if (c.verificationStatus === 'promoted_to_operational_registry') {
        assert.equal(opIds.has(c.candidateId), true, `${c.candidateId} promoted but missing in registry`);
      } else {
        assert.equal(opIds.has(c.candidateId), false, `${c.candidateId} must NOT appear in operational registry`);
      }
    }
  });

  // === 2. Exact Hostname Restrictions & Redirect Rejection ===
  await test('2. Hostname allowlists reject unapproved hosts, subdomains, and redirects for SCI, ONGC, and PNB', async () => {
    const sciHosts = getApprovedHostnamesForSource('cand-sci');
    assert.equal(isAllowedOfficialUrl('https://www.sci.gov.in/recruitments/', sciHosts), true);
    assert.equal(isAllowedOfficialUrl('https://evil.sci.gov.in/fake.pdf', sciHosts), false);
    assert.equal(isAllowedOfficialUrl('http://127.0.0.1/admin', sciHosts), false);

    const ongcHosts = getApprovedHostnamesForSource('cand-ongc');
    assert.equal(isAllowedOfficialUrl('https://ongcindia.com/documents/advt.pdf', ongcHosts), true);
    assert.equal(isAllowedOfficialUrl('https://evil.example.com/advt.pdf', ongcHosts), false);

    const pnbHosts = getApprovedHostnamesForSource('cand-pnb');
    assert.equal(isAllowedOfficialUrl('https://pnb.bank.in/Recruitments.aspx', pnbHosts), true);
    assert.equal(isAllowedOfficialUrl('https://fake.pnb.bank.in/Recruitments.aspx', pnbHosts), false);

    // Redirect rejection on PDF fetch
    const redir = await fetchAndExtractOfficialPdf(
      'https://ongcindia.com/documents/redirect.pdf',
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x.pdf' } }),
      { allowedHostnames: ongcHosts }
    );
    assert.equal(redir.status, 'blocked_domain');
  });

  // === 3. Robots-Denied Handling (IRDAI Disallow /, SIDBI Disallow /head/) ===
  await test('3. Robots parser blocks IRDAI Disallow / and SIDBI Disallow /head/ JSON endpoint', () => {
    const irdaiRules = parseRobotsTxt('User-Agent: *\nDisallow: /\n');
    assert.equal(isPathAllowedByRobots('/careers', irdaiRules), false);

    const sidbiRules = parseRobotsTxt('User-agent: *\nAllow: /\nDisallow: /head/\n');
    assert.equal(isPathAllowedByRobots('/en/careers', sidbiRules), true);
    assert.equal(isPathAllowedByRobots('/head/engine/json/JSONcareer.php?show=frontend', sidbiRules), false);
  });

  // === 4. SCI Tenant-Locked S3WaaS Adapter ===
  await test('4. SCI adapter enforces S3WaaS tenant prefix, filters post-app/syllabus, dedups PDFs, keeps corrigenda & ads, and honors robots denial', async () => {
    assert.equal(
      isAllowedSciS3WaasPdfUrl(
        `https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/10/2026101664.pdf`
      ),
      true
    );
    // Reject KVS tenant on SCI!
    assert.equal(
      isAllowedSciS3WaasPdfUrl(
        `https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122499.pdf`
      ),
      false
    );

    const html = `
      <html><head><title>Recruitments | Supreme Court of India</title></head><body><table>
        <tr>
          <td>Detailed advertisement for recruitment to the post of Court Master (Shorthand) – 15.10.2026</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/10/2026101664.pdf">View</a></td>
        </tr>
        <tr>
          <td>Detailed advertisement for recruitment to the post of Court Master (Shorthand) – 15.10.2026</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/10/2026101664.pdf">Download</a></td>
        </tr>
        <tr>
          <td>Corrigendum to Advertisement dated 12.10.2026 for the post of Court Master</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/10/2026103035.pdf">View</a></td>
        </tr>
        <tr>
          <td>Answer keys of the Objective Type Test for the post of Court Assistant</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122440.pdf">View</a></td>
        </tr>
        <tr>
          <td>Syllabus for the post of Court Assistant</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026121079.pdf">View</a></td>
        </tr>
        <tr>
          <td>Detailed advertisement for fake cross-tenant post</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/bad.pdf">View</a></td>
        </tr>
      </table></body></html>
    `;
    const parsed = parseSciRecruitmentRows(html, SCI_RECRUITMENT_LISTING_URL, getApprovedHostnamesForSource('cand-sci'));
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.excludedCount, 2);
    assert.equal(parsed.items[0].publicationDate, '2026-10-15');
    assert.equal(classifySciNotice('Corrigendum to Advertisement dated 12.10.2026'), 'extension_or_corrigendum');
    assert.equal(classifySciNotice('Link to view Score Card of Written Test'), 'excluded_post_app');

    const sciSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-sci')!;
    assert.equal(resolveSourceAdapter(sciSource).adapterId, 'sci-s3waas-html');

    const denied = await sciAdapter.discover(
      sciSource,
      makeMockCtx('cand-sci', () => ({ status: 200, body: html }), {
        denyUrls: new Set([SCI_RECRUITMENT_LISTING_URL]),
      })
    );
    assert.equal(denied.items.length, 0);
    assert.ok(denied.policySkippedReason);
  });

  // === 5. ONGC Liferay Two-Hop Adapter ===
  await test('5. ONGC adapter handles unquoted Liferay PDFs, filters retired/training/post-app/forms, extracts detail PDFs, and enforces cap', async () => {
    const listingHtml = `
      <html><head><title>ONGC Recruitment Notices</title></head><body><ul>
        <li class="list-group-item">
          <a href="/web/eng/detail?assetEntry=85545687&assetClassPK=85545682"><p class="list-group-title">Engagement of Doctors on fixed term basis- ADVT. NO. 3/2026 (R&amp;P)</p></a>
          <p class="list-group-subtitle text-muted">4 Aug, 2026</p>
        </li>
        <li class="list-group-item">
          <a class="pdf-link" href=/documents/77751/2660534/advt-Addendum020726.pdf/ed491cd9-a9ae-55a8><span class="list-group-title">Addendum to the Notification for the post of Chairman - ONGC</span></a>
          <p class="list-group-subtitle text-muted">2 Jul, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/documents/77751/2660534/CandidatesCalled-MedicalExamination26.pdf/1234"><p class="list-group-title">List of Candidates called for Medical Examination for Recruitment of Geologists</p></a>
          <p class="list-group-subtitle text-muted">28 Nov, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/documents/77751/2660534/Advertisement26-CACMA_IndustrialTrainee.pdf/5678"><p class="list-group-title">Opportunity for a 12 / 18 months CA/CMA Industrial Training in ONGC</p></a>
          <p class="list-group-subtitle text-muted">23 Oct, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/web/eng/detail?assetEntry=84777603&assetClassPK=84777498"><p class="list-group-title">Recruitment of Geologists and Engineers at E1 Level - Advt. No. 2/2026 (R&amp;P)</p></a>
          <p class="list-group-subtitle text-muted">16 Jul, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/documents/77751/2660534/CSR-Policy-2025.pdf"><p class="list-group-title">CSR Policy Document</p></a>
          <p class="list-group-subtitle text-muted">1 Jan, 2026</p>
        </li>
      </ul></body></html>
    `;
    const parsed = parseOngcRecruitmentItems(
      listingHtml,
      ONGC_RECRUITMENT_LISTING_URL,
      getApprovedHostnamesForSource('cand-ongc')
    );
    assert.equal(parsed.entries.length, 3);
    assert.equal(parsed.excludedCount, 3);
    assert.equal(parsed.entries[0].advtNumberHint, '3/2026 (R&P)');
    assert.equal(parsed.entries[0].publicationDate, '2026-08-04');
    assert.equal(parsed.entries[1].isDirectPdf, true);
    assert.equal(classifyOngcNotice('Addendum to the Notification for the post of Chairman'), 'extension_or_corrigendum');

    const detailHtml = `
      <html><body>
        <a href="https://ongcindia.com/documents/77751/2660534/CSR-Policy-2025.pdf">CSR</a>
        <a href="/documents/77751/2660534/advt040826.pdf">Download Advt</a>
        <a href="/documents/77751/2660534/medical040826.pdf">Medical Format</a>
        <a href="/documents/77751/2660534/obc040826.pdf">OBC Format</a>
        <a href="https://evil.example.com/spoof.pdf">Bad</a>
      </body></html>
    `;
    const pdfs = extractOngcDetailPdfUrls(
      detailHtml,
      'https://ongcindia.com/web/eng/detail?assetEntry=85545687&assetClassPK=85545682',
      getApprovedHostnamesForSource('cand-ongc')
    );
    assert.deepEqual(pdfs, ['https://ongcindia.com/documents/77751/2660534/advt040826.pdf']);

    // Run adapter with maxDetailPagesPerRun=1 -> fetches 85545687, keeps direct addendum PDF, defers 84777603
    const ongcSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-ongc')!;
    assert.equal(resolveSourceAdapter(ongcSource).adapterId, 'ongc-liferay-two-hop');
    const run = await ongcAdapter.discover(
      ongcSource,
      makeMockCtx(
        'cand-ongc',
        (url) => (url === ONGC_RECRUITMENT_LISTING_URL ? { status: 200, body: listingHtml } : { status: 200, body: detailHtml }),
        { maxDetailPagesPerRun: 1 }
      )
    );
    assert.equal(run.detailPagesFetched, 1);
    assert.equal(run.deferredDetailUrls?.length, 1);
    assert.equal(run.items.length, 2);
  });

  // === 6. PNB Listing-Only Adapter ===
  await test('6. PNB adapter extracts rptGrid notices & dates, filters IBPS allotments/joining, and honestly leaves officialPdfUrl empty', async () => {
    const html = `
      <html><head><title>Careers - Punjab National Bank</title></head><body>
        <h2><span id="ContentPlaceHolder1_rptGrid_Label1_0">20.07.2026</span></h2>
        <p><span id="ContentPlaceHolder1_rptGrid_lblName_0">RECRUITMENT OF LOCAL BANK OFFICERS UNDER HRP 2026-27</span></p>
        <span id="ContentPlaceHolder1_rptGrid_lblPublishOn_0_0">Publish Date -: <b>20-Jul-2026 02:00 PM</b></span>
        <span id="ContentPlaceHolder1_rptGrid_lblArchiveOn_0_0">End Date -: <b>01-Mar-2027 11:55 PM</b></span>
        <a href="javascript:__doPostBack('ctl00$ContentPlaceHolder1$rptGrid$ctl00$lnkTitle_0','')">PDF</a>

        <h2><span id="ContentPlaceHolder1_rptGrid_Label1_1">24.03.2026</span></h2>
        <p><span id="ContentPlaceHolder1_rptGrid_lblName_1">MANAGEMENT TRAINEES IN JMGS-I ALLOTTED BY IBPS UNDER COMMON RECRUITMENT PROCESS (CRP) – XV</span></p>
      </body></html>
    `;
    const parsed = parsePnbListingBlocks(html, PNB_RECRUITMENT_LISTING_URL);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.excludedCount, 1);
    assert.equal(parsed.items[0].officialPdfUrl, '');
    assert.equal(parsed.items[0].publicationDate, '2026-07-20');
    assert.equal(parsed.items[0].structuredPayload?.applicationEndDate, '2027-03-01');
    assert.equal(classifyPnbNotice('Joining Schedule of IT Officers'), 'excluded_post_app');

    const pnbSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-pnb')!;
    assert.equal(pnbSource.operationalMode, 'operational_listing_only');
    assert.equal(pnbSource.pdfExtractable, false);
    const run = await pnbAdapter.discover(
      pnbSource,
      makeMockCtx('cand-pnb', () => ({ status: 200, body: html }))
    );
    assert.equal(run.items.length, 1);
    assert.ok(run.warnings.some((w) => /Listing-only mode/i.test(w)));
  });

  // === 7. Image-Only PDF Detection & OCR Safeguard ===
  await test('7. Image-only PDFs route to OCR safeguard with autoVerifyAllowed=false and manual review required', async () => {
    const scanned: PdfExtractionResult = {
      status: 'scanned_or_empty',
      failureKind: 'scanned_or_empty',
      pdfQuality: 'image_only_suspected',
      text: '',
      totalPages: 2,
      pagesExtracted: 2,
      needsOcrOrManualReview: true,
    };
    const res = await resolveTextWithOcrFallback({
      sourceId: 'cand-sci',
      pdfUrl: `https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/12/scan.pdf`,
      pdfBytes: new Uint8Array(64),
      nativeResult: scanned,
      adapter: new UnavailableOcrAdapter(),
    });
    assert.equal(res.ocrUsed, false);
    assert.equal(res.autoVerifyAllowed, false);
    assert.equal(res.requiresManualVerification, true);
  });

  // === 8. Source Health Isolation & Combined Coverage Counts ===
  await test('8. Combined coverage audit avoids double-counting, excludes paused src-keralapsc from currentlyReachable, and keeps autoPublish=0', () => {
    const cov = buildCombinedCoverageAuditSummary();
    assert.equal(getAllSourceIntelligence().length, 36);
    assert.equal(getOfficialScanSources().length, 36);
    assert.equal(cov.totalOriginalRegisteredSources, 36);
    assert.equal(cov.totalCandidateOriginRecords, 22);
    assert.equal(cov.promotedCandidateCount, 4);
    assert.equal(cov.unpromotedCandidateCount, 18);
    assert.equal(cov.configuredSourceCount, 40);
    assert.equal(cov.configuredFullAutomatedDiscoveryCount, 10); // 6 orig + kvs + barc + sci + ongc (historical/config)
    assert.equal(cov.configuredAutomatedDiscoveryEligibleCount, 11); // incl. listing-only pnb & paused keralapsc
    assert.equal(cov.operationalAutomatedDiscoverySources, 9); // currently reachable full (excludes paused keralapsc)
    assert.equal(cov.listingOnlyOperationalSources, 1); // pnb
    assert.equal(cov.operationalSourceCount, 10); // strictly reachable operational
    assert.deepEqual(cov.runtimePausedSources, ['src-keralapsc']);
    assert.equal(cov.currentlyReachableSourceCount, 10);
    assert.equal(cov.autoPublishEnabledSources, 0);
    assert.equal(cov.schedulerActive, false);

    // Partial failure on one source does not disable it or affect others
    let s1 = updateSourceHealthState(null, { sourceId: 'cand-ongc', observedAt: '2026-12-25', httpStatus: 503 });
    assert.equal(s1.active, true);
    assert.equal(s1.recommendDisableForReview, false);
    for (let i = 0; i < REVIEW_DISABLE_FAILURE_THRESHOLD; i++) {
      s1 = updateSourceHealthState(s1, { sourceId: 'cand-ongc', observedAt: '2026-12-25', listingStructureChanged: true });
    }
    assert.equal(s1.recommendDisableForReview, true);
    assert.equal(s1.active, true);

    const s2 = updateSourceHealthState(null, { sourceId: 'cand-sci', observedAt: '2026-12-25', noticesDiscovered: 4 });
    assert.equal(s2.state, 'healthy');
    assert.equal(s2.consecutiveFailures, 0);
  });

  console.log(`\nCOMBINED_WAVE2_COVERAGE=${JSON.stringify(buildCombinedCoverageAuditSummary())}`);
  console.log(`ALL MAJOR PHASE 4.12 WAVE 2 TESTS PASSED: ${passed}/8`);
}

main().catch((err) => {
  console.error('WAVE 2 TEST FAILED:', err);
  process.exit(1);
});
