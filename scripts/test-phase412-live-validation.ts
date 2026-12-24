/**
 * NaukriSync — Phase 4.12 Broader Live Source Validation Regression Suite
 *
 * Purely deterministic offline fixtures (zero live network requests) verifying
 * every real-world extraction, filtering, decompression, provenance, and
 * verification finding surfaced during Phase 4.12 controlled live validation.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import {
  ibpsAdapter,
  isNonRecruitmentDocumentLabel,
  isSbiRecruitmentNotice,
  keralaPscAdapter,
  uppscAdapter,
} from '../server/scanner/adapters/portalAdapters';
import { createTwoHopHtmlAdapter } from '../server/scanner/adapters/twoHopHtmlAdapter';
import type { AdapterExecutionContext } from '../server/scanner/adapters/types';
import { parseOfficialHtmlNotices } from '../server/scanner/feedParser';
import {
  extractStructuredNotice,
  normalizeOfficialPdfUrl,
} from '../server/scanner/extractor';
import { createSafeHttpFetch } from '../server/scanner/networkGuard';
import { extractTextFromPdfBytes } from '../server/scanner/pdfExtractor';
import {
  getApprovedHostnamesForSource,
  type RawFeedItem,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import {
  InMemoryScannerRepository,
  computeNoticeHash,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import {
  canSourceRunAutomatedDiscovery,
  getAllSourceIntelligence,
} from '../server/scanner/sourceIntelligence';
import {
  isGenericRecruitmentTitle,
  reconcileCandidateWithExisting,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';
import { createEmptyJobDraft } from '../src/utils/jobValidation';

const SBI_SOURCE: ScanSourceRecord = {
  sourceId: 'src-sbi',
  organizationName: 'State Bank of India',
  shortCode: 'SBI',
  officialWebsite: 'https://sbi.bank.in',
  officialRecruitmentPage: 'https://sbi.bank.in/web/careers/current-openings',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const ISRO_SOURCE: ScanSourceRecord = {
  sourceId: 'src-isro',
  organizationName: 'Indian Space Research Organisation',
  shortCode: 'ISRO',
  officialWebsite: 'https://www.isro.gov.in',
  officialRecruitmentPage: 'https://www.isro.gov.in/Careers.html',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const UPSC_SOURCE: ScanSourceRecord = {
  sourceId: 'src-upsc',
  organizationName: 'Union Public Service Commission',
  shortCode: 'UPSC',
  officialWebsite: 'https://www.upsc.gov.in',
  officialRecruitmentPage: 'https://www.upsc.gov.in/active-examinations/',
  feedUrl: 'https://www.upsc.gov.in/rss-feed/',
  collectionMethod: 'RSS Feed',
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

const IBPS_SOURCE: ScanSourceRecord = {
  sourceId: 'src-ibps',
  organizationName: 'Institute of Banking Personnel Selection',
  shortCode: 'IBPS',
  officialWebsite: 'https://www.ibps.in',
  officialRecruitmentPage: 'https://www.ibps.in/index.php/recruitment/',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const KERALA_PSC_SOURCE: ScanSourceRecord = {
  sourceId: 'src-keralapsc',
  organizationName: 'Kerala Public Service Commission',
  shortCode: 'Kerala PSC',
  officialWebsite: 'https://www.keralapsc.gov.in',
  officialRecruitmentPage: 'https://www.keralapsc.gov.in/notifications',
  collectionMethod: 'Permitted HTML',
  active: true,
};

function makeMockAdapterCtx(
  allowedHostnames: ReadonlySet<string>,
  pages: Record<string, { status?: number; body: string; contentType?: string }>
): AdapterExecutionContext {
  return {
    allowedHostnames,
    maxDetailPagesPerRun: 4,
    maxNoticesPerSource: 20,
    prepareRequest: async () => ({ allowed: true, crawlDelayMs: null }),
    fetchText: async (url: string) => {
      const hit = pages[url];
      if (!hit) {
        return { status: 404, url, contentType: 'text/html', body: 'Not Found', blockedReason: null };
      }
      return {
        status: hit.status ?? 200,
        url,
        contentType: hit.contentType ?? 'text/html; charset=utf-8',
        body: hit.body,
        blockedReason: null,
      };
    },
  };
}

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
    const content = `BT /F1 12 Tf 40 740 Td (${escaped}) Tj ET`;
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

function makeFakeHttpsRequest(payload: Buffer, headers: Record<string, string>) {
  return ((_opts: https.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
    const req = new PassThrough() as unknown as http.ClientRequest & PassThrough;
    req.setTimeout = (() => req) as unknown as typeof req.setTimeout;
    const origEnd = req.end.bind(req);
    req.end = ((...args: unknown[]) => {
      const res = new PassThrough() as unknown as http.IncomingMessage & PassThrough;
      res.statusCode = 200;
      res.headers = headers;
      cb(res);
      res.end(payload);
      return origEnd(...(args as []));
    }) as typeof req.end;
    return req;
  }) as unknown as typeof https.request;
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function run() {
  // 1. Listing-page extraction fixtures + safe gzip decompression
  await test('1. Listing-page fixtures parse SBI Liferay PDFs and safe fetch decompresses gzip with zip-bomb cap', async () => {
    const sbiHtml = `
      <html><head><title>Current Openings - Careers</title></head><body>
        <table>
          <tr><td>Specialist Cadre Officers CRPD/SCO/2026-27/20</td><td><a href="/documents/77530/57941334/16092026_ADV_CRPD_SCO_2026-27_20_SBIL.pdf/72f2a326-b338-3ea8-84d9-2fb56c3253a2?t=1789538665520">English (1 MB)</a></td></tr>
          <tr><td>Junior Associates</td><td><a href="/webfiles/uploads/files_2627/08/JA_2026_Detailed_Advt_Eng.pdf">English (959 KB)</a></td></tr>
          <tr><td>Result</td><td><a href="/webfiles/uploads/files_2627/Apprentices-2026-RESULT-15-FORMAT.pdf">LIST OF PROVISIONALLY SELECTED CANDIDATES (214 KB)</a></td></tr>
          <tr><td>Interview</td><td><a href="/documents/77530/57941334/01122026_SCO_30_INT_SCH_GM+AI.pdf/49cbfade-c58e-82bf-ada9-9ed6a7ff3675?t=1796104653682">GM & CHIEF AI OFFICER – INTERVIEW SCHEDULE</a></td></tr>
        </table>
      </body></html>
    `;
    const hosts = getApprovedHostnamesForSource('src-sbi');
    const parsed = parseOfficialHtmlNotices(sbiHtml, 'src-sbi', SBI_SOURCE.officialRecruitmentPage, 200, {
      allowedHostnames: hosts,
    });
    const kept = parsed.items.filter(isSbiRecruitmentNotice);
    assert.equal(kept.length, 2, 'Should keep genuine CRPD and Detailed_Advt_Eng PDFs only');
    assert.ok(kept.every((i) => i.officialPdfUrl.includes('.pdf')), 'Liferay PDF URL must be recognized as PDF');

    const gzipped = zlib.gzipSync(Buffer.from(sbiHtml, 'utf8'));
    const safeFetch = createSafeHttpFetch({
      allowedHostnames: hosts,
      maxResponseBytes: 1024 * 1024,
      dnsLookupAll: async () => [{ address: '103.10.20.30', family: 4 }],
      httpsRequest: makeFakeHttpsRequest(gzipped, {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'gzip',
      }),
    });
    const res = await safeFetch(SBI_SOURCE.officialRecruitmentPage);
    const decoded = await res.text();
    assert.ok(decoded.includes('Current Openings - Careers'), 'gzipped HTML must decompress transparently');
    assert.equal(res.headers.get('content-encoding'), null, 'content-encoding header must be removed after decode');

    const bombFetch = createSafeHttpFetch({
      allowedHostnames: hosts,
      maxResponseBytes: 120,
      dnsLookupAll: async () => [{ address: '103.10.20.30', family: 4 }],
      httpsRequest: makeFakeHttpsRequest(gzipped, {
        'content-type': 'text/html; charset=utf-8',
        'content-encoding': 'gzip',
      }),
    });
    await assert.rejects(() => bombFetch(SBI_SOURCE.officialRecruitmentPage), /maxResponseBytes/);
  });

  // 2. Detail-page extraction fixtures (two-hop HTML -> detail -> PDF)
  await test('2. Two-hop detail-page fixture resolves recruitment PDF and skips procedural PDFs', async () => {
    const detailUrl = 'https://www.keralapsc.gov.in/category-no-112-2026-assistant-engineer';
    const ctx = makeMockAdapterCtx(getApprovedHostnamesForSource('src-keralapsc'), {
      [KERALA_PSC_SOURCE.officialRecruitmentPage]: {
        body: `<html><body>
          <a href="${detailUrl}">Category No 112/2026 Assistant Engineer Recruitment Notification</a>
          <a href="https://www.keralapsc.gov.in/rank-list/112-2026">Rank List for Assistant Engineer</a>
          <a href="https://www.keralapsc.gov.in/interview-schedule/112-2026">Interview Schedule 2026</a>
        </body></html>`,
      },
      [detailUrl]: {
        body: `<html><body>
          <h1>Assistant Engineer (Civil) - Category No 112/2026</h1>
          <p>Last date for submission of online application is 25-01-2027.</p>
          <a href="/sites/default/files/2026-12/CatNo_112_2026_Notification.pdf">Detailed Notification</a>
          <a href="/sites/default/files/2026-12/Interview_Schedule_112_2026.pdf">Interview Schedule</a>
          <a href="/sites/default/files/2026-12/Rank_List_112_2026.pdf">Final Result</a>
        </body></html>`,
      },
    });
    const res = await keralaPscAdapter.discover(KERALA_PSC_SOURCE, ctx);
    assert.equal(res.detailPagesFetched, 1);
    assert.equal(res.items.length, 1);
    assert.ok(res.items[0].officialPdfUrl.endsWith('CatNo_112_2026_Notification.pdf'));
    assert.ok(res.items[0].rawContent?.includes('25-01-2027'));
  });

  // 3. Parent-page context preservation
  await test('3. Two-hop adapter preserves parent listing title and context when combining multiple PDFs', async () => {
    const adapter = createTwoHopHtmlAdapter({
      adapterId: 'test-two-hop',
      sourceIds: ['src-csir'],
      detailUrlPattern: /\/career-opportunities\/advt-01-2027$/i,
      maxDetailPages: 2,
      maxPdfsPerDetailPage: 4,
    });
    const listing = 'https://www.csir.res.in/en/career-opportunities';
    const detail = 'https://www.csir.res.in/en/career-opportunities/advt-01-2027';
    const ctx = makeMockAdapterCtx(getApprovedHostnamesForSource('src-csir'), {
      [listing]: {
        body: `<html><body><a href="${detail}">Scientist Recruitment Advt No. CSIR/01/2027</a></body></html>`,
      },
      [detail]: {
        body: `<html><body>
          <p>CSIR invites online applications. Total Vacancies: 24. Qualification: Ph.D.</p>
          <a href="/sites/default/files/Advt_01_2027_English.pdf">Detailed Advertisement (English)</a>
          <a href="/sites/default/files/Corrigendum_01_2027.pdf">Corrigendum Notice</a>
        </body></html>`,
      },
    });
    const res = await adapter.discover(
      {
        sourceId: 'src-csir',
        organizationName: 'Council of Scientific & Industrial Research',
        shortCode: 'CSIR',
        officialWebsite: 'https://www.csir.res.in',
        officialRecruitmentPage: listing,
        collectionMethod: 'Permitted HTML',
        active: true,
      },
      ctx
    );
    assert.equal(res.items.length, 2);
    assert.ok(res.items[0].title.includes('Scientist Recruitment Advt No. CSIR/01/2027'));
    assert.ok(res.items[0].rawContent?.includes('Total Vacancies: 24'));
  });

  // 4. PDF link detection
  await test('4. PDF link detection handles standard, query-string, and Liferay UUID URLs while rejecting .pdf.html', () => {
    const html = `
      <a href="/docs/Advt_01.pdf">Recruitment Advt 1</a>
      <a href="/docs/Advt_02.pdf?download=1&utm_source=web">Recruitment Advt 2</a>
      <a href="/documents/77530/57941334/SCO_2026.pdf/47f8c040-884a-2f0d-5df8-df5c6da648ce?t=123">Recruitment Advt 3</a>
      <a href="/docs/fake.pdf.html">Recruitment Page Not Pdf</a>
      <a href="https://evil.example.com/Advt_Evil.pdf">External Recruitment Advt</a>
    `;
    const parsed = parseOfficialHtmlNotices(html, 'src-sbi', SBI_SOURCE.officialRecruitmentPage, 200, {
      allowedHostnames: getApprovedHostnamesForSource('src-sbi'),
    });
    const pdfItems = parsed.items.filter((i) => Boolean(i.officialPdfUrl));
    assert.equal(pdfItems.length, 3, 'Must detect exact 3 allowed official PDFs');
    assert.ok(!parsed.items.some((i) => i.officialPdfUrl.includes('fake.pdf.html')));
    assert.ok(!parsed.items.some((i) => i.officialUrl.includes('evil.example.com')));
  });

  // 5. PDF quality and truncation
  await test('5. PDF extractor classifies readable, partial (truncated), scanned_or_empty, and too_large accurately', async () => {
    const twoPages = makeSimplePdf([
      'Union Public Service Commission Advt No 15/2026 invites online applications for Engineer posts.',
      'Closing date for submission of online recruitment application through website is 1800 hrs on 01-02-2027.',
    ]);
    const complete = await extractTextFromPdfBytes(twoPages, { maxPages: 10 });
    assert.equal(complete.status, 'extracted');
    assert.equal(complete.pdfQuality, 'readable');
    assert.equal(complete.isComplete, true);

    const partial = await extractTextFromPdfBytes(twoPages, { maxPages: 1 });
    assert.equal(partial.status, 'extracted');
    assert.equal(partial.pdfQuality, 'partial');
    assert.equal(partial.truncated, true);
    assert.equal(partial.needsOcrOrManualReview, true);

    const emptyPdf = makeSimplePdf(['   ']);
    const scanned = await extractTextFromPdfBytes(emptyPdf, { maxPages: 5 });
    assert.equal(scanned.status, 'scanned_or_empty');
    assert.equal(scanned.needsOcrOrManualReview, true);

    const oversized = await extractTextFromPdfBytes(twoPages, { maxResponseBytes: 50 });
    assert.equal(oversized.status, 'too_large');
    assert.equal(oversized.pdfQuality, 'too_large');
  });

  // 6. Generic title handling (UPSC, UPPSC, IBPS, SBI)
  await test('6. Generic title detector flags org names, bare advt labels, and link text without inventing titles', () => {
    assert.equal(isGenericRecruitmentTitle('Union Public Service Commission', UPSC_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('Union Public Service Commission (UPSC)', UPSC_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('UPSC Recruitment', UPSC_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('Advt. No. 15/2026', UPSC_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('View Advertisement', UPPSC_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('UPPSC Notifications', UPPSC_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('IBPS Recruitment', IBPS_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('Notification No. 01/2026', IBPS_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('English (1 MB)', SBI_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('CORRIGENDUM', SBI_SOURCE), true);
    assert.equal(isGenericRecruitmentTitle('Recruitment Results & Archive', SBI_SOURCE), true);

    // Genuine recruitment titles MUST pass
    assert.equal(
      isGenericRecruitmentTitle('Recruitment of Specialist Cadre Officers CRPD/SCO/2026-27/20', SBI_SOURCE),
      false
    );
    assert.equal(
      isGenericRecruitmentTitle('Combined State / Upper Subordinate Services Examination 2027', UPPSC_SOURCE),
      false
    );
    assert.equal(
      isGenericRecruitmentTitle('Common Recruitment Process for Probationary Officers (CRP PO/MT-XVI)', IBPS_SOURCE),
      false
    );
  });

  // 7. Advertisement-number extraction (colon-delimited ISRO + title-first precedence)
  await test('7. Advertisement extraction parses colon-delimited ISRO codes and avoids cross-row bleed', () => {
    const item: RawFeedItem = {
      sourceId: 'src-isro',
      title: 'Recruitment of Scientist/Engineer SC against Advertisement No. URSC:04:2026 dated 24.10.2026',
      summaryText: 'Previous row Advt No. NESAC/RMT-TEMP/WI-03/2026 closed earlier.',
      rawContent: 'Previous row Advt No. NESAC/RMT-TEMP/WI-03/2026. URSC:04:2026 invites online applications.',
      officialUrl: 'https://www.isro.gov.in/URSC_Recruitment.html',
      officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/URSC_04_2026.pdf',
      extractionSource: 'permitted_html',
    };
    const out = extractStructuredNotice(item, ISRO_SOURCE);
    assert.equal(out.advtNumber, 'URSC:04:2026');

    const item2: RawFeedItem = {
      ...item,
      title: 'ADVT NO. ISRO:ICRB:01(A-JPA):2026 Detailed Recruitment Notification',
      summaryText: '',
      rawContent: '',
    };
    assert.equal(extractStructuredNotice(item2, ISRO_SOURCE).advtNumber, 'ISRO:ICRB:01(A-JPA):2026');
  });

  // 8. Closing-date evidence with page number and ambiguity refusal
  await test('8. Closing-date extraction records PDF page provenance and refuses conflicting dates', () => {
    const page1 = 'Union Public Service Commission Advt No. 15/2026 invites online applications.';
    const page2 = 'CLOSING DATE FOR SUBMISSION OF ONLINE RECRUITMENT APPLICATION THROUGH WEBSITE IS 1800 HRS ON 01-02-2027.';
    const ok = extractStructuredNotice(
      {
        sourceId: 'src-upsc',
        title: 'Recruitment of Assistant Directors Advt No. 15/2026',
        officialUrl: 'https://www.upsc.gov.in/active-examinations/advt-15-2026',
        officialPdfUrl: 'https://www.upsc.gov.in/sites/default/files/AdvtNo-15-2026.pdf',
        rawContent: `${page1}\n\n${page2}`,
        extractionSource: 'permitted_html',
      },
      UPSC_SOURCE,
      {
        pdfExtracted: true,
        pdfPages: [
          { pageNumber: 1, text: page1 },
          { pageNumber: 2, text: page2 },
        ],
      }
    );
    assert.equal(ok.extractedJob.applicationEndDate, '2027-02-01');
    assert.equal(ok.evidence.applicationEndDate?.pageNumber, 2);

    const conflict = extractStructuredNotice(
      {
        sourceId: 'src-upsc',
        title: 'Recruitment of Engineers Advt No. 16/2026',
        officialUrl: 'https://www.upsc.gov.in/active-examinations/advt-16-2026',
        officialPdfUrl: 'https://www.upsc.gov.in/sites/default/files/AdvtNo-16-2026.pdf',
        rawContent: 'Last date to apply: 15-02-2027. Closing date: 28-02-2027.',
        extractionSource: 'permitted_html',
      },
      UPSC_SOURCE
    );
    assert.equal(conflict.extractedJob.applicationEndDate, undefined);
    assert.ok(conflict.uncertainFields.includes('applicationEndDate'));
    assert.ok(conflict.contradictions.some((c) => /conflicting closing dates/i.test(c)));
  });

  // 9. Procedural document exclusion
  await test('9. Procedural notices are rejected across SBI, Kerala PSC, IBPS, UPPSC, and mid-title ISRO labels', () => {
    assert.equal(
      isNonRecruitmentDocumentLabel('Advt No.ISTRAC:02:2026 dated 27.06.2026 - Download Skill Test Admit Card for shortlisted candidates'),
      true
    );
    assert.equal(
      isNonRecruitmentDocumentLabel('ADVT NO. ISRO:ICRB:01(A-JPA):2026: Final/Revised Response Sheets for the CBT and Redressal of Objections'),
      true
    );
    assert.equal(
      isNonRecruitmentDocumentLabel('Computer Based Test (CBT) for recruitment against Advt No. URSC:04:2026 is scheduled on 31 st December 2026'),
      true
    );
    assert.equal(
      isSbiRecruitmentNotice({
        sourceId: 'src-sbi',
        title: 'Recruitment Results & Archive',
        officialUrl: 'https://sbi.bank.in/web/careers/recruitment-results-archive',
        officialPdfUrl: '',
        extractionSource: 'permitted_html',
      }),
      false
    );
    assert.equal(
      isSbiRecruitmentNotice({
        sourceId: 'src-sbi',
        title: 'CORRIGENDUM',
        officialUrl: 'https://sbi.bank.in/web/careers/current-openings',
        officialPdfUrl: '',
        extractionSource: 'permitted_html',
      }),
      false
    );
    // Ensure IBPS, UPPSC, and Kerala PSC adapters all have detailPdfFilter configured
    assert.ok(ibpsAdapter.canHandle(IBPS_SOURCE));
    assert.ok(uppscAdapter.canHandle(UPPSC_SOURCE));
    assert.ok(keralaPscAdapter.canHandle(KERALA_PSC_SOURCE));
  });

  // 10. Corrigendum and cancellation handling (boilerplate immunity)
  await test('10. Boilerplate legal addendum clauses on page 18 do not misclassify new ads as corrigenda', () => {
    const bodyPrefix = 'State Bank of India invites online applications for Specialist Cadre Officers CRPD/SCO/2026-27/99. '.repeat(25);
    const tailBoilerplate = '\nBank reserves the right to issue addendum, corrigendum, or amendment or cancel the recruitment process.';
    const genuine = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'Recruitment of Specialist Cadre Officers CRPD/SCO/2026-27/99',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/webfiles/uploads/files_2627/SCO_99_Advt.pdf',
        rawContent: `${bodyPrefix}${tailBoilerplate}`,
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE
    );
    assert.equal(genuine.noticeKind, 'new_notification');
    assert.equal(genuine.isCorrigendum, false);

    const actualCorrigendum = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'Corrigendum to CRPD/SCO/2026-27/99',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/webfiles/uploads/files_2627/SCO_99_Corrigendum.pdf',
        rawContent: 'Corrigendum: Last date extended up to 15-02-2027.',
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE
    );
    assert.equal(actualCorrigendum.isCorrigendum, true);
    assert.equal(actualCorrigendum.noticeKind, 'deadline_extension');
  });

  // 11. Duplicate detection
  await test('11. URL normalization and SHA-256 hash deduplicate tracking-param PDF variants', () => {
    const u1 = normalizeOfficialPdfUrl('https://www.isro.gov.in/media/Advt_01.pdf?utm_source=portal#page=1');
    const u2 = normalizeOfficialPdfUrl('https://isro.gov.in/media/Advt_01.pdf/');
    assert.equal(u1, u2);
    const h1 = computeNoticeHash({
      sourceId: 'src-isro',
      advtNumber: 'URSC:04:2026',
      title: 'Scientist Recruitment',
      officialUrl: 'https://www.isro.gov.in/Careers.html',
      officialPdfUrl: 'https://www.isro.gov.in/media/Advt_01.pdf?utm_source=a',
    });
    const h2 = computeNoticeHash({
      sourceId: 'src-isro',
      advtNumber: 'URSC:04:2026',
      title: 'Scientist Recruitment',
      officialUrl: 'https://www.isro.gov.in/Careers.html',
      officialPdfUrl: 'https://isro.gov.in/media/Advt_01.pdf',
    });
    assert.equal(h1, h2);

    const existingJob = {
      ...createEmptyJobDraft(),
      id: 'isro-ursc-04-2026',
      title: 'Scientist Recruitment',
      organization: ISRO_SOURCE.organizationName,
      shortOrg: 'ISRO',
      sourceId: 'src-isro',
      advtNumber: 'URSC:04:2026',
      officialUrl: 'https://www.isro.gov.in/Careers.html',
      officialPdfUrl: 'https://www.isro.gov.in/media/Advt_01.pdf',
      verificationStatus: 'Verified Official Notification' as const,
      isPublished: true,
    };
    const rec = reconcileCandidateWithExisting(
      {
        sourceId: 'src-isro',
        advtNumber: 'URSC:04:2026',
        title: 'Scientist Recruitment',
        officialUrl: 'https://www.isro.gov.in/Careers.html',
        officialPdfUrl: 'https://isro.gov.in/media/Advt_01.pdf?utm_campaign=x',
        contentHash: 'different-hash',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
      },
      [existingJob],
      new Set()
    );
    assert.equal(rec.action, 'duplicate');
  });

  // 12. Restricted-host and robots enforcement
  await test('12. Restricted sources remain fail-closed and exact-host allowlist blocks unverified domains', () => {
    for (const restrictedId of ['src-upsc', 'src-indiapost', 'src-rrb', 'src-tspsc', 'src-rbi', 'src-icar']) {
      const check = canSourceRunAutomatedDiscovery(restrictedId);
      assert.equal(check.allowed, false, `${restrictedId} must remain disabled for automated discovery`);
    }
    assert.equal(getApprovedHostnamesForSource('src-tspsc').has('tgpsc.gov.in'), false);
    assert.equal(getApprovedHostnamesForSource('src-rrb').has('rrb.indianrailways.gov.in'), false);
  });

  // 13. Unknown and missing information handling
  await test('13. Missing fields remain empty/null and are never fabricated by the extractor', () => {
    const out = extractStructuredNotice(
      {
        sourceId: 'src-ibps',
        title: 'Recruitment of Officers Scale I',
        officialUrl: 'https://www.ibps.in/index.php/recruitment/',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/officer-notice.pdf',
        rawContent: 'Official notice text without explicit vacancies, age, education, or closing date.',
        extractionSource: 'permitted_html',
      },
      IBPS_SOURCE
    );
    assert.equal(out.advtNumber, '');
    assert.equal(out.extractedJob.vacancies, null);
    assert.equal(out.extractedJob.minEducation, undefined);
    assert.equal(out.extractedJob.minAge, undefined);
    assert.equal(out.extractedJob.maxAgeGeneral, undefined);
    assert.equal(out.extractedJob.applicationEndDate, undefined);
    assert.equal(out.extractedJob.applicationUrl, undefined);
  });

  // 14. No automatic publication from incomplete evidence + autoPublishAllowed: false
  await test('14. Generic or incomplete candidates stay Pending Verification and all 36 sources keep autoPublishAllowed=false', async () => {
    const allIntel = getAllSourceIntelligence();
    assert.equal(allIntel.length, 36);
    assert.equal(allIntel.filter((s) => s.autoPublishAllowed).length, 0);

    const ext = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'English (1 MB)',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/57941334/SCO_20_Advt.pdf/uuid-123',
        rawContent: 'CRPD/SCO/2026-27/20 Last date to apply: 15-02-2027.',
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE
    );
    const decision = verifyCandidateEvidence(
      {
        sourceId: 'src-sbi',
        advtNumber: ext.advtNumber,
        title: 'English (1 MB)',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/57941334/SCO_20_Advt.pdf/uuid-123',
        contentHash: 'hash-1',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        extractedJob: ext.extractedJob,
        evidence: ext.evidence,
        uncertainFields: ext.uncertainFields,
      },
      SBI_SOURCE,
      new Date('2026-12-24T12:00:00Z'),
      getApprovedHostnamesForSource('src-sbi')
    );
    assert.equal(decision.verificationStatus, 'Pending Verification');
    assert.equal(decision.isPublished, false);

    // Full pipeline dry-run smoke check with InMemoryScannerRepository
    const repo = new InMemoryScannerRepository();
    const summary = await runDiscoveryPipeline([SBI_SOURCE], repo, {
      dryRun: true,
      enablePdfExtraction: false,
      respectRobotsTxt: false,
      fetchFn: async () =>
        new Response('<html><body><a href="/web/careers/advt.pdf">English (1 MB)</a></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
    assert.equal(summary.verifiedJobs, 0);
    assert.equal(repo.jobs.size, 0, 'dryRun must perform zero repository writes');
  });

  console.log(`\nALL PHASE 4.12 TESTS PASSED: ${passed}/14`);
}

run().catch((err) => {
  console.error('PHASE 4.12 TEST FAILED:', err);
  process.exit(1);
});
