/**
 * Phase 4.10 Regression Suite — Closing-Date Accuracy, Context-Aware Notice
 * Classification, Scanned/Oversized PDF Quality & Evidence-Backed Verification
 *
 * Strictly offline (mocked fetch + synthetic PDF buffers + in-memory repository).
 * Zero production Firestore writes, zero live HTTP calls, zero notifications sent.
 */

import assert from 'node:assert/strict';
import {
  isIsroRecruitmentPdf,
  isNonRecruitmentDocumentLabel,
} from '../server/scanner/adapters/portalAdapters';
import {
  classifyDocumentByContext,
  extractApplicationClosingDate,
  extractStructuredNotice,
  normalizeOfficialPdfUrl,
} from '../server/scanner/extractor';
import {
  extractTextFromPdfBytes,
  fetchAndExtractOfficialPdf,
  type PdfPageText,
} from '../server/scanner/pdfExtractor';
import type { RawFeedItem, ScanSourceRecord } from '../server/scanner/scannerConfig';
import { verifyCandidateEvidence } from '../server/scanner/verifier';

const SOURCE_UPSC: ScanSourceRecord = {
  sourceId: 'src-upsc',
  organizationName: 'Union Public Service Commission',
  shortCode: 'UPSC',
  officialWebsite: 'https://upsc.gov.in',
  officialRecruitmentPage: 'https://www.upsc.gov.in/whats-new',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const SOURCE_ISRO: ScanSourceRecord = {
  sourceId: 'src-isro',
  organizationName: 'Indian Space Research Organisation',
  shortCode: 'ISRO',
  officialWebsite: 'https://www.isro.gov.in',
  officialRecruitmentPage: 'https://www.isro.gov.in/Careers.html',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const SOURCE_CSIR: ScanSourceRecord = {
  sourceId: 'src-csir',
  organizationName: 'Council of Scientific & Industrial Research',
  shortCode: 'CSIR',
  officialWebsite: 'https://www.csir.res.in',
  officialRecruitmentPage: 'https://www.csir.res.in/career-opportunities/recruitment',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const FIXED_NOW = new Date('2026-12-24T05:00:00.000Z');

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function main() {
  // 1. Exact UPSC closing-date wording (page 6 & page 14, multi-line)
  await test('Extracts exact UPSC multi-line closing-date wording with page 6 provenance', () => {
    const page6 =
      'CLOSING DATE FOR SUBMISSION OF ONLINE RECRUITMENT APPLICATION\n' +
      'THROUGH WEBSITE IS 1800 HRS ON 01-01-2027.';
    const page14 =
      '3. LAST DATE FOR SUBMISSION OF APPLICATIONS:\n' +
      'The closing date for submission of online recruitment application through website\n' +
      'is 1800 Hrs on 01-01-2027.';
    const pages: PdfPageText[] = [
      { pageNumber: 1, text: 'ADVERTISEMENT NO. 15/2026\nUNION PUBLIC SERVICE COMMISSION' },
      { pageNumber: 6, text: page6 },
      {
        pageNumber: 9,
        text: 'reservation claim till the last date of receiving Representation after uploading',
      },
      { pageNumber: 14, text: page14 },
    ];
    const combined = pages.map((p) => p.text).join('\n\n');

    const direct = extractApplicationClosingDate(combined);
    assert.equal(direct.date, '2027-01-01');
    assert.deepEqual(direct.ambiguousDates, []);
    assert.match(direct.snippet, /1800 HRS ON 01-01-2027/i);

    const item: RawFeedItem = {
      sourceId: SOURCE_UPSC.sourceId,
      title: 'UPSC Specialist Grade III Recruitment 2026',
      officialUrl: 'https://www.upsc.gov.in/whats-new',
      officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/AdvtNo-15-2026-Engl-111226.pdf',
      rawContent: combined,
      extractionSource: 'permitted_html',
    };
    const ext = extractStructuredNotice(item, SOURCE_UPSC, {
      extractedAt: FIXED_NOW.toISOString(),
      pdfExtracted: true,
      pdfPages: pages,
      pdfCoverage: {
        totalPages: 22,
        pagesExtracted: 22,
        extractedPageNumbers: Array.from({ length: 22 }, (_, i) => i + 1),
        isComplete: true,
        truncated: false,
      },
    });
    assert.equal(ext.extractedJob.applicationEndDate, '2027-01-01');
    assert.equal(ext.evidence.applicationEndDate?.pageNumber, 6);
    assert.equal(ext.evidence.applicationEndDate?.location, 'pdf_page_6');
    assert.equal(ext.evidence.applicationEndDate?.extractionMethod, 'deterministic_rule');
    assert.equal(ext.evidence.applicationEndDate?.uncertainty, 'verified_pattern');
    assert.equal(ext.advtNumber, '15/2026');
    assert.equal(ext.evidence.advtNumber?.pageNumber, 1);
    assert.equal(ext.aiSummary, null);
  });

  // 2. Misleading dates MUST NOT be extracted as closing date
  await test('Refuses to treat exam, interview, representation, printing, or hard-copy dates as closing date', () => {
    const misleadingSamples = [
      'Date of Examination: 15-02-2027. Written test will be conducted nationwide.',
      'Interview date: 20-03-2027 at New Delhi headquarters.',
      'Last date for receiving representation against tentative answer key: 12-01-2027.',
      'Last date for printing of the completely submitted online application is 05-01-2027.',
      'Last date for document submission / hard copy receipt: 18-01-2027.',
      'Admit card release date: 02-02-2027.',
    ];
    for (const sample of misleadingSamples) {
      const res = extractApplicationClosingDate(sample);
      assert.equal(res.date, null, `Should NOT extract closing date from: ${sample}`);
    }
  });

  // 3. Ambiguous / conflicting closing dates refuse to guess
  await test('Refuses to guess when conflicting distinct closing dates appear', () => {
    const text =
      'Closing date for submission of online recruitment application through website is 1800 Hrs on 01-01-2027.\n' +
      'Last date to apply: 15-01-2027.';
    const res = extractApplicationClosingDate(text);
    assert.equal(res.date, null);
    assert.deepEqual(res.ambiguousDates, ['2027-01-01', '2027-01-15']);

    const item: RawFeedItem = {
      sourceId: SOURCE_UPSC.sourceId,
      title: 'Conflicting Deadline Test Recruitment 2026',
      officialUrl: 'https://www.upsc.gov.in/whats-new',
      officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/test-conflict.pdf',
      rawContent: `Advt. No. 20/2026\n${text}`,
      extractionSource: 'permitted_html',
    };
    const ext = extractStructuredNotice(item, SOURCE_UPSC, { extractedAt: FIXED_NOW.toISOString() });
    assert.equal(ext.extractedJob.applicationEndDate, undefined);
    assert.ok(ext.uncertainFields.includes('applicationEndDate'));
    assert.ok(ext.contradictions.some((c) => /Multiple conflicting closing dates/i.test(c)));
  });

  // 4. Closing date on a later PDF page maps to exact page number
  await test('Maps closing date on page 12 of 12 to exact pageNumber 12', () => {
    const pages: PdfPageText[] = [
      { pageNumber: 1, text: 'Detailed Advertisement No. 08/2026 — Invites online applications.' },
      { pageNumber: 12, text: 'Last date for submission of online application is 23:59 Hrs on 28-02-2027.' },
    ];
    const ext = extractStructuredNotice(
      {
        sourceId: SOURCE_ISRO.sourceId,
        title: 'Engineer Recruitment Advt 08/2026',
        officialUrl: 'https://www.isro.gov.in/Careers.html',
        officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/advt_08_2026.pdf',
        rawContent: pages.map((p) => p.text).join('\n\n'),
        extractionSource: 'permitted_html',
      },
      SOURCE_ISRO,
      {
        extractedAt: FIXED_NOW.toISOString(),
        pdfExtracted: true,
        pdfPages: pages,
      }
    );
    assert.equal(ext.extractedJob.applicationEndDate, '2027-02-28');
    assert.equal(ext.evidence.applicationEndDate?.pageNumber, 12);
    assert.equal(ext.evidence.applicationEndDate?.location, 'pdf_page_12');
  });

  // 5. ISRO TAForm_17122026.pdf & CSIR marks.pdf / result_group_iii.pdf exclusion
  await test('Excludes ISRO TAForm_17122026.pdf by both filename and first-page heading, plus CSIR marks.pdf and result_group_iii.pdf', () => {
    assert.equal(isNonRecruitmentDocumentLabel('TAForm_17122026.pdf'), true);
    assert.equal(
      isIsroRecruitmentPdf({
        url: 'https://www.isro.gov.in/media_isro/pdf/TAForm_17122026.pdf',
        label: 'TAForm_17122026.pdf',
      }),
      false
    );
    assert.equal(isNonRecruitmentDocumentLabel('marks.pdf'), true);
    assert.equal(isNonRecruitmentDocumentLabel('result_group_iii.pdf'), true);

    // Even with an ambiguous filename, real first-page heading classifies as post_application_procedural
    const byFirstPage = classifyDocumentByContext({
      title: 'Document Attachment',
      officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/doc_2026.pdf',
      firstPageText:
        'GOVERNMENT OF INDIA\nINDIAN SPACE RESEARCH ORGANISATION\nBENGALURU\n' +
        'TA CLAIM OF THE CANDIDATES CALLED FOR INTERVIEW FOR THE POST OF SCIENTIST/ENGINEER\n' +
        'Particulars of journey performed :- Ticket No. (enclosed)\nFOR OFFICE USE ONLY',
      parentPageContext: 'Recruitment of Scientist/Engineer SC',
    });
    assert.equal(byFirstPage.classification, 'post_application_procedural');
    assert.equal(byFirstPage.isSupplementaryEvidence, true);
    assert.equal(byFirstPage.confidence, 'high');
  });

  // 6. Genuine recruitment PDF overrides ambiguous filename
  await test('Includes genuine recruitment PDF when first page clearly invites online applications', () => {
    const cls = classifyDocumentByContext({
      title: 'Detailed Notice',
      officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/notice_doc.pdf',
      firstPageText:
        'UNION PUBLIC SERVICE COMMISSION\nADVERTISEMENT NO. 15/2026\n' +
        'INVITES ONLINE RECRUITMENT APPLICATIONS FOR DIRECT RECRUITMENT',
    });
    assert.equal(cls.classification, 'recruitment_advertisement');
    assert.equal(cls.isSupplementaryEvidence, false);
    assert.equal(cls.confidence, 'high');
  });

  // 7. Scanned/image-only, empty_body, corrupt, not_pdf, and too_large PDF quality classification
  await test('Accurately classifies empty_body, not_pdf, corrupt, and too_large PDF responses', async () => {
    const emptyRes = await extractTextFromPdfBytes(new Uint8Array(0));
    assert.equal(emptyRes.status, 'failed');
    assert.equal(emptyRes.failureKind, 'empty_body');
    assert.equal(emptyRes.pdfQuality, 'empty_body');
    assert.equal(emptyRes.needsOcrOrManualReview, true);

    const notPdfRes = await extractTextFromPdfBytes(Buffer.from('<html>error page</html>'));
    assert.equal(notPdfRes.status, 'not_pdf');
    assert.equal(notPdfRes.failureKind, 'not_pdf');
    assert.equal(notPdfRes.pdfQuality, 'not_pdf');

    const corruptRes = await extractTextFromPdfBytes(Buffer.from('%PDF-1.7\ncorrupted-xref-trailer-body'));
    assert.equal(corruptRes.status, 'failed');
    assert.equal(corruptRes.pdfQuality, 'corrupt');
    assert.equal(corruptRes.needsOcrOrManualReview, true);

    const hugeBuf = new Uint8Array(1024);
    hugeBuf.set(Buffer.from('%PDF-1.7'));
    const tooLargeBufRes = await extractTextFromPdfBytes(hugeBuf, { maxResponseBytes: 512 });
    assert.equal(tooLargeBufRes.status, 'too_large');
    assert.equal(tooLargeBufRes.failureKind, 'too_large');
    assert.equal(tooLargeBufRes.pdfQuality, 'too_large');
    assert.equal(tooLargeBufRes.truncated, true);

    // Simulate createSafeHttpFetch throwing maxResponseBytes (like CSIR marks.pdf 5.61 MB > 5.0 MB)
    const throwingFetch = async () => {
      throw new Error(
        'Response exceeded maxResponseBytes (5609065 > 5242880) for https://www.csir.res.in/sites/default/files/2024-10/marks.pdf'
      );
    };
    const fetchTooLarge = await fetchAndExtractOfficialPdf(
      'https://www.csir.res.in/sites/default/files/2024-10/marks.pdf',
      throwingFetch as unknown as typeof fetch,
      { allowedHostnames: new Set(['www.csir.res.in', 'csir.res.in']) }
    );
    assert.equal(fetchTooLarge.status, 'too_large');
    assert.equal(fetchTooLarge.failureKind, 'too_large');
    assert.equal(fetchTooLarge.pdfQuality, 'too_large');
    assert.equal(fetchTooLarge.truncated, true);
    assert.equal(fetchTooLarge.needsOcrOrManualReview, true);

    // Unreadable PDF classification stays unreadable_pending_review without guessing
    const unreadable = classifyDocumentByContext({
      title: 'Notification Attachment',
      officialPdfUrl: 'https://www.csir.res.in/sites/default/files/2024-06/scan.pdf',
      pdfUnreadable: true,
    });
    assert.equal(unreadable.classification, 'unreadable_pending_review');
    assert.equal(unreadable.confidence, 'low');
  });

  // 8. Generic org-name / link-label title stays Pending Verification
  await test('Holds generic organization-name or link-label titles as Pending Verification', () => {
    const base = {
      sourceId: SOURCE_UPSC.sourceId,
      advtNumber: '15/2026',
      officialUrl: 'https://www.upsc.gov.in/whats-new',
      officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/12/AdvtNo-15-2026-Engl-111226.pdf',
      contentHash: 'hash-upsc-15',
      isCorrigendum: false,
      noticeKind: 'new_notification' as const,
      verificationStatus: 'Pending Verification' as const,
      extractedJob: { applicationEndDate: '2027-01-01' },
      evidence: {
        title: {
          value: 'Union Public Service Commission',
          sourceUrl: 'https://www.upsc.gov.in/whats-new',
          snippet: 'Union Public Service Commission',
          confidence: 'high' as const,
          extractionMethod: 'deterministic_rule' as const,
        },
        officialPdfUrl: {
          value: 'https://www.upsc.gov.in/uploads/2026/12/AdvtNo-15-2026-Engl-111226.pdf',
          sourceUrl: 'https://www.upsc.gov.in/whats-new',
          snippet: 'PDF',
          confidence: 'high' as const,
          extractionMethod: 'deterministic_rule' as const,
        },
      },
      uncertainFields: [],
      usedAiExtraction: false,
    };

    const orgTitleDecision = verifyCandidateEvidence(
      { ...base, title: 'Union Public Service Commission' },
      SOURCE_UPSC,
      FIXED_NOW
    );
    assert.equal(orgTitleDecision.verificationStatus, 'Pending Verification');
    assert.equal(orgTitleDecision.isPublished, false);

    const viewAdvtDecision = verifyCandidateEvidence(
      { ...base, title: 'View Advertisement' },
      SOURCE_UPSC,
      FIXED_NOW
    );
    assert.equal(viewAdvtDecision.verificationStatus, 'Pending Verification');
    assert.equal(viewAdvtDecision.isPublished, false);
  });

  // 9. CSIR listing snippet mentioning UPSC does not cause false org mismatch
  await test('CSIR notice mentioning another agency in listing snippet stays org-consistent', () => {
    const ext = extractStructuredNotice(
      {
        sourceId: SOURCE_CSIR.sourceId,
        title: 'CSIR Vacancies for Technical Assistants Adv No. R&A/01/2022',
        summaryText: 'CSIR Combined Admin Exam; SO & ASO Recruitment through UPSC Pratibha Setu Portal',
        officialUrl: 'https://www.csir.res.in/en/technical-assistant-career-opportunities/recruitment',
        officialPdfUrl: 'https://www.csir.res.in/sites/default/files/2024-06/Notification-examination.pdf',
        extractionSource: 'permitted_html',
      },
      SOURCE_CSIR,
      { extractedAt: FIXED_NOW.toISOString() }
    );
    assert.equal(ext.mentionedOrganization, 'Council of Scientific & Industrial Research');
    const decision = verifyCandidateEvidence(
      {
        sourceId: SOURCE_CSIR.sourceId,
        advtNumber: 'R&A/01/2022',
        title: 'CSIR Vacancies for Technical Assistants Adv No. R&A/01/2022',
        officialUrl: 'https://www.csir.res.in/en/technical-assistant-career-opportunities/recruitment',
        officialPdfUrl: 'https://www.csir.res.in/sites/default/files/2024-06/Notification-examination.pdf',
        contentHash: 'hash-csir',
        isCorrigendum: false,
        noticeKind: 'new_notification',
        verificationStatus: 'Pending Verification',
        extractedJob: ext.extractedJob,
        evidence: ext.evidence,
        uncertainFields: ext.uncertainFields,
        usedAiExtraction: false,
        mentionedOrganization: ext.mentionedOrganization,
      },
      SOURCE_CSIR,
      FIXED_NOW
    );
    assert.equal(decision.organizationConsistent, true);
  });

  // 10. Expired, Cancelled, and duplicate URL normalization guards
  await test('Preserves Expired/Cancelled guards and normalizes duplicate official PDF URLs', () => {
    assert.equal(
      normalizeOfficialPdfUrl('https://www.UPSC.gov.in/uploads/advt.pdf?utm_source=x#page=2'),
      normalizeOfficialPdfUrl('https://upsc.gov.in/uploads/advt.pdf')
    );

    const expired = verifyCandidateEvidence(
      {
        sourceId: SOURCE_UPSC.sourceId,
        advtNumber: '10/2026',
        title: 'Expired Test Notice 2026',
        officialUrl: 'https://www.upsc.gov.in/whats-new',
        officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/10/expired.pdf',
        contentHash: 'h-exp',
        isCorrigendum: false,
        noticeKind: 'new_notification',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2026-10-01' },
        evidence: {},
        uncertainFields: [],
        usedAiExtraction: false,
      },
      SOURCE_UPSC,
      FIXED_NOW
    );
    assert.equal(expired.verificationStatus, 'Expired');
    assert.equal(expired.isPublished, false);

    const cancelled = verifyCandidateEvidence(
      {
        sourceId: SOURCE_UPSC.sourceId,
        advtNumber: '11/2026',
        title: 'Cancellation Notice for Recruitment 11/2026',
        officialUrl: 'https://www.upsc.gov.in/whats-new',
        officialPdfUrl: 'https://www.upsc.gov.in/uploads/2026/11/cancel.pdf',
        contentHash: 'h-can',
        isCorrigendum: true,
        noticeKind: 'cancellation',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-01-15' },
        evidence: {},
        uncertainFields: [],
        usedAiExtraction: false,
      },
      SOURCE_UPSC,
      FIXED_NOW
    );
    assert.equal(cancelled.verificationStatus, 'Cancelled');
    assert.equal(cancelled.isPublished, false);
  });

  console.log(`\nALL PHASE 4.10 TESTS PASSED: ${passed}/10`);
}

main().catch((err) => {
  console.error('PHASE 4.10 TEST FAILED:', err);
  process.exit(1);
});
