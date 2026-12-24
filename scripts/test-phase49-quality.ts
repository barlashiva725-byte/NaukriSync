/**
 * NaukriSync — Phase 4.9 Regression Test Suite
 * Notice Quality, Multi-Page PDF Coverage, Provenance & Lifecycle Protection
 *
 * All tests run strictly offline against synthetic PDFs, fixtures, and
 * InMemoryScannerRepository (zero production Firestore writes, zero live sends).
 */

import assert from 'node:assert/strict';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import type { JobNotification } from '../src/types';
import { isIsroRecruitmentPdf, isRecruitmentNoticePdf } from '../server/scanner/adapters/portalAdapters';
import {
  classifyNoticeKind,
  extractStructuredNotice,
  extractWithGeminiIfConfigured,
} from '../server/scanner/extractor';
import { extractTextFromPdfBytes } from '../server/scanner/pdfExtractor';
import { getMaxPdfPagesForSource, type ScanSourceRecord } from '../server/scanner/scannerConfig';
import {
  InMemoryScannerRepository,
  computeNoticeHash,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import { getOfficialScanSources } from '../server/scanner/sourceRegistry';
import {
  reconcileCandidateWithExisting,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';

const FIXED_NOW = new Date('2026-12-23T12:00:00Z');

function makeMultiPagePdf(pageLines: string[][]): Uint8Array {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const numPages = pageLines.length;
  // Object layout: 1=Catalog, 2=Pages, 3=Font, then pairs (pageObj, contentObj)
  const objects: string[] = [];
  const pageRefs: string[] = [];
  for (let i = 0; i < numPages; i++) {
    pageRefs.push(`${4 + i * 2} 0 R`);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${numPages} >>\nendobj`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj');
  for (let i = 0; i < numPages; i++) {
    const pageObjId = 4 + i * 2;
    const contentObjId = pageObjId + 1;
    const lines = pageLines[i];
    const stream = ['BT', '/F1 11 Tf', '50 760 Td', '14 TL']
      .concat(lines.map((l) => `(${esc(l)}) Tj T*`))
      .concat(['ET'])
      .join('\n');
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj`
    );
    objects.push(`${contentObjId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj`);
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += obj + '\n';
  }
  const xrefOffset = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, 'ascii'));
}

function makeExistingJob(overrides: Partial<JobNotification>): JobNotification {
  return {
    ...createEmptyJobDraft(),
    id: 'isro-ursc-01-2026',
    title: 'ISRO Scientist/Engineer SC Recruitment 2026',
    organization: 'Indian Space Research Organisation',
    shortOrg: 'ISRO',
    sourceId: 'src-isro',
    advtNumber: 'ISRO:ICRB:01:2026',
    officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment01.html',
    officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_01_2026.pdf',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-01-20',
    vacancies: 40,
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    createdAt: FIXED_NOW.toISOString(),
    updatedAt: FIXED_NOW.toISOString(),
    ...overrides,
  };
}

const isroSource: ScanSourceRecord = getOfficialScanSources().find((s) => s.sourceId === 'src-isro')!;
const upscSource: ScanSourceRecord = getOfficialScanSources().find((s) => s.sourceId === 'src-upsc')!;
const csirSource: ScanSourceRecord = getOfficialScanSources().find((s) => s.sourceId === 'src-csir')!;

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function run() {
  await test('ISRO/CSIR PDF filter excludes interview schedules, panels, results, admit cards, bio-data, and declarations', () => {
    const excluded = [
      { url: 'https://www.isro.gov.in/media_isro/pdf/recruitmentNotice/2026/Dec/Panel_21122026.pdf', label: 'Panel' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/recruitmentNotice/2026/Nov/Schedule_of_Interview_17112026.pdf', label: 'Schedule of Interview' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/recruitmentNotice/2026/Nov/Bio_Data_Updated_17112026.pdf', label: 'Bio Data Form' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/recruitmentNotice/2026/Dec/Educational_qualification_Declaration_17122026.pdf', label: 'Documents to be submitted by shortlisted candidates' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/Selection_List_2026.pdf', label: 'Selection List for Technician B' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/Final_Result_2026.pdf', label: 'Final Result' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/Admit_Card_2026.pdf', label: 'Download Admit Card' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/Call_Letter_Interview.pdf', label: 'Call Letter' },
      { url: 'https://www.csir.res.in/sites/default/files/2024-10/result_group_iii.pdf', label: 'Group III Notice' },
    ];
    for (const pdf of excluded) {
      assert.equal(isIsroRecruitmentPdf(pdf), false, `Expected excluded: ${pdf.url} (${pdf.label})`);
      assert.equal(isRecruitmentNoticePdf(pdf), false, `Expected shared filter excluded: ${pdf.url}`);
    }
  });

  await test('PDF filter preserves genuine advertisements including unfamiliar titles, solar panel role, and corrigenda', () => {
    const included = [
      { url: 'https://www.isro.gov.in/media_isro/pdf/icrb_cs_2027.pdf', label: 'Scientist Engineer CS Advt 2027' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/AdvtNo-15-2026-Engl.pdf', label: 'Detailed Notification — Selection includes written test and interview' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/Corrigendum_URSC_02_2026.pdf', label: 'Corrigendum for Advertisement No. URSC:02:2026' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/Technician_B_Solar_Panel_Maintenance_Advt_2027.pdf', label: 'Technician B Solar Panel Maintenance' },
      { url: 'https://www.isro.gov.in/media_isro/pdf/Antariksha_Fellow_2027.pdf', label: 'Antariksha Young Fellow Opportunity 2027' },
    ];
    for (const pdf of included) {
      assert.equal(isIsroRecruitmentPdf(pdf), true, `Expected included: ${pdf.url} (${pdf.label})`);
    }
  });

  await test('Two-hop adapter skips detail page entirely when every PDF on it is procedural', async () => {
    const repo = new InMemoryScannerRepository();
    const summary = await runDiscoveryPipeline([isroSource], repo, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        if (url.endsWith('/Careers.html')) {
          return new Response(
            `<html><body>
              <a href="/URSCRecruitment2026_9.html">URSC Recruitment 2026 Updates</a>
            </body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        if (url.endsWith('/URSCRecruitment2026_9.html')) {
          return new Response(
            `<html><body>
              <a href="/media_isro/pdf/Panel_21122026.pdf">Panel</a>
              <a href="/media_isro/pdf/Schedule_of_Interview_17112026.pdf">Schedule of Interview</a>
            </body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        return new Response('Not Found', { status: 404 });
      },
      enablePdfExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(summary.newJobs, 0);
    assert.ok(summary.runs[0].warnings?.some((w) => /Excluded 2 non-recruitment/i.test(w)));
  });

  await test('Long multi-page PDF head+tail extraction reads closing date on final page and flags partial coverage', async () => {
    const pages: string[][] = Array.from({ length: 14 }, (_, idx) => {
      if (idx === 0) {
        return [
          'Union Public Service Commission',
          'Advertisement No. 18/2026',
          'Post Name: Senior Scientific Officer',
          'Total Vacancies: 25',
        ];
      }
      if (idx === 13) {
        return [
          'Important Dates and Closing Schedule',
          'Opening Date: 2026-12-10',
          'Last Date to Apply: 2027-02-15',
          'Age Limit: 21 to 35 years as on 2027-02-15',
        ];
      }
      return [`General Terms and Syllabus Annexure Section ${idx + 1} for official applicants.`];
    });
    const pdfBytes = makeMultiPagePdf(pages);
    const pdfRes = await extractTextFromPdfBytes(pdfBytes, { maxPages: 8 });
    assert.equal(pdfRes.status, 'extracted');
    assert.equal(pdfRes.totalPages, 14);
    assert.equal(pdfRes.pagesExtracted, 8);
    assert.deepEqual(pdfRes.extractedPageNumbers, [1, 2, 3, 4, 11, 12, 13, 14]);
    assert.equal(pdfRes.isComplete, false);
    assert.equal(pdfRes.truncated, true);
    assert.equal(pdfRes.needsOcrOrManualReview, true);
    assert.ok(pdfRes.text.includes('2027-02-15'), 'Expected closing date from page 14 to be extracted');

    const ext = extractStructuredNotice(
      {
        sourceId: upscSource.sourceId,
        title: 'UPSC Senior Scientific Officer Recruitment 2026',
        officialUrl: 'https://www.upsc.gov.in/active-examinations/sso-2026/',
        officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/sso_18_2026.pdf',
        rawContent: pdfRes.text,
        extractionSource: 'permitted_html',
      },
      upscSource,
      {
        extractedAt: FIXED_NOW.toISOString(),
        pdfExtracted: true,
        pdfPages: pdfRes.pages,
        pdfCoverage: {
          totalPages: pdfRes.totalPages,
          pagesExtracted: pdfRes.pagesExtracted,
          extractedPageNumbers: pdfRes.extractedPageNumbers ?? [],
          isComplete: Boolean(pdfRes.isComplete),
          truncated: Boolean(pdfRes.truncated),
        },
      }
    );
    assert.equal(ext.extractedJob.applicationEndDate, '2027-02-15');
    assert.equal(ext.evidence.applicationEndDate?.pageNumber, 14);
    assert.equal(ext.evidence.applicationEndDate?.location, 'pdf_page_14');
    assert.equal(ext.evidence.applicationEndDate?.fieldName, 'applicationEndDate');
    assert.equal(ext.evidence.applicationEndDate?.uncertainty, 'verified_pattern');
    assert.equal(ext.evidence.advtNumber?.pageNumber, 1);
    assert.equal(ext.extractionMetadata.pdfExtractionComplete, false);
    assert.equal(ext.extractionMetadata.pdfTruncated, true);
  });

  await test('Complete multi-page PDF under per-source cap marks isComplete=true and truncated=false', async () => {
    assert.ok(getMaxPdfPagesForSource('src-upsc') >= 22);
    assert.ok(getMaxPdfPagesForSource('src-unknown') <= 40);
    const pages: string[][] = Array.from({ length: 10 }, (_, idx) => {
      if (idx === 0) return ['Indian Space Research Organisation', 'Advt. No. ISRO:ICRB:05:2026'];
      if (idx === 9) return ['Last Date to Apply: 2027-03-01', 'Qualification: B.Tech in Mechanical Engineering'];
      return [`Page ${idx + 1} detailed terms, reservation rules, and examination centers across India.`];
    });
    const pdfRes = await extractTextFromPdfBytes(makeMultiPagePdf(pages), {
      maxPages: getMaxPdfPagesForSource('src-isro'),
    });
    assert.equal(pdfRes.status, 'extracted');
    assert.equal(pdfRes.totalPages, 10);
    assert.equal(pdfRes.pagesExtracted, 10);
    assert.equal(pdfRes.isComplete, true);
    assert.equal(pdfRes.truncated, false);
    assert.equal(pdfRes.needsOcrOrManualReview, false);

    const ext = extractStructuredNotice(
      {
        sourceId: isroSource.sourceId,
        title: 'ISRO Scientist Engineer Mechanical 2026',
        officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment05.html',
        officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_05_2026.pdf',
        rawContent: pdfRes.text,
        extractionSource: 'permitted_html',
      },
      isroSource,
      {
        extractedAt: FIXED_NOW.toISOString(),
        pdfExtracted: true,
        pdfPages: pdfRes.pages,
        pdfCoverage: {
          totalPages: pdfRes.totalPages,
          pagesExtracted: pdfRes.pagesExtracted,
          extractedPageNumbers: pdfRes.extractedPageNumbers ?? [],
          isComplete: Boolean(pdfRes.isComplete),
          truncated: Boolean(pdfRes.truncated),
        },
      }
    );
    assert.equal(ext.evidence.applicationEndDate?.pageNumber, 10);
    assert.equal(ext.evidence.applicationEndDate?.location, 'pdf_page_10');
    assert.equal(ext.extractionMetadata.pdfExtractionComplete, true);
  });

  await test('Missing closing date on truncated PDF stays Pending Verification with incomplete extraction warning', () => {
    const ext = extractStructuredNotice(
      {
        sourceId: upscSource.sourceId,
        title: 'UPSC Engineering Services Examination 2027',
        officialUrl: 'https://www.upsc.gov.in/active-examinations/ese-2027/',
        officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/ese_2027.pdf',
        rawContent: 'Union Public Service Commission Advt No. 04/2027 Qualification: Graduate',
        extractionSource: 'permitted_html',
      },
      upscSource,
      {
        extractedAt: FIXED_NOW.toISOString(),
        pdfExtracted: true,
        pdfCoverage: {
          totalPages: 45,
          pagesExtracted: 30,
          extractedPageNumbers: Array.from({ length: 30 }, (_, i) => i + 1),
          isComplete: false,
          truncated: true,
        },
      }
    );
    const decision = verifyCandidateEvidence(
      {
        ...ext,
        sourceId: upscSource.sourceId,
        title: 'UPSC Engineering Services Examination 2027',
        officialUrl: 'https://www.upsc.gov.in/active-examinations/ese-2027/',
        officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/ese_2027.pdf',
        contentHash: 'hash-ese-2027',
        verificationStatus: 'Pending Verification',
      },
      upscSource,
      FIXED_NOW
    );
    assert.equal(decision.decisionStatus, 'Pending Verification');
    assert.equal(decision.isPublished, false);
    assert.ok(decision.reasons.some((r) => /PDF extraction was incomplete/i.test(r)));
  });

  await test('Boilerplate cancellation clause deep in long PDF stays new_notification while real cancellation is detected', () => {
    const longAdText =
      'Union Public Service Commission\nAdvt No. 15/2026\nApplications invited for various posts.\n' +
      'Detailed eligibility and syllabus conditions.\n'.repeat(80) +
      'Note: The Commission reserves the right to cancel the examination at any stage without assigning any reason.';
    assert.equal(classifyNoticeKind(longAdText, { title: 'UPSC Recruitment Advertisement 15/2026' }), 'new_notification');

    const realCancelText =
      'Cancellation Notice: Recruitment Advertisement No. 09/2026 is hereby cancelled due to administrative reasons.';
    assert.equal(classifyNoticeKind(realCancelText, { title: 'Cancellation Notice for Advt 09/2026' }), 'cancellation');
  });

  await test('AI-assisted evidence is marked ai_unverified and aiSummary never enters evidence map', async () => {
    const base = extractStructuredNotice(
      {
        sourceId: isroSource.sourceId,
        title: 'ISRO Technical Assistant Recruitment 2026',
        officialUrl: 'https://www.isro.gov.in/URSC_Recruitment03.html',
        officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/ursc_03_2026.pdf',
        rawContent: 'Advt No. URSC:03:2026. Applications invited for technical roles.',
        extractionSource: 'permitted_html',
      },
      isroSource,
      { extractedAt: FIXED_NOW.toISOString(), pdfExtracted: false }
    );
    const enriched = await extractWithGeminiIfConfigured(
      'Advt No. URSC:03:2026. Last date 2027-02-01. 12 vacancies.',
      base,
      'https://www.isro.gov.in/media_isro/pdf/ursc_03_2026.pdf',
      {
        client: {
          models: {
            generateContent: async () => ({
              text: JSON.stringify({
                vacancies: 12,
                applicationEndDate: '2027-02-01',
                aiSummary: 'Summary generated by model.',
              }),
            }),
          },
        },
      }
    );
    assert.equal(enriched.usedAiExtraction, true);
    assert.equal(enriched.evidence.vacancies?.extractionMethod, 'gemini_assisted');
    assert.equal(enriched.evidence.vacancies?.uncertainty, 'ai_unverified');
    assert.equal(enriched.evidence.vacancies?.location, 'ai_extraction_unverified');
    assert.equal('aiSummary' in enriched.evidence, false);
    assert.equal(enriched.aiSummary, 'Summary generated by model.');
  });

  await test('Duplicate PDF URL normalization, post-app protection, and advt-year vacancy guard', () => {
    // 1. Advt year R&A/01/2022 must NOT become vacancies=2022
    const csirExt = extractStructuredNotice(
      {
        sourceId: csirSource.sourceId,
        title: 'Vacancies for Technical Assistants wide Adv no. : R&A/01/2022',
        officialUrl: 'https://www.csir.res.in/en/technical-assistant-career-opportunities/recruitment',
        officialPdfUrl: 'https://www.csir.res.in/sites/default/files/2024-10/advt_ra_01_2022.pdf',
        rawContent: 'Posts 2022 reference adv/2022 notification only.',
        extractionSource: 'permitted_html',
      },
      csirSource,
      { extractedAt: FIXED_NOW.toISOString(), pdfExtracted: false }
    );
    assert.notEqual(csirExt.extractedJob.vacancies, 2022);

    // 2. Duplicate PDF with tracking params & www apex shift still deduplicates
    const existing = makeExistingJob({
      officialPdfUrl: 'https://isro.gov.in/media_isro/pdf/icrb_01_2026.pdf',
    });
    const dupReconcile = reconcileCandidateWithExisting(
      {
        sourceId: 'src-isro',
        advtNumber: '',
        title: 'ISRO Scientist/Engineer SC Update',
        officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment01.html',
        officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_01_2026.pdf?utm_source=portal#page=1',
        contentHash: 'different-hash-due-to-title',
        isCorrigendum: false,
        noticeKind: 'new_notification',
        verificationStatus: 'Pending Verification',
      },
      [existing],
      new Set()
    );
    assert.equal(dupReconcile.action, 'duplicate');
    assert.equal(dupReconcile.matchedJobId, existing.id);

    // 3. Post-application notice (interview schedule / result / panel) NEVER creates new job or reactivates Expired/Cancelled
    const expiredJob = makeExistingJob({
      id: 'isro-expired-01',
      verificationStatus: 'Expired',
      recruitmentStatus: 'Closed',
      applicationEndDate: '2026-11-01',
    });
    const cancelledJob = makeExistingJob({
      id: 'isro-cancelled-01',
      verificationStatus: 'Cancelled',
      recruitmentStatus: 'Cancelled',
      isPublished: false,
    });
    const postAppCandidate = {
      sourceId: 'src-isro',
      advtNumber: 'ISRO:ICRB:01:2026',
      title: 'Schedule of Interview for Scientist/Engineer SC',
      officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment01.html',
      officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/Schedule_of_Interview_17112026.pdf',
      contentHash: 'post-app-hash',
      isCorrigendum: false,
      noticeKind: 'post_application_notice' as const,
      verificationStatus: 'Pending Verification' as const,
    };
    const postRec = reconcileCandidateWithExisting(postAppCandidate, [expiredJob, cancelledJob], new Set());
    assert.equal(postRec.action, 'duplicate');
    assert.equal(postRec.updatedFields, undefined);
    const postDec = verifyCandidateEvidence(postAppCandidate, isroSource, FIXED_NOW);
    assert.equal(postDec.decisionStatus, 'Rejected');
    assert.equal(postDec.isPublished, false);

    // 4. Corrigendum / deadline extension on Expired job refuses automatic reactivation
    const extRec = reconcileCandidateWithExisting(
      {
        sourceId: 'src-isro',
        advtNumber: 'ISRO:ICRB:01:2026',
        title: 'Corrigendum: Last date extended to 2027-02-28',
        officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment01.html',
        officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_01_ext.pdf',
        contentHash: 'ext-hash-expired',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-02-28' },
      },
      [expiredJob],
      new Set()
    );
    assert.equal(extRec.action, 'corrigendum_update');
    assert.equal(extRec.updatedFields?.applicationEndDate, undefined);
    assert.equal(extRec.updatedFields?.verificationStatus, undefined);
  });

  await test('End-to-end pipeline isolates partial source failure, skips post-app notices, and tracks complete/partial PDF stats', async () => {
    const rbiSource = getOfficialScanSources().find((s) => s.sourceId === 'src-rbi')!;
    const validPdf = makeMultiPagePdf([
      [
        'Indian Space Research Organisation',
        'Advt. No. ICRB/49/2026',
        'Post Name: Scientist Engineer SC',
        'Total Vacancies: 18',
      ],
      [
        'Opening Date: 2026-12-15',
        'Last Date to Apply: 2027-02-20',
        'Age Limit: 18 to 30 years as on 2027-02-20',
        'Qualification: B.Tech in Computer Science',
      ],
    ]);
    const repo = new InMemoryScannerRepository();
    const summary = await runDiscoveryPipeline([rbiSource, isroSource], repo, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('rbi.org.in')) return new Response('Teapot blocked', { status: 418 });
        if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        if (url.endsWith('/Careers.html')) {
          return new Response(
            `<html><body>
              <a href="/ICRB_Recruitment49.html">ICRB Scientist Engineer Recruitment 2026</a>
            </body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        if (url.endsWith('/ICRB_Recruitment49.html')) {
          return new Response(
            `<html><body>
              <a href="/media_isro/pdf/icrb_49_2026.pdf">Scientist Engineer SC Advt 2026</a>
              <a href="/media_isro/pdf/Panel_21122026.pdf">Selection Panel 2026</a>
            </body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        if (url.endsWith('icrb_49_2026.pdf')) {
          return new Response(Buffer.from(validPdf), { status: 200, headers: { 'content-type': 'application/pdf' } });
        }
        return new Response('Not Found', { status: 404 });
      },
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(summary.sourcesSkipped, 1);
    assert.equal(summary.sourcesAttempted, 1);
    assert.equal(summary.sourcesSucceeded, 1);
    assert.equal(summary.runs.find((r) => r.sourceId === 'src-rbi')?.status, 'skipped_policy');
    assert.equal(summary.newJobs, 1);
    assert.equal(summary.verifiedJobs, 1);
    assert.equal(summary.pdfStats.extracted, 1);
    assert.equal(summary.pdfStats.completeExtractions, 1);
    assert.equal(summary.pdfStats.partialExtractions, 0);
    // Ensure hash dedup works identically with tracking params
    const h1 = computeNoticeHash({
      sourceId: 'src-isro',
      advtNumber: 'ICRB/49/2026',
      title: 'ICRB Scientist Engineer Recruitment 2026',
      officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment49.html',
      officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_49_2026.pdf',
    });
    const h2 = computeNoticeHash({
      sourceId: 'src-isro',
      advtNumber: 'ICRB/49/2026',
      title: 'ICRB Scientist Engineer Recruitment 2026',
      officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment49.html',
      officialPdfUrl: 'https://isro.gov.in/media_isro/pdf/icrb_49_2026.pdf?utm_medium=rss#page=2',
    });
    assert.equal(h1, h2);
  });

  console.log(`ALL ${passed} PHASE 4.9 QUALITY & RELIABILITY TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
