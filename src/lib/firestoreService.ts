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
import { db, handleFirestoreError, OperationType } from './firebase';
import {
  createEmptyProfile,
  DEGREE_STREAMS,
  EDUCATION_LEVELS,
  EMPTY_QUALIFICATION,
  RECRUITMENT_CATEGORIES,
} from '../data/indianStates';
import { BLUEPRINT_CONSTRAINTS, sanitizeProfileForFirestore } from '../utils/validation';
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

const inFlightEnsureProfile = new Map<string, Promise<StudentProfile>>();

export async function ensureUserProfile(
  uid: string,
  fallbackName: string,
  fallbackEmail: string
): Promise<StudentProfile> {
  const existingPromise = inFlightEnsureProfile.get(uid);
  if (existingPromise) return existingPromise;

  const task = (async () => {
    const path = `users/${uid}`;
    const ref = doc(db, 'users', uid);

    // Step 1: Read first so existing profiles never trigger an unnecessary create/write check.
    // Retry once if the preview iframe's first Firestore long-poll handshake briefly reports offline.
    try {
      let existingSnap;
      try {
        existingSnap = await getDoc(ref);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message.toLowerCase() : String(firstErr).toLowerCase();
        const isTransient = msg.includes('client is offline') || msg.includes('unavailable') || msg.includes('timeout');
        if (!isTransient) throw firstErr;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        existingSnap = await getDoc(ref);
      }
      if (existingSnap.exists()) {
        return parseUserProfileData(existingSnap.data());
      }
    } catch (readError) {
      inFlightEnsureProfile.delete(uid);
      handleFirestoreError(readError, OperationType.GET, path);
    }

    // Step 2: Create directly with setDoc (guarded by allow create + inFlightEnsureProfile map)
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
      // Fallback read in case another tab/window created the document concurrently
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
    } finally {
      inFlightEnsureProfile.delete(uid);
    }
  })();

  inFlightEnsureProfile.set(uid, task);
  return task;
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
  uid: string
): Promise<Record<string, JobTrackingRecord>> {
  const path = `users/${uid}/trackedJobs`;
  try {
    const q = query(
      collection(db, 'users', uid, 'trackedJobs'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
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

export async function fetchNotificationStates(uid: string): Promise<Record<string, boolean>> {
  const path = `users/${uid}/notificationStates`;
  try {
    const q = query(
      collection(db, 'users', uid, 'notificationStates'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const snap = await getDocs(q);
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
 * Reads published official notifications from Firestore `/jobs` if populated by the backend scheduler.
 * Safely returns an empty array if the collection is not yet populated.
 */
export async function fetchPublishedJobs(): Promise<JobNotification[]> {
  try {
    const q = query(
      collection(db, 'jobs'),
      where('isPublished', '==', true),
      limit(50)
    );
    const snap = await getDocs(q);
    const list: JobNotification[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as Partial<JobNotification>;
      if (data.title && data.organization && data.recruitmentCategory) {
        list.push({
          ...(data as JobNotification),
          id: docSnap.id,
        });
      }
    });
    return list;
  } catch {
    return [];
  }
}
