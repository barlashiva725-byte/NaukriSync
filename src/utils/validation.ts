import type {
  Category,
  CurrentEducationStatus,
  DegreeStream,
  EducationLevel,
  EducationQualificationEntry,
  Gender,
  Nationality,
  RecruitmentCategory,
  StudentProfile,
} from '../types';
import {
  DEGREE_STREAMS,
  EDUCATION_LEVELS,
  INDIAN_STATES,
  RECRUITMENT_CATEGORIES,
} from '../data/indianStates';

export const BLUEPRINT_CONSTRAINTS = {
  idPattern: /^[a-zA-Z0-9_\-]+$/,
  datePattern: /^\d{4}-\d{2}-\d{2}$/,
  emailPattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  urlPattern: /^https?:\/\/.+/i,
  fullNameMin: 2,
  fullNameMax: 100,
  emailMin: 5,
  emailMax: 160,
  phoneMax: 24,
  domicileMax: 60,
  districtMax: 80,
  addressMax: 400,
  courseNameMax: 100,
  branchMax: 120,
  institutionMax: 160,
  passingYearMax: 10,
  skillFieldMax: 500,
  textAreaMax: 2000,
  resumeFileNameMax: 200,
  resumeUrlMax: 500,
  notesMax: 1500,
  maxPreferredCategories: 23,
} as const;

export interface ValidationErrors {
  [field: string]: string;
}

export function validateLoginForm(email: string, password: string): ValidationErrors {
  const errors: ValidationErrors = {};
  const trimmedEmail = email.trim();

  if (!trimmedEmail) {
    errors.email = 'Email address is required.';
  } else if (
    trimmedEmail.length < BLUEPRINT_CONSTRAINTS.emailMin ||
    trimmedEmail.length > BLUEPRINT_CONSTRAINTS.emailMax ||
    !BLUEPRINT_CONSTRAINTS.emailPattern.test(trimmedEmail)
  ) {
    errors.email = 'Enter a valid email address.';
  }

  if (!password) {
    errors.password = 'Password is required.';
  } else if (password.length < 6) {
    errors.password = 'Password must be at least 6 characters.';
  }

  return errors;
}

export function validateRegistrationForm(input: {
  fullName: string;
  email: string;
  password: string;
  confirmPassword: string;
  acceptedTerms: boolean;
}): ValidationErrors {
  const errors: ValidationErrors = {};
  const name = input.fullName.trim();
  const email = input.email.trim();

  if (!name) {
    errors.fullName = 'Full name is required.';
  } else if (name.length < BLUEPRINT_CONSTRAINTS.fullNameMin) {
    errors.fullName = 'Enter at least 2 characters for your full name.';
  } else if (name.length > BLUEPRINT_CONSTRAINTS.fullNameMax) {
    errors.fullName = 'Full name must be 100 characters or fewer.';
  }

  if (!email) {
    errors.email = 'Email address is required.';
  } else if (
    email.length < BLUEPRINT_CONSTRAINTS.emailMin ||
    email.length > BLUEPRINT_CONSTRAINTS.emailMax ||
    !BLUEPRINT_CONSTRAINTS.emailPattern.test(email)
  ) {
    errors.email = 'Enter a valid email address.';
  }

  if (!input.password) {
    errors.password = 'Create a password for your account.';
  } else if (input.password.length < 8) {
    errors.password = 'Password must be at least 8 characters long.';
  } else if (!/[A-Za-z]/.test(input.password) || !/\d/.test(input.password)) {
    errors.password = 'Include at least one letter and one number.';
  }

  if (!input.confirmPassword) {
    errors.confirmPassword = 'Confirm your password.';
  } else if (input.password !== input.confirmPassword) {
    errors.confirmPassword = 'Passwords do not match.';
  }

  if (!input.acceptedTerms) {
    errors.acceptedTerms =
      'Please confirm you understand eligibility rules must be verified on official notices.';
  }

  return errors;
}

export function validateForgotPasswordEmail(email: string): string | null {
  const trimmed = email.trim();
  if (!trimmed) return 'Enter your account email to receive a reset link.';
  if (!BLUEPRINT_CONSTRAINTS.emailPattern.test(trimmed)) return 'Enter a valid email address.';
  return null;
}

function sanitizeQualEntry(entry?: Partial<EducationQualificationEntry>): EducationQualificationEntry {
  return {
    passed: Boolean(entry?.passed),
    year: String(entry?.year ?? '').trim().slice(0, 10),
    boardOrUniversity: String(entry?.boardOrUniversity ?? '').trim().slice(0, 160),
    percentage: String(entry?.percentage ?? '').trim().slice(0, 12),
  };
}

export function sanitizeProfileForFirestore(
  profile: StudentProfile,
  ownerId: string
): Omit<StudentProfile, 'updatedAt'> & { ownerId: string } {
  const safeName = profile.fullName.trim().slice(0, BLUEPRINT_CONSTRAINTS.fullNameMax);
  const safeEmail = profile.email.trim().slice(0, BLUEPRINT_CONSTRAINTS.emailMax);
  const safePhone = profile.phone.trim().slice(0, BLUEPRINT_CONSTRAINTS.phoneMax);
  const safeDob =
    profile.dateOfBirth === '' || BLUEPRINT_CONSTRAINTS.datePattern.test(profile.dateOfBirth)
      ? profile.dateOfBirth
      : '';
  const safeDomicile =
    profile.domicileState === '' || INDIAN_STATES.includes(profile.domicileState)
      ? profile.domicileState
      : profile.domicileState.slice(0, BLUEPRINT_CONSTRAINTS.domicileMax);

  const safeGender: Gender = (['', 'Male', 'Female', 'Other'] as Gender[]).includes(profile.gender)
    ? profile.gender
    : '';
  const safeNationality: Nationality = (
    ['', 'Indian', 'Nepal/Bhutan', 'Tibetan Refugee', 'Other'] as Nationality[]
  ).includes(profile.nationality)
    ? profile.nationality
    : '';
  const safeCategory: Category = (
    ['', 'General', 'EWS', 'OBC-NCL', 'SC', 'ST'] as Category[]
  ).includes(profile.category)
    ? profile.category
    : '';
  const safeEdu: EducationLevel =
    profile.educationLevel === '' || EDUCATION_LEVELS.includes(profile.educationLevel)
      ? profile.educationLevel
      : '';
  const safeStream: DegreeStream =
    profile.stream === '' || DEGREE_STREAMS.includes(profile.stream) ? profile.stream : '';
  const safeStatus: CurrentEducationStatus = (
    ['', 'Studying', 'Completed'] as CurrentEducationStatus[]
  ).includes(profile.currentEducationStatus)
    ? profile.currentEducationStatus
    : '';

  const safeCategories = (profile.preferredCategories ?? [])
    .filter((s): s is RecruitmentCategory => RECRUITMENT_CATEGORIES.includes(s))
    .slice(0, BLUEPRINT_CONSTRAINTS.maxPreferredCategories);

  const safePct =
    profile.percentage === null ||
    profile.percentage === undefined ||
    Number.isNaN(Number(profile.percentage))
      ? null
      : Math.min(100, Math.max(0, Number(profile.percentage)));

  const safeExp =
    profile.experienceYears === null ||
    profile.experienceYears === undefined ||
    Number.isNaN(Number(profile.experienceYears))
      ? null
      : Math.min(50, Math.max(0, Number(profile.experienceYears)));

  return {
    ownerId,
    fullName: safeName,
    email: safeEmail,
    phone: safePhone,
    dateOfBirth: safeDob,
    gender: safeGender,
    nationality: safeNationality,
    category: safeCategory,
    domicileState: safeDomicile,
    district: (profile.district ?? '').trim().slice(0, BLUEPRINT_CONSTRAINTS.districtMax),
    address: (profile.address ?? '').trim().slice(0, BLUEPRINT_CONSTRAINTS.addressMax),
    isPwBD: Boolean(profile.isPwBD),
    isExServicemen: Boolean(profile.isExServicemen),
    isCentralGovtEmployee: Boolean(profile.isCentralGovtEmployee),
    hasDrivingLicense: Boolean(profile.hasDrivingLicense),
    preferredCategories: safeCategories,
    upscAttemptsUsed: Math.min(20, Math.max(0, Math.floor(Number(profile.upscAttemptsUsed) || 0))),
    educationLevel: safeEdu,
    stream: safeStream,
    percentage: safePct,
    isFinalYear: Boolean(profile.isFinalYear),
    courseName: (profile.courseName ?? '').trim().slice(0, BLUEPRINT_CONSTRAINTS.courseNameMax),
    branchSpecialization: (profile.branchSpecialization ?? '')
      .trim()
      .slice(0, BLUEPRINT_CONSTRAINTS.branchMax),
    institutionName: (profile.institutionName ?? '')
      .trim()
      .slice(0, BLUEPRINT_CONSTRAINTS.institutionMax),
    passingYear: (profile.passingYear ?? '').trim().slice(0, BLUEPRINT_CONSTRAINTS.passingYearMax),
    currentEducationStatus: safeStatus,
    qualifications: {
      tenth: sanitizeQualEntry(profile.qualifications?.tenth),
      intermediate: sanitizeQualEntry(profile.qualifications?.intermediate),
      iti: sanitizeQualEntry(profile.qualifications?.iti),
      diploma: sanitizeQualEntry(profile.qualifications?.diploma),
      degree: sanitizeQualEntry(profile.qualifications?.degree),
      postgraduate: sanitizeQualEntry(profile.qualifications?.postgraduate),
    },
    skills: {
      programmingLanguages: (profile.skills?.programmingLanguages ?? '')
        .trim()
        .slice(0, BLUEPRINT_CONSTRAINTS.skillFieldMax),
      technicalSkills: (profile.skills?.technicalSkills ?? '')
        .trim()
        .slice(0, BLUEPRINT_CONSTRAINTS.skillFieldMax),
      computerSkills: (profile.skills?.computerSkills ?? '')
        .trim()
        .slice(0, BLUEPRINT_CONSTRAINTS.skillFieldMax),
      otherSkills: (profile.skills?.otherSkills ?? '')
        .trim()
        .slice(0, BLUEPRINT_CONSTRAINTS.skillFieldMax),
    },
    certifications: (profile.certifications ?? '')
      .trim()
      .slice(0, BLUEPRINT_CONSTRAINTS.textAreaMax),
    workExperience: (profile.workExperience ?? '')
      .trim()
      .slice(0, BLUEPRINT_CONSTRAINTS.textAreaMax),
    experienceYears: safeExp,
    resume: {
      fileName: (profile.resume?.fileName ?? '')
        .trim()
        .slice(0, BLUEPRINT_CONSTRAINTS.resumeFileNameMax),
      fileSizeBytes: Math.max(0, Math.min(20000000, Number(profile.resume?.fileSizeBytes) || 0)),
      fileType: (profile.resume?.fileType ?? '').trim().slice(0, 120),
      externalUrl: (profile.resume?.externalUrl ?? '')
        .trim()
        .slice(0, BLUEPRINT_CONSTRAINTS.resumeUrlMax),
      uploadedAt: (profile.resume?.uploadedAt ?? '').trim().slice(0, 40),
    },
  };
}

export function getPasswordStrength(password: string): {
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  colorClass: string;
} {
  if (!password) return { score: 0, label: '', colorClass: 'bg-slate-200' };
  let score = 0;
  if (password.length >= 8) score++;
  if (/[A-Z]/.test(password) && /[a-z]/.test(password)) score++;
  if (/\d/.test(password)) score++;
  if (/[^A-Za-z0-9]/.test(password) || password.length >= 12) score++;

  if (score <= 1) return { score: 1, label: 'Weak', colorClass: 'bg-red-600' };
  if (score === 2) return { score: 2, label: 'Fair', colorClass: 'bg-amber-600' };
  if (score === 3) return { score: 3, label: 'Good', colorClass: 'bg-blue-600' };
  return { score: 4, label: 'Strong', colorClass: 'bg-emerald-700' };
}

export function validateProfileForm(profile: StudentProfile): ValidationErrors {
  const errors: ValidationErrors = {};
  if (profile.fullName.trim().length > 0 && profile.fullName.trim().length < BLUEPRINT_CONSTRAINTS.fullNameMin) {
    errors.fullName = 'Full name must be at least 2 characters.';
  }
  if (profile.dateOfBirth) {
    if (!BLUEPRINT_CONSTRAINTS.datePattern.test(profile.dateOfBirth)) {
      errors.dateOfBirth = 'Select a valid date of birth.';
    } else {
      const dob = new Date(`${profile.dateOfBirth}T00:00:00`);
      const today = new Date();
      const age = (today.getTime() - dob.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
      if (Number.isNaN(dob.getTime()) || age < 14 || age > 65) {
        errors.dateOfBirth = 'Date of birth should correspond to age between 14 and 65 years.';
      }
    }
  }
  if (profile.phone && profile.phone.trim().length > 0 && profile.phone.trim().length < 10) {
    errors.phone = 'Enter a valid 10-digit mobile number.';
  }
  if (
    profile.percentage !== null &&
    (Number.isNaN(profile.percentage) || profile.percentage < 0 || profile.percentage > 100)
  ) {
    errors.percentage = 'Enter a percentage between 0 and 100.';
  }
  if (
    profile.experienceYears !== null &&
    (Number.isNaN(profile.experienceYears) ||
      profile.experienceYears < 0 ||
      profile.experienceYears > 50)
  ) {
    errors.experienceYears = 'Enter experience between 0 and 50 years.';
  }
  if (
    profile.resume?.externalUrl &&
    profile.resume.externalUrl.trim().length > 0 &&
    !BLUEPRINT_CONSTRAINTS.urlPattern.test(profile.resume.externalUrl.trim())
  ) {
    errors.resumeUrl = 'Resume link must start with https:// or http://';
  }
  return errors;
}

export interface ProfileCompletionSection {
  id: 'personal' | 'education' | 'skills' | 'certificates' | 'resume';
  label: string;
  completedCount: number;
  totalCount: number;
  percentage: number;
  missingItems: string[];
}

export function computeProfileCompletion(profile: StudentProfile): {
  overallPercentage: number;
  sections: ProfileCompletionSection[];
} {
  const personalChecks = [
    { ok: profile.fullName.trim().length >= 2, label: 'Full Name' },
    { ok: Boolean(profile.dateOfBirth), label: 'Date of Birth' },
    { ok: Boolean(profile.gender), label: 'Gender' },
    { ok: Boolean(profile.nationality), label: 'Nationality' },
    { ok: Boolean(profile.category), label: 'Category' },
    { ok: profile.phone.trim().length >= 10, label: 'Mobile Number' },
    { ok: Boolean(profile.domicileState), label: 'State' },
    { ok: profile.district.trim().length >= 2, label: 'District' },
    { ok: profile.address.trim().length >= 5, label: 'Address' },
  ];

  const eduChecks = [
    { ok: Boolean(profile.educationLevel), label: 'Highest Education Level' },
    { ok: Boolean(profile.stream), label: 'Academic Stream' },
    { ok: Boolean(profile.currentEducationStatus), label: 'Education Status' },
    {
      ok: Boolean(
        profile.qualifications.tenth.passed &&
          profile.qualifications.tenth.year &&
          profile.qualifications.tenth.boardOrUniversity
      ),
      label: '10th Qualification',
    },
    { ok: profile.courseName.trim().length >= 2, label: 'Course Name' },
    { ok: profile.branchSpecialization.trim().length >= 2, label: 'Branch / Specialization' },
    { ok: profile.institutionName.trim().length >= 2, label: 'Institution Name' },
    { ok: profile.passingYear.trim().length >= 4, label: 'Passing Year' },
    { ok: profile.percentage !== null && profile.percentage > 0, label: 'Aggregate Percentage' },
  ];

  const skillChecks = [
    { ok: profile.skills.programmingLanguages.trim().length > 0, label: 'Programming Languages' },
    { ok: profile.skills.technicalSkills.trim().length > 0, label: 'Technical Skills' },
    { ok: profile.skills.computerSkills.trim().length > 0, label: 'Computer Skills' },
    { ok: profile.skills.otherSkills.trim().length > 0, label: 'Other Skills' },
  ];

  const certChecks = [
    { ok: profile.certifications.trim().length > 0, label: 'Certifications' },
    {
      ok: profile.workExperience.trim().length > 0 || (profile.experienceYears !== null && profile.experienceYears >= 0),
      label: 'Work Experience',
    },
  ];

  const resumeChecks = [
    {
      ok: Boolean(profile.resume.fileName.trim() || profile.resume.externalUrl.trim()),
      label: 'Resume File or Link',
    },
  ];

  const buildSection = (
    id: ProfileCompletionSection['id'],
    label: string,
    items: { ok: boolean; label: string }[]
  ): ProfileCompletionSection => {
    const completedCount = items.filter((i) => i.ok).length;
    return {
      id,
      label,
      completedCount,
      totalCount: items.length,
      percentage: Math.round((completedCount / items.length) * 100),
      missingItems: items.filter((i) => !i.ok).map((i) => i.label),
    };
  };

  const sections = [
    buildSection('personal', 'Personal Details', personalChecks),
    buildSection('education', 'Education Details', eduChecks),
    buildSection('skills', 'Skills', skillChecks),
    buildSection('certificates', 'Certificates & Experience', certChecks),
    buildSection('resume', 'Resume', resumeChecks),
  ];

  const totalDone = sections.reduce((sum, s) => sum + s.completedCount, 0);
  const totalAll = sections.reduce((sum, s) => sum + s.totalCount, 0);
  const overallPercentage = totalAll > 0 ? Math.round((totalDone / totalAll) * 100) : 0;

  return { overallPercentage, sections };
}
