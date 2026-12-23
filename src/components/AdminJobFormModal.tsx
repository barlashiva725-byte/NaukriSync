import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eye,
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
import { Button, inputBaseClasses } from './ui';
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
  onSave: (
    job: JobNotification,
    actionNote: string
  ) => Promise<{ ok: boolean; error?: string }>;
}

const labelClass = 'block text-xs font-medium text-[#334155] dark:text-[#CBD5E1] mb-1';
const legendClass =
  'font-display text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9] border-b border-[#E2E8F0] dark:border-[#334155] pb-2 w-full';
const errorTextClass = 'text-xs text-[#B91C1C] dark:text-red-400 mt-1';
const fieldClass = `${inputBaseClasses} py-2`;
const fieldMonoClass = `${inputBaseClasses} py-2 font-mono`;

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
  const [saveError, setSaveError] = useState<string | null>(null);
  const dialogFormRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const prevFocused = document.activeElement as HTMLElement | null;
    const getFocusable = () => {
      const container = dialogFormRef.current;
      if (!container) return [] as HTMLElement[];
      return Array.from(
        container.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    };

    const focusTimer = window.setTimeout(() => {
      const items = getFocusable();
      if (items.length > 0 && dialogFormRef.current && !dialogFormRef.current.contains(document.activeElement)) {
        items[0].focus();
      }
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'Tab') {
        const items = getFocusable();
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey) {
          if (document.activeElement === first || !dialogFormRef.current?.contains(document.activeElement)) {
            event.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !dialogFormRef.current?.contains(document.activeElement)) {
            event.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      if (prevFocused && typeof prevFocused.focus === 'function') {
        prevFocused.focus();
      }
    };
  }, [onClose, saving]);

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
    if (saving) return;
    setSaveError(null);
    const candidate = buildCandidateJob();
    const result = validateJobForm(candidate, actor);
    if (!result.valid) {
      setErrors(result.errors);
      setTab('form');
      return;
    }
    setErrors({});
    const outcome = await onSave(
      candidate,
      actionNote.trim() || (mode === 'create' ? 'Created record' : 'Updated record')
    );
    if (!outcome.ok) {
      setSaveError(
        outcome.error || 'Could not save this notification. Your changes are preserved—please try again.'
      );
    }
  };

  const isVerifiedStatus = draft.verificationStatus === 'Verified Official Notification';
  const previewJob = buildCandidateJob();

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-job-form-title"
    >
      <div
        className="fixed inset-0 bg-[#0B1220]/60 backdrop-blur-[1px]"
        onClick={saving ? undefined : onClose}
        aria-hidden="true"
      />
      <form
        ref={dialogFormRef}
        onSubmit={(e) => void handleSubmit(e)}
        className="relative w-full max-w-4xl max-h-[92vh] bg-white dark:bg-[#18253D] rounded-2xl border border-[#E2E8F0] dark:border-[#334155] flex flex-col overflow-hidden shadow-xl sp-animate-in"
      >
        {/* Header */}
        <div className="px-5 sm:px-6 py-4 border-b border-[#E2E8F0] dark:border-[#334155] flex items-center justify-between gap-4 shrink-0">
          <div>
            <h2
              id="admin-job-form-title"
              className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]"
            >
              {mode === 'create' ? 'Add Recruitment Notification' : 'Edit Recruitment Notification'}
            </h2>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
              Only mark as Verified Official Notification when official source URL, PDF URL, and verification date are confirmed.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            aria-label="Close form"
            className="p-2 rounded-lg text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] hover:text-[#142D4E] dark:hover:text-[#F1F5F9] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] disabled:opacity-50"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form / Preview switch */}
        <div className="px-5 sm:px-6 py-2.5 border-b border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="inline-flex items-center gap-1 p-1 bg-[#E2E8F0]/80 dark:bg-[#1E2F4B] rounded-lg" role="tablist" aria-label="Form view mode">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'form'}
              onClick={() => setTab('form')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                tab === 'form'
                  ? 'bg-white dark:bg-[#18253D] text-[#142D4E] dark:text-[#F1F5F9] shadow-sm'
                  : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#142D4E] dark:hover:text-[#F1F5F9]'
              }`}
            >
              <PenLine className="w-3.5 h-3.5" />
              Edit details
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'preview'}
              onClick={() => setTab('preview')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                tab === 'preview'
                  ? 'bg-white dark:bg-[#18253D] text-[#142D4E] dark:text-[#F1F5F9] shadow-sm'
                  : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#142D4E] dark:hover:text-[#F1F5F9]'
              }`}
            >
              <Eye className="w-3.5 h-3.5" />
              Preview
            </button>
          </div>
          {Object.keys(errors).length > 0 && (
            <span className="text-xs font-medium text-[#B91C1C] dark:text-red-400" role="alert">
              {Object.keys(errors).length} field(s) need attention
            </span>
          )}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-6">
          {saveError && (
            <div
              role="alert"
              className="rounded-xl border border-[#FECACA] dark:border-[#991B1B]/60 bg-[#FEF2F2] dark:bg-[#7F1D1D]/25 px-4 py-3 text-sm text-[#991B1B] dark:text-[#FCA5A5] leading-relaxed"
            >
              <div className="font-semibold">Unable to save notification</div>
              <div className="text-xs mt-0.5">{saveError}</div>
            </div>
          )}
          {/* Duplicate Warning */}
          {duplicates.length > 0 && (
            <div className="border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/35 rounded-xl p-4 space-y-2" role="alert">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                Possible duplicate notification detected ({duplicates.length})
              </div>
              <ul className="space-y-1 text-xs text-amber-900 dark:text-amber-200">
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
              <div className="border border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] rounded-xl p-5 space-y-2">
                <div className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                  {previewJob.organization}
                  {previewJob.department ? ` · ${previewJob.department}` : ''}
                  {previewJob.advtNumber ? ` · ${previewJob.advtNumber}` : ''}
                </div>
                <h3 className="font-display text-xl font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                  {previewJob.title || 'Untitled notification'}
                </h3>
                <div className="flex flex-wrap gap-2 text-xs text-[#475569] dark:text-[#CBD5E1]">
                  <span>{previewJob.recruitmentCategory}</span>
                  <span>·</span>
                  <span>{previewJob.level} Level</span>
                  <span>·</span>
                  <span>
                    {previewJob.state}
                    {previewJob.district ? `, ${previewJob.district}` : ''}
                  </span>
                  <span>·</span>
                  <span className="font-medium text-[#142D4E] dark:text-[#F1F5F9]">
                    {previewJob.verificationStatus}
                  </span>
                  <span>·</span>
                  <span>{previewJob.isPublished ? 'Published (visible to users)' : 'Unpublished draft'}</span>
                </div>
              </div>

              <dl className="grid sm:grid-cols-3 gap-4 border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-5 bg-white dark:bg-[#18253D]">
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Vacancies</dt>
                  <dd className="font-mono font-medium text-[#142D4E] dark:text-[#F1F5F9] mt-0.5">
                    {previewJob.vacancies === null ? 'Refer notice' : previewJob.vacancies.toLocaleString('en-IN')}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Pay Scale</dt>
                  <dd className="text-[#142D4E] dark:text-[#F1F5F9] mt-0.5">{previewJob.payScale || '—'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Application Window</dt>
                  <dd className="text-[#142D4E] dark:text-[#F1F5F9] mt-0.5 tabular-nums">
                    {previewJob.applicationStartDate ? formatIndianDate(previewJob.applicationStartDate) : '—'} –{' '}
                    {previewJob.applicationEndDate ? formatIndianDate(previewJob.applicationEndDate) : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Qualification</dt>
                  <dd className="text-[#142D4E] dark:text-[#F1F5F9] mt-0.5">
                    {previewJob.minEducation} ({previewJob.allowedStreams.join(', ')})
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Age Limit (General)</dt>
                  <dd className="font-mono text-[#142D4E] dark:text-[#F1F5F9] mt-0.5">
                    {previewJob.minAge ?? '—'}–{previewJob.maxAgeGeneral ?? '—'} yrs
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-[#64748B] dark:text-[#94A3B8]">Fee (Gen / OBC / SC-ST)</dt>
                  <dd className="font-mono text-[#142D4E] dark:text-[#F1F5F9] mt-0.5">
                    {previewJob.feeGeneral ?? '—'} / {previewJob.feeOBC ?? '—'} / {previewJob.feeSCST ?? '—'}
                  </dd>
                </div>
              </dl>

              {previewJob.summary && (
                <div className="border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-5 bg-white dark:bg-[#18253D]">
                  <div className="text-xs font-semibold text-[#334155] dark:text-[#CBD5E1] mb-1">Summary</div>
                  <p className="text-[#334155] dark:text-[#CBD5E1] whitespace-pre-line">{previewJob.summary}</p>
                </div>
              )}

              <div className="border border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] rounded-xl p-5 text-xs space-y-1.5 text-[#475569] dark:text-[#CBD5E1] break-all">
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
                <legend className={legendClass}>
                  1. Core identification &amp; recruiting body
                </legend>
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="admin-sourceId" className={labelClass}>
                      Recruitment source portal (optional helper)
                    </label>
                    <select
                      id="admin-sourceId"
                      value={draft.sourceId}
                      onChange={(e) => handleSourceSelect(e.target.value)}
                      className={fieldClass}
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
                    <label htmlFor="admin-jobId" className={labelClass}>
                      Job ID (slug) *
                    </label>
                    <div className="flex gap-2">
                      <input
                        id="admin-jobId"
                        type="text"
                        disabled={mode === 'edit'}
                        value={draft.id}
                        onChange={(e) => setDraft((p) => ({ ...p, id: e.target.value }))}
                        placeholder="e.g. ssc-cgl-2026-notification"
                        className={fieldMonoClass}
                      />
                      {mode === 'create' && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            setDraft((p) => ({
                              ...p,
                              id: slugifyJobId(p.shortOrg || p.organization, p.title, p.applicationEndDate),
                            }))
                          }
                        >
                          Generate
                        </Button>
                      )}
                    </div>
                    {errors.id && <p className={errorTextClass}>{errors.id}</p>}
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="admin-title" className={labelClass}>
                      Job Title *
                    </label>
                    <input
                      id="admin-title"
                      type="text"
                      value={draft.title}
                      onChange={(e) => setDraft((p) => ({ ...p, title: e.target.value }))}
                      placeholder="Official exam or recruitment notification title"
                      className={fieldClass}
                    />
                    {errors.title && <p className={errorTextClass}>{errors.title}</p>}
                  </div>
                  <div>
                    <label htmlFor="admin-organization" className={labelClass}>
                      Recruiting Organization *
                    </label>
                    <input
                      id="admin-organization"
                      type="text"
                      value={draft.organization}
                      onChange={(e) => setDraft((p) => ({ ...p, organization: e.target.value }))}
                      className={fieldClass}
                    />
                    {errors.organization && <p className={errorTextClass}>{errors.organization}</p>}
                  </div>
                  <div>
                    <label htmlFor="admin-shortOrg" className={labelClass}>
                      Short Organization Code
                    </label>
                    <input
                      id="admin-shortOrg"
                      type="text"
                      value={draft.shortOrg}
                      onChange={(e) => setDraft((p) => ({ ...p, shortOrg: e.target.value }))}
                      placeholder="e.g. UPSC, SSC, RRB"
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-department" className={labelClass}>
                      Department
                    </label>
                    <input
                      id="admin-department"
                      type="text"
                      value={draft.department ?? ''}
                      onChange={(e) => setDraft((p) => ({ ...p, department: e.target.value }))}
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-postName" className={labelClass}>
                      Post Name
                    </label>
                    <input
                      id="admin-postName"
                      type="text"
                      value={draft.postName ?? ''}
                      onChange={(e) => setDraft((p) => ({ ...p, postName: e.target.value }))}
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-recruitmentCategory" className={labelClass}>
                      Recruitment Category *
                    </label>
                    <select
                      id="admin-recruitmentCategory"
                      value={draft.recruitmentCategory}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          recruitmentCategory: e.target.value as RecruitmentCategory,
                        }))
                      }
                      className={fieldClass}
                    >
                      {RECRUITMENT_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="admin-advtNumber" className={labelClass}>
                      Advertisement / Notice Number
                    </label>
                    <input
                      id="admin-advtNumber"
                      type="text"
                      value={draft.advtNumber}
                      onChange={(e) => setDraft((p) => ({ ...p, advtNumber: e.target.value }))}
                      className={fieldMonoClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-level" className={labelClass}>
                      Government Level *
                    </label>
                    <select
                      id="admin-level"
                      value={draft.level}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, level: e.target.value as JobNotification['level'] }))
                      }
                      className={fieldClass}
                    >
                      {JOB_LEVELS.map((l) => (
                        <option key={l} value={l}>
                          {l} Government
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="admin-state" className={labelClass}>
                      State / UT *
                    </label>
                    <select
                      id="admin-state"
                      value={draft.state}
                      onChange={(e) => setDraft((p) => ({ ...p, state: e.target.value }))}
                      className={fieldClass}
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
                    <label htmlFor="admin-district" className={labelClass}>
                      District (if applicable)
                    </label>
                    <input
                      id="admin-district"
                      type="text"
                      value={draft.district}
                      onChange={(e) => setDraft((p) => ({ ...p, district: e.target.value }))}
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-jobLocation" className={labelClass}>
                      Job Location Display
                    </label>
                    <input
                      id="admin-jobLocation"
                      type="text"
                      value={draft.jobLocation}
                      onChange={(e) => setDraft((p) => ({ ...p, jobLocation: e.target.value }))}
                      className={fieldClass}
                    />
                  </div>
                </div>
              </fieldset>

              {/* Section 2: Vacancies, Pay, Fees & Dates */}
              <fieldset className="space-y-4">
                <legend className={legendClass}>
                  2. Vacancies, salary, fees &amp; important dates
                </legend>
                <div className="grid sm:grid-cols-3 gap-4">
                  <div>
                    <label htmlFor="admin-vacancies" className={labelClass}>
                      Total Vacancies
                    </label>
                    <input
                      id="admin-vacancies"
                      type="number"
                      min={0}
                      value={draft.vacancies ?? ''}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, vacancies: parseOptionalNumber(e.target.value) }))
                      }
                      placeholder="Leave blank if unconfirmed"
                      className={fieldMonoClass}
                    />
                    {errors.vacancies && <p className={errorTextClass}>{errors.vacancies}</p>}
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="admin-payScale" className={labelClass}>
                      Salary / Pay Scale
                    </label>
                    <input
                      id="admin-payScale"
                      type="text"
                      value={draft.payScale}
                      onChange={(e) => setDraft((p) => ({ ...p, payScale: e.target.value }))}
                      placeholder="e.g. Pay Level 7 (₹44,900 – ₹1,42,400)"
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-publicationDate" className={labelClass}>
                      Publication Date
                    </label>
                    <input
                      id="admin-publicationDate"
                      type="date"
                      value={draft.publicationDate}
                      onChange={(e) => setDraft((p) => ({ ...p, publicationDate: e.target.value }))}
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-applicationStartDate" className={labelClass}>
                      Application Start Date *
                    </label>
                    <input
                      id="admin-applicationStartDate"
                      type="date"
                      value={draft.applicationStartDate}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, applicationStartDate: e.target.value }))
                      }
                      className={fieldClass}
                    />
                    {errors.applicationStartDate && (
                      <p className={errorTextClass}>{errors.applicationStartDate}</p>
                    )}
                  </div>
                  <div>
                    <label htmlFor="admin-applicationEndDate" className={labelClass}>
                      Application Closing Date *
                    </label>
                    <input
                      id="admin-applicationEndDate"
                      type="date"
                      value={draft.applicationEndDate}
                      onChange={(e) => setDraft((p) => ({ ...p, applicationEndDate: e.target.value }))}
                      className={fieldClass}
                    />
                    {errors.applicationEndDate && (
                      <p className={errorTextClass}>{errors.applicationEndDate}</p>
                    )}
                  </div>
                  <div>
                    <label htmlFor="admin-ageCutoffDate" className={labelClass}>
                      Age Cutoff Date *
                    </label>
                    <input
                      id="admin-ageCutoffDate"
                      type="date"
                      value={draft.ageCutoffDate}
                      onChange={(e) => setDraft((p) => ({ ...p, ageCutoffDate: e.target.value }))}
                      className={fieldClass}
                    />
                    {errors.ageCutoffDate && (
                      <p className={errorTextClass}>{errors.ageCutoffDate}</p>
                    )}
                  </div>
                  <div>
                    <label htmlFor="admin-educationCutoffDate" className={labelClass}>
                      Education Cutoff Date
                    </label>
                    <input
                      id="admin-educationCutoffDate"
                      type="date"
                      value={draft.educationCutoffDate}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, educationCutoffDate: e.target.value }))
                      }
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-examDateLabel" className={labelClass}>
                      Exam Date Label
                    </label>
                    <input
                      id="admin-examDateLabel"
                      type="text"
                      value={draft.examDateLabel}
                      onChange={(e) => setDraft((p) => ({ ...p, examDateLabel: e.target.value }))}
                      placeholder="e.g. To be notified"
                      className={fieldClass}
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
                      <label htmlFor={`admin-${field}`} className={labelClass}>{label}</label>
                      <input
                        id={`admin-${field}`}
                        type="number"
                        min={0}
                        value={draft[field] ?? ''}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, [field]: parseOptionalNumber(e.target.value) }))
                        }
                        className={fieldMonoClass}
                      />
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap gap-5 text-xs text-[#334155] dark:text-[#CBD5E1]">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.feeFemaleExempt}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, feeFemaleExempt: e.target.checked }))
                      }
                      className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                    />
                    Female fee exempt
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.feePwBDExempt}
                      onChange={(e) => setDraft((p) => ({ ...p, feePwBDExempt: e.target.checked }))}
                      className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                    />
                    PwBD fee exempt
                  </label>
                </div>
              </fieldset>

              {/* Section 3: Eligibility & Age Relaxations */}
              <fieldset className="space-y-4">
                <legend className={legendClass}>
                  3. Eligibility, age limits &amp; qualifications
                </legend>
                <div className="grid sm:grid-cols-3 gap-4">
                  <div>
                    <label htmlFor="admin-minEducation" className={labelClass}>
                      Min Qualification *
                    </label>
                    <select
                      id="admin-minEducation"
                      value={draft.minEducation}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          minEducation: e.target.value as Exclude<EducationLevel, ''>,
                        }))
                      }
                      className={fieldClass}
                    >
                      {EDUCATION_LEVELS.map((ed) => (
                        <option key={ed} value={ed}>
                          {ed}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="admin-minAge" className={labelClass}>
                      Min Age (yrs)
                    </label>
                    <input
                      id="admin-minAge"
                      type="number"
                      min={14}
                      max={65}
                      value={draft.minAge ?? ''}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, minAge: parseOptionalNumber(e.target.value) }))
                      }
                      className={fieldMonoClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-maxAgeGeneral" className={labelClass}>
                      Max Age General (yrs)
                    </label>
                    <input
                      id="admin-maxAgeGeneral"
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
                      className={fieldMonoClass}
                    />
                    {errors.maxAgeGeneral && (
                      <p className={errorTextClass}>{errors.maxAgeGeneral}</p>
                    )}
                  </div>
                </div>

                <div>
                  <div className={labelClass}>Allowed streams</div>
                  <div className="flex flex-wrap gap-2">
                    {DEGREE_STREAMS.map((st) => {
                      const active = draft.allowedStreams.includes(st);
                      return (
                        <button
                          key={st}
                          type="button"
                          aria-pressed={active}
                          onClick={() => toggleStream(st)}
                          className={`px-2.5 py-1.5 text-xs rounded-lg border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] ${
                            active
                              ? 'border-[#2563EB] bg-[#EFF6FF] dark:bg-blue-950/50 text-[#1D4ED8] dark:text-blue-300 font-medium'
                              : 'border-[#CBD5E1] dark:border-[#475569] bg-white dark:bg-[#111B2E] text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B]'
                          }`}
                        >
                          {st}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-2.5">
                  {(['OBC-NCL', 'SC', 'ST', 'EWS', 'PwBD', 'ExServicemen'] as const).map((cat) => (
                    <div key={cat}>
                      <label htmlFor={`admin-relax-${cat}`} className="block text-[11px] font-medium text-[#475569] dark:text-[#CBD5E1] mb-1 truncate">
                        +{cat} (y)
                      </label>
                      <input
                        id={`admin-relax-${cat}`}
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
                        className={`${inputBaseClasses} py-1.5 px-2.5 text-xs font-mono`}
                      />
                    </div>
                  ))}
                </div>

                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="admin-courseAndBranch" className={labelClass}>
                      Required Course &amp; Specialization
                    </label>
                    <input
                      id="admin-courseAndBranch"
                      type="text"
                      value={draft.courseAndBranchRequirements}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, courseAndBranchRequirements: e.target.value }))
                      }
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-eligibleStatesMode" className={labelClass}>
                      Eligible States
                    </label>
                    <div className="flex gap-2">
                      <select
                        id="admin-eligibleStatesMode"
                        value={eligibleStatesMode}
                        onChange={(e) =>
                          setEligibleStatesMode(e.target.value as 'All India' | 'Specific')
                        }
                        className={`${inputBaseClasses} py-2 w-auto shrink-0`}
                      >
                        <option value="All India">All India</option>
                        <option value="Specific">Specific states</option>
                      </select>
                      {eligibleStatesMode === 'Specific' && (
                        <input
                          type="text"
                          aria-label="Eligible state names, comma-separated"
                          value={eligibleStatesCsv}
                          onChange={(e) => setEligibleStatesCsv(e.target.value)}
                          placeholder="Maharashtra, Gujarat"
                          className={fieldClass}
                        />
                      )}
                    </div>
                  </div>
                  <div>
                    <label htmlFor="admin-experienceRequiredYears" className={labelClass}>
                      Experience Required (years)
                    </label>
                    <input
                      id="admin-experienceRequiredYears"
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
                      className={fieldMonoClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-genderRestriction" className={labelClass}>
                      Gender Restriction
                    </label>
                    <select
                      id="admin-genderRestriction"
                      value={draft.genderRestriction}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          genderRestriction: e.target.value as JobNotification['genderRestriction'],
                        }))
                      }
                      className={fieldClass}
                    >
                      <option value="Any">Any</option>
                      <option value="Male Only">Male Only</option>
                      <option value="Female Only">Female Only</option>
                    </select>
                  </div>
                  <div>
                    <div className={labelClass}>Min % (General / Reserved)</div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="number"
                        aria-label="Minimum percentage for General category"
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
                        className={fieldMonoClass}
                      />
                      <input
                        type="number"
                        aria-label="Minimum percentage for Reserved categories"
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
                        className={fieldMonoClass}
                      />
                    </div>
                  </div>
                  <div className="flex items-end pb-2">
                    <label className="inline-flex items-center gap-2 text-xs text-[#334155] dark:text-[#CBD5E1] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={draft.allowsFinalYear}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, allowsFinalYear: e.target.checked }))
                        }
                        className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                      />
                      Final-year students eligible
                    </label>
                  </div>
                </div>

                <div>
                  <label htmlFor="admin-skills" className={labelClass}>
                    Required Skills (comma-separated)
                  </label>
                  <input
                    id="admin-skills"
                    type="text"
                    value={skillsText}
                    onChange={(e) => setSkillsText(e.target.value)}
                    placeholder="MS Office, Typing 35 WPM, Python"
                    className={fieldClass}
                  />
                </div>
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="admin-stages" className={labelClass}>
                      Selection Process (one stage per line)
                    </label>
                    <textarea
                      id="admin-stages"
                      rows={3}
                      value={stagesText}
                      onChange={(e) => setStagesText(e.target.value)}
                      className={fieldClass}
                    />
                  </div>
                  <div>
                    <label htmlFor="admin-docs" className={labelClass}>
                      Required Documents (one per line)
                    </label>
                    <textarea
                      id="admin-docs"
                      rows={3}
                      value={docsText}
                      onChange={(e) => setDocsText(e.target.value)}
                      className={fieldClass}
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="admin-summary" className={labelClass}>
                    Notification Summary
                  </label>
                  <textarea
                    id="admin-summary"
                    rows={3}
                    value={draft.summary}
                    onChange={(e) => setDraft((p) => ({ ...p, summary: e.target.value }))}
                    className={fieldClass}
                  />
                </div>
              </fieldset>

              {/* Section 4: Official Evidence & Verification Gate */}
              <fieldset className="space-y-4">
                <legend className={`${legendClass} flex items-center gap-2`}>
                  <ShieldCheck className="w-4 h-4 text-[#15803D] dark:text-emerald-400" />
                  4. Official evidence, verification status &amp; publishing
                </legend>
                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="admin-verificationStatus" className={labelClass}>
                      Verification Status *
                    </label>
                    <select
                      id="admin-verificationStatus"
                      value={draft.verificationStatus}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          verificationStatus: e.target.value as JobNotification['verificationStatus'],
                        }))
                      }
                      className={fieldClass}
                    >
                      {VERIFICATION_STATUSES.map((vs) => (
                        <option key={vs} value={vs}>
                          {vs}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="admin-recruitmentStatus" className={labelClass}>
                      Recruitment Status *
                    </label>
                    <select
                      id="admin-recruitmentStatus"
                      value={draft.recruitmentStatus}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          recruitmentStatus: e.target.value as JobNotification['recruitmentStatus'],
                        }))
                      }
                      className={fieldClass}
                    >
                      {RECRUITMENT_STATUSES.map((rs) => (
                        <option key={rs} value={rs}>
                          {rs}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="admin-officialUrl" className={labelClass}>
                      Official Source URL {isVerifiedStatus ? '*' : ''}
                    </label>
                    <input
                      id="admin-officialUrl"
                      type="url"
                      value={draft.officialUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, officialUrl: e.target.value }))}
                      placeholder="https://upsc.gov.in/..."
                      className={fieldClass}
                    />
                    {errors.officialUrl && <p className={errorTextClass}>{errors.officialUrl}</p>}
                  </div>
                  <div>
                    <label htmlFor="admin-officialPdfUrl" className={labelClass}>
                      Official Notification PDF URL {isVerifiedStatus ? '*' : ''}
                    </label>
                    <input
                      id="admin-officialPdfUrl"
                      type="url"
                      value={draft.officialPdfUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, officialPdfUrl: e.target.value }))}
                      placeholder="https://.../notification.pdf"
                      className={fieldClass}
                    />
                    {errors.officialPdfUrl && <p className={errorTextClass}>{errors.officialPdfUrl}</p>}
                  </div>
                  <div>
                    <label htmlFor="admin-applicationUrl" className={labelClass}>
                      Official Application URL
                    </label>
                    <input
                      id="admin-applicationUrl"
                      type="url"
                      value={draft.applicationUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, applicationUrl: e.target.value }))}
                      placeholder="https://..."
                      className={fieldClass}
                    />
                    {errors.applicationUrl && <p className={errorTextClass}>{errors.applicationUrl}</p>}
                  </div>
                  <div>
                    <label htmlFor="admin-lastVerifiedDate" className={labelClass}>
                      Last Verified Date {isVerifiedStatus ? '*' : ''}
                    </label>
                    <input
                      id="admin-lastVerifiedDate"
                      type="date"
                      value={draft.lastVerifiedDate}
                      onChange={(e) => setDraft((p) => ({ ...p, lastVerifiedDate: e.target.value }))}
                      className={fieldClass}
                    />
                    {errors.lastVerifiedDate && <p className={errorTextClass}>{errors.lastVerifiedDate}</p>}
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="admin-verificationNotes" className={labelClass}>
                      Verification Notes
                    </label>
                    <textarea
                      id="admin-verificationNotes"
                      rows={2}
                      value={draft.verificationNotes ?? ''}
                      onChange={(e) => setDraft((p) => ({ ...p, verificationNotes: e.target.value }))}
                      placeholder="Corrigendum notes, PDF page references, or pending verification checklist..."
                      className={fieldClass}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="admin-actionNote" className={labelClass}>
                      History Log Note
                    </label>
                    <input
                      id="admin-actionNote"
                      type="text"
                      value={actionNote}
                      onChange={(e) => setActionNote(e.target.value)}
                      maxLength={300}
                      className={fieldClass}
                    />
                  </div>
                  <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 bg-[#F8FAFC] dark:bg-[#111B2E] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-3.5">
                    <label className="inline-flex items-center gap-2.5 text-sm font-medium text-[#142D4E] dark:text-[#F1F5F9] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(draft.isPublished)}
                        onChange={(e) =>
                          setDraft((p) => ({ ...p, isPublished: e.target.checked }))
                        }
                        className="h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                      />
                      Publish notification to authenticated users
                    </label>
                    <span className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                      Reviewer: {actor.email || actor.uid}
                    </span>
                  </div>
                </div>
              </fieldset>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 sm:px-6 py-4 border-t border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] flex items-center justify-end gap-3 shrink-0">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving}>
            {mode === 'create' ? 'Save notification' : 'Save changes'}
          </Button>
        </div>
      </form>
    </div>
  );
}
