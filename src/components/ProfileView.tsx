import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  Award,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
  ExternalLink,
  FileText,
  GraduationCap,
  Save,
  Trash2,
  Upload,
  User,
  Wrench,
} from 'lucide-react';
import defaultAvatarImg from '../assets/images/student_avatar_default_1797851444108.jpg';
import {
  CATEGORIES,
  DEGREE_STREAMS,
  EDUCATION_LEVELS,
  INDIAN_STATES,
  RECRUITMENT_CATEGORIES,
  SAMPLE_PROFILE,
} from '../data/indianStates';
import type {
  EducationQualificationsMap,
  ProfileTab,
  RecruitmentCategory,
  StudentProfile,
} from '../types';
import { computeExactAge, formatIndianDate, getTodayIST } from '../utils/eligibility';
import {
  computeProfileCompletion,
  validateProfileForm,
  type ValidationErrors,
} from '../utils/validation';
import { Button, Modal, ProgressBar, inputBaseClasses } from './ui';

const QUALIFICATION_META: {
  key: keyof EducationQualificationsMap;
  title: string;
  requiredLabel: string;
  boardPlaceholder: string;
}[] = [
  {
    key: 'tenth',
    title: '10th Qualification (SSC / Matriculation)',
    requiredLabel: 'Recommended',
    boardPlaceholder: 'e.g. CBSE / Maharashtra State Board',
  },
  {
    key: 'intermediate',
    title: 'Intermediate / 12th (HSC / +2)',
    requiredLabel: 'Optional',
    boardPlaceholder: 'e.g. CBSE / State Intermediate Board',
  },
  {
    key: 'iti',
    title: 'ITI Qualification',
    requiredLabel: 'Optional',
    boardPlaceholder: 'e.g. NCVT / SCVT Trade Institute',
  },
  {
    key: 'diploma',
    title: 'Diploma Qualification',
    requiredLabel: 'Optional',
    boardPlaceholder: 'e.g. State Board of Technical Education',
  },
  {
    key: 'degree',
    title: 'Degree Qualification (UG)',
    requiredLabel: 'Optional',
    boardPlaceholder: 'e.g. University of Mumbai / Anna University',
  },
  {
    key: 'postgraduate',
    title: 'Postgraduate Qualification (PG)',
    requiredLabel: 'Optional',
    boardPlaceholder: 'e.g. IIT / Delhi University',
  },
];

const TABS: { id: ProfileTab; label: string; icon: typeof User }[] = [
  { id: 'overview', label: 'My Profile', icon: User },
  { id: 'personal', label: 'Personal Details', icon: User },
  { id: 'education', label: 'Education', icon: GraduationCap },
  { id: 'skills', label: 'Skills', icon: Wrench },
  { id: 'certificates', label: 'Certificates', icon: Award },
  { id: 'resume', label: 'Resume', icon: FileText },
];

interface ProfileViewProps {
  profile: StudentProfile;
  saving: boolean;
  onSaveProfile: (
    next: StudentProfile,
    successMessage?: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ProfileView({ profile, saving, onSaveProfile }: ProfileViewProps) {
  const [activeTab, setActiveTab] = useState<ProfileTab>('overview');
  const [draft, setDraft] = useState<StudentProfile>(profile);
  const [errors, setErrors] = useState<ValidationErrors>({});
  const [avatarError, setAvatarError] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [pendingSaveMessage, setPendingSaveMessage] = useState<string | undefined>(undefined);
  const [saveError, setSaveError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft(profile);
  }, [profile]);

  const completion = useMemo(() => computeProfileCompletion(draft), [draft]);

  const liveAge = useMemo(() => {
    if (!draft.dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(draft.dateOfBirth)) return null;
    return computeExactAge(draft.dateOfBirth, getTodayIST());
  }, [draft.dateOfBirth]);

  const hasUnsavedChanges = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(profile),
    [draft, profile]
  );

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedChanges]);

  const validateAndFocus = (): boolean => {
    const validation = validateProfileForm(draft);
    if (Object.keys(validation).length > 0) {
      setErrors(validation);
      if (validation.fullName || validation.dateOfBirth || validation.phone) {
        setActiveTab('personal');
      } else if (validation.percentage) {
        setActiveTab('education');
      } else if (validation.experienceYears) {
        setActiveTab('certificates');
      } else if (validation.resumeUrl) {
        setActiveTab('resume');
      }
      return false;
    }
    setErrors({});
    return true;
  };

  const handleSave = async (message?: string) => {
    if (saving || !validateAndFocus()) return;
    setSaveError(null);
    const outcome = await onSaveProfile(draft, message ?? 'Profile saved to Cloud Firestore.');
    if (outcome.ok) {
      setReviewOpen(false);
    } else {
      setSaveError(
        outcome.error || 'Could not save your profile right now. Your changes have been kept.'
      );
    }
  };

  const handleOpenReview = (message?: string) => {
    if (!validateAndFocus()) return;
    setSaveError(null);
    setPendingSaveMessage(message);
    setReviewOpen(true);
  };

  const handleApplySampleData = () => {
    setDraft((prev) => ({
      ...SAMPLE_PROFILE,
      fullName:
        prev.fullName.trim().length >= 2 && prev.fullName !== 'Student'
          ? prev.fullName
          : SAMPLE_PROFILE.fullName,
      email: prev.email || SAMPLE_PROFILE.email,
      updatedAt: new Date().toISOString(),
    }));
    setErrors({});
  };

  const toggleCategory = (category: RecruitmentCategory) => {
    setDraft((prev) => {
      const exists = prev.preferredCategories.includes(category);
      const next = exists
        ? prev.preferredCategories.filter((s) => s !== category)
        : [...prev.preferredCategories, category].slice(0, 23);
      return { ...prev, preferredCategories: next };
    });
  };

  const updateQualification = (
    key: keyof EducationQualificationsMap,
    patch: Partial<EducationQualificationsMap[keyof EducationQualificationsMap]>
  ) => {
    setDraft((prev) => ({
      ...prev,
      qualifications: {
        ...prev.qualifications,
        [key]: {
          ...prev.qualifications[key],
          ...patch,
        },
      },
    }));
  };

  const handleResumeFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 15 * 1024 * 1024) {
      setErrors((prev) => ({
        ...prev,
        resumeFile: 'Please select a file smaller than 15 MB.',
      }));
      return;
    }
    setErrors((prev) => ({ ...prev, resumeFile: '' }));
    setDraft((prev) => ({
      ...prev,
      resume: {
        ...prev.resume,
        fileName: file.name,
        fileSizeBytes: file.size,
        fileType: file.type || 'application/octet-stream',
        uploadedAt: new Date().toISOString(),
      },
    }));
  };

  const fieldCls = (hasErr?: boolean) =>
    `${inputBaseClasses} px-3.5 py-2.5 text-sm min-h-[42px] ${
      hasErr ? 'border-[#DC2626] dark:border-[#F87171]' : ''
    }`;

  const labelCls = 'block text-sm font-medium text-[#334155] dark:text-[#CBD5E1] mb-1.5';
  const cardCls =
    'bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl';
  const errorCls = 'text-xs text-[#B91C1C] dark:text-[#FCA5A5] mt-1';
  const hintCls = 'text-xs text-[#64748B] dark:text-[#94A3B8] mt-1';

  return (
    <div className="space-y-6 min-w-0 max-w-full overflow-x-hidden">
      {saveError && !reviewOpen && (
        <div
          role="alert"
          className="rounded-xl border border-[#FECACA] dark:border-[#991B1B]/60 bg-[#FEF2F2] dark:bg-[#7F1D1D]/25 px-4 py-3 text-sm text-[#991B1B] dark:text-[#FCA5A5] leading-relaxed"
        >
          <div className="font-semibold">Unable to save profile</div>
          <div className="text-xs mt-0.5">{saveError}</div>
        </div>
      )}
      {/* Header summary strip */}
      <div className={`${cardCls} p-6 max-w-full min-w-0 flex flex-col lg:flex-row lg:items-center justify-between gap-6`}>
        <div className="flex items-center gap-4 min-w-0">
          {!avatarError ? (
            <img
              src={defaultAvatarImg}
              alt={draft.fullName || 'Candidate avatar'}
              onError={() => setAvatarError(true)}
              className="w-16 h-16 rounded-full object-cover border border-[#E2E8F0] dark:border-[#334155] shrink-0"
            />
          ) : (
            <div className="w-16 h-16 rounded-full bg-[#EFF6FF] dark:bg-[#18253D] border border-[#BFDBFE] dark:border-[#475569] flex items-center justify-center font-display text-xl font-semibold text-[#142D4E] dark:text-[#E2E8F0] shrink-0">
              {(draft.fullName || 'S').slice(0, 1).toUpperCase()}
            </div>
          )}
          <div className="min-w-0">
            <h1 className="font-display text-2xl font-semibold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight truncate">
              {draft.fullName || 'Student Profile'}
            </h1>
            <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{draft.email}</span>
              {liveAge && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{liveAge.years} yrs</span>
                </>
              )}
              {draft.category && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{draft.category}</span>
                </>
              )}
              {draft.domicileState && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{draft.domicileState}</span>
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <div className="text-left sm:text-right mr-1">
            <div className="text-xs text-[#64748B] dark:text-[#94A3B8]">Profile completion</div>
            <div className="font-mono text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9] tabular-nums">
              {completion.overallPercentage}%
            </div>
          </div>
          {completion.overallPercentage < 50 && (
            <Button variant="secondary" size="sm" onClick={handleApplySampleData}>
              Fill sample student details
            </Button>
          )}
          <Button
            variant="secondary"
            size="md"
            onClick={() => handleOpenReview()}
            leftIcon={<ClipboardCheck className="w-4 h-4" />}
          >
            Review &amp; save
          </Button>
          <Button
            variant="primary"
            size="md"
            loading={saving}
            onClick={() => void handleSave()}
            leftIcon={<Save className="w-4 h-4" />}
          >
            {hasUnsavedChanges ? 'Save changes' : 'Saved'}
          </Button>
        </div>
      </div>

      {/* Unsaved changes reminder */}
      {hasUnsavedChanges && (
        <div
          role="status"
          className="rounded-xl border border-[#FDE68A] dark:border-[#92400E]/60 bg-[#FFFBEB] dark:bg-[#78350F]/20 px-4 py-2.5 text-xs sm:text-[13px] text-[#92400E] dark:text-[#FCD34D] flex flex-wrap items-center justify-between gap-2"
        >
          <span>You have unsaved profile edits. Review your summary or save to update eligibility matches.</span>
          <button
            type="button"
            onClick={() => handleOpenReview()}
            className="font-semibold underline hover:opacity-80 whitespace-nowrap"
          >
            Review changes
          </button>
        </div>
      )}

      {/* Section Navigation Tabs */}
      <div
        className="flex items-center gap-1 overflow-x-auto pb-1 border-b border-[#E2E8F0] dark:border-[#334155]"
        role="tablist"
        aria-label="Profile sections"
      >
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium whitespace-nowrap shrink-0 border-b-2 transition-colors min-h-[42px] ${
                isActive
                  ? 'border-[#2563EB] dark:border-[#60A5FA] text-[#2563EB] dark:text-[#60A5FA]'
                  : 'border-transparent text-[#64748B] dark:text-[#94A3B8] hover:text-[#142D4E] dark:hover:text-[#F1F5F9]'
              }`}
            >
              <Icon className="w-4 h-4" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      {activeTab === 'overview' && (
        <div className="grid lg:grid-cols-12 gap-6 items-start">
          {/* Profile Completion Status panel */}
          <div className={`lg:col-span-5 ${cardCls} p-6 space-y-5`}>
            <div>
              <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                Profile completion status
              </h2>
              <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
                You can save partially completed details anytime and return later.
              </p>
            </div>

            <ProgressBar
              value={completion.overallPercentage}
              label="Overall progress"
              tone={completion.overallPercentage === 100 ? 'success' : 'blue'}
            />

            <div className="divide-y divide-[#E2E8F0] dark:divide-[#334155]">
              {completion.sections.map((section) => {
                const targetTab: ProfileTab =
                  section.id === 'personal' ? 'personal' : section.id;
                return (
                  <button
                    key={section.id}
                    type="button"
                    onClick={() => setActiveTab(targetTab)}
                    className="w-full py-3 flex items-center justify-between gap-3 text-left hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] -mx-2 px-2 rounded-lg transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9] flex items-center gap-2">
                        {section.percentage === 100 && (
                          <CheckCircle2 className="w-4 h-4 text-[#15803D] dark:text-[#4ADE80] shrink-0" />
                        )}
                        <span>{section.label}</span>
                      </div>
                      <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5 truncate">
                        {section.missingItems.length === 0
                          ? 'All details completed'
                          : `Missing: ${section.missingItems.slice(0, 3).join(', ')}`}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-xs tabular-nums text-[#334155] dark:text-[#CBD5E1]">
                        {section.completedCount}/{section.totalCount}
                      </span>
                      <ChevronRight className="w-4 h-4 text-[#94A3B8]" />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Structured Profile Summary */}
          <div className={`lg:col-span-7 ${cardCls} divide-y divide-[#E2E8F0] dark:divide-[#334155]`}>
            <div className="p-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                  Personal details
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('personal')}
                  className="text-xs font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline"
                >
                  Edit
                </button>
              </div>
              <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-4 text-sm">
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Date of Birth</dt>
                  <dd className="text-[#0F172A] dark:text-[#F1F5F9] font-medium mt-0.5 tabular-nums">
                    {draft.dateOfBirth ? formatIndianDate(draft.dateOfBirth) : 'Not added yet'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Mobile Number</dt>
                  <dd className="text-[#0F172A] dark:text-[#F1F5F9] font-medium mt-0.5 tabular-nums">
                    {draft.phone || 'Not added yet'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Gender / Category</dt>
                  <dd className="text-[#0F172A] dark:text-[#F1F5F9] font-medium mt-0.5">
                    {draft.gender || 'Not provided'} · {draft.category || 'Not provided'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">State / District</dt>
                  <dd className="text-[#0F172A] dark:text-[#F1F5F9] font-medium mt-0.5">
                    {draft.domicileState || '—'}
                    {draft.district ? `, ${draft.district}` : ''}
                  </dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Address</dt>
                  <dd className="text-[#334155] dark:text-[#CBD5E1] mt-0.5">
                    {draft.address || 'Not added yet'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="p-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                  Education summary
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('education')}
                  className="text-xs font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline"
                >
                  Edit
                </button>
              </div>
              <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-4 text-sm">
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Highest Level &amp; Stream</dt>
                  <dd className="text-[#0F172A] dark:text-[#F1F5F9] font-medium mt-0.5">
                    {draft.educationLevel || 'Not provided'} · {draft.stream || 'Not provided'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Course &amp; Branch</dt>
                  <dd className="text-[#0F172A] dark:text-[#F1F5F9] font-medium mt-0.5">
                    {draft.courseName || 'Not provided'}
                    {draft.branchSpecialization ? ` — ${draft.branchSpecialization}` : ''}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Institution</dt>
                  <dd className="text-[#334155] dark:text-[#CBD5E1] mt-0.5">
                    {draft.institutionName || 'Not added yet'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Status / Year / Score</dt>
                  <dd className="text-[#0F172A] dark:text-[#F1F5F9] font-medium mt-0.5 tabular-nums">
                    {draft.currentEducationStatus || 'Not provided'}
                    {draft.passingYear ? ` · ${draft.passingYear}` : ''}
                    {draft.percentage !== null && draft.percentage > 0
                      ? ` · ${draft.percentage.toFixed(1)}%`
                      : ''}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="p-6">
              <div className="flex items-center justify-between mb-3">
                <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                  Skills &amp; Resume
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('skills')}
                  className="text-xs font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline"
                >
                  Edit
                </button>
              </div>
              <div className="space-y-2 text-sm text-[#334155] dark:text-[#CBD5E1]">
                <p>
                  <span className="text-[#64748B] dark:text-[#94A3B8]">Programming:</span>{' '}
                  {draft.skills.programmingLanguages || 'Not added'}
                </p>
                <p>
                  <span className="text-[#64748B] dark:text-[#94A3B8]">Technical:</span>{' '}
                  {draft.skills.technicalSkills || 'Not added'}
                </p>
                <p>
                  <span className="text-[#64748B] dark:text-[#94A3B8]">Computer:</span>{' '}
                  {draft.skills.computerSkills || 'Not added'}
                </p>
                <p>
                  <span className="text-[#64748B] dark:text-[#94A3B8]">Resume:</span>{' '}
                  {draft.resume.fileName || draft.resume.externalUrl || 'Not uploaded yet'}
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'personal' && (
        <div className={`${cardCls} p-6 sm:p-8 space-y-8`}>
          <div>
            <h2 className="font-display text-xl font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Personal Details &amp; Eligibility Settings
            </h2>
            <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
              These details are private to your account and directly drive age relaxation,
              domicile rules, and fee waiver calculations.
            </p>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
            <div>
              <label htmlFor="prof-name" className={labelCls}>
                Full Name <span className="text-[#B91C1C] dark:text-[#FCA5A5]">*</span>
              </label>
              <input
                id="prof-name"
                type="text"
                value={draft.fullName}
                onChange={(e) => setDraft({ ...draft, fullName: e.target.value })}
                aria-invalid={Boolean(errors.fullName)}
                className={fieldCls(Boolean(errors.fullName))}
              />
              {errors.fullName && <p role="alert" className={errorCls}>{errors.fullName}</p>}
            </div>

            <div>
              <label htmlFor="prof-dob" className={labelCls}>
                Date of Birth
              </label>
              <input
                id="prof-dob"
                type="date"
                value={draft.dateOfBirth}
                onChange={(e) => setDraft({ ...draft, dateOfBirth: e.target.value })}
                aria-invalid={Boolean(errors.dateOfBirth)}
                className={`${fieldCls(Boolean(errors.dateOfBirth))} tabular-nums`}
              />
              {liveAge && !errors.dateOfBirth && (
                <p className={`${hintCls} tabular-nums`}>
                  Current age: {liveAge.years}y {liveAge.months}m
                </p>
              )}
              {errors.dateOfBirth && <p role="alert" className={errorCls}>{errors.dateOfBirth}</p>}
            </div>

            <div>
              <label htmlFor="prof-gender" className={labelCls}>Gender</label>
              <select
                id="prof-gender"
                value={draft.gender}
                onChange={(e) =>
                  setDraft({ ...draft, gender: e.target.value as StudentProfile['gender'] })
                }
                className={fieldCls()}
              >
                <option value="">Select gender</option>
                <option value="Male">Male</option>
                <option value="Female">Female</option>
                <option value="Other">Other</option>
              </select>
            </div>

            <div>
              <label htmlFor="prof-phone" className={labelCls}>Mobile Number</label>
              <input
                id="prof-phone"
                type="tel"
                value={draft.phone}
                onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
                placeholder="+91 98XXXXXXXX"
                aria-invalid={Boolean(errors.phone)}
                className={`${fieldCls(Boolean(errors.phone))} tabular-nums`}
              />
              {errors.phone && <p role="alert" className={errorCls}>{errors.phone}</p>}
            </div>

            <div>
              <label htmlFor="prof-email" className={labelCls}>Email Address</label>
              <input
                id="prof-email"
                type="email"
                value={draft.email}
                readOnly
                disabled
                className={fieldCls()}
              />
            </div>

            <div>
              <label htmlFor="prof-nationality" className={labelCls}>Nationality</label>
              <select
                id="prof-nationality"
                value={draft.nationality}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    nationality: e.target.value as StudentProfile['nationality'],
                  })
                }
                className={fieldCls()}
              >
                <option value="">Select nationality</option>
                <option value="Indian">Indian</option>
                <option value="Nepal/Bhutan">Nepal / Bhutan</option>
                <option value="Tibetan Refugee">Tibetan Refugee</option>
                <option value="Other">Other</option>
              </select>
            </div>

            <div>
              <label htmlFor="prof-state" className={labelCls}>State (Domicile)</label>
              <select
                id="prof-state"
                value={draft.domicileState}
                onChange={(e) => setDraft({ ...draft, domicileState: e.target.value })}
                className={fieldCls()}
              >
                <option value="">Select state / UT</option>
                {INDIAN_STATES.map((state) => (
                  <option key={state} value={state}>
                    {state}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="prof-district" className={labelCls}>District</label>
              <input
                id="prof-district"
                type="text"
                value={draft.district}
                onChange={(e) => setDraft({ ...draft, district: e.target.value })}
                placeholder="e.g. Pune / Lucknow / Jaipur"
                className={fieldCls()}
              />
            </div>

            <div>
              <label htmlFor="prof-category" className={labelCls}>Category (Optional)</label>
              <select
                id="prof-category"
                value={draft.category}
                onChange={(e) =>
                  setDraft({ ...draft, category: e.target.value as StudentProfile['category'] })
                }
                className={fieldCls()}
              >
                <option value="">Select category</option>
                {CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-2 lg:col-span-3">
              <label htmlFor="prof-address" className={labelCls}>Address</label>
              <textarea
                id="prof-address"
                rows={2}
                value={draft.address}
                onChange={(e) => setDraft({ ...draft, address: e.target.value })}
                placeholder="House no., street / locality, city, PIN code"
                className={`${inputBaseClasses} px-3.5 py-2.5 text-sm`}
              />
            </div>
          </div>

          <div className="pt-6 border-t border-[#E2E8F0] dark:border-[#334155] grid md:grid-cols-2 gap-6">
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                Reservation &amp; relaxation flags
              </h3>
              <label className="flex items-center gap-2.5 text-sm text-[#334155] dark:text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.isPwBD}
                  onChange={(e) => setDraft({ ...draft, isPwBD: e.target.checked })}
                  className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                />
                Person with Benchmark Disability (PwBD)
              </label>
              <label className="flex items-center gap-2.5 text-sm text-[#334155] dark:text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.isExServicemen}
                  onChange={(e) => setDraft({ ...draft, isExServicemen: e.target.checked })}
                  className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                />
                Ex-Servicemen (ESM)
              </label>
              <label className="flex items-center gap-2.5 text-sm text-[#334155] dark:text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.isCentralGovtEmployee}
                  onChange={(e) =>
                    setDraft({ ...draft, isCentralGovtEmployee: e.target.checked })
                  }
                  className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                />
                Central Government Civilian Employee
              </label>
              <label className="flex items-center gap-2.5 text-sm text-[#334155] dark:text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.hasDrivingLicense}
                  onChange={(e) =>
                    setDraft({ ...draft, hasDrivingLicense: e.target.checked })
                  }
                  className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                />
                Valid Driving License
              </label>
              <div className="pt-2 max-w-[200px]">
                <label
                  htmlFor="prof-upsc"
                  className="block text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1"
                >
                  UPSC CSE Attempts Used
                </label>
                <input
                  id="prof-upsc"
                  type="number"
                  min={0}
                  max={20}
                  value={draft.upscAttemptsUsed}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      upscAttemptsUsed: Math.max(0, Math.min(20, Number(e.target.value) || 0)),
                    })
                  }
                  className={`${fieldCls()} tabular-nums`}
                />
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                Preferred recruitment categories ({draft.preferredCategories.length})
              </h3>
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                Optional preferences across all 23 government recruitment categories.
              </p>
              <div className="flex flex-wrap gap-2 max-h-56 overflow-y-auto pr-1">
                {RECRUITMENT_CATEGORIES.map((category) => {
                  const selected = draft.preferredCategories.includes(category);
                  return (
                    <button
                      key={category}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => toggleCategory(category)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors min-h-[34px] ${
                        selected
                          ? 'bg-[#2563EB] text-white border-[#2563EB] dark:bg-[#2563EB] dark:border-[#3B82F6]'
                          : 'bg-white dark:bg-[#111B2E] text-[#334155] dark:text-[#CBD5E1] border-[#CBD5E1] dark:border-[#475569] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B]'
                      }`}
                    >
                      {category}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="pt-4 flex flex-wrap justify-end gap-3">
            <Button
              variant="secondary"
              onClick={() => handleOpenReview('Personal details saved to Cloud Firestore.')}
            >
              Review before save
            </Button>
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void handleSave('Personal details saved to Cloud Firestore.')}
              leftIcon={<Save className="w-4 h-4" />}
            >
              Save personal details
            </Button>
          </div>
        </div>
      )}

      {activeTab === 'education' && (
        <div className="space-y-6">
          <div className={`${cardCls} p-6 sm:p-8 space-y-5`}>
            <div>
              <h2 className="font-display text-xl font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                Current / Highest Education Details
              </h2>
              <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
                Used to compute exact eligibility against SSC, UPSC, Banking, Railway, and PSU notifications.
              </p>
            </div>

            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
              <div>
                <label htmlFor="edu-level" className={labelCls}>Highest Qualification</label>
                <select
                  id="edu-level"
                  value={draft.educationLevel}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      educationLevel: e.target.value as StudentProfile['educationLevel'],
                    })
                  }
                  className={fieldCls()}
                >
                  <option value="">Select qualification</option>
                  {EDUCATION_LEVELS.map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {lvl}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="edu-stream" className={labelCls}>Degree Stream / Trade Group</label>
                <select
                  id="edu-stream"
                  value={draft.stream}
                  onChange={(e) =>
                    setDraft({ ...draft, stream: e.target.value as StudentProfile['stream'] })
                  }
                  className={fieldCls()}
                >
                  <option value="">Select stream</option>
                  {DEGREE_STREAMS.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="edu-pct" className={labelCls}>Aggregate Percentage (%)</label>
                <input
                  id="edu-pct"
                  type="number"
                  step="0.1"
                  min={0}
                  max={100}
                  value={draft.percentage === null ? '' : draft.percentage}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      percentage: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  placeholder="Leave blank if not applicable"
                  aria-invalid={Boolean(errors.percentage)}
                  className={`${fieldCls(Boolean(errors.percentage))} tabular-nums`}
                />
                {errors.percentage && <p role="alert" className={errorCls}>{errors.percentage}</p>}
              </div>

              <div>
                <label htmlFor="edu-course" className={labelCls}>Course Name</label>
                <input
                  id="edu-course"
                  type="text"
                  value={draft.courseName}
                  onChange={(e) => setDraft({ ...draft, courseName: e.target.value })}
                  placeholder="e.g. B.Tech / B.Sc / B.A / B.Com"
                  className={fieldCls()}
                />
              </div>

              <div>
                <label htmlFor="edu-branch" className={labelCls}>Branch / Specialization</label>
                <input
                  id="edu-branch"
                  type="text"
                  value={draft.branchSpecialization}
                  onChange={(e) => setDraft({ ...draft, branchSpecialization: e.target.value })}
                  placeholder="e.g. Computer Science / Economics"
                  className={fieldCls()}
                />
              </div>

              <div>
                <label htmlFor="edu-year" className={labelCls}>Passing Year</label>
                <input
                  id="edu-year"
                  type="text"
                  value={draft.passingYear}
                  onChange={(e) => setDraft({ ...draft, passingYear: e.target.value })}
                  placeholder="e.g. 2026"
                  className={`${fieldCls()} tabular-nums`}
                />
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="edu-inst" className={labelCls}>Institution / University Name</label>
                <input
                  id="edu-inst"
                  type="text"
                  value={draft.institutionName}
                  onChange={(e) => setDraft({ ...draft, institutionName: e.target.value })}
                  placeholder="e.g. Savitribai Phule Pune University"
                  className={fieldCls()}
                />
              </div>

              <div>
                <label htmlFor="edu-status" className={labelCls}>Current Education Status</label>
                <select
                  id="edu-status"
                  value={draft.currentEducationStatus}
                  onChange={(e) => {
                    const status = e.target.value as StudentProfile['currentEducationStatus'];
                    setDraft({
                      ...draft,
                      currentEducationStatus: status,
                      isFinalYear: status === 'Studying' ? draft.isFinalYear : false,
                    });
                  }}
                  className={fieldCls()}
                >
                  <option value="">Select status</option>
                  <option value="Studying">Studying</option>
                  <option value="Completed">Completed</option>
                </select>
              </div>
            </div>

            {draft.currentEducationStatus === 'Studying' && (
              <label className="flex items-center gap-2.5 text-sm text-[#334155] dark:text-[#CBD5E1] cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={draft.isFinalYear}
                  onChange={(e) => setDraft({ ...draft, isFinalYear: e.target.checked })}
                  className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                />
                I am currently in the final year of this qualification
              </label>
            )}
          </div>

          <div className={`${cardCls} divide-y divide-[#E2E8F0] dark:divide-[#334155]`}>
            <div className="p-6">
              <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                Academic Qualifications Record
              </h2>
              <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
                Add your 10th qualification and any additional completed certificates or degrees.
              </p>
            </div>

            {QUALIFICATION_META.map((item) => {
              const entry = draft.qualifications[item.key];
              return (
                <div key={item.key} className="p-6 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={entry.passed}
                        onChange={(e) =>
                          updateQualification(item.key, { passed: e.target.checked })
                        }
                        className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                      />
                      <span className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                        {item.title}
                      </span>
                    </label>
                    <span className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                      {item.requiredLabel}
                    </span>
                  </div>

                  {entry.passed && (
                    <div className="grid sm:grid-cols-3 gap-4 sm:pl-6">
                      <div>
                        <label className="block text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1">
                          Passing Year
                        </label>
                        <input
                          type="text"
                          value={entry.year}
                          onChange={(e) => updateQualification(item.key, { year: e.target.value })}
                          placeholder="e.g. 2020"
                          className={`${fieldCls()} tabular-nums`}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1">
                          Board / University
                        </label>
                        <input
                          type="text"
                          value={entry.boardOrUniversity}
                          onChange={(e) =>
                            updateQualification(item.key, {
                              boardOrUniversity: e.target.value,
                            })
                          }
                          placeholder={item.boardPlaceholder}
                          className={fieldCls()}
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1">
                          Percentage / CGPA
                        </label>
                        <input
                          type="text"
                          value={entry.percentage}
                          onChange={(e) =>
                            updateQualification(item.key, { percentage: e.target.value })
                          }
                          placeholder="e.g. 84.5%"
                          className={`${fieldCls()} tabular-nums`}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            <div className="p-6 flex flex-wrap justify-end gap-3">
              <Button
                variant="secondary"
                onClick={() => handleOpenReview('Education details saved to Cloud Firestore.')}
              >
                Review before save
              </Button>
              <Button
                variant="primary"
                loading={saving}
                onClick={() => void handleSave('Education details saved to Cloud Firestore.')}
                leftIcon={<Save className="w-4 h-4" />}
              >
                Save education details
              </Button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'skills' && (
        <div className={`${cardCls} p-6 sm:p-8 space-y-6`}>
          <div>
            <h2 className="font-display text-xl font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Skills
            </h2>
            <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
              Separate multiple skills with commas (for example: Python, SQL, MS Excel, Typing).
            </p>
          </div>

          <div className="grid md:grid-cols-2 gap-6">
            <div>
              <label htmlFor="sk-prog" className={labelCls}>Programming Languages</label>
              <textarea
                id="sk-prog"
                rows={3}
                value={draft.skills.programmingLanguages}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, programmingLanguages: e.target.value },
                  })
                }
                placeholder="e.g. Python, Java, C++, SQL"
                className={`${inputBaseClasses} px-3.5 py-2.5 text-sm`}
              />
            </div>

            <div>
              <label htmlFor="sk-tech" className={labelCls}>Technical Skills</label>
              <textarea
                id="sk-tech"
                rows={3}
                value={draft.skills.technicalSkills}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, technicalSkills: e.target.value },
                  })
                }
                placeholder="e.g. AutoCAD, Networking, DBMS, Lab Instrumentation"
                className={`${inputBaseClasses} px-3.5 py-2.5 text-sm`}
              />
            </div>

            <div>
              <label htmlFor="sk-comp" className={labelCls}>Computer Skills</label>
              <textarea
                id="sk-comp"
                rows={3}
                value={draft.skills.computerSkills}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, computerSkills: e.target.value },
                  })
                }
                placeholder="e.g. MS Excel, MS Word, Typing 40 WPM, Tally, CCC"
                className={`${inputBaseClasses} px-3.5 py-2.5 text-sm`}
              />
            </div>

            <div>
              <label htmlFor="sk-other" className={labelCls}>Other Skills</label>
              <textarea
                id="sk-other"
                rows={3}
                value={draft.skills.otherSkills}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, otherSkills: e.target.value },
                  })
                }
                placeholder="e.g. Quantitative Aptitude, Hindi/Marathi Typing, Communication"
                className={`${inputBaseClasses} px-3.5 py-2.5 text-sm`}
              />
            </div>
          </div>

          <div className="pt-4 flex justify-end">
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void handleSave('Skills saved to Cloud Firestore.')}
              leftIcon={<Save className="w-4 h-4" />}
            >
              Save skills
            </Button>
          </div>
        </div>
      )}

      {activeTab === 'certificates' && (
        <div className={`${cardCls} p-6 sm:p-8 space-y-6`}>
          <div>
            <h2 className="font-display text-xl font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Certifications &amp; Work Experience
            </h2>
            <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
              Keep one entry per line so you can quickly copy details into SSC, UPSC, and PSU application forms.
            </p>
          </div>

          <div className="space-y-5">
            <div>
              <label htmlFor="cert-list" className={labelCls}>Certifications</label>
              <textarea
                id="cert-list"
                rows={5}
                value={draft.certifications}
                onChange={(e) => setDraft({ ...draft, certifications: e.target.value })}
                placeholder={'NIELIT CCC Certificate (2024)\nNPTEL Data Analytics with Python (Elite)\nNCC B Certificate'}
                className={`${inputBaseClasses} px-3.5 py-2.5 text-sm leading-relaxed`}
              />
              <p className={`${hintCls} tabular-nums`}>
                {draft.certifications.length} / 2000 characters
              </p>
            </div>

            <div>
              <label htmlFor="cert-exp-years" className={labelCls}>
                Years of Relevant Work Experience (Optional)
              </label>
              <input
                id="cert-exp-years"
                type="number"
                step="0.5"
                min={0}
                max={50}
                value={draft.experienceYears === null ? '' : draft.experienceYears}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    experienceYears: e.target.value === '' ? null : Number(e.target.value),
                  })
                }
                placeholder="e.g. 0, 1, 2.5 (leave blank if unsure)"
                aria-invalid={Boolean(errors.experienceYears)}
                className={`${fieldCls(Boolean(errors.experienceYears))} max-w-xs tabular-nums`}
              />
              {errors.experienceYears && <p role="alert" className={errorCls}>{errors.experienceYears}</p>}
              <p className={hintCls}>
                Used to flag experience requirements for nursing, specialist, and technical posts.
              </p>
            </div>

            <div>
              <label htmlFor="cert-work" className={labelCls}>Work Experience / Internships</label>
              <textarea
                id="cert-work"
                rows={5}
                value={draft.workExperience}
                onChange={(e) => setDraft({ ...draft, workExperience: e.target.value })}
                placeholder={'Apprentice Trainee, Indian Railways Workshop (Jun 2024 – May 2025)\nTeaching Assistant, Govt Polytechnic (2023)'}
                className={`${inputBaseClasses} px-3.5 py-2.5 text-sm leading-relaxed`}
              />
              <p className={`${hintCls} tabular-nums`}>
                {draft.workExperience.length} / 2000 characters
              </p>
            </div>
          </div>

          <div className="pt-4 flex justify-end">
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void handleSave('Certifications & experience saved to Cloud Firestore.')}
              leftIcon={<Save className="w-4 h-4" />}
            >
              Save certificates &amp; experience
            </Button>
          </div>
        </div>
      )}

      {activeTab === 'resume' && (
        <div className={`${cardCls} p-6 sm:p-8 space-y-6`}>
          <div>
            <h2 className="font-display text-xl font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Resume (Optional)
            </h2>
            <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
              Record your latest resume file details or attach a shareable PDF link (Google Drive,
              DigiLocker, or portfolio). Raw file binaries are not stored in Firestore to keep your
              profile fast and within database limits.
            </p>
          </div>

          <div className="border border-dashed border-[#CBD5E1] dark:border-[#475569] rounded-xl p-6 text-center bg-[#F8FAFC] dark:bg-[#111B2E]">
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.doc,.docx"
              onChange={handleResumeFileSelect}
              className="hidden"
            />
            <Upload className="w-7 h-7 text-[#64748B] dark:text-[#94A3B8] mx-auto mb-2.5" />
            <p className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {draft.resume.fileName ? 'Replace selected resume file' : 'Select your resume (PDF, DOC, DOCX)'}
            </p>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1 mb-4">
              Max 15 MB · File metadata saved in your profile
            </p>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              leftIcon={<FileText className="w-4 h-4" />}
            >
              Choose file
            </Button>
            {errors.resumeFile && <p role="alert" className={`${errorCls} mt-3`}>{errors.resumeFile}</p>}
          </div>

          {draft.resume.fileName && (
            <div className="flex flex-wrap items-center justify-between gap-4 border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-4 bg-[#F8FAFC] dark:bg-[#111B2E]">
              <div className="flex items-center gap-3 min-w-0">
                <FileText className="w-5 h-5 text-[#2563EB] dark:text-[#60A5FA] shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9] truncate">
                    {draft.resume.fileName}
                  </div>
                  <div className="text-xs text-[#64748B] dark:text-[#94A3B8] tabular-nums">
                    {formatFileSize(draft.resume.fileSizeBytes)}
                    {draft.resume.uploadedAt
                      ? ` · Selected ${draft.resume.uploadedAt.slice(0, 10)}`
                      : ''}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  setDraft({
                    ...draft,
                    resume: { ...draft.resume, fileName: '', fileSizeBytes: 0, fileType: '', uploadedAt: '' },
                  })
                }
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#B91C1C] dark:text-[#FCA5A5] hover:underline"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Remove
              </button>
            </div>
          )}

          <div>
            <label htmlFor="res-url" className={labelCls}>
              Resume Link (Optional — Google Drive / Portfolio URL)
            </label>
            <div className="flex flex-wrap sm:flex-nowrap gap-2">
              <input
                id="res-url"
                type="url"
                value={draft.resume.externalUrl}
                onChange={(e) => {
                  setDraft({
                    ...draft,
                    resume: { ...draft.resume, externalUrl: e.target.value },
                  });
                  if (errors.resumeUrl) setErrors((prev) => ({ ...prev, resumeUrl: '' }));
                }}
                placeholder="https://drive.google.com/file/d/..."
                aria-invalid={Boolean(errors.resumeUrl)}
                className={`flex-1 ${fieldCls(Boolean(errors.resumeUrl))}`}
              />
              {draft.resume.externalUrl && /^https?:\/\//i.test(draft.resume.externalUrl) && (
                <a
                  href={draft.resume.externalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-medium text-[#334155] dark:text-[#CBD5E1] border border-[#CBD5E1] dark:border-[#475569] rounded-lg hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] whitespace-nowrap min-h-[42px]"
                >
                  Open
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
            </div>
            {errors.resumeUrl && <p role="alert" className={errorCls}>{errors.resumeUrl}</p>}
          </div>

          <div className="pt-4 flex justify-end">
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void handleSave('Resume details saved to Cloud Firestore.')}
              leftIcon={<Save className="w-4 h-4" />}
            >
              Save resume details
            </Button>
          </div>
        </div>
      )}

      {/* Review-before-save modal */}
      <Modal
        open={reviewOpen}
        title="Review profile before saving"
        description="Double-check your age, category, domicile, and qualification details because they directly determine eligibility checks."
        onClose={() => setReviewOpen(false)}
        maxWidthClass="max-w-2xl"
        footer={
          <>
            <Button variant="secondary" onClick={() => setReviewOpen(false)} disabled={saving}>
              Keep editing
            </Button>
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void handleSave(pendingSaveMessage)}
              leftIcon={<Save className="w-4 h-4" />}
            >
              Confirm &amp; save profile
            </Button>
          </>
        }
      >
        <div className="space-y-5 text-sm">
          {saveError && (
            <div
              role="alert"
              className="rounded-xl border border-[#FECACA] dark:border-[#991B1B]/60 bg-[#FEF2F2] dark:bg-[#7F1D1D]/25 px-4 py-3 text-sm text-[#991B1B] dark:text-[#FCA5A5] leading-relaxed"
            >
              <div className="font-semibold">Unable to save profile</div>
              <div className="text-xs mt-0.5">{saveError}</div>
            </div>
          )}
          <ProgressBar
            value={completion.overallPercentage}
            label="Profile completeness"
            tone={completion.overallPercentage === 100 ? 'success' : 'blue'}
          />

          <dl className="grid sm:grid-cols-2 gap-4 border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-4 bg-[#F8FAFC] dark:bg-[#111B2E]">
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Full Name</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                {draft.fullName || 'Not provided'}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Date of Birth</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5 tabular-nums">
                {draft.dateOfBirth ? formatIndianDate(draft.dateOfBirth) : 'Not provided'}
                {liveAge ? ` (${liveAge.years}y)` : ''}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Category &amp; Flags</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                {draft.category || 'Not provided'}
                {draft.isPwBD ? ' · PwBD' : ''}
                {draft.isExServicemen ? ' · Ex-Servicemen' : ''}
                {draft.isCentralGovtEmployee ? ' · Central Govt Emp' : ''}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Domicile / Residence</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                {draft.domicileState || 'Not provided'}
                {draft.district ? `, ${draft.district}` : ''}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Qualification &amp; Stream</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                {draft.educationLevel || 'Not provided'} · {draft.stream || 'Not provided'}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Course / Branch / %</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5 tabular-nums">
                {draft.courseName || '—'}
                {draft.branchSpecialization ? ` (${draft.branchSpecialization})` : ''}
                {draft.percentage !== null ? ` · ${draft.percentage}%` : ''}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Experience</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5 tabular-nums">
                {draft.experienceYears !== null ? `${draft.experienceYears} yr(s)` : 'Not specified'}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Preferred Categories</dt>
              <dd className="font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5 tabular-nums">
                {draft.preferredCategories.length > 0
                  ? `${draft.preferredCategories.length} selected`
                  : 'All categories'}
              </dd>
            </div>
          </dl>
        </div>
      </Modal>
    </div>
  );
}
