/**
 * NaukriSync — Phase 4.15 Regression Suite
 * IBPS Canonical Cycle-ID Linking, Same-Run Amendment Ordering,
 * SBI Draft-vs-Corrigendum Classification & PDF Printed-Page Offset Calibration
 *
 * Purely deterministic offline fixtures (zero network calls, zero Firestore writes).
 */

import assert from 'node:assert/strict';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import type { JobNotification } from '../src/types';
import {
  buildAmendmentKey,
  classifyNoticeKind,
  extractAmendmentDetails,
  extractIbpsRecruitmentCycleId,
  extractStructuredNotice,
  normalizeRecruitmentCycleId,
} from '../server/scanner/extractor';
import {
  calibratePrintedPageOffsetWithEvidence,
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
  evaluateControlledExpiredCorrection,
  matchParentAdvertisement,
  reconcileCandidateWithExisting,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';

// Fixed scan timestamp matching Phase 4.15 reference date (2026-12-24)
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
    id: 'job-base',
    sourceId: 'src-ibps',
    organization: 'Institute of Banking Personnel Selection',
    shortOrg: 'IBPS',
    title: 'Common Recruitment Process',
    advtNumber: '',
    applicationStartDate: '2026-11-30',
    applicationEndDate: '2026-12-20',
    ageCutoffDate: '2026-12-01',
    vacancies: 100,
    officialUrl: IBPS_SOURCE.officialRecruitmentPage,
    officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Notification.pdf',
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

function makeMockFetch(
  pages: Record<string, { body: string | Uint8Array; contentType?: string; status?: number }>
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/robots.txt')) {
      return new Response('User-agent: *\nAllow: /\n', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    }
    const hit = pages[url];
    if (!hit) {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/html' } });
    }
    return new Response(hit.body as BodyInit, {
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
  // 1. CRP-CSA-XVI extraction
  await test('1. Extracts CRP-CSA-XVI canonical cycle identifier with raw match preserved', () => {
    const res = extractIbpsRecruitmentCycleId({
      sourceId: 'src-ibps',
      title: 'Corrigendum for Common Recruitment Process for Customer Service Associates (CRP CSA-XVI)',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum-CRP-CSA_XVI.pdf',
    });
    assert.ok(res);
    assert.equal(res.canonicalId, 'CRP-CSA-XVI');
    assert.equal(res.rawMatch, 'CRP CSA-XVI');
    assert.equal(res.source, 'title');
    assert.equal(res.confidence, 'high');
  });

  // 2. CRP-PO/MT-XVI extraction
  await test('2. Extracts CRP-PO/MT-XVI canonical cycle identifier from title/filename', () => {
    const res = extractIbpsRecruitmentCycleId({
      sourceId: 'src-ibps',
      title: 'Common Recruitment Process for Probationary Officers / Management Trainees (CRP PO/MT-XVI)',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-MT-XVI.pdf',
    });
    assert.ok(res);
    assert.equal(res.canonicalId, 'CRP-PO/MT-XVI');
    assert.equal(res.rawMatch, 'CRP PO/MT-XVI');
  });

  // 3. CRP-SPL-XVI extraction
  await test('3. Extracts CRP-SPL-XVI canonical cycle identifier from PDF filename', () => {
    const res = extractIbpsRecruitmentCycleId({
      sourceId: 'src-ibps',
      title: 'Click here to view notification',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Notification_CRP_SPL_XVI_Final.pdf',
    });
    assert.ok(res);
    assert.equal(res.canonicalId, 'CRP-SPL-XVI');
    assert.equal(res.source, 'pdf_filename');
  });

  // 4. CRP-RRBs-XV extraction
  await test('4. Extracts CRP-RRBs-XV canonical cycle identifier from PDF heading', () => {
    const res = extractIbpsRecruitmentCycleId({
      sourceId: 'src-ibps',
      title: 'Notice regarding extension',
      firstPageText: 'INSTITUTE OF BANKING PERSONNEL SELECTION\nCOMMON RECRUITMENT PROCESS FOR RRBs (CRP RRBs-XV)',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Notice_2026.pdf',
    });
    assert.ok(res);
    assert.equal(res.canonicalId, 'CRP-RRBs-XV');
    assert.equal(res.source, 'pdf_heading');
  });

  // 5. Identifier normalization & rejection of generic bare terms
  await test('5. Normalizes separators/cadres and rejects generic bare terms or invalid Roman numerals', () => {
    assert.equal(normalizeRecruitmentCycleId('CRP   CSA_XVI'), 'CRP-CSA-XVI');
    assert.equal(normalizeRecruitmentCycleId('CRP-PO/MTs-XVI'), 'CRP-PO/MT-XVI');
    assert.equal(normalizeRecruitmentCycleId('CRP_PO-MT_XVI'), 'CRP-PO/MT-XVI');
    assert.equal(normalizeRecruitmentCycleId('CRP-RRB-XV'), 'CRP-RRBs-XV');
    assert.equal(normalizeRecruitmentCycleId('CRP-RRBs_XV'), 'CRP-RRBs-XV');
    assert.equal(normalizeRecruitmentCycleId('CRP-Clerk-XIV'), 'CRP-Clerks-XIV');
    assert.equal(normalizeRecruitmentCycleId('CRP-SPL–XVI'), 'CRP-SPL-XVI');

    // Must reject bare generic terms and non-Roman suffixes
    assert.equal(normalizeRecruitmentCycleId('CRP'), '');
    assert.equal(normalizeRecruitmentCycleId('PO'), '');
    assert.equal(normalizeRecruitmentCycleId('CSA'), '');
    assert.equal(normalizeRecruitmentCycleId('RRB'), '');
    assert.equal(normalizeRecruitmentCycleId('CRP-PO'), '');
    assert.equal(normalizeRecruitmentCycleId('CRP-CSA-16'), '');
    assert.equal(normalizeRecruitmentCycleId('CRP-PO/MT-XXXX'), '');
    assert.equal(
      extractIbpsRecruitmentCycleId({
        sourceId: 'src-ibps',
        title: 'General CRP Notice for PO, CSA and RRB exams',
      }),
      null
    );
  });

  // 6. Different-cycle separation
  await test('6. Keeps distinct recruitment cycles strictly separate (never merges across cycles)', () => {
    const existing = makeBaseJob({
      id: 'ibps-csa-xvi',
      sourceId: 'src-ibps',
      title: 'Common Recruitment Process for Customer Service Associates CRP-CSA-XVI',
      advtNumber: '',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/CRP-CSA-XVI.pdf',
      applicationEndDate: '2027-01-20',
    });

    // CRP-Clerks-XIV vs CRP-CSA-XVI must stay distinct
    const diffClerk = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ibps',
        advtNumber: '',
        recruitmentCycleId: 'CRP-Clerks-XIV',
        title: 'Common Recruitment Process for Customer Service Associates CRP-Clerks-XIV',
        officialUrl: IBPS_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/CRP-Clerks-XIV.pdf',
        contentHash: 'hash-clerks-xiv',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        extractedJob: {
          organization: 'Institute of Banking Personnel Selection',
          applicationEndDate: '2027-01-20',
        },
      },
      [existing],
      new Set()
    );
    assert.equal(diffClerk.action, 'new');

    // CRP-SPL-XVI vs CRP-CSA-XVI must stay distinct
    const diffSpl = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ibps',
        advtNumber: '',
        recruitmentCycleId: 'CRP-SPL-XVI',
        title: 'Common Recruitment Process CRP-SPL-XVI',
        officialUrl: IBPS_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/CRP-SPL-XVI.pdf',
        contentHash: 'hash-spl-xvi',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        extractedJob: {
          organization: 'Institute of Banking Personnel Selection',
          applicationEndDate: '2027-01-20',
        },
      },
      [existing],
      new Set()
    );
    assert.equal(diffSpl.action, 'new');

    // Stable identity key must differentiate cycles
    const kCsa = computeStableIdentityKey({
      sourceId: 'src-ibps',
      recruitmentCycleId: 'CRP-CSA-XVI',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Notice.pdf',
      title: 'Notification A',
    });
    const kSpl = computeStableIdentityKey({
      sourceId: 'src-ibps',
      recruitmentCycleId: 'CRP-SPL-XVI',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Notice.pdf',
      title: 'Notification A',
    });
    assert.notEqual(kCsa, kSpl);
  });

  // 7. Exact parent matching using cycle identifiers
  await test('7. Links IBPS corrigendum to parent using exact normalized recruitment cycle ID (linked_exact_cycle)', () => {
    const parent = makeBaseJob({
      id: 'ibps-csa-xvi',
      sourceId: 'src-ibps',
      title: 'Detailed Notification for CRP-CSA-XVI',
      advtNumber: '',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Detailed_CRP-CSA-XVI.pdf',
    });
    const other = makeBaseJob({
      id: 'ibps-spl-xvi',
      sourceId: 'src-ibps',
      title: 'Detailed Notification for CRP-SPL-XVI',
      advtNumber: '',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Detailed_CRP-SPL-XVI.pdf',
    });

    const match = matchParentAdvertisement(
      {
        sourceId: 'src-ibps',
        advtNumber: '',
        recruitmentCycleId: 'CRP-CSA-XVI',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum_CRP_CSA_XVI.pdf',
        title: 'Corrigendum for CRP CSA-XVI',
      },
      [parent, other]
    );
    assert.equal(match.linkStatus, 'linked_exact_cycle');
    assert.equal(match.matchedJob?.id, 'ibps-csa-xvi');

    // Must refuse to match across conflicting advertisement numbers
    const parentWithAdvt = makeBaseJob({
      id: 'ibps-csa-advt-1',
      sourceId: 'src-ibps',
      title: 'Detailed Notification for CRP-CSA-XVI',
      advtNumber: 'IBPS/2026/01',
    });
    const conflict = matchParentAdvertisement(
      {
        sourceId: 'src-ibps',
        advtNumber: 'IBPS/2026/99',
        recruitmentCycleId: 'CRP-CSA-XVI',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum_99.pdf',
        title: 'Corrigendum for CRP-CSA-XVI',
      },
      [parentWithAdvt]
    );
    assert.equal(conflict.linkStatus, 'unresolved_parent_pending');
    assert.equal(conflict.matchedJob, undefined);

    // Must refuse cross-source match even with identical cycle ID
    const crossSource = matchParentAdvertisement(
      {
        sourceId: 'src-sbi',
        advtNumber: '',
        recruitmentCycleId: 'CRP-CSA-XVI',
        officialPdfUrl: 'https://sbi.bank.in/documents/corr.pdf',
        title: 'Corrigendum CRP-CSA-XVI',
      },
      [parent]
    );
    assert.equal(crossSource.linkStatus, 'unresolved_parent_pending');
  });

  // 8. Ambiguous cycle matching
  await test('8. Holds corrigendum unresolved as ambiguous_multiple_parents when >1 parents share cycle ID', () => {
    const p1 = makeBaseJob({
      id: 'ibps-po-1',
      sourceId: 'src-ibps',
      title: 'Detailed Notification CRP PO/MT-XVI (Main)',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/PO_XVI_1.pdf',
    });
    const p2 = makeBaseJob({
      id: 'ibps-po-2',
      sourceId: 'src-ibps',
      title: 'Detailed Notification CRP-PO/MT-XVI (Supplementary)',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/PO_XVI_2.pdf',
    });
    const match = matchParentAdvertisement(
      {
        sourceId: 'src-ibps',
        advtNumber: '',
        recruitmentCycleId: 'CRP-PO/MT-XVI',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum_PO_XVI.pdf',
        title: 'Corrigendum CRP-PO/MT-XVI',
      },
      [p1, p2]
    );
    assert.equal(match.linkStatus, 'ambiguous_multiple_parents');
    assert.deepEqual(match.candidateParentIds, ['ibps-po-1', 'ibps-po-2']);
  });

  // 9. Same-run extension ordering (SBI CRPD/SCO/2026-27/32 scenario)
  await test('9. Same-run ordering defers Expired stamping when valid pre-deadline extension exists in same run', async () => {
    const repo = new InMemoryScannerRepository();
    const html = `<html><body>
      <ul>
        <li><a href="https://sbi.bank.in/documents/77530/Advt_CRPD_SCO_2026-27_32.pdf">Recruitment of Specialist Cadre Officers Advt. No. CRPD/SCO/2026-27/32 dated 30.11.2026 Last Date: 20.12.2026 Total Vacancies: 18</a></li>
        <li><a href="https://sbi.bank.in/documents/77530/Corrigendum.pdf">Corrigendum: Refer to advertisement no. CRPD/SCO/2026-27/32 dated 30.11.2026. Last date of Online Application has been extended from 20.12.2026 to 30.12.2026. Place: Mumbai Date: 19.12.2026 General Manager (RP&amp;PM)</a></li>
      </ul>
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
    assert.equal(parent.applicationEndDate, '2026-12-30');
    assert.notEqual(parent.verificationStatus, 'Expired');
    assert.equal(summary.amendmentRecords.length, 1);
    assert.equal(summary.amendmentRecords[0].parentAdvertisementDate, '2026-11-30');
    assert.equal(summary.amendmentRecords[0].amendmentPublicationDate, '2026-12-19');
    assert.equal(summary.amendmentRecords[0].previousApplicationEndDate, '2026-12-20');
    assert.equal(summary.amendmentRecords[0].revisedApplicationEndDate, '2026-12-30');
    assert.equal(summary.amendmentRecords[0].appliedToParent, true);
    // Original snapshot preserves the pre-extension closing date (2026-12-20)
    assert.equal(repo.originalSnapshots.get(parent.id)?.applicationEndDate, '2026-12-20');
  });

  // 10. Historical extension published before original deadline
  await test('10. Controlled Expired correction accepts pre-deadline extension as Pending Verification (never auto-published)', () => {
    const decision = evaluateControlledExpiredCorrection({
      existingJob: { verificationStatus: 'Expired', applicationEndDate: '2026-12-20' },
      amendmentPublicationDate: '2026-12-19',
      revisedApplicationEndDate: '2026-12-30',
      conflicts: [],
      now: FIXED_NOW,
    });
    assert.equal(decision.eligible, true);
    assert.equal(decision.resultingStatus, 'Pending Verification');
    assert.equal(decision.isPublished, false);
  });

  // 11. Extension published after original deadline
  await test('11. Post-deadline extension is refused automatic reactivation and flagged for review', () => {
    const decision = evaluateControlledExpiredCorrection({
      existingJob: { verificationStatus: 'Expired', applicationEndDate: '2026-12-20' },
      amendmentPublicationDate: '2026-12-22',
      revisedApplicationEndDate: '2026-12-30',
      conflicts: [],
      now: FIXED_NOW,
    });
    assert.equal(decision.eligible, false);
    assert.equal(decision.resultingStatus, 'Expired');
    assert.equal(decision.isPublished, false);
    assert.match(decision.reason, /after original closing date/i);
  });

  // 12. Stored Expired parent handling
  await test('12. Default reconciliation preserves stored Expired status and refuses blind reactivation', () => {
    const expiredParent = makeBaseJob({
      id: 'sbi-32-expired',
      sourceId: 'src-sbi',
      organization: 'State Bank of India',
      advtNumber: 'CRPD/SCO/2026-27/32',
      applicationEndDate: '2026-12-20',
      verificationStatus: 'Expired',
      recruitmentStatus: 'Closed',
    });
    const res = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/32',
        title: 'Corrigendum extending last date to 30.12.2026',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/Corrigendum.pdf',
        contentHash: 'hash-ext-expired',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
        amendmentDetails: {
          sourceId: 'src-sbi',
          contentHash: 'hash-ext-expired',
          amendmentKey: 'src-sbi|pdf:corr-32',
          amendmentType: 'deadline_extension',
          parentAdvtNumber: 'CRPD/SCO/2026-27/32',
          amendmentPublicationDate: '2026-12-19',
          previousApplicationEndDate: '2026-12-20',
          revisedApplicationEndDate: '2026-12-30',
          title: 'Corrigendum',
          officialUrl: SBI_SOURCE.officialRecruitmentPage,
          officialPdfUrl: 'https://sbi.bank.in/documents/77530/Corrigendum.pdf',
          otherChangedFields: [],
          evidenceSnippet: 'extended from 20.12.2026 to 30.12.2026',
          confidence: 'high',
          uncertainty: 'verified_pattern',
          conflicts: [],
        },
      },
      [expiredParent],
      new Set()
    );
    assert.equal(res.action, 'corrigendum_update');
    assert.equal(res.updatedFields?.applicationEndDate, undefined);
    assert.equal(res.updatedFields?.verificationStatus, undefined);
    assert.match(res.reason, /refusing automatic reactivation/i);
  });

  // 13. Stored Cancelled parent protection
  await test('13. Cancelled parent is NEVER reactivated even with a pre-deadline extension', () => {
    const decision = evaluateControlledExpiredCorrection({
      existingJob: { verificationStatus: 'Cancelled', applicationEndDate: '2026-12-20' },
      amendmentPublicationDate: '2026-12-19',
      revisedApplicationEndDate: '2026-12-30',
      conflicts: [],
      now: FIXED_NOW,
    });
    assert.equal(decision.eligible, false);
    assert.equal(decision.resultingStatus, 'Cancelled');
    assert.equal(decision.isPublished, false);

    const cancelledParent = makeBaseJob({
      id: 'sbi-cancelled',
      sourceId: 'src-sbi',
      organization: 'State Bank of India',
      advtNumber: 'CRPD/SCO/2026-27/33',
      applicationEndDate: '2026-12-20',
      verificationStatus: 'Cancelled',
      recruitmentStatus: 'Cancelled',
    });
    const res = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/33',
        title: 'Corrigendum extending last date to 30.12.2026',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/Corrigendum_33.pdf',
        contentHash: 'hash-ext-cancelled',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2026-12-30' },
      },
      [cancelledParent],
      new Set()
    );
    assert.equal(res.updatedFields?.applicationEndDate, undefined);
    assert.equal(res.updatedFields?.verificationStatus, undefined);
  });

  // 14. Multiple amendment chronological ordering
  await test('14. Same-run multiple amendments listed out of order apply chronologically without rollback', async () => {
    const repo = new InMemoryScannerRepository();
    // Newer corrigendum appears BEFORE older corrigendum in HTML!
    const html = `<html><body>
      <ul>
        <li><a href="https://sbi.bank.in/documents/77530/Corr_2.pdf">Corrigendum No. 2 dated 2026-12-22: Extension of Last Date from 2026-12-28 to 2027-01-10 Advt. No. CRPD/SCO/2026-27/80</a></li>
        <li><a href="https://sbi.bank.in/documents/77530/Corr_1.pdf">Corrigendum No. 1 dated 2026-12-18: Extension of Last Date from 2026-12-20 to 2026-12-28 Advt. No. CRPD/SCO/2026-27/80</a></li>
        <li><a href="https://sbi.bank.in/documents/77530/Advt_80.pdf">Recruitment of Managers Advt. No. CRPD/SCO/2026-27/80 Last Date: 2026-12-20 Total Vacancies: 20</a></li>
      </ul>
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
    assert.equal(parent.applicationEndDate, '2027-01-10');
    assert.notEqual(parent.verificationStatus, 'Expired');
    assert.equal(summary.amendmentRecords.length, 2);
    assert.equal(repo.originalSnapshots.get(parent.id)?.applicationEndDate, '2026-12-20');
  });

  // 15. Conflicting amendments
  await test('15. Conflicting amendment dates refuse overwrite and preserve conflict flag', () => {
    const details = extractAmendmentDetails({
      sourceId: 'src-sbi',
      title: 'Corrigendum: Extension of Last Date',
      combinedText:
        'Last date extended from 20.12.2026 to 28.12.2026. Elsewhere: Last date extended from 20.12.2026 to 05.01.2027.',
      officialUrl: SBI_SOURCE.officialRecruitmentPage,
      officialPdfUrl: 'https://sbi.bank.in/documents/77530/CORR_CONFLICT.pdf',
      contentHash: 'h-conflict',
      advtNumber: 'CRPD/SCO/2026-27/32',
      noticeKind: 'deadline_extension',
    });
    assert.equal(details.revisedApplicationEndDate, undefined);
    assert.ok(details.conflicts.length >= 1);

    const parent = makeBaseJob({
      id: 'sbi-32',
      sourceId: 'src-sbi',
      organization: 'State Bank of India',
      advtNumber: 'CRPD/SCO/2026-27/32',
      applicationEndDate: '2026-12-20',
    });
    const res = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD/SCO/2026-27/32',
        title: details.title,
        officialUrl: details.officialUrl,
        officialPdfUrl: details.officialPdfUrl,
        contentHash: 'h-conflict',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        amendmentDetails: details,
        verificationStatus: 'Pending Verification',
      },
      [parent],
      new Set()
    );
    assert.equal(res.updatedFields?.applicationEndDate, undefined);
    assert.ok((res.conflicts?.length ?? 0) >= 1);
  });

  // 16. Duplicate amendment processing
  await test('16. Duplicate amendment reprocessing is strictly idempotent', () => {
    const key = buildAmendmentKey({
      sourceId: 'src-ibps',
      parentAdvtNumber: '',
      recruitmentCycleId: 'CRP-CSA-XVI',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum-CRP-CSA_XVI.pdf?utm=1',
    });
    const parent = makeBaseJob({
      id: 'ibps-csa',
      sourceId: 'src-ibps',
      title: 'Common Recruitment Process CRP-CSA-XVI',
    });
    const res = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ibps',
        advtNumber: '',
        recruitmentCycleId: 'CRP-CSA-XVI',
        title: 'Corrigendum (Updated anchor)',
        officialUrl: IBPS_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum-CRP-CSA_XVI.pdf?utm=2',
        contentHash: 'new-hash-after-anchor-change',
        isCorrigendum: true,
        noticeKind: 'corrigendum',
        verificationStatus: 'Pending Verification',
        amendmentDetails: {
          sourceId: 'src-ibps',
          contentHash: 'new-hash-after-anchor-change',
          amendmentKey: key,
          amendmentType: 'corrigendum',
          parentAdvtNumber: '',
          recruitmentCycleId: 'CRP-CSA-XVI',
          title: 'Corrigendum (Updated anchor)',
          officialUrl: IBPS_SOURCE.officialRecruitmentPage,
          officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum-CRP-CSA_XVI.pdf?utm=2',
          otherChangedFields: [],
          evidenceSnippet: 'Corrigendum',
          confidence: 'medium',
          uncertainty: 'needs_review',
          conflicts: [],
        },
      },
      [parent],
      new Set(),
      { knownAmendmentKeys: new Set([key]) }
    );
    assert.equal(res.action, 'duplicate');
    assert.equal(res.isIdempotentRepeat, true);
  });

  // 17. SBI draft advertisement classification + draft-followed-by-final dedup
  await test('17. SBI FINAL DRAFT advertisement with page-2 boilerplate classifies as new_notification and deduplicates with final ad', () => {
    const draftUrl =
      'https://sbi.bank.in/documents/77530/57941334/04112026_FINAL+DRAFT+ADVERTISEMENT+CRPD-SCO_29_ENGINEER.pdf/4d1be5a0-727d-61b5-1ea4-85570f437345';
    const page2Text = [
      'RECRUITMENT OF SPECIALIST CADRE OFFICERS ON REGULAR BASIS',
      'ADVERTISEMENT NO: CRPD/SCO/2026-27/29',
      'Online registration of application & payment of fees: 04.11.2026 to 24.11.2026',
      'v) ALL REVISIONS/ CORRIGENDUM (IF ANY) WILL BE HOSTED ON THE BANK’S WEBSITE ON https://sbi.bank.in/web/careers/current-openings',
    ].join('\n');

    const kind = classifyNoticeKind(page2Text, { title: 'English (1 MB)', officialPdfUrl: draftUrl });
    assert.equal(kind, 'new_notification');

    // Draft followed by Final with same normalized advtNumber must NOT create duplicate vacancies
    const draftJob = makeBaseJob({
      id: 'sbi-29-draft',
      sourceId: 'src-sbi',
      organization: 'State Bank of India',
      title: 'Recruitment of Specialist Cadre Officers (Final Draft)',
      advtNumber: 'CRPD/SCO/2026-27/29',
      officialPdfUrl: draftUrl,
    });
    const finalRecon = reconcileCandidateWithExisting(
      {
        sourceId: 'src-sbi',
        advtNumber: 'CRPD-SCO-2026-27-29',
        title: 'Recruitment of Specialist Cadre Officers on Regular Basis',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/FINAL_ADVT_CRPD_SCO_29.pdf',
        contentHash: 'hash-final-29',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        extractedJob: {
          organization: 'State Bank of India',
          applicationEndDate: '2026-11-24',
        },
      },
      [draftJob],
      new Set()
    );
    assert.equal(finalRecon.action, 'duplicate');
    assert.equal(finalRecon.matchedJobId, 'sbi-29-draft');
  });

  // 18. Genuine SBI corrigendum classification & signature-date precedence
  await test('18. Genuine SBI corrigendum (CRPD/SCO/2026-27/32) separates parent ad date 30.11.2026 from corrigendum Date: 19.12.2026', () => {
    const corrUrl =
      'https://sbi.bank.in/documents/77530/57941334/Corrigendum.pdf/62c3df6f-8289-1272-474c-75c18b61b2e3';
    const text = [
      'CORRIGENDUM',
      'Refer to advertisement no. CRPD/SCO/2026-27/32 dated 30.11.2026 regarding recruitment of Specialist Cadre Officers.',
      '(A) Last date of Online Application has been extended from 20.12.2026 to 30.12.2026.',
      'All other terms & conditions remain unchanged.',
      'Place: Mumbai',
      'Date: 19.12.2026',
      'General Manager (RP&PM)',
    ].join('\n');

    const kind = classifyNoticeKind(text, { title: 'Corrigendum', officialPdfUrl: corrUrl });
    assert.equal(kind, 'deadline_extension');

    const details = extractAmendmentDetails({
      sourceId: 'src-sbi',
      title: 'Corrigendum',
      combinedText: text,
      officialUrl: SBI_SOURCE.officialRecruitmentPage,
      officialPdfUrl: corrUrl,
      contentHash: 'hash-sbi-32-corr',
      advtNumber: 'CRPD/SCO/2026-27/32',
      noticeKind: kind,
    });
    assert.equal(details.parentAdvertisementDate, '2026-11-30');
    assert.equal(details.amendmentPublicationDate, '2026-12-19');
    assert.equal(details.previousApplicationEndDate, '2026-12-20');
    assert.equal(details.revisedApplicationEndDate, '2026-12-30');
  });

  // 19. Ambiguous document classification stays pending review
  await test('19. Ambiguous notice lacking advtNumber and closing date remains Pending Verification', () => {
    const ext = extractStructuredNotice(
      {
        sourceId: 'src-sbi',
        title: 'Notice regarding upcoming engagement corrigendum (if any)',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/Notice_General.pdf',
        extractionSource: 'permitted_html',
      },
      SBI_SOURCE
    );
    assert.equal(ext.isCorrigendum, false);
    const decision = verifyCandidateEvidence(
      {
        ...ext,
        sourceId: 'src-sbi',
        title: 'Notice regarding upcoming engagement corrigendum (if any)',
        officialUrl: SBI_SOURCE.officialRecruitmentPage,
        officialPdfUrl: 'https://sbi.bank.in/documents/77530/Notice_General.pdf',
        contentHash: 'hash-test-19',
        verificationStatus: 'Pending Verification',
      },
      SBI_SOURCE,
      FIXED_NOW
    );
    assert.equal(decision.verificationStatus, 'Pending Verification');
    assert.equal(decision.isPublished, false);
  });

  // 20. IBPS page-4/page-5 offset calibration
  await test('20. Bounded page-5 probe calibrates IBPS printedPageOffset to +3 when page 4 has GO TO INDEX 1 and page 5 has GO TO INDEX 2', async () => {
    const pages: string[][] = Array.from({ length: 32 }, (_, idx) => {
      const p = idx + 1;
      if (p === 1) return ['INSTITUTE OF BANKING PERSONNEL SELECTION', 'COMMON RECRUITMENT PROCESS CRP-PO/MT-XVI'];
      if (p === 2) return ['INDEX', 'A. ELIGIBILITY CRITERIA ........ 2', 'B. HOW TO APPLY ........ 21', 'C. GENERAL INSTRUCTIONS ........ 25'];
      if (p === 3) return ['A. Participating Banks Summary'];
      if (p === 4) return ['Schedule of Events', 'GO TO INDEX 1'];
      if (p === 5) return ['ELIGIBILITY CRITERIA', 'Minimum age 20 years', 'GO TO INDEX 2'];
      if (p === 24) return ['HOW TO APPLY', 'Online registration instructions'];
      if (p === 28) return ['GENERAL INSTRUCTIONS', 'Important rules'];
      return [`Body text on physical page ${p}.`];
    });

    const res = await extractTextFromPdfBytes(makeMultiLinePdf(pages), { maxPages: 25 });
    assert.equal(res.selectionStrategy, 'toc_guided');
    assert.equal(res.tocDetected, true);
    assert.equal(res.printedPageOffset, 3);
    assert.match(res.offsetCalibrationReason ?? '', /\+3/);
    assert.equal(res.offsetCalibrationEvidence?.length, 2);
    assert.ok(res.extractedPageNumbers?.includes(5));
    assert.ok(res.extractedPageNumbers?.includes(24));
    assert.ok(res.extractedPageNumbers?.includes(28));
  });

  // 21. Inconsistent offset fallback
  await test('21. Conflicting printed-page markers reject calibration (offset=null) and preserve safe fallback', () => {
    const cal = calibratePrintedPageOffsetWithEvidence(
      [
        { pageNumber: 4, text: 'Header\nGO TO INDEX 1' },
        { pageNumber: 5, text: 'Header\nGO TO INDEX 4' },
      ],
      40
    );
    assert.equal(cal.offset, null);
    assert.match(cal.reason, /Conflicting/i);

    const plan = planPdfPageSelection(40, 10, { printedPageOffset: cal.offset });
    assert.equal(plan.strategy, 'balanced_head_tail');
    assert.equal(plan.printedPageOffset, null);
  });

  // 22. Printed-to-physical page mapping
  await test('22. Offset +3 maps IBPS printed pages 2->5, 21->24, 25->28 accurately', () => {
    const toc = parsePdfTocEntries(
      [
        {
          pageNumber: 2,
          text: [
            'INDEX',
            'A. ELIGIBILITY CRITERIA ........ 2',
            'B. HOW TO APPLY ........ 21',
            'C. GENERAL INSTRUCTIONS ........ 25',
          ].join('\n'),
        },
        { pageNumber: 4, text: 'Schedule\nGO TO INDEX 1' },
        { pageNumber: 5, text: 'Eligibility\nGO TO INDEX 2' },
      ],
      54,
      3
    );
    assert.equal(toc.reliable, true);
    assert.equal(toc.printedPageOffset, 3);
    assert.equal(toc.entries.find((e) => e.section === 'eligibility')?.physicalPage, 5);
    assert.equal(toc.entries.find((e) => e.section === 'how_to_apply')?.physicalPage, 24);
    assert.equal(toc.entries.find((e) => e.section === 'instructions')?.physicalPage, 28);
  });

  // 23. PDF page cap enforcement
  await test('23. Enforces per-source PDF caps (IBPS=25, ISRO=20) and global HARD_MAX_PAGES=40', () => {
    assert.equal(getMaxPdfPagesForSource('src-ibps'), 25);
    assert.equal(getMaxPdfPagesForSource('src-isro'), 20);
    assert.equal(selectTargetedPageNumbers(120, 999, [50, 60, 70]).length, 40);
    assert.equal(selectTargetedPageNumbers(54, getMaxPdfPagesForSource('src-ibps'), [5, 24, 28]).length, 25);
    assert.equal(selectTargetedPageNumbers(48, getMaxPdfPagesForSource('src-isro'), [10, 20, 30]).length, 20);
  });

  // 24. Phase 4.9 balanced page-selection regression + stable identity & source safety audit
  await test('24. Phase 4.9 balanced selection stays [1,2,3,4,11,12,13,14], hashes stay stable across title/deadline edits, and autoPublishAllowed=false on all 36 sources', () => {
    const plan = planPdfPageSelection(14, 8);
    assert.equal(plan.strategy, 'balanced_head_tail');
    assert.deepEqual(plan.pageNumbers, [1, 2, 3, 4, 11, 12, 13, 14]);

    // Stable identity for IBPS cycle IDs across title/anchor changes
    const k1 = computeStableIdentityKey({
      sourceId: 'src-ibps',
      recruitmentCycleId: 'CRP-CSA-XVI',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Doc_v1.pdf',
      title: 'Click here',
    });
    const k2 = computeStableIdentityKey({
      sourceId: 'src-ibps',
      recruitmentCycleId: 'CRP CSA_XVI',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Doc_v2.pdf',
      title: 'Common Recruitment Process for Customer Service Associates',
    });
    assert.equal(k1, k2);

    // Changing title or anchor while advtNumber stays fixed does NOT change content hash identity
    const h1 = computeNoticeHash({
      sourceId: 'src-sbi',
      advtNumber: 'CRPD/SCO/2026-27/32',
      officialUrl: SBI_SOURCE.officialRecruitmentPage,
      officialPdfUrl: 'https://sbi.bank.in/documents/77530/ADV_32.pdf',
      title: 'English (1 MB)',
    });
    const h2 = computeNoticeHash({
      sourceId: 'src-sbi',
      advtNumber: 'CRPD/SCO/2026-27/32',
      officialUrl: SBI_SOURCE.officialRecruitmentPage,
      officialPdfUrl: 'https://sbi.bank.in/documents/77530/ADV_32.pdf',
      title: 'RECRUITMENT OF SPECIALIST CADRE OFFICERS',
    });
    assert.equal(h1, h2);

    // All 36 sources must keep autoPublishAllowed: false
    const intel = getAllSourceIntelligence();
    assert.equal(intel.length, 36);
    assert.ok(intel.every((s) => s.autoPublishAllowed === false));
  });

  console.log(`ALL PHASE 4.15 TESTS PASSED: ${passed}/24`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
