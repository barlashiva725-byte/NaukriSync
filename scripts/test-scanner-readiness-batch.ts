/**
 * Offline Regression Suite — Scanner-Readiness Batch
 *
 * Covers:
 *   1. feedParser: hex numeric entities, real calendar-date validation, Liferay .pdf/<uuid> RSS links, host safety.
 *   2. genericFeedAdapter: Official API empty-list layout drift detection, warnOnEmptyList override, invalid JSON.
 *   3. verifier: non-official URL rejection before cancellation/expired early returns, invalid/pre-start revised deadlines,
 *      exact same-source advtNumber & recruitmentCycleId dedup before fuzzy similarity short-circuit, distinct ID protection.
 *   4. sourceHealth: single transient error safety, 5x non-transient review threshold, healthy/no_new_recruitment recovery,
 *      policy-skipped manual sources.
 *   5. End-to-end offline pipeline recovery & idempotency.
 */

import assert from 'node:assert/strict';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import type { JobNotification } from '../src/types';
import { parseOfficialHtmlNotices, parseRssOrAtomFeed } from '../server/scanner/feedParser';
import { createGenericFeedAdapter } from '../server/scanner/adapters/genericFeedAdapter';
import type { AdapterExecutionContext } from '../server/scanner/adapters/types';
import {
  reconcileCandidateWithExisting,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';
import {
  REVIEW_DISABLE_FAILURE_THRESHOLD,
  updateSourceHealthState,
  type SourceHealthSnapshot,
} from '../server/scanner/sourceHealth';
import {
  InMemoryScannerRepository,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import type { ExtractedNoticeCandidate, ScanSourceRecord } from '../server/scanner/scannerConfig';

const FIXED_NOW = new Date('2026-12-22T12:30:00.000Z'); // 2026-12-22 18:00 IST

const TEST_SOURCE_ISRO: ScanSourceRecord = {
  sourceId: 'src-isro',
  organizationName: 'Indian Space Research Organisation',
  shortCode: 'ISRO',
  officialWebsite: 'https://www.isro.gov.in',
  officialRecruitmentPage: 'https://www.isro.gov.in/Careers.html',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const TEST_SOURCE_API: ScanSourceRecord = {
  sourceId: 'src-ssc',
  organizationName: 'Staff Selection Commission',
  shortCode: 'SSC',
  officialWebsite: 'https://ssc.gov.in',
  officialRecruitmentPage: 'https://ssc.gov.in/api/notices',
  feedUrl: 'https://ssc.gov.in/api/notices',
  collectionMethod: 'Official API',
  active: true,
};

const TEST_SOURCE_IBPS: ScanSourceRecord = {
  sourceId: 'src-ibps',
  organizationName: 'Institute of Banking Personnel Selection',
  shortCode: 'IBPS',
  officialWebsite: 'https://www.ibps.in',
  officialRecruitmentPage: 'https://www.ibps.in/index.php/crp-updates/',
  collectionMethod: 'Permitted HTML',
  active: true,
};

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

function makeCandidate(overrides: Partial<ExtractedNoticeCandidate>): ExtractedNoticeCandidate {
  return {
    sourceId: 'src-isro',
    title: 'Recruitment of Scientist Engineer SC 2026',
    advtNumber: 'ICRB/02/2026',
    officialUrl: 'https://www.isro.gov.in/Careers.html',
    officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_02_2026.pdf',
    publicationDate: '2026-12-20',
    noticeKind: 'new_notification',
    isCorrigendum: false,
    verificationStatus: 'Pending Verification',
    contentHash: 'hash-' + Math.random().toString(36).slice(2),
    usedAiExtraction: false,
    uncertainFields: [],
    evidence: {
      title: {
        fieldName: 'title',
        value: 'Recruitment of Scientist Engineer SC 2026',
        snippet: 'Recruitment of Scientist Engineer SC 2026',
        sourceUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_02_2026.pdf',
        extractionMethod: 'deterministic_rule',
        confidence: 'high',
      },
      officialPdfUrl: {
        fieldName: 'officialPdfUrl',
        value: 'https://www.isro.gov.in/media_isro/pdf/icrb_02_2026.pdf',
        snippet: 'Official PDF',
        sourceUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_02_2026.pdf',
        extractionMethod: 'deterministic_rule',
        confidence: 'high',
      },
    },
    extractedJob: {
      organization: 'Indian Space Research Organisation',
      shortOrg: 'ISRO',
      applicationStartDate: '2026-12-10',
      applicationEndDate: '2027-01-20',
      vacancies: 50,
    },
    ...overrides,
  };
}

function makeParentJob(overrides: Partial<JobNotification> = {}): JobNotification {
  return {
    ...createEmptyJobDraft(),
    id: 'isro-parent-1',
    sourceId: 'src-isro',
    organization: 'Indian Space Research Organisation',
    shortOrg: 'ISRO',
    title: 'Initial Draft Advertisement — Scientist Engineer SC',
    advtNumber: 'ICRB/02/2026',
    officialUrl: 'https://www.isro.gov.in/careers/draft-02',
    officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/draft_02.pdf',
    lastVerifiedDate: '2026-12-15',
    applicationStartDate: '2026-12-10',
    applicationEndDate: '2027-01-10',
    vacancies: 50,
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    ...overrides,
  };
}

function makeApiContext(
  allowedHostnames: ReadonlySet<string>,
  responseBody: string,
  status = 200
): AdapterExecutionContext {
  return {
    allowedHostnames,
    maxDetailPagesPerRun: 5,
    maxNoticesPerSource: 20,
    prepareRequest: async () => ({ allowed: true, crawlDelayMs: null }),
    fetchText: async (url) => ({
      status,
      url,
      contentType: 'application/json',
      body: responseBody,
      blockedReason: null,
    }),
  };
}

async function run() {
  console.log('\n=== Offline Scanner-Readiness Batch Tests ===\n');

  // --- 1. feedParser ---
  await test('1.1 feedParser decodes hex numeric HTML entities safely (including en-dash, &, apostrophe, out-of-range)', () => {
    const allowed = new Set(['www.isro.gov.in']);
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item>
        <title>Scientist&#x2013;SC &#x26; Engineer&#x27;s Post &#x99999999;</title>
        <link>https://www.isro.gov.in/notice?a=1&#x26;b=2</link>
        <pubDate>2026-12-20</pubDate>
        <description>Official recruitment notice &#x2013; apply online.</description>
      </item>
    </channel></rss>`;
    const items = parseRssOrAtomFeed(xml, 'src-isro', 'https://www.isro.gov.in/', allowed);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, "Scientist–SC & Engineer's Post");
    assert.equal(items[0].officialUrl, 'https://www.isro.gov.in/notice?a=1&b=2');
    assert.ok(items[0].summaryText?.includes('–'));
  });

  await test('1.2 feedParser rejects impossible calendar dates and accepts leap-day 29/02/2024', () => {
    const allowed = new Set(['www.isro.gov.in']);
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>Invalid Feb 31 Notice</title><link>https://www.isro.gov.in/n1</link><pubDate>31/02/2026</pubDate></item>
      <item><title>Invalid Non-Leap Notice</title><link>https://www.isro.gov.in/n2</link><pubDate>29/02/2025</pubDate></item>
      <item><title>Invalid April 31 Notice</title><link>https://www.isro.gov.in/n3</link><pubDate>31/04/2026</pubDate></item>
      <item><title>Invalid ISO Feb 30 Notice</title><link>https://www.isro.gov.in/n4</link><pubDate>2026-02-30</pubDate></item>
      <item><title>Valid Leap Day Notice</title><link>https://www.isro.gov.in/n5</link><pubDate>29/02/2024</pubDate></item>
    </channel></rss>`;
    const items = parseRssOrAtomFeed(xml, 'src-isro', 'https://www.isro.gov.in/', allowed);
    assert.equal(items.length, 5);
    assert.equal(items[0].publicationDate, undefined);
    assert.equal(items[1].publicationDate, undefined);
    assert.equal(items[2].publicationDate, undefined);
    assert.equal(items[3].publicationDate, undefined);
    assert.equal(items[4].publicationDate, '2024-02-29');
  });

  await test('1.3 feedParser extracts Liferay .pdf/<uuid> URLs from RSS link, enclosure, and description while rejecting spoofed hosts', () => {
    const allowed = new Set(['www.sbi.co.in']);
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item>
        <title>SBI Specialist Officer Advt 1</title>
        <link>https://www.sbi.co.in/documents/77530/advt_sco_2026.pdf/12345678-abcd-ef12-3456-7890abcdef12</link>
      </item>
      <item>
        <title>SBI Specialist Officer Advt 2</title>
        <link>https://www.sbi.co.in/web/careers/current-openings</link>
        <enclosure url="https://www.sbi.co.in/documents/77530/advt_po.pdf/99999999-aaaa-bbbb-cccc-1234567890ab" type="application/pdf"/>
      </item>
      <item>
        <title>SBI Specialist Officer Advt 3</title>
        <link>https://www.sbi.co.in/web/careers/notice-3</link>
        <description><![CDATA[<a href="https://www.sbi.co.in/documents/77530/advt_ja.pdf/abcdef12-1234-5678-90ab-cdef12345678">PDF</a>]]></description>
      </item>
      <item>
        <title>Spoofed External PDF</title>
        <link>https://www.sbi.co.in/web/careers/notice-4</link>
        <description><![CDATA[<a href="https://evil.example.com/fake.pdf/12345678-abcd-ef12-3456-7890abcdef12">PDF</a>]]></description>
      </item>
    </channel></rss>`;
    const items = parseRssOrAtomFeed(xml, 'src-sbi', 'https://www.sbi.co.in/', allowed);
    assert.equal(items.length, 4);
    assert.ok(items[0].officialPdfUrl.includes('.pdf/12345678-abcd'));
    assert.ok(items[1].officialPdfUrl.includes('.pdf/99999999-aaaa'));
    assert.ok(items[2].officialPdfUrl.includes('.pdf/abcdef12-1234'));
    assert.equal(items[3].officialPdfUrl, '');
  });

  await test('1.4 parseOfficialHtmlNotices decodes hex entity hrefs and keeps non-official hosts blocked', () => {
    const allowed = new Set(['www.isro.gov.in']);
    const html = `<ul>
      <li><a href="https://www.isro.gov.in/advt?id=1&#x26;lang=en">Recruitment Notification 2026 &#x2013; Engineer</a></li>
      <li><a href="https://evil.example.com/advt.pdf">Recruitment Notification Fake</a></li>
    </ul>`;
    const res = parseOfficialHtmlNotices(html, 'src-isro', 'https://www.isro.gov.in/', 200, { allowedHostnames: allowed });
    assert.equal(res.blockedReason, null);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].officialUrl, 'https://www.isro.gov.in/advt?id=1&lang=en');
    assert.ok(res.items[0].title.includes('–'));
  });

  // --- 2. genericFeedAdapter (Official API) ---
  await test('2.1 genericFeedAdapter treats valid empty Official API arrays as clean and flags wrong JSON shape as layoutDrift', async () => {
    const adapter = createGenericFeedAdapter();
    const emptyRes = await adapter.discover(
      TEST_SOURCE_API,
      makeApiContext(new Set(['ssc.gov.in']), JSON.stringify({ items: [] }))
    );
    assert.equal(emptyRes.items.length, 0);
    assert.equal(emptyRes.layoutDrift, false);
    assert.equal(emptyRes.healthIssue, null);

    const driftRes = await adapter.discover(
      TEST_SOURCE_API,
      makeApiContext(new Set(['ssc.gov.in']), JSON.stringify({ unexpectedField: [] }))
    );
    assert.equal(driftRes.layoutDrift, true);
    assert.equal(driftRes.healthIssue, 'invalid_json');
    assert.ok(driftRes.warnings.length > 0);
  });

  await test('2.2 genericFeedAdapter respects warnOnEmptyList=false and catches invalid JSON', async () => {
    const quietAdapter = createGenericFeedAdapter('quiet-api', { warnOnEmptyList: false });
    const quietRes = await quietAdapter.discover(
      TEST_SOURCE_API,
      makeApiContext(new Set(['ssc.gov.in']), JSON.stringify([]))
    );
    assert.equal(quietRes.layoutDrift, false);
    assert.equal(quietRes.healthIssue, null);

    const badJsonRes = await quietAdapter.discover(
      TEST_SOURCE_API,
      makeApiContext(new Set(['ssc.gov.in']), '{not-json')
    );
    assert.equal(badJsonRes.layoutDrift, true);
    assert.equal(badJsonRes.healthIssue, 'invalid_json');
  });

  await test('2.3 genericFeedAdapter parses valid Official API response without drift', async () => {
    const adapter = createGenericFeedAdapter();
    const payload = JSON.stringify({
      items: [
        {
          title: 'Combined Graduate Level Recruitment 2026',
          url: 'https://ssc.gov.in/notices/cgl-2026',
          pdfUrl: 'https://ssc.gov.in/files/cgl-2026.pdf',
          publishedAt: '2026-12-20',
        },
      ],
    });
    const res = await adapter.discover(TEST_SOURCE_API, makeApiContext(new Set(['ssc.gov.in']), payload));
    assert.equal(res.items.length, 1);
    assert.equal(res.layoutDrift, false);
    assert.equal(res.healthIssue, null);
  });

  // --- 3. verifier ---
  await test('3.1 verifyCandidateEvidence rejects non-official URLs BEFORE cancellation or expired early returns', () => {
    const allowed = new Set(['www.isro.gov.in']);
    const spoofedCancel = makeCandidate({
      noticeKind: 'cancellation',
      officialUrl: 'https://fake-isro.example.com/cancel',
      officialPdfUrl: 'https://fake-isro.example.com/cancel.pdf',
    });
    const cancelDecision = verifyCandidateEvidence(spoofedCancel, TEST_SOURCE_ISRO, FIXED_NOW, allowed);
    assert.equal(cancelDecision.decisionStatus, 'Rejected');
    assert.equal(cancelDecision.verificationStatus, 'Pending Verification');
    assert.equal(cancelDecision.isPublished, false);

    const spoofedPdfCancel = makeCandidate({
      noticeKind: 'cancellation',
      officialUrl: 'https://www.isro.gov.in/Careers.html',
      officialPdfUrl: 'https://evil.example.com/cancel.pdf',
    });
    const pdfCancelDecision = verifyCandidateEvidence(spoofedPdfCancel, TEST_SOURCE_ISRO, FIXED_NOW, allowed);
    assert.equal(pdfCancelDecision.decisionStatus, 'Rejected');
    assert.equal(pdfCancelDecision.isPublished, false);

    const spoofedExpired = makeCandidate({
      officialUrl: 'https://fake-isro.example.com/old',
      officialPdfUrl: 'https://fake-isro.example.com/old.pdf',
      extractedJob: { applicationStartDate: '2026-10-01', applicationEndDate: '2026-11-01' },
    });
    const expDecision = verifyCandidateEvidence(spoofedExpired, TEST_SOURCE_ISRO, FIXED_NOW, allowed);
    assert.equal(expDecision.decisionStatus, 'Rejected');
    assert.equal(expDecision.isPublished, false);
  });

  await test('3.2 reconcileCandidateWithExisting flags invalid and pre-start revised deadlines as conflicts without overwriting parent', () => {
    const parent = makeParentJob();
    const invalidDateCorr = makeCandidate({
      isCorrigendum: true,
      noticeKind: 'deadline_extension',
      title: 'Corrigendum extending deadline',
      amendmentDetails: {
        sourceId: 'src-isro',
        contentHash: 'hash-invalid-date',
        amendmentKey: 'ak-invalid-date',
        amendmentType: 'deadline_extension',
        parentAdvtNumber: 'ICRB/02/2026',
        title: 'Corrigendum extending deadline',
        officialUrl: 'https://www.isro.gov.in/Careers.html',
        officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_02_2026.pdf',
        revisedApplicationEndDate: '2026-02-30',
        otherChangedFields: [],
        evidenceSnippet: 'Revised closing date 30.02.2026',
        confidence: 'high',
        uncertainty: 'verified_pattern',
        conflicts: [],
      },
      extractedJob: { applicationEndDate: '2026-02-30' },
    });
    const res1 = reconcileCandidateWithExisting(invalidDateCorr, [parent], new Set());
    assert.equal(res1.action, 'corrigendum_update');
    assert.ok((res1.conflicts?.length ?? 0) > 0);
    assert.equal(res1.updatedFields?.applicationEndDate, undefined);

    const preStartCorr = makeCandidate({
      isCorrigendum: true,
      noticeKind: 'deadline_extension',
      title: 'Corrigendum with inverted date',
      amendmentDetails: {
        sourceId: 'src-isro',
        contentHash: 'hash-pre-start',
        amendmentKey: 'ak-pre-start',
        amendmentType: 'deadline_extension',
        parentAdvtNumber: 'ICRB/02/2026',
        title: 'Corrigendum with inverted date',
        officialUrl: 'https://www.isro.gov.in/Careers.html',
        officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_02_2026.pdf',
        revisedApplicationEndDate: '2026-12-01', // before parent start 2026-12-10
        otherChangedFields: [],
        evidenceSnippet: 'Revised closing date 01.12.2026',
        confidence: 'high',
        uncertainty: 'verified_pattern',
        conflicts: [],
      },
      extractedJob: { applicationEndDate: '2026-12-01' },
    });
    const res2 = reconcileCandidateWithExisting(preStartCorr, [parent], new Set());
    assert.equal(res2.action, 'corrigendum_update');
    assert.ok((res2.conflicts?.length ?? 0) > 0);
    assert.equal(res2.updatedFields?.applicationEndDate, undefined);
  });

  await test('3.3 reconcileCandidateWithExisting deduplicates exact same-source advtNumber even when title AND PDF path change completely', () => {
    const parent = makeParentJob();
    const renamedFinal = makeCandidate({
      title: 'FINAL NOTIFICATION: Technical Group A Selection Drive',
      advtNumber: 'icrb / 02 / 2026',
      officialUrl: 'https://www.isro.gov.in/media/final-release',
      officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/completely_different_final.pdf',
      extractedJob: {
        organization: 'Indian Space Research Organisation',
        applicationEndDate: '2027-02-05', // different end date too
      },
    });
    const res = reconcileCandidateWithExisting(renamedFinal, [parent], new Set());
    assert.equal(res.action, 'duplicate');
    assert.equal(res.matchedJobId, parent.id);
  });

  await test('3.4 reconcileCandidateWithExisting deduplicates same-source exact recruitmentCycleId without conflicting advtNumber, keeps distinct cycles separate', () => {
    const ibpsParent = makeParentJob({
      id: 'ibps-po-xvi',
      sourceId: 'src-ibps',
      organization: 'Institute of Banking Personnel Selection',
      shortOrg: 'IBPS',
      title: 'Draft Notice CRP-PO/MT-XVI',
      advtNumber: '',
      officialUrl: 'https://www.ibps.in/index.php/management-trainees-xvi/',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/draft_po_xvi.pdf',
    });

    const ibpsFinal = makeCandidate({
      sourceId: 'src-ibps',
      title: 'Detailed Final Notification Probabilistic Officers Drive',
      advtNumber: '',
      recruitmentCycleId: 'CRP-PO/MT-XVI',
      officialUrl: 'https://www.ibps.in/index.php/final-mt-xvi/',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/final_release_2026.pdf',
      extractedJob: {
        organization: 'Institute of Banking Personnel Selection',
        applicationEndDate: '2027-01-30',
      },
    });
    const dupRes = reconcileCandidateWithExisting(ibpsFinal, [ibpsParent], new Set());
    assert.equal(dupRes.action, 'duplicate');
    assert.equal(dupRes.matchedJobId, 'ibps-po-xvi');

    const distinctCycle = makeCandidate({
      sourceId: 'src-ibps',
      title: 'Detailed Final Notification CRP-CSA-XVI',
      advtNumber: '',
      recruitmentCycleId: 'CRP-CSA-XVI',
      officialUrl: 'https://www.ibps.in/index.php/csa-xvi/',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/csa_xvi.pdf',
      extractedJob: {
        organization: 'Institute of Banking Personnel Selection',
        applicationEndDate: '2027-01-30',
      },
    });
    const newRes = reconcileCandidateWithExisting(distinctCycle, [ibpsParent], new Set());
    assert.equal(newRes.action, 'new');
  });

  // --- 4. sourceHealth recovery ---
  await test('4.1 sourceHealth preserves active=true on single error, recommends review at 5 non-transient errors, and resets cleanly on recovery', () => {
    let snap: SourceHealthSnapshot | null = null;
    // Single transient 503
    snap = updateSourceHealthState(snap, {
      sourceId: 'src-isro',
      observedAt: '2026-12-20T10:00:00Z',
      httpStatus: 503,
    });
    assert.equal(snap.state, 'temporarily_unavailable');
    assert.equal(snap.consecutiveFailures, 1);
    assert.equal(snap.consecutiveTransientErrors, 1);
    assert.equal(snap.recommendDisableForReview, false);
    assert.equal(snap.active, true);

    // 5 consecutive non-transient robots_denied -> recommendDisableForReview=true, active still true
    let hardSnap: SourceHealthSnapshot | null = null;
    for (let i = 1; i <= REVIEW_DISABLE_FAILURE_THRESHOLD; i++) {
      hardSnap = updateSourceHealthState(hardSnap, {
        sourceId: 'src-rbi',
        observedAt: `2026-12-2${i}T10:00:00Z`,
        robotsStatus: 'blocked_403',
        httpStatus: 403,
      });
    }
    assert.equal(hardSnap!.consecutiveFailures, REVIEW_DISABLE_FAILURE_THRESHOLD);
    assert.equal(hardSnap!.recommendDisableForReview, true);
    assert.equal(hardSnap!.active, true);

    // Recovery via no_new_recruitment resets failure counts
    const recovered = updateSourceHealthState(hardSnap, {
      sourceId: 'src-rbi',
      observedAt: '2026-12-26T10:00:00Z',
      robotsStatus: 'allowed_200',
      httpStatus: 200,
      noticesDiscovered: 0,
    });
    assert.equal(recovered.state, 'no_new_recruitment');
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(recovered.consecutiveTransientErrors, 0);
    assert.equal(recovered.recommendDisableForReview, false);

    // Manual-only policy skip does not increment failures
    const manualSnap = updateSourceHealthState(null, {
      sourceId: 'src-mpsc',
      observedAt: '2026-12-26T10:00:00Z',
      isManualOnly: true,
    });
    assert.equal(manualSnap.state, 'manual_review_required');
    assert.equal(manualSnap.consecutiveFailures, 0);
    assert.equal(manualSnap.recommendDisableForReview, false);
  });

  // --- 5. End-to-end offline pipeline failure isolation & draft/final dedup ---
  await test('5.1 runDiscoveryPipeline isolates HTTP 500 source failure and keeps IBPS draft/final notices deduplicated across reruns', async () => {
    const repo = new InMemoryScannerRepository({
      jobs: [
        makeParentJob({
          id: 'ibps-parent-seed',
          sourceId: 'src-ibps',
          organization: 'Institute of Banking Personnel Selection',
          shortOrg: 'IBPS',
          title: 'CRP-PO/MT-XVI Initial Draft',
          advtNumber: '',
          officialUrl: 'https://www.ibps.in/index.php/management-trainees-xvi/',
          officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/draft_po_xvi.pdf',
        }),
      ],
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (url.includes('ssc.gov.in')) {
        return new Response('Internal Server Error', { status: 500, headers: { 'content-type': 'text/plain' } });
      }
      if (url.includes('ibps.in/index.php/crp-updates')) {
        const html = `<html><body><ul>
          <li><a href="https://www.ibps.in/index.php/management-trainees-xvi-final/">Detailed Final Recruitment Notification CRP-PO/MT-XVI</a></li>
        </ul></body></html>`;
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    const summary = await runDiscoveryPipeline([TEST_SOURCE_API, TEST_SOURCE_IBPS], repo, {
      fetchFn: mockFetch,
      enablePdfExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });

    const sscRun = summary.runs.find((r) => r.sourceId === 'src-ssc');
    assert.ok(sscRun && sscRun.status === 'failed');
    const ibpsRun = summary.runs.find((r) => r.sourceId === 'src-ibps');
    assert.ok(ibpsRun && ibpsRun.status !== 'failed');
    assert.equal(repo.jobs.size, 1, 'Expected draft + final CRP-PO/MT-XVI to remain deduplicated to 1 record');
  });

  console.log(`\nALL ${passed} SCANNER-READINESS BATCH TESTS PASSED.\n`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
