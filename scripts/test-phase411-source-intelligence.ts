/**
 * Detailed Phase 4.11 Regression Suite — Official Source Intelligence
 *
 * Strictly offline (zero live HTTP calls, zero Firestore writes, zero notifications).
 * Verifies all 14 required source intelligence invariants while confirming
 * compliance, Phase 4.10 PDF quality, eligibility, and job validation stay intact.
 */

import assert from 'node:assert/strict';
import { isAllowedOfficialUrl } from '../server/scanner/compliance';
import { extractTextFromPdfBytes } from '../server/scanner/pdfExtractor';
import {
  VERIFIED_DEFAULT_FEED_URLS,
  getApprovedHostnamesForSource,
} from '../server/scanner/scannerConfig';
import {
  canSourceRunAutomatedDiscovery,
  classifyUnknownSourceCandidate,
  detectDuplicateSources,
  getAllSourceIntelligence,
  getSourceIntelligenceById,
  getSourceIntelligenceSummary,
  validateSourceIntelligenceEntry,
} from '../server/scanner/sourceRegistry';
import { verifyCandidateEvidence } from '../server/scanner/verifier';
import { createEmptyProfile } from '../src/data/indianStates';
import { evaluateEligibility } from '../src/utils/eligibility';
import { createEmptyJobDraft, validateJobForm } from '../src/utils/jobValidation';

const FIXED_NOW = new Date('2026-12-24T05:00:00.000Z');

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main() {
  const catalogue = getAllSourceIntelligence();
  const summary = getSourceIntelligenceSummary(catalogue);

  // 1. Stable and unique source IDs
  await test('1. All source IDs are stable, well-formed, and unique', () => {
    assert.ok(catalogue.length >= 36);
    const seen = new Set<string>();
    for (const entry of catalogue) {
      assert.match(entry.sourceId, /^src-[a-z0-9-]+$/);
      assert.equal(seen.has(entry.sourceId), false, `Duplicate sourceId: ${entry.sourceId}`);
      seen.add(entry.sourceId);
    }
    assert.equal(summary.total, catalogue.length);
  });

  // 2. Duplicate official source detection
  await test('2. Clean catalogue has zero duplicates and detector catches synthetic duplicates', () => {
    assert.deepEqual(detectDuplicateSources(catalogue), []);

    const dups = detectDuplicateSources([
      {
        sourceId: 'src-upsc',
        officialWebsiteUrl: 'https://upsc.gov.in',
        recruitmentListingUrl: 'https://www.upsc.gov.in/active-examinations/',
      },
      {
        sourceId: 'src-upsc',
        officialWebsiteUrl: 'https://www.upsc.gov.in/',
        recruitmentListingUrl: 'https://upsc.gov.in/active-examinations',
      },
    ]);
    assert.equal(dups.some((d) => d.kind === 'duplicate_source_id'), true);
    assert.equal(dups.some((d) => d.kind === 'duplicate_website_url'), true);
    assert.equal(dups.some((d) => d.kind === 'duplicate_recruitment_url'), true);
  });

  // 3. Invalid and malformed URLs
  await test('3. Rejects malformed, non-http(s), and unapproved source URLs', () => {
    const malformed = classifyUnknownSourceCandidate({ url: 'not-a-valid-url' });
    assert.equal(malformed.classification, 'official_identity_unconfirmed');
    assert.equal(malformed.allowAutomatedDiscovery, false);
    assert.equal(malformed.autoPublishAllowed, false);

    const jsScheme = classifyUnknownSourceCandidate({ url: 'javascript:alert(1)' });
    assert.equal(jsScheme.classification, 'official_identity_unconfirmed');

    const base = getSourceIntelligenceById('src-upsc')!;
    const badEntry = validateSourceIntelligenceEntry({
      ...base,
      officialWebsiteUrl: 'https://evil-example.com',
    });
    assert.equal(badEntry.valid, false);
    assert.ok(badEntry.errors.some((e) => /not allowed by its exact hostname/i.test(e)));
  });

  // 4. Official-domain evidence requirements
  await test('4. Every catalogue entry passes schema validation and verified_official requires dated evidence', () => {
    for (const entry of catalogue) {
      const res = validateSourceIntelligenceEntry(entry);
      assert.equal(res.valid, true, `Entry ${entry.sourceId} failed validation: ${res.errors.join('; ')}`);
    }

    const base = getSourceIntelligenceById('src-upsc')!;
    const undated = validateSourceIntelligenceEntry({
      ...base,
      evidenceRetrievedAt: '',
    });
    assert.equal(undated.valid, false);
    assert.ok(undated.errors.some((e) => /without dated evidence/i.test(e)));
  });

  // 5. Unknown / third-party source classification
  await test('5. Unknown, Telegram, and third-party job sites fail closed as official_identity_unconfirmed', () => {
    for (const url of [
      'https://t.me/sarkari_jobs_updates',
      'https://www.random-gov-jobs.com/latest',
      'https://fake.upsc.gov.in/jobs',
      'https://unregistered-portal.gov.in/careers',
    ]) {
      const res = classifyUnknownSourceCandidate({ url, evidenceVerified: true });
      assert.equal(res.classification, 'official_identity_unconfirmed', `Failed for ${url}`);
      assert.equal(res.allowAutomatedDiscovery, false);
      assert.equal(res.autoPublishAllowed, false);
    }
  });

  // 6. Missing evidence handling
  await test('6. Missing evidence defaults to manual_review_required and never allows automated discovery', () => {
    const res = classifyUnknownSourceCandidate({
      sourceId: 'src-ssc',
      url: 'https://ssc.gov.in/home/notice-board',
      evidenceVerified: false,
    });
    assert.equal(res.classification, 'manual_review_required');
    assert.equal(res.allowAutomatedDiscovery, false);
    assert.equal(res.autoPublishAllowed, false);

    const spa = classifyUnknownSourceCandidate({
      sourceId: 'src-ssc',
      url: 'https://ssc.gov.in/home/notice-board',
      isSpaOrUnsupportedFormat: true,
    });
    assert.equal(spa.classification, 'unsupported_format');
    assert.equal(spa.allowAutomatedDiscovery, false);
  });

  // 7. Feed and adapter capability consistency
  await test('7. Feed and adapter capability metadata remain consistent across all 36 sources', () => {
    const upsc = getSourceIntelligenceById('src-upsc')!;
    assert.equal(upsc.adapterId, 'upsc-hybrid-rss-html');
    assert.equal(upsc.hasSpecializedAdapter, true);
    assert.equal(upsc.feedUrl, VERIFIED_DEFAULT_FEED_URLS['src-upsc']);

    for (const entry of catalogue) {
      if (entry.classification === 'verified_official') {
        assert.equal(entry.adapterSupported, true, `${entry.sourceId} must have supported adapter`);
      }
      if (entry.allowAutomatedDiscovery) {
        assert.equal(entry.active, true);
        assert.equal(entry.classification, 'verified_official');
      }
    }
    assert.equal(summary.byClassification.verified_official, 8);
    assert.equal(summary.automatedDiscoveryEligibleCount, 6);
    assert.equal(summary.specializedAdapterCount, 10);

    // Official identity and crawling permission are independent:
    // src-upsc (latest robots 403) and src-indiapost (extra PDF host 503) remain verified_official
    // yet fail closed for automated discovery.
    assert.equal(upsc.officialIdentityVerified, true);
    assert.equal(upsc.allowAutomatedDiscovery, false);
    assert.equal(canSourceRunAutomatedDiscovery('src-upsc').allowed, false);

    const indiaPost = getSourceIntelligenceById('src-indiapost')!;
    assert.equal(indiaPost.officialIdentityVerified, true);
    assert.equal(indiaPost.pathPermissions.pdfPathAllowed, false);
    assert.equal(indiaPost.allowAutomatedDiscovery, false);
    assert.equal(canSourceRunAutomatedDiscovery('src-indiapost').allowed, false);

    // Verify exact count reconciliation (active 35 + inactive 1 = 36 total)
    const activeCount = catalogue.filter((s) => s.active).length;
    const inactiveCount = catalogue.filter((s) => !s.active).length;
    assert.equal(activeCount, 35);
    assert.equal(inactiveCount, 1);
    const classSum = Object.values(summary.byClassification).reduce((a, b) => a + b, 0);
    const jurSum = Object.values(summary.byJurisdiction).reduce((a, b) => a + b, 0);
    const robotsSum = Object.values(summary.byRobotsStatus).reduce((a, b) => a + b, 0);
    assert.equal(classSum, 36);
    assert.equal(jurSum, 36);
    assert.equal(robotsSum, 36);
  });

  // 8. Restricted-source handling
  await test('8. Restricted, pending, and inactive sources (RBI 418, ICAR 403, Army CAPTCHA, RRB 404, TGPSC 403, S3WaaS) fail closed', () => {
    for (const restrictedId of ['src-rbi', 'src-icar', 'src-army']) {
      const entry = getSourceIntelligenceById(restrictedId)!;
      assert.equal(entry.classification, 'official_access_restricted');
      assert.equal(entry.allowAutomatedDiscovery, false);
      assert.equal(canSourceRunAutomatedDiscovery(restrictedId).allowed, false);
    }
    const rrb = getSourceIntelligenceById('src-rrb')!;
    assert.equal(rrb.classification, 'manual_review_required');
    assert.equal(rrb.officialIdentityVerified, true);
    assert.equal(canSourceRunAutomatedDiscovery('src-rrb').allowed, false);

    const tgpsc = getSourceIntelligenceById('src-tspsc')!;
    assert.equal(tgpsc.classification, 'manual_review_required');
    assert.equal(tgpsc.officialIdentityVerified, true);
    assert.equal(tgpsc.robotsStatus, 'blocked_403');
    assert.equal(canSourceRunAutomatedDiscovery('src-tspsc').allowed, false);

    const s3waas = getSourceIntelligenceById('src-s3waas')!;
    assert.equal(s3waas.classification, 'inactive_or_unavailable');
    assert.equal(canSourceRunAutomatedDiscovery('src-s3waas').allowed, false);

    assert.equal(canSourceRunAutomatedDiscovery('src-unknown-id').allowed, false);
  });

  // 9. robots.txt restriction preservation
  await test('9. robots.txt 403/418/5xx/timeout never authorize automated discovery', () => {
    const base = getSourceIntelligenceById('src-upsc')!;
    for (const badRobots of ['blocked_403', 'blocked_418', 'server_error_5xx', 'timeout_or_error'] as const) {
      const res = validateSourceIntelligenceEntry({
        ...base,
        robotsStatus: badRobots,
        allowAutomatedDiscovery: true,
      });
      assert.equal(res.valid, false, `Expected failure for robotsStatus=${badRobots}`);
    }
    const restricted = classifyUnknownSourceCandidate({
      sourceId: 'src-upsc',
      url: 'https://www.upsc.gov.in/active-examinations/',
      robotsStatus: 'blocked_403',
    });
    assert.equal(restricted.classification, 'official_access_restricted');
    assert.equal(restricted.allowAutomatedDiscovery, false);
  });

  // 10. Redirect and hostname restrictions remain enforced
  await test('10. Exact-host per-source allowlist blocks wildcards, arbitrary .gov.in, and private IPs', () => {
    const upscHosts = getApprovedHostnamesForSource('src-upsc');
    assert.equal(isAllowedOfficialUrl('https://www.upsc.gov.in/active-examinations/', upscHosts), true);
    assert.equal(isAllowedOfficialUrl('https://evil.upsc.gov.in/active-examinations/', upscHosts), false);
    assert.equal(isAllowedOfficialUrl('https://www.isro.gov.in/Careers.html', upscHosts), false);
    assert.equal(isAllowedOfficialUrl('http://127.0.0.1/admin', upscHosts), false);
    assert.equal(isAllowedOfficialUrl('http://169.254.169.254/latest/meta-data/', upscHosts), false);
    assert.equal(getApprovedHostnamesForSource('src-nonexistent').size, 0);
  });

  // 11. No fabricated feed/API endpoints
  await test('11. Zero fabricated feeds or public API endpoints exist in source intelligence', () => {
    assert.equal(summary.verifiedFeedCount, 2);
    assert.equal(summary.verifiedPublicApiCount, 0);
    for (const entry of catalogue) {
      if (entry.feedUrl) {
        assert.equal(entry.feedUrl, VERIFIED_DEFAULT_FEED_URLS[entry.sourceId]);
        assert.equal(isAllowedOfficialUrl(entry.feedUrl, new Set(entry.requiredHostnames)), true);
      }
      assert.equal(entry.publicApiUrl, undefined);
    }
    const base = getSourceIntelligenceById('src-isro')!;
    const fabricatedFeed = validateSourceIntelligenceEntry({
      ...base,
      feedUrl: 'https://www.isro.gov.in/fake-rss.xml',
    });
    assert.equal(fabricatedFeed.valid, false);
  });

  // 12. No automatic publication from source metadata alone
  await test('12. Source intelligence never grants automatic publication of unverified notices', () => {
    for (const entry of catalogue) {
      assert.equal(entry.autoPublishAllowed, false, `${entry.sourceId} must keep autoPublishAllowed=false`);
    }
    const base = getSourceIntelligenceById('src-upsc')!;
    const badAutoPub = validateSourceIntelligenceEntry({
      ...base,
      autoPublishAllowed: true as unknown as false,
    });
    assert.equal(badAutoPub.valid, false);

    // Even from a verified_official source, an incomplete notice MUST stay Pending Verification
    const decision = verifyCandidateEvidence(
      {
        sourceId: 'src-upsc',
        advtNumber: '',
        title: 'Union Public Service Commission',
        officialUrl: 'https://www.upsc.gov.in/active-examinations/',
        officialPdfUrl: '',
        contentHash: 'incomplete-hash',
        isCorrigendum: false,
        noticeKind: 'new_notification',
        verificationStatus: 'Pending Verification',
        extractedJob: {},
        evidence: {},
        uncertainFields: ['advtNumber', 'applicationEndDate'],
        usedAiExtraction: false,
      },
      {
        sourceId: 'src-upsc',
        organizationName: base.organizationName,
        shortCode: base.shortCode,
        officialWebsite: base.officialWebsiteUrl,
        officialRecruitmentPage: base.recruitmentListingUrl,
        collectionMethod: base.collectionMethod,
        active: true,
      },
      FIXED_NOW
    );
    assert.equal(decision.verificationStatus, 'Pending Verification');
    assert.equal(decision.isPublished, false);
  });

  // 13. Existing Phase 4.10 PDF quality behavior remains intact
  await test('13. Phase 4.10 PDF quality states remain intact', async () => {
    const empty = await extractTextFromPdfBytes(new Uint8Array(0));
    assert.equal(empty.pdfQuality, 'empty_body');
    const notPdf = await extractTextFromPdfBytes(Buffer.from('<html>error</html>'));
    assert.equal(notPdf.pdfQuality, 'not_pdf');
    const big = new Uint8Array(256);
    big.set(Buffer.from('%PDF-1.7'));
    const tooLarge = await extractTextFromPdfBytes(big, { maxResponseBytes: 64 });
    assert.equal(tooLarge.pdfQuality, 'too_large');
  });

  // 14. Existing eligibility and job validation behavior remains intact
  await test('14. Eligibility engine and job validation remain intact', () => {
    const profile = createEmptyProfile();
    const job = {
      ...createEmptyJobDraft(),
      id: 'job-check',
      title: 'Test Verified Job',
      organization: 'Union Public Service Commission',
      shortOrg: 'UPSC',
      level: 'Central' as const,
      recruitmentCategory: 'UPSC' as const,
      advtNumber: '15/2026',
      minEducation: 'Graduate' as const,
      allowedStreams: ['Any' as const],
      minAge: 21,
      maxAgeGeneral: 32,
      eligibleStates: 'All India' as const,
      applicationStartDate: '2026-12-10',
      applicationEndDate: '2027-01-01',
      vacancies: 10,
      payScale: 'Level 10',
      officialUrl: 'https://www.upsc.gov.in/active-examinations/',
      officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/AdvtNo-15-2026-Engl-111226.pdf',
      verificationStatus: 'Verified Official Notification' as const,
      recruitmentStatus: 'Active' as const,
      isPublished: true,
    };
    const res = evaluateEligibility(profile, job);
    assert.equal(res.status, 'manual_verification');

    const badValidation = validateJobForm({
      ...job,
      officialPdfUrl: '',
    });
    assert.equal(Object.keys(badValidation).length > 0, true);
  });

  console.log(`\nSOURCE_INTELLIGENCE_SUMMARY=${JSON.stringify(summary)}`);
  console.log(`ALL PHASE 4.11 TESTS PASSED: ${passed}/14`);
}

main().catch((err) => {
  console.error('PHASE 4.11 TEST FAILED:', err);
  process.exit(1);
});
