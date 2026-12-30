/**
 * Major Phase 4.13 — IBPS Adapter Hygiene & End-to-End Automated Pipeline Audit Tests
 *
 * Strictly offline, zero network calls, zero production Firestore writes.
 * Run: npx tsx scripts/test-major-phase413-audit.ts
 */

import assert from 'node:assert/strict';
import { createEmptyProfile } from '../src/data/indianStates';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import type { JobNotification } from '../src/types';
import {
  classifyIbpsListingItem,
  getIbpsDetailPriority,
  ibpsAdapter,
  IBPS_CRP_UPDATES_URL,
  isIbpsCautionOrNavNotice,
} from '../server/scanner/adapters/portalAdapters';
import {
  classifyDocumentReference,
  classifyNoticeKind,
  extractContextualRecruitmentAdvtNumber,
  extractStructuredNotice,
  extractVacancyBreakdown,
} from '../server/scanner/extractor';
import {
  FirestoreScannerRepository,
  type FirestoreCollectionRefLike,
  type FirestoreDocRefLike,
  type FirestoreDocSnapshotLike,
  type FirestoreLikeClient,
  type FirestoreQueryLike,
  type FirestoreWriteBatchLike,
} from '../server/scanner/firestoreScannerRepository';
import { matchJobsForUser } from '../server/scanner/matchingService';
import {
  getApprovedHostnamesForSource,
  type ScanSourceRecord,
} from '../server/scanner/scannerConfig';
import {
  computeNoticeHash,
  InMemoryScannerRepository,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import {
  matchParentAdvertisement,
  reconcileCandidateWithExisting,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(err instanceof Error ? `        ${err.message}` : String(err));
  }
}

const FIXED_NOW = new Date('2026-12-25T06:00:00.000Z');

const IBPS_SOURCE: ScanSourceRecord = {
  sourceId: 'src-ibps',
  organizationName: 'Institute of Banking Personnel Selection',
  shortCode: 'IBPS',
  officialWebsite: 'https://www.ibps.in',
  officialRecruitmentPage: 'https://www.ibps.in/index.php/recruitment/',
  collectionMethod: 'Permitted HTML',
  active: true,
};

function makeFakeFirestore(options?: {
  failSweepJobId?: () => string | null;
  transientFailuresBeforeSuccess?: { docId: string; remaining: number };
  alwaysFailDocId?: string;
}): {
  db: FirestoreLikeClient;
  store: Map<string, Map<string, Record<string, unknown>>>;
} {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const getCol = (path: string) => {
    let m = store.get(path);
    if (!m) {
      m = new Map();
      store.set(path, m);
    }
    return m;
  };
  const makeSnap = (id: string, data: Record<string, unknown> | undefined): FirestoreDocSnapshotLike => ({
    id,
    exists: data !== undefined,
    data: () => (data ? { ...data } : undefined),
  });
  const maybeFail = (docId: string) => {
    if (options?.alwaysFailDocId && docId === options.alwaysFailDocId) {
      const e = new Error('UNAVAILABLE: simulated persistent failure') as Error & { code: string };
      e.code = 'UNAVAILABLE';
      throw e;
    }
    const failId = options?.failSweepJobId?.() ?? null;
    if (failId && docId === failId) {
      const e = new Error('PERMISSION_DENIED: simulated write failure') as Error & { code: string };
      e.code = 'permission-denied';
      throw e;
    }
    if (
      options?.transientFailuresBeforeSuccess &&
      docId === options.transientFailuresBeforeSuccess.docId &&
      options.transientFailuresBeforeSuccess.remaining > 0
    ) {
      options.transientFailuresBeforeSuccess.remaining--;
      const e = new Error('UNAVAILABLE: transient') as Error & { code: string };
      e.code = 'UNAVAILABLE';
      throw e;
    }
  };
  const makeDocRef = (colPath: string, docId: string): FirestoreDocRefLike => ({
    id: docId,
    async get() {
      return makeSnap(docId, getCol(colPath).get(docId));
    },
    async set(data, opts) {
      maybeFail(docId);
      const col = getCol(colPath);
      const prev = col.get(docId);
      col.set(docId, opts?.merge && prev ? { ...prev, ...data } : { ...data });
    },
    async create(data) {
      maybeFail(docId);
      const col = getCol(colPath);
      if (col.has(docId)) {
        const err = new Error('ALREADY_EXISTS') as Error & { code: number };
        err.code = 6;
        throw err;
      }
      col.set(docId, { ...data });
    },
    async update(data) {
      maybeFail(docId);
      const col = getCol(colPath);
      const prev = col.get(docId);
      if (!prev) throw new Error(`Not found: ${colPath}/${docId}`);
      col.set(docId, { ...prev, ...data });
    },
    async delete() {
      getCol(colPath).delete(docId);
    },
    collection(sub) {
      return makeColRef(`${colPath}/${docId}/${sub}`);
    },
  });
  const makeColRef = (path: string): FirestoreCollectionRefLike => {
    const query: FirestoreQueryLike = {
      select() {
        return query;
      },
      limit() {
        return query;
      },
      startAfter() {
        return query;
      },
      where() {
        return query;
      },
      orderBy() {
        return query;
      },
      async get() {
        const docs = Array.from(getCol(path).entries()).map(([id, data]) => makeSnap(id, data));
        return { docs };
      },
    };
    return {
      ...query,
      doc: (id: string) => makeDocRef(path, id),
    };
  };
  const db: FirestoreLikeClient = {
    collection: makeColRef,
    batch(): FirestoreWriteBatchLike {
      const ops: Array<() => void> = [];
      const b: FirestoreWriteBatchLike = {
        set(ref, data, opts) {
          ops.push(() => {
            maybeFail(ref.id);
            const matchCol = Array.from(store.entries()).find(([, map]) => map.has(ref.id));
            // Infer path from jobs vs jobHashes by payload shape
            const colName = 'sourceId' in data && 'title' in data ? 'jobs' : 'jobHashes';
            const col = getCol(colName);
            const prev = col.get(ref.id);
            col.set(ref.id, opts?.merge && prev ? { ...prev, ...data } : { ...data });
            void matchCol;
          });
          return b;
        },
        delete() {
          return b;
        },
        async commit() {
          for (const op of ops) op();
        },
      };
      return b;
    },
  };
  return { db, store };
}

const fakeTimestamps = {
  now: () => ({ toDate: () => FIXED_NOW }),
  fromDate: (d: Date) => ({ toDate: () => d }),
};

function makeFetch(routes: Record<string, { status?: number; body?: string | Buffer; contentType?: string }>, hits?: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    hits?.push(url);
    const route = routes[url];
    if (!route) {
      if (url.endsWith('/robots.txt')) {
        return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    const status = route.status ?? 200;
    const contentType = route.contentType ?? (Buffer.isBuffer(route.body) ? 'application/pdf' : 'text/html');
    const body = route.body ?? '';
    return new Response(body as BodyInit, {
      status,
      headers: { 'content-type': contentType },
    });
  }) as typeof fetch;
}

function makeBaseJob(overrides: Partial<JobNotification>): JobNotification {
  return {
    ...createEmptyJobDraft(),
    id: overrides.id ?? 'job-ibps-parent',
    sourceId: 'src-ibps',
    organization: 'Institute of Banking Personnel Selection',
    shortOrg: 'IBPS',
    recruitmentCategory: 'Banking',
    title: 'Common Recruitment Process for PO/MT (CRP-PO/MT-XVI)',
    advtNumber: '',
    officialUrl: 'https://www.ibps.in/index.php/management-trainees-xvi/',
    officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI.pdf',
    lastVerifiedDate: '2026-12-20',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-01-15',
    minAge: 20,
    maxAgeGeneral: 30,
    minEducation: 'Graduate',
    vacancies: 4000,
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    ...overrides,
  };
}

async function run() {
  console.log('\n=== Major Phase 4.13 Audit Test Suite ===\n');

  // --- 3A: O.M. vs Advertisement Reference Classification ---
  await test('3A.1 Classifies DoPT/DEPwD O.M. 38-16/2020-DD-III as office_memorandum, never advtNumber', () => {
    const cls = classifyDocumentReference(
      '38-16/2020-DD-III',
      'As per DEPwD O.M. No. 38-16/2020-DD-III dated 10.08.2022 regarding guidelines for PwD candidates',
      'O.M. No. '
    );
    assert.equal(cls.kind, 'office_memorandum');
    const extracted = extractContextualRecruitmentAdvtNumber(
      'Notice - Clarification for PwD candidates under CRP-PO/MT-XVI',
      'In reference to O.M. No. 38-16/2020-DD-III dated 10.08.2022 issued by DEPwD, candidates with benchmark disabilities...'
    );
    assert.equal(extracted.value, '');
    assert.ok(extracted.nonRecruitmentReferences.some((r) => r.raw === '38-16/2020-DD-III' && r.kind === 'office_memorandum'));
  });

  await test('3A.2 Preserves legitimate & unfamiliar recruitment advertisement number formats', () => {
    for (const [sample, expected] of [
      ['Advt. No. CRPD/SCO/2026-27/32 Recruitment of Specialist Cadre Officers', 'CRPD/SCO/2026-27/32'],
      ['Advertisement No. URSC:04:2026 Scientist/Engineer', 'URSC:04:2026'],
      ['Employment Notice No. ENG/2026/01-SPECIAL for Engineers', 'ENG/2026/01-SPECIAL'],
    ] as const) {
      const res = extractContextualRecruitmentAdvtNumber(sample, sample);
      assert.equal(res.value, expected, `Expected ${expected} from "${sample}", got "${res.value}"`);
    }
  });

  await test('3A.3 Distinguishes F. No. / circular / court order refs from advertisement numbers', () => {
    const ext = extractStructuredNotice(
      {
        sourceId: 'src-ibps',
        title: 'Notice clarification for PwD candidates CRP-PO/MT-XVI',
        officialUrl: 'https://www.ibps.in/index.php/management-trainees/',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Notice-clarification-for-PwD.pdf',
        summaryText: 'Ref F. No. 12-4/2025-SCT circular and O.M. No. 38-16/2020-DD-III dated 10.08.2022 and Order No. 45/2025',
        extractionSource: 'permitted_html',
      },
      IBPS_SOURCE
    );
    assert.equal(ext.advtNumber, '');
    assert.equal(ext.recruitmentCycleId, 'CRP-PO/MT-XVI');
    assert.ok((ext.nonRecruitmentReferences?.length ?? 0) >= 2);
  });

  // --- 3B: Caution Notice & Navigation Filtering ---
  await test('3B.1 Excludes IBPS trademark/proprietary caution notices and mega-menu nav leaks', () => {
    const caution1 = {
      title: 'Caution Notice regarding misuse of IBPS proprietary rights',
      officialUrl: 'https://www.ibps.in/wp-content/uploads/notice-final-1.pdf',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/notice-final-1.pdf',
    };
    const caution2 = {
      title: 'Trade Mark Caution Notice',
      officialUrl: 'https://www.ibps.in/wp-content/uploads/IBPS-Trademark-Caution-Notice.pdf',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/IBPS-Trademark-Caution-Notice.pdf',
    };
    const navLeak = {
      title: 'CRP - RRBs CRP - CLERKS CRP - PO/MT CRP - SPL OVERVIEW CAREERS TENDERS HIGHLIGHTS ACADEMICS GALLERY -->',
      officialUrl: 'https://www.ibps.in/index.php/crp-rrbs/',
      officialPdfUrl: '',
    };
    assert.equal(isIbpsCautionOrNavNotice(caution1), true);
    assert.equal(classifyIbpsListingItem(caution1), 'excluded_caution');
    assert.equal(classifyIbpsListingItem(caution2), 'excluded_caution');
    assert.equal(classifyIbpsListingItem(navLeak), 'excluded_nav');
  });

  await test('3B.2 Retains genuine CRP ads, corrigenda, PwD clarifications, and vacancy annexures while dropping proformas', () => {
    assert.equal(
      classifyIbpsListingItem({
        title: 'Detailed Notification for CRP-PO/MT-XVI',
        officialUrl: 'https://www.ibps.in/index.php/management-trainees/',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI.pdf',
      }),
      'recruitment_parent'
    );
    assert.equal(
      classifyIbpsListingItem({
        title: 'Corrigendum for CRP-CSA-XVI date extended',
        officialUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum_CRP-CSA-XVI.pdf',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corrigendum_CRP-CSA-XVI.pdf',
      }),
      'corrigendum_or_update'
    );
    assert.equal(
      classifyIbpsListingItem({
        title: 'Annexure I - Bank-wise Indicative Vacancies for CRP-PO/MT-XVI',
        officialUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Vacancies-CRP-PO-XVI.pdf',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Vacancies-CRP-PO-XVI.pdf',
      }),
      'vacancy_annexure'
    );
    assert.equal(
      classifyIbpsListingItem({
        title: 'Annexure II - Proforma for Caste Certificate',
        officialUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Proforma.pdf',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Proforma.pdf',
      }),
      'excluded_non_recruitment'
    );
  });

  // --- 3C: Vacancy Annexure Handling & Conflict Detection ---
  await test('3C.1 Separates declaredTotal from category/state/bank breakdowns without double-adding', () => {
    const text = [
      'Total Vacancies: 100',
      'UR | 40',
      'OBC-NCL | 27',
      'SC | 15',
      'ST | 8',
      'EWS | 10',
      'Canara Bank | 60',
      'Bank of Baroda | 40',
      'Maharashtra | 55',
      'Karnataka | 45',
    ].join('\n');
    const b = extractVacancyBreakdown(text, { isSupplementaryOnly: true });
    assert.ok(b);
    assert.equal(b.declaredTotal, 100);
    assert.equal(b.categoryWise.length, 5);
    assert.equal(b.bankWise.length, 2);
    assert.equal(b.stateWise.length, 2);
    assert.equal(b.conflicts.length, 0);
  });

  await test('3C.2 Flags conflict when annexure breakdown sum or declaredTotal mismatches parent without overwriting', () => {
    const badText = ['Total Vacancies: 120', 'UR | 40', 'OBC | 20', 'SC | 10', 'ST | 10'].join('\n');
    const b = extractVacancyBreakdown(badText, { isSupplementaryOnly: true });
    assert.ok(b && b.conflicts.length > 0);

    const parent = makeBaseJob({ id: 'job-po-xvi', vacancies: 4000, title: 'CRP-PO/MT-XVI Detailed Notification' });
    const annexureKind = classifyNoticeKind('Annexure I Bank-wise Vacancies for CRP-PO/MT-XVI', {
      title: 'Annexure I Bank-wise Vacancies for CRP-PO/MT-XVI',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Vacancies_CRP-PO-XVI.pdf',
    });
    assert.equal(annexureKind, 'vacancy_annexure');

    const recon = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ibps',
        advtNumber: '',
        recruitmentCycleId: 'CRP-PO/MT-XVI',
        title: 'Annexure I Bank-wise Vacancies for CRP-PO/MT-XVI',
        officialUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Vacancies_CRP-PO-XVI.pdf',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Vacancies_CRP-PO-XVI.pdf',
        contentHash: 'hash-annex-conflict',
        isCorrigendum: true,
        noticeKind: 'vacancy_annexure',
        verificationStatus: 'Pending Verification',
        vacancyBreakdown: {
          declaredTotal: 4500,
          categoryWise: [],
          stateWise: [],
          regionWise: [],
          bankWise: [{ label: 'Canara Bank', count: 4500 }],
          postWise: [],
          isSupplementaryOnly: true,
          sourceEvidence: 'Total: 4500',
          conflicts: [],
        },
      },
      [parent],
      new Set()
    );
    assert.equal(recon.action, 'corrigendum_update');
    assert.ok(recon.conflicts && recon.conflicts.length > 0);
    assert.equal(recon.updatedFields?.vacancies, undefined);
  });

  await test('3C.3 Verifier never auto-publishes a vacancy_annexure as a standalone job', () => {
    const decision = verifyCandidateEvidence(
      {
        sourceId: 'src-ibps',
        advtNumber: 'CRPD/PO/2026-27/01',
        title: 'Annexure I Bank-wise Vacancies for CRP-PO/MT-XVI',
        officialUrl: 'https://www.ibps.in/index.php/management-trainees/',
        officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Annexure-Vacancies.pdf',
        contentHash: 'hash-annex-1',
        isCorrigendum: true,
        noticeKind: 'vacancy_annexure',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-01-30' },
      },
      IBPS_SOURCE,
      FIXED_NOW,
      getApprovedHostnamesForSource('src-ibps')
    );
    assert.equal(decision.isPublished, false);
    assert.equal(decision.verificationStatus, 'Pending Verification');
  });

  // --- 3D: Shared Single Budget & Parent-First Priority ---
  await test('3D.1 ibpsAdapter enforces a single shared detail-page budget, parent-first order, dedup, and deferredDetailUrls', async () => {
    const fetched: string[] = [];
    const crpUpdatesHtml = `
      <html><body>
        <a href="https://www.ibps.in/index.php/crp-updates-corrigendum-po/">Corrigendum for CRP-PO/MT-XVI</a>
        <a href="https://www.ibps.in/index.php/management-trainees-xvi/">Detailed Notification Common Recruitment Process CRP-PO/MT-XVI</a>
        <a href="https://www.ibps.in/index.php/specialist-officers-xvi/">Detailed Notification Common Recruitment Process CRP-SPL-XVI</a>
        <a href="https://www.ibps.in/wp-content/uploads/notice-final-1.pdf">Caution Notice regarding misuse of IBPS proprietary rights</a>
        <a href="https://www.ibps.in/index.php/crp-rrbs/">CRP - RRBs CRP - CLERKS CRP - PO/MT OVERVIEW CAREERS TENDERS HIGHLIGHTS --></a>
      </body></html>`;
    const recruitmentHtml = `
      <html><body>
        <a href="https://www.ibps.in/index.php/management-trainees-xvi/">Detailed Notification Common Recruitment Process CRP-PO/MT-XVI</a>
        <a href="https://www.ibps.in/index.php/clerical-cadre-xvi/">Detailed Notification Common Recruitment Process CRP-CSA-XVI</a>
      </body></html>`;
    const detailHtml = `<html><body><a href="https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI.pdf">Detailed Notification</a></body></html>`;

    const res = await ibpsAdapter.discover(IBPS_SOURCE, {
      allowedHostnames: getApprovedHostnamesForSource('src-ibps'),
      maxDetailPagesPerRun: 2,
      maxNoticesPerSource: 20,
      prepareRequest: async () => ({ allowed: true, crawlDelayMs: null }),
      fetchText: async (url) => {
        fetched.push(url);
        if (url === IBPS_CRP_UPDATES_URL) return { status: 200, url, contentType: 'text/html', body: crpUpdatesHtml, blockedReason: null };
        if (url === IBPS_SOURCE.officialRecruitmentPage) return { status: 200, url, contentType: 'text/html', body: recruitmentHtml, blockedReason: null };
        return { status: 200, url, contentType: 'text/html', body: detailHtml, blockedReason: null };
      },
    });

    assert.equal(res.detailPagesFetched, 2, 'Total detail fetches across BOTH hubs must NOT exceed budget (2)');
    assert.ok((res.deferredDetailUrls?.length ?? 0) >= 1, 'Deferred URLs must be recorded');
    // Parent detailed notifications must be fetched BEFORE corrigendum
    assert.ok(fetched.includes('https://www.ibps.in/index.php/management-trainees-xvi/'));
    assert.ok(fetched.includes('https://www.ibps.in/index.php/specialist-officers-xvi/'));
    assert.ok(!fetched.includes('https://www.ibps.in/index.php/crp-updates-corrigendum-po/'));
    // Caution & nav must be filtered out
    assert.ok(!res.items.some((i) => /caution|proprietary|overview\s+careers/i.test(i.title)));
    // Duplicate parent URL must not be duplicated in output
    const poItems = res.items.filter((i) => i.officialUrl.includes('management-trainees-xvi'));
    assert.equal(poItems.length, 1);
    assert.ok(getIbpsDetailPriority(res.items[0]) <= 1);
  });

  // --- 3E: Realistic IBPS Reconciliation Edge Cases ---
  await test('3E.1 Same-cycle multiple parents produce ambiguous_multiple_parents; CSA-XVI never matches Clerks-XIV', () => {
    const p1 = makeBaseJob({ id: 'job-po-1', title: 'CRP-PO/MT-XVI Part A', officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/PO-A.pdf' });
    const p2 = makeBaseJob({ id: 'job-po-2', title: 'CRP-PO/MT-XVI Part B', officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/PO-B.pdf' });
    const amb = matchParentAdvertisement(
      { sourceId: 'src-ibps', advtNumber: '', recruitmentCycleId: 'CRP-PO/MT-XVI', officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corr-PO-XVI.pdf', title: 'Corrigendum CRP-PO/MT-XVI' },
      [p1, p2]
    );
    assert.equal(amb.linkStatus, 'ambiguous_multiple_parents');
    assert.equal(amb.candidateParentIds.length, 2);

    const clerk14 = makeBaseJob({ id: 'job-clerk-14', title: 'CRP-Clerks-XIV Detailed Notification', officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Clerks-XIV.pdf' });
    const cross = matchParentAdvertisement(
      { sourceId: 'src-ibps', advtNumber: '', recruitmentCycleId: 'CRP-CSA-XVI', officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Corr-CSA-XVI.pdf', title: 'Corrigendum CRP-CSA-XVI' },
      [clerk14]
    );
    assert.equal(cross.linkStatus, 'unresolved_parent_pending');
  });

  await test('3E.2 Cycle-ID hash stays stable across minor title edits without advtNumber', () => {
    const h1 = computeNoticeHash({
      sourceId: 'src-ibps',
      advtNumber: '',
      recruitmentCycleId: 'CRP-PO/MT-XVI',
      title: 'CRP-PO/MT-XVI Detailed Notification',
      officialUrl: 'https://www.ibps.in/index.php/management-trainees/',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI.pdf',
    });
    const h2 = computeNoticeHash({
      sourceId: 'src-ibps',
      advtNumber: '',
      recruitmentCycleId: 'CRP-PO/MT-XVI',
      title: 'Updated anchor label for PO/MT XVI',
      officialUrl: 'https://www.ibps.in/index.php/management-trainees/',
      officialPdfUrl: 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI.pdf?utm_source=home',
    });
    assert.equal(h1, h2);
  });

  await test('3E.3 Separate-run amendment→parent reconciliation works identically on FirestoreScannerRepository', async () => {
    const { db } = makeFakeFirestore();
    const repo = new FirestoreScannerRepository(db, fakeTimestamps, { baseBackoffMs: 0 });

    const corrUrl = 'https://www.ibps.in/index.php/crp-updates/';
    const parentUrl = 'https://www.ibps.in/index.php/recruitment/';
    const corrPdf = 'https://www.ibps.in/wp-content/uploads/Corrigendum_CRP-CSA-XVI.pdf';
    const parentPdf = 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-CSA-XVI.pdf';

    // Run 1: Amendment arrives BEFORE parent
    const run1Summary = await runDiscoveryPipeline(
      [{ ...IBPS_SOURCE, officialRecruitmentPage: corrUrl }],
      repo,
      {
        now: FIXED_NOW,
        enablePdfExtraction: false,
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
        fetchFn: makeFetch({
          [corrUrl]: {
            body: `<html><body><a href="${corrPdf}">Corrigendum No. 1 CRP-CSA-XVI dated 24.12.2026 last date extended from 28.12.2026 to 10.01.2027</a></body></html>`,
          },
        }),
      }
    );
    assert.equal(run1Summary.pendingAmendments.length, 1);
    assert.equal((await repo.listAmendments()).length, 1);

    // Run 2: Fresh FirestoreScannerRepository instance reads persisted amendment & reconciles parent!
    const repo2 = new FirestoreScannerRepository(db, fakeTimestamps, { baseBackoffMs: 0 });
    const run2Summary = await runDiscoveryPipeline(
      [{ ...IBPS_SOURCE, officialRecruitmentPage: parentUrl }],
      repo2,
      {
        now: FIXED_NOW,
        enablePdfExtraction: false,
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
        fetchFn: makeFetch({
          [parentUrl]: {
            body: `<html><body><a href="${parentPdf}">Detailed Notification CRP-CSA-XVI application start date 01.12.2026 last date 28.12.2026</a></body></html>`,
          },
        }),
      }
    );
    assert.equal(run2Summary.newJobs, 1);
    assert.equal(run2Summary.pendingAmendments.length, 0);
    const persistedJobs = await repo2.listExistingJobs();
    assert.equal(persistedJobs.length, 1);
    assert.equal(persistedJobs[0].applicationEndDate, '2027-01-10');
    const persistedSnaps = await repo2.listOriginalSnapshots();
    assert.equal(persistedSnaps.length, 1);
    assert.equal(persistedSnaps[0].recruitmentCycleId, 'CRP-CSA-XVI');
  });

  // --- E2E Offline Pipeline & Canonical 4-State Matching ---
  await test('E2E.1 Canonical matching emits all 4 statuses: eligible, potentially_eligible, ineligible, insufficient_information', () => {
    const job = makeBaseJob({
      id: 'job-e2e-1',
      advtNumber: 'CRPD/SCO/2026-27/10',
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2027-01-20',
      ageCutoffDate: '2026-12-01',
      minAge: 21,
      maxAgeGeneral: 30,
      minEducation: 'Graduate',
      eligibleStates: 'All India',
    });

    const eligible = createEmptyProfile('u1', 'u1@example.com');
    eligible.dateOfBirth = '2000-05-10';
    eligible.nationality = 'Indian';
    eligible.category = 'General';
    eligible.domicileState = 'Maharashtra';
    eligible.educationLevel = 'Graduate';
    eligible.currentEducationStatus = 'Completed';
    assert.equal(matchJobsForUser({ uid: 'u1', profile: eligible }, [job], { now: FIXED_NOW })[0].classification, 'eligible');

    const ineligible = { ...eligible, educationLevel: '12th' as const };
    assert.equal(matchJobsForUser({ uid: 'u2', profile: ineligible }, [job], { now: FIXED_NOW })[0].classification, 'ineligible');

    const missing = createEmptyProfile('u3', 'u3@example.com');
    assert.equal(matchJobsForUser({ uid: 'u3', profile: missing }, [job], { now: FIXED_NOW })[0].classification, 'insufficient_information');

    const pendingJob = { ...job, verificationStatus: 'Pending Verification' as const, isPublished: false };
    assert.equal(matchJobsForUser({ uid: 'u1', profile: eligible }, [pendingJob], { now: FIXED_NOW, includePending: true })[0].classification, 'potentially_eligible');
  });

  await test('E2E.2 Full offline flow: discovery → extraction → verification → dedup → persistence → matching', async () => {
    const eligible = createEmptyProfile('u-match', 'm@example.com');
    eligible.dateOfBirth = '2001-01-15';
    eligible.nationality = 'Indian';
    eligible.category = 'General';
    eligible.domicileState = 'Karnataka';
    eligible.educationLevel = 'Graduate';
    eligible.currentEducationStatus = 'Completed';

    const repo = new InMemoryScannerRepository({
      users: [{ uid: 'u-match', profile: eligible }],
    });
    const listUrl = 'https://www.ibps.in/index.php/crp-updates/';
    const pdfUrl = 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI.pdf';
    const summary1 = await runDiscoveryPipeline(
      [{ ...IBPS_SOURCE, officialRecruitmentPage: listUrl }],
      repo,
      {
        now: FIXED_NOW,
        enablePdfExtraction: false,
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
        fetchFn: makeFetch({
          [listUrl]: {
            body: `<html><body><a href="${pdfUrl}">Advt No. IBPS/PO/2026-27/01 CRP-PO/MT-XVI Graduate vacancies 4000 age 20 to 30 years start date 01.12.2026 last date 20.01.2027</a></body></html>`,
          },
        }),
      }
    );
    assert.equal(summary1.newJobs, 1);
    assert.equal(summary1.verifiedJobs, 1);
    assert.ok(summary1.matchRecords.length >= 1);
    assert.equal(summary1.matchRecords[0].classification, 'eligible');

    // Rerunning produces 0 duplicates created
    const summary2 = await runDiscoveryPipeline(
      [{ ...IBPS_SOURCE, officialRecruitmentPage: listUrl }],
      repo,
      {
        now: FIXED_NOW,
        enablePdfExtraction: false,
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
        fetchFn: makeFetch({
          [listUrl]: {
            body: `<html><body><a href="${pdfUrl}">Advt No. IBPS/PO/2026-27/01 CRP-PO/MT-XVI Graduate vacancies 4000 age 20 to 30 years start date 01.12.2026 last date 20.01.2027</a></body></html>`,
          },
        }),
      }
    );
    assert.equal(summary2.newJobs, 0);
    assert.equal(summary2.duplicatesSkipped, 1);
  });

  // --- Failure & Recovery Scenarios ---
  await test('FAIL.1 Handles HTTP 500 portal failure and robots.txt 403 denial safely', async () => {
    const repo = new InMemoryScannerRepository();
    const s500 = await runDiscoveryPipeline([IBPS_SOURCE], repo, {
      now: FIXED_NOW,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      fetchFn: makeFetch({
        'https://www.ibps.in/robots.txt': { status: 200, body: 'User-agent: *\nAllow: /\n', contentType: 'text/plain' },
        [IBPS_CRP_UPDATES_URL]: { status: 500, body: 'Server Error' },
        [IBPS_SOURCE.officialRecruitmentPage]: { status: 500, body: 'Server Error' },
      }),
    });
    assert.equal(s500.sourcesFailed, 1);

    const sRobots = await runDiscoveryPipeline([IBPS_SOURCE], repo, {
      now: FIXED_NOW,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      fetchFn: makeFetch({
        'https://www.ibps.in/robots.txt': { status: 403, body: 'Forbidden', contentType: 'text/plain' },
      }),
    });
    assert.equal(sRobots.runs[0].status, 'skipped_policy');
  });

  await test('FAIL.2 Handles unavailable PDF (404), invalid PDF bytes, missing advt, and conflicting dates without publishing', async () => {
    const repo = new InMemoryScannerRepository();
    const listUrl = 'https://www.ibps.in/index.php/crp-updates/';
    const pdf404 = 'https://www.ibps.in/wp-content/uploads/Missing_CRP-PO-XVI.pdf';
    const pdfBad = 'https://www.ibps.in/wp-content/uploads/Corrupt_CRP-SPL-XVI.pdf';

    const summary = await runDiscoveryPipeline(
      [{ ...IBPS_SOURCE, officialRecruitmentPage: listUrl }],
      repo,
      {
        now: FIXED_NOW,
        enablePdfExtraction: true,
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
        fetchFn: makeFetch({
          [listUrl]: {
            body: `<html><body>
              <a href="${pdf404}">Detailed Notification CRP-PO/MT-XVI last date 10.01.2027 last date 20.01.2027</a>
              <a href="${pdfBad}">Detailed Notification CRP-SPL-XVI last date 25.01.2027</a>
            </body></html>`,
          },
          [pdf404]: { status: 404, body: 'Not Found', contentType: 'text/plain' },
          [pdfBad]: { status: 200, body: Buffer.from('NOT-A-VALID-PDF-HEADER'), contentType: 'application/pdf' },
        }),
      }
    );
    assert.equal(summary.verifiedJobs, 0, 'Notices with missing advt, bad PDFs, or conflicting dates must stay Pending Verification');
    assert.ok(summary.pendingJobs >= 1);
  });

  await test('FAIL.3 Isolates sweepExpiredJobs Firestore write failure so matching & alerts still execute', async () => {
    const expiredJob = makeBaseJob({
      id: 'job-expired-fail',
      advtNumber: 'EXP/2026/01',
      applicationStartDate: '2026-10-01',
      applicationEndDate: '2026-11-01',
    });
    const activeJob = makeBaseJob({
      id: 'job-active-ok',
      advtNumber: 'ACT/2026/02',
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2027-01-25',
      minEducation: 'Graduate',
      ageCutoffDate: '2026-12-01',
    });
    let armedFailId: string | null = null;
    const { db } = makeFakeFirestore({ failSweepJobId: () => armedFailId });
    const repo = new FirestoreScannerRepository(db, fakeTimestamps, { maxRetries: 0, baseBackoffMs: 0 });
    await repo.upsertJob(expiredJob, 'h-exp');
    await repo.upsertJob(activeJob, 'h-act');
    armedFailId = 'job-expired-fail';
    const summary = await runDiscoveryPipeline([], repo, { now: FIXED_NOW, minDelayBetweenSameDomainMs: 0 });
    assert.equal(summary.expiredCount, 0);
    assert.ok(summary.skippedSourceReasons.some((r) => r.reason.includes('job-expired-fail')));
  });

  await test('FAIL.4 Exhausts transient Firestore retries cleanly and preserves partial counters on mid-source failure', async () => {
    const { db } = makeFakeFirestore({ alwaysFailDocId: 'amd-bad' });
    const repo = new FirestoreScannerRepository(db, fakeTimestamps, { maxRetries: 1, baseBackoffMs: 0 });
    await assert.rejects(() => repo.recordScanRun({
      runId: 'amd-bad',
      sourceId: 'src-ibps',
      startedAt: FIXED_NOW.toISOString(),
      completedAt: FIXED_NOW.toISOString(),
      status: 'failed',
      noticesChecked: 0,
      newNoticesFound: 0,
      corrigendaDetected: 0,
      duplicatesSkipped: 0,
    }));

    // Mid-source write failure after first job persisted must report status: 'partial' with accurate counts
    let writes = 0;
    const flakyRepo = new InMemoryScannerRepository();
    const origUpsert = flakyRepo.upsertJob.bind(flakyRepo);
    flakyRepo.upsertJob = async (job, hash) => {
      writes++;
      if (writes === 2) throw new Error('Simulated mid-source Firestore outage');
      return origUpsert(job, hash);
    };
    const listUrl = 'https://www.ibps.in/index.php/crp-updates/';
    const s = await runDiscoveryPipeline(
      [{ ...IBPS_SOURCE, officialRecruitmentPage: listUrl }],
      flakyRepo,
      {
        now: FIXED_NOW,
        enablePdfExtraction: false,
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
        fetchFn: makeFetch({
          [listUrl]: {
            body: `<html><body>
              <a href="https://www.ibps.in/wp-content/uploads/PO-XVI.pdf">Detailed Notification CRP-PO/MT-XVI Advt No. IBPS/PO/2026/01 last date 20.01.2027</a>
              <a href="https://www.ibps.in/wp-content/uploads/SPL-XVI.pdf">Detailed Notification CRP-SPL-XVI Advt No. IBPS/SPL/2026/02 last date 25.01.2027</a>
            </body></html>`,
          },
        }),
      }
    );
    assert.equal(s.runs[0].status, 'partial');
    assert.equal(s.runs[0].newNoticesFound, 1);
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
