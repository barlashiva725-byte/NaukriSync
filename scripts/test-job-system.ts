import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  appendVerificationHistory,
  buildHistoryEntry,
  createEmptyJobDraft,
  detectDuplicateJobs,
  isJobActive,
  isSafeHttpUrl,
  isVerifiedActiveJob,
  MAX_VERIFICATION_HISTORY,
  sanitizeJobForFirestore,
  slugifyJobId,
  validateJobForm,
} from '../src/utils/jobValidation';
import { evaluateEligibility } from '../src/utils/eligibility';
import { createEmptyProfile } from '../src/data/indianStates';
import type { JobNotification, StudentProfile } from '../src/types';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const ADMIN_ACTOR = { uid: 'adminUid12345', email: 'admin@example.gov.in' };

function makeVerifiedJob(overrides: Partial<JobNotification> = {}): JobNotification {
  return {
    ...createEmptyJobDraft(),
    id: 'test-verified-ssc-2027',
    title: 'Test Verified Recruitment Notice 2027',
    organization: 'Test Commission',
    shortOrg: 'TEST',
    recruitmentCategory: 'SSC',
    advtNumber: 'ADVT/01/2027',
    level: 'Central',
    state: 'All India',
    jobLocation: 'All India',
    eligibleStates: 'All India',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-01-31',
    ageCutoffDate: '2027-01-01',
    minAge: 18,
    maxAgeGeneral: 27,
    minEducation: 'Graduate',
    allowedStreams: ['Any'],
    vacancies: 100,
    feeGeneral: 100,
    feeOBC: 100,
    feeEWS: 100,
    feeSCST: 0,
    feeFemaleExempt: true,
    feePwBDExempt: true,
    officialUrl: 'https://ssc.gov.in/home/notice-board',
    officialPdfUrl: 'https://ssc.gov.in/api/attachment/uploads/notice-01-2027.pdf',
    applicationUrl: 'https://ssc.gov.in',
    sourceId: 'src-ssc',
    portalSourceName: 'SSC',
    lastVerifiedDate: '2026-12-20',
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    verifiedByUid: ADMIN_ACTOR.uid,
    verifiedByEmail: ADMIN_ACTOR.email,
    ...overrides,
  };
}

// 1. Safe URL checks
test('isSafeHttpUrl allows https/http and blocks unsafe schemes', () => {
  assert.equal(isSafeHttpUrl('https://upsc.gov.in/notice.pdf'), true);
  assert.equal(isSafeHttpUrl('http://example.gov.in'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpUrl(''), false);
  assert.equal(isSafeHttpUrl('not-a-url'), false);
});

// 2. Strict Verified Official Notification validation gate
test('validateJobForm blocks Verified Official Notification missing evidence', () => {
  const missingEvidence = makeVerifiedJob({
    officialUrl: '',
    officialPdfUrl: '',
    lastVerifiedDate: '',
    verifiedByUid: '',
  });
  const res = validateJobForm(missingEvidence);
  assert.equal(res.valid, false);
  assert.ok(res.errors.officialUrl);
  assert.ok(res.errors.officialPdfUrl);
  assert.ok(res.errors.lastVerifiedDate);
  assert.ok(res.errors.verifiedByUid);
});

test('validateJobForm blocks javascript: URLs even on pending notifications', () => {
  const bad = makeVerifiedJob({
    verificationStatus: 'Pending Verification',
    officialUrl: 'javascript:alert(1)',
    officialPdfUrl: 'data:application/pdf;base64,AA==',
  });
  const res = validateJobForm(bad, ADMIN_ACTOR);
  assert.equal(res.valid, false);
  assert.ok(res.errors.officialUrl);
  assert.ok(res.errors.officialPdfUrl);
});

test('validateJobForm accepts complete verified notification', () => {
  const res = validateJobForm(makeVerifiedJob(), ADMIN_ACTOR);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
});

// 3. Slugify and closing date ordering
test('validateJobForm rejects closing date before start date', () => {
  const bad = makeVerifiedJob({
    applicationStartDate: '2027-02-01',
    applicationEndDate: '2027-01-15',
  });
  const res = validateJobForm(bad, ADMIN_ACTOR);
  assert.equal(res.valid, false);
  assert.ok(res.errors.applicationEndDate);
});

test('slugifyJobId produces safe Firestore document IDs', () => {
  const id = slugifyJobId('ISRO', 'Scientist/Engineer (SC) 2027!', '2027-01-31');
  assert.match(id, /^[a-z0-9-]+$/);
  assert.ok(id.length >= 3 && id.length <= 100);
});

// 4. Duplicate detection
test('detectDuplicateJobs flags matching advertisement number', () => {
  const existing = makeVerifiedJob({ id: 'job-a', advtNumber: 'SSC/CGL/2027/01' });
  const dup = detectDuplicateJobs(
    {
      id: 'job-b',
      title: 'Different phrasing CGL notice',
      organization: 'Other Name',
      sourceId: '',
      advtNumber: 'ssc-cgl-2027-01',
      officialPdfUrl: '',
      applicationEndDate: '2027-01-31',
    },
    [existing]
  );
  assert.equal(dup.length, 1);
  assert.equal(dup[0].jobId, 'job-a');
});

test('detectDuplicateJobs flags identical PDF URL and ignores self', () => {
  const existing = makeVerifiedJob({ id: 'job-a' });
  const selfCheck = detectDuplicateJobs(existing, [existing]);
  assert.equal(selfCheck.length, 0);

  const dup = detectDuplicateJobs(
    {
      id: 'job-b',
      title: 'Copy',
      organization: 'Other Org',
      sourceId: '',
      advtNumber: 'OTHER-999',
      officialPdfUrl: existing.officialPdfUrl,
      applicationEndDate: '2027-02-15',
    },
    [existing]
  );
  assert.equal(dup.length, 1);
  assert.ok(dup[0].reasons.some((r) => r.includes('PDF URL')));
});

test('detectDuplicateJobs flags similar title under same organization', () => {
  const existing = makeVerifiedJob({
    id: 'job-a',
    title: 'Combined Graduate Level Examination 2027',
    organization: 'Staff Selection Commission',
    sourceId: 'src-ssc',
    advtNumber: 'ADVT/A/2027',
  });
  const dup = detectDuplicateJobs(
    {
      id: 'job-b',
      title: 'Combined Graduate Level Examination 2027 Corrigendum',
      organization: 'Staff Selection Commission',
      sourceId: 'src-ssc',
      advtNumber: 'ADVT/B/2027',
      officialPdfUrl: '',
      applicationEndDate: '2027-01-31',
    },
    [existing]
  );
  assert.equal(dup.length, 1);
});

// 5. Active & Verified Active exclusion rules
test('isVerifiedActiveJob excludes Sample, Pending, Expired, Cancelled, and past deadlines', () => {
  const today = new Date('2026-12-22T06:00:00Z');
  assert.equal(isVerifiedActiveJob(makeVerifiedJob(), today), true);
  assert.equal(
    isVerifiedActiveJob(makeVerifiedJob({ verificationStatus: 'Sample / Demo Data' }), today),
    false
  );
  assert.equal(
    isVerifiedActiveJob(makeVerifiedJob({ verificationStatus: 'Pending Verification' }), today),
    false
  );
  assert.equal(
    isVerifiedActiveJob(makeVerifiedJob({ verificationStatus: 'Expired' }), today),
    false
  );
  assert.equal(
    isVerifiedActiveJob(makeVerifiedJob({ verificationStatus: 'Cancelled' }), today),
    false
  );
  assert.equal(
    isVerifiedActiveJob(makeVerifiedJob({ applicationEndDate: '2026-12-20' }), today),
    false
  );
  assert.equal(isJobActive(makeVerifiedJob({ recruitmentStatus: 'Closed' }), today), false);
});

// 6. Sanitization & history bounding match firestore.rules hasOnly
test('sanitizeJobForFirestore strips unsafe URLs, caps history at 25, and matches rules keys', () => {
  let history = [] as JobNotification['verificationHistory'];
  for (let i = 0; i < 35; i++) {
    history = appendVerificationHistory(
      history,
      buildHistoryEntry('Pending Verification', 'updated', `Note ${i}`, ADMIN_ACTOR)
    );
  }
  assert.equal(history?.length, MAX_VERIFICATION_HISTORY);

  const sanitized = sanitizeJobForFirestore(
    makeVerifiedJob({
      applicationUrl: 'javascript:alert(1)',
      verificationHistory: history,
    }),
    ADMIN_ACTOR
  );
  assert.equal(sanitized.applicationUrl, '');
  assert.equal((sanitized.verificationHistory as unknown[]).length, MAX_VERIFICATION_HISTORY);

  const rules = fs.readFileSync('firestore.rules', 'utf8');
  const match = rules.match(/function isValidJobRecord[\s\S]*?keys\.hasOnly\(\[([\s\S]*?)\]\)/);
  assert.ok(match, 'isValidJobRecord keys.hasOnly list must exist in firestore.rules');
  const allowedKeys = new Set(
    Array.from(match[1].matchAll(/'([^']+)'/g)).map((m) => m[1])
  );
  for (const key of Object.keys(sanitized)) {
    assert.ok(allowedKeys.has(key), `Key "${key}" missing from firestore.rules isValidJobRecord hasOnly`);
  }
});

// 7. Eligibility Engine integration with Firestore-shaped verified record
test('evaluateEligibility handles eligible, not eligible, and missing profile fields on verified job', () => {
  const job = makeVerifiedJob({
    ageCutoffDate: '2027-01-01',
    applicationEndDate: '2027-01-31',
    minAge: 21,
    maxAgeGeneral: 27,
    ageRelaxations: { 'OBC-NCL': 3, SC: 5, ST: 5, EWS: 0, PwBD: 10, ExServicemen: 5 },
    minEducation: 'Graduate',
  });

  const eligibleProfile: StudentProfile = {
    ...createEmptyProfile('Priya Test', 'priya@example.in'),
    dateOfBirth: '2002-05-10',
    gender: 'Female',
    nationality: 'Indian',
    category: 'General',
    domicileState: 'Karnataka',
    educationLevel: 'Graduate',
    stream: 'Science',
    percentage: 72,
    currentEducationStatus: 'Completed',
  };
  const now = new Date('2026-12-22T06:00:00Z');
  const rEligible = evaluateEligibility(eligibleProfile, job, now);
  assert.equal(rEligible.status, 'eligible');
  assert.equal(rEligible.applicableFee, 0); // female exempt

  const tooOldProfile: StudentProfile = {
    ...eligibleProfile,
    dateOfBirth: '1990-01-01',
  };
  const rTooOld = evaluateEligibility(tooOldProfile, job, now);
  assert.equal(rTooOld.status, 'not_eligible');

  const incompleteProfile = createEmptyProfile('New Student', 'new@example.in');
  const rManual = evaluateEligibility(incompleteProfile, job, now);
  assert.equal(rManual.status, 'manual_verification');
  assert.ok(rManual.missingInformation.length > 0);
});

// 8. Static security audit of firestore.rules
test('firestore.rules enforces admin allowlist, private users, and jobs verification gate', () => {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  assert.ok(rules.includes('function isAdmin()'), 'Missing isAdmin() helper');
  assert.ok(rules.includes('match /admins/{adminUid}'), 'Missing /admins/{adminUid} block');
  assert.ok(
    /match \/admins\/\{adminUid\}[\s\S]*?allow list:\s*if false;/.test(rules),
    '/admins list must be denied'
  );
  assert.ok(
    /match \/admins\/\{adminUid\}[\s\S]*?allow create, update, delete:\s*if false;/.test(rules),
    '/admins client writes must be denied'
  );
  assert.ok(
    /match \/users\/\{userId\}[\s\S]*?allow get:\s*if isValidId\(userId\) && isOwner\(userId\);/.test(rules),
    '/users must stay owner-only even for admins'
  );
  assert.ok(
    /match \/users\/\{userId\}[\s\S]*?allow list:\s*if false;/.test(rules),
    '/users list must stay denied'
  );
  assert.ok(
    /match \/jobs\/\{jobId\}[\s\S]*?allow create:\s*if isValidId\(jobId\)[\s\S]*?isAdmin\(\)/.test(rules),
    '/jobs create must require isAdmin()'
  );
  assert.ok(
    /match \/jobs\/\{jobId\}[\s\S]*?allow update:\s*if isValidId\(jobId\)[\s\S]*?isAdmin\(\)/.test(rules),
    '/jobs update must require isAdmin()'
  );
  assert.ok(
    /match \/jobs\/\{jobId\}[\s\S]*?allow delete:\s*if isValidId\(jobId\) && isAdmin\(\);/.test(rules),
    '/jobs delete must require isAdmin()'
  );
  assert.ok(
    rules.includes("vs != 'Verified Official Notification'"),
    'isValidJobRecord must gate Verified Official Notification on evidence'
  );
  // Rough expression budget sanity check on isValidJobRecord
  const jobRuleMatch = rules.match(/function isValidJobRecord[\s\S]*?\n    \}/);
  assert.ok(jobRuleMatch);
  const approxOps = (jobRuleMatch[0].match(/&&|\|\||==|!=|<=|>=|\bin\b|\bis\b/g) || []).length;
  console.log(`INFO: isValidJobRecord approx operator count = ${approxOps} (safe well under 1000 limit)`);
  assert.ok(approxOps < 400, `Expected isValidJobRecord operator count < 400, got ${approxOps}`);
});

console.log(`\nALL ${passed} JOB SYSTEM TESTS PASSED.`);
