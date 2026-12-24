/**
 * NaukriSync — Phase 4.13 Regression Suite
 * PDF-Derived Recruitment Titles, Tabular Closing Dates & Portal Entry-Point Mapping
 *
 * Purely deterministic offline fixtures (zero network calls).
 */

import assert from 'node:assert/strict';
import {
  IBPS_CRP_SECTION_URLS,
  IBPS_CRP_UPDATES_URL,
  ibpsAdapter,
  parseUppscNotificationRows,
  uppscAdapter,
} from '../server/scanner/adapters/portalAdapters';
import type { AdapterExecutionContext } from '../server/scanner/adapters/types';
import {
  extractPdfRecruitmentTitle,
  extractStructuredNotice,
  extractTabularApplicationDates,
} from '../server/scanner/extractor';
import {
  extractTextFromPdfBytes,
  selectTargetedPageNumbers,
} from '../server/scanner/pdfExtractor';
import {
  getApprovedHostnamesForSource,
  getMaxPdfPagesForSource,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import {
  InMemoryScannerRepository,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import { getAllSourceIntelligence } from '../server/scanner/sourceIntelligence';
import {
  isGenericRecruitmentTitle,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';

const SBI_SOURCE: ScanSourceRecord = {
  sourceId: 'src-sbi',
  organizationName: 'State Bank of India',
  shortCode: 'SBI',
  officialWebsite: 'https://sbi.bank.in',
  officialRecruitmentPage: 'https://sbi.bank.in/web/careers/current-openings',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const IBPS_SOURCE: ScanSourceRecord = {
  sourceId: 'src-ibps',
  organizationName: 'Institute of Banking Personnel Selection',
  shortCode: 'IBPS',
  officialWebsite: 'https://www.ibps.in',
  officialRecruitmentPage: 'https://www.ibps.in/index.php/recruitment/',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const UPPSC_SOURCE: ScanSourceRecord = {
  sourceId: 'src-uppsc',
  organizationName: 'Uttar Pradesh Public Service Commission',
  shortCode: 'UPPSC',
  officialWebsite: 'https://uppsc.up.nic.in',
  officialRecruitmentPage: 'https://uppsc.up.nic.in/CandidatePages/Notifications.aspx',
  collectionMethod: 'Permitted HTML',
  active: true,
};

function makeSimplePdf(pageTexts: string[]): Uint8Array {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj('');
  const pagesId = addObj('');
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds: number[] = [];

  for (const raw of pageTexts) {
    const escaped = raw.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const content = `BT /F1 11 Tf 40 740 Td (${escaped}) Tj ET`;
    const streamId = addObj(`<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${streamId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, 'utf8'));
}

function makeMockCtx(
  allowedHostnames: ReadonlySet<string>,
  pages: Record<string, { status?: number; url?: string; body: string }>
): AdapterExecutionContext {
  return {
    allowedHostnames,
    maxDetailPagesPerRun: 4,
    maxNoticesPerSource: 20,
    prepareRequest: async () => ({ allowed: true, crawlDelayMs: null }),
    fetchText: async (url: string) => {
      const hit = pages[url];
      if (!hit) {
        return { status: 404, url, contentType: 'text/html', body: 'Not found', blockedReason: null };
      }
      return {
        status: hit.status ?? 200,
        url: hit.url ?? url,
        contentType: 'text/html; charset=utf-8',
        body: hit.body,
        blockedReason: null,
      };
    },
  };
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function run() {
  // 1. PDF first-page / page-2 title extraction (skipping marketing banner)
  await test('1. Extracts genuine recruitment title from SBI page 2 while skipping page-1 marketing banner', () => {
    const jaTitle = extractPdfRecruitmentTitle(
      [
        {
          pageNumber: 1,
          text: 'Page 1 of 11 State Bank of India Central Recruitment & Promotion Department STATE BANK OF INDIA RECOGNISED AS WORLD’S BEST CONSUMER BANK 2026 BY GLOBAL FINANCE, NEW YORK',
        },
        {
          pageNumber: 2,
          text: 'Page 2 of 11 State Bank of India RECRUITMENT OF JUNIOR ASSOCIATES (CUSTOMER SUPPORT & SALES) (Advertisement No. CRPD/CR/2026-27/17) ONLINE REGISTRATION OF APPLICATION AND PAYMENT OF FEES: 11.08.2026 TO 31.08.2026',
        },
      ],
      SBI_SOURCE
    );
    assert.equal(jaTitle.title, 'RECRUITMENT OF JUNIOR ASSOCIATES (CUSTOMER SUPPORT & SALES)');
    assert.equal(jaTitle.titleKind, 'recruitment_title');
    assert.equal(jaTitle.pageNumber, 2);
    assert.equal(jaTitle.confidence, 'high');

    const scoTitle = extractPdfRecruitmentTitle(
      [
        {
          pageNumber: 1,
          text: 'Page 1 of 14 State Bank of India STATE BANK OF INDIA RECOGNISED AS “WORLD’S BEST CONSUMER BANK 2026”',
        },
        {
          pageNumber: 2,
          text: 'Page 2 of 14 State Bank of India invites online applications from eligible Indian citizens for engagement to the Specialist Cadre Officers Posts on Contract Basis. Candidates are requested to apply online.',
        },
      ],
      SBI_SOURCE
    );
    assert.equal(scoTitle.title, 'Engagement of Specialist Cadre Officers Posts on Contract Basis');
    assert.equal(scoTitle.pageNumber, 2);
  });

  // 2. Generic anchor rejection
  await test('2. Rejects generic anchors when PDF cannot yield a genuine title and flags title uncertain', () => {
    const out = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'English (1 MB)',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/SCO.pdf/uuid-1',
        rawContent: 'State Bank of India Central Recruitment Department. Corporate Centre.',
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE,
      {
        pdfExtracted: true,
        pdfPages: [{ pageNumber: 1, text: 'State Bank of India Recognised as Worlds Best Consumer Bank 2026.' }],
      }
    );
    assert.equal(out.extractedJob.title, 'English (1 MB)');
    assert.ok(out.uncertainFields.includes('title'));
    assert.equal(out.evidence.title?.confidence, 'low');
  });

  // 3. Organization / title distinction
  await test('3. Never treats organization name alone as a valid recruitment title', () => {
    assert.equal(isGenericRecruitmentTitle('State Bank of India', SBI_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('State Bank of India (SBI)', SBI_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('SBI Careers', SBI_SOURCE), true);
    assert.equal(extractPdfRecruitmentTitle([{ pageNumber: 1, text: 'State Bank of India Corporate Centre Mumbai' }], SBI_SOURCE).title, null);
  });

  // 4. SBI table / date-range closing dates
  await test('4. Extracts SBI ONLINE REGISTRATION date range (both start and closing date with page number)', () => {
    const page2 = 'ONLINE REGISTRATION OF APPLICATION & PAYMENT OF FEES: FROM 16.09.2026 TO 06.10.2026';
    const res = extractTabularApplicationDates(page2, [{ pageNumber: 2, text: page2 }]);
    assert.equal(res.startDate, '2026-09-16');
    assert.equal(res.endDate, '2026-10-06');
    assert.equal(res.startPageNumber, 2);
    assert.equal(res.endPageNumber, 2);
    assert.equal(res.ambiguousEndDates.length, 0);

    const jaRes = extractTabularApplicationDates(
      'ONLINE REGISTRATION OF APPLICATION AND PAYMENT OF FEES: 11.08.2026 TO 31.08.2026',
      [{ pageNumber: 2, text: 'ONLINE REGISTRATION OF APPLICATION AND PAYMENT OF FEES: 11.08.2026 TO 31.08.2026' }]
    );
    assert.equal(jaRes.startDate, '2026-08-11');
    assert.equal(jaRes.endDate, '2026-08-31');
  });

  // 5. Incorrect date-column rejection
  await test('5. Rejects Fee Reconciliation, Modification, Representation, and Cut-off table columns', () => {
    const table = [
      'Application Filling Start Date | Application Filling Last Date | Fee Reconciliation | Modification Last Date | Age as on',
      '20/11/2026 | 02/01/2027 | 08/01/2027 | 12/01/2027 | 01/07/2026',
    ].join('\n');
    const res = extractTabularApplicationDates(table, [{ pageNumber: 3, text: table }]);
    assert.equal(res.startDate, '2026-11-20');
    assert.equal(res.endDate, '2027-01-02');
    assert.equal(res.endPageNumber, 3);
    assert.ok(res.rejectedColumns.some((c) => /fee reconciliation/i.test(c)));
    assert.ok(res.rejectedColumns.some((c) => /modification/i.test(c)));
  });

  // 6. Exam date vs application deadline
  await test('6. Distinguishes exam and interview dates from application closing date', () => {
    const table = [
      'Online Registration Start Date | 10-01-2027',
      'Closing Date of Online Application | 31-01-2027',
      'Preliminary Examination Date | 28-02-2027',
      'Main Examination Date | 15-04-2027',
      'Interview Date | 20-05-2027',
    ].join('\n');
    const res = extractTabularApplicationDates(table, [{ pageNumber: 1, text: table }]);
    assert.equal(res.startDate, '2027-01-10');
    assert.equal(res.endDate, '2027-01-31');
    assert.ok(res.rejectedColumns.some((c) => /preliminary/i.test(c)));
    assert.ok(res.rejectedColumns.some((c) => /interview/i.test(c)));
  });

  // 7. Conflicting date evidence
  await test('7. Refuses to guess when two distinct closing dates appear in table vs body text', () => {
    const pageText = [
      'Closing Date | 15-02-2027',
      'Closing Date | 28-02-2027',
    ].join('\n');
    const tab = extractTabularApplicationDates(pageText, [{ pageNumber: 1, text: pageText }]);
    assert.equal(tab.endDate, null);
    assert.deepEqual(tab.ambiguousEndDates, ['2027-02-15', '2027-02-28']);

    const ext = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'Recruitment of Probationary Officers',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/webfiles/uploads/PO_2027.pdf',
        rawContent: 'Closing Date | 15-02-2027\nLast date to apply: 28-02-2027',
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE
    );
    assert.equal(ext.extractedJob.applicationEndDate, undefined);
    assert.ok(ext.contradictions.some((c) => /conflicting closing dates/i.test(c)));
  });

  // 8. Corrigendum date precedence
  await test('8. Corrigendum deadline extension selects revised latest closing date without hiding evidence', () => {
    const ext = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'Corrigendum: Extension of Last Date for PO Recruitment',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/webfiles/uploads/PO_Corrigendum.pdf',
        rawContent: 'Closing Date | 15-02-2027\nLast date extended up to 28-02-2027.',
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE
    );
    assert.equal(ext.noticeKind, 'deadline_extension');
    assert.equal(ext.extractedJob.applicationEndDate, '2027-02-28');
  });

  // 9. IBPS listing mapping (same www.ibps.in hostname, excludes tenders & call letters)
  await test('9. IBPS adapter checks /index.php/crp-updates/ on www.ibps.in and skips tenders/call letters', async () => {
    const ibpsHosts = getApprovedHostnamesForSource('src-ibps');
    assert.equal(new URL(IBPS_CRP_UPDATES_URL).hostname, 'www.ibps.in');
    for (const sectionUrl of IBPS_CRP_SECTION_URLS) {
      assert.equal(new URL(sectionUrl).hostname, 'www.ibps.in');
    }
    const detailUrl = 'https://www.ibps.in/index.php/management-trainees-xvi/';
    const ctx = makeMockCtx(ibpsHosts, {
      [IBPS_SOURCE.officialRecruitmentPage]: {
        body: '<html><body><a href="https://www.ibps.in/index.php/home">Home</a></body></html>',
      },
      [IBPS_CRP_UPDATES_URL]: {
        body: `<html><body>
          <a href="${detailUrl}">Corrigendum dated 24.12.2026 in connection with CRP-PO/MTs-XVI</a>
          <a href="https://www.ibps.in/wp-content/uploads/Tender-for-renewal-of-RedHat.pdf">Tender for RedHat Renewal</a>
          <a href="https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI.pdf">Detailed Notification CRP-PO-XVI</a>
        </body></html>`,
      },
      [detailUrl]: {
        body: `<html><body>
          <a href="https://www.ibps.in/wp-content/uploads/Corrigendum-CRP-PO_MT-XVI_Vacancy_Update3.pdf">Corrigendum dated 24.12.2026</a>
          <a href="https://www.ibps.in/wp-content/uploads/Annexure-I_PO_Updated.pdf">Annexure I PO Updated</a>
        </body></html>`,
      },
    });
    const res = await ibpsAdapter.discover(IBPS_SOURCE, ctx);
    assert.ok(res.items.some((i) => i.officialPdfUrl.includes('Detailed-Notification_CRP-PO-XVI.pdf')));
    assert.ok(res.items.some((i) => i.officialPdfUrl.includes('Corrigendum-CRP-PO_MT-XVI_Vacancy_Update3.pdf')));
    assert.ok(!res.items.some((i) => /Tender-for-renewal/i.test(i.officialPdfUrl)));
    assert.ok(!res.items.some((i) => /Annexure-I/i.test(i.officialPdfUrl)));
  });

  // 10. UPPSC redirect handling & GridView1 parsing
  await test('10. UPPSC adapter parses GridView1 row cleanly and handles /default.aspx redirect without bypass', async () => {
    const uppscHtml = `
      <html><head><title>All Notifications</title></head><body><table>
        <tr bgcolor="LightGrey">
          <td><span id="ctl00_MainContent_GridView1_ctl02_Lbl_Exam_Name">U. P. Judicial Service Civil Judge (Junior Division) Examination</span></td>
          <td><span id="ctl00_MainContent_GridView1_ctl02_Lbl_Adv_number">A-6/E-1/2026</span></td>
          <td><span id="ctl00_MainContent_GridView1_ctl02_Lbl_adv_date">20/11/2026</span></td>
          <td><span id="ctl00_MainContent_GridView1_ctl02_Lbl_Gazette_Date">20/11/2026</span></td>
          <td><span id="ctl00_MainContent_GridView1_ctl02_Lbl_ApplicationFormRegistration_LastDate">02/01/2027</span></td>
          <td><span id="ctl00_MainContent_GridView1_ctl02_Lbl_ApplicationFormSubmission_LastDate">08/01/2027</span></td>
          <td><a href="../OuterPages/View_Advertisement.aspx?ID=406&amp;flag=E">View Advertisement</a></td>
        </tr>
      </table></body></html>
    `;
    const rows = parseUppscNotificationRows(
      uppscHtml,
      UPPSC_SOURCE.officialRecruitmentPage,
      getApprovedHostnamesForSource('src-uppsc')
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'U. P. Judicial Service Civil Judge (Junior Division) Examination');
    assert.equal(rows[0].advtNumberHint, 'A-6/E-1/2026');
    assert.equal(rows[0].structuredPayload?.applicationStartDate, '2026-11-20');
    assert.equal(rows[0].structuredPayload?.applicationEndDate, '2027-01-02');

    const ctx = makeMockCtx(getApprovedHostnamesForSource('src-uppsc'), {
      [UPPSC_SOURCE.officialRecruitmentPage]: { body: uppscHtml },
      'https://uppsc.up.nic.in/OuterPages/View_Advertisement.aspx?ID=406&flag=E': {
        status: 200,
        url: 'https://uppsc.up.nic.in/default.aspx',
        body: '<html><body>Home</body></html>',
      },
    });
    const res = await uppscAdapter.discover(UPPSC_SOURCE, ctx);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].officialPdfUrl, '');
    assert.ok(res.warnings.some((w) => /\/default\.aspx/i.test(w)));
  });

  // 11. ISRO targeted partial-document extraction
  await test('11. ISRO long-PDF page selection stays strictly capped at 20 pages and includes priority pages', () => {
    const isroCap = getMaxPdfPagesForSource('src-isro');
    assert.equal(isroCap, 20);
    const pages = selectTargetedPageNumbers(45, isroCap, [24, 25, 31]);
    assert.equal(pages.length, 20);
    for (const p of [1, 2, 3, 4, 24, 25, 31, 43, 44, 45]) {
      assert.ok(pages.includes(p), `Expected priority/anchor page ${p} to be selected`);
    }
  });

  // 12. PDF quality status
  await test('12. Long multi-page PDF truncated at cap reports partial quality and extractedPageNumbers', async () => {
    const sixPages = makeSimplePdf([
      'Page 1 banner notice text for ISRO recruitment advertisement.',
      'Page 2 RECRUITMENT OF SCIENTIST ENGINEER SC Advt No URSC:04:2026.',
      'Page 3 educational qualification details.',
      'Page 4 age limit details.',
      'Page 5 fee details.',
      'Page 6 closing date is 28-02-2027.',
    ]);
    const partial = await extractTextFromPdfBytes(sixPages, { maxPages: 3 });
    assert.equal(partial.status, 'extracted');
    assert.equal(partial.pdfQuality, 'partial');
    assert.equal(partial.isComplete, false);
    assert.equal(partial.truncated, true);
    assert.deepEqual(partial.extractedPageNumbers, [1, 2, 3]);
  });

  // 13. Provenance completeness
  await test('13. PDF-derived title and closing date retain full provenance metadata', () => {
    const pdfUrl = 'https://sbi.bank.in/webfiles/uploads/JA_2026.pdf';
    const page2 =
      'RECRUITMENT OF JUNIOR ASSOCIATES (CUSTOMER SUPPORT & SALES) (Advertisement No. CRPD/CR/2026-27/17) ONLINE REGISTRATION OF APPLICATION AND PAYMENT OF FEES: 11.08.2027 TO 31.08.2027';
    const out = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'English (959 KB)',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: pdfUrl,
        rawContent: page2,
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE,
      {
        pdfExtracted: true,
        pdfPages: [
          { pageNumber: 1, text: 'State Bank of India Recognised as World Best Consumer Bank' },
          { pageNumber: 2, text: page2 },
        ],
      }
    );
    assert.equal(out.extractedJob.title, 'RECRUITMENT OF JUNIOR ASSOCIATES (CUSTOMER SUPPORT & SALES)');
    assert.equal(out.evidence.title?.sourceUrl, pdfUrl);
    assert.equal(out.evidence.title?.pageNumber, 2);
    assert.equal(out.evidence.title?.location, 'pdf_page_2');
    assert.equal(out.evidence.title?.extractionMethod, 'deterministic_rule');
    assert.equal(out.evidence.applicationEndDate?.sourceUrl, pdfUrl);
    assert.equal(out.evidence.applicationEndDate?.pageNumber, 2);
    assert.equal(out.evidence.applicationStartDate?.pageNumber, 2);
  });

  // 14. No automatic publication & autoPublishAllowed: false
  await test('14. UPPSC missing PDF and incomplete SBI records never auto-publish; all 36 sources keep autoPublishAllowed=false', async () => {
    const allIntel = getAllSourceIntelligence();
    assert.equal(allIntel.length, 36);
    assert.equal(allIntel.filter((s) => s.autoPublishAllowed).length, 0);

    const decision = verifyCandidateEvidence(
      {
        sourceId: 'src-uppsc',
        advtNumber: 'A-6/E-1/2026',
        title: 'U. P. Judicial Service Civil Judge (Junior Division) Examination',
        officialUrl: 'https://uppsc.up.nic.in/OuterPages/View_Advertisement.aspx?ID=406&flag=E',
        officialPdfUrl: '',
        contentHash: 'h-uppsc',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        extractedJob: {
          applicationStartDate: '2026-11-20',
          applicationEndDate: '2027-01-02',
        },
        evidence: {
          title: {
            value: 'U. P. Judicial Service Civil Judge (Junior Division) Examination',
            sourceUrl: 'https://uppsc.up.nic.in/OuterPages/View_Advertisement.aspx?ID=406&flag=E',
            snippet: 'U. P. Judicial Service Civil Judge (Junior Division) Examination',
            confidence: 'high',
            extractionMethod: 'deterministic_rule',
          },
        },
        uncertainFields: ['officialPdfUrl'],
      },
      UPPSC_SOURCE,
      new Date('2026-12-24T12:00:00Z'),
      getApprovedHostnamesForSource('src-uppsc')
    );
    assert.equal(decision.verificationStatus, 'Pending Verification');
    assert.equal(decision.isPublished, false);

    // Dry-run pipeline never writes to repo
    const repo = new InMemoryScannerRepository();
    await runDiscoveryPipeline([SBI_SOURCE], repo, {
      dryRun: true,
      enablePdfExtraction: false,
      respectRobotsTxt: false,
      fetchFn: async () => new Response('<html><body><p>No active recruitment openings.</p></body></html>', { status: 200 }),
    });
    assert.equal(repo.jobs.size, 0);
  });

  console.log(`\nALL PHASE 4.13 TESTS PASSED: ${passed}/14`);
}

run().catch((err) => {
  console.error('PHASE 4.13 TEST FAILED:', err);
  process.exit(1);
});
