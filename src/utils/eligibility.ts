import { EDUCATION_RANK } from '../data/indianStates';
import type {
  CriterionCheck,
  EligibilityResult,
  JobNotification,
  StudentProfile,
} from '../types';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Returns the current date string YYYY-MM-DD in Indian Standard Time (IST / UTC+5:30).
 */
export function getTodayIST(now: Date = new Date()): string {
  const istDate = new Date(now.getTime() + IST_OFFSET_MS);
  const year = istDate.getUTCFullYear();
  const month = String(istDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(istDate.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Computes remaining calendar days until applicationEndDate (inclusive end-of-day IST).
 */
export function getDaysUntilIST(dateStr: string, now: Date = new Date()): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return 0;
  const [, y, m, d] = match;
  // End of day 23:59:59.999 IST converted to UTC ms
  const endUtcMs =
    Date.UTC(Number(y), Number(m) - 1, Number(d), 23, 59, 59, 999) - IST_OFFSET_MS;
  const todayStr = getTodayIST(now);
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const startTodayUtcMs = Date.UTC(ty, tm - 1, td, 0, 0, 0, 0) - IST_OFFSET_MS;
  const diffDays = Math.floor((endUtcMs - startTodayUtcMs) / (1000 * 60 * 60 * 24));
  return diffDays;
}

export function computeExactAge(
  dobStr: string,
  refDateStr: string
): { years: number; months: number; days: number } {
  const dob = new Date(`${dobStr}T00:00:00Z`);
  const ref = new Date(`${refDateStr}T00:00:00Z`);
  if (Number.isNaN(dob.getTime()) || Number.isNaN(ref.getTime())) {
    return { years: 0, months: 0, days: 0 };
  }

  let years = ref.getUTCFullYear() - dob.getUTCFullYear();
  let months = ref.getUTCMonth() - dob.getUTCMonth();
  let days = ref.getUTCDate() - dob.getUTCDate();

  if (days < 0) {
    months -= 1;
    const prevMonth = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 0));
    days += prevMonth.getUTCDate();
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }

  return {
    years: Math.max(0, years),
    months: Math.max(0, months),
    days: Math.max(0, days),
  };
}

export function formatIndianDate(dateStr: string): string {
  if (!dateStr) return 'Not specified';
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function collectProfileSkillsLower(profile: StudentProfile): string {
  return [
    profile.skills.programmingLanguages,
    profile.skills.technicalSkills,
    profile.skills.computerSkills,
    profile.skills.otherSkills,
    profile.certifications,
  ]
    .join(' ')
    .toLowerCase();
}

export function evaluateEligibility(
  profile: StudentProfile,
  job: JobNotification,
  now: Date = new Date()
): EligibilityResult {
  const checks: CriterionCheck[] = [];
  const matchedConditions: string[] = [];
  const failedConditions: string[] = [];
  const missingInformation: string[] = [];

  const isOutOfStateForStateJob =
    job.level === 'State' &&
    Array.isArray(job.eligibleStates) &&
    Boolean(profile.domicileState) &&
    !job.eligibleStates.includes(profile.domicileState);

  const hasMissingStateForStateJob =
    job.level === 'State' && Array.isArray(job.eligibleStates) && !profile.domicileState;

  // 1. Category & Relaxation — NEVER assume relaxation when category is blank
  const hasCategory = Boolean(profile.category);
  const relaxationReasons: string[] = [];
  let relaxationYears = 0;

  if (profile.category && !isOutOfStateForStateJob && !hasMissingStateForStateJob) {
    const catRelax =
      profile.category === 'General' ? 0 : job.ageRelaxations[profile.category] ?? 0;
    if (catRelax > 0) {
      relaxationYears += catRelax;
      relaxationReasons.push(`${profile.category} (+${catRelax}y)`);
    }
    if (profile.isPwBD && job.ageRelaxations.PwBD > 0) {
      relaxationYears += job.ageRelaxations.PwBD;
      relaxationReasons.push(`PwBD (+${job.ageRelaxations.PwBD}y)`);
    } else if (profile.isExServicemen && job.ageRelaxations.ExServicemen > 0) {
      relaxationYears += job.ageRelaxations.ExServicemen;
      relaxationReasons.push(`Ex-Servicemen (+${job.ageRelaxations.ExServicemen}y)`);
    }
  }

  const effectiveMaxAge =
    job.maxAgeGeneral !== null ? job.maxAgeGeneral + relaxationYears : null;

  // 2. Date of Birth & Age at Official Cutoff
  const hasDob = Boolean(profile.dateOfBirth && /^\d{4}-\d{2}-\d{2}$/.test(profile.dateOfBirth));
  let ageYears: number | null = null;
  let ageMonths: number | null = null;
  let ageDays: number | null = null;

  if (!hasDob || job.minAge === null || effectiveMaxAge === null) {
    const missing = !hasDob ? 'Date of Birth' : 'Official age limits';
    if (!hasDob) missingInformation.push('Date of Birth');
    checks.push({
      id: 'age',
      label: `Age on ${formatIndianDate(job.ageCutoffDate)}`,
      required:
        job.minAge !== null && effectiveMaxAge !== null
          ? `${job.minAge} – ${effectiveMaxAge} yrs`
          : 'Verify in official notification',
      yours: hasDob ? 'See official cutoff' : 'Not provided',
      outcome: 'manual',
      note: !hasDob
        ? 'Add your Date of Birth in your profile to calculate age on the cutoff date.'
        : `Verify ${missing} directly in the official PDF.`,
    });
  } else {
    const age = computeExactAge(profile.dateOfBirth, job.ageCutoffDate);
    ageYears = age.years;
    ageMonths = age.months;
    ageDays = age.days;

    // If category is missing AND candidate exceeds General max age, flag for manual verification instead of failing
    const ageFloat = age.years + age.months / 12 + age.days / 365;
    const meetsMin = ageFloat >= job.minAge;
    const meetsMax =
      age.years < effectiveMaxAge ||
      (age.years === effectiveMaxAge && age.months === 0 && age.days === 0);

    if (!meetsMin) {
      failedConditions.push(
        `Age ${age.years}y ${age.months}m is below minimum ${job.minAge} years on ${formatIndianDate(job.ageCutoffDate)}.`
      );
      checks.push({
        id: 'age',
        label: `Age on ${formatIndianDate(job.ageCutoffDate)}`,
        required: `${job.minAge} – ${effectiveMaxAge} yrs`,
        yours: `${age.years}y ${age.months}m`,
        outcome: 'fail',
        note: `Below minimum age of ${job.minAge} years on cutoff date.`,
      });
    } else if (!meetsMax && (!hasCategory || hasMissingStateForStateJob)) {
      if (!hasCategory) missingInformation.push('Reservation Category');
      checks.push({
        id: 'age',
        label: `Age on ${formatIndianDate(job.ageCutoffDate)}`,
        required: `${job.minAge} – ${job.maxAgeGeneral} yrs (General; relaxation depends on category/domicile)`,
        yours: `${age.years}y ${age.months}m`,
        outcome: 'manual',
        note: 'Exceeds unreserved limit; select your reservation category and domicile state to check applicable relaxation.',
      });
    } else if (!meetsMax) {
      failedConditions.push(
        `Age ${age.years}y ${age.months}m exceeds maximum ${effectiveMaxAge} years${
          isOutOfStateForStateJob ? ' (outside domicile state)' : ''
        }.`
      );
      checks.push({
        id: 'age',
        label: `Age on ${formatIndianDate(job.ageCutoffDate)}`,
        required: `${job.minAge} – ${effectiveMaxAge} yrs${
          relaxationYears > 0 ? ` (incl. ${relaxationReasons.join(', ')})` : ''
        }`,
        yours: `${age.years}y ${age.months}m`,
        outcome: 'fail',
        note: `Exceeds maximum allowed age of ${effectiveMaxAge} years.`,
      });
    } else {
      matchedConditions.push(
        `Age ${age.years}y ${age.months}m is within ${job.minAge}–${effectiveMaxAge} yrs${
          relaxationReasons.length ? ` (with ${relaxationReasons.join(', ')})` : ''
        }.`
      );
      checks.push({
        id: 'age',
        label: `Age on ${formatIndianDate(job.ageCutoffDate)}`,
        required: `${job.minAge} – ${effectiveMaxAge} yrs${
          relaxationYears > 0 ? ` (incl. ${relaxationReasons.join(', ')})` : ''
        }`,
        yours: `${age.years}y ${age.months}m`,
        outcome: 'pass',
        note: relaxationYears > 0 ? `Relaxed by ${relaxationYears} years.` : undefined,
      });
    }
  }

  // 3. Educational Qualification & Studying/Completed Status
  if (!profile.educationLevel) {
    missingInformation.push('Highest Education Level');
    checks.push({
      id: 'education',
      label: 'Minimum Qualification',
      required: `${job.minEducation}${job.allowsFinalYear ? ' (Final year allowed)' : ' (Completed)'}`,
      yours: 'Not provided',
      outcome: 'manual',
      note: 'Select your highest qualification in Education Details.',
    });
  } else {
    const userRank = EDUCATION_RANK[profile.educationLevel];
    const reqRank = EDUCATION_RANK[job.minEducation];

    // Special handling for ITI vs 12th (both rank 2, but not interchangeable!)
    const itiMismatch =
      (job.minEducation === 'ITI' && profile.educationLevel === '12th') ||
      (job.minEducation === '12th' && profile.educationLevel === 'ITI');

    const meetsRank = !itiMismatch && userRank >= reqRank;
    const isStudyingSameLevel =
      profile.currentEducationStatus === 'Studying' && userRank === reqRank;
    const statusMissing = !profile.currentEducationStatus && userRank === reqRank;

    if (!meetsRank) {
      const reason = `Qualification ${profile.educationLevel} does not satisfy required ${job.minEducation}.`;
      failedConditions.push(reason);
      checks.push({
        id: 'education',
        label: 'Minimum Qualification',
        required: `${job.minEducation}${job.allowsFinalYear ? ' (Final year allowed)' : ' (Completed)'}`,
        yours: `${profile.educationLevel}${profile.currentEducationStatus ? ` (${profile.currentEducationStatus})` : ''}`,
        outcome: 'fail',
        note: itiMismatch
          ? `This post specifically requires ${job.minEducation}, not ${profile.educationLevel}.`
          : reason,
      });
    } else if (statusMissing) {
      missingInformation.push('Current Education Status (Studying / Completed)');
      checks.push({
        id: 'education',
        label: 'Minimum Qualification',
        required: `${job.minEducation}${job.allowsFinalYear ? ' (Final year allowed)' : ' (Completed)'}`,
        yours: `${profile.educationLevel} (status unset)`,
        outcome: 'manual',
        note: 'Specify whether you are currently Studying or have Completed this qualification.',
      });
    } else if (isStudyingSameLevel && !job.allowsFinalYear) {
      failedConditions.push(
        `${job.minEducation} must be completed${
          job.educationCutoffDate ? ` by ${formatIndianDate(job.educationCutoffDate)}` : ''
        }; profile shows Studying.`
      );
      checks.push({
        id: 'education',
        label: 'Minimum Qualification',
        required: `${job.minEducation} (Completed${
          job.educationCutoffDate ? ` by ${formatIndianDate(job.educationCutoffDate)}` : ''
        })`,
        yours: `${profile.educationLevel} (Studying)`,
        outcome: 'fail',
        note: 'Appearing / currently studying candidates are not eligible per this notice.',
      });
    } else if (isStudyingSameLevel && job.allowsFinalYear && !profile.isFinalYear) {
      checks.push({
        id: 'education',
        label: 'Minimum Qualification',
        required: `${job.minEducation} (Final year allowed)`,
        yours: `${profile.educationLevel} (Studying)`,
        outcome: 'manual',
        note: 'Confirm whether you are in your final year and can pass before the official education cutoff date.',
      });
    } else {
      matchedConditions.push(
        `Qualification (${profile.educationLevel}${
          profile.currentEducationStatus ? `, ${profile.currentEducationStatus}` : ''
        }) meets ${job.minEducation} requirement.`
      );
      checks.push({
        id: 'education',
        label: 'Minimum Qualification',
        required: `${job.minEducation}${job.allowsFinalYear ? ' (Final year allowed)' : ' (Completed)'}`,
        yours: `${profile.educationLevel}${profile.currentEducationStatus ? ` (${profile.currentEducationStatus})` : ''}`,
        outcome: 'pass',
      });
    }
  }

  // 4. Course / Stream
  if (!job.allowedStreams.includes('Any')) {
    if (!profile.stream) {
      missingInformation.push('Academic Stream / Branch');
      checks.push({
        id: 'stream',
        label: 'Course / Stream',
        required: job.allowedStreams.join(', '),
        yours: 'Not provided',
        outcome: 'manual',
        note: job.courseAndBranchRequirements,
      });
    } else if (profile.stream === 'Any') {
      missingInformation.push('Specific Academic Stream');
      checks.push({
        id: 'stream',
        label: 'Course / Stream',
        required: job.allowedStreams.join(', '),
        yours: 'Any / Unspecified',
        outcome: 'manual',
        note: 'Select your specific branch or stream in your profile to confirm.',
      });
    } else if (!job.allowedStreams.includes(profile.stream)) {
      failedConditions.push(
        `Stream ${profile.stream} is not in allowed streams (${job.allowedStreams.join(', ')}).`
      );
      checks.push({
        id: 'stream',
        label: 'Course / Stream',
        required: job.allowedStreams.join(', '),
        yours: profile.stream,
        outcome: 'fail',
        note: job.courseAndBranchRequirements,
      });
    } else {
      matchedConditions.push(`Stream (${profile.stream}) matches notification criteria.`);
      checks.push({
        id: 'stream',
        label: 'Course / Stream',
        required: job.allowedStreams.join(', '),
        yours: profile.stream,
        outcome: 'pass',
      });
    }
  }

  // 4b. Engineering / Diploma Branch Specialization Check (when explicitly specified)
  const branchText = (job.courseAndBranchRequirements || '').toLowerCase();
  const branchSpecs: Array<{ label: string; aliases: string[] }> = [
    { label: 'Computer Science', aliases: ['computer science', 'cse', 'cs&e', 'software engineering'] },
    { label: 'Information Technology', aliases: ['information technology', ' b.tech it', 'diploma in it'] },
    { label: 'Electronics & Communication', aliases: ['electronics & communication', 'electronics and communication', 'ece', 'electronics engineering'] },
    { label: 'Electrical Engineering', aliases: ['electrical engineering', 'eee', 'electrical & electronics'] },
    { label: 'Mechanical Engineering', aliases: ['mechanical engineering', 'mechanical'] },
    { label: 'Civil Engineering', aliases: ['civil engineering', 'civil'] },
    { label: 'Chemical Engineering', aliases: ['chemical engineering', 'chemical'] },
    { label: 'Aerospace Engineering', aliases: ['aerospace', 'aeronautical'] },
  ];
  const requiredBranches = branchSpecs.filter((b) =>
    b.aliases.some((alias) => branchText.includes(alias))
  );
  if (
    requiredBranches.length > 0 &&
    !branchText.includes('any branch') &&
    !branchText.includes('any discipline') &&
    (job.allowedStreams.includes('Engineering') || profile.stream === 'Engineering' || profile.educationLevel === 'Diploma')
  ) {
    const userBranchText = `${profile.branchSpecialization || ''} ${profile.courseName || ''}`.trim().toLowerCase();
    if (!userBranchText) {
      missingInformation.push('Branch / Specialization');
      checks.push({
        id: 'branch',
        label: 'Engineering / Diploma Branch',
        required: requiredBranches.map((b) => b.label).join(', '),
        yours: 'Not provided',
        outcome: 'manual',
        note: job.courseAndBranchRequirements,
      });
    } else {
      const matchedBranch = requiredBranches.find((b) =>
        b.aliases.some((alias) => userBranchText.includes(alias))
      );
      if (matchedBranch) {
        matchedConditions.push(`Branch (${profile.branchSpecialization || profile.courseName}) matches ${matchedBranch.label}.`);
        checks.push({
          id: 'branch',
          label: 'Engineering / Diploma Branch',
          required: requiredBranches.map((b) => b.label).join(', '),
          yours: profile.branchSpecialization || profile.courseName,
          outcome: 'pass',
        });
      } else {
        const userKnownBranch = branchSpecs.find((b) =>
          b.aliases.some((alias) => userBranchText.includes(alias))
        );
        const allowsEquivalent = /\b(equivalent|allied|relevant\s+discipline|related\s+branch|similar\s+discipline|or\s+other)\b/i.test(
          branchText
        );
        const reqLabel = requiredBranches.map((b) => b.label).join(', ');
        if (userKnownBranch && !allowsEquivalent) {
          failedConditions.push(
            `Branch mismatch: requires ${reqLabel}, but your branch is ${userKnownBranch.label}.`
          );
          checks.push({
            id: 'branch',
            label: 'Engineering / Diploma Branch',
            required: reqLabel,
            yours: profile.branchSpecialization || profile.courseName,
            outcome: 'fail',
            note: `Required branches: ${reqLabel}.`,
          });
        } else {
          checks.push({
            id: 'branch',
            label: 'Engineering / Diploma Branch',
            required: reqLabel,
            yours: profile.branchSpecialization || profile.courseName,
            outcome: 'manual',
            note: 'Your listed branch did not clearly match the mentioned branches — confirm equivalence in the official PDF.',
          });
        }
      }
    }
  }

  // 5. Minimum Percentage (when required)
  const reqPct =
    !hasCategory ||
    profile.category === 'General' ||
    profile.category === 'EWS' ||
    isOutOfStateForStateJob
      ? job.minPercentageGeneral
      : job.minPercentageReserved;

  if (reqPct > 0) {
    if (profile.percentage === null || profile.percentage <= 0) {
      missingInformation.push('Aggregate Marks / Percentage');
      checks.push({
        id: 'percentage',
        label: 'Minimum Aggregate Marks',
        required: `${reqPct}%`,
        yours: 'Not provided',
        outcome: 'manual',
        note: 'Add your aggregate percentage in Education Details to verify this threshold.',
      });
    } else if (profile.percentage < reqPct) {
      failedConditions.push(`Aggregate ${profile.percentage.toFixed(1)}% is below required ${reqPct}%.`);
      checks.push({
        id: 'percentage',
        label: 'Minimum Aggregate Marks',
        required: `${reqPct}%`,
        yours: `${profile.percentage.toFixed(1)}%`,
        outcome: 'fail',
        note: `Short by ${(reqPct - profile.percentage).toFixed(1)}%.`,
      });
    } else {
      matchedConditions.push(`Aggregate ${profile.percentage.toFixed(1)}% meets minimum ${reqPct}%.`);
      checks.push({
        id: 'percentage',
        label: 'Minimum Aggregate Marks',
        required: `${reqPct}%`,
        yours: `${profile.percentage.toFixed(1)}%`,
        outcome: 'pass',
      });
    }
  }

  // 6. State Domicile Rule (state-specific, never assumed uniform)
  if (job.level === 'State' && Array.isArray(job.eligibleStates)) {
    if (!profile.domicileState) {
      missingInformation.push('Domicile State');
      checks.push({
        id: 'domicile',
        label: 'State Domicile Rule',
        required: job.eligibleStates.join(', '),
        yours: 'Not provided',
        outcome: 'manual',
        note: job.domicileRuleSummary,
      });
    } else if (job.eligibleStates.includes(profile.domicileState)) {
      matchedConditions.push(`Domicile state (${profile.domicileState}) matches.`);
      checks.push({
        id: 'domicile',
        label: 'State Domicile Rule',
        required: job.eligibleStates.join(', '),
        yours: profile.domicileState,
        outcome: 'pass',
        note: job.domicileRuleSummary,
      });
    } else {
      checks.push({
        id: 'domicile',
        label: 'State Domicile Rule',
        required: job.eligibleStates.join(', '),
        yours: profile.domicileState,
        outcome: 'manual',
        note: `${job.domicileRuleSummary} Out-of-state rules vary by notification — verify manually.`,
      });
    }
  }

  // 7. Experience requirement
  if (job.experienceRequiredYears > 0) {
    if (profile.experienceYears === null) {
      missingInformation.push('Years of Work Experience');
      checks.push({
        id: 'experience',
        label: 'Experience Required',
        required: `${job.experienceRequiredYears}+ yr(s)`,
        yours: 'Not specified',
        outcome: 'manual',
        note: job.experienceNote,
      });
    } else if (profile.experienceYears < job.experienceRequiredYears) {
      checks.push({
        id: 'experience',
        label: 'Experience Required',
        required: `${job.experienceRequiredYears}+ yr(s)`,
        yours: `${profile.experienceYears} yr(s)`,
        outcome: 'manual',
        note: `${job.experienceNote} Check if your qualification exempts you from experience.`,
      });
    } else {
      matchedConditions.push(`Experience (${profile.experienceYears} yrs) meets minimum.`);
      checks.push({
        id: 'experience',
        label: 'Experience Required',
        required: `${job.experienceRequiredYears}+ yr(s)`,
        yours: `${profile.experienceYears} yr(s)`,
        outcome: 'pass',
      });
    }
  }

  // 8. Required skills check (manual verify if not listed in profile)
  if (job.requiredSkills.length > 0) {
    const skillText = collectProfileSkillsLower(profile);
    const missingSkills = job.requiredSkills.filter(
      (sk) => !skillText.includes(sk.toLowerCase())
    );
    if (missingSkills.length > 0) {
      checks.push({
        id: 'skills',
        label: 'Mandatory / Preferred Skills',
        required: job.requiredSkills.join(', '),
        yours: skillText.trim() ? 'Partially listed' : 'Not added',
        outcome: 'manual',
        note: `Confirm you have: ${missingSkills.join(', ')}.`,
      });
    } else {
      matchedConditions.push(`Required skills (${job.requiredSkills.join(', ')}) found in profile.`);
      checks.push({
        id: 'skills',
        label: 'Mandatory / Preferred Skills',
        required: job.requiredSkills.join(', '),
        yours: 'Listed in profile',
        outcome: 'pass',
      });
    }
  }

  // 9. Nationality
  if (!profile.nationality) {
    missingInformation.push('Nationality');
    checks.push({
      id: 'nationality',
      label: 'Nationality',
      required: 'Indian Citizen (check annexure for others)',
      yours: 'Not provided',
      outcome: 'manual',
      note: 'Select your nationality in Edit Profile.',
    });
  } else if (profile.nationality === 'Indian') {
    matchedConditions.push('Indian nationality confirmed.');
    checks.push({
      id: 'nationality',
      label: 'Nationality',
      required: 'Indian Citizen',
      yours: profile.nationality,
      outcome: 'pass',
    });
  } else {
    checks.push({
      id: 'nationality',
      label: 'Nationality',
      required: 'Indian Citizen (select entries allow Nepal/Bhutan)',
      yours: profile.nationality,
      outcome: 'manual',
      note: 'Check the official citizenship annexure.',
    });
  }

  // 10. Gender restriction
  if (job.genderRestriction !== 'Any') {
    if (!profile.gender) {
      missingInformation.push('Gender');
      checks.push({
        id: 'gender',
        label: 'Gender Requirement',
        required: job.genderRestriction,
        yours: 'Not provided',
        outcome: 'manual',
      });
    } else {
      const ok =
        (job.genderRestriction === 'Male Only' && profile.gender === 'Male') ||
        (job.genderRestriction === 'Female Only' && profile.gender === 'Female');
      if (!ok) failedConditions.push(`Post is restricted to ${job.genderRestriction}.`);
      checks.push({
        id: 'gender',
        label: 'Gender Requirement',
        required: job.genderRestriction,
        yours: profile.gender,
        outcome: ok ? 'pass' : 'fail',
      });
    }
  }

  // 11. Attempt Limit (for any exam specifying attempt caps)
  if (job.maxAttemptsGeneral && job.maxAttemptsOBC) {
    if (!hasCategory) {
      checks.push({
        id: 'attempts',
        label: 'UPSC Attempts Limit',
        required: 'Depends on reservation category',
        yours: `${profile.upscAttemptsUsed} used`,
        outcome: 'manual',
        note: 'Select your reservation category to verify remaining attempts.',
      });
    } else {
      const maxAttempts =
        profile.category === 'SC' || profile.category === 'ST'
          ? Infinity
          : profile.category === 'OBC-NCL' || profile.isPwBD
          ? job.maxAttemptsOBC
          : job.maxAttemptsGeneral;
      const within = profile.upscAttemptsUsed < maxAttempts;
      if (!within) failedConditions.push(`Maximum ${maxAttempts} UPSC attempts already used.`);
      checks.push({
        id: 'attempts',
        label: 'UPSC Attempts Used',
        required: maxAttempts === Infinity ? 'Unlimited (within age)' : `Max ${maxAttempts}`,
        yours: `${profile.upscAttemptsUsed} used`,
        outcome: within ? 'pass' : 'fail',
        note: within
          ? maxAttempts === Infinity
            ? 'No attempt cap within age limit.'
            : `${maxAttempts - profile.upscAttemptsUsed} remaining.`
          : 'Attempt limit reached for your category.',
      });
    }
  }

  // 12. Fee calculation (returns null if unverified/not provided)
  let applicableFee: number | null = null;
  let feeNote = 'Verify fee in official PDF';

  if (job.feePwBDExempt && profile.isPwBD) {
    applicableFee = 0;
    feeNote = 'Exempt for PwBD candidates';
  } else if (job.feeFemaleExempt && profile.gender === 'Female') {
    applicableFee = 0;
    feeNote = 'Exempt for Female candidates';
  } else if (isOutOfStateForStateJob) {
    applicableFee = job.feeGeneral;
    feeNote = job.feeGeneral !== null ? 'Out-of-state (General fee)' : feeNote;
  } else if (!hasCategory) {
    applicableFee = job.feeGeneral;
    feeNote =
      job.feeGeneral !== null
        ? 'Unreserved fee shown (select category for exemptions)'
        : 'Verify fee in official PDF';
  } else if (profile.category === 'SC' || profile.category === 'ST') {
    applicableFee = job.feeSCST;
    feeNote =
      applicableFee === 0
        ? 'Exempt for SC/ST'
        : applicableFee !== null
        ? 'SC/ST concessional fee'
        : 'Verify fee in official PDF';
  } else if (profile.category === 'OBC-NCL') {
    applicableFee = job.feeOBC;
    feeNote = applicableFee !== null ? 'OBC-NCL fee' : 'Verify fee in official PDF';
  } else if (profile.category === 'EWS') {
    applicableFee = job.feeEWS;
    feeNote = applicableFee !== null ? 'EWS fee' : 'Verify fee in official PDF';
  } else {
    applicableFee = job.feeGeneral;
    feeNote = applicableFee !== null ? 'General (UR) fee' : 'Verify fee in official PDF';
  }

  // IST deadline calculations
  const daysLeft = getDaysUntilIST(job.applicationEndDate, now);
  const isClosed =
    daysLeft < 0 ||
    job.recruitmentStatus === 'Closed' ||
    job.recruitmentStatus === 'Cancelled' ||
    job.verificationStatus === 'Expired' ||
    job.verificationStatus === 'Cancelled';
  const isClosingSoon = !isClosed && daysLeft >= 0 && daysLeft <= 14;

  // Overall status:
  // Any verified FAIL -> Not Eligible
  // Otherwise any MANUAL or missing info or unverified notice rule -> Manual Verification Required
  // Otherwise -> Eligible
  const hasFail = checks.some((c) => c.outcome === 'fail');
  const hasManual = checks.some((c) => c.outcome === 'manual');

  let status: EligibilityResult['status'] = 'eligible';
  let statusLabel = 'Eligible';
  let headlineReason = 'Meets all checked criteria in your saved profile';

  if (hasFail) {
    status = 'not_eligible';
    statusLabel = 'Not Eligible';
    headlineReason = failedConditions[0] || 'One or more mandatory conditions not satisfied.';
  } else if (hasManual || job.verificationStatus === 'Pending Verification') {
    status = 'manual_verification';
    statusLabel = 'Manual Verification Required';
    headlineReason =
      missingInformation.length > 0
        ? `Missing profile info: ${missingInformation.slice(0, 3).join(', ')}.`
        : 'Verify notification-specific rules in the official PDF.';
  }

  if (job.verificationStatus === 'Sample / Demo Data' && status === 'eligible') {
    headlineReason = 'Matches sample criteria — verify against live official PDF before applying.';
  }

  if (isClosed && status !== 'not_eligible') {
    headlineReason = `Application closed (${formatIndianDate(job.applicationEndDate)} IST).`;
  }

  return {
    status,
    statusLabel,
    headlineReason,
    matchedConditions,
    failedConditions,
    missingInformation,
    officialReference: `${job.organization} · ${job.advtNumber}`,
    ageAtCutoffYears: ageYears,
    ageAtCutoffMonths: ageMonths,
    ageAtCutoffDays: ageDays,
    effectiveMaxAge,
    relaxationAppliedYears: relaxationYears,
    relaxationReasons,
    applicableFee,
    feeNote,
    daysLeft,
    isClosed,
    isClosingSoon,
    checks,
  };
}

export function buildComputedNotifications(
  jobs: JobNotification[],
  resultsMap: Record<string, EligibilityResult>,
  trackedMap: Record<string, { stage: string; reminderEnabled: boolean }>,
  profileCompletePct: number,
  now: Date = new Date()
) {
  const alerts: Array<{
    id: string;
    title: string;
    message: string;
    category: 'deadline' | 'match' | 'profile' | 'portal';
    date: string;
    jobId?: string;
    priority: 'high' | 'medium' | 'normal';
    isDemo: boolean;
  }> = [];

  if (profileCompletePct < 60) {
    alerts.push({
      id: 'alert-complete-profile',
      title: 'Complete your student profile',
      message: `Your profile is ${profileCompletePct}% complete. Add your date of birth, category, qualification, and domicile state for accurate eligibility checks.`,
      category: 'profile',
      date: getTodayIST(now),
      priority: 'high',
      isDemo: false,
    });
  }

  const seenIds = new Set<string>();
  for (const job of jobs) {
    const res = resultsMap[job.id];
    const tracked = trackedMap[job.id];
    if (!res || res.isClosed || job.verificationStatus === 'Expired' || job.verificationStatus === 'Cancelled') {
      continue;
    }

    const isDemo = job.verificationStatus === 'Sample / Demo Data';

    if (res.isClosingSoon && res.status !== 'not_eligible') {
      const appliedAlready =
        tracked?.stage === 'applied' ||
        tracked?.stage === 'admit_card' ||
        tracked?.stage === 'result';
      const id = `deadline-${job.id}`;
      if (!appliedAlready && !seenIds.has(id)) {
        seenIds.add(id);
        alerts.push({
          id,
          title: `${job.shortOrg} closes in ${res.daysLeft} day${res.daysLeft === 1 ? '' : 's'} (IST)`,
          message: `${job.title} accepts applications until ${formatIndianDate(job.applicationEndDate)}.${
            isDemo ? ' [Sample / Demo Data — confirm on official portal]' : ''
          }`,
          category: 'deadline',
          date: job.applicationEndDate,
          jobId: job.id,
          priority: res.daysLeft <= 7 ? 'high' : 'medium',
          isDemo,
        });
      }
    }

    if (res.status === 'eligible' && job.verificationStatus === 'Verified Official Notification') {
      const id = `match-${job.id}`;
      if (!seenIds.has(id)) {
        seenIds.add(id);
        alerts.push({
          id,
          title: `Verified match: ${job.shortOrg}`,
          message: `${job.title} matches your profile based on official criteria.`,
          category: 'match',
          date: job.publicationDate,
          jobId: job.id,
          priority: 'normal',
          isDemo: false,
        });
      }
    }
  }

  alerts.push({
    id: 'portal-scheduler-roadmap',
    title: 'Scheduled portal scanning not yet deployed',
    message:
      'Daily 6:00 PM IST automated scanning architecture is prepared in the backend scaffold. Cloud Run and Cloud Scheduler deployment is still required.',
    category: 'portal',
    date: getTodayIST(now),
    priority: 'normal',
    isDemo: false,
  });

  const priorityRank = { high: 0, medium: 1, normal: 2 };
  return alerts.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority]);
}
