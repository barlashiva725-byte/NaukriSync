/**
 * Major Phase 4.12 — Final Coverage Reconciliation & Operational Reliability Audit Suite
 *
 * Covers all 15 audit checks strictly offline (zero live HTTP calls, zero Firestore writes,
 * zero notifications, zero scheduler activation):
 *   1. Registry count reconciliation (36 original, 22 candidate origin, 4 promoted, 18 unpromoted, 40 expanded, 58 unique origin)
 *   2. Candidate promotion without duplication
 *   3. Official identity evidence classification (8 vs 13 vs 19 reconciled breakdown)
 *   4. Source health 10-state classification & sum invariant
 *   5. Runtime-paused sources (src-keralapsc excluded from reachable/parsed/tested)
 *   6. Deferred URL persistence & resumption across two runDiscoveryPipeline runs (ONGC + two-hop + maxNoticesPerSource non-drop + failure preservation)
 *   7. Partial source failure isolation
 *   8. Listing-only (cand-pnb) vs full operational modes
 *   9. Image-only PDF classification & OCR safeguard (autoVerifyAllowed=false)
 *  10. Advertisement-number provenance preservation
 *  11. Corrigendum-parent reconciliation (including parent-after-corrigendum order)
 *  12. Robots-denied handling (403, Disallow /, Disallow /head/, preserving deferred queue)
 *  13. Exact-host and redirect restrictions (incl. SCI/KVS S3WaaS tenant prefix lock)
 *  14. No automatic publishing (autoPublishAllowed=false across all 40 operational + 18 unpromoted)
 *  15. No accidental scheduler activation (schedulerActive=false everywhere)
 */

import assert from 'node:assert/strict';
import {
  KVS_S3WAAS_TENANT_PREFIX,
  ONGC_RECRUITMENT_LISTING_URL,
  PNB_RECRUITMENT_LISTING_URL,
  SCI_S3WAAS_TENANT_PREFIX,
  isAllowedKvsS3WaasPdfUrl,
  isAllowedSciS3WaasPdfUrl,
  ongcAdapter,
  parsePnbListingBlocks,
} from '../server/scanner/adapters/expandedPortalAdapters';
import { createTwoHopHtmlAdapter } from '../server/scanner/adapters/twoHopHtmlAdapter';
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
import { extractStructuredNotice } from '../server/scanner/extractor';
import {
  KVS_OPERATIONAL_OVERRIDE,
  PROMOTED_OPERATIONAL_SOURCES,
} from '../server/scanner/expandedSources';
import { UnavailableOcrAdapter, resolveTextWithOcrFallback } from '../server/scanner/ocrAdapter';
import { fetchAndExtractOfficialPdf, type PdfExtractionResult } from '../server/scanner/pdfExtractor';
import {
  getApprovedHostnamesForSource,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import {
  InMemoryScannerRepository,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import {
  LIVE_AUDIT_EVIDENCE_SETS,
  buildCombinedCoverageAuditSummary,
  buildSourceCoverageMatrix,
  getMajor412AuditSummary,
} from '../server/scanner/sourceCoverageAudit';
import {
  REVIEW_DISABLE_FAILURE_THRESHOLD,
  type SourceHealthState,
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
  options?: {
    maxDetailPagesPerRun?: number;
    maxNoticesPerSource?: number;
    resumeDeferredUrls?: readonly string[];
    denyUrls?: Set<string>;
  }
): AdapterExecutionContext {
  return {
    allowedHostnames: getApprovedHostnamesForSource(sourceId),
    maxDetailPagesPerRun: options?.maxDetailPagesPerRun ?? 1,
    maxNoticesPerSource: options?.maxNoticesPerSource ?? 10,
    ...(options?.resumeDeferredUrls ? { resumeDeferredUrls: options.resumeDeferredUrls } : {}),
    async prepareRequest(url: string) {
      if (options?.denyUrls?.has(url)) {
        return { allowed: false, reason: 'Blocked by robots.txt Disallow', crawlDelayMs: null };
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

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

async function main() {
  const cov = buildCombinedCoverageAuditSummary();
  const matrix = buildSourceCoverageMatrix();
  const majorSummary = getMajor412AuditSummary();
  const expanded = getExpandedOperationalScanSources();
  const orig = getOfficialScanSources();

  // 1. Registry count reconciliation
  await test('1. Registry counts reconcile strictly with zero double-counting', () => {
    assert.equal(orig.length, 36);
    assert.equal(cov.totalOriginalRegisteredSources, 36);
    assert.equal(cov.totalCandidateOriginRecords, 22);
    assert.equal(cov.promotedCandidateCount, 4);
    assert.equal(cov.unpromotedCandidateCount, 18);
    assert.equal(cov.promotedCandidateCount + cov.unpromotedCandidateCount, 22);
    assert.equal(cov.configuredSourceCount, 40);
    assert.equal(expanded.length, 40);
    assert.equal(cov.totalUniqueOriginRecords, 58);

    // Every metric array length equals its numeric count and has zero duplicates
    for (const [key, ids] of Object.entries(cov.sourceIdsByMetric)) {
      assert.equal(new Set(ids).size, ids.length, `Duplicate ID in sourceIdsByMetric.${key}`);
    }
    assert.equal(cov.sourceIdsByMetric.originalRegisteredSources.length, cov.totalOriginalRegisteredSources);
    assert.equal(cov.sourceIdsByMetric.candidateOriginRecords.length, cov.totalCandidateOriginRecords);
    assert.equal(cov.sourceIdsByMetric.promotedCandidates.length, cov.promotedCandidateCount);
    assert.equal(cov.sourceIdsByMetric.unpromotedCandidates.length, cov.unpromotedCandidateCount);
    assert.equal(cov.sourceIdsByMetric.configuredSources.length, cov.configuredSourceCount);
    assert.equal(cov.sourceIdsByMetric.totalUniqueOriginRecords.length, cov.totalUniqueOriginRecords);
    assert.equal(cov.sourceIdsByMetric.officialIdentitiesVerified.length, cov.officialIdentitiesVerified);
    assert.equal(cov.sourceIdsByMetric.listingPagesReachable.length, cov.listingPagesReachable);
    assert.equal(cov.sourceIdsByMetric.listingsSuccessfullyParsed.length, cov.listingsSuccessfullyParsed);
    assert.equal(cov.sourceIdsByMetric.detailPagesSuccessfullyInspected.length, cov.detailPagesSuccessfullyInspected);
    assert.equal(cov.sourceIdsByMetric.pdfExtractionSuccessful.length, cov.pdfExtractionSuccessful);
    assert.equal(cov.sourceIdsByMetric.imageOnlyPdfSources.length, cov.imageOnlyPdfSourceCount);
    assert.equal(cov.sourceIdsByMetric.operationalAutomatedDiscoverySources.length, cov.operationalAutomatedDiscoverySources);
    assert.equal(cov.sourceIdsByMetric.listingOnlyOperationalSources.length, cov.listingOnlyOperationalSources);
    assert.equal(cov.sourceIdsByMetric.operationalSources.length, cov.operationalSourceCount);
    assert.equal(cov.sourceIdsByMetric.currentlyReachableSources.length, cov.currentlyReachableSourceCount);
    assert.equal(cov.sourceIdsByMetric.manualReviewSources.length, cov.manualReviewSources);
    assert.equal(cov.sourceIdsByMetric.unavailableOrRestrictedSources.length, cov.unavailableOrRestrictedSources);
    assert.equal(cov.sourceIdsByMetric.temporarilyUnavailableSources.length, cov.temporarilyUnavailableCount);
    assert.equal(cov.sourceIdsByMetric.robotsDeniedSources.length, cov.robotsDeniedCount);
    assert.equal(cov.sourceIdsByMetric.accessRestrictedSources.length, cov.accessRestrictedCount);
    assert.equal(cov.sourceIdsByMetric.listingChangedSources.length, cov.listingChangedCount);
    assert.equal(cov.sourceIdsByMetric.pdfUnavailableSources.length, cov.pdfUnavailableCount);
    assert.equal(cov.sourceIdsByMetric.successfullyTestedSources.length, cov.successfullyTestedSourceCount);

    // Mutually exclusive top-level runtime state partition across ALL 58 unique origins (ZERO overlap, ZERO double-counting)
    const stateIds = Object.keys(cov.topLevelStateBySourceId);
    assert.equal(stateIds.length, 58);
    const stateSum = Object.values(cov.topLevelCounts).reduce((a, b) => a + b, 0);
    assert.equal(stateSum, 58);
    assert.equal(
      cov.topLevelCounts.operational_full_reachable +
        cov.topLevelCounts.operational_listing_only_reachable +
        cov.topLevelCounts.runtime_paused_robots_denied +
        cov.topLevelCounts.temporarily_unavailable +
        cov.topLevelCounts.robots_denied +
        cov.topLevelCounts.access_restricted +
        cov.topLevelCounts.listing_changed +
        cov.topLevelCounts.pdf_unavailable +
        cov.topLevelCounts.manual_review_required,
      58
    );
    // Strict disjointness across operational, paused, manual_review, and unavailable/restricted buckets
    const allDisjoint = [
      ...cov.sourceIdsByMetric.operationalAutomatedDiscoverySources,
      ...cov.sourceIdsByMetric.listingOnlyOperationalSources,
      ...cov.sourceIdsByMetric.runtimePausedSources,
      ...cov.sourceIdsByMetric.temporarilyUnavailableSources,
      ...cov.sourceIdsByMetric.robotsDeniedSources,
      ...cov.sourceIdsByMetric.accessRestrictedSources,
      ...cov.sourceIdsByMetric.listingChangedSources,
      ...cov.sourceIdsByMetric.pdfUnavailableSources,
      ...cov.sourceIdsByMetric.manualReviewSources,
    ];
    assert.equal(allDisjoint.length, 58);
    assert.equal(new Set(allDisjoint).size, 58);
    // Historical/config capability preserved separately
    assert.equal(cov.configuredFullAutomatedDiscoveryCount, 10);
    assert.equal(cov.configuredAutomatedDiscoveryEligibleCount, 11);
    assert.equal(cov.allRobotsDeniedObservedCount, 10);
    // cand-dae-npc only in listing_changed (not double-counted in manual_review)
    assert.equal(cov.topLevelStateBySourceId['cand-dae-npc'], 'listing_changed');
    assert.equal(cov.sourceIdsByMetric.manualReviewSources.includes('cand-dae-npc'), false);
    assert.equal(cov.manualReviewSources, 7);
    assert.equal(cov.robotsDeniedCount, 9);

    // 5-category identity separation
    assert.equal(cov.identitySeparation.officialIdentityVerifiedIds.length, 19);
    assert.equal(cov.identitySeparation.recruitmentListingVerifiedHistoricalIds.length, 14);
    assert.equal(cov.identitySeparation.recruitmentListingVerifiedCurrentIds.length, 13);
    assert.equal(cov.identitySeparation.automatedDiscoveryEligibleIds.length, 11);
    assert.equal(cov.identitySeparation.currentlyReachableOperationalIds.length, 10);
    assert.equal(cov.identitySeparation.runtimePermittedListingHostIds.length, 13);
    assert.equal(cov.identitySeparation.runtimePermittedOperationalIds.length, 10);
  });

  // 2. Candidate promotion without duplication
  await test('2. Promoted candidates retain cand-* IDs without duplicating into operational registry', () => {
    const candSummary = getCandidateSourcesSummary();
    assert.equal(candSummary.duplicateFindingsCount, 0);
    const expandedIds = new Set(expanded.map((s) => s.sourceId));
    assert.equal(expandedIds.size, 40);

    const promotedIds = PROMOTED_OPERATIONAL_SOURCES.map((p) => p.sourceId);
    assert.deepEqual(promotedIds.sort(), ['cand-barc', 'cand-ongc', 'cand-pnb', 'cand-sci']);

    for (const c of CANDIDATE_ADDITIONAL_SOURCES) {
      if (c.verificationStatus === 'promoted_to_operational_registry') {
        assert.equal(expandedIds.has(c.candidateId), true);
      } else {
        assert.equal(expandedIds.has(c.candidateId), false, `Unpromoted ${c.candidateId} leaked into operational registry`);
      }
    }
  });

  // 3. Official identity evidence classification (8 vs 13 vs 19)
  await test('3. Official identity discrepancy (8 vs 13 vs 19) resolves directly from code evidence', () => {
    const b = cov.identityDiscrepancyBreakdown;
    assert.equal(b.phase411VerifiedOfficialClassificationCount, 8);
    assert.equal(b.phase411OfficialIdentityVerifiedCount, 13);
    assert.equal(b.kvsMigrationOverrideCount, 1);
    assert.deepEqual(b.kvsMigrationOverrideIds, ['src-kvs']);
    assert.equal(b.promotedCandidateCount, 4);
    assert.equal(b.unpromotedVerifiedIdentityCount, 1);
    assert.deepEqual(b.unpromotedVerifiedIdentityIds, ['cand-sebi']);
    assert.equal(b.totalReconciledVerifiedOfficialIdentities, 19);
    assert.equal(cov.officialIdentitiesVerified, 19);

    // Every Phase 4.11 verified_official is a strict subset of officialIdentityVerified
    for (const id of b.phase411VerifiedOfficialClassificationIds) {
      assert.equal(b.phase411OfficialIdentityVerifiedIds.includes(id), true);
    }
    // Detail-page metric strictly excludes CAPTCHA-gated cand-sebi
    assert.equal(cov.sourceIdsByMetric.detailPagesSuccessfullyInspected.includes('cand-sebi'), false);
    assert.deepEqual(cov.sourceIdsByMetric.detailPagesSuccessfullyInspected, ['src-ibps', 'src-isro', 'cand-ongc']);
    // PDF text metric strictly excludes src-keralapsc and cand-pnb
    assert.equal(cov.sourceIdsByMetric.pdfExtractionSuccessful.includes('src-keralapsc'), false);
    assert.equal(cov.sourceIdsByMetric.pdfExtractionSuccessful.includes('cand-pnb'), false);
    assert.equal(cov.pdfExtractionSuccessful, 9);
  });

  // 4. Source health 10-state classification
  await test('4. Source health model supports all 10 states and sums cleanly to 36 originals', () => {
    const expectedStates: SourceHealthState[] = [
      'healthy',
      'temporarily_unavailable',
      'access_restricted',
      'robots_denied',
      'listing_changed',
      'detail_page_unavailable',
      'pdf_unavailable',
      'extraction_failed',
      'no_new_recruitment',
      'manual_review_required',
    ];
    assert.deepEqual(Object.keys(majorSummary.byHealthState).sort(), [...expectedStates].sort());
    const sum = Object.values(majorSummary.byHealthState).reduce((a, b) => a + b, 0);
    assert.equal(sum, 36);
    assert.equal(majorSummary.totalSources, 36);
  });

  // 5. Runtime-paused sources
  await test('5. Runtime-paused src-keralapsc is EXCLUSIVELY in runtime_paused_robots_denied (never double-counted)', () => {
    assert.deepEqual(cov.runtimePausedSources, ['src-keralapsc']);
    assert.equal(cov.topLevelStateBySourceId['src-keralapsc'], 'runtime_paused_robots_denied');
    assert.equal(cov.configuredAutomatedDiscoveryEligibleCount, 11);
    assert.equal(cov.operationalSourceCount, 10);
    assert.equal(cov.currentlyReachableSourceCount, 10);
    assert.equal(cov.sourceIdsByMetric.operationalSources.includes('src-keralapsc'), false);
    assert.equal(cov.sourceIdsByMetric.robotsDeniedSources.includes('src-keralapsc'), false);
    assert.equal(cov.sourceIdsByMetric.currentlyReachableSources.includes('src-keralapsc'), false);
    assert.equal(cov.sourceIdsByMetric.listingsSuccessfullyParsed.includes('src-keralapsc'), false);
    assert.equal(cov.sourceIdsByMetric.successfullyTestedSources.includes('src-keralapsc'), false);
    assert.equal(cov.sourceIdsByMetric.listingPagesReachable.includes('src-keralapsc'), false);
    // Preserved in separate historical/config capability sets
    assert.equal(cov.sourceIdsByMetric.configuredAutomatedDiscoveryEligibleSources.includes('src-keralapsc'), true);
    assert.equal(cov.sourceIdsByMetric.allRobotsDeniedObservedSources.includes('src-keralapsc'), true);
  });

  // 6. Deferred URL persistence, resumption & maxNoticesPerSource non-drop
  await test('6. Deferred detail URLs persist across runs, resume ahead of tail, never drop on maxNoticesPerSource, and survive transient failure', async () => {
    const ongcSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-ongc')!;
    const d1 = 'https://ongcindia.com/web/eng/detail?assetEntry=101&assetClassPK=201';
    const d2 = 'https://ongcindia.com/web/eng/detail?assetEntry=102&assetClassPK=202';
    const d3 = 'https://ongcindia.com/web/eng/detail?assetEntry=103&assetClassPK=203';

    const ongcListingHtml = `
      <html><head><title>ONGC Recruitment Notices</title></head><body><ul>
        <li class="list-group-item">
          <a href="/documents/77751/1/direct-advt-1.pdf"><p class="list-group-title">Recruitment of Executive Officers Advt. No. 1/2026 (R&amp;P)</p></a>
          <p class="list-group-subtitle text-muted">10 Dec, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/web/eng/detail?assetEntry=101&assetClassPK=201"><p class="list-group-title">Engagement of Doctors Advt. No. 2/2026 (R&amp;P)</p></a>
          <p class="list-group-subtitle text-muted">11 Dec, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/web/eng/detail?assetEntry=102&assetClassPK=202"><p class="list-group-title">Recruitment of Geologists Advt. No. 3/2026 (R&amp;P)</p></a>
          <p class="list-group-subtitle text-muted">12 Dec, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/web/eng/detail?assetEntry=103&assetClassPK=203"><p class="list-group-title">Recruitment of Chemists Advt. No. 4/2026 (R&amp;P)</p></a>
          <p class="list-group-subtitle text-muted">13 Dec, 2026</p>
        </li>
      </ul></body></html>
    `;
    const detailPdfHtml = (id: string) =>
      `<html><body><a href="/documents/77751/1/advt-${id}.pdf">Download Detailed Advertisement ${id}</a></body></html>`;

    // 6a. Direct PDF fills maxNoticesPerSource=1; ALL 3 detail URLs must still be queued in deferredDetailUrls!
    const cappedRun = await ongcAdapter.discover(
      ongcSource,
      makeMockCtx(
        'cand-ongc',
        (url) => (url === ONGC_RECRUITMENT_LISTING_URL ? { status: 200, body: ongcListingHtml } : { status: 200, body: detailPdfHtml('x') }),
        { maxDetailPagesPerRun: 2, maxNoticesPerSource: 1 }
      )
    );
    assert.equal(cappedRun.items.length, 1);
    assert.equal(cappedRun.detailPagesFetched, 0);
    assert.deepEqual(cappedRun.deferredDetailUrls, [d1, d2, d3]);

    // 6b. twoHopHtmlAdapter prioritizes resumeDeferredUrls ahead of fresh tail
    const twoHop = createTwoHopHtmlAdapter({
      adapterId: 'test-two-hop',
      sourceIds: ['src-isro'],
      detailUrlPattern: /\/detail-\d+\.html/i,
      maxDetailPages: 1,
    });
    const isroSource: ScanSourceRecord = {
      sourceId: 'src-isro',
      organizationName: 'ISRO',
      shortCode: 'ISRO',
      officialWebsite: 'https://www.isro.gov.in',
      officialRecruitmentPage: 'https://www.isro.gov.in/Careers.html',
      collectionMethod: 'Permitted HTML',
      active: true,
    };
    const twoHopHtml = `
      <html><head><title>ISRO Careers</title></head><body>
        <a href="https://www.isro.gov.in/detail-1.html">Recruitment of Scientist Engineer SC 2026</a>
        <a href="https://www.isro.gov.in/detail-2.html">Recruitment of Technical Assistant 2026</a>
      </body></html>
    `;
    const fetchedTwoHop: string[] = [];
    const resumedTwoHop = await twoHop.discover(
      isroSource,
      makeMockCtx(
        'src-isro',
        (url) => {
          fetchedTwoHop.push(url);
          if (url.endsWith('Careers.html')) return { status: 200, body: twoHopHtml };
          return { status: 200, body: '<a href="/media_isro/pdf/advt2.pdf">Advertisement</a>' };
        },
        { maxDetailPagesPerRun: 1, resumeDeferredUrls: ['https://www.isro.gov.in/detail-2.html'] }
      )
    );
    assert.equal(fetchedTwoHop[1], 'https://www.isro.gov.in/detail-2.html');
    assert.deepEqual(resumedTwoHop.deferredDetailUrls, ['https://www.isro.gov.in/detail-1.html']);

    // 6c. End-to-end persistence & resumption via runDiscoveryPipeline + InMemoryScannerRepository
    const repo = new InMemoryScannerRepository();
    const fetchedPipelineUrls: string[] = [];
    let transientFailure = false;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedPipelineUrls.push(url);
      if (url.endsWith('/robots.txt')) return htmlResponse('User-agent: *\nDisallow:\n', 200);
      if (transientFailure) return htmlResponse('Service Unavailable', 503);
      if (url === ONGC_RECRUITMENT_LISTING_URL) return htmlResponse(ongcListingHtml, 200);
      const id = url.match(/assetEntry=(\d+)/)?.[1] ?? '0';
      return htmlResponse(detailPdfHtml(id), 200);
    };

    // Run 1: fetches d1, defers d2 & d3 into repository
    const p1 = await runDiscoveryPipeline([ongcSource], repo, {
      fetchFn: mockFetch,
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      maxDetailPagesPerRun: 1,
      now: new Date('2026-12-25T10:00:00Z'),
    });
    assert.equal(p1.runs[0].status, 'success');
    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), [d2, d3]);

    // Dry run must NOT overwrite queued deferred URLs
    await runDiscoveryPipeline([ongcSource], repo, {
      fetchFn: mockFetch,
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      maxDetailPagesPerRun: 1,
      dryRun: true,
      now: new Date('2026-12-25T10:01:00Z'),
    });
    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), [d2, d3]);

    // Transient HTTP 503 failure must preserve queued deferred URLs!
    transientFailure = true;
    const pFail = await runDiscoveryPipeline([ongcSource], repo, {
      fetchFn: mockFetch,
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      maxDetailPagesPerRun: 1,
      now: new Date('2026-12-25T10:02:00Z'),
    });
    assert.equal(pFail.runs[0].status, 'failed');
    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), [d2, d3]);

    // Run 2: recovers, resumes d2 BEFORE d1, leaves only d3 deferred
    transientFailure = false;
    fetchedPipelineUrls.length = 0;
    const p2 = await runDiscoveryPipeline([ongcSource], repo, {
      fetchFn: mockFetch,
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      maxDetailPagesPerRun: 1,
      now: new Date('2026-12-25T10:03:00Z'),
    });
    assert.equal(p2.runs[0].status, 'success');
    assert.equal(fetchedPipelineUrls.includes(d2), true, 'Expected resumed run to fetch d2 first');
    assert.equal(fetchedPipelineUrls.includes(d1), false, 'Should not re-fetch d1 before d2');
    // Round-robin queue keeps d3 ahead of d1 so every eligible detail URL gets visited without starvation
    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), [d3, d1]);

    // Run 3: fetches d3 next (completing full rotation across all 3 detail pages)
    fetchedPipelineUrls.length = 0;
    const p3 = await runDiscoveryPipeline([ongcSource], repo, {
      fetchFn: mockFetch,
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      maxDetailPagesPerRun: 1,
      now: new Date('2026-12-25T10:04:00Z'),
    });
    assert.equal(p3.runs[0].status, 'success');
    assert.equal(fetchedPipelineUrls.includes(d3), true, 'Expected Run 3 to fetch d3 next');
    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), [d1, d2]);
  });

  // 7. Partial source failure isolation
  await test('7. Partial source failure isolates broken source without aborting healthy sibling', async () => {
    const ongcSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-ongc')!;
    const pnbSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-pnb')!;
    const repo = new InMemoryScannerRepository();
    await repo.saveDeferredDetailUrls('cand-ongc', ['https://ongcindia.com/web/eng/detail?assetEntry=777&assetClassPK=778']);

    const pnbHtml = `
      <html><head><title>Careers - PNB</title></head><body>
        <h2><span id="ContentPlaceHolder1_rptGrid_Label1_0">20.07.2026</span></h2>
        <p><span id="ContentPlaceHolder1_rptGrid_lblName_0">RECRUITMENT OF SPECIALIST OFFICERS HRP 2026-27</span></p>
        <span id="ContentPlaceHolder1_rptGrid_lblPublishOn_0_0">Publish Date -: <b>20-Jul-2026 02:00 PM</b></span>
        <span id="ContentPlaceHolder1_rptGrid_lblArchiveOn_0_0">End Date -: <b>01-Mar-2027 11:55 PM</b></span>
      </body></html>
    `;
    const summary = await runDiscoveryPipeline([ongcSource, pnbSource], repo, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('ongcindia.com')) return htmlResponse('Forbidden', 403);
        if (url.endsWith('/robots.txt')) return htmlResponse('Not Found', 404);
        return htmlResponse(pnbHtml, 200);
      },
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: new Date('2026-12-25T10:00:00Z'),
    });

    assert.equal(summary.runs.find((r) => r.sourceId === 'cand-ongc')?.status, 'skipped_policy');
    assert.equal(summary.runs.find((r) => r.sourceId === 'cand-pnb')?.status, 'success');
    assert.equal(summary.newJobs >= 1, true);
    // Deferred URL queue for skipped/robots-denied ONGC remains intact!
    assert.deepEqual(await repo.listDeferredDetailUrls('cand-ongc'), [
      'https://ongcindia.com/web/eng/detail?assetEntry=777&assetClassPK=778',
    ]);

    // Health transition guard: transient 503 never recommends disabling; repeated structural failure recommends review without auto-disabling
    let h = updateSourceHealthState(null, { sourceId: 'cand-ongc', observedAt: '2026-12-25', httpStatus: 503 });
    assert.equal(h.state, 'temporarily_unavailable');
    assert.equal(h.recommendDisableForReview, false);
    for (let i = 0; i < REVIEW_DISABLE_FAILURE_THRESHOLD; i++) {
      h = updateSourceHealthState(h, { sourceId: 'cand-ongc', observedAt: '2026-12-25', httpStatus: 503 });
    }
    assert.equal(h.recommendDisableForReview, false);
    let hStruct = updateSourceHealthState(null, {
      sourceId: 'cand-ongc',
      observedAt: '2026-12-25',
      listingStructureChanged: true,
    });
    for (let i = 0; i < REVIEW_DISABLE_FAILURE_THRESHOLD; i++) {
      hStruct = updateSourceHealthState(hStruct, {
        sourceId: 'cand-ongc',
        observedAt: '2026-12-25',
        listingStructureChanged: true,
      });
    }
    assert.equal(hStruct.recommendDisableForReview, true);
    assert.equal(hStruct.active, true);
  });

  // 8. Listing-only vs full operational modes
  await test('8. PNB listing-only mode leaves PDF empty and is excluded from pdfExtractionSuccessful', () => {
    const pnb = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-pnb')!;
    assert.equal(pnb.operationalMode, 'operational_listing_only');
    assert.equal(pnb.pdfExtractable, false);
    assert.equal(cov.listingOnlyOperationalSources, 1);
    assert.deepEqual(cov.sourceIdsByMetric.listingOnlyOperationalSources, ['cand-pnb']);
    const parsed = parsePnbListingBlocks(
      `<h2><span id="ContentPlaceHolder1_rptGrid_Label1_0">20.07.2026</span></h2>
       <p><span id="ContentPlaceHolder1_rptGrid_lblName_0">RECRUITMENT OF LOCAL BANK OFFICERS 2026</span></p>`,
      PNB_RECRUITMENT_LISTING_URL
    );
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].officialPdfUrl, '');
  });

  // 9. Image-only PDF classification & OCR safeguard
  await test('9. Image-only PDF sources tracked separately; UnavailableOcrAdapter enforces manual verification', async () => {
    assert.deepEqual(cov.imageOnlyPdfSourceIds, [...LIVE_AUDIT_EVIDENCE_SETS.imageOnlyPdfSourceIds]);
    assert.equal(cov.imageOnlyPdfSourceCount, 4);
    const scanned: PdfExtractionResult = {
      status: 'scanned_or_empty',
      failureKind: 'scanned_or_empty',
      pdfQuality: 'image_only_suspected',
      text: '',
      totalPages: 4,
      pagesExtracted: 4,
      needsOcrOrManualReview: true,
    };
    const ocrAdapter = new UnavailableOcrAdapter();
    assert.equal(ocrAdapter.capabilities.available, false);
    const fallback = await resolveTextWithOcrFallback({
      sourceId: 'cand-ongc',
      pdfUrl: 'https://ongcindia.com/documents/scan.pdf',
      pdfBytes: new Uint8Array(32),
      nativeResult: scanned,
      adapter: ocrAdapter,
    });
    assert.equal(fallback.ocrUsed, false);
    assert.equal(fallback.autoVerifyAllowed, false);
    assert.equal(fallback.requiresManualVerification, true);
  });

  // 10. Advertisement-number provenance preservation
  await test('10. Advertisement-number provenance is preserved from official listing/PDF text', () => {
    const ongcSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-ongc')!;
    const extracted = extractStructuredNotice(
      {
        sourceId: 'cand-ongc',
        title: 'Engagement of Doctors on fixed term basis - Advt. No. 3/2026 (R&P)',
        officialUrl: 'https://ongcindia.com/web/eng/detail?assetEntry=85545687&assetClassPK=85545682',
        officialPdfUrl: 'https://ongcindia.com/documents/77751/2660534/advt040826.pdf',
        summaryText: 'Advt. No. 3/2026 (R&P) Engagement of Doctors on fixed term basis. Last date: 20/08/2026.',
        publicationDate: '2026-08-04',
        rawContent: 'Oil and Natural Gas Corporation Ltd. Advt. No. 3/2026 (R&P). Last date to apply: 20-08-2026.',
        extractionSource: 'permitted_html',
      },
      ongcSource,
      { extractedAt: '2026-12-25T00:00:00Z', pdfExtracted: true }
    );
    assert.match(extracted.advtNumber, /3\/2026/i);
  });

  // 11. Corrigendum-parent reconciliation (parent after corrigendum in same batch)
  await test('11. Corrigendum arriving before parent in same batch links cleanly and records extension', async () => {
    const ongcSource = PROMOTED_OPERATIONAL_SOURCES.find((p) => p.sourceId === 'cand-ongc')!;
    const repo = new InMemoryScannerRepository();
    // Put corrigendum BEFORE parent advertisement in listing HTML
    const listingHtml = `
      <html><head><title>ONGC Recruitment Notices</title></head><body><ul>
        <li class="list-group-item">
          <a href="/documents/77751/1/corr-1.pdf"><p class="list-group-title">Corrigendum to Advt. No. 9/2026 (R&amp;P) Extension of Last Date to 15/02/2027</p></a>
          <p class="list-group-subtitle text-muted">20 Dec, 2026</p>
        </li>
        <li class="list-group-item">
          <a href="/documents/77751/1/advt-9.pdf"><p class="list-group-title">Recruitment of Engineers Advt. No. 9/2026 (R&amp;P) Last date 15/01/2027</p></a>
          <p class="list-group-subtitle text-muted">10 Dec, 2026</p>
        </li>
      </ul></body></html>
    `;
    const res = await runDiscoveryPipeline([ongcSource], repo, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return htmlResponse('User-agent: *\nDisallow:\n', 200);
        return htmlResponse(listingHtml, 200);
      },
      enablePdfExtraction: false,
      enableGeminiExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: new Date('2026-12-25T10:00:00Z'),
    });
    assert.equal(res.runs[0].status, 'success');
    assert.equal(res.newJobs, 1, 'Parent should be created once; corrigendum should reconcile to parent');
    assert.equal(res.amendmentRecords.length >= 1, true);
  });

  // 12. Robots-denied handling
  await test('12. Robots parser enforces Disallow / and Disallow /head/ cleanly', () => {
    assert.equal(isPathAllowedByRobots('/careers', parseRobotsTxt('User-agent: *\nDisallow: /\n')), false);
    assert.equal(
      isPathAllowedByRobots('/head/engine/json/JSONcareer.php', parseRobotsTxt('User-agent: *\nDisallow: /head/\n')),
      false
    );
    assert.equal(
      isPathAllowedByRobots('/en/careers', parseRobotsTxt('User-agent: *\nDisallow: /head/\n')),
      true
    );
  });

  // 13. Exact-host, S3WaaS tenant locks & redirect rejections
  await test('13. Exact-host allowlists, S3WaaS tenant prefix locks, and cross-host redirects fail closed', async () => {
    assert.equal(
      isAllowedSciS3WaasPdfUrl(`https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/10/a.pdf`),
      true
    );
    assert.equal(
      isAllowedSciS3WaasPdfUrl(`https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/a.pdf`),
      false
    );
    assert.equal(
      isAllowedKvsS3WaasPdfUrl(`https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/a.pdf`),
      true
    );
    assert.equal(
      isAllowedKvsS3WaasPdfUrl(`https://cdnbbsr.s3waas.gov.in${SCI_S3WAAS_TENANT_PREFIX}uploads/2026/10/a.pdf`),
      false
    );
    assert.equal(
      isAllowedOfficialUrl('https://evil.barc.gov.in/x.pdf', getApprovedHostnamesForSource('cand-barc')),
      false
    );
    const blocked = await fetchAndExtractOfficialPdf(
      'https://ongcindia.com/documents/x.pdf',
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/y.pdf' } }),
      { allowedHostnames: getApprovedHostnamesForSource('cand-ongc') }
    );
    assert.equal(blocked.status, 'blocked_domain');
  });

  // 14. Zero automatic publishing everywhere
  await test('14. autoPublishAllowed=false on all 36 originals, 4 promoted, KVS override, and 18 unpromoted', () => {
    assert.equal(cov.autoPublishEnabledSources, 0);
    for (const r of getAllSourceIntelligence()) {
      assert.equal(r.autoPublishAllowed, false, `${r.sourceId} must keep autoPublishAllowed=false`);
    }
    for (const p of PROMOTED_OPERATIONAL_SOURCES) {
      assert.equal(p.autoPublishAllowed, false, `${p.sourceId} must keep autoPublishAllowed=false`);
    }
    for (const c of CANDIDATE_ADDITIONAL_SOURCES) {
      assert.equal(c.autoPublishAllowed, false, `${c.candidateId} must keep autoPublishAllowed=false`);
    }
    assert.equal(matrix.every((m) => m.autoPublishAllowed === false), true);
  });

  // 15. Zero accidental scheduler activation
  await test('15. schedulerActive=false across summary, matrix, promoted sources, and KVS override', () => {
    assert.equal(cov.schedulerActive, false);
    assert.equal(majorSummary.schedulerActive, false);
    assert.equal(majorSummary.automationPlan.schedulerActive, false);
    assert.equal(KVS_OPERATIONAL_OVERRIDE.scheduleMetadata.schedulerActive, false);
    assert.equal(PROMOTED_OPERATIONAL_SOURCES.every((p) => p.scheduleMetadata.schedulerActive === false), true);
    assert.equal(matrix.every((m) => m.scheduleMetadata.schedulerActive === false), true);
  });

  console.log(`\nFINAL_AUDIT_COVERAGE=${JSON.stringify(cov)}`);
  console.log(`\nFINAL_AUDIT_HEALTH_BY_STATE=${JSON.stringify(majorSummary.byHealthState)}`);
  console.log(`\nALL MAJOR PHASE 4.12 FINAL AUDIT TESTS PASSED: ${passed}/15`);
}

main().catch((err) => {
  console.error('FINAL AUDIT TEST FAILED:', err);
  process.exit(1);
});
