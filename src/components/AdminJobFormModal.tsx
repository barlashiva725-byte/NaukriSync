import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  Loader2,
  PenLine,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  DEGREE_STREAMS,
  EDUCATION_LEVELS,
  INDIAN_STATES,
  RECRUITMENT_CATEGORIES,
} from '../data/indianStates';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import { formatIndianDate, getTodayIST } from '../utils/eligibility';
import {
  createEmptyJobDraft,
  detectDuplicateJobs,
  isSafeHttpUrl,
  JOB_LEVELS,
  RECRUITMENT_STATUSES,
  slugifyJobId,
  validateJobForm,
  VERIFICATION_STATUSES,
} from '../utils/jobValidation';
import type {
  DegreeStream,
  EducationLevel,
  JobNotification,
  RecruitmentCategory,
} from '../types';

interface AdminJobFormModalProps {
  mode: 'create' | 'edit';
  initialJob?: JobNotification | null;
  allJobs: JobNotification[];
  actor: { uid: string; email: string };
  saving: boolean;
  onClose: () => void;
  onSave: (job: JobNotification, actionNote: string) => Promise<void>;
}

function splitCsv(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOptionalNumber(val: string): number | null {
  const trimmed = val.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

export function AdminJobFormModal({
  mode,
  initialJob,
  allJobs,
  actor,
  saving,
  onClose,
  onSave,
}: AdminJobFormModalProps) {
  const [tab, setTab] = useState<'form' | 'preview'>('form');
  const [draft, setDraft] = useState<JobNotification>(() =>
    initialJob ? { ...initialJob, ageRelaxations: { ...initialJob.ageRelaxations } } : createEmptyJobDraft()
  );
  const [skillsText, setSkillsText] = useState(() => (initialJob?.requiredSkills ?? []).join(', '));
  const [docsText, setDocsText] = useState(() => (initialJob?.requiredDocuments ?? []).join('\n'));
  const [stagesText, setStagesText] = useState(() => (initialJob?.selectionStages ?? []).join('\n'));
  const [eligibleStatesMode, setEligibleStatesMode] = useState<'All India' | 'Specific'>(() =>
    initialJob && Array.isArray(initialJob.eligibleStates) ? 'Specific' : 'All India'
  );
  const [eligibleStatesCsv, setEligibleStatesCsv] = useState(() =>
    initialJob && Array.isArray(initialJob.eligibleStates)
      ? initialJob.eligibleStates.join(', ')
      : ''
  );
  const [actionNote, setActionNote] = useState(
    mode === 'create' ? 'Created recruitment notification record' : 'Updated recruitment notification details'
  );
  const [errors, setErrors] = useState<Record<string, string>>({});

  const buildCandidateJob = (): JobNotification => {
    const eligibleStates: 'All India' | string[] =
      eligibleStatesMode === 'All India'
        ? 'All India'
        : splitCsv(eligibleStatesCsv);
    const id =
      mode === 'edit' && initialJob
        ? initialJob.id
        : draft.id.trim() || slugifyJobId(draft.shortOrg || draft.organization, draft.title, draft.applicationEndDate);
    return {
      ...draft,
      id,
      eligibleStates,
      requiredSkills: splitCsv(skillsText),
      requiredDocuments: splitLines(docsText),
      selectionStages: splitLines(stagesText),
      verifiedByUid:
        draft.verificationStatus === 'Verified Official Notification'
          ? draft.verifiedByUid || actor.uid
          : draft.verifiedByUid || '',
      verifiedByEmail:
        draft.verificationStatus === 'Verified Official Notification'
          ? draft.verifiedByEmail || actor.email
          : draft.verifiedByEmail || '',
      lastVerifiedDate:
        draft.verificationStatus === 'Verified Official Notification'
          ? draft.lastVerifiedDate || getTodayIST()
          : draft.lastVerifiedDate,
    };
  };

  const duplicates = useMemo(() => {
    const id =
      mode === 'edit' && initialJob
        ? initialJob.id
        : draft.id.trim();
    return detectDuplicateJobs(
      {
        id,
        title: draft.title,
        postName: draft.postName,
        organization: draft.organization,
        sourceId: draft.sourceId,
        advtNumber: draft.advtNumber,
        officialPdfUrl: draft.officialPdfUrl,
        applicationEndDate: draft.applicationEndDate,
      },
      allJobs
    );
  }, [
    mode,
    initialJob,
    draft.id,
    draft.title,
    draft.postName,
    draft.organization,
    draft.sourceId,
    draft.advtNumber,
    draft.officialPdfUrl,
    draft.applicationEndDate,
    allJobs,
  ]);

  const handleSourceSelect = (sourceId: string) => {
    const source = OFFICIAL_SOURCES.find((s) => s.sourceId === sourceId);
    if (!source) {
      setDraft((prev) => ({ ...prev, sourceId: '', portalSourceName: '' }));
      return;
    }
    setDraft((prev) => ({
      ...prev,
      sourceId: source.sourceId,
      portalSourceName: source.shortCode,
      organization: prev.organization || source.organizationName,
      shortOrg: prev.shortOrg || source.shortCode,
      recruitmentCategory: prev.recruitmentCategory || source.recruitmentCategory,
      officialUrl: prev.officialUrl || source.officialRecruitmentPage,
    }));
  };

  const toggleStream = (stream: Exclude<DegreeStream, ''>) => {
    setDraft((prev) => {
      if (stream === 'Any') return { ...prev, allowedStreams: ['Any'] };
      const current = prev.allowedStreams.filter((s) => s !== 'Any');
      const exists = current.includes(stream);
      const next = exists ? current.filter((s) => s !== stream) : [...current, stream];
      return { ...prev, allowedStreams: next.length > 0 ? next : ['Any'] };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = buildCandidateJob();
    const result = validateJobForm(candidate, actor);
    if (!result.valid) {
      setErrors(result.errors);
      setTab('form');
      return;
    }
    setErrors({});
    await onSave(candidate, actionNote.trim() || (mode === 'create' ? 'Created record' : 'Updated record'));
  };

  const isVerifiedStatus = draft.verificationStatus === 'Verified Official Notification';
  const previewJob = buildCandidateJob();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6" role="dialog" aria-modal="true">
      <div
        className="fixed inset-0 bg-slate-900/50 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="relative w-full max-w-4xl max-h-[92vh] bg-white rounded-2xl border border-slate-200 flex flex-col overflow-hidden shadow-xl"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4 shrink-0">
          <div>
            <h2 className="font-display text-lg font-semibold text-slate-900">
              {mode === 'create' ? 'Add Recruitment Notification' : 'Edit Recruitment Notification'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Only mark as Verified Official Notification when official source URL, PDF URL, and verification date are confirmed.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close form"
            className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form / Preview switch */}
        <div className="px-6 py-2.5 border-b border-slate-100 bg-slate-50/70 flex items-center justify-between gap-3 shrink-0">
          <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
            <button
              type="button"
              onClick={() => setTab('form')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium ${
                tab === 'form' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <PenLine className="w-3.5 h-3.5" />
              Edit details
            </button>
            <button
              type="button"
              onClick={() => setTab('preview')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium ${
                tab === 'preview' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Eye className="w-3.5 h-3.5" />
              Preview
            </button>
          </div>
          {Object.keys(errors).length > 0 && (
            <span className="text-xs font-medium text-red-700">
              {Object.keys(errors).length} field(s) need attention
            </span>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Duplicate Warning */}
          {duplicates.length > 0 && (
            <div className="border border-amber-200 bg-amber-50 rounded-xl p-4 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-900">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                Possible duplicate notification detected ({duplicates.length})
              </div>
              <ul className="space-y-1 text-xs text-amber-900">
                {duplicates.slice(0, 3).map((dup) => (
                  <li key={dup.jobId}>
                    <span className="font-medium">{dup.title}</span> ({dup.organization},{' '}
                    <span className="font-mono">{dup.jobId}</span>) — {dup.reasons.join('; ')}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {tab === 'preview' ? (
            <div className="space-y-5 text-sm">
              <div className="border border-slate-200 rounded-xl p-5 space-y-2">
                <div className="text-xs text-slate-500">
                  {previewJob.organization}
                  {previewJob.department ? ` · ${previewJob.department}` : ''}
                  {previewJob.advtNumber ? ` · ${previewJob.advtNumber}` : ''}
                </div>
                <h3 className="font-display text-xl font-semibold text-slate-900">
                  {previewJob.title || 'Untitled notification'}
                </h3>
                <div className="flex flex-wrap gap-2 text-xs text-slate-600">
                  <span>{previewJob.recruitmentCategory}</span>
                  <span>·</span>
                  <span>{previewJob.level} Level</span>
                  <span>·</span>
                  <span>{previewJob.state}{previewJob.district ? `, ${previewJob.district}` : ''}</span>
                  <span>·</span>
                  <span className="font-medium">{previewJob.verificationStatus}</span>
                  <span>·</span>
                  <span>{previewJob.isPublished ? 'Published (visible to users)' : 'Unpublished draft'}</span>
                </div>
              </div>

              <dl className="grid sm:grid-cols-3 gap-4 border border-slate-200 rounded-xl p-5">
                <div>
                  <dt className="text-xs text-slate-500">Vacancies</dt>
                  <dd className="font-mono font-medium text-slate-900 mt-0.5">
                    {previewJob.vacancies === null ? 'Refer notice' : previewJob.vacancies.toLocaleString('en-IN')}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Pay Scale</dt>
                  <dd className="text-slate-900 mt-0.5">{previewJob.payScale || '—'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Application Window</dt>
                  <dd className="text-slate-900 mt-0.5 tabular-nums">
                    {previewJob.applicationStartDate ? formatIndianDate(previewJob.applicationStartDate) : '—'} –{' '}
                    {previewJob.applicationEndDate ? formatIndianDate(previewJob.applicationEndDate) : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Qualification</dt>
                  <dd className="text-slate-900 mt-0.5">
                    {previewJob.minEducation} ({previewJob.allowedStreams.join(', ')})
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Age Limit (General)</dt>
                  <dd className="font-mono text-slate-900 mt-0.5">
                    {previewJob.minAge ?? '—'}–{previewJob.maxAgeGeneral ?? '—'} yrs
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Fee (Gen / OBC / SC-ST)</dt>
                  <dd className="font-mono text-slate-900 mt-0.5">
                    {previewJob.feeGeneral ?? '—'} / {previewJob.feeOBC ?? '—'} / {previewJob.feeSCST ?? '—'}
                  </dd>
                </div>
              </dl>

              {previewJob.summary && (
                <div className="border border-slate-200 rounded-xl p-5">
                  <div className="text-xs font-semibold text-slate-700 mb-1">Summary</div>
                  <p className="text-slate-700 whitespace-pre-line">{previewJob.summary}</p>
                </div>
              )}

              <div className="border border-slate-200 rounded-xl p-5 text-xs space-y-1.5 text-slate-600">
                <div>Official Source URL: {isSafeHttpUrl(previewJob.officialUrl) ? previewJob.officialUrl : 'Missing / invalid'}</div>
                <div>Official PDF URL: {isSafeHttpUrl(previewJob.officialPdfUrl) ? previewJob.officialPdfUrl : 'Missing / invalid'}</div>
                <div>Application URL: {isSafeHttpUrl(previewJob.applicationUrl) ? previewJob.applicationUrl : 'Not set'}</div>
                <div>Last Verified: {previewJob.lastVerifiedDate || 'Not set'}</div>
                <div>Reviewer: {previewJob.verifiedByEmail || actor.email}</div>
              </div>
            </div>
          ) : (
            <>
              {/* Section 1: Identity & Source */}
              <fieldset className="space-y-4">
                <legend className="font-display text-sm font-semibold text-slate-900 border-b border-slate-200 pb-2 w-full">
                  1. Core identification & recruiting body
                </legend>
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Recruitment source portal (optional helper)
                    </label>
                    <select
                      value={draft.sourceId}
                      onChange={(e) => handleSourceSelect(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      <option value="">Select official source...</option>
                      {OFFICIAL_SOURCES.map((s) => (
                        <option key={s.sourceId} value={s.sourceId}>
                          {s.shortCode} — {s.organizationName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Job ID (slug) *
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        disabled={mode === 'edit'}
                        value={draft.id}
                        onChange={(e) => setDraft((p) => ({ ...p, id: e.target.value }))}
                        placeholder="e.g. ssc-cgl-2026-notification"
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono disabled:bg-slate-100"
                      />
                      {mode === 'create' && (
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((p) => ({
                              ...p,
                              id: slugifyJobId(p.shortOrg || p.organization, p.title, p.applicationEndDate),
                            }))
                          }
                          className="px-3 py-2 text-xs font-medium border border-slate-300 rounded-lg hover:bg-slate-50 whitespace-nowrap"
                        >
                          Generate
                        </button>
                      )}
                    </div>
                    {errors.id && <p className="text-xs text-red-700 mt-1">{errors.id}</p>}
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Job Title *
                    </label>
                    <input
                      type="text"
                      value={draft.title}
                      onChange={(e) => setDraft((p) => ({ ...p, title: e.target.value }))}
                      placeholder="Official exam or recruitment notification title"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.title && <p className="text-xs text-red-700 mt-1">{errors.title}</p>}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Recruiting Organization *
                    </label>
                    <input
                      type="text"
                      value={draft.organization}
                      onChange={(e) => setDraft((p) => ({ ...p, organization: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.organization && <p className="text-xs text-red-700 mt-1">{errors.organization}</p>}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Short Organization Code
                    </label>
                    <input
                      type="text"
                      value={draft.shortOrg}
                      onChange={(e) => setDraft((p) => ({ ...p, shortOrg: e.target.value }))}
                      placeholder="e.g. UPSC, SSC, RRB"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Department
                    </label>
                    <input
                      type="text"
                      value={draft.department ?? ''}
                      onChange={(e) => setDraft((p) => ({ ...p, department: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Post Name
                    </label>
                    <input
                      type="text"
                      value={draft.postName ?? ''}
                      onChange={(e) => setDraft((p) => ({ ...p, postName: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Recruitment Category *
                    </label>
                    <select
                      value={draft.recruitmentCategory}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          recruitmentCategory: e.target.value as RecruitmentCategory,
                        }))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {RECRUITMENT_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Advertisement / Notice Number
                    </label>
                    <input
                      type="text"
                      value={draft.advtNumber}
                      onChange={(e) => setDraft((p) => ({ ...p, advtNumber: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Government Level *
                    </label>
                    <select
                      value={draft.level}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, level: e.target.value as JobNotification['level'] }))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {JOB_LEVELS.map((l) => (
                        <option key={l} value={l}>
                          {l} Government
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      State / UT *
                    </label>
                    <select
                      value={draft.state}
                      onChange={(e) => setDraft((p) => ({ ...p, state: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      <option value="All India">All India</option>
                      {INDIAN_STATES.map((st) => (
                        <option key={st} value={st}>
                          {st}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      District (if applicable)
                    </label>
                    <input
                      type="text"
                      value={draft.district}
                      onChange={(e) => setDraft((p) => ({ ...p, district: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Job Location Display
                    </label>
                    <input
                      type="text"
                      value={draft.jobLocation}
                      onChange={(e) => setDraft((p) => ({ ...p, jobLocation: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                </div>
              </fieldset>

              {/* Section 2: Vacancies, Pay, Fees & Dates */}
              <fieldset className="space-y-4">
                <legend className="font-display text-sm font-semibold text-slate-900 border-b border-slate-200 pb-2 w-full">
                  2. Vacancies, salary, fees & important dates
                </legend>
                <div className="grid sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Total Vacancies
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={draft.vacancies ?? ''}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, vacancies: parseOptionalNumber(e.target.value) }))
                      }
                      placeholder="Leave blank if unconfirmed"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                    />
                    {errors.vacancies && <p className="text-xs text-red-700 mt-1">{errors.vacancies}</p>}
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Salary / Pay Scale
                    </label>
                    <input
                      type="text"
                      value={draft.payScale}
                      onChange={(e) => setDraft((p) => ({ ...p, payScale: e.target.value }))}
                      placeholder="e.g. Pay Level 7 (₹44,900 – ₹1,42,400)"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Publication Date
                    </label>
                    <input
                      type="date"
                      value={draft.publicationDate}
                      onChange={(e) => setDraft((p) => ({ ...p, publicationDate: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Application Start Date *
                    </label>
                    <input
                      type="date"
                      value={draft.applicationStartDate}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, applicationStartDate: e.target.value }))
                      }
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.applicationStartDate && (
                      <p className="text-xs text-red-700 mt-1">{errors.applicationStartDate}</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Application Closing Date *
                    </label>
                    <input
                      type="date"
                      value={draft.applicationEndDate}
                      onChange={(e) => setDraft((p) => ({ ...p, applicationEndDate: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.applicationEndDate && (
                      <p className="text-xs text-red-700 mt-1">{errors.applicationEndDate}</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Age Cutoff Date *
                    </label>
                    <input
                      type="date"
                      value={draft.ageCutoffDate}
                      onChange={(e) => setDraft((p) => ({ ...p, ageCutoffDate: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.ageCutoffDate && (
                      <p className="text-xs text-red-700 mt-1">{errors.ageCutoffDate}</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Education Cutoff Date
                    </label>
                    <input
                      type="date"
                      value={draft.educationCutoffDate}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, educationCutoffDate: e.target.value }))
                      }
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Exam Date Label
                    </label>
                    <input
                      type="text"
                      value={draft.examDateLabel}
                      onChange={(e) => setDraft((p) => ({ ...p, examDateLabel: e.target.value }))}
                      placeholder="e.g. To be notified"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
                  {(
                    [
                      ['feeGeneral', 'Fee: General (₹)'],
                      ['feeOBC', 'Fee: OBC (₹)'],
                      ['feeEWS', 'Fee: EWS (₹)'],
                      ['feeSCST', 'Fee: SC/ST (₹)'],
                    ] as const
                  ).map(([field, label]) => (
                    <div key={field}>
                      <label className="block text-xs font-medium text-slate-700 mb-1">{label}</label>
                      <input
                        type="number"
                        min={0}
                        value={draft[field] ?? ''}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, [field]: parseOptionalNumber(e.target.value) }))
                        }
                        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                      />
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap gap-5 text-xs text-slate-700">
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={draft.feeFemaleExempt}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, feeFemaleExempt: e.target.checked }))
                      }
                    />
                    Female fee exempt
                  </label>
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={draft.feePwBDExempt}
                      onChange={(e) => setDraft((p) => ({ ...p, feePwBDExempt: e.target.checked }))}
                    />
                    PwBD fee exempt
                  </label>
                </div>
              </fieldset>

              {/* Section 3: Eligibility & Age Relaxations */}
              <fieldset className="space-y-4">
                <legend className="font-display text-sm font-semibold text-slate-900 border-b border-slate-200 pb-2 w-full">
                  3. Eligibility, age limits & qualifications
                </legend>
                <div className="grid sm:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Min Qualification *
                    </label>
                    <select
                      value={draft.minEducation}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          minEducation: e.target.value as Exclude<EducationLevel, ''>,
                        }))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {EDUCATION_LEVELS.map((ed) => (
                        <option key={ed} value={ed}>
                          {ed}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Min Age (yrs)
                    </label>
                    <input
                      type="number"
                      min={14}
                      max={65}
                      value={draft.minAge ?? ''}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, minAge: parseOptionalNumber(e.target.value) }))
                      }
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Max Age General (yrs)
                    </label>
                    <input
                      type="number"
                      min={14}
                      max={70}
                      value={draft.maxAgeGeneral ?? ''}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          maxAgeGeneral: parseOptionalNumber(e.target.value),
                        }))
                      }
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                    />
                    {errors.maxAgeGeneral && (
                      <p className="text-xs text-red-700 mt-1">{errors.maxAgeGeneral}</p>
                    )}
                  </div>
                </div>

                <div>
                  <div className="text-xs font-medium text-slate-700 mb-1.5">Allowed streams</div>
                  <div className="flex flex-wrap gap-2">
                    {DEGREE_STREAMS.map((st) => {
                      const active = draft.allowedStreams.includes(st);
                      return (
                        <button
                          key={st}
                          type="button"
                          onClick={() => toggleStream(st)}
                          className={`px-2.5 py-1 text-xs rounded-md border transition-colors ${
                            active
                              ? 'border-blue-700 bg-blue-50 text-blue-700 font-medium'
                              : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          {st}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                  {(['OBC-NCL', 'SC', 'ST', 'EWS', 'PwBD', 'ExServicemen'] as const).map((cat) => (
                    <div key={cat}>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1 truncate">
                        +{cat} (y)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        value={draft.ageRelaxations[cat]}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            ageRelaxations: {
                              ...p.ageRelaxations,
                              [cat]: Math.max(0, Number(e.target.value) || 0),
                            },
                          }))
                        }
                        className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-mono"
                      />
                    </div>
                  ))}
                </div>

                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Required Course & Specialization
                    </label>
                    <input
                      type="text"
                      value={draft.courseAndBranchRequirements}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, courseAndBranchRequirements: e.target.value }))
                      }
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Eligible States
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={eligibleStatesMode}
                        onChange={(e) =>
                          setEligibleStatesMode(e.target.value as 'All India' | 'Specific')
                        }
                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm shrink-0"
                      >
                        <option value="All India">All India</option>
                        <option value="Specific">Specific states</option>
                      </select>
                      {eligibleStatesMode === 'Specific' && (
                        <input
                          type="text"
                          value={eligibleStatesCsv}
                          onChange={(e) => setEligibleStatesCsv(e.target.value)}
                          placeholder="Maharashtra, Gujarat"
                          className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                        />
                      )}
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Experience Required (years)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={40}
                      step="0.5"
                      value={draft.experienceRequiredYears}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          experienceRequiredYears: Math.max(0, Number(e.target.value) || 0),
                        }))
                      }
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Gender Restriction
                    </label>
                    <select
                      value={draft.genderRestriction}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          genderRestriction: e.target.value as JobNotification['genderRestriction'],
                        }))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      <option value="Any">Any</option>
                      <option value="Male Only">Male Only</option>
                      <option value="Female Only">Female Only</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Min % (General / Reserved)
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={draft.minPercentageGeneral}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            minPercentageGeneral: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                        placeholder="Gen %"
                        className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                      />
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={draft.minPercentageReserved}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            minPercentageReserved: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                        placeholder="Res %"
                        className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
                      />
                    </div>
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="inline-flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={draft.allowsFinalYear}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, allowsFinalYear: e.target.checked }))
                        }
                      />
                      Final-year students eligible
                    </label>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Required Skills (comma-separated)
                  </label>
                  <input
                    type="text"
                    value={skillsText}
                    onChange={(e) => setSkillsText(e.target.value)}
                    placeholder="MS Office, Typing 35 WPM, Python"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Selection Process (one stage per line)
                    </label>
                    <textarea
                      rows={3}
                      value={stagesText}
                      onChange={(e) => setStagesText(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Required Documents (one per line)
                    </label>
                    <textarea
                      rows={3}
                      value={docsText}
                      onChange={(e) => setDocsText(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Notification Summary
                  </label>
                  <textarea
                    rows={3}
                    value={draft.summary}
                    onChange={(e) => setDraft((p) => ({ ...p, summary: e.target.value }))}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              </fieldset>

              {/* Section 4: Official Evidence & Verification Gate */}
              <fieldset className="space-y-4">
                <legend className="font-display text-sm font-semibold text-slate-900 border-b border-slate-200 pb-2 w-full flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-700" />
                  4. Official evidence, verification status & publishing
                </legend>
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Verification Status *
                    </label>
                    <select
                      value={draft.verificationStatus}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          verificationStatus: e.target.value as JobNotification['verificationStatus'],
                        }))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {VERIFICATION_STATUSES.map((vs) => (
                        <option key={vs} value={vs}>
                          {vs}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Recruitment Status *
                    </label>
                    <select
                      value={draft.recruitmentStatus}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          recruitmentStatus: e.target.value as JobNotification['recruitmentStatus'],
                        }))
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {RECRUITMENT_STATUSES.map((rs) => (
                        <option key={rs} value={rs}>
                          {rs}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Official Source URL {isVerifiedStatus ? '*' : ''}
                    </label>
                    <input
                      type="url"
                      value={draft.officialUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, officialUrl: e.target.value }))}
                      placeholder="https://upsc.gov.in/..."
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.officialUrl && (
                      <p className="text-xs text-red-700 mt-1">{errors.officialUrl}</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Official Notification PDF URL {isVerifiedStatus ? '*' : ''}
                    </label>
                    <input
                      type="url"
                      value={draft.officialPdfUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, officialPdfUrl: e.target.value }))}
                      placeholder="https://.../notification.pdf"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.officialPdfUrl && (
                      <p className="text-xs text-red-700 mt-1">{errors.officialPdfUrl}</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Official Application URL
                    </label>
                    <input
                      type="url"
                      value={draft.applicationUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, applicationUrl: e.target.value }))}
                      placeholder="https://..."
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.applicationUrl && (
                      <p className="text-xs text-red-700 mt-1">{errors.applicationUrl}</p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Last Verified Date {isVerifiedStatus ? '*' : ''}
                    </label>
                    <input
                      type="date"
                      value={draft.lastVerifiedDate}
                      onChange={(e) => setDraft((p) => ({ ...p, lastVerifiedDate: e.target.value }))}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    {errors.lastVerifiedDate && (
                      <p className="text-xs text-red-700 mt-1">{errors.lastVerifiedDate}</p>
                    )}
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Verification Notes
                    </label>
                    <textarea
                      rows={2}
                      value={draft.verificationNotes ?? ''}
                      onChange={(e) => setDraft((p) => ({ ...p, verificationNotes: e.target.value }))}
                      placeholder="Corrigendum notes, PDF page references, or pending verification checklist..."
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      History Log Note
                    </label>
                    <input
                      type="text"
                      value={actionNote}
                      onChange={(e) => setActionNote(e.target.value)}
                      maxLength={300}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                  </div>
                  <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3.5">
                    <label className="inline-flex items-center gap-2.5 text-sm font-medium text-slate-800">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.isPublished)}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, isPublished: e.target.checked }))
                        }
                      />
                      Publish notification to authenticated users
                    </label>
                    <span className="text-[11px] text-slate-500">
                      Reviewer: {actor.email || actor.uid}
                    </span>
                  </div>
                </div>
              </fieldset>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-slate-200 bg-slate-50/70 flex items-center justify-end gap-3 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-700 border border-slate-300 bg-white rounded-lg hover:bg-slate-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            {mode === 'create' ? 'Save notification' : 'Save changes'}
          </button>
        </div>
      </form>
    </div>
  );
}
