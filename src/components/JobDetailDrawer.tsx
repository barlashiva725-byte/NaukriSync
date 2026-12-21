import { useEffect, useState } from 'react';
import {
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  Loader2,
  Save,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ApplicationStage,
  EligibilityResult,
  JobNotification,
  JobTrackingRecord,
} from '../types';
import { formatIndianDate } from '../utils/eligibility';

const STAGE_OPTIONS: { value: ApplicationStage; label: string }[] = [
  { value: 'none', label: 'Not tracking' },
  { value: 'saved', label: 'Saved' },
  { value: 'preparing', label: 'Preparing' },
  { value: 'applied', label: 'Applied' },
  { value: 'admit_card', label: 'Admit card out' },
  { value: 'result', label: 'Result stage' },
];

interface JobDetailDrawerProps {
  job: JobNotification | null;
  result: EligibilityResult | null;
  tracking?: JobTrackingRecord;
  saving: boolean;
  onClose: () => void;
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

export function JobDetailDrawer({
  job,
  result,
  tracking,
  saving,
  onClose,
  onSaveTracking,
}: JobDetailDrawerProps) {
  const [stage, setStage] = useState<ApplicationStage>('none');
  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [notes, setNotes] = useState('');
  const [submissionDate, setSubmissionDate] = useState('');

  useEffect(() => {
    if (job) {
      setStage(tracking?.stage ?? 'none');
      setReminderEnabled(Boolean(tracking?.reminderEnabled));
      setNotes(tracking?.notes ?? '');
      setSubmissionDate(tracking?.submissionDate ?? '');
    }
  }, [job, tracking]);

  if (!job || !result) return null;

  const showSubmissionDate = stage === 'applied' || stage === 'admit_card' || stage === 'result';

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true">
      <div
        className="fixed inset-0 bg-slate-900/40 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="relative w-full max-w-xl bg-white h-full overflow-y-auto border-l border-slate-200 flex flex-col">
        {/* Top bar */}
        <div className="sticky top-0 z-10 bg-white border-b border-slate-200 px-6 py-4 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-xs text-slate-500">
              {job.organization} · {job.advtNumber}
            </div>
            <h2 className="font-display text-lg font-semibold text-slate-900 leading-snug mt-0.5">
              {job.title}
            </h2>
            <div className="text-xs mt-1 text-slate-500 flex flex-wrap items-center gap-x-2">
              <span
                className={
                  job.verificationStatus === 'Verified Official Notification'
                    ? 'text-emerald-700 font-medium'
                    : job.verificationStatus === 'Expired' || job.verificationStatus === 'Cancelled'
                    ? 'text-slate-500 font-medium'
                    : 'text-amber-700 font-medium'
                }
              >
                {job.verificationStatus}
              </span>
              <span aria-hidden="true">·</span>
              <span>{job.recruitmentCategory}</span>
              <span aria-hidden="true">·</span>
              <span>{job.recruitmentStatus}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close details"
            className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 shrink-0 min-h-[40px] min-w-[40px] flex items-center justify-center"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-6 flex-1">
          {/* Status Summary */}
          <div className="border border-slate-200 rounded-xl p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              {result.status === 'eligible' ? (
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700">
                  <CheckCircle2 className="w-4 h-4" />
                  Eligible
                </span>
              ) : result.status === 'manual_verification' ? (
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-amber-700">
                  <Clock className="w-4 h-4" />
                  Manual Verification Required
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-red-700">
                  <XCircle className="w-4 h-4" />
                  Not Eligible
                </span>
              )}
              <span className="font-mono text-xs text-slate-600 tabular-nums">
                {result.isClosed ? 'Closed' : `${result.daysLeft} days left (IST)`}
              </span>
            </div>
            <p className="text-sm text-slate-700">{result.headlineReason}</p>
            {result.missingInformation.length > 0 && (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                Missing profile info: {result.missingInformation.join(', ')}.
              </div>
            )}
          </div>

          {/* Key facts */}
          <dl className="grid grid-cols-2 gap-4 text-sm border-b border-slate-200 pb-6">
            <div>
              <dt className="text-xs text-slate-500">Vacancies</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                {job.vacancies === null ? 'Refer official notice' : job.vacancies.toLocaleString('en-IN')}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Your Application Fee</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
                {result.applicableFee === null
                  ? 'Verify in PDF'
                  : result.applicableFee === 0
                  ? '₹0 (Exempt)'
                  : `₹${result.applicableFee.toLocaleString('en-IN')}`}
              </dd>
              <div className="text-[11px] text-slate-500">{result.feeNote}</div>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Application Window (IST)</dt>
              <dd className="text-slate-900 mt-0.5 tabular-nums">
                {formatIndianDate(job.applicationStartDate)} –{' '}
                {formatIndianDate(job.applicationEndDate)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Expected Exam</dt>
              <dd className="text-slate-900 mt-0.5">{job.examDateLabel}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Location / Jurisdiction</dt>
              <dd className="text-slate-900 mt-0.5">
                {job.jobLocation || job.state}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Last Verified</dt>
              <dd className="text-slate-900 mt-0.5 tabular-nums">
                {formatIndianDate(job.lastVerifiedDate)}
              </dd>
            </div>
            <div className="col-span-2">
              <dt className="text-xs text-slate-500">Pay Scale</dt>
              <dd className="text-slate-900 mt-0.5 tabular-nums">{job.payScale}</dd>
            </div>
            <div className="col-span-2">
              <dt className="text-xs text-slate-500">Domicile & Course Rules</dt>
              <dd className="text-slate-700 text-xs mt-0.5 leading-relaxed">
                {job.domicileRuleSummary} · {job.courseAndBranchRequirements}
              </dd>
            </div>
          </dl>

          {/* Criterion breakdown */}
          <div className="space-y-3">
            <h3 className="font-display text-base font-semibold text-slate-900">
              Eligibility breakdown
            </h3>
            <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
              {result.checks.map((check) => (
                <div key={check.id} className="p-3.5 text-sm bg-white">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900">{check.label}</div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        Required: {check.required} · Yours: {check.yours}
                      </div>
                      {check.note && (
                        <p className="text-xs text-slate-600 mt-1">{check.note}</p>
                      )}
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
            {job.experienceNote && (
              <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
                Experience: {job.experienceNote}
              </p>
            )}
            {job.physicalNote && (
              <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-3">
                Physical / Medical: {job.physicalNote}
              </p>
            )}
          </div>

          {/* Summary, Selection Stages & Documents */}
          <div className="space-y-3 text-sm text-slate-700">
            <h3 className="font-display text-base font-semibold text-slate-900">
              Overview & selection stages
            </h3>
            <p className="leading-relaxed">{job.summary}</p>
            <ol className="list-decimal list-inside space-y-1 text-slate-700 pt-1">
              {job.selectionStages.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>

            {job.requiredDocuments.length > 0 && (
              <div className="pt-2">
                <div className="text-xs font-semibold text-slate-900 mb-1.5">
                  Documents commonly required
                </div>
                <ul className="list-disc list-inside space-y-0.5 text-xs text-slate-600">
                  {job.requiredDocuments.map((docItem) => (
                    <li key={docItem}>{docItem}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* Official Links */}
          <div className="flex flex-wrap gap-2.5 pt-2 border-t border-slate-200">
            {job.officialPdfUrl && (
              <a
                href={job.officialPdfUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-800 border border-slate-300 rounded-lg hover:bg-slate-50 min-h-[38px]"
              >
                <FileText className="w-3.5 h-3.5" />
                Official Notification PDF
                <ExternalLink className="w-3 h-3 text-slate-400" />
              </a>
            )}
            {job.applicationUrl && (
              <a
                href={job.applicationUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-blue-700 border border-blue-200 bg-blue-50/50 rounded-lg hover:bg-blue-50 min-h-[38px]"
              >
                Application Portal ({job.portalSourceName})
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>

          {/* Tracker Controls */}
          <div className="border-t border-slate-200 pt-6 space-y-4">
            <h3 className="font-display text-base font-semibold text-slate-900">
              Track this application
            </h3>

            <div className="grid sm:grid-cols-2 gap-3">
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
              <div className="flex items-end">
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
                      Reminder on
                    </>
                  ) : (
                    <>
                      <BellOff className="w-4 h-4" />
                      Enable reminder
                    </>
                  )}
                </button>
              </div>
            </div>

            {showSubmissionDate && (
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  Submission date (optional)
                </label>
                <input
                  type="date"
                  value={submissionDate}
                  onChange={(e) => setSubmissionDate(e.target.value)}
                  className="w-full max-w-xs rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Personal study notes / registration ID
              </label>
              <textarea
                rows={3}
                maxLength={1500}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Save application number, mock test targets, or document checklist..."
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <span className="text-[11px] text-slate-500">
                Reference: {result.officialReference}
              </span>

              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  onSaveTracking(job.id, {
                    stage,
                    reminderEnabled,
                    notes,
                    submissionDate,
                  })
                }
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60 transition-colors min-h-[40px]"
              >
                {saving ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Save className="w-4 h-4" />
                )}
                Save tracker
              </button>
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}
