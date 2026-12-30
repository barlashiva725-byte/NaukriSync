import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createEmptyProfile } from '../src/data/indianStates';
import { JOBS_CATALOG } from '../src/data/jobsData';
import {
  buildComputedNotifications,
  evaluateEligibility,
} from '../src/utils/eligibility';
import {
  computeVerifiedDashboardStats,
  filterVerifiedOpenJobs,
  isVerifiedPublishedJob,
} from '../src/utils/jobValidation';
import type { EligibilityResult, JobNotification, StudentProfile } from '../src/types';

const ROOT = process.cwd();
const read = (relPath: string) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const FIXED_NOW = new Date('2026-12-26T06:00:00Z'); // 2026-12-26 11:30 IST

function makeJob(overrides: Partial<JobNotification> = {}): JobNotification {
  return {
    id: 'verified-ssc-2027',
    title: 'Official Combined Graduate Recruitment',
    organization: 'Staff Selection Commission',
    shortOrg: 'SSC',
    recruitmentCategory: 'SSC',
    advtNumber: 'SSC/2027/01',
    level: 'Central',
    state: 'All India',
    district: '',
    jobLocation: 'All India',
    eligibleStates: 'All India',
    domicileRuleSummary: 'All India eligibility.',
    vacancies: 1200,
    payScale: 'Level 4-7',
    notificationDate: '2026-12-20',
    publicationDate: '2026-12-20',
    applicationStartDate: '2026-12-20',
    applicationEndDate: '2027-01-05',
    examDateLabel: 'March 2027',
    ageCutoffDate: '2027-01-01',
    educationCutoffDate: '2027-01-05',
    minAge: 18,
    maxAgeGeneral: 30,
    ageRelaxations: { 'OBC-NCL': 3, SC: 5, ST: 5, EWS: 0, PwBD: 10, ExServicemen: 3 },
    minEducation: 'Graduate',
    allowedStreams: ['Any'],
    courseAndBranchRequirements: 'Bachelor degree from a recognised university.',
    minPercentageGeneral: 0,
    minPercentageReserved: 0,
    allowsFinalYear: false,
    experienceRequiredYears: 0,
    experienceNote: 'None',
    requiredSkills: [],
    requiredDocuments: ['Degree Certificate'],
    genderRestriction: 'Any',
    feeGeneral: 100,
    feeOBC: 100,
    feeEWS: 100,
    feeSCST: 0,
    feeFemaleExempt: true,
    feePwBDExempt: true,
    selectionStages: ['CBT'],
    summary: 'Genuine verified recruitment notice.',
    officialUrl: 'https://ssc.gov.in',
    officialPdfUrl: 'https://ssc.gov.in/notice.pdf',
    applicationUrl: 'https://ssc.gov.in/apply',
    sourceId: 'src-ssc',
    portalSourceName: 'SSC Portal',
    lastVerifiedDate: '2026-12-21',
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    ...overrides,
  };
}

function makeProfile(): StudentProfile {
  return {
    ...createEmptyProfile('Test Candidate', 'candidate@example.com'),
    phone: '9876543210',
    dateOfBirth: '2002-05-15',
    gender: 'Male',
    nationality: 'Indian',
    category: 'General',
    domicileState: 'Maharashtra',
    district: 'Pune',
    address: 'Pune',
    preferredCategories: ['SSC'],
    educationLevel: 'Graduate',
    stream: 'Engineering',
    courseName: 'B.Tech',
    branchSpecialization: 'Computer Science',
    institutionName: 'SPPU',
    passingYear: '2024',
    currentEducationStatus: 'Completed',
    percentage: 75,
    experienceYears: 0,
    skills: {
      programmingLanguages: 'TypeScript',
      technicalSkills: '',
      computerSkills: 'MS Office',
      otherSkills: '',
    },
    qualifications: {
      tenth: { passed: true, year: '2018', boardOrUniversity: 'CBSE', percentage: '85' },
      intermediate: { passed: true, year: '2020', boardOrUniversity: 'CBSE', percentage: '82' },
      iti: { passed: false, year: '', boardOrUniversity: '', percentage: '' },
      diploma: { passed: false, year: '', boardOrUniversity: '', percentage: '' },
      degree: { passed: true, year: '2024', boardOrUniversity: 'SPPU', percentage: '75' },
      postgraduate: { passed: false, year: '', boardOrUniversity: '', percentage: '' },
    },
    updatedAt: '2026-12-20T00:00:00Z',
  };
}

// 1. Sample records never appear in normal user job listings
test('Sample / Demo Data records are excluded from normal user listings and App.tsx has no JOBS_CATALOG fallback', () => {
  const sampleRecords = JOBS_CATALOG.map((j) => ({ ...j, isPublished: true }));
  assert.ok(sampleRecords.length > 0, 'JOBS_CATALOG should exist for regression verification');
  const visible = filterVerifiedOpenJobs(sampleRecords, FIXED_NOW);
  assert.equal(visible.length, 0, 'No bundled sample/demo/pending/expired records may pass filterVerifiedOpenJobs');

  const appSrc = read('src/App.tsx');
  assert.ok(!appSrc.includes('JOBS_CATALOG'), 'App.tsx must not import or fall back to JOBS_CATALOG');
  assert.ok(!appSrc.includes('jobsData'), 'App.tsx must not import bundled jobsData');
  assert.match(appSrc, /filterVerifiedOpenJobs\(firestoreJobs\)/);

  const dashboardSrc = read('src/components/DashboardView.tsx');
  assert.match(dashboardSrc, /filterVerifiedOpenJobs\(jobs\)/);
  assert.ok(
    !dashboardSrc.includes('Showing ') || !dashboardSrc.includes('reference records'),
    'DashboardView must not show the Sample / Demo reference records banner'
  );
  assert.ok(
    !dashboardSrc.includes('sample/demo matches'),
    'DashboardView must not display sample/demo match counts'
  );
});

// 2. Demo records never affect verified-job counts
test('Sample / Demo records never inflate verified-job or dashboard KPI counts', () => {
  const profile = makeProfile();
  const sampleJobs = JOBS_CATALOG.map((j) => ({ ...j, isPublished: true }));
  const resultsMap: Record<string, EligibilityResult> = {};
  for (const job of sampleJobs) {
    resultsMap[job.id] = evaluateEligibility(profile, job, FIXED_NOW);
  }
  const trackedMap = Object.fromEntries(
    sampleJobs.slice(0, 3).map((j) => [j.id, { stage: 'applied' }])
  );

  const stats = computeVerifiedDashboardStats(sampleJobs, resultsMap, trackedMap, FIXED_NOW);
  assert.deepEqual(stats, {
    eligibleVerifiedOpen: 0,
    manualReviewOpen: 0,
    closingSoon: 0,
    saved: 0,
    applied: 0,
    verifiedCount: 0,
  });
});

// 3. Pending Verification records excluded from normal user listings
test('Pending Verification records are excluded from normal user listings and counts', () => {
  const pendingPublished = makeJob({
    id: 'pending-1',
    verificationStatus: 'Pending Verification',
    isPublished: true,
    applicationEndDate: '2027-01-20',
  });
  assert.equal(isVerifiedPublishedJob(pendingPublished), false);
  assert.deepEqual(filterVerifiedOpenJobs([pendingPublished], FIXED_NOW), []);
});

// 4. Expired, Cancelled, Closed, unpublished, and past-deadline notices excluded from open listings
test('Expired, Cancelled, Closed, unpublished, and past-deadline notices are excluded from open listings', () => {
  const cases = [
    makeJob({ id: 'exp', verificationStatus: 'Expired', recruitmentStatus: 'Active' }),
    makeJob({ id: 'can', verificationStatus: 'Cancelled', recruitmentStatus: 'Active' }),
    makeJob({ id: 'closed-rec', verificationStatus: 'Verified Official Notification', recruitmentStatus: 'Closed' }),
    makeJob({ id: 'cancelled-rec', verificationStatus: 'Verified Official Notification', recruitmentStatus: 'Cancelled' }),
    makeJob({ id: 'draft', verificationStatus: 'Verified Official Notification', isPublished: false }),
    makeJob({ id: 'past-due', verificationStatus: 'Verified Official Notification', applicationEndDate: '2026-12-25' }),
    makeJob({ id: 'bad-date', verificationStatus: 'Verified Official Notification', applicationEndDate: '' }),
  ];

  assert.deepEqual(filterVerifiedOpenJobs(cases, FIXED_NOW), []);
  // Past-deadline verified published record remains eligible for tracker history lookup only
  assert.equal(isVerifiedPublishedJob(cases[5]), true);
  assert.equal(isVerifiedPublishedJob(cases[4]), false);
});

// 5. Genuine verified active published records remain visible when valid
test('Genuine Verified Official Notification active published records remain visible', () => {
  const genuine = makeJob({ id: 'genuine-open', applicationEndDate: '2027-01-05' });
  const genuineEndsToday = makeJob({ id: 'genuine-today', applicationEndDate: '2026-12-26' });
  const mixed = [
    genuine,
    genuineEndsToday,
    makeJob({ id: 'sample', verificationStatus: 'Sample / Demo Data' }),
    makeJob({ id: 'pending', verificationStatus: 'Pending Verification' }),
    makeJob({ id: 'expired', verificationStatus: 'Expired' }),
    makeJob({ id: 'cancelled', verificationStatus: 'Cancelled' }),
    makeJob({ id: 'unpub', isPublished: false }),
  ];
  const visible = filterVerifiedOpenJobs(mixed, FIXED_NOW);
  assert.deepEqual(
    visible.map((j) => j.id),
    ['genuine-open', 'genuine-today']
  );
});

// 6. Empty Firestore results show exact required copy
test('Empty verified Firestore results render exact required empty-state copy', () => {
  const dashboardSrc = read('src/components/DashboardView.tsx');
  const matches = dashboardSrc.match(
    /No verified official notifications available right now\./g
  );
  assert.ok(
    matches && matches.length >= 2,
    'Expected exact empty-state copy in both desktop table and mobile empty states'
  );
  assert.ok(
    !dashboardSrc.includes('Recently listed reference notices'),
    'DashboardView must not render the reference notices section'
  );
  assert.ok(
    !dashboardSrc.includes('<option value="sample">'),
    'DashboardView status filter must not expose Sample / Demo option'
  );
  assert.ok(
    !dashboardSrc.includes('<option value="pending">'),
    'DashboardView status filter must not expose Pending Verification option'
  );
});

// 7. Offline Firestore errors are distinguished from genuine empty results
test('fetchPublishedJobs propagates Firestore errors and App/Dashboard separate errors from empty results', () => {
  const firestoreSrc = read('src/lib/firestoreService.ts');
  const startIdx = firestoreSrc.indexOf('export async function fetchPublishedJobs');
  const endIdx = firestoreSrc.indexOf('export async function fetchAllJobsForAdmin');
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'Could not locate fetchPublishedJobs');
  const fnBody = firestoreSrc.slice(startIdx, endIdx);

  assert.match(fnBody, /verificationStatus === 'Verified Official Notification'/);
  assert.match(fnBody, /parsed\.isPublished === true/);
  assert.match(fnBody, /handleFirestoreError\(error, OperationType\.LIST, path\)/);
  assert.ok(
    !/catch\s*\{\s*return\s*\[\];\s*\}/.test(fnBody),
    'fetchPublishedJobs must not swallow offline errors by returning []'
  );

  const appSrc = read('src/App.tsx');
  assert.match(appSrc, /const \[jobsLoadError, setJobsLoadError\] = useState<string \| null>\(null\);/);
  assert.match(appSrc, /jobsLoadError=\{jobsLoadError\}/);
  assert.match(appSrc, /onRetrySync=/);

  const dashboardSrc = read('src/components/DashboardView.tsx');
  assert.match(dashboardSrc, /openJobs\.length === 0 && jobsLoadError/);
  assert.match(dashboardSrc, /Unable to load verified official notifications/);
});

// 8. Sample/Pending/Expired/Cancelled/Unpublished records cannot create eligibility alerts
test('buildComputedNotifications never emits match or deadline alerts for non-verified or unpublished records', () => {
  const profile = makeProfile();
  const genuineClosingSoon = makeJob({
    id: 'genuine-soon',
    applicationEndDate: '2027-01-02', // 7 days left -> closingSoon + eligible
  });
  const sampleClosingSoon = makeJob({
    id: 'sample-soon',
    verificationStatus: 'Sample / Demo Data',
    applicationEndDate: '2026-12-30',
  });
  const pendingClosingSoon = makeJob({
    id: 'pending-soon',
    verificationStatus: 'Pending Verification',
    applicationEndDate: '2026-12-30',
  });
  const expired = makeJob({
    id: 'expired-soon',
    verificationStatus: 'Expired',
    applicationEndDate: '2026-12-30',
  });
  const cancelled = makeJob({
    id: 'cancelled-soon',
    verificationStatus: 'Cancelled',
    applicationEndDate: '2026-12-30',
  });
  const unpub = makeJob({
    id: 'unpub-soon',
    isPublished: false,
    applicationEndDate: '2026-12-30',
  });

  const jobs = [
    genuineClosingSoon,
    sampleClosingSoon,
    pendingClosingSoon,
    expired,
    cancelled,
    unpub,
  ];
  const resultsMap: Record<string, EligibilityResult> = {};
  for (const job of jobs) {
    resultsMap[job.id] = evaluateEligibility(profile, job, FIXED_NOW);
  }

  const alerts = buildComputedNotifications(jobs, resultsMap, {}, 100, FIXED_NOW);
  const jobAlerts = alerts.filter((a) => Boolean(a.jobId));
  assert.deepEqual(
    jobAlerts.map((a) => a.id).sort(),
    ['deadline-genuine-soon', 'match-genuine-soon']
  );
  assert.ok(jobAlerts.every((a) => !a.isDemo), 'No alert may be flagged as demo');

  const matcherSrc = read('server/scanner/matchingService.ts');
  assert.match(matcherSrc, /Sample \/ Demo Data/);
});

// 9. Dashboard counts match actual filtered records
test('Dashboard counts match exact filtered verified open records under mixed inputs', () => {
  const profile = makeProfile();
  const eligibleClosingSoon = makeJob({
    id: 'g-elig-soon',
    applicationEndDate: '2027-01-03', // 8 days left -> closingSoon
  });
  const eligibleLater = makeJob({
    id: 'g-elig-later',
    applicationEndDate: '2027-01-30', // > 14 days left
  });
  const manualVerifySoon = makeJob({
    id: 'g-manual-soon',
    applicationEndDate: '2027-01-01', // 6 days left
    maxAgeGeneral: null,
  });
  const notEligible = makeJob({
    id: 'g-not-elig',
    applicationEndDate: '2027-01-01',
    minEducation: 'Postgraduate',
  });
  const mixed = [
    eligibleClosingSoon,
    eligibleLater,
    manualVerifySoon,
    notEligible,
    ...JOBS_CATALOG.map((j) => ({ ...j, isPublished: true })),
    makeJob({ id: 'draft-elig', isPublished: false, applicationEndDate: '2027-01-02' }),
    makeJob({ id: 'exp-elig', verificationStatus: 'Expired', applicationEndDate: '2027-01-02' }),
    makeJob({ id: 'can-elig', verificationStatus: 'Cancelled', applicationEndDate: '2027-01-02' }),
  ];

  const resultsMap: Record<string, EligibilityResult> = {};
  for (const job of mixed) {
    resultsMap[job.id] = evaluateEligibility(profile, job, FIXED_NOW);
  }
  const trackedMap = {
    'g-elig-soon': { stage: 'saved' },
    'g-elig-later': { stage: 'applied' },
    'ssc-cgl-2027': { stage: 'applied' }, // stale sample ID must NOT count
  };

  const stats = computeVerifiedDashboardStats(mixed, resultsMap, trackedMap, FIXED_NOW);
  assert.equal(stats.verifiedCount, 4);
  assert.equal(stats.eligibleVerifiedOpen, 2);
  assert.equal(stats.manualReviewOpen, 1);
  assert.equal(stats.closingSoon, 2); // g-elig-soon + g-manual-soon (excludes not_eligible)
  assert.equal(stats.saved, 2); // g-elig-soon + g-elig-later
  assert.equal(stats.applied, 1); // g-elig-later only
});

// 10. Admin review visibility is preserved
test('Admin review visibility into pending/sample/draft records is preserved', () => {
  const firestoreSrc = read('src/lib/firestoreService.ts');
  const adminFnStart = firestoreSrc.indexOf('export async function fetchAllJobsForAdmin');
  const adminFnEnd = firestoreSrc.indexOf('export async function createAdminJob');
  assert.ok(adminFnStart !== -1 && adminFnEnd > adminFnStart);
  const adminFnBody = firestoreSrc.slice(adminFnStart, adminFnEnd);
  assert.ok(
    !adminFnBody.includes("where('isPublished'") &&
      !adminFnBody.includes('verificationStatus'),
    'fetchAllJobsForAdmin must retain full unfiltered review visibility for admins'
  );

  const appSrc = read('src/App.tsx');
  assert.match(appSrc, /setAdminJobs\(list\);/);
  assert.match(appSrc, /setFirestoreJobs\(list\.filter\(isVerifiedPublishedJob\)\);/);
  assert.match(appSrc, /if \(!isAdmin \|\| adminJobs\.length === 0\) return verifiedPublishedJobs;/);
  assert.match(appSrc, /adminJobs=\{adminJobs\}/);

  const adminViewSrc = read('src/components/AdminView.tsx');
  assert.match(adminViewSrc, /adminJobs\.filter/);
  assert.match(adminViewSrc, /VERIFICATION_STATUSES/);
});

// 11. Verified status without official-source evidence is rejected
test('Verified Official Notification records missing official URL, PDF URL, or lastVerifiedDate are excluded', () => {
  const missingOfficialUrl = makeJob({ id: 'no-official-url', officialUrl: '' });
  const missingPdfUrl = makeJob({ id: 'no-pdf-url', officialPdfUrl: '' });
  const missingVerifiedDate = makeJob({ id: 'no-verified-date', lastVerifiedDate: '' });
  const badVerifiedDate = makeJob({ id: 'bad-verified-date', lastVerifiedDate: '21-12-2026' });
  const unsafeOfficialUrl = makeJob({
    id: 'unsafe-official-url',
    officialUrl: 'javascript:alert(1)',
  });
  const unsafePdfUrl = makeJob({
    id: 'unsafe-pdf-url',
    officialPdfUrl: 'data:text/html,<script>alert(1)</script>',
  });

  const invalidRecords = [
    missingOfficialUrl,
    missingPdfUrl,
    missingVerifiedDate,
    badVerifiedDate,
    unsafeOfficialUrl,
    unsafePdfUrl,
  ];
  for (const rec of invalidRecords) {
    assert.equal(isVerifiedPublishedJob(rec), false, `${rec.id} must fail isVerifiedPublishedJob`);
  }
  assert.deepEqual(filterVerifiedOpenJobs(invalidRecords, FIXED_NOW), []);
});

// 12. App create/update handlers and fetchPublishedJobs gate normal-user listings via isVerifiedPublishedJob
test('App create/update handlers and fetchPublishedJobs enforce isVerifiedPublishedJob', () => {
  const appSrc = read('src/App.tsx');
  assert.match(appSrc, /if \(isVerifiedPublishedJob\(created\)\)/);
  assert.match(appSrc, /return isVerifiedPublishedJob\(updated\) \? \[updated, \.\.\.rest\] : rest;/);

  const firestoreSrc = read('src/lib/firestoreService.ts');
  const startIdx = firestoreSrc.indexOf('export async function fetchPublishedJobs');
  const endIdx = firestoreSrc.indexOf('export async function fetchAllJobsForAdmin');
  assert.ok(startIdx !== -1 && endIdx > startIdx);
  const fnBody = firestoreSrc.slice(startIdx, endIdx);
  assert.match(fnBody, /isVerifiedPublishedJob\(parsed\)/);
});

console.log(`\nAll ${passed} dashboard verified-jobs regression checks passed.`);
