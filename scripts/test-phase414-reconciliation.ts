/**
 * NaukriSync — Phase 4.14 Regression Suite
 * Corrigendum Reconciliation, Parent-Advertisement Linking, Stable Identity & TOC-Guided PDF Extraction
 *
 * Purely deterministic offline fixtures (zero network calls, zero Firestore writes).
 */

import assert from 'node:assert/strict';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import type { JobNotification } from '../src/types';
import {
  buildAmendmentKey,
  extractAmendmentDetails,
  extractStructuredNotice,
} from '../server/scanner/extractor';
import {
  detectPrintedPageOffset,
  detectPriorityHeadingPages,
  extractTextFromPdfBytes,
  parsePdfTocEntries,
  planPdfPageSelection,
  selectTargetedPageNumbers,
} from '../server/scanner/pdfExtractor';
import {
  getMaxPdfPagesForSource,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import {
  InMemoryScannerRepository,
  computeNoticeHash,
  computeStableIdentityKey,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import { getAllSourceIntelligence } from '../server/scanner/sourceIntelligence';
import {
  matchParentAdvertisement,
  reconcileCandidateWithExisting,
} from '../server/scanner/verifier';

const FIXED_NOW = new Date('2026-12-24T10:00:00Z');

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

function makeBaseJob(overrides: Partial<JobNotification>): JobNotification {
  return {
    ...createEmptyJobDraft(),
    id: 'sbi-crpd-sco-2026-27-20',
    sourceId: 'src-sbi',
    organization: 'State Bank of India',
    shortOrg: 'SBI',
    title: 'Engagement of Specialist Cadre Officers on Contract Basis',
    advtNumber: 'CRPD/SCO/2026-27/20',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-01-15',
    ageCutoffDate: '2027-01-15',
    vacancies: 14,
    officialUrl: 'https://sbi.bank.in/web/careers/current-openings',
    officialPdfUrl: 'https://sbi.bank.in/documents/77530/16092026_ADV_CRPD_SCO_2026-27_20.pdf/uuid-1',
    verificationStatus: 'Pending Verification',
    recruitmentStatus: 'Active',
    isPublished: false,
    ...overrides,
  };
}

function makeMultiLinePdf(pages: string[][]): Uint8Array {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj('');
  const pagesId = addObj('');
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds: number[] = [];

  for (const lines of pages) {
    const ops = lines
      .map((line, i) => {
        const escaped = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
        return `1 0 0 1 40 ${750 - i * 16} Tm (${escaped}) Tj`;
      })
      .join('\n');
    const content = `BT /F1 11 Tf\n${ops}\nET`;
    const streamId = addObj(
      `<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}\nendstream`
    );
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

function makeMockFetch(pages: Record<string, { body: string; contentType?: string; status?: number }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/robots.txt')) {
      return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    const hit = pages[url];
    if (!hit) {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/html' } });
    }
    return new Response(hit.body, {
      status: hit.status ?? 200,
      headers: { 'content-type': hit.contentType ?? 'text/html; charset=utf-8' },
    });
  }) as typeof fetch;
}

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function run() {
  // 1. Exact advertisement-number parent matching
  await test('1. Exact advertisement-number parent matching links corrigendum accurately and blocks title-only match', () => {
    const parent = makeBaseJob({ advtNumber: 'CRPD/SCO/2026-27/20' });
    const other = makeBaseJob({
      id: 'sbi-crpd-sco-2026-27-21',
      advtNumber: 'CRPD/SCO/2026-27/21',
      officialPdfUrl: 'https://sbi.bank.in/documents/77530/OTHER.pdf',
    });

    const exact = matchParentAdvertisement(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD-SCO-2026-27-20',
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORRIGENDUM_20.pdf',
        title: 'Corrigendum to Specialist Cadre Officers',
      },
      [parent, other]
    );
    assert.equal(exact.linkStatus, 'linked_exact_advt');
    assert.equal(exact.matchedJob?.id, parent.id);

    // Title-only match with missing advtNumber must stay unresolved (never guess!)
    const titleOnly = matchParentAdvertisement(
      {
        sourceId: 'src-sbi',
        advtNumber: '',
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/UNKNOWN_CORR.pdf',
        title: 'Corrigendum: Engagement of Specialist Cadre Officers on Contract Basis',
      },
      [parent]
    );
    assert.equal(titleOnly.linkStatus, 'unresolved_parent_pending');
    assert.equal(titleOnly.matchedJob, undefined);
  });

  // 2. Corrigendum discovered BEFORE parent advertisement
  await test('2. Corrigendum discovered before parent is held pending and reconciled once parent arrives', async () => {
    const repo = new InMemoryScannerRepository();
    const html = `<html><body>
      <a href="https://sbi.bank.in/documents/77530/Corrigendum_CRPD_SCO_2026_27_25.pdf">Corrigendum No. 1: Extension of Last Date from 15-01-2027 to 31-01-2027 for Advt. No. CRPD/SCO/2026-27/25 dated 20-12-2026</a>
      <a href="https://sbi.bank.in/documents/77530/Detailed_Advt_CRPD_SCO_2026_27_25.pdf">Recruitment of Specialist Officers Advt. No. CRPD/SCO/2026-27/25 Last Date: 15-01-2027 Total Vacancies: 40</a>
    </body></html>`;
    const summary = await runDiscoveryPipeline([SBI_SOURCE], repo, {
      fetchFn: makeMockFetch({ [SBI_SOURCE.officialRecruitmentPage]: { body: html } }),
      enablePdfExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    // Must create ONLY 1 recruitment job (the parent), NOT 2!
    assert.equal(summary.newJobs, 1);
    assert.equal(repo.jobs.size, 1);
    const parent = Array.from(repo.jobs.values())[0];
    assert.equal(parent.applicationEndDate, '2027-01-31');
    assert.equal(summary.pendingAmendments.length, 0);
    assert.equal(summary.amendmentRecords.length, 1);
    assert.equal(summary.amendmentRecords[0].appliedToParent, true);
    assert.equal(summary.amendmentRecords[0].previousApplicationEndDate, '2027-01-15');
    assert.equal(summary.amendmentRecords[0].revisedApplicationEndDate, '2027-01-31');
    // Original snapshot preserved the pre-amendment closing date!
    const snap = repo.originalSnapshots.get(parent.id);
    assert.equal(snap?.applicationEndDate, '2027-01-15');
  });

  // 3. Parent discovered BEFORE corrigendum
  await test('3. Parent discovered before corrigendum links cleanly and updates parent without creating duplicate job', async () => {
    const repo = new InMemoryScannerRepository();
    const html = `<html><body>
      <a href="https://sbi.bank.in/documents/77530/Detailed_Advt_CRPD_SCO_2026_27_30.pdf">Recruitment of Deputy Managers Advt. No. CRPD/SCO/2026-27/30 Last Date: 20-01-2027 Total Vacancies: 25</a>
      <a href="https://sbi.bank.in/documents/77530/Corrigendum_CRPD_SCO_2026_27_30.pdf">Corrigendum dated 22-12-2026: Extension of Last Date from 20-01-2027 to 05-02-2027 Advt. No. CRPD/SCO/2026-27/30</a>
    </body></html>`;
    const summary = await runDiscoveryPipeline([SBI_SOURCE], repo, {
      fetchFn: makeMockFetch({ [SBI_SOURCE.officialRecruitmentPage]: { body: html } }),
      enablePdfExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(repo.jobs.size, 1);
    const parent = Array.from(repo.jobs.values())[0];
    assert.equal(parent.applicationEndDate, '2027-02-05');
    assert.equal(summary.amendmentRecords.length, 1);
    assert.equal(summary.amendmentRecords[0].linkStatus, 'linked_exact_advt');
    assert.equal(repo.originalSnapshots.get(parent.id)?.applicationEndDate, '2027-01-20');
  });

  // 4. Ambiguous parent matching
  await test('4. Ambiguous parent matching holds corrigendum unresolved without mutating either parent', () => {
    const p1 = makeBaseJob({ id: 'sbi-dup-1', advtNumber: 'CRPD/SCO/2026-27/40' });
    const p2 = makeBaseJob({ id: 'sbi-dup-2', advtNumber: 'CRPD/SCO/2026-27/40' });
    const res = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/40',
        title: 'Corrigendum: Extension of Last Date to 28-02-2027',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_40.pdf',
        contentHash: 'hash-corr-40',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
      },
      [p1, p2],
      new Set()
    );
    assert.equal(res.action, 'corrigendum_ambiguous');
    assert.equal(res.linkStatus, 'ambiguous_multiple_parents');
    assert.deepEqual(res.candidateParentIds, ['sbi-dup-1', 'sbi-dup-2']);
  });

  // 5. Duplicate corrigendum processing (idempotency)
  await test('5. Reprocessing same corrigendum under different anchor text is strictly idempotent', () => {
    const parent = makeBaseJob({ advtNumber: 'CRPD/SCO/2026-27/20' });
    const amdKey = buildAmendmentKey({
      sourceId: 'src-sbi',
      parentAdvtNumber: 'CRPD/SCO/2026-27/20',
      officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_20.pdf?utm_source=web',
    });
    const res = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/20',
        title: 'Corrigendum English (300 KB)',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_20.pdf?utm_campaign=portal',
        contentHash: 'brand-new-hash-after-title-change',
        isCorrigendum: true,
        noticeKind: 'corrigendum',
        verificationStatus: 'Pending Verification',
        amendmentDetails: {
          sourceId: 'src-sbi',
          contentHash: 'brand-new-hash-after-title-change',
          amendmentKey: amdKey,
          amendmentType: 'corrigendum',
          parentAdvtNumber: 'CRPD/SCO/2026-27/20',
          title: 'Corrigendum English (300 KB)',
          officialUrl: SBI_SOURCE.officialRecruitmentPage,
          officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_20.pdf?utm_campaign=portal',
          otherChangedFields: [],
          evidenceSnippet: 'Corrigendum',
          confidence: 'medium',
          uncertainty: 'needs_review',
          conflicts: [],
        },
      },
      [parent],
      new Set(),
      { knownAmendmentKeys: new Set([amdKey]) }
    );
    assert.equal(res.action, 'duplicate');
    assert.equal(res.isIdempotentRepeat, true);
  });

  // 6. Application closing-date extension extraction
  await test('6. Structured amendment extraction captures previous/revised closing dates and rejects fee reconciliation', () => {
    const details = extractAmendmentDetails({
      sourceId: 'src-ibps',
      title: 'Corrigendum No. 2 dated 23.12.2026 in connection with CRP-CSA-XVI',
      combinedText: [
        'Corrigendum No. 2 dated 23.12.2026',
        'Last date for submission of online application is extended from 15.01.2027 to 30.01.2027.',
        'Fee reconciliation date is revised from 18.01.2027 to 05.02.2027.',
      ].join('\n'),
      officialUrl: IBPS_SOURCE.officialRecruitmentPage,
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum-CRP-CSA_XVI_23.12.2026.pdf',
      contentHash: 'h1',
      advtNumber: 'CRP-CSA-XVI',
      noticeKind: 'deadline_extension',
      pdfPages: [
        {
          pageNumber: 1,
          text: 'Last date for submission of online application is extended from 15.01.2027 to 30.01.2027.',
        },
      ],
    });
    assert.equal(details.corrigendumIdentifier, 'Corrigendum No. 2');
    assert.equal(details.amendmentPublicationDate, '2026-12-23');
    assert.equal(details.previousApplicationEndDate, '2027-01-15');
    assert.equal(details.revisedApplicationEndDate, '2027-01-30');
    assert.equal(details.evidencePageNumber, 1);
    assert.equal(details.conflicts.length, 0);
  });

  // 7. Vacancy-count revision
  await test('7. Structured amendment extraction and reconciliation handle vacancy-count revision', () => {
    const details = extractAmendmentDetails({
      sourceId: 'src-ibps',
      title: 'Corrigendum: Revised Vacancies for CRP-PO/MT-XVI',
      combinedText: 'Total vacancies increased from 4,500 to 5,200 across participating banks.',
      officialUrl: IBPS_SOURCE.officialRecruitmentPage,
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Vacancy_Update_PO_XVI.pdf',
      contentHash: 'hv1',
      advtNumber: 'CRP-PO/MT-XVI',
      noticeKind: 'vacancy_revision',
    });
    assert.equal(details.previousVacancies, 4500);
    assert.equal(details.revisedVacancies, 5200);
    assert.ok(details.otherChangedFields.includes('participating_bank_allocation'));

    const parent = makeBaseJob({
      id: 'ibps-crp-po-mt-xvi',
      sourceId: 'src-ibps',
      organization: 'Institute of Banking Personnel Selection',
      advtNumber: 'CRP-PO/MT-XVI',
      vacancies: 4500,
    });
    const recon = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ibps',
        advtNumber: 'CRP-PO/MT-XVI',
        title: details.title,
        officialUrl: details.officialUrl,
        officialPdfUrl: details.officialPdfUrl,
        contentHash: 'hv1',
        isCorrigendum: true,
        noticeKind: 'vacancy_revision',
        amendmentDetails: details,
        verificationStatus: 'Pending Verification',
      },
      [parent],
      new Set()
    );
    assert.equal(recon.action, 'corrigendum_update');
    assert.equal(recon.updatedFields?.vacancies, 5200);
  });

  // 8. Conflicting amendment values
  await test('8. Conflicting amendment closing dates refuse overwrite and stay flagged for review', () => {
    const details = extractAmendmentDetails({
      sourceId: 'src-sbi',
      title: 'Corrigendum: Extension of Last Date',
      combinedText:
        'Last date extended from 10-01-2027 to 25-01-2027. Elsewhere: Last date extended from 10-01-2027 to 30-01-2027.',
      officialUrl: SBI_SOURCE.officialRecruitmentPage,
      officialPdfUrl: 'https://sbi.bank.in/documents/77530/CONFLICT_CORR.pdf',
      contentHash: 'hc1',
      advtNumber: 'CRPD/SCO/2026-27/20',
      noticeKind: 'deadline_extension',
    });
    assert.equal(details.revisedApplicationEndDate, undefined);
    assert.equal(details.confidence, 'low');
    assert.equal(details.uncertainty, 'needs_review');
    assert.ok(details.conflicts.length >= 1);

    const parent = makeBaseJob({ applicationEndDate: '2027-01-10' });
    const recon = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/20',
        title: details.title,
        officialUrl: details.officialUrl,
        officialPdfUrl: details.officialPdfUrl,
        contentHash: 'hc1',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        amendmentDetails: details,
        verificationStatus: 'Pending Verification',
      },
      [parent],
      new Set()
    );
    assert.equal(recon.updatedFields?.applicationEndDate, undefined);
    assert.ok((recon.conflicts?.length ?? 0) >= 1);
  });

  // 9. Multiple amendments in chronological order
  await test('9. Older-dated amendment arriving after newer revision does not roll back newer closing date', () => {
    const parent = makeBaseJob({ applicationEndDate: '2027-02-10' });
    const res = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/20',
        title: 'Corrigendum No. 1 dated 2026-12-10 Extension of Last Date',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_1.pdf',
        contentHash: 'hash-old-corr',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        publicationDate: '2026-12-10',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-01-25' },
        amendmentDetails: {
          sourceId: 'src-sbi',
          contentHash: 'hash-old-corr',
          amendmentKey: 'src-sbi|pdf:old',
          amendmentType: 'deadline_extension',
          parentAdvtNumber: 'CRPD/SCO/2026-27/20',
          amendmentPublicationDate: '2026-12-10',
          revisedApplicationEndDate: '2027-01-25',
          title: 'Corrigendum No. 1',
          officialUrl: SBI_SOURCE.officialRecruitmentPage,
          officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_1.pdf',
          otherChangedFields: [],
          evidenceSnippet: 'Extended to 25-01-2027',
          confidence: 'high',
          uncertainty: 'verified_pattern',
          conflicts: [],
        },
      },
      [parent],
      new Set(),
      { latestAppliedAmendmentDateByJobId: new Map([[parent.id, '2026-12-20']]) }
    );
    assert.equal(res.action, 'corrigendum_update');
    assert.equal(res.updatedFields?.applicationEndDate, undefined);
    assert.ok(/newer revision/i.test(res.reason));
  });

  // 10. Original advertisement history preservation
  await test('10. Original snapshot remains immutable across multiple sequential amendments', async () => {
    const repo = new InMemoryScannerRepository();
    const html = `<html><body>
      <a href="https://sbi.bank.in/documents/77530/ADV_50.pdf">Recruitment of Managers Advt. No. CRPD/SCO/2026-27/50 Last Date: 10-01-2027 Total Vacancies: 100</a>
      <a href="https://sbi.bank.in/documents/77530/CORR_50_1.pdf">Corrigendum No. 1 dated 2026-12-15 Extension of Last Date from 10-01-2027 to 25-01-2027 Advt. No. CRPD/SCO/2026-27/50</a>
      <a href="https://sbi.bank.in/documents/77530/CORR_50_2.pdf">Corrigendum No. 2 dated 2026-12-22 Revised Vacancies increased from 100 to 135 Advt. No. CRPD/SCO/2026-27/50</a>
    </body></html>`;
    const summary = await runDiscoveryPipeline([SBI_SOURCE], repo, {
      fetchFn: makeMockFetch({ [SBI_SOURCE.officialRecruitmentPage]: { body: html } }),
      enablePdfExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(repo.jobs.size, 1);
    const parent = Array.from(repo.jobs.values())[0];
    assert.equal(parent.applicationEndDate, '2027-01-25');
    assert.equal(parent.vacancies, 135);
    assert.equal(summary.amendmentRecords.length, 2);
    const snap = repo.originalSnapshots.get(parent.id);
    assert.equal(snap?.applicationEndDate, '2027-01-10');
    assert.equal(snap?.vacancies, 100);
    assert.ok((parent.verificationHistory?.length ?? 0) >= 3);
  });

  // 11. No duplicate recruitment after PDF title resolution
  await test('11. Generic listing anchor replaced by PDF-derived title produces identical stable identity and content hash', () => {
    const k1 = computeStableIdentityKey({
      sourceId: 'src-sbi',
      advtNumber: 'CRPD/CR/2026-27/17',
      officialPdfUrl: 'https://sbi.bank.in/webfiles/JA_2026.pdf',
      title: 'English (959 KB)',
    });
    const k2 = computeStableIdentityKey({
      sourceId: 'src-sbi',
      advtNumber: 'CRPD/CR/2026-27/17',
      officialPdfUrl: 'https://sbi.bank.in/webfiles/JA_2026.pdf?utm_source=home',
      title: 'RECRUITMENT OF JUNIOR ASSOCIATES (CUSTOMER SUPPORT & SALES)',
    });
    assert.equal(k1, k2);

    const h1 = computeNoticeHash({
      sourceId: 'src-sbi',
      advtNumber: 'CRPD/CR/2026-27/17',
      officialUrl: 'https://sbi.bank.in/web/careers/current-openings',
      officialPdfUrl: 'https://sbi.bank.in/webfiles/JA_2026.pdf',
      title: 'English (959 KB)',
    });
    const h2 = computeNoticeHash({
      sourceId: 'src-sbi',
      advtNumber: 'CRPD/CR/2026-27/17',
      officialUrl: 'https://sbi.bank.in/web/careers/current-openings',
      officialPdfUrl: 'https://sbi.bank.in/webfiles/JA_2026.pdf?utm_campaign=x',
      title: 'RECRUITMENT OF JUNIOR ASSOCIATES (CUSTOMER SUPPORT & SALES)',
    });
    assert.equal(h1, h2);

    // Same advertisement found via two listing paths is deduplicated in reconcileCandidateWithExisting
    const existing = makeBaseJob({
      title: 'English (959 KB)',
      advtNumber: 'CRPD/CR/2026-27/17',
      officialPdfUrl: 'https://sbi.bank.in/webfiles/JA_2026.pdf',
    });
    const recon = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/CR/2026-27/17',
        title: 'RECRUITMENT OF JUNIOR ASSOCIATES (CUSTOMER SUPPORT & SALES)',
        officialUrl: 'https://sbi.bank.in/web/careers/other-listing',
        officialPdfUrl: 'https://sbi.bank.in/webfiles/JA_2026.pdf?ref=hub',
        contentHash: 'different-hash-check',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
      },
      [existing],
      new Set()
    );
    assert.equal(recon.action, 'duplicate');
    assert.equal(recon.matchedJobId, existing.id);
  });

  // 12. Different advertisement numbers remain separate
  await test('12. Different advertisement numbers are NEVER merged even with identical titles', () => {
    const existing = makeBaseJob({
      id: 'sbi-crpd-sco-2026-27-20',
      advtNumber: 'CRPD/SCO/2026-27/20',
      title: 'Engagement of Specialist Cadre Officers on Contract Basis',
    });
    const recon = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/22',
        title: 'Engagement of Specialist Cadre Officers on Contract Basis',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/ADV_22.pdf',
        contentHash: 'hash-22',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
      },
      [existing],
      new Set()
    );
    assert.equal(recon.action, 'new');
  });

  // 13. TOC page mapping
  await test('13. TOC parser maps priority sections and records selection reasons in extractTextFromPdfBytes', async () => {
    const pages: string[][] = Array.from({ length: 30 }, (_, idx) => {
      const p = idx + 1;
      if (p === 1) return ['ISRO Recruitment Advertisement', 'Table of Contents', '1. Important Dates ........ 12', '2. Vacancies ........ 15', '3. Eligibility Criteria ........ 18', '4. Age Limit ........ 21'];
      if (p === 12) return ['Important Dates', 'Last date to apply: 15-02-2027'];
      if (p === 15) return ['Vacancies', 'Total Vacancies: 65'];
      if (p === 18) return ['Eligibility Criteria', 'B.E. / B.Tech in Computer Science'];
      if (p === 21) return ['Age Limit', 'Maximum age 30 years'];
      return [`General annexure paragraph on page ${p} with filler details.`];
    });
    const bytes = makeMultiLinePdf(pages);
    const res = await extractTextFromPdfBytes(bytes, { maxPages: 12 });
    assert.equal(res.selectionStrategy, 'toc_guided');
    assert.equal(res.tocDetected, true);
    assert.equal(res.isComplete, false);
    assert.equal(res.truncated, true);
    assert.equal(res.pdfQuality, 'partial');
    assert.equal(res.extractedPageNumbers?.length, 12);
    for (const target of [1, 12, 15, 18, 21, 28, 29, 30]) {
      assert.ok(res.extractedPageNumbers?.includes(target), `Expected TOC/anchor page ${target}`);
    }
    assert.ok(res.pageSelectionReasons?.some((r) => r.pageNumber === 12 && r.section === 'important_dates'));
  });

  // 14. Printed page number vs PDF page index
  await test('14. Printed page offset calibrates TOC physical PDF page numbers accurately', () => {
    const offset = detectPrintedPageOffset(
      [
        { pageNumber: 3, text: 'Page 1 of 28\nIntroduction' },
        { pageNumber: 4, text: 'Page 2 of 28\nOverview' },
      ],
      30
    );
    assert.equal(offset, 2);

    const toc = parsePdfTocEntries(
      [
        {
          pageNumber: 2,
          text: 'Table of Contents\n1. Important Dates ........ 10\n2. Vacancies ........ 14\n3. How to Apply ........ 20',
        },
        { pageNumber: 3, text: 'Page 1 of 28\nIntroduction' },
        { pageNumber: 4, text: 'Page 2 of 28\nOverview' },
      ],
      30
    );
    assert.equal(toc.reliable, true);
    assert.equal(toc.printedPageOffset, 2);
    const datesEntry = toc.entries.find((e) => e.section === 'important_dates');
    assert.equal(datesEntry?.printedPage, 10);
    assert.equal(datesEntry?.physicalPage, 12);
  });

  // 15. Heading-based fallback without TOC
  await test('15. Heading-based fallback discovers priority sections when no TOC is present', () => {
    const headings = detectPriorityHeadingPages([
      { pageNumber: 1, text: 'ISRO Centralised Recruitment Board\nAdvertisement No. 01/2027' },
      { pageNumber: 7, text: 'IMPORTANT DATES\nOnline registration starts on 01-01-2027' },
      { pageNumber: 11, text: 'EDUCATIONAL QUALIFICATION\nFirst class B.E./B.Tech' },
    ]);
    const plan = planPdfPageSelection(30, 12, { headingPages: headings });
    assert.equal(plan.strategy, 'heading_guided');
    assert.ok(plan.pageNumbers.includes(7));
    assert.ok(plan.pageNumbers.includes(11));
    assert.ok(plan.reasons.some((r) => r.pageNumber === 7 && /heading_detected/i.test(r.reason)));
  });

  // 16. Balanced fallback when TOC is unreliable
  await test('16. Unreliable/scrambled TOC falls back safely to balanced head-and-tail selection', () => {
    const badToc = parsePdfTocEntries(
      [
        {
          pageNumber: 1,
          text: 'Contents\nImportant Dates .... 25\nVacancies .... 3\nAge Limit .... 2\nEligibility Criteria .... 19',
        },
      ],
      30
    );
    assert.equal(badToc.reliable, false);
    const plan = planPdfPageSelection(30, 10, { tocEntries: badToc.entries });
    assert.equal(plan.strategy, 'balanced_head_tail');
    assert.deepEqual(plan.pageNumbers, [1, 2, 3, 4, 5, 26, 27, 28, 29, 30]);
  });

  // 17. Page limits remain enforced
  await test('17. Hard cap (40) and source-specific caps (ISRO=20, IBPS=25) are strictly enforced', () => {
    assert.equal(getMaxPdfPagesForSource('src-isro'), 20);
    assert.equal(getMaxPdfPagesForSource('src-ibps'), 25);
    assert.equal(selectTargetedPageNumbers(120, 999, [50, 60, 70]).length, 40);
    assert.equal(selectTargetedPageNumbers(48, getMaxPdfPagesForSource('src-isro'), [12, 24, 36]).length, 20);
  });

  // 18. Partial PDF cannot become complete
  await test('18. Truncated PDF is never labeled complete even when TOC-guided pages find all fields', async () => {
    const pages: string[][] = Array.from({ length: 16 }, (_, idx) => {
      const p = idx + 1;
      if (p === 1) return ['Table of Contents', '1. Important Dates .... 9', '2. Vacancies .... 10'];
      if (p === 9) return ['Important Dates', 'Last date to apply: 20-02-2027'];
      if (p === 10) return ['Vacancies', 'Total Vacancies: 50'];
      return [`Page ${p} official recruitment text.`];
    });
    const res = await extractTextFromPdfBytes(makeMultiLinePdf(pages), { maxPages: 8 });
    assert.equal(res.isComplete, false);
    assert.equal(res.truncated, true);
    assert.equal(res.pdfQuality, 'partial');
    assert.equal(res.needsOcrOrManualReview, true);
  });

  // 19. Reprocessing same PDF does not create duplicate revisions
  await test('19. Reprocessing the exact same PDF/corrigendum across two pipeline runs creates zero duplicate revisions', async () => {
    const repo = new InMemoryScannerRepository();
    const html = `<html><body>
      <a href="https://sbi.bank.in/documents/77530/ADV_60.pdf">Recruitment of Officers Advt. No. CRPD/SCO/2026-27/60 Last Date: 10-01-2027 Total Vacancies: 30</a>
      <a href="https://sbi.bank.in/documents/77530/CORR_60.pdf">Corrigendum No. 1 dated 2026-12-20 Extension of Last Date from 10-01-2027 to 25-01-2027 Advt. No. CRPD/SCO/2026-27/60</a>
    </body></html>`;
    const fetchFn = makeMockFetch({ [SBI_SOURCE.officialRecruitmentPage]: { body: html } });
    const run1 = await runDiscoveryPipeline([SBI_SOURCE], repo, {
      fetchFn,
      enablePdfExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(run1.amendmentRecords.length, 1);
    const historyLenAfterRun1 = Array.from(repo.jobs.values())[0].verificationHistory?.length ?? 0;

    const run2 = await runDiscoveryPipeline([SBI_SOURCE], repo, {
      fetchFn,
      enablePdfExtraction: false,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(run2.newJobs, 0);
    assert.equal(run2.updatedJobs, 0);
    assert.equal(repo.jobs.size, 1);
    assert.equal(run2.amendmentRecords.length, 1);
    assert.equal(Array.from(repo.jobs.values())[0].verificationHistory?.length ?? 0, historyLenAfterRun1);
  });

  // 20. Existing Phase 4.9 page-selection regression + all 36 sources autoPublishAllowed=false
  await test('20. Phase 4.9 balanced head+tail selection stays [1,2,3,4,11,12,13,14] and autoPublishAllowed stays false on all 36 sources', () => {
    const plan = planPdfPageSelection(14, 8);
    assert.equal(plan.strategy, 'balanced_head_tail');
    assert.deepEqual(plan.pageNumbers, [1, 2, 3, 4, 11, 12, 13, 14]);

    const intel = getAllSourceIntelligence();
    assert.equal(intel.length, 36);
    assert.ok(intel.every((s) => s.autoPublishAllowed === false));
    // Verify extractStructuredNotice attaches amendmentDetails cleanly
    const ext = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'Corrigendum No. 1: Extension of Last Date from 10-01-2027 to 25-01-2027 Advt. No. CRPD/SCO/2026-27/70',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_70.pdf',
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE
    );
    assert.equal(ext.isCorrigendum, true);
    assert.ok(ext.amendmentDetails);
    assert.equal(ext.amendmentDetails?.revisedApplicationEndDate, '2027-01-25');
  });

  console.log(`ALL PHASE 4.14 TESTS PASSED: ${passed}/20`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
