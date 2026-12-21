import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createEmptyProfile, SAMPLE_PROFILE } from '../src/data/indianStates';
import { JOBS_CATALOG } from '../src/data/jobsData';
import {
  evaluateEligibility,
  getDaysUntilIST,
  getTodayIST,
} from '../src/utils/eligibility';
import {
  computeProfileCompletion,
  sanitizeProfileForFirestore,
} from '../src/utils/validation';
import {
  computeNoticeHash,
  detectCorrigendum,
  dryRunScanSource,
} from '../server/scanner/scannerService';
import type { StudentProfile } from '../src/types';

function makeProfile(overrides: Partial<StudentProfile>): StudentProfile {
  return {
    ...createEmptyProfile('Test Student', 'test@example.in'),
    dateOfBirth: '2003-01-15',
    gender: 'Male',
    nationality: 'Indian',
    category: 'General',
    domicileState: 'Maharashtra',
    educationLevel: '10th',
    stream: 'Any',
    currentEducationStatus: 'Completed',
    percentage: 70,
    ...overrides,
  };
}

function getJob(id: string) {
  const job = JOBS_CATALOG.find((j) => j.id === id);
  if (!job) throw new Error(`Missing job id: ${id}`);
  return job;
}

const results: { name: string; status: 'PASS' | 'FAIL'; detail?: string }[] = [];

function check(name: string, fn: () => void) {
  try {
    fn();
    results.push({ name, status: 'PASS' });
  } catch (err) {
    results.push({
      name,
      status: 'FAIL',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

const fixedNow = new Date('2026-12-21T06:00:00Z'); // 11:30 AM IST on 2026-12-21

// 1. Empty profile must NOT assume Graduate/Male/General/Studying
check('Blank profile has unselected defaults and low completion', () => {
  const blank = createEmptyProfile();
  assert.equal(blank.gender, '');
  assert.equal(blank.nationality, '');
  assert.equal(blank.category, '');
  assert.equal(blank.educationLevel, '');
  assert.equal(blank.stream, '');
  assert.equal(blank.currentEducationStatus, '');
  assert.equal(blank.percentage, null);
  assert.equal(blank.experienceYears, null);
  assert.equal(computeProfileCompletion(blank).overallPercentage, 0);
});

// 2. 10th pass profile
check('Scenario 1: 10th pass matches 10th post, fails 12th/Graduate posts', () => {
  const p = makeProfile({ educationLevel: '10th', currentEducationStatus: 'Completed' });
  const mts = getJob('ssc-mts-10th-demo');
  const chsl = getJob('ssc-chsl-2027');
  assert.equal(evaluateEligibility(p, mts, fixedNow).status, 'eligible');
  assert.equal(evaluateEligibility(p, chsl, fixedNow).status, 'not_eligible');
});

// 3. Intermediate (12th) completed
check('Scenario 2: Intermediate completed checks required Typing skill and fails ITI-only post', () => {
  const pNoSkill = makeProfile({
    educationLevel: '12th',
    stream: 'Science',
    currentEducationStatus: 'Completed',
  });
  const pWithTyping = makeProfile({
    educationLevel: '12th',
    stream: 'Science',
    currentEducationStatus: 'Completed',
    skills: {
      programmingLanguages: '',
      technicalSkills: '',
      computerSkills: 'Typing (35 WPM), MS Word',
      otherSkills: '',
    },
  });
  const chsl = getJob('ssc-chsl-2027');
  const itiJob = getJob('drdo-tech-a-iti-demo');
  assert.equal(evaluateEligibility(pNoSkill, chsl, fixedNow).status, 'manual_verification');
  assert.equal(evaluateEligibility(pWithTyping, chsl, fixedNow).status, 'eligible');
  assert.equal(evaluateEligibility(pWithTyping, itiJob, fixedNow).status, 'not_eligible');
});

// 4. ITI completed
check('Scenario 3: ITI completed matches ITI post, does NOT falsely match 12th-only post', () => {
  const p = makeProfile({
    educationLevel: 'ITI',
    stream: 'ITI / Trade',
    currentEducationStatus: 'Completed',
  });
  const itiJob = getJob('drdo-tech-a-iti-demo');
  const chsl = getJob('ssc-chsl-2027');
  const resIti = evaluateEligibility(p, itiJob, fixedNow);
  assert.notEqual(resIti.status, 'not_eligible');
  assert.equal(evaluateEligibility(p, chsl, fixedNow).status, 'not_eligible');
});

// 5. Diploma completed
check('Scenario 4: Diploma completed Engineering passes DRDO STA-B check', () => {
  const p = makeProfile({
    educationLevel: 'Diploma',
    stream: 'Engineering',
    currentEducationStatus: 'Completed',
    percentage: 75,
  });
  const sta = getJob('drdo-sta-b-2027');
  assert.equal(evaluateEligibility(p, sta, fixedNow).status, 'eligible');
});

// 6. Degree completed
check('Scenario 5: Degree completed Graduate passes SSC CGL', () => {
  const p = makeProfile({
    ...SAMPLE_PROFILE,
    category: 'General',
    dateOfBirth: '2001-05-10',
  });
  const cgl = getJob('ssc-cgl-2027');
  assert.equal(evaluateEligibility(p, cgl, fixedNow).status, 'eligible');
});

// 7. Postgraduate completed
check('Scenario 6: Postgraduate completed Education satisfies KVS PGT/TGT', () => {
  const p = makeProfile({
    educationLevel: 'Postgraduate',
    stream: 'Education',
    currentEducationStatus: 'Completed',
    percentage: 68,
    dateOfBirth: '1997-06-01',
  });
  const kvs = getJob('kvs-pgt-tgt-2027');
  assert.equal(evaluateEligibility(p, kvs, fixedNow).status, 'eligible');
});

// 8. Studying Diploma (not final year)
check('Scenario 7: Studying Diploma (non-final year) fails completed-only DRDO STA-B', () => {
  const p = makeProfile({
    educationLevel: 'Diploma',
    stream: 'Engineering',
    currentEducationStatus: 'Studying',
    isFinalYear: false,
    percentage: 72,
  });
  const sta = getJob('drdo-sta-b-2027');
  const res = evaluateEligibility(p, sta, fixedNow);
  assert.equal(res.status, 'not_eligible');
  assert.ok(res.failedConditions.some((c) => /Studying/i.test(c)));
});

// 9. Missing DOB -> Manual Verification Required (never false fail)
check('Scenario 8: Missing DOB yields Manual Verification Required, not Not Eligible', () => {
  const p = makeProfile({
    dateOfBirth: '',
    educationLevel: 'Graduate',
    stream: 'Any',
    currentEducationStatus: 'Completed',
  });
  const cgl = getJob('ssc-cgl-2027');
  const res = evaluateEligibility(p, cgl, fixedNow);
  assert.equal(res.status, 'manual_verification');
  assert.ok(res.missingInformation.includes('Date of Birth'));
});

// 10. Missing domicile state on State PSC job -> Manual Verification Required
check('Scenario 9: Missing domicile on State PSC yields Manual Verification Required', () => {
  const p = makeProfile({
    domicileState: '',
    educationLevel: 'Graduate',
    stream: 'Any',
    currentEducationStatus: 'Completed',
    dateOfBirth: '2000-01-01',
  });
  const stateJob = JOBS_CATALOG.find((j) => j.level === 'State');
  assert.ok(stateJob, 'Expected at least one State PSC job in catalog');
  const res = evaluateEligibility(p, stateJob!, fixedNow);
  assert.equal(res.status, 'manual_verification');
  assert.ok(res.missingInformation.includes('Domicile State'));
});

// 11. Different reservation categories (age relaxation & fee logic)
check('Scenario 10: Reservation categories apply relaxation and fee differences accurately', () => {
  const baseDob = '1993-01-01'; // ~33-34 yrs in 2027
  const upsc = getJob('upsc-cse-2027');
  const gen = evaluateEligibility(
    makeProfile({ category: 'General', dateOfBirth: baseDob, educationLevel: 'Graduate' }),
    upsc,
    fixedNow
  );
  const obc = evaluateEligibility(
    makeProfile({ category: 'OBC-NCL', dateOfBirth: baseDob, educationLevel: 'Graduate' }),
    upsc,
    fixedNow
  );
  const sc = evaluateEligibility(
    makeProfile({ category: 'SC', dateOfBirth: baseDob, educationLevel: 'Graduate' }),
    upsc,
    fixedNow
  );
  const st = evaluateEligibility(
    makeProfile({ category: 'ST', dateOfBirth: baseDob, educationLevel: 'Graduate' }),
    upsc,
    fixedNow
  );

  assert.equal(gen.status, 'not_eligible');
  assert.equal(obc.status, 'eligible');
  assert.equal(sc.status, 'eligible');
  assert.equal(st.status, 'eligible');
  assert.equal(sc.applicableFee, 0);
  assert.equal(st.applicableFee, 0);
  assert.ok((obc.effectiveMaxAge ?? 0) > (gen.effectiveMaxAge ?? 0));
  assert.ok((sc.effectiveMaxAge ?? 0) > (obc.effectiveMaxAge ?? 0));
});

// 12. IST Date Helper sanity check
check('IST date conversion shifts UTC evening into next IST day', () => {
  const lateUtc = new Date('2026-12-21T20:00:00Z'); // 2026-12-22 01:30 AM IST
  assert.equal(getTodayIST(lateUtc), '2026-12-22');
  assert.equal(getDaysUntilIST('2026-12-22', lateUtc), 0);
  assert.equal(getDaysUntilIST('2026-12-21', lateUtc), -1);
});

// 13. Firestore rules key parity with sanitizeProfileForFirestore
check('Firestore rules allow every key produced by sanitizeProfileForFirestore', () => {
  const rulesText = fs.readFileSync('firestore.rules', 'utf8');
  const sanitized = sanitizeProfileForFirestore(SAMPLE_PROFILE, 'uid_123');
  for (const key of Object.keys(sanitized)) {
    assert.ok(
      rulesText.includes(`'${key}'`),
      `firestore.rules missing field key '${key}'`
    );
  }
});

// 14. Scanner scaffold deduplication & corrigendum detection
check('Scanner scaffold hashes duplicates and flags corrigenda', async () => {
  assert.equal(detectCorrigendum('Corrigendum: Extended Last Date for SSC CGL'), true);
  assert.equal(detectCorrigendum('Annual Recruitment Notice 2027'), false);
  const existing = new Set([
    computeNoticeHash({
      sourceId: 'src-upsc',
      advtNumber: '01/2027',
      title: 'Civil Services Examination 2027',
      officialUrl: 'https://upsc.gov.in/cse-2027',
    }),
  ]);
  const out = await dryRunScanSource(
    {
      sourceId: 'src-upsc',
      organizationName: 'UPSC',
      officialWebsite: 'https://upsc.gov.in',
      officialRecruitmentPage: 'https://upsc.gov.in/examinations/active-exams',
      collectionMethod: 'Permitted HTML',
      active: true,
    },
    existing,
    [
      {
        advtNumber: '01/2027',
        title: 'Civil Services Examination 2027',
        officialUrl: 'https://upsc.gov.in/cse-2027',
        officialPdfUrl: 'https://upsc.gov.in/cse-2027.pdf',
      },
      {
        advtNumber: '01/2027-C',
        title: 'Corrigendum: Revised Vacancy Notice',
        officialUrl: 'https://upsc.gov.in/cse-2027-corr',
        officialPdfUrl: 'https://upsc.gov.in/cse-2027-corr.pdf',
      },
    ]
  );
  assert.equal(out.run.duplicatesSkipped, 1);
  assert.equal(out.run.newNoticesFound, 1);
  assert.equal(out.run.corrigendaDetected, 1);
  assert.equal(out.accepted[0].verificationStatus, 'Pending Verification');
});

Promise.resolve().then(() => {
  let failed = 0;
  for (const r of results) {
    if (r.status === 'PASS') {
      console.log(`PASS  ${r.name}`);
    } else {
      failed++;
      console.error(`FAIL  ${r.name}: ${r.detail}`);
    }
  }
  console.log(`\nSummary: ${results.length - failed}/${results.length} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
});
