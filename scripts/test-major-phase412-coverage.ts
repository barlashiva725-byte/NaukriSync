/**
 * Major Phase 4.12 Regression Suite — Full Source Coverage, OCR Readiness,
 * Source Health State Machine & IBPS Ambiguity Hardening
 *
 * Strictly offline (zero live HTTP requests, zero Firestore writes, zero notifications).
 */

import assert from 'node:assert/strict';
import {
  CANDIDATE_ADDITIONAL_SOURCES,
  getCandidateSourcesSummary,
} from '../server/scanner/candidateSources';
import {
  classifyIbpsListingItem,
  sanitizeIbpsConcatenatedTitle,
} from '../server/scanner/adapters/portalAdapters';
import { validatePortalHtmlContent, validateFeedXmlContent } from '../server/scanner/adapters/types';
import {
  isAllowedOfficialUrl,
  isPathAllowedByRobots,
  parseRobotsTxt,
} from '../server/scanner/compliance';
import {
  detectIbpsCycleAmbiguity,
  extractIbpsRecruitmentCycleId,
} from '../server/scanner/extractor';
import {
  OCR_HARD_MAX_PAGES,
  OCR_TECHNOLOGY_COMPARISON,
  UnavailableOcrAdapter,
  assessOcrQuality,
  decideOcrRouting,
  hashNormalizedText,
  resolveTextWithOcrFallback,
  type OcrAdapter,
  type OcrDocumentResult,
} from '../server/scanner/ocrAdapter';
import { fetchAndExtractOfficialPdf, type PdfExtractionResult } from '../server/scanner/pdfExtractor';
import { getApprovedHostnamesForSource, getMaxPdfPagesForSource } from '../server/scanner/scannerConfig';
import { buildSourceCoverageMatrix, getMajor412AuditSummary } from '../server/scanner/sourceCoverageAudit';
import {
  REVIEW_DISABLE_FAILURE_THRESHOLD,
  classifySourceHealthFromOutcome,
  updateSourceHealthState,
} from '../server/scanner/sourceHealth';
import { getAllSourceIntelligence } from '../server/scanner/sourceRegistry';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main() {
  // === 1. Source Registry & Separate Candidate Catalog ===
  await test('1. All 36 original sources appear in Major 4.12 matrix with autoPublishAllowed=false and schedulerActive=false', () => {
    const base = getAllSourceIntelligence();
    const matrix = buildSourceCoverageMatrix(base);
    const summary = getMajor412AuditSummary();
    assert.equal(base.length, 36);
    assert.equal(matrix.length, 36);
    assert.equal(summary.totalSources, 36);
    assert.equal(summary.schedulerActive, false);
    assert.equal(summary.automationPlan.schedulerActive, false);
    for (const row of matrix) {
      assert.equal(row.autoPublishAllowed, false, `${row.sourceId} must keep autoPublishAllowed=false`);
      assert.equal(row.scheduleMetadata.schedulerActive, false, `${row.sourceId} must keep schedulerActive=false`);
    }
    const healthSum = Object.values(summary.byHealthState).reduce((a, b) => a + b, 0);
    assert.equal(healthSum, 36);
  });

  await test('2. Candidate additional sources remain strictly separated from the 36 registered sources with zero duplicates', () => {
    const baseIds = new Set(getAllSourceIntelligence().map((s) => s.sourceId));
    const candSummary = getCandidateSourcesSummary();
    assert.ok(candSummary.totalCandidates >= 20);
    assert.equal(candSummary.duplicateFindingsCount, 0);
    assert.equal(candSummary.allAutomatedDiscoveryDisabled, true);
    assert.equal(candSummary.allAutoPublishDisabled, true);
    for (const c of CANDIDATE_ADDITIONAL_SOURCES) {
      assert.match(c.candidateId, /^cand-[a-z0-9-]+$/);
      assert.equal(baseIds.has(c.candidateId), false);
      assert.equal(c.allowAutomatedDiscovery, false);
      assert.equal(c.autoPublishAllowed, false);
    }
  });

  // === 2. Source Adapter & Portal Health Checks ===
  await test('3. Portal HTML & RSS validation distinguishes valid HTML, valid RSS, SPA shells, soft-404, empty, and error envelopes', () => {
    const mockSource = {
      sourceId: 'src-test',
      organizationName: 'Test Org',
      shortCode: 'TEST',
      officialWebsite: 'https://www.ibps.in',
      officialRecruitmentPage: 'https://www.ibps.in/index.php/recruitment/',
      collectionMethod: 'Permitted HTML' as const,
      active: true,
    };
    const empty = validatePortalHtmlContent('', mockSource);
    assert.equal(empty.ok, false);
    assert.equal(empty.issue, 'empty_body');

    const spa = validatePortalHtmlContent(
      '<!doctype html><html><head><title>MPSC</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
      mockSource
    );
    assert.equal(spa.ok, false);
    assert.equal(spa.issue, 'spa_shell');

    const soft404 = validatePortalHtmlContent(
      '<html><head><title>Page Not Found - 404</title></head><body><h1>404 Not Found</h1></body></html>',
      mockSource
    );
    assert.equal(soft404.ok, false);
    assert.equal(soft404.issue, 'error_page');

    const soft500 = validatePortalHtmlContent(
      '<html><head><title>Portal</title></head><body><h1>500 Internal Server Error</h1></body></html>',
      mockSource
    );
    assert.equal(soft500.ok, false);
    assert.equal(soft500.issue, 'error_page');

    const validHtml = validatePortalHtmlContent(
      `<html><head><title>Careers | Test Org</title></head><body>${'<a href="/advt.pdf">Recruitment Advt 01/2026 Vacancy</a> '.repeat(12)}</body></html>`,
      mockSource
    );
    assert.equal(validHtml.ok, true);

    const validRss = validateFeedXmlContent(
      '<?xml version="1.0"?><rss version="2.0"><channel><title>UPSC</title><item><title>Notice</title></item></channel></rss>',
      mockSource
    );
    assert.equal(validRss.ok, true);

    const badRss = validateFeedXmlContent('<html><body>Access Denied — not a feed payload at all</body></html>', mockSource);
    assert.equal(badRss.ok, false);
    assert.equal(badRss.issue, 'invalid_feed');
  });

  // === 3. IBPS Recruitment-Cycle Ambiguity & Concatenated Anchor Hardening ===
  await test('4. IBPS detector rejects CRP-CSA-XV vs CRP-CSA-XVI mismatch and multi-cycle concatenated titles', () => {
    const mismatch = detectIbpsCycleAmbiguity({
      sourceId: 'src-ibps',
      title: 'Updated Vacancies as on 23.12.2026 for Common Recruitment Process for CRP-CSA-XV',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/CRP-CSA-XVI_Updated_Vacancies.pdf',
    });
    assert.equal(mismatch.ambiguous, true);
    assert.equal(mismatch.resolved, null);
    assert.ok(mismatch.conflictingCycleIds.includes('CRP-CSA-XV'));
    assert.ok(mismatch.conflictingCycleIds.includes('CRP-CSA-XVI'));
    assert.equal(
      extractIbpsRecruitmentCycleId({
        sourceId: 'src-ibps',
        title: 'Updated Vacancies as on 23.12.2026 for CRP-CSA-XV',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/CRP-CSA-XVI_Corrigendum.pdf',
      }),
      null
    );

    const multiInTitle = detectIbpsCycleAmbiguity({
      sourceId: 'src-ibps',
      title: '23 Dec 26 Updated Vacancies for CRP-CSA-XV — 29 Sep 26 Corrigendum for CRP-CSA-XVI',
    });
    assert.equal(multiInTitle.ambiguous, true);
    assert.equal(multiInTitle.resolved, null);

    // Clean unambiguous cycle still extracts accurately
    const clean = extractIbpsRecruitmentCycleId({
      sourceId: 'src-ibps',
      title: 'Common Recruitment Process for Recruitment of Clerks (CRP-CSA-XVI)',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/CRP-CSA-XVI_Notification.pdf',
    });
    assert.equal(clean?.canonicalId, 'CRP-CSA-XVI');
  });

  await test('5. IBPS anchor sanitizer splits concatenated em-dash entries and rejects Scores of Online notices', () => {
    const split = sanitizeIbpsConcatenatedTitle(
      '23 Dec 26 Scores of Online Preliminary Examination for CRP-PO/MT-XVI — 29 Sep 2026 Corrigendum for CRP-CSA-XVI',
      'https://www.ibps.in/wp-content/uploads/Corrigendum_CRP_CSA_XVI.pdf'
    );
    assert.equal(split.wasConcatenated, true);
    assert.match(split.title, /Corrigendum for CRP-CSA-XVI/i);
    assert.equal(/Scores of Online/i.test(split.title), false);

    const scoresOnly = classifyIbpsListingItem({
      title: '23 Dec 26 Scores of Online Preliminary Examination for CRP-PO/MT-XVI',
      officialUrl: 'https://www.ibps.in/index.php/management-trainees/',
      officialPdfUrl: '',
      summaryText: '',
    });
    assert.equal(scoresOnly, 'excluded_non_recruitment');

    const vacAnnexure = classifyIbpsListingItem({
      title: 'Annexure I — State-wise Indicative Vacancies for CRP-CSA-XVI',
      officialUrl: 'https://www.ibps.in/index.php/clerical-cadre/',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Annexure_Vacancies_CSA_XVI.pdf',
      summaryText: '',
    });
    assert.equal(vacAnnexure, 'vacancy_annexure');

    const formAnnexure = classifyIbpsListingItem({
      title: 'Annexure II — Format of Caste Certificate for SC/ST Candidates',
      officialUrl: 'https://www.ibps.in/index.php/clerical-cadre/',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Annexure_II_Certificate.pdf',
      summaryText: '',
    });
    assert.equal(formAnnexure, 'excluded_non_recruitment');
  });

  // === 4. OCR Adapter Interface, Provenance Separation & Failure Safeguards ===
  await test('6. OCR routing strictly bypasses native PDF text and fails closed on blocked/corrupt/oversized PDFs', () => {
    const readableNative: PdfExtractionResult = {
      status: 'extracted',
      pdfQuality: 'readable',
      text: 'Detailed Recruitment Notification Advt No 12/2026. Applications are invited from eligible Indian citizens for 120 posts of Scientific Officer. Closing date: 15-01-2027.',
      pages: [{ pageNumber: 1, text: 'Detailed Recruitment Notification...' }],
      totalPages: 1,
      pagesExtracted: 1,
      needsOcrOrManualReview: false,
    };
    const bypass = decideOcrRouting(readableNative, { adapterAvailable: true, pdfByteLength: 50_000 });
    assert.equal(bypass.shouldRunOcr, false);
    assert.equal(bypass.blockedReason, 'native_text_sufficient');
    assert.equal(bypass.provenanceIfAccepted, 'native_pdf_text');

    for (const badKind of ['blocked_domain', 'not_pdf', 'corrupt', 'too_large', 'empty_body'] as const) {
      const bad: PdfExtractionResult = {
        status: badKind === 'blocked_domain' ? 'blocked_domain' : badKind === 'not_pdf' ? 'not_pdf' : badKind === 'too_large' ? 'too_large' : 'failed',
        failureKind: badKind,
        text: '',
        totalPages: 2,
        pagesExtracted: 0,
        needsOcrOrManualReview: true,
      };
      const decision = decideOcrRouting(bad, { adapterAvailable: true, pdfByteLength: 1000 });
      assert.equal(decision.shouldRunOcr, false, `${badKind} must never route to OCR`);
    }
  });

  await test('7. UnavailableOcrAdapter honestly reports unavailable and never fabricates OCR text', async () => {
    const adapter = new UnavailableOcrAdapter();
    assert.equal(adapter.capabilities.available, false);
    const scanned: PdfExtractionResult = {
      status: 'scanned_or_empty',
      failureKind: 'scanned_or_empty',
      pdfQuality: 'image_only_suspected',
      text: '',
      totalPages: 3,
      pagesExtracted: 3,
      needsOcrOrManualReview: true,
    };
    const outcome = await resolveTextWithOcrFallback({
      sourceId: 'src-csir',
      pdfUrl: 'https://www.csir.res.in/sample.pdf',
      pdfBytes: new Uint8Array(128),
      nativeResult: scanned,
      adapter,
    });
    assert.equal(outcome.ocrUsed, false);
    assert.equal(outcome.text, '');
    assert.equal(outcome.autoVerifyAllowed, false);
    assert.equal(outcome.requiresManualVerification, true);
    assert.equal(outcome.routingDecision.blockedReason, 'adapter_unavailable');
  });

  await test('8. Mock OCR adapter proves page-level evidence, duplicate detection, low confidence, unsupported language, failure & no auto-verify', async () => {
    const scanned: PdfExtractionResult = {
      status: 'scanned_or_empty',
      failureKind: 'scanned_or_empty',
      pdfQuality: 'image_only_suspected',
      text: '',
      totalPages: 4,
      pagesExtracted: 4,
      needsOcrOrManualReview: true,
    };

    const dupText = 'Recruitment Notice No 04/2026 for Assistant Engineer posts closing on 20-01-2027.';
    const goodMock: OcrAdapter = {
      capabilities: {
        engineId: 'custom_test_double',
        displayName: 'Test OCR Double',
        available: true,
        supportedLanguages: ['eng', 'hin'],
        supportsTables: false,
        supportsMultiColumn: false,
        requiresCloudBilling: false,
        requiresNativeBinary: false,
        offlineCapable: true,
        maxRecommendedPages: 8,
      },
      async extractTextFromScannedPdf(req): Promise<OcrDocumentResult> {
        assert.ok(req.targetPageNumbers.length <= OCR_HARD_MAX_PAGES);
        return {
          status: 'completed',
          engineId: 'custom_test_double',
          provenance: 'ocr_derived_text',
          pages: [
            { pageNumber: 1, text: dupText, confidence: 0.55, detectedLanguages: ['eng'], textHash: hashNormalizedText(dupText), warnings: [] },
            { pageNumber: 2, text: dupText, confidence: 0.55, detectedLanguages: ['eng'], textHash: hashNormalizedText(dupText), warnings: [] },
          ],
          combinedText: `${dupText}\n\n${dupText}`,
          overallConfidence: 0.55,
          quality: 'low',
          autoVerifyAllowed: false,
          requiresManualVerification: true,
          duplicatePageNumbers: [],
          unsupportedLanguages: [],
          warnings: [],
        };
      },
    };

    const lowQual = await resolveTextWithOcrFallback({
      sourceId: 'src-csir',
      pdfUrl: 'https://www.csir.res.in/scanned.pdf',
      pdfBytes: new Uint8Array(256),
      nativeResult: scanned,
      adapter: goodMock,
      preferredLanguages: ['eng'],
    });
    assert.equal(lowQual.provenance, 'ocr_derived_text');
    assert.equal(lowQual.ocrUsed, true);
    assert.equal(lowQual.ocrQuality, 'low');
    assert.deepEqual(lowQual.duplicatePageNumbers, [2]);
    assert.equal(lowQual.autoVerifyAllowed, false);
    assert.equal(lowQual.requiresManualVerification, true);

    const badLang = await resolveTextWithOcrFallback({
      sourceId: 'src-csir',
      pdfUrl: 'https://www.csir.res.in/scanned.pdf',
      pdfBytes: new Uint8Array(256),
      nativeResult: scanned,
      adapter: goodMock,
      preferredLanguages: ['mal'],
    });
    assert.equal(badLang.ocrStatus, 'unsupported_language');
    assert.equal(badLang.ocrUsed, false);

    const throwingMock: OcrAdapter = {
      ...goodMock,
      async extractTextFromScannedPdf() {
        throw new Error('simulated worker crash');
      },
    };
    const failed = await resolveTextWithOcrFallback({
      sourceId: 'src-csir',
      pdfUrl: 'https://www.csir.res.in/scanned.pdf',
      pdfBytes: new Uint8Array(256),
      nativeResult: scanned,
      adapter: throwingMock,
    });
    assert.equal(failed.ocrStatus, 'failed');
    assert.equal(failed.autoVerifyAllowed, false);
    assert.equal(failed.requiresManualVerification, true);

    const q = assessOcrQuality(
      [{ pageNumber: 1, text: 'Short', confidence: 0.4, detectedLanguages: ['eng'], textHash: 'abc', warnings: [] }],
      ['eng'],
      ['eng']
    );
    assert.equal(q.quality, 'unusable');
    assert.equal(OCR_TECHNOLOGY_COMPARISON.length, 5);
  });

  // === 5. Source Health State Machine ===
  await test('9. All 10 source health states classify distinctly and single failure never marks source inactive', () => {
    const cases: Array<[Parameters<typeof classifySourceHealthFromOutcome>[0], string]> = [
      [{ sourceId: 's', observedAt: '2026-12-25', noticesDiscovered: 5 }, 'healthy'],
      [{ sourceId: 's', observedAt: '2026-12-25', noticesDiscovered: 0 }, 'no_new_recruitment'],
      [{ sourceId: 's', observedAt: '2026-12-25', robotsStatus: 'blocked_403' }, 'robots_denied'],
      [{ sourceId: 's', observedAt: '2026-12-25', captchaOrAuthDetected: true }, 'access_restricted'],
      [{ sourceId: 's', observedAt: '2026-12-25', timeoutError: true }, 'temporarily_unavailable'],
      [{ sourceId: 's', observedAt: '2026-12-25', listingStructureChanged: true }, 'listing_changed'],
      [{ sourceId: 's', observedAt: '2026-12-25', detailPagesAttempted: 3, detailPagesSucceeded: 0 }, 'detail_page_unavailable'],
      [{ sourceId: 's', observedAt: '2026-12-25', pdfsAttempted: 2, pdfsExtracted: 0 }, 'pdf_unavailable'],
      [{ sourceId: 's', observedAt: '2026-12-25', extractionErrors: 2, noticesDiscovered: 0 }, 'extraction_failed'],
      [{ sourceId: 's', observedAt: '2026-12-25', isSpaShell: true }, 'manual_review_required'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(classifySourceHealthFromOutcome(input).state, expected);
    }

    // Single transient failure NEVER disables or recommends disabling
    let snap = updateSourceHealthState(null, {
      sourceId: 'src-ibps',
      observedAt: '2026-12-25T00:00:00Z',
      httpStatus: 503,
    });
    assert.equal(snap.active, true);
    assert.equal(snap.consecutiveFailures, 1);
    assert.equal(snap.recommendDisableForReview, false);

    // Repeated non-transient failures reach review recommendation without silently flipping active=false
    for (let i = 0; i < REVIEW_DISABLE_FAILURE_THRESHOLD; i++) {
      snap = updateSourceHealthState(snap, {
        sourceId: 'src-ibps',
        observedAt: '2026-12-25T01:00:00Z',
        listingStructureChanged: true,
      });
    }
    assert.equal(snap.active, true);
    assert.equal(snap.recommendDisableForReview, true);

    // Recovery resets failure counters
    snap = updateSourceHealthState(snap, {
      sourceId: 'src-ibps',
      observedAt: '2026-12-25T02:00:00Z',
      noticesDiscovered: 3,
    });
    assert.equal(snap.state, 'healthy');
    assert.equal(snap.consecutiveFailures, 0);
    assert.equal(snap.recommendDisableForReview, false);
  });

  // === 6. Compliance, Network & Limit Safeguards ===
  await test('10. Robots denial, unapproved redirect, private IP, response-size cap, PDF page cap, and timeout fail closed', async () => {
    const rules = parseRobotsTxt('User-agent: *\nDisallow: /private/\nAllow: /public/\n');
    assert.equal(isPathAllowedByRobots('/private/secret.pdf', rules), false);
    assert.equal(isPathAllowedByRobots('/public/notice.pdf', rules), true);

    const hosts = getApprovedHostnamesForSource('src-ibps');
    assert.equal(isAllowedOfficialUrl('http://127.0.0.1/admin', hosts), false);
    assert.equal(isAllowedOfficialUrl('http://169.254.169.254/latest/meta-data/', hosts), false);
    assert.equal(isAllowedOfficialUrl('https://evil.ibps.in/fake.pdf', hosts), false);
    assert.ok(getMaxPdfPagesForSource('src-ibps') <= 40);

    // Redirect to unapproved host blocked
    const blockedRedir = await fetchAndExtractOfficialPdf(
      'https://www.ibps.in/redirect.pdf',
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x.pdf' } }),
      { allowedHostnames: hosts }
    );
    assert.equal(blockedRedir.status, 'blocked_domain');

    // Response size cap enforced
    const oversized = await fetchAndExtractOfficialPdf(
      'https://www.ibps.in/big.pdf',
      async () =>
        new Response(new Uint8Array(2048), {
          status: 200,
          headers: { 'content-length': '2048', 'content-type': 'application/pdf' },
        }),
      { allowedHostnames: hosts, maxResponseBytes: 512 }
    );
    assert.equal(oversized.status, 'too_large');

    // Timeout abort fails closed
    const timedOut = await fetchAndExtractOfficialPdf(
      'https://www.ibps.in/slow.pdf',
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          });
        }),
      { allowedHostnames: hosts, timeoutMs: 30 }
    );
    assert.equal(timedOut.failureKind, 'timeout');
  });

  console.log(`\nMAJOR_412_AUDIT_SUMMARY=${JSON.stringify(getMajor412AuditSummary())}`);
  console.log(`CANDIDATE_SOURCES_SUMMARY=${JSON.stringify(getCandidateSourcesSummary())}`);
  console.log(`ALL MAJOR PHASE 4.12 TESTS PASSED: ${passed}/10`);
}

main().catch((err) => {
  console.error('MAJOR PHASE 4.12 TEST FAILED:', err);
  process.exit(1);
});
