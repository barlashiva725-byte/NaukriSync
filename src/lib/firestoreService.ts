import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  db,
  extractFirebaseErrorCode,
  formatSafeFirestoreDiagnostic,
  handleFirestoreError,
  isAuthTokenNetworkError,
  isOfflineConnectionError,
  OperationType,
  retryFirestoreOperation,
} from './firebase';
import { createKeyedAbortableSingleFlight } from './firestoreConnection';
import {
  createEmptyProfile,
  DEGREE_STREAMS,
  EDUCATION_LEVELS,
  EMPTY_QUALIFICATION,
  RECRUITMENT_CATEGORIES,
} from '../data/indianStates';
import { BLUEPRINT_CONSTRAINTS, sanitizeProfileForFirestore } from '../utils/validation';
import {
  appendVerificationHistory,
  buildHistoryEntry,
  isVerifiedPublishedJob,
  sanitizeJobForFirestore,
  sanitizeSafeUrl,
} from '../utils/jobValidation';
import type {
  ApplicationStage,
  Category,
  CurrentEducationStatus,
  DegreeStream,
  EducationLevel,
  EducationQualificationEntry,
  Gender,
  JobNotification,
  JobTrackingRecord,
  JobVerificationHistoryEntry,
  Nationality,
  RecruitmentCategory,
  StudentProfile,
} from '../types';

function readQual(raw: unknown): EducationQualificationEntry {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_QUALIFICATION };
  const obj = raw as Record<string, unknown>;
  return {
    passed: Boolean(obj.passed),
    year: typeof obj.year === 'string' ? obj.year : '',
    boardOrUniversity: typeof obj.boardOrUniversity === 'string' ? obj.boardOrUniversity : '',
    percentage: typeof obj.percentage === 'string' ? obj.percentage : '',
  };
}

function mapLegacySectorToCategory(raw: string): RecruitmentCategory | null {
  const mapping: Record<string, RecruitmentCategory> = {
    'Civil Services': 'UPSC',
    SSC: 'SSC',
    Banking: 'Banking',
    Railways: 'Indian Railways',
    Defence: 'Defence Civilian Recruitment',
    'Research & PSU': 'Public Sector Undertakings',
    'State PSC': 'State Public Service Commissions',
    Teaching: 'Government Universities and Colleges',
  };
  if (RECRUITMENT_CATEGORIES.includes(raw as RecruitmentCategory)) {
    return raw as RecruitmentCategory;
  }
  return mapping[raw] ?? null;
}

function parseUserProfileData(data: Record<string, unknown>): StudentProfile {
  const base = createEmptyProfile(
    typeof data.fullName === 'string' ? data.fullName : '',
    typeof data.email === 'string' ? data.email : ''
  );

  const quals = (data.qualifications && typeof data.qualifications === 'object'
    ? data.qualifications
    : {}) as Record<string, unknown>;
  const skills = (data.skills && typeof data.skills === 'object'
    ? data.skills
    : {}) as Record<string, unknown>;
  const resume = (data.resume && typeof data.resume === 'object'
    ? data.resume
    : {}) as Record<string, unknown>;

  const rawUpdated = data.updatedAt as { toDate?: () => Date } | undefined;

  const rawGender = typeof data.gender === 'string' ? data.gender : '';
  const gender: Gender = (['', 'Male', 'Female', 'Other'] as string[]).includes(rawGender)
    ? (rawGender as Gender)
    : '';

  const rawNationality = typeof data.nationality === 'string' ? data.nationality : '';
  const nationality: Nationality = (
    ['', 'Indian', 'Nepal/Bhutan', 'Tibetan Refugee', 'Other'] as string[]
  ).includes(rawNationality)
    ? (rawNationality as Nationality)
    : '';

  const rawCategory = typeof data.category === 'string' ? data.category : '';
  const category: Category = (
    ['', 'General', 'EWS', 'OBC-NCL', 'SC', 'ST'] as string[]
  ).includes(rawCategory)
    ? (rawCategory as Category)
    : '';

  const rawEdu = typeof data.educationLevel === 'string' ? data.educationLevel : '';
  const educationLevel: EducationLevel =
    rawEdu === '' || (EDUCATION_LEVELS as string[]).includes(rawEdu)
      ? (rawEdu as EducationLevel)
      : '';

  const rawStream = typeof data.stream === 'string' ? data.stream : '';
  const stream: DegreeStream =
    rawStream === '' || (DEGREE_STREAMS as string[]).includes(rawStream)
      ? (rawStream as DegreeStream)
      : '';

  const rawStatus = typeof data.currentEducationStatus === 'string' ? data.currentEducationStatus : '';
  const currentEducationStatus: CurrentEducationStatus =
    rawStatus === 'Studying' || rawStatus === 'Completed' ? rawStatus : '';

  // Support migrating legacy preferredSectors cleanly on read
  let preferredCategories: RecruitmentCategory[] = [];
  if (Array.isArray(data.preferredCategories)) {
    preferredCategories = data.preferredCategories
      .map((item) => mapLegacySectorToCategory(String(item)))
      .filter((item): item is RecruitmentCategory => item !== null);
  } else if (Array.isArray(data.preferredSectors)) {
    preferredCategories = data.preferredSectors
      .map((item) => mapLegacySectorToCategory(String(item)))
      .filter((item): item is RecruitmentCategory => item !== null);
  }

  const rawPct = data.percentage;
  const percentage =
    rawPct === null || rawPct === undefined || rawPct === '' || Number.isNaN(Number(rawPct))
      ? null
      : Number(rawPct);

  const rawExp = data.experienceYears;
  const experienceYears =
    rawExp === null || rawExp === undefined || rawExp === '' || Number.isNaN(Number(rawExp))
      ? null
      : Number(rawExp);

  return {
    ...base,
    fullName: typeof data.fullName === 'string' ? data.fullName : '',
    email: typeof data.email === 'string' ? data.email : '',
    phone: typeof data.phone === 'string' ? data.phone : '',
    dateOfBirth: typeof data.dateOfBirth === 'string' ? data.dateOfBirth : '',
    gender,
    nationality,
    category,
    domicileState: typeof data.domicileState === 'string' ? data.domicileState : '',
    district: typeof data.district === 'string' ? data.district : '',
    address: typeof data.address === 'string' ? data.address : '',
    isPwBD: Boolean(data.isPwBD),
    isExServicemen: Boolean(data.isExServicemen),
    isCentralGovtEmployee: Boolean(data.isCentralGovtEmployee),
    hasDrivingLicense: Boolean(data.hasDrivingLicense),
    preferredCategories: Array.from(new Set(preferredCategories)),
    upscAttemptsUsed: Number(data.upscAttemptsUsed ?? 0),
    educationLevel,
    stream,
    percentage,
    isFinalYear: Boolean(data.isFinalYear),
    courseName: typeof data.courseName === 'string' ? data.courseName : '',
    branchSpecialization:
      typeof data.branchSpecialization === 'string' ? data.branchSpecialization : '',
    institutionName: typeof data.institutionName === 'string' ? data.institutionName : '',
    passingYear: typeof data.passingYear === 'string' ? data.passingYear : '',
    currentEducationStatus,
    qualifications: {
      tenth: readQual(quals.tenth),
      intermediate: readQual(quals.intermediate),
      iti: readQual(quals.iti),
      diploma: readQual(quals.diploma),
      degree: readQual(quals.degree),
      postgraduate: readQual(quals.postgraduate),
    },
    skills: {
      programmingLanguages:
        typeof skills.programmingLanguages === 'string' ? skills.programmingLanguages : '',
      technicalSkills: typeof skills.technicalSkills === 'string' ? skills.technicalSkills : '',
      computerSkills: typeof skills.computerSkills === 'string' ? skills.computerSkills : '',
      otherSkills: typeof skills.otherSkills === 'string' ? skills.otherSkills : '',
    },
    certifications: typeof data.certifications === 'string' ? data.certifications : '',
    workExperience: typeof data.workExperience === 'string' ? data.workExperience : '',
    experienceYears,
    resume: {
      fileName: typeof resume.fileName === 'string' ? resume.fileName : '',
      fileSizeBytes: Number(resume.fileSizeBytes ?? 0),
      fileType: typeof resume.fileType === 'string' ? resume.fileType : '',
      externalUrl: typeof resume.externalUrl === 'string' ? resume.externalUrl : '',
      uploadedAt: typeof resume.uploadedAt === 'string' ? resume.uploadedAt : '',
    },
    updatedAt:
      rawUpdated && typeof rawUpdated.toDate === 'function'
        ? rawUpdated.toDate().toISOString()
        : new Date().toISOString(),
  };
}

export async function fetchUserProfile(uid: string): Promise<StudentProfile | null> {
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (!snap.exists()) return null;
    return parseUserProfileData(snap.data());
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function createUserProfile(
  uid: string,
  profile: StudentProfile
): Promise<void> {
  const path = `users/${uid}`;
  const clean = sanitizeProfileForFirestore(profile, uid);
  const ref = doc(db, 'users', uid);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) {
        tx.set(ref, {
          ...clean,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

const runEnsureProfileSingleFlight = createKeyedAbortableSingleFlight<StudentProfile>();

function isTransientOfflineError(error: unknown): boolean {
  return isOfflineConnectionError(error);
}

async function retryOnTransientOffline<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  return retryFirestoreOperation(() => operation(), { signal });
}

export async function ensureUserProfile(
  uid: string,
  fallbackName: string,
  fallbackEmail: string,
  signal?: AbortSignal
): Promise<StudentProfile> {
  return runEnsureProfileSingleFlight(
    uid,
    async (sharedSignal) => {
      const path = `users/${uid}`;
      const ref = doc(db, 'users', uid);

      // Step 1: Read first so existing profiles never trigger an unnecessary create/write check.
      // Retry via the shared epoch-guarded controller (bounded, paused offline/hidden, cancellable
      // only when every concurrent waiter for this UID has aborted).
      try {
        const existingSnap = await retryOnTransientOffline(() => getDoc(ref), sharedSignal);
        if (existingSnap.exists()) {
          return parseUserProfileData(existingSnap.data());
        }
      } catch (readError) {
        if (sharedSignal.aborted) {
          throw readError;
        }
        if (isAuthTokenNetworkError(readError)) {
          const readCode = extractFirebaseErrorCode(readError) ?? 'auth/network-request-failed';
          console.warn(
            `${formatSafeFirestoreDiagnostic(`GET ${path}`, readError)}; user can retry sync once connected.`
          );
          throw Object.assign(
            new Error(
              `Fetching auth token failed during GET ${path} (code=${readCode}, auth/network-request-failed).`
            ),
            { code: readCode }
          );
        }
        if (isTransientOfflineError(readError)) {
          const readCode = extractFirebaseErrorCode(readError) ?? 'unavailable';
          const rawMsg =
            readError instanceof Error ? readError.message : String(readError ?? '');
          console.warn(
            `${formatSafeFirestoreDiagnostic(`GET ${path}`, readError)}; user can retry sync once connected.`
          );
          throw Object.assign(
            new Error(
              `Could not reach Cloud Firestore during GET ${path} [code=${readCode}]: ${rawMsg || 'The operation could not be completed'}`
            ),
            { code: readCode }
          );
        }
        handleFirestoreError(readError, OperationType.GET, path);
      }

      if (sharedSignal.aborted) {
        throw sharedSignal.reason instanceof Error
          ? sharedSignal.reason
          : new Error('Operation cancelled.');
      }

      // Step 2: Create directly with setDoc (deduplicated across concurrent callers via single-flight)
      const initial = createEmptyProfile(fallbackName, fallbackEmail);
      const clean = sanitizeProfileForFirestore(initial, uid);
      try {
        await setDoc(ref, {
          ...clean,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return initial;
      } catch (createError) {
        if (sharedSignal.aborted) {
          throw createError;
        }
        if (isAuthTokenNetworkError(createError)) {
          const createCode = extractFirebaseErrorCode(createError) ?? 'auth/network-request-failed';
          console.warn(
            `${formatSafeFirestoreDiagnostic(`CREATE ${path}`, createError)}; skipping fallback write until reconnected.`
          );
          throw Object.assign(
            new Error(
              `Fetching auth token failed during CREATE ${path} (code=${createCode}, auth/network-request-failed).`
            ),
            { code: createCode }
          );
        }
        if (isTransientOfflineError(createError)) {
          const createCode = extractFirebaseErrorCode(createError) ?? 'unavailable';
          const rawMsg =
            createError instanceof Error ? createError.message : String(createError ?? '');
          console.warn(
            `${formatSafeFirestoreDiagnostic(`CREATE ${path}`, createError)}; skipping fallback write until reconnected.`
          );
          throw Object.assign(
            new Error(
              `Could not reach Cloud Firestore during CREATE ${path} [code=${createCode}]: ${rawMsg || 'The operation could not be completed'}`
            ),
            { code: createCode }
          );
        }

        // Fallback read in case another tab/window created the document concurrently
        // (avoids immutable createdAt permission-denied errors on duplicate create).
        try {
          const retrySnap = await getDoc(ref);
          if (retrySnap.exists()) {
            return parseUserProfileData(retrySnap.data());
          }
        } catch {
          // Continue to minimal fallback below
        }

        // Fallback: attempt core required fields only (all optional fields default safely on read)
        try {
          await setDoc(ref, {
            ownerId: uid,
            fullName: clean.fullName,
            email: clean.email,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          const createCode =
            createError && typeof createError === 'object' && 'code' in createError
              ? String((createError as { code: unknown }).code)
              : 'unknown';
          console.warn(
            `Full profile create was rejected (${createCode}); initialized profile with core fields only.`
          );
          return initial;
        } catch (minimalError) {
          const rawMsg =
            minimalError instanceof Error ? minimalError.message : String(minimalError);
          const code =
            minimalError && typeof minimalError === 'object' && 'code' in minimalError
              ? String((minimalError as { code: unknown }).code)
              : 'unknown';
          handleFirestoreError(
            new Error(`[minimal_create_failed:${code}] ${rawMsg}`),
            OperationType.CREATE,
            path
          );
        }
      }
    },
    signal
  );
}

const ALLOWED_PROFILE_KEYS = new Set<string>([
  'ownerId',
  'fullName',
  'email',
  'phone',
  'dateOfBirth',
  'gender',
  'nationality',
  'category',
  'domicileState',
  'district',
  'address',
  'isPwBD',
  'isExServicemen',
  'isCentralGovtEmployee',
  'hasDrivingLicense',
  'preferredCategories',
  'upscAttemptsUsed',
  'educationLevel',
  'stream',
  'percentage',
  'isFinalYear',
  'courseName',
  'branchSpecialization',
  'institutionName',
  'passingYear',
  'currentEducationStatus',
  'qualifications',
  'skills',
  'certifications',
  'workExperience',
  'experienceYears',
  'resume',
  'createdAt',
  'updatedAt',
]);

function checkNonPiiProfileIssues(
  clean: ReturnType<typeof sanitizeProfileForFirestore>,
  existingData: Record<string, unknown>,
  uid: string
): string[] {
  const issues: string[] = [];
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) issues.push('uid');
  if (existingData.ownerId !== uid) issues.push('ownerIdMismatch');
  if (typeof clean.fullName !== 'string' || clean.fullName.length > 100) issues.push('fullName');
  if (typeof clean.email !== 'string' || clean.email.length > 160) issues.push('email');
  if (typeof clean.phone !== 'string' || clean.phone.length > 24) issues.push('phone');
  if (
    typeof clean.dateOfBirth !== 'string' ||
    (clean.dateOfBirth.length !== 0 && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(clean.dateOfBirth))
  ) {
    issues.push('dateOfBirth');
  }
  if (!['', 'Male', 'Female', 'Other'].includes(clean.gender)) issues.push('gender');
  if (!['', 'Indian', 'Nepal/Bhutan', 'Tibetan Refugee', 'Other'].includes(clean.nationality)) {
    issues.push('nationality');
  }
  if (!['', 'General', 'EWS', 'OBC-NCL', 'SC', 'ST'].includes(clean.category)) {
    issues.push('category');
  }
  if (clean.domicileState.length > 60) issues.push('domicileState');
  if (clean.district.length > 80) issues.push('district');
  if (clean.address.length > 400) issues.push('address');
  if (
    !Array.isArray(clean.preferredCategories) ||
    clean.preferredCategories.length > 23 ||
    clean.preferredCategories.some((c) => !RECRUITMENT_CATEGORIES.includes(c))
  ) {
    issues.push('preferredCategories');
  }
  if (
    typeof clean.upscAttemptsUsed !== 'number' ||
    !Number.isFinite(clean.upscAttemptsUsed) ||
    clean.upscAttemptsUsed < 0 ||
    clean.upscAttemptsUsed > 20
  ) {
    issues.push('upscAttemptsUsed');
  }
  if (clean.educationLevel !== '' && !EDUCATION_LEVELS.includes(clean.educationLevel)) {
    issues.push('educationLevel');
  }
  if (clean.stream !== '' && !DEGREE_STREAMS.includes(clean.stream)) issues.push('stream');
  if (
    clean.percentage !== null &&
    (typeof clean.percentage !== 'number' ||
      !Number.isFinite(clean.percentage) ||
      clean.percentage < 0 ||
      clean.percentage > 100)
  ) {
    issues.push('percentage');
  }
  if (clean.courseName.length > 100) issues.push('courseName');
  if (clean.branchSpecialization.length > 120) issues.push('branchSpecialization');
  if (clean.institutionName.length > 160) issues.push('institutionName');
  if (clean.passingYear.length > 10) issues.push('passingYear');
  if (!['', 'Studying', 'Completed'].includes(clean.currentEducationStatus)) {
    issues.push('currentEducationStatus');
  }
  const qualKeys = ['tenth', 'intermediate', 'iti', 'diploma', 'degree', 'postgraduate'] as const;
  for (const k of qualKeys) {
    const q = clean.qualifications[k];
    if (
      !q ||
      typeof q.passed !== 'boolean' ||
      typeof q.year !== 'string' ||
      q.year.length > 10 ||
      typeof q.boardOrUniversity !== 'string' ||
      q.boardOrUniversity.length > 160 ||
      typeof q.percentage !== 'string' ||
      q.percentage.length > 12
    ) {
      issues.push(`qual.${k}`);
    }
  }
  const skillKeys = ['programmingLanguages', 'technicalSkills', 'computerSkills', 'otherSkills'] as const;
  for (const k of skillKeys) {
    if (typeof clean.skills[k] !== 'string' || clean.skills[k].length > 500) {
      issues.push(`skills.${k}`);
    }
  }
  if (clean.certifications.length > 2000) issues.push('certifications');
  if (clean.workExperience.length > 2000) issues.push('workExperience');
  if (
    clean.experienceYears !== null &&
    (typeof clean.experienceYears !== 'number' ||
      !Number.isFinite(clean.experienceYears) ||
      clean.experienceYears < 0 ||
      clean.experienceYears > 50)
  ) {
    issues.push('experienceYears');
  }
  const r = clean.resume;
  if (
    !r ||
    r.fileName.length > 200 ||
    typeof r.fileSizeBytes !== 'number' ||
    !Number.isFinite(r.fileSizeBytes) ||
    r.fileSizeBytes < 0 ||
    r.fileSizeBytes > 20000000 ||
    r.fileType.length > 120 ||
    r.externalUrl.length > 500 ||
    r.uploadedAt.length > 40
  ) {
    issues.push('resume');
  }
  return issues;
}

export async function updateUserProfile(
  uid: string,
  profile: StudentProfile
): Promise<void> {
  const path = `users/${uid}`;
  const clean = sanitizeProfileForFirestore(profile, uid);
  const ref = doc(db, 'users', uid);

  let isCreate = false;
  let diag = '';
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      isCreate = true;
      await setDoc(ref, {
        ...clean,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return;
    }

    const existingData = snap.data();
    const rawCreatedAt = existingData.createdAt;
    const hasCreatedAt = 'createdAt' in existingData;
    const hasValidCreatedAt =
      rawCreatedAt !== null &&
      typeof rawCreatedAt === 'object' &&
      typeof (rawCreatedAt as { toDate?: unknown }).toDate === 'function';

    const { ownerId: _omitOwnerId, ...mutableFields } = clean;
    const updatePayload: Record<string, unknown> = {
      ...mutableFields,
      updatedAt: serverTimestamp(),
    };

    // Only repair createdAt if missing or not a valid Firestore Timestamp;
    // otherwise omit it so Firestore keeps the exact server timestamp untouched.
    if (!hasCreatedAt || !hasValidCreatedAt) {
      updatePayload.createdAt = serverTimestamp();
    }

    // Remove any deprecated/unknown legacy keys so strict hasOnly rules pass
    const deletedLegacyKeys: string[] = [];
    for (const key of Object.keys(existingData)) {
      if (!ALLOWED_PROFILE_KEYS.has(key)) {
        updatePayload[key] = deleteField();
        deletedLegacyKeys.push(key);
      }
    }

    const localIssues = checkNonPiiProfileIssues(clean, existingData, uid);
    const createdAtType =
      rawCreatedAt === null
        ? 'null'
        : hasValidCreatedAt
        ? 'timestamp'
        : typeof rawCreatedAt;
    const existingKeys = Object.keys(existingData).length;
    const updateKeys = Object.keys(updatePayload).length;

    diag = `ownerMatches=${existingData.ownerId === uid} existingKeys=${existingKeys} updateKeys=${updateKeys} createdAt=${createdAtType} deletedLegacy=${deletedLegacyKeys.join(',') || 'none'} localIssues=${localIssues.join(',') || 'none'} fromCache=${snap.metadata.fromCache}`;

    await updateDoc(ref, updatePayload);
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code: unknown }).code)
        : 'unknown';
    handleFirestoreError(
      new Error(
        `[profile_${isCreate ? 'create' : 'update'}_failed:${code}] ${rawMsg}${diag ? ` (${diag})` : ''}`
      ),
      isCreate ? OperationType.CREATE : OperationType.UPDATE,
      path
    );
  }
}

export async function fetchTrackedJobs(
  uid: string,
  signal?: AbortSignal
): Promise<Record<string, JobTrackingRecord>> {
  const path = `users/${uid}/trackedJobs`;
  try {
    const q = query(
      collection(db, 'users', uid, 'trackedJobs'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await retryOnTransientOffline(() => getDocs(q), signal);
    const map: Record<string, JobTrackingRecord> = {};
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      const rawUpdated = data.updatedAt as { toDate?: () => Date } | undefined;
      map[docSnap.id] = {
        jobId: typeof data.jobId === 'string' ? data.jobId : docSnap.id,
        jobTitle: typeof data.jobTitle === 'string' ? data.jobTitle : undefined,
        organization: typeof data.organization === 'string' ? data.organization : undefined,
        stage: (data.stage as ApplicationStage) ?? 'saved',
        reminderEnabled: Boolean(data.reminderEnabled),
        notes: typeof data.notes === 'string' ? data.notes : '',
        dateSaved: typeof data.dateSaved === 'string' ? data.dateSaved : undefined,
        applicationDeadline:
          typeof data.applicationDeadline === 'string' ? data.applicationDeadline : undefined,
        submissionDate: typeof data.submissionDate === 'string' ? data.submissionDate : undefined,
        updatedAt:
          rawUpdated && typeof rawUpdated.toDate === 'function'
            ? rawUpdated.toDate().toISOString()
            : new Date().toISOString(),
      };
    });
    return map;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveTrackedJob(
  uid: string,
  jobId: string,
  record: {
    stage: ApplicationStage;
    reminderEnabled: boolean;
    notes: string;
    jobTitle?: string;
    organization?: string;
    dateSaved?: string;
    applicationDeadline?: string;
    submissionDate?: string;
  },
  existsAlready: boolean
): Promise<void> {
  const safeJobId = jobId.replace(/[^a-zA-Z0-9_\-]/g, '-').slice(0, 100);
  const path = `users/${uid}/trackedJobs/${safeJobId}`;
  const safeNotes = record.notes.slice(0, BLUEPRINT_CONSTRAINTS.notesMax);

  const optionalMeta: Record<string, string> = {};
  if (record.jobTitle) optionalMeta.jobTitle = record.jobTitle.slice(0, 200);
  if (record.organization) optionalMeta.organization = record.organization.slice(0, 160);
  if (record.dateSaved) optionalMeta.dateSaved = record.dateSaved.slice(0, 40);
  if (record.applicationDeadline) {
    optionalMeta.applicationDeadline = record.applicationDeadline.slice(0, 40);
  }
  if (record.submissionDate !== undefined) {
    optionalMeta.submissionDate = record.submissionDate.slice(0, 40);
  }

  try {
    if (record.stage === 'none' && !record.notes.trim() && !record.reminderEnabled) {
      if (existsAlready) {
        await deleteDoc(doc(db, 'users', uid, 'trackedJobs', safeJobId));
      }
      return;
    }

    const docRef = doc(db, 'users', uid, 'trackedJobs', safeJobId);
    if (existsAlready) {
      await updateDoc(docRef, {
        ...optionalMeta,
        stage: record.stage,
        reminderEnabled: Boolean(record.reminderEnabled),
        notes: safeNotes,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(docRef, {
        ownerId: uid,
        jobId: safeJobId,
        ...optionalMeta,
        stage: record.stage,
        reminderEnabled: Boolean(record.reminderEnabled),
        notes: safeNotes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(
      error,
      existsAlready ? OperationType.UPDATE : OperationType.CREATE,
      path
    );
  }
}

export async function fetchNotificationStates(
  uid: string,
  signal?: AbortSignal
): Promise<Record<string, boolean>> {
  const path = `users/${uid}/notificationStates`;
  try {
    const q = query(
      collection(db, 'users', uid, 'notificationStates'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await retryOnTransientOffline(() => getDocs(q), signal);
    const map: Record<string, boolean> = {};
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      map[docSnap.id] = Boolean(data.read);
    });
    return map;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function setNotificationReadState(
  uid: string,
  notifId: string,
  read: boolean,
  existsAlready: boolean
): Promise<void> {
  const safeId = notifId.replace(/[^a-zA-Z0-9_\-]/g, '-').slice(0, 120);
  const path = `users/${uid}/notificationStates/${safeId}`;
  try {
    const docRef = doc(db, 'users', uid, 'notificationStates', safeId);
    if (existsAlready) {
      await updateDoc(docRef, {
        read: Boolean(read),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(docRef, {
        ownerId: uid,
        notifId: safeId,
        read: Boolean(read),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(
      error,
      existsAlready ? OperationType.UPDATE : OperationType.CREATE,
      path
    );
  }
}

/**
 * Normalizes a Firestore `/jobs/{jobId}` document into a safe, complete `JobNotification`.
 */
function parseJobRecord(id: string, raw: Record<string, unknown>): JobNotification | null {
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const organization = typeof raw.organization === 'string' ? raw.organization.trim() : '';
  const rawCategory = typeof raw.recruitmentCategory === 'string' ? raw.recruitmentCategory : '';
  if (!title || !organization || !rawCategory) return null;

  const recruitmentCategory: RecruitmentCategory = RECRUITMENT_CATEGORIES.includes(
    rawCategory as RecruitmentCategory
  )
    ? (rawCategory as RecruitmentCategory)
    : 'Other government departments';

  const rawLevel = typeof raw.level === 'string' ? raw.level : 'Central';
  const level: JobNotification['level'] =
    rawLevel === 'State' || rawLevel === 'District' ? rawLevel : 'Central';

  const rawMinEdu = typeof raw.minEducation === 'string' ? raw.minEducation : 'Graduate';
  const minEducation: Exclude<EducationLevel, ''> = EDUCATION_LEVELS.includes(
    rawMinEdu as Exclude<EducationLevel, ''>
  )
    ? (rawMinEdu as Exclude<EducationLevel, ''>)
    : 'Graduate';

  const allowedStreams: Exclude<DegreeStream, ''>[] = Array.isArray(raw.allowedStreams)
    ? raw.allowedStreams.filter((s): s is Exclude<DegreeStream, ''> =>
        DEGREE_STREAMS.includes(s as Exclude<DegreeStream, ''>)
      )
    : ['Any'];

  const rawRelax = (
    raw.ageRelaxations && typeof raw.ageRelaxations === 'object' ? raw.ageRelaxations : {}
  ) as Record<string, unknown>;

  const rawVs = typeof raw.verificationStatus === 'string' ? raw.verificationStatus : '';
  const verificationStatus: JobNotification['verificationStatus'] = (
    [
      'Sample / Demo Data',
      'Pending Verification',
      'Verified Official Notification',
      'Expired',
      'Cancelled',
    ] as JobNotification['verificationStatus'][]
  ).includes(rawVs as JobNotification['verificationStatus'])
    ? (rawVs as JobNotification['verificationStatus'])
    : 'Pending Verification';

  const rawRs = typeof raw.recruitmentStatus === 'string' ? raw.recruitmentStatus : '';
  const recruitmentStatus: JobNotification['recruitmentStatus'] = (
    ['Active', 'Upcoming', 'Closed', 'Cancelled'] as JobNotification['recruitmentStatus'][]
  ).includes(rawRs as JobNotification['recruitmentStatus'])
    ? (rawRs as JobNotification['recruitmentStatus'])
    : 'Upcoming';

  const numOrNull = (val: unknown): number | null => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  };

  const strList = (val: unknown): string[] =>
    Array.isArray(val) ? val.map((item) => String(item ?? '').trim()).filter(Boolean) : [];

  const rawCreated = raw.createdAt as { toDate?: () => Date } | string | undefined;
  const rawUpdated = raw.updatedAt as { toDate?: () => Date } | string | undefined;

  const toIso = (val: { toDate?: () => Date } | string | undefined): string => {
    if (!val) return '';
    if (typeof val === 'string') return val;
    if (typeof val.toDate === 'function') return val.toDate().toISOString();
    return '';
  };

  const history = Array.isArray(raw.verificationHistory)
    ? raw.verificationHistory
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
        .map((entry) => ({
          status: (typeof entry.status === 'string'
            ? entry.status
            : 'Pending Verification') as JobNotification['verificationStatus'],
          action: (typeof entry.action === 'string'
            ? entry.action
            : 'updated') as JobVerificationHistoryEntry['action'],
          note: typeof entry.note === 'string' ? entry.note : '',
          byUid: typeof entry.byUid === 'string' ? entry.byUid : '',
          byEmail: typeof entry.byEmail === 'string' ? entry.byEmail : '',
          at: typeof entry.at === 'string' ? entry.at : '',
        }))
    : [];

  return {
    id,
    title,
    department: typeof raw.department === 'string' ? raw.department : '',
    postName: typeof raw.postName === 'string' ? raw.postName : '',
    organization,
    shortOrg:
      typeof raw.shortOrg === 'string' && raw.shortOrg.trim()
        ? raw.shortOrg
        : organization.slice(0, 18),
    recruitmentCategory,
    advtNumber: typeof raw.advtNumber === 'string' ? raw.advtNumber : '',
    level,
    state: typeof raw.state === 'string' && raw.state.trim() ? raw.state : 'All India',
    district: typeof raw.district === 'string' ? raw.district : '',
    jobLocation:
      typeof raw.jobLocation === 'string' && raw.jobLocation.trim()
        ? raw.jobLocation
        : typeof raw.state === 'string' && raw.state.trim()
        ? raw.state
        : 'All India',
    eligibleStates:
      raw.eligibleStates === 'All India'
        ? 'All India'
        : Array.isArray(raw.eligibleStates)
        ? strList(raw.eligibleStates)
        : 'All India',
    domicileRuleSummary:
      typeof raw.domicileRuleSummary === 'string' ? raw.domicileRuleSummary : '',
    vacancies: numOrNull(raw.vacancies),
    payScale: typeof raw.payScale === 'string' ? raw.payScale : '',
    notificationDate: typeof raw.notificationDate === 'string' ? raw.notificationDate : '',
    publicationDate: typeof raw.publicationDate === 'string' ? raw.publicationDate : '',
    applicationStartDate:
      typeof raw.applicationStartDate === 'string' ? raw.applicationStartDate : '',
    applicationEndDate: typeof raw.applicationEndDate === 'string' ? raw.applicationEndDate : '',
    examDateLabel:
      typeof raw.examDateLabel === 'string' && raw.examDateLabel.trim()
        ? raw.examDateLabel
        : 'To be notified',
    ageCutoffDate: typeof raw.ageCutoffDate === 'string' ? raw.ageCutoffDate : '',
    educationCutoffDate:
      typeof raw.educationCutoffDate === 'string' ? raw.educationCutoffDate : '',
    minAge: numOrNull(raw.minAge),
    maxAgeGeneral: numOrNull(raw.maxAgeGeneral),
    ageRelaxations: {
      'OBC-NCL': Number(rawRelax['OBC-NCL'] ?? 0) || 0,
      SC: Number(rawRelax.SC ?? 0) || 0,
      ST: Number(rawRelax.ST ?? 0) || 0,
      EWS: Number(rawRelax.EWS ?? 0) || 0,
      PwBD: Number(rawRelax.PwBD ?? 0) || 0,
      ExServicemen: Number(rawRelax.ExServicemen ?? 0) || 0,
    },
    minEducation,
    allowedStreams: allowedStreams.length > 0 ? allowedStreams : ['Any'],
    courseAndBranchRequirements:
      typeof raw.courseAndBranchRequirements === 'string'
        ? raw.courseAndBranchRequirements
        : '',
    minPercentageGeneral: Number(raw.minPercentageGeneral ?? 0) || 0,
    minPercentageReserved: Number(raw.minPercentageReserved ?? 0) || 0,
    allowsFinalYear: Boolean(raw.allowsFinalYear),
    experienceRequiredYears: Number(raw.experienceRequiredYears ?? 0) || 0,
    experienceNote: typeof raw.experienceNote === 'string' ? raw.experienceNote : '',
    requiredSkills: strList(raw.requiredSkills),
    requiredDocuments: strList(raw.requiredDocuments),
    genderRestriction:
      raw.genderRestriction === 'Male Only' || raw.genderRestriction === 'Female Only'
        ? raw.genderRestriction
        : 'Any',
    feeGeneral: numOrNull(raw.feeGeneral),
    feeOBC: numOrNull(raw.feeOBC),
    feeEWS: numOrNull(raw.feeEWS),
    feeSCST: numOrNull(raw.feeSCST),
    feeFemaleExempt: Boolean(raw.feeFemaleExempt),
    feePwBDExempt: Boolean(raw.feePwBDExempt),
    maxAttemptsGeneral: numOrNull(raw.maxAttemptsGeneral) ?? undefined,
    maxAttemptsOBC: numOrNull(raw.maxAttemptsOBC) ?? undefined,
    selectionStages: strList(raw.selectionStages),
    physicalNote: typeof raw.physicalNote === 'string' ? raw.physicalNote : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    officialUrl: sanitizeSafeUrl(typeof raw.officialUrl === 'string' ? raw.officialUrl : ''),
    officialPdfUrl: sanitizeSafeUrl(
      typeof raw.officialPdfUrl === 'string' ? raw.officialPdfUrl : ''
    ),
    applicationUrl: sanitizeSafeUrl(
      typeof raw.applicationUrl === 'string' ? raw.applicationUrl : ''
    ),
    sourceId: typeof raw.sourceId === 'string' ? raw.sourceId : '',
    portalSourceName: typeof raw.portalSourceName === 'string' ? raw.portalSourceName : '',
    lastVerifiedDate: typeof raw.lastVerifiedDate === 'string' ? raw.lastVerifiedDate : '',
    verificationStatus,
    recruitmentStatus,
    isPublished: Boolean(raw.isPublished),
    verificationNotes: typeof raw.verificationNotes === 'string' ? raw.verificationNotes : '',
    verifiedByUid: typeof raw.verifiedByUid === 'string' ? raw.verifiedByUid : '',
    verifiedByEmail: typeof raw.verifiedByEmail === 'string' ? raw.verifiedByEmail : '',
    verificationHistory: history,
    createdByUid: typeof raw.createdByUid === 'string' ? raw.createdByUid : '',
    createdAt: toIso(rawCreated),
    updatedAt: toIso(rawUpdated),
  };
}

/**
 * Checks whether the signed-in user has an active record in `/admins/{uid}`.
 * Rules guarantee users can only read their own allowlist doc and never write to it.
 */
export async function checkIsAdminAllowlisted(
  uid: string,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    const snap = await retryOnTransientOffline(() => getDoc(doc(db, 'admins', uid)), signal);
    if (!snap.exists()) return false;
    return snap.data()?.active === true;
  } catch (error) {
    if (signal?.aborted) {
      return false;
    }
    if (isOfflineConnectionError(error) || isAuthTokenNetworkError(error)) {
      console.warn(
        `${formatSafeFirestoreDiagnostic(`GET admins/${uid}`, error)}; failing closed for admin check.`
      );
    }
    return false;
  }
}

/**
 * Reads published, genuinely verified official notifications from Firestore `/jobs`.
 * Propagates Firestore errors (offline/permission) so callers can distinguish connection
 * failures from a genuine empty result.
 *
 * Uses the single-field `where('isPublished', '==', true)` query to match Firestore Security
 * Rules without requiring a composite index, then filters strictly to
 * `isVerifiedPublishedJob(parsed)` (published + Verified Official Notification + official evidence).
 */
export async function fetchPublishedJobs(signal?: AbortSignal): Promise<JobNotification[]> {
  const path = 'jobs';
  try {
    const q = query(
      collection(db, 'jobs'),
      where('isPublished', '==', true),
      limit(100)
    );
    const snap = await retryOnTransientOffline(() => getDocs(q), signal);
    const list: JobNotification[] = [];
    snap.forEach((docSnap) => {
      const parsed = parseJobRecord(docSnap.id, docSnap.data());
      if (
        parsed &&
        parsed.isPublished === true &&
        parsed.verificationStatus === 'Verified Official Notification' &&
        isVerifiedPublishedJob(parsed)
      ) {
        list.push(parsed);
      }
    });
    return list;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

/**
 * Admin-only query listing all recruitment records (published and unpublished).
 * Must only be called when `isAdmin === true`; Firestore Rules enforce this server-side.
 */
export async function fetchAllJobsForAdmin(): Promise<JobNotification[]> {
  const path = 'jobs';
  try {
    const q = query(collection(db, 'jobs'), limit(200));
    const snap = await retryOnTransientOffline(() => getDocs(q));
    const list: JobNotification[] = [];
    snap.forEach((docSnap) => {
      const parsed = parseJobRecord(docSnap.id, docSnap.data());
      if (parsed) list.push(parsed);
    });
    return list;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function createAdminJob(
  job: JobNotification,
  actor: { uid: string; email: string },
  actionNote = 'Created notification record'
): Promise<JobNotification> {
  const safeId = job.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 100);
  const path = `jobs/${safeId}`;
  const isVerified = job.verificationStatus === 'Verified Official Notification';
  const entry = buildHistoryEntry(
    job.verificationStatus,
    isVerified ? 'verified' : 'created',
    actionNote,
    actor
  );
  const withHistory: JobNotification = {
    ...job,
    id: safeId,
    verificationHistory: appendVerificationHistory([], entry),
  };
  const payload = sanitizeJobForFirestore(withHistory, actor);
  try {
    await setDoc(doc(db, 'jobs', safeId), {
      ...payload,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return parseJobRecord(safeId, payload) ?? withHistory;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateAdminJob(
  job: JobNotification,
  existing: JobNotification,
  actor: { uid: string; email: string },
  action: JobVerificationHistoryEntry['action'] = 'updated',
  actionNote = 'Updated notification details'
): Promise<JobNotification> {
  const safeId = existing.id;
  const path = `jobs/${safeId}`;
  const entry = buildHistoryEntry(job.verificationStatus, action, actionNote, actor);
  const withHistory: JobNotification = {
    ...job,
    id: safeId,
    verificationHistory: appendVerificationHistory(existing.verificationHistory, entry),
  };
  const payload = sanitizeJobForFirestore(withHistory, actor, existing);
  try {
    const ref = doc(db, 'jobs', safeId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      throw new Error('Job record does not exist in Firestore.');
    }
    const existingData = snap.data();
    const rawCreatedAt = existingData.createdAt;
    const hasValidCreatedAt =
      rawCreatedAt !== null &&
      typeof rawCreatedAt === 'object' &&
      typeof (rawCreatedAt as { toDate?: unknown }).toDate === 'function';

    const updatePayload: Record<string, unknown> = {
      ...payload,
      updatedAt: serverTimestamp(),
    };
    if (!hasValidCreatedAt) {
      updatePayload.createdAt = serverTimestamp();
    }
    await updateDoc(ref, updatePayload);
    return parseJobRecord(safeId, payload) ?? withHistory;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteAdminJob(jobId: string): Promise<void> {
  const path = `jobs/${jobId}`;
  try {
    await deleteDoc(doc(db, 'jobs', jobId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
