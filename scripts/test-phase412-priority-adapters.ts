/**
 * Major Phase 4.12 Continuation Regression Suite — Priority Source Validation,
 * KVS/BARC/SEBI Adapters, Expanded Registry Separation & OCR Worker Contract
 *
 * Strictly offline (zero live HTTP calls, zero Firestore writes, zero notifications).
 */

import assert from 'node:assert/strict';
import { resolveSourceAdapter } from '../server/scanner/adapters';
import {
  BARC_RECRUITMENT_LISTING_URL,
  KVS_RECRUITMENT_LISTING_URL,
  KVS_S3WAAS_TENANT_PREFIX,
  SEBI_RECRUITMENT_LISTING_URL,
  barcAdapter,
  classifyBarcNotice,
  classifyKvsNotice,
  classifySebiNotice,
  extractSebiDetailPdfUrls,
  isAllowedKvsS3WaasPdfUrl,
  kvsAdapter,
  parseBarcRecruitmentRows,
  parseKvsInterviewNoticeRows,
  parseSebiVacancyListingRows,
  sebiAdapter,
} from '../server/scanner/adapters/expandedPortalAdapters';
import type { AdapterExecutionContext } from '../server/scanner/adapters/types';
import { isAllowedOfficialUrl } from '../server/scanner/compliance';
import {
  KVS_OPERATIONAL_OVERRIDE,
  PROMOTED_OPERATIONAL_SOURCES,
} from '../server/scanner/expandedSources';
import {
  OCR_WORKER_DEPLOYMENT_SPEC,
  buildOcrWorkerJobEnvelope,
} from '../server/scanner/ocrWorkerContract';
import { getApprovedHostnamesForSource } from '../server/scanner/scannerConfig';
import {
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
  responder: (url: string) => { status: number; body: string; blockedReason?: 'captcha_detected' | 'auth_required' | null },
  options?: { denyUrls?: Set<string>; maxDetailPagesPerRun?: number; maxNoticesPerSource?: number }
): AdapterExecutionContext {
  return {
    allowedHostnames: getApprovedHostnamesForSource(sourceId),
    maxDetailPagesPerRun: options?.maxDetailPagesPerRun ?? 2,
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
  // === 1. Expanded Operational Registry & Frozen Baseline Separation ===
  await test('1. Original 36 sources stay untouched while expanded operational registry contains 40 (incl. cand-barc, cand-sci, cand-ongc, cand-pnb; cand-sebi held on detail CAPTCHA)', () => {
    const orig = getOfficialScanSources();
    const expanded = getExpandedOperationalScanSources();
    assert.equal(orig.length, 36);
    assert.equal(expanded.length, 40);

    const origKvs = orig.find((s) => s.sourceId === 'src-kvs')!;
    assert.equal(origKvs.collectionMethod, 'Manual PDF Review');
    assert.equal(resolveSourceAdapter(origKvs).adapterId, 'generic-feed-adapter');

    const expKvs = expanded.find((s) => s.sourceId === 'src-kvs')!;
    assert.equal(expKvs.collectionMethod, 'Permitted HTML');
    assert.equal(expKvs.officialRecruitmentPage, KVS_RECRUITMENT_LISTING_URL);
    assert.equal(resolveSourceAdapter(expKvs).adapterId, 'kvs-s3waas-html');

    const expBarc = expanded.find((s) => s.sourceId === 'cand-barc')!;
    assert.equal(resolveSourceAdapter(expBarc).adapterId, 'barc-careers-html');
    assert.equal(resolveSourceAdapter(expanded.find((s) => s.sourceId === 'cand-sci')!).adapterId, 'sci-s3waas-html');
    assert.equal(resolveSourceAdapter(expanded.find((s) => s.sourceId === 'cand-ongc')!).adapterId, 'ongc-liferay-two-hop');
    assert.equal(resolveSourceAdapter(expanded.find((s) => s.sourceId === 'cand-pnb')!).adapterId, 'pnb-aspx-listing-only');
    assert.equal(expanded.some((s) => s.sourceId === 'cand-sebi'), false);

    for (const p of PROMOTED_OPERATIONAL_SOURCES) {
      assert.equal(p.autoPublishAllowed, false);
      assert.equal(p.scheduleMetadata.schedulerActive, false);
      assert.equal(p.sourceId, p.candidateOriginId);
    }
    assert.equal(KVS_OPERATIONAL_OVERRIDE.scheduleMetadata.schedulerActive, false);
  });

  // === 2. KVS S3WaaS Tenant-Prefix & Adapter Filtering ===
  await test('2. KVS tenant-prefix lock allows only KVS S3WaaS PDFs and blocks other tenants/HTTP/external hosts', () => {
    assert.equal(
      isAllowedKvsS3WaasPdfUrl(
        `https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122499.pdf`
      ),
      true
    );
    assert.equal(
      isAllowedKvsS3WaasPdfUrl(
        'https://cdnbbsr.s3waas.gov.in/s3other00000000000000000000000000/uploads/2026/12/fake.pdf'
      ),
      false
    );
    assert.equal(
      isAllowedKvsS3WaasPdfUrl(
        `http://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122499.pdf`
      ),
      false
    );
    assert.equal(
      isAllowedKvsS3WaasPdfUrl('https://evil.example.com/2026122499.pdf'),
      false
    );
  });

  await test('3. KVS parser keeps extensions/ads/annexures, drops shortlisted/select panel/admissions/other tenants, and dedups view+download links', async () => {
    const sampleKvsHtml = `
      <html><head><title>Notifications | KVS</title></head><body><table>
        <tr>
          <td><strong>Notice for Extension of last date of application for filling up the post of Superintending Engineer against advertisement no. 04/2026.</strong></td>
          <td class="text-center">24/12/2026</td>
          <td>
            <a href="https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122415.pdf">View</a>
            <a href="https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122415.pdf">Download</a>
          </td>
        </tr>
        <tr>
          <td><strong>List of candidates shortlisted for interview for the post of Executive Engineer against advertisement No. 03/2026</strong></td>
          <td class="text-center">24/12/2026</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122414.pdf">View</a></td>
        </tr>
        <tr>
          <td><strong>Select Panel for the post of Stenographer Grade-II through Direct Recruitment against notification no. 01/2025.</strong></td>
          <td class="text-center">23/12/2026</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122322.pdf">View</a></td>
        </tr>
        <tr>
          <td><strong>Fresh Admissions in Kendriya Vidyalayas for the Academic Session 2027-28-reg.</strong></td>
          <td class="text-center">24/12/2026</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in${KVS_S3WAAS_TENANT_PREFIX}uploads/2026/12/2026122418.pdf">View</a></td>
        </tr>
        <tr>
          <td><strong>Recruitment Notification Advt. No. 99/2026 from another tenant</strong></td>
          <td class="text-center">24/12/2026</td>
          <td><a href="https://cdnbbsr.s3waas.gov.in/s3foreign999999999999999999999999/uploads/2026/12/bad.pdf">View</a></td>
        </tr>
      </table></body></html>
    `;
    const parsed = parseKvsInterviewNoticeRows(
      sampleKvsHtml,
      KVS_RECRUITMENT_LISTING_URL,
      getApprovedHostnamesForSource('src-kvs')
    );
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.excludedCount, 3);
    assert.equal(parsed.items[0].publicationDate, '2026-12-24');
    assert.equal(parsed.items[0].advtNumberHint, '04/2026');
    assert.equal(classifyKvsNotice('Annexure I — State-wise Vacancies for Direct Recruitment'), 'vacancy_annexure');
    assert.equal(classifyKvsNotice('Corrigendum to Advertisement No. 04/2026'), 'extension_or_corrigendum');
    assert.equal(
      classifyKvsNotice('Submission of preferences by candidates selected under Direct Recruitment for allotment of zone'),
      'excluded_post_app'
    );

    // Robots denial check
    const denied = await kvsAdapter.discover(
      KVS_OPERATIONAL_OVERRIDE.source,
      makeMockCtx('src-kvs', () => ({ status: 200, body: sampleKvsHtml }), {
        denyUrls: new Set([KVS_RECRUITMENT_LISTING_URL]),
      })
    );
    assert.equal(denied.items.length, 0);
    assert.ok(denied.policySkippedReason);

    // Normal discovery run
    const ok = await kvsAdapter.discover(
      KVS_OPERATIONAL_OVERRIDE.source,
      makeMockCtx('src-kvs', () => ({ status: 200, body: sampleKvsHtml }))
    );
    assert.equal(ok.items.length, 1);
  });

  // === 3. BARC Adapter ===
  await test('4. BARC parser extracts icon-link recruitment PDFs + closing dates, ignores external apply host and newsletters', async () => {
    const sampleBarcHtml = `
      <html><head><title>BARC Careers</title></head><body><table>
        <tr>
          <td>Advt. No. 01/2027 (OCES-2027/DGFS-2027) — Recruitment as Scientific Officers (Group-A) <a href="https://www.barcocesexam.in">Click Here to Apply Online</a></td>
          <td>12-Jan-2027</td>
          <td><a href="vacancy30.pdf"><i class="fas fa-check"></i></a></td>
        </tr>
        <tr>
          <td>Rajbhasha News Special Hindi Publication 2025</td>
          <td>—</td>
          <td><a href="../hindi/publications/rns2025.pdf">Download</a></td>
        </tr>
        <tr>
          <td>Final Result / Merit List of Shortlisted Candidates for Interview</td>
          <td>—</td>
          <td><a href="result_2026.pdf">Download</a></td>
        </tr>
        <tr>
          <td>Corrigendum to Advt. No. 02/2026 — Extension of Last Date</td>
          <td>31-Jan-2027</td>
          <td><a href="https://evil.example.com/fake.pdf">Download</a></td>
        </tr>
      </table></body></html>
    `;
    const parsed = parseBarcRecruitmentRows(
      sampleBarcHtml,
      BARC_RECRUITMENT_LISTING_URL,
      getApprovedHostnamesForSource('cand-barc')
    );
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.excludedCount, 2);
    assert.equal(parsed.items[0].officialPdfUrl, 'https://www.barc.gov.in/careers/vacancy30.pdf');
    assert.equal(parsed.items[0].structuredPayload?.applicationEndDate, '2027-01-12');
    assert.equal(parsed.items[0].advtNumberHint, '01/2027');
    assert.equal(classifyBarcNotice('DAE Technology Bulletin', 'bulletin-final-compact.pdf'), 'excluded_unrelated');
    assert.equal(classifyBarcNotice('Corrigendum — Extension of last date for Advt. 02/2026'), 'extension_or_corrigendum');
    assert.equal(isAllowedOfficialUrl('https://www.barcocesexam.in/x.pdf', getApprovedHostnamesForSource('cand-barc')), false);

    // HTTP 503 failure path
    const errRun = await barcAdapter.discover(
      PROMOTED_OPERATIONAL_SOURCES[0],
      makeMockCtx('cand-barc', () => ({ status: 503, body: 'Service Unavailable' }))
    );
    assert.equal(errRun.httpErrorStatus, 503);
    assert.equal(errRun.items.length, 0);
  });

  // === 4. SEBI Two-Hop Iframe PDF Adapter ===
  await test('5. SEBI adapter sorts newest careerId first, extracts iframe PDFs, excludes results/call-letters, enforces cap & recovers from detail error', async () => {
    const listingHtml = `
      <html><head><title>SEBI Careers</title></head><body><table>
        <tr><td>10-Oct-2025</td><td><a href="/sebiweb/other/careerdetail.jsp?careerId=415">Recruitment of Officer Grade A (Assistant Manager) 2025</a></td></tr>
        <tr><td>12-Dec-2026</td><td><a href="/sebiweb/other/careerdetail.jsp?careerId=422">Recruitment of Officer Grade A 2025 - Call Letter for Interview</a></td></tr>
        <tr><td>15-Dec-2026</td><td><a href="/sebiweb/other/careerdetail.jsp?careerId=430">SEBI Grade A 2025 - Results of the Online Examination</a></td></tr>
        <tr><td>18-Dec-2026</td><td><a href="/sebiweb/other/careerdetail.jsp?careerId=445">SEBI - Recruitment of Security Coordinator (on Contract basis)</a></td></tr>
        <tr><td>20-Dec-2026</td><td><a href="/sebiweb/other/careerdetail.jsp?careerId=447">Applications invited for the post of Part-Time Counsellor</a></td></tr>
        <tr><td>23-Dec-2026</td><td><a href="/sebiweb/other/careerdetail.jsp?careerId=448">Advance Intimation for Recruitment of Officer Grade A (Assistant Manager) 2026</a></td></tr>
      </table></body></html>
    `;
    const parsed = parseSebiVacancyListingRows(
      listingHtml,
      SEBI_RECRUITMENT_LISTING_URL,
      getApprovedHostnamesForSource('cand-sebi')
    );
    assert.equal(parsed.excludedCount, 2);
    assert.deepEqual(parsed.rows.map((r) => r.careerId), [448, 447, 445, 415]);
    assert.equal(classifySebiNotice('SEBI Grade A - Marks btained in the Online Examination'), 'excluded_post_app');

    // Iframe extraction blocks off-host PDF
    const detail448 = `
      <html><body>
        <iframe src="https://www.sebi.gov.in/sebi_data/careerfiles/dec-2026/1798022178792.pdf"></iframe>
        <iframe src="https://evil.example.com/inject.pdf"></iframe>
      </body></html>
    `;
    const pdfs = extractSebiDetailPdfUrls(
      detail448,
      'https://www.sebi.gov.in/sebiweb/other/careerdetail.jsp?careerId=448',
      getApprovedHostnamesForSource('cand-sebi')
    );
    assert.deepEqual(pdfs, ['https://www.sebi.gov.in/sebi_data/careerfiles/dec-2026/1798022178792.pdf']);

    // Bounded cap = 2 fetches 448 (OK) and 447 (HTTP 500 recovered cleanly), defers 445 & 415
    const sebiFixture = {
      sourceId: 'cand-sebi',
      organizationName: 'Securities and Exchange Board of India (SEBI)',
      shortCode: 'SEBI',
      officialWebsite: 'https://www.sebi.gov.in',
      officialRecruitmentPage: SEBI_RECRUITMENT_LISTING_URL,
      collectionMethod: 'Permitted HTML' as const,
      active: true,
    };
    assert.equal(resolveSourceAdapter(sebiFixture).adapterId, 'sebi-two-hop-iframe');
    const run = await sebiAdapter.discover(
      sebiFixture,
      makeMockCtx(
        'cand-sebi',
        (url) => {
          if (url === SEBI_RECRUITMENT_LISTING_URL) return { status: 200, body: listingHtml };
          if (url.includes('careerId=448')) return { status: 200, body: detail448 };
          return { status: 500, body: 'Server Error' };
        },
        { maxDetailPagesPerRun: 2 }
      )
    );
    assert.equal(run.detailPagesFetched, 2);
    assert.equal(run.items.length, 1);
    assert.equal(run.items[0].officialPdfUrl, 'https://www.sebi.gov.in/sebi_data/careerfiles/dec-2026/1798022178792.pdf');
    assert.equal(run.items[0].publicationDate, '2026-12-23');
    assert.equal(run.deferredDetailUrls?.length, 2);
    assert.ok(run.warnings.some((w) => /HTTP 500/.test(w)));
  });

  // === 5. OCR Worker Contract ===
  await test('6. OCR worker spec confirms non-deployed status and envelope strips external URLs/bytes', () => {
    assert.equal(OCR_WORKER_DEPLOYMENT_SPEC.deployed, false);
    assert.equal(OCR_WORKER_DEPLOYMENT_SPEC.primaryEngineOption, 'tesseract_cli');
    const env = buildOcrWorkerJobEnvelope('job-1', 'deadbeef', {
      sourceId: 'src-csir',
      totalPages: 10,
      targetPageNumbers: [1, 2, 3, 4, 5],
      preferredLanguages: ['eng', 'hin'],
      maxPages: 3,
      maxBytes: 1_000_000,
      timeoutMs: 15_000,
    });
    assert.deepEqual(env.targetPageNumbers, [1, 2, 3]);
    assert.equal('pdfUrl' in env, false);
    assert.equal('pdfBytes' in env, false);
  });

  console.log(`\nALL MAJOR PHASE 4.12 PRIORITY ADAPTER TESTS PASSED: ${passed}/6`);
}

main().catch((err) => {
  console.error('PRIORITY ADAPTER TEST FAILED:', err);
  process.exit(1);
});
