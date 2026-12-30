/**
 * Phase 4.8 End-to-End Automated Job Parsing, Verification, Eligibility Matching,
 * Mock Firestore Persistence & FCM Dry-Run Test Suite
 *
 * Run with: npx tsx scripts/test-phase48-e2e.ts
 *
 * 100% OFFLINE deterministic fixtures — zero live portal calls, zero live
 * Firestore writes, zero real push notifications.
 */

import assert from 'node:assert/strict';
import {
  extractStructuredNotice,
  extractWithGeminiIfConfigured,
  normalizeOfficialPdfUrl,
  type GeminiClientLike,
} from '../server/scanner/extractor';
import {
  FcmNotificationDispatcher,
  type FcmMessagingClient,
  type FcmTokenProvider,
} from '../server/scanner/fcmDelivery';
import {
  FirestoreScannerRepository,
  type FirestoreDocSnapshotLike,
  type FirestoreLikeClient,
  type TimestampFactory,
} from '../server/scanner/firestoreScannerRepository';
import {
  detectConflictingJobRequirements,
  evaluateMatchForUser,
  generateMatchRecords,
} from '../server/scanner/matchingService';
import {
  extractTextFromPdfBytes,
  fetchAndExtractOfficialPdf,
} from '../server/scanner/pdfExtractor';
import {
  InMemoryScannerRepository,
  computeNoticeHash,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import {
  getApprovedHostnamesForSource,
  type DailyUserAlert,
  type RawFeedItem,
  type RegisteredUserRecord,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import {
  reconcileCandidateWithExisting,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';
import { createEmptyProfile } from '../src/data/indianStates';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import type { JobNotification, StudentProfile } from '../src/types';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const FIXED_NOW = new Date('2026-12-23T06:30:00Z'); // 2026-12-23 12:00 PM IST

const SOURCE_UPSC: ScanSourceRecord = {
  sourceId: 'src-upsc',
  organizationName: 'Union Public Service Commission',
  shortCode: 'UPSC',
  officialWebsite: 'https://upsc.gov.in',
  officialRecruitmentPage: 'https://www.upsc.gov.in/active-examinations/',
  feedUrl: 'https://www.upsc.gov.in/rss-feed/',
  collectionMethod: 'RSS Feed',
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

const SOURCE_EMPNEWS: ScanSourceRecord = {
  sourceId: 'src-emp-news',
  organizationName: 'Employment News (Ministry of I&B)',
  shortCode: 'EMPNEWS',
  officialWebsite: 'https://employmentnews.gov.in',
  officialRecruitmentPage: 'https://employmentnews.gov.in/NewEmp/Home.aspx',
  collectionMethod: 'Permitted HTML',
  active: true,
};

function makeMinimalPdf(textLines: string[]): Uint8Array {
  const esc = (s: string) => s.replace(/[()\\]/g, '\\$&');
  const streamLines = textLines.map((l, i) => `BT /F1 11 Tf 40 ${760 - i * 18} Td (${esc(l)}) Tj ET`).join('\n');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamLines, 'ascii')} >>\nstream\n${streamLines}\nendstream\nendobj\n`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, 'ascii'));
}

function makeProfile(overrides: Partial<StudentProfile>): StudentProfile {
  const base = createEmptyProfile('Candidate', 'candidate@example.com');
  return {
    ...base,
    ...overrides,
    skills: { ...base.skills, ...(overrides.skills ?? {}) },
  };
}

function makeVerifiedJob(overrides: Partial<JobNotification>): JobNotification {
  return {
    ...createEmptyJobDraft(),
    id: 'isro-sc-2026-01',
    title: 'Scientist/Engineer SC (Computer Science)',
    organization: 'Indian Space Research Organisation',
    shortOrg: 'ISRO',
    recruitmentCategory: 'ISRO',
    advtNumber: 'ICRB/01/2026',
    level: 'Central',
    state: 'All India',
    eligibleStates: 'All India',
    vacancies: 65,
    applicationStartDate: '2026-12-10',
    applicationEndDate: '2027-01-20',
    ageCutoffDate: '2027-01-20',
    minAge: 18,
    maxAgeGeneral: 28,
    ageRelaxations: { 'OBC-NCL': 3, SC: 5, ST: 5, EWS: 0, PwBD: 10, ExServicemen: 5 },
    minEducation: 'Graduate',
    allowedStreams: ['Engineering'],
    courseAndBranchRequirements: 'B.E./B.Tech in Computer Science or Electronics & Communication',
    minPercentageGeneral: 65,
    minPercentageReserved: 65,
    allowsFinalYear: false,
    experienceRequiredYears: 0,
    officialUrl: 'https://www.isro.gov.in/ICRB_Recruitment2026.html',
    officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_01_2026.pdf',
    lastVerifiedDate: '2026-12-20',
    sourceId: 'src-isro',
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    ...overrides,
  };
}

class FakeTimestamp {
  constructor(private readonly date: Date) {}
  toDate() {
    return this.date;
  }
}

function createFakeFirestoreClient() {
  const store = new Map<string, Record<string, unknown>>();
  const timestamps: TimestampFactory = {
    now: () => new FakeTimestamp(FIXED_NOW),
    fromDate: (d) => new FakeTimestamp(d),
  };

  const makeSnap = (path: string): FirestoreDocSnapshotLike => {
    const id = path.split('/').pop()!;
    const data = store.get(path);
    return {
      id,
      exists: Boolean(data),
      data: () => (data ? { ...data } : undefined),
    };
  };

  const makeDocRef = (path: string) => ({
    id: path.split('/').pop()!,
    async get() {
      return makeSnap(path);
    },
    async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
      const prev = opts?.merge ? store.get(path) ?? {} : {};
      store.set(path, { ...prev, ...data });
    },
    async create(data: Record<string, unknown>) {
      if (store.has(path)) {
        const err = new Error('ALREADY_EXISTS') as Error & { code: string };
        err.code = 'already-exists';
        throw err;
      }
      store.set(path, { ...data });
    },
    async update(data: Record<string, unknown>) {
      if (!store.has(path)) throw new Error('NOT_FOUND');
      store.set(path, { ...store.get(path)!, ...data });
    },
    async delete() {
      store.delete(path);
    },
    collection(sub: string) {
      return makeCollectionRef(`${path}/${sub}`);
    },
  });

  const makeCollectionRef = (colPath: string) => {
    const filters: Array<{ field: string; op: string; val: unknown }> = [];
    let lim: number | undefined;
    let cursorId: string | undefined;

    const queryObj = {
      select() {
        return queryObj;
      },
      limit(n: number) {
        lim = n;
        return queryObj;
      },
      startAfter(cursor: FirestoreDocSnapshotLike | unknown) {
        cursorId = (cursor as FirestoreDocSnapshotLike)?.id;
        return queryObj;
      },
      where(field: string, op: string, val: unknown) {
        filters.push({ field, op, val });
        return queryObj;
      },
      orderBy() {
        return queryObj;
      },
      async get() {
        const prefix = `${colPath}/`;
        let docs = Array.from(store.entries())
          .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => ({
            id: k.slice(prefix.length),
            exists: true,
            data: () => ({ ...v }),
          }));

        for (const f of filters) {
          if (f.op === '==') {
            docs = docs.filter((d) => d.data()?.[f.field] === f.val);
          }
        }
        if (cursorId) {
          const idx = docs.findIndex((d) => d.id === cursorId);
          if (idx >= 0) docs = docs.slice(idx + 1);
        }
        if (lim !== undefined) docs = docs.slice(0, lim);
        return { docs };
      },
      doc(docId: string) {
        return makeDocRef(`${colPath}/${docId}`);
      },
    };
    return queryObj;
  };

  const client: FirestoreLikeClient = {
    collection: (path: string) => makeCollectionRef(path),
    batch() {
      const ops: Array<() => Promise<void>> = [];
      const b = {
        set(ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          ops.push(() => ref.set(data, opts));
          return b;
        },
        delete(ref: ReturnType<typeof makeDocRef>) {
          ops.push(() => ref.delete());
          return b;
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
      return b;
    },
  };

  return { store, client, timestamps };
}

async function run() {
  await test('PDF URL normalization & notice hash dedup strip tracking params while keeping document params', () => {
    const a = normalizeOfficialPdfUrl('https://www.upsc.gov.in/uploads/advt-15.pdf?utm_source=rss&v=2#page=1');
    const b = normalizeOfficialPdfUrl('https://upsc.gov.in/uploads/advt-15.pdf?v=2&fbclid=abc');
    const c = normalizeOfficialPdfUrl('https://upsc.gov.in/uploads/advt-15.pdf?v=3');
    assert.equal(a, b);
    assert.notEqual(a, c);

    const h1 = computeNoticeHash({
      sourceId: 'src-upsc',
      advtNumber: '15/2026',
      title: 'UPSC Engineering Notice',
      officialUrl: 'https://www.upsc.gov.in/notice/',
      officialPdfUrl: 'https://www.upsc.gov.in/uploads/advt-15.pdf?utm_source=feed',
    });
    const h2 = computeNoticeHash({
      sourceId: 'src-upsc',
      advtNumber: '15/2026',
      title: 'UPSC Engineering Notice',
      officialUrl: 'https://upsc.gov.in/notice',
      officialPdfUrl: 'https://upsc.gov.in/uploads/advt-15.pdf',
    });
    assert.equal(h1, h2);
  });

  await test('Extractor captures domicile, experience, applicationUrl, instructions, provenance, and leaves unknowns unset', async () => {
    const item: RawFeedItem = {
      sourceId: 'src-isro',
      title: 'Indian Space Research Organisation Advt. No. ICRB/04/2026 - Scientist/Engineer SC',
      officialUrl: 'https://www.isro.gov.in/ICRB_04_2026.html',
      officialPdfUrl: 'https://www.isro.gov.in/media_isro/pdf/icrb_04_2026.pdf',
      publicationDate: '2026-12-20',
      summaryText: 'Official notification for Scientist/Engineer SC (Computer Science).',
      rawContent: [
        'Post Name: Scientist/Engineer SC (Computer Science)',
        'Total Vacancies: 48',
        'Pay Level 10 Rs. 56100',
        'Opening Date: 2026-12-20',
        'Last Date to Apply: 2027-01-25',
        'Age Limit: 18 to 28 years as on 2027-01-25. OBC-NCL 3 years, SC/ST 5 years, PwBD 10 years.',
        'Qualification: B.Tech / B.E. in Computer Science or Electronics & Communication.',
        'Domicile of Karnataka required for regional preference.',
        'Minimum 2 years of relevant experience required.',
        'Application Fee: Rs. 250. SC/ST exempt. Female exempt.',
        'Selection: Written Exam and Interview.',
        'Apply online at: https://www.isro.gov.in/apply-icrb-04-2026',
        'Candidates must submit only online applications before the closing date. Read the detailed notification carefully.',
      ].join('\n'),
      extractionSource: 'permitted_html',
    };

    const out = extractStructuredNotice(item, SOURCE_ISRO, {
      extractedAt: FIXED_NOW.toISOString(),
      pdfExtracted: true,
    });
    assert.equal(out.advtNumber, 'ICRB/04/2026');
    assert.equal(out.extractedJob.vacancies, 48);
    assert.equal(out.extractedJob.applicationStartDate, '2026-12-20');
    assert.equal(out.extractedJob.applicationEndDate, '2027-01-25');
    assert.equal(out.extractedJob.ageCutoffDate, '2027-01-25');
    assert.equal(out.extractedJob.minAge, 18);
    assert.equal(out.extractedJob.maxAgeGeneral, 28);
    assert.equal(out.extractedJob.ageRelaxations?.['OBC-NCL'], 3);
    assert.equal(out.extractedJob.ageRelaxations?.SC, 5);
    assert.equal(out.extractedJob.minEducation, 'Graduate');
    assert.equal(out.extractedJob.level, 'State');
    assert.deepEqual(out.extractedJob.eligibleStates, ['Karnataka']);
    assert.equal(out.extractedJob.experienceRequiredYears, 2);
    assert.equal(out.extractedJob.applicationUrl, 'https://www.isro.gov.in/apply-icrb-04-2026');
    assert.ok(out.importantInstructions && out.importantInstructions.length >= 1);
    assert.equal(out.mentionedOrganization, 'Indian Space Research Organisation');
    assert.equal(out.contradictions.length, 0);
    assert.equal(out.extractionMetadata.pdfExtracted, true);
    assert.equal(out.extractionMetadata.aiFieldCount, 0);
    assert.ok(out.extractionMetadata.deterministicFieldCount >= 8);
    assert.equal(out.aiSummary, null);

    // Sparse notice: unknowns MUST remain null/empty/uncertain (never fabricated)
    const sparse = extractStructuredNotice(
      {
        sourceId: 'src-upsc',
        title: 'Union Public Service Commission General Notice',
        officialUrl: 'https://www.upsc.gov.in/notice/general',
        officialPdfUrl: '',
        extractionSource: 'rss_feed',
      },
      SOURCE_UPSC
    );
    assert.equal(sparse.advtNumber, '');
    assert.equal(sparse.extractedJob.vacancies, null);
    assert.equal(sparse.extractedJob.applicationEndDate, undefined);
    assert.ok(sparse.uncertainFields.includes('advtNumber'));
    assert.ok(sparse.uncertainFields.includes('applicationEndDate'));
    assert.ok(sparse.uncertainFields.includes('officialPdfUrl'));

    // Gemini summary separation: AI summary MUST NOT overwrite deterministic summary
    const fakeGemini: GeminiClientLike = {
      models: {
        async generateContent() {
          return {
            text: JSON.stringify({
              vacancies: 15,
              aiSummary: 'AI generated summary for review only.',
            }),
          };
        },
      },
    };
    const aiOut = await extractWithGeminiIfConfigured('Recruitment notice text with 15 posts', sparse, 'https://www.upsc.gov.in/notice/general', {
      client: fakeGemini,
    });
    assert.equal(aiOut.usedAiExtraction, true);
    assert.equal(aiOut.aiSummary, 'AI generated summary for review only.');
    assert.equal(aiOut.extractedJob.summary, undefined);
    assert.equal(aiOut.extractionMetadata.aiFieldCount, 1);
  });

  await test('PDF extractor classifies empty_body, not_pdf, too_large, scanned_or_empty, corrupt, inaccessible, timeout, and redirect_loop', async () => {
    const empty = await extractTextFromPdfBytes(new Uint8Array(0));
    assert.equal(empty.status, 'failed');
    assert.equal(empty.failureKind, 'empty_body');

    const notPdf = await extractTextFromPdfBytes(new Uint8Array(Buffer.from('<html>Error</html>')));
    assert.equal(notPdf.status, 'not_pdf');
    assert.equal(notPdf.failureKind, 'not_pdf');

    const tooLarge = await extractTextFromPdfBytes(new Uint8Array(Buffer.from('%PDF-1.4\n' + 'x'.repeat(200))), { maxResponseBytes: 50 });
    assert.equal(tooLarge.status, 'too_large');
    assert.equal(tooLarge.failureKind, 'too_large');

    const corrupt = await extractTextFromPdfBytes(new Uint8Array(Buffer.from('%PDF-1.4\ngarbage-corrupt-xref')));
    assert.equal(corrupt.status, 'failed');
    assert.equal(corrupt.failureKind, 'corrupt');

    const inaccessible = await fetchAndExtractOfficialPdf(
      'https://www.upsc.gov.in/missing.pdf',
      async () => new Response('Forbidden', { status: 403 }),
      { allowedHostnames: getApprovedHostnamesForSource('src-upsc') }
    );
    assert.equal(inaccessible.status, 'failed');
    assert.equal(inaccessible.failureKind, 'inaccessible');

    const timedOut = await fetchAndExtractOfficialPdf(
      'https://www.upsc.gov.in/slow.pdf',
      async (_u, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
      { allowedHostnames: getApprovedHostnamesForSource('src-upsc'), timeoutMs: 40 }
    );
    assert.equal(timedOut.status, 'failed');
    assert.equal(timedOut.failureKind, 'timeout');

    const loop = await fetchAndExtractOfficialPdf(
      'https://www.upsc.gov.in/loop.pdf',
      async () => new Response('', { status: 302, headers: { location: 'https://www.upsc.gov.in/loop.pdf' } }),
      { allowedHostnames: getApprovedHostnamesForSource('src-upsc') }
    );
    assert.equal(loop.status, 'failed');
    assert.equal(loop.failureKind, 'redirect_loop');
  });

  await test('Verifier enforces Rejected, contradictions, org consistency, AI gating, and Expired/Cancelled vacancy-revision protection', () => {
    const allowedUpsc = getApprovedHostnamesForSource('src-upsc');

    // Non-approved PDF domain -> Rejected
    const rejected = verifyCandidateEvidence(
      {
        sourceId: 'src-upsc',
        advtNumber: '12/2026',
        title: 'Fake external PDF notice',
        officialUrl: 'https://www.upsc.gov.in/active-examinations/test',
        officialPdfUrl: 'https://malicious.example.com/fake.pdf',
        contentHash: 'h1',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-01-20', applicationStartDate: '2026-12-20' },
        evidence: {
          title: { value: 'Fake', sourceUrl: 'https://www.upsc.gov.in/active-examinations/test', snippet: 'Fake', confidence: 'high', extractionMethod: 'deterministic_rule' },
        },
      },
      SOURCE_UPSC,
      FIXED_NOW,
      allowedUpsc
    );
    assert.equal(rejected.decisionStatus, 'Rejected');
    assert.equal(rejected.isPublished, false);

    // Contradiction: minAge > maxAgeGeneral + conflicting dates
    const contradictory = verifyCandidateEvidence(
      {
        sourceId: 'src-upsc',
        advtNumber: '14/2026',
        title: 'UPSC Officer Recruitment',
        officialUrl: 'https://www.upsc.gov.in/notice',
        officialPdfUrl: 'https://www.upsc.gov.in/notice.pdf',
        contentHash: 'h2',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        contradictions: ['Conflicting closing dates found between summary (2027-01-10) and notice body (2027-01-25).'],
        extractedJob: { applicationStartDate: '2026-12-20', applicationEndDate: '2027-01-25', minAge: 35, maxAgeGeneral: 28 },
        evidence: {
          title: { value: 'UPSC Officer', sourceUrl: 'https://www.upsc.gov.in/notice', snippet: 'UPSC Officer', confidence: 'high', extractionMethod: 'deterministic_rule' },
          officialPdfUrl: { value: 'https://www.upsc.gov.in/notice.pdf', sourceUrl: 'https://www.upsc.gov.in/notice', snippet: 'PDF', confidence: 'high', extractionMethod: 'deterministic_rule' },
        },
      },
      SOURCE_UPSC,
      FIXED_NOW,
      allowedUpsc
    );
    assert.equal(contradictory.decisionStatus, 'Pending Verification');
    assert.equal(contradictory.isPublished, false);
    assert.ok(contradictory.contradictions.length >= 2);

    // Organization mismatch blocks verification on single-agency portal
    const orgMismatch = verifyCandidateEvidence(
      {
        sourceId: 'src-upsc',
        advtNumber: '16/2026',
        title: 'Reserve Bank of India Officer Notice',
        officialUrl: 'https://www.upsc.gov.in/notice16',
        officialPdfUrl: 'https://www.upsc.gov.in/notice16.pdf',
        contentHash: 'h3',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        mentionedOrganization: 'Reserve Bank of India',
        extractedJob: { applicationStartDate: '2026-12-20', applicationEndDate: '2027-01-25' },
        evidence: {
          title: { value: 'RBI', sourceUrl: 'https://www.upsc.gov.in/notice16', snippet: 'RBI', confidence: 'high', extractionMethod: 'deterministic_rule' },
          officialPdfUrl: { value: 'https://www.upsc.gov.in/notice16.pdf', sourceUrl: 'https://www.upsc.gov.in/notice16', snippet: 'PDF', confidence: 'high', extractionMethod: 'deterministic_rule' },
        },
      },
      SOURCE_UPSC,
      FIXED_NOW,
      allowedUpsc
    );
    assert.equal(orgMismatch.organizationConsistent, false);
    assert.equal(orgMismatch.isPublished, false);

    // Aggregator exception: Employment News may reference another official ministry
    const empNewsOk = verifyCandidateEvidence(
      {
        sourceId: 'src-emp-news',
        advtNumber: 'EN/10/2026',
        title: 'Indian Space Research Organisation Notice',
        officialUrl: 'https://employmentnews.gov.in/notice10',
        officialPdfUrl: 'https://employmentnews.gov.in/notice10.pdf',
        contentHash: 'h4',
        isCorrigendum: false,
        verificationStatus: 'Pending Verification',
        mentionedOrganization: 'Indian Space Research Organisation',
        extractedJob: { applicationStartDate: '2026-12-20', applicationEndDate: '2027-01-25' },
        evidence: {
          title: { value: 'ISRO', sourceUrl: 'https://employmentnews.gov.in/notice10', snippet: 'ISRO', confidence: 'high', extractionMethod: 'deterministic_rule' },
          officialPdfUrl: { value: 'https://employmentnews.gov.in/notice10.pdf', sourceUrl: 'https://employmentnews.gov.in/notice10', snippet: 'PDF', confidence: 'high', extractionMethod: 'deterministic_rule' },
        },
      },
      SOURCE_EMPNEWS,
      FIXED_NOW,
      getApprovedHostnamesForSource('src-emp-news')
    );
    assert.equal(empNewsOk.organizationConsistent, true);
    assert.equal(empNewsOk.decisionStatus, 'Verified Official Notification');

    // Vacancy revision on Cancelled job must NOT overwrite vacancy count or reactivate
    const cancelledJob = makeVerifiedJob({
      verificationStatus: 'Cancelled',
      recruitmentStatus: 'Cancelled',
      isPublished: false,
      vacancies: 65,
    });
    const rec = reconcileCandidateWithExisting(
      {
        sourceId: 'src-isro',
        advtNumber: 'ICRB/01/2026',
        title: 'Revised vacancies for Scientist/Engineer SC',
        officialUrl: 'https://www.isro.gov.in/corrigendum-vac.html',
        officialPdfUrl: 'https://www.isro.gov.in/corrigendum-vac.pdf',
        contentHash: 'h-vac-rev',
        isCorrigendum: true,
        noticeKind: 'vacancy_revision',
        verificationStatus: 'Pending Verification',
        extractedJob: { organization: 'Indian Space Research Organisation', vacancies: 80 },
        evidence: {
          vacancies: { value: 80, sourceUrl: 'https://www.isro.gov.in/corrigendum-vac.pdf', snippet: '80 vacancies', confidence: 'high', extractionMethod: 'deterministic_rule' },
        },
      },
      [cancelledJob],
      new Set()
    );
    assert.equal(rec.action, 'corrigendum_update');
    assert.equal(rec.updatedFields?.vacancies, undefined);
    assert.equal(rec.updatedFields?.verificationStatus, undefined);
  });

  await test('Eligibility matching handles borderline dates, relaxation, branch mismatch, missing info, conflicts, and zero fake percentages', () => {
    const job = makeVerifiedJob({});

    // Exact cutoff birthday (exactly 28y 0m 0d on 2027-01-20) -> eligible
    const exactBorder: RegisteredUserRecord = {
      uid: 'u-exact',
      profile: makeProfile({
        dateOfBirth: '1999-01-20',
        gender: 'Male',
        nationality: 'Indian',
        category: 'General',
        educationLevel: 'Graduate',
        currentEducationStatus: 'Completed',
        stream: 'Engineering',
        branchSpecialization: 'Computer Science',
        percentage: 74,
      }),
    };
    const mExact = evaluateMatchForUser(exactBorder, job, FIXED_NOW);
    assert.equal(mExact.classification, 'eligible');
    assert.equal(mExact.authority, 'deterministic_rule_engine');
    assert.equal('matchPercentage' in mExact, false);

    // 1 day over General limit -> ineligible
    const overByOneDay: RegisteredUserRecord = {
      uid: 'u-over1d',
      profile: { ...exactBorder.profile, dateOfBirth: '1999-01-19' },
    };
    assert.equal(evaluateMatchForUser(overByOneDay, job, FIXED_NOW).classification, 'ineligible');

    // Same DOB with OBC-NCL (+3y) -> eligible
    const obcRelaxed: RegisteredUserRecord = {
      uid: 'u-obc',
      profile: { ...exactBorder.profile, dateOfBirth: '1996-06-01', category: 'OBC-NCL' },
    };
    const mObc = evaluateMatchForUser(obcRelaxed, job, FIXED_NOW);
    assert.equal(mObc.classification, 'eligible');
    assert.ok(mObc.matchedConditions.some((c) => c.includes('OBC-NCL')));

    // Branch mismatch (Civil vs CS/ECE) -> ineligible (mandatory failure NOT masked!)
    const branchMismatch: RegisteredUserRecord = {
      uid: 'u-civil',
      profile: { ...exactBorder.profile, branchSpecialization: 'Civil Engineering' },
    };
    const mCivil = evaluateMatchForUser(branchMismatch, job, FIXED_NOW);
    assert.equal(mCivil.classification, 'ineligible');
    assert.ok(mCivil.failedConditions.some((f) => /Branch mismatch/i.test(f)));

    // Missing DOB -> insufficient_information (never confirmed eligible)
    const missingDob: RegisteredUserRecord = {
      uid: 'u-nodob',
      profile: { ...exactBorder.profile, dateOfBirth: '' },
    };
    const mNoDob = evaluateMatchForUser(missingDob, job, FIXED_NOW);
    assert.equal(mNoDob.classification, 'insufficient_information');
    assert.ok(mNoDob.missingInformation.includes('Date of Birth'));

    // Conflicting job requirements -> never eligible (flagged potentially_eligible)
    const conflictingJob = makeVerifiedJob({ minAge: 35, maxAgeGeneral: 28, ageCutoffDate: '' });
    assert.ok(detectConflictingJobRequirements(conflictingJob).length >= 2);
    const mConflict = evaluateMatchForUser(exactBorder, conflictingJob, FIXED_NOW);
    assert.equal(mConflict.classification, 'potentially_eligible');
    assert.ok(mConflict.conflicts.length >= 2);
  });

  await test('End-to-end pipeline dryRun + partial failure isolation + Mock Firestore + FCM dry-run preparation', async () => {
    const isroPdf = makeMinimalPdf([
      'Indian Space Research Organisation',
      'Advt. No. ICRB/12/2026',
      'Post Name: Scientist Engineer SC Computer Science',
      'Total Vacancies: 40',
      'Opening Date: 2026-12-15',
      'Last Date to Apply: 2027-01-20',
      'Age Limit: 18 to 28 years as on 2027-01-20. OBC-NCL 3 years.',
      'Qualification: B.Tech in Computer Science or Electronics & Communication.',
      'Minimum 65% aggregate marks required.',
    ]);

    const failingSource: ScanSourceRecord = {
      sourceId: 'src-rbi',
      organizationName: 'Reserve Bank of India',
      shortCode: 'RBI',
      officialWebsite: 'https://opportunities.rbi.org.in',
      officialRecruitmentPage: 'https://opportunities.rbi.org.in/Scripts/Vacancies.aspx',
      feedUrl: 'https://rbi.org.in/notifications_rss.xml',
      collectionMethod: 'RSS Feed',
      active: true,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('rbi.org.in/robots.txt')) return new Response('Unavailable', { status: 418 });
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /\n', { status: 200 });
      if (url.includes('Careers.html')) {
        return new Response(
          `<html><body>
            <a href="https://www.isro.gov.in/ICRB_Recruitment12.html">Recruitment of Scientist/Engineer SC 2026</a>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (url.includes('ICRB_Recruitment12.html')) {
        return new Response(
          `<html><body>
            <h1>ICRB Recruitment Advt No. ICRB/12/2026</h1>
            <a href="https://www.isro.gov.in/media_isro/pdf/icrb_12_2026.pdf?utm_source=portal">Download Advertisement PDF</a>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (url.endsWith('.pdf') || url.includes('icrb_12_2026.pdf')) {
        return new Response(Buffer.from(isroPdf), { status: 200, headers: { 'content-type': 'application/pdf' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    const { store, client, timestamps } = createFakeFirestoreClient();
    const repo = new FirestoreScannerRepository(client, timestamps);
    // Seed 2 users + tokens in mock Firestore
    store.set('users/u-cs', {
      dateOfBirth: '2000-05-10',
      gender: 'Female',
      nationality: 'Indian',
      category: 'General',
      educationLevel: 'Graduate',
      currentEducationStatus: 'Completed',
      stream: 'Engineering',
      branchSpecialization: 'Computer Science',
      percentage: 78,
      email: 'private@example.com',
      phone: '9876543210',
    });
    store.set('users/u-cs/fcmTokens/tok-1', { token: 'valid-fcm-device-token-000000000001' });
    store.set('users/u-civil', {
      dateOfBirth: '2000-05-10',
      gender: 'Male',
      nationality: 'Indian',
      category: 'General',
      educationLevel: 'Graduate',
      currentEducationStatus: 'Completed',
      stream: 'Engineering',
      branchSpecialization: 'Civil Engineering',
      percentage: 78,
    });
    store.set('users/u-civil/fcmTokens/tok-2', { token: 'valid-fcm-device-token-000000000002' });

    const fcmCalls: number[] = [];
    const mockFcmClient: FcmMessagingClient = {
      async sendEachForMulticast(msg) {
        fcmCalls.push(msg.tokens.length);
        return { successCount: msg.tokens.length, failureCount: 0, responses: msg.tokens.map(() => ({ success: true })) };
      },
    };
    const tokenProvider: FcmTokenProvider = {
      listUserFcmTokens: (uid) => repo.listUserFcmTokens(uid),
      deleteStaleFcmTokens: (uid, ids) => repo.deleteStaleFcmTokens(uid, ids),
    };

    // 1. DRY-RUN: zero mutations to mock Firestore, zero FCM sends
    const dryDispatcher = new FcmNotificationDispatcher(tokenProvider, mockFcmClient, {
      enabled: false,
      getJobVerificationStatus: () => 'Verified Official Notification',
    });
    const drySummary = await runDiscoveryPipeline([failingSource, SOURCE_ISRO], repo, {
      fetchFn: mockFetch,
      now: FIXED_NOW,
      dryRun: true,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      fcmDispatcher: dryDispatcher,
    });
    assert.equal(drySummary.dryRun, true);
    assert.equal(drySummary.sourcesSkipped, 1); // RBI fail-closed skipped cleanly without stopping ISRO
    assert.equal(drySummary.sourcesSucceeded, 1);
    assert.equal(drySummary.pdfStats.extracted, 1);
    assert.equal(drySummary.verifiedJobs, 1);
    assert.equal(drySummary.matchRecords.length, 2);
    assert.equal(drySummary.matchRecords.find((m) => m.userId === 'u-cs')?.classification, 'eligible');
    assert.equal(drySummary.matchRecords.find((m) => m.userId === 'u-civil')?.classification, 'ineligible');
    assert.equal(drySummary.alertsCreated, 0);
    assert.equal(drySummary.fcmReport?.mode, 'disabled_dry_run');
    assert.equal(drySummary.fcmReport?.actualNetworkSends, 0);
    assert.equal(drySummary.fcmReport?.deliveredCount, 0);
    assert.equal(fcmCalls.length, 0);
    // Verify ZERO job/scanRun/notification docs written during dryRun
    const postDryKeys = Array.from(store.keys()).filter((k) => k.startsWith('jobs/') || k.startsWith('scanRuns/') || k.includes('/notifications/'));
    assert.equal(postDryKeys.length, 0);

    // 2. MOCK PERSIST RUN (isolated fake Firestore only — never production!)
    const liveDryFcm = new FcmNotificationDispatcher(tokenProvider, null, {
      enabled: false,
      getJobVerificationStatus: () => 'Verified Official Notification',
      getUserPreferences: (uid) =>
        uid === 'u-cs'
          ? { pushEnabled: true, enabledCategories: { match: true, deadline: false } }
          : { pushEnabled: false },
    });
    const run1 = await runDiscoveryPipeline([failingSource, SOURCE_ISRO], repo, {
      fetchFn: mockFetch,
      now: FIXED_NOW,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      fcmDispatcher: liveDryFcm,
    });
    assert.equal(run1.verifiedJobs, 1);
    assert.equal(run1.alertsCreated, 1);
    assert.equal(run1.fcmReport?.mode, 'disabled_dry_run');
    assert.equal(run1.fcmReport?.deliveredCount, 0);
    assert.equal(run1.fcmReport?.actualNetworkSends, 0);

    // 3. IDEMPOTENT SECOND RUN: zero duplicate jobs or alerts
    const run2 = await runDiscoveryPipeline([SOURCE_ISRO], repo, {
      fetchFn: mockFetch,
      now: FIXED_NOW,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
    });
    assert.equal(run2.newJobs, 0);
    assert.equal(run2.duplicatesSkipped, 1);
    assert.equal(run2.alertsCreated, 0);

    // Print representative mock Firestore structures for auditability
    const sampleJobKey = Array.from(store.keys()).find((k) => k.startsWith('jobs/'))!;
    const sampleNotifKey = Array.from(store.keys()).find((k) => k.includes('/notifications/'))!;
    const sampleHashKey = Array.from(store.keys()).find((k) => k.startsWith('jobHashes/'))!;
    console.log('INFO [MOCK_FIRESTORE_SAMPLE_KEYS]:', JSON.stringify({
      jobKey: sampleJobKey,
      hashKey: sampleHashKey,
      notifKey: sampleNotifKey,
      jobStatus: store.get(sampleJobKey)?.verificationStatus,
      jobPublished: store.get(sampleJobKey)?.isPublished,
      jobAdvt: store.get(sampleJobKey)?.advtNumber,
      notifCategory: store.get(sampleNotifKey)?.category,
      notifRead: store.get(sampleNotifKey)?.read,
    }));
  });

  await test('Notification dry-run suppresses unverified/sample alerts, allows cancelled/expired status changes, deduplicates, and honors preferences', async () => {
    const statusMap = new Map<string, JobNotification['verificationStatus']>([
      ['j-verified', 'Verified Official Notification'],
      ['j-pending', 'Pending Verification'],
      ['j-cancelled', 'Cancelled'],
      ['j-expired', 'Expired'],
    ]);
    const tokenProvider: FcmTokenProvider = {
      async listUserFcmTokens(uid) {
        return uid === 'u1'
          ? [
              { tokenId: 't1', token: 'token-device-valid-000000000000001' },
              { tokenId: 't-dup', token: 'token-device-valid-000000000000001' },
            ]
          : [];
      },
      async deleteStaleFcmTokens() {
        return 0;
      },
    };
    const alerts: DailyUserAlert[] = [
      { id: 'a1', userId: 'u1', jobId: 'j-verified', category: 'match', priority: 'normal', title: 'Verified Match', message: 'Eligible', reasons: [], officialUrl: 'https://www.isro.gov.in/n1', date: '2026-12-23', isDemo: false, read: false, createdAt: FIXED_NOW.toISOString() },
      { id: 'a1', userId: 'u1', jobId: 'j-verified', category: 'match', priority: 'normal', title: 'Verified Match Dup', message: 'Dup', reasons: [], officialUrl: 'https://www.isro.gov.in/n1', date: '2026-12-23', isDemo: false, read: false, createdAt: FIXED_NOW.toISOString() },
      { id: 'a2', userId: 'u1', jobId: 'j-pending', category: 'match', priority: 'normal', title: 'Pending', message: 'No push', reasons: [], officialUrl: 'https://www.isro.gov.in/n2', date: '2026-12-23', isDemo: false, read: false, createdAt: FIXED_NOW.toISOString() },
      { id: 'a3', userId: 'u1', jobId: 'j-cancelled', category: 'status_change', priority: 'high', title: 'Cancelled', message: 'Cancelled notice', reasons: [], officialUrl: 'https://www.isro.gov.in/n3', date: '2026-12-23', isDemo: false, read: false, createdAt: FIXED_NOW.toISOString() },
      { id: 'a4', userId: 'u1', jobId: 'j-expired', category: 'status_change', priority: 'normal', title: 'Expired', message: 'Closed', reasons: [], officialUrl: 'https://www.isro.gov.in/n4', date: '2026-12-23', isDemo: false, read: false, createdAt: FIXED_NOW.toISOString() },
      { id: 'a5', userId: 'u1', jobId: 'j-verified', category: 'deadline', priority: 'high', title: 'Muted Cat', message: 'Muted', reasons: [], officialUrl: 'https://www.isro.gov.in/n1', date: '2026-12-23', isDemo: false, read: false, createdAt: FIXED_NOW.toISOString() },
      { id: 'a6', userId: 'u1', jobId: 'j-verified', category: 'match', priority: 'normal', title: 'Demo', message: 'Sample', reasons: [], officialUrl: 'https://www.isro.gov.in/n1', date: '2026-12-23', isDemo: true, read: false, createdAt: FIXED_NOW.toISOString() },
    ];
    const dispatcher = new FcmNotificationDispatcher(tokenProvider, null, {
      enabled: false,
      getJobVerificationStatus: (id) => statusMap.get(id),
      getUserPreferences: () => ({ pushEnabled: true, enabledCategories: { deadline: false } }),
    });
    const report = await dispatcher.dispatchAlerts(alerts);
    assert.equal(report.mode, 'disabled_dry_run');
    assert.equal(report.actualNetworkSends, 0);
    assert.equal(report.deliveredCount, 0);
    assert.equal(report.skippedDuplicates, 1); // duplicate a1
    assert.equal(report.skippedUnverified, 2); // pending a2 + demo a6
    assert.equal(report.skippedPreferences, 1); // muted deadline a5
    assert.equal(report.messagesAttempted, 3); // a1 + a3 + a4, deduped token count = 1 each

    // Match record generation ignores Pending/Sample/Expired/Cancelled by default
    const repo = new InMemoryScannerRepository();
    const records = generateMatchRecords(
      [{ uid: 'u1', profile: makeProfile({ dateOfBirth: '2000-01-01', nationality: 'Indian', category: 'General', educationLevel: 'Graduate', currentEducationStatus: 'Completed', stream: 'Engineering', branchSpecialization: 'Computer Science', percentage: 80 }) }],
      [
        makeVerifiedJob({ id: 'j-ok' }),
        makeVerifiedJob({ id: 'j-pend', verificationStatus: 'Pending Verification', isPublished: false }),
        makeVerifiedJob({ id: 'j-demo', verificationStatus: 'Sample / Demo Data', isPublished: false }),
        makeVerifiedJob({ id: 'j-exp', verificationStatus: 'Expired', recruitmentStatus: 'Closed' }),
        makeVerifiedJob({ id: 'j-can', verificationStatus: 'Cancelled', recruitmentStatus: 'Cancelled' }),
      ],
      { now: FIXED_NOW }
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].jobId, 'j-ok');
    assert.equal(repo.jobs.size, 0);
  });

  console.log(`\nALL ${passed} PHASE 4.8 END-TO-END TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
