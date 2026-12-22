import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  BellOff,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  History,
  Info,
  Loader2,
  Save,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  ApplicationStage,
  DataVerificationStatus,
  EligibilityResult,
  JobNotification,
  JobTrackingRecord,
} from '../types';
import { formatIndianDate } from '../utils/eligibility';
import { isSafeHttpUrl } from '../utils/jobValidation';

const STAGE_OPTIONS: { value: ApplicationStage; label: string }[] = [
  { value: 'none', label: 'Not tracking' },
  { value: 'saved', label: 'Saved' },
  { value: 'preparing', label: 'Preparing' },
  { value: 'applied', label: 'Applied' },
  { value: 'admit_card', label: 'Admit card out' },
  { value: 'result', label: 'Result stage' },
];

interface JobDetailViewProps {
  job: JobNotification;
  result: EligibilityResult;
  tracking?: JobTrackingRecord;
  saving: boolean;
  backLabel: string;
  onBack: () => void;
  onToggleSave: (jobId: string) => Promise<void>;
  onSaveTracking: (
    jobId: string,
    next: {
      stage: ApplicationStage;
      reminderEnabled: boolean;
      notes: string;
      submissionDate?: string;
    }
  ) => Promise<void>;
}

function verificationBannerStyle(status: DataVerificationStatus): {
  box: string;
  text: string;
  label: string;
  desc: string;
} {
  if (status === 'Verified Official Notification') {
    return {
      box: 'border-emerald-200 bg-emerald-50/70',
      text: 'text-emerald-800',
      label: 'Verified Official Notification',
      desc: 'Reviewed against the official recruitment source URL and notification PDF.',
    };
  }
  if (status === 'Pending Verification') {
    return {
      box: 'border-amber-200 bg-amber-50/70',
      text: 'text-amber-900',
      label: 'Pending Verification',
      desc: 'Awaiting administrator verification against the official PDF before being treated as live.',
    };
  }
  if (status === 'Expired') {
    return {
      box: 'border-slate-200 bg-slate-100/80',
      text: 'text-slate-700',
      label: 'Expired Notification',
      desc: 'The application deadline for this recruitment has passed.',
    };
  }
  if (status === 'Cancelled') {
    return {
      box: 'border-red-200 bg-red-50/70',
      text: 'text-red-800',
      label: 'Cancelled Notification',
      desc: 'This recruitment notification was marked cancelled.',
    };
  }
  return {
    box: 'border-amber-200 bg-amber-50/60',
    text: 'text-amber-900',
    label: 'Sample / Demo Data',
    desc: 'Illustrative reference record only. Do not rely on sample vacancies, dates, or fees — always verify on the official government website.',
  };
}

function formatMoney(fee: number | null): string {
  if (fee === null) return 'Verify in PDF';
  return fee === 0 ? '₹0 (Exempt)' : `₹${fee.toLocaleString('en-IN')}`;
}

export function JobDetailView({
  job,
  result,
  tracking,
  saving,
  backLabel,
  onBack,
  onToggleSave,
  onSaveTracking,
}: JobDetailViewProps) {
  const [stage, setStage] = useState<ApplicationStage>('none');
  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [notes, setNotes] = useState('');
  const [submissionDate, setSubmissionDate] = useState('');

  useEffect(() => {
    setStage(tracking?.stage ?? 'none');
    setReminderEnabled(Boolean(tracking?.reminderEnabled));
    setNotes(tracking?.notes ?? '');
    setSubmissionDate(tracking?.submissionDate ?? '');
  }, [job.id, tracking]);

  const isSaved = Boolean(tracking && tracking.stage !== 'none');
  const showSubmissionDate = stage === 'applied' || stage === 'admit_card' || stage === 'result';
  const banner = verificationBannerStyle(job.verificationStatus);

  const safePdfUrl = isSafeHttpUrl(job.officialPdfUrl) ? job.officialPdfUrl : '';
  const safeOfficialUrl = isSafeHttpUrl(job.officialUrl) ? job.officialUrl : '';
  const safeApplyUrl = isSafeHttpUrl(job.applicationUrl) ? job.applicationUrl : '';
  const primaryNotificationUrl = safePdfUrl || safeOfficialUrl;

  return (
    <div className="space-y-6">
      {/* Top navigation & quick actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-700 hover:text-slate-900 min-h-[38px]"
        >
          <ArrowLeft className="w-4 h-4" />
          {backLabel}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={() => void onToggleSave(job.id)}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border transition-colors min-h-[38px] ${
              isSaved
                ? 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
            }`}
          >
            {isSaved ? <BookmarkCheck className="w-3.5 h-3.5" /> : <Bookmark className="w-3.5 h-3.5" />}
            {isSaved ? 'Saved' : 'Save Job'}
          </button>

          {primaryNotificationUrl && (
            <a
              href={primaryNotificationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 border border-slate-300 bg-white rounded-lg hover:bg-slate-50 min-h-[38px]"
            >
              <FileText className="w-3.5 h-3.5" />
              View Official Notification
              <ExternalLink className="w-3 h-3 text-slate-400" />
            </a>
          )}

          {safeApplyUrl && (
            <a
              href={safeApplyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 min-h-[38px]"
            >
              Apply on Official Website
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
      </div>

      {/* Header card */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
            <span className="font-medium text-slate-700">{job.organization}</span>
            {job.department && (
              <>
                <span aria-hidden="true">·</span>
                <span>{job.department}</span>
              </>
            )}
            {job.advtNumber && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono">{job.advtNumber}</span>
              </>
            )}
          </div>
          <h1 className="font-display text-2xl sm:text-3xl font-semibold text-slate-900 tracking-tight leading-snug">
            {job.title}
          </h1>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600 pt-0.5">
            <span>{job.recruitmentCategory}</span>
            <span aria-hidden="true">·</span>
            <span>{job.level} Level</span>
            <span aria-hidden="true">·</span>
            <span>
              {job.state}
              {job.district ? `, ${job.district}` : ''}
            </span>
            {job.postName && (
              <>
                <span aria-hidden="true">·</span>
                <span>Post: {job.postName}</span>
              </>
            )}
          </div>
        </div>

        {/* Verification status banner */}
        <div className={`border rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${banner.box}`}>
          <div className="flex items-start gap-2.5">
            {job.verificationStatus === 'Verified Official Notification' ? (
              <ShieldCheck className={`w-4 h-4 shrink-0 mt-0.5 ${banner.text}`} />
            ) : (
              <Info className={`w-4 h-4 shrink-0 mt-0.5 ${banner.text}`} />
            )}
            <div className={`text-xs leading-relaxed ${banner.text}`}>
              <div className="font-semibold">{banner.label}</div>
              <p className="mt-0.5 opacity-90">{banner.desc}</p>
            </div>
          </div>
          <div className="text-[11px] text-slate-600 shrink-0 tabular-nums sm:text-right">
            <div>Status: {job.recruitmentStatus}</div>
            {job.lastVerifiedDate && <div>Verified: {formatIndianDate(job.lastVerifiedDate)}</div>}
            {job.verifiedByEmail && <div>By: {job.verifiedByEmail}</div>}
          </div>
        </div>

        {/* Eligibility summary */}
        <div className="border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            {result.status === 'eligible' ? (
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700">
                <CheckCircle2 className="w-4 h-4" />
                Eligible based on your profile
              </span>
            ) : result.status === 'manual_verification' ? (
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-amber-700">
                <Clock className="w-4 h-4" />
                Manual Verification Required
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-red-700">
                <XCircle className="w-4 h-4" />
                Not Eligible based on current profile
              </span>
            )}
            <p className="text-sm text-slate-700">{result.headlineReason}</p>
            {result.missingInformation.length > 0 && (
              <p className="text-xs text-amber-800">
                Missing profile info: {result.missingInformation.join(', ')}.
              </p>
            )}
          </div>
          <div className="font-mono text-sm font-semibold text-slate-900 tabular-nums shrink-0">
            {result.isClosed ? 'Application Closed' : `${result.daysLeft} days left (IST)`}
          </div>
        </div>
      </div>

      {/* Main 2-column detail grid */}
      <div className="grid lg:grid-cols-3 gap-6">
        {/* Left: Facts, Qualifications, Eligibility, Selection */}
        <div className="lg:col-span-2 space-y-6">
          {/* Key Dates & Numbers */}
          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Key recruitment details
            </h2>
            <dl className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 text-sm">
              <div>
                <dt className="text-xs text-slate-500">Total Vacancies</dt>
                <dd className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                  {job.vacancies === null ? 'Refer notice' : job.vacancies.toLocaleString('en-IN')}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Your Application Fee</dt>
                <dd className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                  {formatMoney(result.applicableFee)}
                </dd>
                <div className="text-[11px] text-slate-500">{result.feeNote}</div>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Pay Scale / Salary</dt>
                <dd className="text-slate-900 mt-0.5 tabular-nums">{job.payScale || 'Refer official PDF'}</dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Application Start (IST)</dt>
                <dd className="text-slate-900 mt-0.5 tabular-nums">
                  {job.applicationStartDate ? formatIndianDate(job.applicationStartDate) : 'To be notified'}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Application Closing (IST)</dt>
                <dd className="font-medium text-slate-900 mt-0.5 tabular-nums">
                  {job.applicationEndDate ? formatIndianDate(job.applicationEndDate) : 'To be notified'}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Expected Exam</dt>
                <dd className="text-slate-900 mt-0.5">{job.examDateLabel || 'To be notified'}</dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Age Cutoff Date</dt>
                <dd className="text-slate-900 mt-0.5 tabular-nums">
                  {job.ageCutoffDate ? formatIndianDate(job.ageCutoffDate) : 'Refer notice'}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Publication Date</dt>
                <dd className="text-slate-900 mt-0.5 tabular-nums">
                  {job.publicationDate ? formatIndianDate(job.publicationDate) : 'Not recorded'}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Job Location</dt>
                <dd className="text-slate-900 mt-0.5">{job.jobLocation || job.state}</dd>
              </div>
            </dl>

            {/* Category fee breakdown */}
            <div className="pt-4 border-t border-slate-100">
              <div className="text-xs font-medium text-slate-600 mb-2">Application fee breakdown</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
                <div className="bg-slate-50 rounded-lg p-2.5 border border-slate-100">
                  <div className="text-slate-500">General (UR)</div>
                  <div className="font-mono font-medium text-slate-900 mt-0.5">{formatMoney(job.feeGeneral)}</div>
                </div>
                <div className="bg-slate-50 rounded-lg p-2.5 border border-slate-100">
                  <div className="text-slate-500">OBC-NCL</div>
                  <div className="font-mono font-medium text-slate-900 mt-0.5">{formatMoney(job.feeOBC)}</div>
                </div>
                <div className="bg-slate-50 rounded-lg p-2.5 border border-slate-100">
                  <div className="text-slate-500">EWS</div>
                  <div className="font-mono font-medium text-slate-900 mt-0.5">{formatMoney(job.feeEWS)}</div>
                </div>
                <div className="bg-slate-50 rounded-lg p-2.5 border border-slate-100">
                  <div className="text-slate-500">SC / ST</div>
                  <div className="font-mono font-medium text-slate-900 mt-0.5">{formatMoney(job.feeSCST)}</div>
                </div>
              </div>
              <div className="text-[11px] text-slate-500 mt-2">
                Female exemption: {job.feeFemaleExempt ? 'Yes' : 'Verify PDF'} · PwBD exemption:{' '}
                {job.feePwBDExempt ? 'Yes' : 'Verify PDF'}
              </div>
            </div>
          </section>

          {/* Qualification & Age Relaxations */}
          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Qualifications, age limits & relaxations
            </h2>
            <dl className="grid sm:grid-cols-2 gap-4 text-sm">
              <div>
                <dt className="text-xs text-slate-500">Minimum Qualification</dt>
                <dd className="font-medium text-slate-900 mt-0.5">{job.minEducation}</dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Allowed Streams</dt>
                <dd className="text-slate-900 mt-0.5">{job.allowedStreams.join(', ')}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-xs text-slate-500">Course & Specialization Requirements</dt>
                <dd className="text-slate-700 mt-0.5 leading-relaxed">
                  {job.courseAndBranchRequirements || 'Refer official notification PDF for exact degree equivalence.'}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Age Limit (General)</dt>
                <dd className="font-mono text-slate-900 tabular-nums mt-0.5">
                  {job.minAge !== null ? `${job.minAge}` : '—'} to{' '}
                  {job.maxAgeGeneral !== null ? `${job.maxAgeGeneral}` : '—'} years
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Minimum Percentage</dt>
                <dd className="font-mono text-slate-900 tabular-nums mt-0.5">
                  Gen: {job.minPercentageGeneral}% · Reserved: {job.minPercentageReserved}%
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Experience Requirement</dt>
                <dd className="text-slate-900 mt-0.5">
                  {job.experienceRequiredYears > 0
                    ? `${job.experienceRequiredYears} year(s)`
                    : 'No mandatory experience listed'}
                  {job.experienceNote ? ` — ${job.experienceNote}` : ''}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-slate-500">Final Year Eligible</dt>
                <dd className="text-slate-900 mt-0.5">{job.allowsFinalYear ? 'Yes (subject to cutoff)' : 'No / Verify PDF'}</dd>
              </div>
            </dl>

            <div className="pt-3 border-t border-slate-100">
              <div className="text-xs font-medium text-slate-600 mb-2">Upper age relaxation (years)</div>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-xs text-center tabular-nums">
                {(['OBC-NCL', 'SC', 'ST', 'EWS', 'PwBD', 'ExServicemen'] as const).map((cat) => (
                  <div key={cat} className="bg-slate-50 border border-slate-100 rounded-lg py-2 px-1">
                    <div className="text-[11px] text-slate-500 truncate">{cat}</div>
                    <div className="font-mono font-semibold text-slate-900 mt-0.5">
                      +{job.ageRelaxations[cat]}y
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {job.domicileRuleSummary && (
              <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
                Domicile / Eligibility rule: {job.domicileRuleSummary}
              </p>
            )}
            {job.requiredSkills.length > 0 && (
              <div>
                <div className="text-xs font-medium text-slate-600 mb-1.5">Required / desired skills</div>
                <p className="text-xs text-slate-700">{job.requiredSkills.join(', ')}</p>
              </div>
            )}
          </section>

          {/* Criterion-by-Criterion Eligibility */}
          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-3">
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Eligibility breakdown
            </h2>
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {result.checks.map((check) => (
                <div key={check.id} className="p-3.5 text-sm bg-white">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900">{check.label}</div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        Required: {check.required} · Yours: {check.yours}
                      </div>
                      {check.note && <p className="text-xs text-slate-600 mt-1">{check.note}</p>}
                    </div>
                    <span
                      className={`text-xs font-medium shrink-0 inline-flex items-center gap-1 ${
                        check.outcome === 'pass'
                          ? 'text-emerald-700'
                          : check.outcome === 'manual'
                          ? 'text-amber-700'
                          : 'text-red-700'
                      }`}
                    >
                      {check.outcome === 'pass' ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Pass
                        </>
                      ) : check.outcome === 'manual' ? (
                        <>
                          <Clock className="w-3.5 h-3.5" />
                          Manual
                        </>
                      ) : (
                        <>
                          <XCircle className="w-3.5 h-3.5" />
                          Fail
                        </>
                      )}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Overview, Selection Process, Required Documents */}
          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4 text-sm text-slate-700">
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Selection process & documents
            </h2>
            {job.summary && <p className="leading-relaxed">{job.summary}</p>}
            {job.selectionStages.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-slate-900 mb-1.5">Selection stages</h3>
                <ol className="list-decimal list-inside space-y-1 text-slate-700">
                  {job.selectionStages.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
              </div>
            )}
            {job.requiredDocuments.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-slate-900 mb-1.5">Required documents</h3>
                <ul className="list-disc list-inside space-y-0.5 text-slate-600 text-xs">
                  {job.requiredDocuments.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              </div>
            )}
            {job.physicalNote && (
              <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
                Physical / Medical requirements: {job.physicalNote}
              </p>
            )}
          </section>
        </div>

        {/* Right: Track Application + Official Links + Verification History */}
        <div className="space-y-6">
          <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <h2 className="font-display text-base font-semibold text-slate-900">
              Track Job
            </h2>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Application stage
              </label>
              <select
                value={stage}
                onChange={(e) => setStage(e.target.value as ApplicationStage)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm min-h-[40px]"
              >
                {STAGE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => setReminderEnabled((prev) => !prev)}
              className={`w-full inline-flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition-colors min-h-[40px] ${
                reminderEnabled
                  ? 'border-blue-700 bg-blue-50 text-blue-700'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {reminderEnabled ? (
                <>
                  <Bell className="w-4 h-4" />
                  Deadline reminder on
                </>
              ) : (
                <>
                  <BellOff className="w-4 h-4" />
                  Enable deadline reminder
                </>
              )}
            </button>

            {showSubmissionDate && (
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  Submission date (optional)
                </label>
                <input
                  type="date"
                  value={submissionDate}
                  onChange={(e) => setSubmissionDate(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Personal notes / registration ID
              </label>
              <textarea
                rows={4}
                maxLength={1500}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Save application number, exam city, or checklist..."
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <button
              type="button"
              disabled={saving}
              onClick={() =>
                void onSaveTracking(job.id, {
                  stage,
                  reminderEnabled,
                  notes,
                  submissionDate,
                })
              }
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors min-h-[40px]"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              Save tracker
            </button>

            <p className="text-[11px] text-slate-500 leading-relaxed">
              SarkariPath never submits applications on your behalf. Always complete forms and fee payments directly on the official recruitment portal.
            </p>
          </section>

          {/* Official Sources & Metadata */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h2 className="font-display text-base font-semibold text-slate-900">
              Official links & metadata
            </h2>
            <div className="space-y-2 text-xs">
              {safePdfUrl && (
                <a
                  href={safePdfUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-800 font-medium"
                >
                  <span className="truncate">Official Notification PDF</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                </a>
              )}
              {safeOfficialUrl && (
                <a
                  href={safeOfficialUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-800 font-medium"
                >
                  <span className="truncate">Official Source Page</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                </a>
              )}
              {safeApplyUrl && (
                <a
                  href={safeApplyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-blue-200 bg-blue-50/50 hover:bg-blue-50 text-blue-700 font-medium"
                >
                  <span className="truncate">Apply on Official Website</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                </a>
              )}
              {!safePdfUrl && !safeOfficialUrl && !safeApplyUrl && (
                <p className="text-slate-500">No official links recorded for this entry.</p>
              )}
            </div>
            <div className="pt-3 border-t border-slate-100 text-[11px] text-slate-500 space-y-1">
              <div>Job ID: <span className="font-mono text-slate-700">{job.id}</span></div>
              {job.portalSourceName && <div>Source: {job.portalSourceName}</div>}
              {job.sourceId && <div>Source ID: <span className="font-mono">{job.sourceId}</span></div>}
              {job.verificationNotes && (
                <div className="pt-1 text-slate-600">Review note: {job.verificationNotes}</div>
              )}
            </div>
          </section>

          {/* Verification History */}
          {job.verificationHistory && job.verificationHistory.length > 0 && (
            <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-slate-500" />
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Verification history
                </h2>
              </div>
              <ol className="space-y-3">
                {[...job.verificationHistory].reverse().slice(0, 10).map((item, idx) => (
                  <li key={`${item.at}-${idx}`} className="text-xs border-l-2 border-slate-200 pl-3">
                    <div className="font-medium text-slate-900 capitalize">
                      {item.action.replace('_', ' ')} · {item.status}
                    </div>
                    {item.note && <div className="text-slate-600 mt-0.5">{item.note}</div>}
                    <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
                      {item.byEmail || item.byUid} · {item.at.slice(0, 10)}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
