/**
 * Major Phase 4.12 — Remaining-Source Investigation Regression Suite
 *
 * Strictly offline (zero live HTTP calls, zero Firestore writes, zero notifications).
 * Tests all 10 required invariants for the 8 remaining unresolved sources:
 *   src-rrb, cand-dae-npc, cand-rrc-central,
 *   src-emp-news, src-mpsc, src-aiims, cand-hal, cand-ssc-nr
 */

import assert from 'node:assert/strict';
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
import { fetchAndExtractOfficialPdf } from '../server/scanner/pdfExtractor';
import { getApprovedHostnamesForSource } from '../server/scanner/scannerConfig';
import {
  MAJOR_412_SOURCE_AUDIT,
  buildCombinedCoverageAuditSummary,
} from '../server/scanner/sourceCoverageAudit';
import {
  classifyUnknownSourceCandidate,
  detectDuplicateSources,
  getAllSourceIntelligence,
  getSourceIntelligenceById,
} from '../server/scanner/sourceIntelligence';
import { getExpandedOperationalScanSources } from '../server/scanner/sourceRegistry';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main() {
  const cov = buildCombinedCoverageAuditSummary();
  const byCandId = new Map(CANDIDATE_ADDITIONAL_SOURCES.map((c) => [c.candidateId, c]));
  const expandedIds = new Set(getExpandedOperationalScanSources().map((s) => s.sourceId));

  // 1. Official-domain ownership evidence is required before promotion
  await test('1. Unverified or non-allowlisted domains fail closed and cannot be promoted without evidence', () => {
    const unknown = classifyUnknownSourceCandidate({
      url: 'https://fake-govt-jobs.example.com/recruitments',
      evidenceVerified: true,
    });
    assert.equal(unknown.classification, 'official_identity_unconfirmed');
    assert.equal(unknown.allowAutomatedDiscovery, false);
    assert.equal(unknown.autoPublishAllowed, false);

    // Every promoted source must explicitly declare officialIdentityVerified=true and robots/PDF evidence
    for (const p of PROMOTED_OPERATIONAL_SOURCES) {
      assert.equal(p.officialIdentityVerified, true);
      assert.ok(p.robotsEvidence.length > 0);
      assert.ok(p.pdfEvidence.length > 0);
    }
  });

  // 2. Unverified RRC Central ownership remains unverified
  await test('2. cand-rrc-central (rrccr.com) remains candidate_unverified and outside operational registry', () => {
    const rrc = byCandId.get('cand-rrc-central')!;
    assert.equal(rrc.verificationStatus, 'candidate_unverified');
    assert.equal(rrc.wave2Outcome, 'identity_unverified');
    assert.equal(rrc.allowAutomatedDiscovery, false);
    assert.equal(rrc.autoPublishAllowed, false);
    assert.equal(expandedIds.has('cand-rrc-central'), false);
    assert.equal(cov.sourceIdsByMetric.officialIdentitiesVerified.includes('cand-rrc-central'), false);
    assert.equal(cov.topLevelStateBySourceId['cand-rrc-central'], 'manual_review_required');
  });

  // 3. RRB replacement URLs cannot be accepted without authoritative reachable evidence
  await test('3. src-rrb keeps listing_changed and unverified replacement host rrb.indianrailways.gov.in is NOT allowlisted', () => {
    const rrb = getSourceIntelligenceById('src-rrb')!;
    assert.equal(rrb.allowAutomatedDiscovery, false);
    assert.equal(rrb.autoPublishAllowed, false);
    assert.equal(cov.topLevelStateBySourceId['src-rrb'], 'listing_changed');

    const rrbHosts = getApprovedHostnamesForSource('src-rrb');
    assert.equal(isAllowedOfficialUrl('https://rrb.indianrailways.gov.in/', rrbHosts), false);
    assert.equal(isAllowedOfficialUrl('https://rrbcdg.gov.in/', rrbHosts), false);
    assert.equal(MAJOR_412_SOURCE_AUDIT['src-rrb']?.probe.listingHttpStatus, 404);
  });

  // 4. NPCIL and DAE records do not create duplicate source origins
  await test('4. cand-dae-npc remains unpromoted in listing_changed with zero duplicate DAE/NPCIL/BARC origins', () => {
    const npcil = byCandId.get('cand-dae-npc')!;
    assert.equal(npcil.wave2Outcome, 'listing_changed');
    assert.equal(npcil.allowAutomatedDiscovery, false);
    assert.equal(expandedIds.has('cand-dae-npc'), false);
    assert.equal(cov.topLevelStateBySourceId['cand-dae-npc'], 'listing_changed');

    // No duplicate website/listing URLs across candidates or between originals + promoted
    const candSummary = getCandidateSourcesSummary();
    assert.equal(candSummary.duplicateFindingsCount, 0);
    const allExpandedDups = detectDuplicateSources(
      getExpandedOperationalScanSources().map((s) => ({
        sourceId: s.sourceId,
        officialWebsite: s.officialWebsite,
        officialRecruitmentPage: s.officialRecruitmentPage,
      }))
    );
    assert.equal(allExpandedDups.length, 0);

    // Unverified npcilcareers.co.in is NOT in any operational host allowlist
    assert.equal(
      isAllowedOfficialUrl('https://www.npcilcareers.co.in/', getApprovedHostnamesForSource('cand-barc')),
      false
    );
  });

  // 5. SPA portals are not classified as parsed merely because their homepage returns HTTP 200
  await test('5. Client-rendered/SPA portals (emp-news, mpsc, aiims, hal, ssc-nr) stay manual_review_required and NOT parsed', () => {
    const spaAndUnstructured = ['src-emp-news', 'src-mpsc', 'src-aiims', 'cand-hal', 'cand-ssc-nr'];
    for (const id of spaAndUnstructured) {
      assert.equal(cov.topLevelStateBySourceId[id], 'manual_review_required', `${id} must stay manual_review_required`);
      assert.equal(cov.sourceIdsByMetric.listingsSuccessfullyParsed.includes(id), false, `${id} must NOT be counted as parsed`);
      assert.equal(cov.sourceIdsByMetric.operationalSources.includes(id), false, `${id} must NOT be operational`);
    }
    assert.equal(MAJOR_412_SOURCE_AUDIT['src-emp-news'].probe.renderingMode, 'spa_js_shell');
    assert.equal(MAJOR_412_SOURCE_AUDIT['src-mpsc'].probe.renderingMode, 'spa_js_shell');
    assert.equal(MAJOR_412_SOURCE_AUDIT['src-aiims'].probe.renderingMode, 'spa_js_shell');
  });

  // 6. Robots-denied sources remain blocked (including MPSC /web/api/)
  await test('6. MPSC Disallow /web/api/ and all robots-denied sources remain fail-closed', () => {
    const mpscRobots = parseRobotsTxt('User-agent: *\nDisallow: /mpscadmin/\nDisallow: /web/api/\nAllow: /\n');
    assert.equal(isPathAllowedByRobots('/web/api/notices', mpscRobots), false);
    assert.equal(isPathAllowedByRobots('/mpscadmin/', mpscRobots), false);
    assert.equal(isPathAllowedByRobots('/adv_notification', mpscRobots), true);

    assert.equal(cov.robotsDeniedCount, 9);
    assert.deepEqual(cov.runtimePausedSources, ['src-keralapsc']);
    assert.equal(cov.allRobotsDeniedObservedCount, 10);
    for (const id of cov.sourceIdsByMetric.allRobotsDeniedObservedSources) {
      assert.equal(cov.sourceIdsByMetric.operationalSources.includes(id), false, `${id} must NOT be operational`);
    }
  });

  // 7. CAPTCHA and WAF restrictions remain fail-closed
  await test('7. CAPTCHA and WAF-restricted portals stay access_restricted with automated discovery disabled', () => {
    const expectedRestricted = ['src-army', 'src-icar', 'cand-iocl', 'cand-gail', 'cand-sebi'];
    assert.deepEqual([...cov.sourceIdsByMetric.accessRestrictedSources].sort(), [...expectedRestricted].sort());
    for (const id of expectedRestricted) {
      assert.equal(cov.topLevelStateBySourceId[id], 'access_restricted');
      assert.equal(cov.sourceIdsByMetric.operationalSources.includes(id), false);
    }
  });

  // 8. Unknown PDF hosts remain rejected (e.g., DAE S3WaaS host on BARC/RRB/unknown source)
  await test('8. Unknown or cross-source PDF hosts are rejected by exact per-source allowlists', async () => {
    const daePdf = 'https://cdnbbsr.s3waas.gov.in/s35b8e4fd39d9786228649a8a8bec4e008/uploads/2026/12/202612041361710817.pdf';
    const barcHosts = getApprovedHostnamesForSource('cand-barc');
    assert.equal(isAllowedOfficialUrl(daePdf, barcHosts), false);
    const blocked = await fetchAndExtractOfficialPdf(
      daePdf,
      async () => new Response('fake', { status: 200, headers: { 'content-type': 'application/pdf' } }),
      { allowedHostnames: barcHosts }
    );
    assert.equal(blocked.status, 'blocked_domain');
  });

  // 9. No source becomes auto-publish eligible and scheduler stays off
  await test('9. autoPublishAllowed=false and schedulerActive=false across all 58 origins', () => {
    assert.equal(cov.autoPublishEnabledSources, 0);
    assert.equal(cov.schedulerActive, false);
    assert.equal(getAllSourceIntelligence().every((r) => r.autoPublishAllowed === false), true);
    assert.equal(PROMOTED_OPERATIONAL_SOURCES.every((p) => p.autoPublishAllowed === false && p.scheduleMetadata.schedulerActive === false), true);
    assert.equal(CANDIDATE_ADDITIONAL_SOURCES.every((c) => c.autoPublishAllowed === false), true);
  });

  // 10. Existing 58-origin reconciliation remains strictly unchanged and mutually exclusive
  await test('10. 58-origin reconciliation remains unchanged, mutually exclusive, and zero-overlap', () => {
    assert.equal(cov.totalOriginalRegisteredSources, 36);
    assert.equal(cov.totalCandidateOriginRecords, 22);
    assert.equal(cov.promotedCandidateCount, 4);
    assert.equal(cov.unpromotedCandidateCount, 18);
    assert.equal(cov.configuredSourceCount, 40);
    assert.equal(cov.totalUniqueOriginRecords, 58);
    assert.equal(Object.keys(cov.topLevelStateBySourceId).length, 58);
    assert.equal(
      Object.values(cov.topLevelCounts).reduce((a, b) => a + b, 0),
      58
    );
    assert.equal(cov.officialIdentitiesVerified, 19);
    assert.equal(cov.operationalAutomatedDiscoverySources, 9);
    assert.equal(cov.listingOnlyOperationalSources, 1);
    assert.equal(cov.operationalSourceCount, 10);
    assert.equal(cov.runtimePausedSources.length, 1);
  });

  console.log(`\nALL MAJOR PHASE 4.12 REMAINING-SOURCES TESTS PASSED: ${passed}/10`);
}

main().catch((err) => {
  console.error('REMAINING SOURCES TEST FAILED:', err);
  process.exit(1);
});
