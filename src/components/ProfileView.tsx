import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  Award,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  FileText,
  GraduationCap,
  Loader2,
  Save,
  Trash2,
  Upload,
  User,
  Wrench,
} from 'lucide-react';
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

const AVATAR_PATH = '/src/assets/images/student_avatar_default_1797851444108.jpg';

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
  { id: 'personal', label: 'Edit Profile', icon: User },
  { id: 'education', label: 'Education Details', icon: GraduationCap },
  { id: 'skills', label: 'Skills', icon: Wrench },
  { id: 'certificates', label: 'Certificates', icon: Award },
  { id: 'resume', label: 'Resume', icon: FileText },
];

interface ProfileViewProps {
  profile: StudentProfile;
  saving: boolean;
  onSaveProfile: (next: StudentProfile, successMessage?: string) => Promise<void>;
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

  const handleSave = async (message?: string) => {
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
      return;
    }
    setErrors({});
    await onSaveProfile(draft, message ?? 'Profile saved to Cloud Firestore.');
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

  return (
    <div className="space-y-6">
      {/* Header summary strip */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
        <div className="flex items-center gap-4 min-w-0">
          {!avatarError ? (
            <img
              src={AVATAR_PATH}
              alt={draft.fullName}
              referrerPolicy="no-referrer"
              onError={() => setAvatarError(true)}
              className="w-16 h-16 rounded-full object-cover border border-slate-200 shrink-0"
            />
          ) : (
            <div className="w-16 h-16 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center font-display text-xl font-semibold text-slate-700 shrink-0">
              {(draft.fullName || 'S').slice(0, 1).toUpperCase()}
            </div>
          )}
          <div className="min-w-0">
            <h1 className="font-display text-2xl font-semibold text-slate-900 tracking-tight truncate">
              {draft.fullName || 'Student Profile'}
            </h1>
            <p className="text-sm text-slate-600 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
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
          <div className="text-left sm:text-right mr-2">
            <div className="text-xs text-slate-500">Profile completion</div>
            <div className="font-mono text-lg font-semibold text-slate-900 tabular-nums">
              {completion.overallPercentage}%
            </div>
          </div>
          {completion.overallPercentage < 50 && (
            <button
              type="button"
              onClick={handleApplySampleData}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-300 bg-white rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              Fill sample student details
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={() => handleSave()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors whitespace-nowrap min-h-[40px]"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            {hasUnsavedChanges ? 'Save changes' : 'Saved'}
          </button>
        </div>
      </div>

      {/* Section Navigation Tabs */}
      <div
        className="flex items-center gap-1 overflow-x-auto pb-1 border-b border-slate-200"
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
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium whitespace-nowrap shrink-0 border-b-2 transition-colors ${
                isActive
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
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
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
            <div>
              <h2 className="font-display text-lg font-semibold text-slate-900">
                Profile completion status
              </h2>
              <p className="text-sm text-slate-600 mt-1">
                You can save partially completed details anytime and return later.
              </p>
            </div>

            <div>
              <div className="flex items-baseline justify-between text-sm mb-2">
                <span className="font-medium text-slate-800">Overall progress</span>
                <span className="font-mono font-semibold tabular-nums text-slate-900">
                  {completion.overallPercentage}%
                </span>
              </div>
              <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    completion.overallPercentage === 100
                      ? 'bg-emerald-700'
                      : completion.overallPercentage >= 60
                      ? 'bg-blue-700'
                      : 'bg-amber-600'
                  }`}
                  style={{ width: `${completion.overallPercentage}%` }}
                />
              </div>
            </div>

            <div className="divide-y divide-slate-100">
              {completion.sections.map((section) => {
                const targetTab: ProfileTab =
                  section.id === 'personal' ? 'personal' : section.id;
                return (
                  <button
                    key={section.id}
                    type="button"
                    onClick={() => setActiveTab(targetTab)}
                    className="w-full py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 -mx-2 px-2 rounded-lg transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 flex items-center gap-2">
                        {section.percentage === 100 ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                        ) : null}
                        <span>{section.label}</span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5 truncate">
                        {section.missingItems.length === 0
                          ? 'All details completed'
                          : `Missing: ${section.missingItems.slice(0, 3).join(', ')}`}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-mono text-xs tabular-nums text-slate-700">
                        {section.completedCount}/{section.totalCount}
                      </span>
                      <ChevronRight className="w-4 h-4 text-slate-400" />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Structured Profile Summary */}
          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
            <div className="p-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="font-display text-lg font-semibold text-slate-900">
                  Personal details
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('personal')}
                  className="text-xs font-medium text-blue-700 hover:underline"
                >
                  Edit
                </button>
              </div>
              <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-4 text-sm">
                <div>
                  <dt className="text-xs text-slate-500">Date of Birth</dt>
                  <dd className="text-slate-900 font-medium mt-0.5 tabular-nums">
                    {draft.dateOfBirth ? formatIndianDate(draft.dateOfBirth) : 'Not added yet'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Mobile Number</dt>
                  <dd className="text-slate-900 font-medium mt-0.5 tabular-nums">
                    {draft.phone || 'Not added yet'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Gender / Category</dt>
                  <dd className="text-slate-900 font-medium mt-0.5">
                    {draft.gender || 'Not provided'} · {draft.category || 'Not provided'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">State / District</dt>
                  <dd className="text-slate-900 font-medium mt-0.5">
                    {draft.domicileState || '—'}
                    {draft.district ? `, ${draft.district}` : ''}
                  </dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-xs text-slate-500">Address</dt>
                  <dd className="text-slate-900 mt-0.5">
                    {draft.address || 'Not added yet'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="p-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="font-display text-lg font-semibold text-slate-900">
                  Education summary
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('education')}
                  className="text-xs font-medium text-blue-700 hover:underline"
                >
                  Edit
                </button>
              </div>
              <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-4 text-sm">
                <div>
                  <dt className="text-xs text-slate-500">Highest Level & Stream</dt>
                  <dd className="text-slate-900 font-medium mt-0.5">
                    {draft.educationLevel || 'Not provided'} · {draft.stream || 'Not provided'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Course & Branch</dt>
                  <dd className="text-slate-900 font-medium mt-0.5">
                    {draft.courseName || 'Not provided'}
                    {draft.branchSpecialization ? ` — ${draft.branchSpecialization}` : ''}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Institution</dt>
                  <dd className="text-slate-900 mt-0.5">
                    {draft.institutionName || 'Not added yet'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Status / Year / Score</dt>
                  <dd className="text-slate-900 font-medium mt-0.5 tabular-nums">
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
                <h2 className="font-display text-lg font-semibold text-slate-900">
                  Skills & Resume
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('skills')}
                  className="text-xs font-medium text-blue-700 hover:underline"
                >
                  Edit
                </button>
              </div>
              <div className="space-y-2.5 text-sm text-slate-700">
                <p>
                  <span className="text-slate-500">Programming:</span>{' '}
                  {draft.skills.programmingLanguages || 'Not added'}
                </p>
                <p>
                  <span className="text-slate-500">Technical:</span>{' '}
                  {draft.skills.technicalSkills || 'Not added'}
                </p>
                <p>
                  <span className="text-slate-500">Computer:</span>{' '}
                  {draft.skills.computerSkills || 'Not added'}
                </p>
                <p>
                  <span className="text-slate-500">Resume:</span>{' '}
                  {draft.resume.fileName || draft.resume.externalUrl || 'Not uploaded yet'}
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'personal' && (
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-8">
          <div>
            <h2 className="font-display text-xl font-semibold text-slate-900">
              Personal Details & Eligibility Settings
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              These details are private to your account and directly drive age relaxation,
              domicile rules, and fee waiver calculations.
            </p>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Full Name <span className="text-red-700">*</span>
              </label>
              <input
                type="text"
                value={draft.fullName}
                onChange={(e) => setDraft({ ...draft, fullName: e.target.value })}
                className={`w-full rounded-lg border px-3.5 py-2.5 text-sm ${
                  errors.fullName ? 'border-red-500' : 'border-slate-300'
                }`}
              />
              {errors.fullName && <p className="text-xs text-red-700 mt-1">{errors.fullName}</p>}
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Date of Birth
              </label>
              <input
                type="date"
                value={draft.dateOfBirth}
                onChange={(e) => setDraft({ ...draft, dateOfBirth: e.target.value })}
                className={`w-full rounded-lg border px-3.5 py-2.5 text-sm tabular-nums ${
                  errors.dateOfBirth ? 'border-red-500' : 'border-slate-300'
                }`}
              />
              {liveAge && !errors.dateOfBirth && (
                <p className="text-xs text-slate-500 mt-1 tabular-nums">
                  Current age: {liveAge.years}y {liveAge.months}m
                </p>
              )}
              {errors.dateOfBirth && (
                <p className="text-xs text-red-700 mt-1">{errors.dateOfBirth}</p>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Gender</label>
              <select
                value={draft.gender}
                onChange={(e) =>
                  setDraft({ ...draft, gender: e.target.value as StudentProfile['gender'] })
                }
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm bg-white min-h-[42px]"
              >
                <option value="">Select gender</option>
                <option value="Male">Male</option>
                <option value="Female">Female</option>
                <option value="Other">Other</option>
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Mobile Number
              </label>
              <input
                type="tel"
                value={draft.phone}
                onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
                placeholder="+91 98XXXXXXXX"
                className={`w-full rounded-lg border px-3.5 py-2.5 text-sm tabular-nums ${
                  errors.phone ? 'border-red-500' : 'border-slate-300'
                }`}
              />
              {errors.phone && <p className="text-xs text-red-700 mt-1">{errors.phone}</p>}
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Email Address
              </label>
              <input
                type="email"
                value={draft.email}
                readOnly
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-600 cursor-not-allowed"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Nationality
              </label>
              <select
                value={draft.nationality}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    nationality: e.target.value as StudentProfile['nationality'],
                  })
                }
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm bg-white min-h-[42px]"
              >
                <option value="">Select nationality</option>
                <option value="Indian">Indian</option>
                <option value="Nepal/Bhutan">Nepal / Bhutan</option>
                <option value="Tibetan Refugee">Tibetan Refugee</option>
                <option value="Other">Other</option>
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                State (Domicile)
              </label>
              <select
                value={draft.domicileState}
                onChange={(e) => setDraft({ ...draft, domicileState: e.target.value })}
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm bg-white"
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
              <label className="block text-sm font-medium text-slate-700 mb-1.5">District</label>
              <input
                type="text"
                value={draft.district}
                onChange={(e) => setDraft({ ...draft, district: e.target.value })}
                placeholder="e.g. Pune / Lucknow / Jaipur"
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Category (Optional)
              </label>
              <select
                value={draft.category}
                onChange={(e) =>
                  setDraft({ ...draft, category: e.target.value as StudentProfile['category'] })
                }
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm bg-white min-h-[42px]"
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
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Address</label>
              <textarea
                rows={2}
                value={draft.address}
                onChange={(e) => setDraft({ ...draft, address: e.target.value })}
                placeholder="House no., street / locality, city, PIN code"
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
              />
            </div>
          </div>

          <div className="pt-6 border-t border-slate-200 grid md:grid-cols-2 gap-6">
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Reservation & relaxation flags
              </h3>
              <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.isPwBD}
                  onChange={(e) => setDraft({ ...draft, isPwBD: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                Person with Benchmark Disability (PwBD)
              </label>
              <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.isExServicemen}
                  onChange={(e) => setDraft({ ...draft, isExServicemen: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                Ex-Servicemen (ESM)
              </label>
              <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.isCentralGovtEmployee}
                  onChange={(e) =>
                    setDraft({ ...draft, isCentralGovtEmployee: e.target.checked })
                  }
                  className="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                Central Government Civilian Employee
              </label>
              <div className="pt-2 max-w-[200px]">
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  UPSC CSE Attempts Used
                </label>
                <input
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
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
                />
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Preferred recruitment categories ({draft.preferredCategories.length})
              </h3>
              <p className="text-xs text-slate-500">
                Optional preferences across all 23 government recruitment categories.
              </p>
              <div className="flex flex-wrap gap-2 max-h-56 overflow-y-auto pr-1">
                {RECRUITMENT_CATEGORIES.map((category) => {
                  const selected = draft.preferredCategories.includes(category);
                  return (
                    <button
                      key={category}
                      type="button"
                      onClick={() => toggleCategory(category)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors min-h-[34px] ${
                        selected
                          ? 'bg-blue-700 text-white border-blue-700'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                      }`}
                    >
                      {category}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="pt-4 flex justify-end gap-3">
            <button
              type="button"
              disabled={saving}
              onClick={() => handleSave('Personal details saved to Cloud Firestore.')}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              Save personal details
            </button>
          </div>
        </div>
      )}

      {activeTab === 'education' && (
        <div className="space-y-6">
          {/* Current / Highest education summary */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-5">
            <div>
              <h2 className="font-display text-xl font-semibold text-slate-900">
                Current / Highest Education Details
              </h2>
              <p className="text-sm text-slate-600 mt-1">
                Used to compute exact eligibility against SSC, UPSC, Banking, Railway, and PSU notifications.
              </p>
            </div>

            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Highest Qualification
                </label>
                <select
                  value={draft.educationLevel}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      educationLevel: e.target.value as StudentProfile['educationLevel'],
                    })
                  }
                  className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm bg-white min-h-[42px]"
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
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Degree Stream / Trade Group
                </label>
                <select
                  value={draft.stream}
                  onChange={(e) =>
                    setDraft({ ...draft, stream: e.target.value as StudentProfile['stream'] })
                  }
                  className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm bg-white min-h-[42px]"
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
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Aggregate Percentage (%)
                </label>
                <input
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
                  className={`w-full rounded-lg border px-3.5 py-2.5 text-sm tabular-nums ${
                    errors.percentage ? 'border-red-500' : 'border-slate-300'
                  }`}
                />
                {errors.percentage && (
                  <p className="text-xs text-red-700 mt-1">{errors.percentage}</p>
                )}
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Course Name
                </label>
                <input
                  type="text"
                  value={draft.courseName}
                  onChange={(e) => setDraft({ ...draft, courseName: e.target.value })}
                  placeholder="e.g. B.Tech / B.Sc / B.A / B.Com"
                  className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Branch / Specialization
                </label>
                <input
                  type="text"
                  value={draft.branchSpecialization}
                  onChange={(e) => setDraft({ ...draft, branchSpecialization: e.target.value })}
                  placeholder="e.g. Computer Science / Economics"
                  className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Passing Year
                </label>
                <input
                  type="text"
                  value={draft.passingYear}
                  onChange={(e) => setDraft({ ...draft, passingYear: e.target.value })}
                  placeholder="e.g. 2026"
                  className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm tabular-nums"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Institution / University Name
                </label>
                <input
                  type="text"
                  value={draft.institutionName}
                  onChange={(e) => setDraft({ ...draft, institutionName: e.target.value })}
                  placeholder="e.g. Savitribai Phule Pune University"
                  className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1.5">
                  Current Education Status
                </label>
                <select
                  value={draft.currentEducationStatus}
                  onChange={(e) => {
                    const status = e.target.value as StudentProfile['currentEducationStatus'];
                    setDraft({
                      ...draft,
                      currentEducationStatus: status,
                      isFinalYear: status === 'Studying' ? draft.isFinalYear : false,
                    });
                  }}
                  className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm bg-white min-h-[42px]"
                >
                  <option value="">Select status</option>
                  <option value="Studying">Studying</option>
                  <option value="Completed">Completed</option>
                </select>
              </div>
            </div>

            {draft.currentEducationStatus === 'Studying' && (
              <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={draft.isFinalYear}
                  onChange={(e) => setDraft({ ...draft, isFinalYear: e.target.checked })}
                  className="h-4 w-4 rounded border-slate-300 text-blue-700"
                />
                I am currently in the final year of this qualification
              </label>
            )}
          </div>

          {/* Qualification Matrix */}
          <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
            <div className="p-6">
              <h2 className="font-display text-lg font-semibold text-slate-900">
                Academic Qualifications Record
              </h2>
              <p className="text-sm text-slate-600 mt-1">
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
                        className="h-4 w-4 rounded border-slate-300 text-blue-700"
                      />
                      <span className="text-sm font-semibold text-slate-900">{item.title}</span>
                    </label>
                    <span className="text-xs text-slate-500">{item.requiredLabel}</span>
                  </div>

                  {entry.passed && (
                    <div className="grid sm:grid-cols-3 gap-4 pl-6">
                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Passing Year
                        </label>
                        <input
                          type="text"
                          value={entry.year}
                          onChange={(e) => updateQualification(item.key, { year: e.target.value })}
                          placeholder="e.g. 2020"
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">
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
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-600 mb-1">
                          Percentage / CGPA
                        </label>
                        <input
                          type="text"
                          value={entry.percentage}
                          onChange={(e) =>
                            updateQualification(item.key, { percentage: e.target.value })
                          }
                          placeholder="e.g. 84.5%"
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}

            <div className="p-6 flex justify-end">
              <button
                type="button"
                disabled={saving}
                onClick={() => handleSave('Education details saved to Cloud Firestore.')}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors"
              >
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                Save education details
              </button>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'skills' && (
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
          <div>
            <h2 className="font-display text-xl font-semibold text-slate-900">Skills</h2>
            <p className="text-sm text-slate-600 mt-1">
              Separate multiple skills with commas (for example: Python, SQL, MS Excel, Typing).
            </p>
          </div>

          <div className="grid md:grid-cols-2 gap-6">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Programming Languages
              </label>
              <textarea
                rows={3}
                value={draft.skills.programmingLanguages}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, programmingLanguages: e.target.value },
                  })
                }
                placeholder="e.g. Python, Java, C++, SQL"
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Technical Skills
              </label>
              <textarea
                rows={3}
                value={draft.skills.technicalSkills}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, technicalSkills: e.target.value },
                  })
                }
                placeholder="e.g. AutoCAD, Networking, DBMS, Lab Instrumentation"
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Computer Skills
              </label>
              <textarea
                rows={3}
                value={draft.skills.computerSkills}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, computerSkills: e.target.value },
                  })
                }
                placeholder="e.g. MS Excel, MS Word, Typing 40 WPM, Tally, CCC"
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Other Skills
              </label>
              <textarea
                rows={3}
                value={draft.skills.otherSkills}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    skills: { ...draft.skills, otherSkills: e.target.value },
                  })
                }
                placeholder="e.g. Quantitative Aptitude, Hindi/Marathi Typing, Communication"
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm"
              />
            </div>
          </div>

          <div className="pt-4 flex justify-end">
            <button
              type="button"
              disabled={saving}
              onClick={() => handleSave('Skills saved to Cloud Firestore.')}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              Save skills
            </button>
          </div>
        </div>
      )}

      {activeTab === 'certificates' && (
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
          <div>
            <h2 className="font-display text-xl font-semibold text-slate-900">
              Certifications & Work Experience
            </h2>
            <p className="text-sm text-slate-600 mt-1">
              Keep one entry per line so you can quickly copy details into SSC, UPSC, and PSU application forms.
            </p>
          </div>

          <div className="space-y-5">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Certifications
              </label>
              <textarea
                rows={5}
                value={draft.certifications}
                onChange={(e) => setDraft({ ...draft, certifications: e.target.value })}
                placeholder={'NIELIT CCC Certificate (2024)\nNPTEL Data Analytics with Python (Elite)\nNCC B Certificate'}
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm leading-relaxed"
              />
              <p className="text-xs text-slate-500 mt-1 tabular-nums">
                {draft.certifications.length} / 2000 characters
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Years of Relevant Work Experience (Optional)
              </label>
              <input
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
                className={`w-full max-w-xs rounded-lg border px-3.5 py-2.5 text-sm tabular-nums ${
                  errors.experienceYears ? 'border-red-500' : 'border-slate-300'
                }`}
              />
              {errors.experienceYears && (
                <p className="text-xs text-red-700 mt-1">{errors.experienceYears}</p>
              )}
              <p className="text-xs text-slate-500 mt-1">
                Used to flag experience requirements for nursing, specialist, and technical posts.
              </p>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                Work Experience / Internships
              </label>
              <textarea
                rows={5}
                value={draft.workExperience}
                onChange={(e) => setDraft({ ...draft, workExperience: e.target.value })}
                placeholder={'Apprentice Trainee, Indian Railways Workshop (Jun 2024 – May 2025)\nTeaching Assistant, Govt Polytechnic (2023)'}
                className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm leading-relaxed"
              />
              <p className="text-xs text-slate-500 mt-1 tabular-nums">
                {draft.workExperience.length} / 2000 characters
              </p>
            </div>
          </div>

          <div className="pt-4 flex justify-end">
            <button
              type="button"
              disabled={saving}
              onClick={() => handleSave('Certifications & experience saved to Cloud Firestore.')}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              Save certificates & experience
            </button>
          </div>
        </div>
      )}

      {activeTab === 'resume' && (
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
          <div>
            <h2 className="font-display text-xl font-semibold text-slate-900">Resume (Optional)</h2>
            <p className="text-sm text-slate-600 mt-1">
              Record your latest resume file details or attach a shareable PDF link (Google Drive,
              DigiLocker, or portfolio). Raw file binaries are not stored in Firestore to keep your
              profile fast and within database limits.
            </p>
          </div>

          <div className="border border-dashed border-slate-300 rounded-xl p-6 text-center bg-slate-50/70">
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.doc,.docx"
              onChange={handleResumeFileSelect}
              className="hidden"
            />
            <Upload className="w-7 h-7 text-slate-400 mx-auto mb-2.5" />
            <p className="text-sm font-medium text-slate-800">
              {draft.resume.fileName ? 'Replace selected resume file' : 'Select your resume (PDF, DOC, DOCX)'}
            </p>
            <p className="text-xs text-slate-500 mt-1 mb-4">Max 15 MB · File metadata saved in your profile</p>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors"
            >
              <FileText className="w-4 h-4" />
              Choose file
            </button>
            {errors.resumeFile && (
              <p className="text-xs text-red-700 mt-3">{errors.resumeFile}</p>
            )}
          </div>

          {draft.resume.fileName && (
            <div className="flex flex-wrap items-center justify-between gap-4 border border-slate-200 rounded-lg p-4">
              <div className="flex items-center gap-3 min-w-0">
                <FileText className="w-5 h-5 text-blue-700 shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-medium text-slate-900 truncate">
                    {draft.resume.fileName}
                  </div>
                  <div className="text-xs text-slate-500 tabular-nums">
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
                className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 hover:underline"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Remove
              </button>
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">
              Resume Link (Optional — Google Drive / Portfolio URL)
            </label>
            <div className="flex gap-2">
              <input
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
                className={`flex-1 rounded-lg border px-3.5 py-2.5 text-sm ${
                  errors.resumeUrl ? 'border-red-500' : 'border-slate-300'
                }`}
              />
              {draft.resume.externalUrl && /^https?:\/\//i.test(draft.resume.externalUrl) && (
                <a
                  href={draft.resume.externalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
                >
                  Open
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
            </div>
            {errors.resumeUrl && <p className="text-xs text-red-700 mt-1">{errors.resumeUrl}</p>}
          </div>

          <div className="pt-4 flex justify-end">
            <button
              type="button"
              disabled={saving}
              onClick={() => handleSave('Resume details saved to Cloud Firestore.')}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              Save resume details
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
