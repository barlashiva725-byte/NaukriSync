export type Category = '' | 'General' | 'EWS' | 'OBC-NCL' | 'SC' | 'ST';

export type Gender = '' | 'Male' | 'Female' | 'Other';

export type Nationality = '' | 'Indian' | 'Nepal/Bhutan' | 'Tibetan Refugee' | 'Other';

export type EducationLevel =
  | ''
  | '10th'
  | '12th'
  | 'ITI'
  | 'Diploma'
  | 'Graduate'
  | 'Postgraduate'
  | 'Doctorate';

export type CurrentEducationStatus = '' | 'Studying' | 'Completed';

export type DegreeStream =
  | ''
  | 'Any'
  | 'Science'
  | 'Engineering'
  | 'Commerce'
  | 'Arts'
  | 'Law'
  | 'Medical'
  | 'Computer Applications'
  | 'Education'
  | 'ITI / Trade';

export type RecruitmentCategory =
  | 'Central Government'
  | 'State Government'
  | 'District Government Recruitment'
  | 'Indian Army'
  | 'Indian Navy'
  | 'Indian Air Force'
  | 'Indian Coast Guard'
  | 'Defence Civilian Recruitment'
  | 'Indian Railways'
  | 'Banking'
  | 'Public Sector Undertakings'
  | 'ISRO'
  | 'DRDO'
  | 'CSIR'
  | 'ICAR'
  | 'UPSC'
  | 'SSC'
  | 'State Public Service Commissions'
  | 'Police and Uniformed Services'
  | 'Government Universities and Colleges'
  | 'Government Hospitals and Health Departments'
  | 'Courts and Judicial Recruitment'
  | 'Other government departments';

export type DataVerificationStatus =
  | 'Verified Official Notification'
  | 'Pending Verification'
  | 'Sample / Demo Data'
  | 'Expired'
  | 'Cancelled';

export type ApplicationStage =
  | 'none'
  | 'saved'
  | 'preparing'
  | 'applied'
  | 'admit_card'
  | 'result';

export type EligibilityStatus =
  | 'eligible'
  | 'not_eligible'
  | 'manual_verification';

export type CheckOutcome = 'pass' | 'manual' | 'fail';

export interface EducationQualificationEntry {
  passed: boolean;
  year: string;
  boardOrUniversity: string;
  percentage: string;
}

export interface EducationQualificationsMap {
  tenth: EducationQualificationEntry;
  intermediate: EducationQualificationEntry;
  iti: EducationQualificationEntry;
  diploma: EducationQualificationEntry;
  degree: EducationQualificationEntry;
  postgraduate: EducationQualificationEntry;
}

export interface SkillsData {
  programmingLanguages: string;
  technicalSkills: string;
  computerSkills: string;
  otherSkills: string;
}

export interface ResumeMetadata {
  fileName: string;
  fileSizeBytes: number;
  fileType: string;
  externalUrl: string;
  uploadedAt: string;
}

export interface StudentProfile {
  // Personal Details — empty/unselected until the user provides them
  fullName: string;
  email: string;
  phone: string;
  dateOfBirth: string; // YYYY-MM-DD or ''
  gender: Gender;
  nationality: Nationality;
  category: Category;
  domicileState: string;
  district: string;
  address: string;

  // Reservation / Exam Eligibility flags
  isPwBD: boolean;
  isExServicemen: boolean;
  isCentralGovtEmployee: boolean;
  hasDrivingLicense: boolean;
  preferredCategories: RecruitmentCategory[];
  upscAttemptsUsed: number;

  // Educational Details
  educationLevel: EducationLevel;
  stream: DegreeStream;
  percentage: number | null;
  isFinalYear: boolean;
  courseName: string;
  branchSpecialization: string;
  institutionName: string;
  passingYear: string;
  currentEducationStatus: CurrentEducationStatus;
  qualifications: EducationQualificationsMap;

  // Skills
  skills: SkillsData;

  // Additional Details
  certifications: string;
  workExperience: string;
  experienceYears: number | null;
  resume: ResumeMetadata;

  updatedAt: string;
}

export interface JobVerificationHistoryEntry {
  status: DataVerificationStatus;
  action: 'created' | 'updated' | 'verified' | 'published' | 'unpublished' | 'expired' | 'cancelled' | 'flagged_pending';
  note: string;
  byUid: string;
  byEmail: string;
  at: string; // ISO timestamp
}

export interface JobNotification {
  id: string;
  title: string;
  department?: string;
  postName?: string;
  organization: string;
  shortOrg: string;
  recruitmentCategory: RecruitmentCategory;
  advtNumber: string;
  level: 'Central' | 'State' | 'District';
  state: string; // 'All India' or state/UT name
  district: string; // '' if state/central level
  jobLocation: string;
  eligibleStates: 'All India' | string[];
  domicileRuleSummary: string;
  vacancies: number | null; // null if not yet verified/specified
  payScale: string;
  notificationDate: string; // YYYY-MM-DD
  publicationDate: string; // YYYY-MM-DD
  applicationStartDate: string; // YYYY-MM-DD
  applicationEndDate: string; // YYYY-MM-DD
  examDateLabel: string;
  ageCutoffDate: string; // YYYY-MM-DD
  educationCutoffDate: string; // YYYY-MM-DD or ''
  minAge: number | null;
  maxAgeGeneral: number | null;
  ageRelaxations: {
    'OBC-NCL': number;
    SC: number;
    ST: number;
    EWS: number;
    PwBD: number;
    ExServicemen: number;
  };
  minEducation: Exclude<EducationLevel, ''>;
  allowedStreams: Exclude<DegreeStream, ''>[];
  courseAndBranchRequirements: string;
  minPercentageGeneral: number;
  minPercentageReserved: number;
  allowsFinalYear: boolean;
  experienceRequiredYears: number;
  experienceNote: string;
  requiredSkills: string[];
  requiredDocuments: string[];
  genderRestriction: 'Any' | 'Male Only' | 'Female Only';
  feeGeneral: number | null;
  feeOBC: number | null;
  feeEWS: number | null;
  feeSCST: number | null;
  feeFemaleExempt: boolean;
  feePwBDExempt: boolean;
  maxAttemptsGeneral?: number;
  maxAttemptsOBC?: number;
  selectionStages: string[];
  physicalNote?: string;
  summary: string;
  officialUrl: string;
  officialPdfUrl: string;
  applicationUrl: string;
  sourceId: string;
  portalSourceName: string;
  lastVerifiedDate: string; // YYYY-MM-DD
  verificationStatus: DataVerificationStatus;
  recruitmentStatus: 'Active' | 'Upcoming' | 'Closed' | 'Cancelled';
  isPublished?: boolean;
  verificationNotes?: string;
  verifiedByUid?: string;
  verifiedByEmail?: string;
  verificationHistory?: JobVerificationHistoryEntry[];
  createdByUid?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CriterionCheck {
  id: string;
  label: string;
  required: string;
  yours: string;
  outcome: CheckOutcome;
  note?: string;
}

export interface EligibilityResult {
  status: EligibilityStatus;
  statusLabel: string;
  headlineReason: string;
  matchedConditions: string[];
  failedConditions: string[];
  missingInformation: string[];
  officialReference: string;
  ageAtCutoffYears: number | null;
  ageAtCutoffMonths: number | null;
  ageAtCutoffDays: number | null;
  effectiveMaxAge: number | null;
  relaxationAppliedYears: number;
  relaxationReasons: string[];
  applicableFee: number | null;
  feeNote: string;
  daysLeft: number;
  isClosed: boolean;
  isClosingSoon: boolean;
  checks: CriterionCheck[];
}

export interface JobTrackingRecord {
  jobId?: string;
  jobTitle?: string;
  organization?: string;
  stage: ApplicationStage;
  reminderEnabled: boolean;
  notes: string;
  dateSaved?: string;
  applicationDeadline?: string;
  submissionDate?: string;
  updatedAt: string;
}

export interface OfficialRecruitmentSource {
  sourceId: string;
  organizationName: string;
  shortCode: string;
  recruitmentCategory: RecruitmentCategory;
  group:
    | 'Central Government'
    | 'State Government'
    | 'District Recruitment'
    | 'Defence'
    | 'Railways'
    | 'Banking'
    | 'PSUs'
    | 'Research Organizations'
    | 'Universities'
    | 'Courts'
    | 'Health & Education';
  state: string;
  district: string;
  officialWebsite: string;
  officialRecruitmentPage: string;
  collectionMethod: 'Official API' | 'RSS Feed' | 'Permitted HTML' | 'Manual PDF Review';
  active: boolean;
  lastCheckedAt: string;
  lastSuccessfulScanAt: string;
  verificationStatus: 'Verified Official Domain' | 'Pending Review';
  coverageNotes: string;
}

export type ActiveRoute =
  | 'dashboard'
  | 'tracker'
  | 'notifications'
  | 'sources'
  | 'profile'
  | 'job-detail'
  | 'admin';

export type ProfileTab =
  | 'overview'
  | 'personal'
  | 'education'
  | 'skills'
  | 'certificates'
  | 'resume';
