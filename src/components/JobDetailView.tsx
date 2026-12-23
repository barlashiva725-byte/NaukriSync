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
import { Breadcrumbs, Button, StatusLabel, inputBaseClasses } from './ui';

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
  sourceKind: string;
} {
  if (status === 'Verified Official Notification') {
    return {
      box: 'border-[#BBF7D0] dark:border-[#15803D]/60 bg-[#F0FDF4] dark:bg-[#14532D]/25',
      text: 'text-[#166534] dark:text-[#86EFAC]',
      label: 'Confirmed — Verified Official Notification',
      desc: 'Confirmed against the official recruitment source URL and notification PDF.',
      sourceKind: 'Confirmed record',
    };
  }
  if (status === 'Pending Verification') {
    return {
      box: 'border-[#FDE68A] dark:border-[#92400E]/60 bg-[#FFFBEB] dark:bg-[#78350F]/25',
      text: 'text-[#92400E] dark:text-[#FCD34D]',
      label: 'Extracted / Draft — Pending Verification',
      desc: 'Details below have not yet been confirmed against the official PDF. Treat values as provisional until verified.',
      sourceKind: 'Extracted (unconfirmed)',
    };
  }
  if (status === 'Expired') {
    return {
      box: 'border-[#E2E8F0] dark:border-[#475569] bg-[#F1F5F9] dark:bg-[#18253D]',
      text: 'text-[#475569] dark:text-[#CBD5E1]',
      label: 'Expired Notification',
      desc: 'The application deadline for this recruitment has passed.',
      sourceKind: 'Archived record',
    };
  }
  if (status === 'Cancelled') {
    return {
      box: 'border-[#FECACA] dark:border-[#991B1B]/60 bg-[#FEF2F2] dark:bg-[#7F1D1D]/25',
      text: 'text-[#991B1B] dark:text-[#FCA5A5]',
      label: 'Cancelled Notification',
      desc: 'This recruitment notification was marked cancelled.',
      sourceKind: 'Cancelled record',
    };
  }
  return {
    box: 'border-[#FDE68A] dark:border-[#92400E]/60 bg-[#FFFBEB] dark:bg-[#78350F]/25',
    text: 'text-[#92400E] dark:text-[#FCD34D]',
    label: 'Unconfirmed — Sample / Demo Data',
    desc: 'Illustrative reference record only. Do not rely on sample vacancies, dates, or fees — always verify on the official government website.',
    sourceKind: 'Sample reference',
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

  const isConfirmed = job.verificationStatus === 'Verified Official Notification';
  const cardCls =
    'bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl';
  const dtCls = 'text-xs text-[#64748B] dark:text-[#94A3B8]';
  const ddCls = 'text-[#0F172A] dark:text-[#F1F5F9] mt-0.5';

  return (
    <div className="space-y-6">
      <Breadcrumbs
        items={[
          { label: backLabel.replace(/^Back to\s+/i, ''), onClick: onBack },
          { label: job.shortOrg || job.organization },
          { label: job.title },
        ]}
      />

      {/* Top navigation & quick actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 text-sm font-medium text-[#475569] dark:text-[#CBD5E1] hover:text-[#142D4E] dark:hover:text-[#F1F5F9] min-h-[40px]"
        >
          <ArrowLeft className="w-4 h-4" />
          {backLabel}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={isSaved ? 'subtle' : 'secondary'}
            size="sm"
            disabled={saving}
            onClick={() => void onToggleSave(job.id)}
            leftIcon={
              isSaved ? <BookmarkCheck className="w-3.5 h-3.5" /> : <Bookmark className="w-3.5 h-3.5" />
            }
          >
            {isSaved ? 'Saved' : 'Save Job'}
          </Button>

          {primaryNotificationUrl && (
            <a
              href={primaryNotificationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#142D4E] dark:text-[#E2E8F0] border border-[#CBD5E1] dark:border-[#475569] bg-white dark:bg-[#18253D] rounded-lg hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] min-h-[36px] whitespace-nowrap"
            >
              <FileText className="w-3.5 h-3.5" />
              Official PDF
              <ExternalLink className="w-3 h-3 opacity-60" />
            </a>
          )}

          {safeApplyUrl && (
            <a
              href={safeApplyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#2563EB] rounded-lg hover:bg-[#1D4ED8] min-h-[36px] whitespace-nowrap"
            >
              Apply on Official Website
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
      </div>

      {/* Header card */}
      <div className={`${cardCls} p-6 space-y-4`}>
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#64748B] dark:text-[#94A3B8]">
            <span className="font-semibold text-[#142D4E] dark:text-[#E2E8F0]">
              {job.organization}
            </span>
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
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight leading-snug">
            {job.title}
          </h1>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#475569] dark:text-[#CBD5E1] pt-0.5">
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
            <span aria-hidden="true">·</span>
            <span className="font-medium">{banner.sourceKind}</span>
          </div>
        </div>

        {/* Verification status banner */}
        <div
          className={`border rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${banner.box}`}
        >
          <div className="flex items-start gap-2.5">
            {isConfirmed ? (
              <ShieldCheck className={`w-4 h-4 shrink-0 mt-0.5 ${banner.text}`} />
            ) : (
              <Info className={`w-4 h-4 shrink-0 mt-0.5 ${banner.text}`} />
            )}
            <div className={`text-xs leading-relaxed ${banner.text}`}>
              <div className="font-semibold">{banner.label}</div>
              <p className="mt-0.5 opacity-95">{banner.desc}</p>
            </div>
          </div>
          <div className={`text-[11px] shrink-0 tabular-nums sm:text-right ${banner.text}`}>
            <div>Recruitment: {job.recruitmentStatus}</div>
            {job.lastVerifiedDate && <div>Verified: {formatIndianDate(job.lastVerifiedDate)}</div>}
            {isConfirmed && <div>Source reviewed by editorial team</div>}
          </div>
        </div>

        {/* Eligibility summary */}
        <div className="border border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            {result.status === 'eligible' ? (
              <StatusLabel tone="success" className="text-sm font-semibold">
                Eligible based on your profile
              </StatusLabel>
            ) : result.status === 'manual_verification' ? (
              <StatusLabel tone="warning" className="text-sm font-semibold">
                Manual Verification Required
              </StatusLabel>
            ) : (
              <StatusLabel tone="error" className="text-sm font-semibold">
                Not Eligible based on current profile
              </StatusLabel>
            )}
            <p className="text-sm text-[#334155] dark:text-[#CBD5E1]">{result.headlineReason}</p>
            {result.missingInformation.length > 0 && (
              <p className="text-xs text-[#B45309] dark:text-[#FBBF24]">
                Missing profile info: {result.missingInformation.join(', ')}.
              </p>
            )}
          </div>
          <div className="font-mono text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9] tabular-nums shrink-0">
            {result.isClosed ? 'Application Closed' : `${result.daysLeft} days left (IST)`}
          </div>
        </div>
      </div>

      {/* Main 2-column detail grid */}
      <div className="grid lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">
          {/* Key Dates & Numbers */}
          <section className={`${cardCls} p-6 space-y-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                Key recruitment details
              </h2>
              <span className="text-[11px] font-medium text-[#64748B] dark:text-[#94A3B8]">
                {isConfirmed ? 'Confirmed from official PDF' : 'Unconfirmed — verify in official PDF'}
              </span>
            </div>

            <dl className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 text-sm">
              <div>
                <dt className={dtCls}>Total Vacancies</dt>
                <dd className={`${ddCls} font-mono font-semibold tabular-nums`}>
                  {job.vacancies === null ? 'Refer notice' : job.vacancies.toLocaleString('en-IN')}
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Your Application Fee</dt>
                <dd className={`${ddCls} font-mono font-semibold tabular-nums`}>
                  {formatMoney(result.applicableFee)}
                  <span className="block font-sans font-normal text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                    {result.feeNote}
                  </span>
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Pay Scale / Salary</dt>
                <dd className={`${ddCls} tabular-nums`}>{job.payScale || 'Refer official PDF'}</dd>
              </div>
              <div>
                <dt className={dtCls}>Application Start (IST)</dt>
                <dd className={`${ddCls} tabular-nums`}>
                  {job.applicationStartDate ? formatIndianDate(job.applicationStartDate) : 'To be notified'}
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Application Closing (IST)</dt>
                <dd className={`${ddCls} font-semibold tabular-nums`}>
                  {job.applicationEndDate ? formatIndianDate(job.applicationEndDate) : 'To be notified'}
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Expected Exam</dt>
                <dd className={ddCls}>{job.examDateLabel || 'To be notified'}</dd>
              </div>
              <div>
                <dt className={dtCls}>Age Cutoff Date</dt>
                <dd className={`${ddCls} tabular-nums`}>
                  {job.ageCutoffDate ? formatIndianDate(job.ageCutoffDate) : 'Refer notice'}
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Publication Date</dt>
                <dd className={`${ddCls} tabular-nums`}>
                  {job.publicationDate ? formatIndianDate(job.publicationDate) : 'Not recorded'}
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Job Location</dt>
                <dd className={ddCls}>{job.jobLocation || job.state}</dd>
              </div>
            </dl>

            <div className="pt-4 border-t border-[#E2E8F0] dark:border-[#334155]">
              <div className="text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-2">
                Application fee breakdown
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
                {[
                  ['General (UR)', job.feeGeneral],
                  ['OBC-NCL', job.feeOBC],
                  ['EWS', job.feeEWS],
                  ['SC / ST', job.feeSCST],
                ].map(([label, amount]) => (
                  <div
                    key={label as string}
                    className="bg-[#F8FAFC] dark:bg-[#111B2E] rounded-lg p-2.5 border border-[#E2E8F0] dark:border-[#334155]"
                  >
                    <div className="text-[#64748B] dark:text-[#94A3B8]">{label as string}</div>
                    <div className="font-mono font-medium text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                      {formatMoney(amount as number | null)}
                    </div>
                  </div>
                ))}
              </div>
              <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-2">
                Female exemption: {job.feeFemaleExempt ? 'Yes' : 'Verify PDF'} · PwBD exemption:{' '}
                {job.feePwBDExempt ? 'Yes' : 'Verify PDF'}
              </div>
            </div>
          </section>

          {/* Qualification & Age Relaxations */}
          <section className={`${cardCls} p-6 space-y-4`}>
            <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Qualifications, age limits &amp; relaxations
            </h2>
            <dl className="grid sm:grid-cols-2 gap-4 text-sm">
              <div>
                <dt className={dtCls}>Minimum Qualification</dt>
                <dd className={`${ddCls} font-medium`}>{job.minEducation}</dd>
              </div>
              <div>
                <dt className={dtCls}>Allowed Streams</dt>
                <dd className={ddCls}>{job.allowedStreams.join(', ')}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className={dtCls}>Course &amp; Specialization Requirements</dt>
                <dd className="text-[#334155] dark:text-[#CBD5E1] mt-0.5 leading-relaxed">
                  {job.courseAndBranchRequirements || 'Refer official notification PDF for exact degree equivalence.'}
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Age Limit (General)</dt>
                <dd className={`${ddCls} font-mono tabular-nums`}>
                  {job.minAge !== null ? `${job.minAge}` : '—'} to{' '}
                  {job.maxAgeGeneral !== null ? `${job.maxAgeGeneral}` : '—'} years
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Minimum Percentage</dt>
                <dd className={`${ddCls} font-mono tabular-nums`}>
                  Gen: {job.minPercentageGeneral}% · Reserved: {job.minPercentageReserved}%
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Experience Requirement</dt>
                <dd className={ddCls}>
                  {job.experienceRequiredYears > 0
                    ? `${job.experienceRequiredYears} year(s)`
                    : 'No mandatory experience listed'}
                  {job.experienceNote ? ` — ${job.experienceNote}` : ''}
                </dd>
              </div>
              <div>
                <dt className={dtCls}>Final Year Eligible</dt>
                <dd className={ddCls}>
                  {job.allowsFinalYear ? 'Yes (subject to cutoff)' : 'No / Verify PDF'}
                </dd>
              </div>
            </dl>

            <div className="pt-3 border-t border-[#E2E8F0] dark:border-[#334155]">
              <div className="text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-2">
                Upper age relaxation (years)
              </div>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 text-xs text-center tabular-nums">
                {(['OBC-NCL', 'SC', 'ST', 'EWS', 'PwBD', 'ExServicemen'] as const).map((cat) => (
                  <div
                    key={cat}
                    className="bg-[#F8FAFC] dark:bg-[#111B2E] border border-[#E2E8F0] dark:border-[#334155] rounded-lg py-2 px-1"
                  >
                    <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] truncate">{cat}</div>
                    <div className="font-mono font-semibold text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                      +{job.ageRelaxations[cat]}y
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {job.domicileRuleSummary && (
              <p className="text-xs text-[#475569] dark:text-[#CBD5E1] bg-[#F8FAFC] dark:bg-[#111B2E] border border-[#E2E8F0] dark:border-[#334155] rounded-lg p-3 leading-relaxed">
                Domicile / Eligibility rule: {job.domicileRuleSummary}
              </p>
            )}
            {job.requiredSkills.length > 0 && (
              <div>
                <div className="text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1">
                  Required / desired skills
                </div>
                <p className="text-xs text-[#334155] dark:text-[#CBD5E1]">
                  {job.requiredSkills.join(', ')}
                </p>
              </div>
            )}
          </section>

          {/* Criterion-by-Criterion Eligibility */}
          <section className={`${cardCls} p-6 space-y-3`}>
            <div>
              <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                Eligibility breakdown
              </h2>
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                Each rule is evaluated directly against your saved profile. No synthetic match percentage is used.
              </p>
            </div>
            <div className="divide-y divide-[#E2E8F0] dark:divide-[#334155] border border-[#E2E8F0] dark:border-[#334155] rounded-xl overflow-hidden">
              {result.checks.map((check) => (
                <div key={check.id} className="p-3.5 text-sm bg-white dark:bg-[#111B2E]/60">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                        {check.label}
                      </div>
                      <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                        Required: {check.required} · Yours: {check.yours}
                      </div>
                      {check.note && (
                        <p className="text-xs text-[#475569] dark:text-[#CBD5E1] mt-1">{check.note}</p>
                      )}
                    </div>
                    <span
                      className={`text-xs font-medium shrink-0 inline-flex items-center gap-1 ${
                        check.outcome === 'pass'
                          ? 'text-[#15803D] dark:text-[#4ADE80]'
                          : check.outcome === 'manual'
                          ? 'text-[#B45309] dark:text-[#FBBF24]'
                          : 'text-[#B91C1C] dark:text-[#FCA5A5]'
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
          <section className={`${cardCls} p-6 space-y-4 text-sm text-[#334155] dark:text-[#CBD5E1]`}>
            <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Selection process &amp; documents
            </h2>
            {job.summary && <p className="leading-relaxed">{job.summary}</p>}
            {job.selectionStages.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-[#142D4E] dark:text-[#F1F5F9] mb-1.5">
                  Selection stages
                </h3>
                <ol className="list-decimal list-inside space-y-1">
                  {job.selectionStages.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
              </div>
            )}
            {job.requiredDocuments.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-[#142D4E] dark:text-[#F1F5F9] mb-1.5">
                  Required documents
                </h3>
                <ul className="list-disc list-inside space-y-0.5 text-xs">
                  {job.requiredDocuments.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              </div>
            )}
            {job.physicalNote && (
              <p className="text-xs text-[#475569] dark:text-[#CBD5E1] bg-[#F8FAFC] dark:bg-[#111B2E] border border-[#E2E8F0] dark:border-[#334155] rounded-lg p-3">
                Physical / Medical requirements: {job.physicalNote}
              </p>
            )}
          </section>
        </div>

        {/* Right: Track Application + Official Links + Verification History */}
        <div className="space-y-6">
          <section className={`${cardCls} p-5 space-y-4`}>
            <h2 className="font-display text-base font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Track Job
            </h2>

            <div>
              <label
                htmlFor="detail-stage"
                className="block text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1"
              >
                Application stage
              </label>
              <select
                id="detail-stage"
                value={stage}
                onChange={(e) => setStage(e.target.value as ApplicationStage)}
                className={`${inputBaseClasses} px-3 py-2 text-sm min-h-[42px]`}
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
              aria-pressed={reminderEnabled}
              onClick={() => setReminderEnabled((prev) => !prev)}
              className={`w-full inline-flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium transition-colors min-h-[42px] ${
                reminderEnabled
                  ? 'border-[#2563EB] dark:border-[#60A5FA] bg-[#EFF6FF] dark:bg-[#2563EB]/20 text-[#1D4ED8] dark:text-[#93C5FD]'
                  : 'border-[#CBD5E1] dark:border-[#475569] bg-white dark:bg-[#111B2E] text-[#334155] dark:text-[#CBD5E1] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B]'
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
                <label
                  htmlFor="detail-sub-date"
                  className="block text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1"
                >
                  Submission date (optional)
                </label>
                <input
                  id="detail-sub-date"
                  type="date"
                  value={submissionDate}
                  onChange={(e) => setSubmissionDate(e.target.value)}
                  className={`${inputBaseClasses} px-3 py-2 text-sm tabular-nums min-h-[42px]`}
                />
              </div>
            )}

            <div>
              <label
                htmlFor="detail-notes"
                className="block text-xs font-medium text-[#475569] dark:text-[#CBD5E1] mb-1"
              >
                Personal notes / registration ID
              </label>
              <textarea
                id="detail-notes"
                rows={4}
                maxLength={1500}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Save application number, exam city, or checklist..."
                className={`${inputBaseClasses} px-3 py-2 text-sm`}
              />
            </div>

            <Button
              variant="primary"
              loading={saving}
              onClick={() =>
                void onSaveTracking(job.id, {
                  stage,
                  reminderEnabled,
                  notes,
                  submissionDate,
                })
              }
              leftIcon={<Save className="w-4 h-4" />}
              className="w-full"
            >
              Save tracker
            </Button>

            <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8] leading-relaxed">
              NaukriSync is an independent platform and never submits applications on your behalf.
              Complete forms and fee payments directly on the official recruitment portal.
            </p>
          </section>

          {/* Official Sources & Metadata */}
          <section className={`${cardCls} p-5 space-y-3`}>
            <h2 className="font-display text-base font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Official links &amp; provenance
            </h2>
            <div className="space-y-2 text-xs">
              {safePdfUrl && (
                <a
                  href={safePdfUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-[#E2E8F0] dark:border-[#334155] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] text-[#0F172A] dark:text-[#E2E8F0] font-medium"
                >
                  <span className="truncate">Official Notification PDF</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0 text-[#64748B]" />
                </a>
              )}
              {safeOfficialUrl && (
                <a
                  href={safeOfficialUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-[#E2E8F0] dark:border-[#334155] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] text-[#0F172A] dark:text-[#E2E8F0] font-medium"
                >
                  <span className="truncate">Official Source Page</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0 text-[#64748B]" />
                </a>
              )}
              {safeApplyUrl && (
                <a
                  href={safeApplyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-[#BFDBFE] dark:border-[#3B82F6]/40 bg-[#EFF6FF] dark:bg-[#2563EB]/15 hover:bg-[#DBEAFE] dark:hover:bg-[#2563EB]/25 text-[#1D4ED8] dark:text-[#93C5FD] font-medium transition-colors"
                >
                  <span className="truncate">Apply on Official Website</span>
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                </a>
              )}
              {!safePdfUrl && !safeOfficialUrl && !safeApplyUrl && (
                <p className="text-[#64748B] dark:text-[#94A3B8]">
                  No official links recorded for this entry.
                </p>
              )}
            </div>
            <div className="pt-3 border-t border-[#E2E8F0] dark:border-[#334155] text-[11px] text-[#64748B] dark:text-[#94A3B8] space-y-1">
              <div>
                Job ID: <span className="font-mono text-[#334155] dark:text-[#CBD5E1]">{job.id}</span>
              </div>
              {job.portalSourceName && <div>Source: {job.portalSourceName}</div>}
              {job.sourceId && (
                <div>
                  Source ID: <span className="font-mono">{job.sourceId}</span>
                </div>
              )}
              <div>Data state: {banner.sourceKind}</div>
              {job.verificationNotes && (
                <div className="pt-1 text-[#475569] dark:text-[#CBD5E1]">
                  Review note: {job.verificationNotes}
                </div>
              )}
            </div>
          </section>

          {/* Verification History */}
          {job.verificationHistory && job.verificationHistory.length > 0 && (
            <section className={`${cardCls} p-5 space-y-3`}>
              <div className="flex items-center gap-2">
                <History className="w-4 h-4 text-[#64748B] dark:text-[#94A3B8]" />
                <h2 className="font-display text-base font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                  Verification history
                </h2>
              </div>
              <ol className="divide-y divide-[#E2E8F0] dark:divide-[#334155]">
                {[...job.verificationHistory].reverse().slice(0, 10).map((item, idx) => (
                  <li key={`${item.at}-${idx}`} className="py-2.5 first:pt-0 last:pb-0 text-xs">
                    <div className="font-medium text-[#0F172A] dark:text-[#F1F5F9] capitalize">
                      {item.action.replace('_', ' ')} · {item.status}
                    </div>
                    {item.note && (
                      <div className="text-[#475569] dark:text-[#CBD5E1] mt-0.5">{item.note}</div>
                    )}
                    <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5 tabular-nums">
                      Editorial review · {item.at.slice(0, 10)}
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
