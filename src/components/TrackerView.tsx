import { useMemo, useState } from 'react';
import { BookmarkCheck, Download, Trash2 } from 'lucide-react';
import type {
  ApplicationStage,
  EligibilityResult,
  JobNotification,
  JobTrackingRecord,
} from '../types';
import { formatIndianDate } from '../utils/eligibility';
import { Button, ConfirmDialog, EmptyState, Select } from './ui';

const STAGE_LABEL: Record<ApplicationStage, string> = {
  none: 'Not tracking',
  saved: 'Saved',
  preparing: 'Preparing',
  applied: 'Applied',
  admit_card: 'Admit Card',
  result: 'Result',
};

interface TrackerViewProps {
  jobs: JobNotification[];
  resultsMap: Record<string, EligibilityResult>;
  trackedMap: Record<string, JobTrackingRecord>;
  onSelectJob: (jobId: string) => void;
  onUpdateStage: (jobId: string, stage: ApplicationStage) => Promise<void>;
  onRemoveTracked: (jobId: string) => Promise<void>;
  onBrowseDashboard: () => void;
}

export function TrackerView({
  jobs,
  resultsMap,
  trackedMap,
  onSelectJob,
  onUpdateStage,
  onRemoveTracked,
  onBrowseDashboard,
}: TrackerViewProps) {
  const [stageFilter, setStageFilter] = useState<ApplicationStage | 'all'>('all');
  const [pendingRemove, setPendingRemove] = useState<{ id: string; title: string } | null>(null);
  const [removing, setRemoving] = useState(false);

  const trackedRows = useMemo(() => {
    return jobs
      .map((job) => ({
        job,
        result: resultsMap[job.id],
        record: trackedMap[job.id],
      }))
      .filter((row) => row.record && row.record.stage !== 'none')
      .filter((row) => stageFilter === 'all' || row.record.stage === stageFilter)
      .sort((a, b) => (a.result?.daysLeft ?? 999) - (b.result?.daysLeft ?? 999));
  }, [jobs, resultsMap, trackedMap, stageFilter]);

  const feeSummary = useMemo(() => {
    let knownTotal = 0;
    let unknownFeeCount = 0;
    for (const job of jobs) {
      const rec = trackedMap[job.id];
      const res = resultsMap[job.id];
      if (!rec || rec.stage === 'none' || !res) continue;
      if (res.applicableFee === null) {
        unknownFeeCount++;
      } else {
        knownTotal += res.applicableFee;
      }
    }
    return { knownTotal, unknownFeeCount };
  }, [jobs, resultsMap, trackedMap]);

  const handleExportCsv = () => {
    const header = [
      'Exam',
      'Organization',
      'Category',
      'Verification Status',
      'Stage',
      'Eligibility',
      'Fee (INR)',
      'Date Saved',
      'Application Deadline (IST)',
      'Submission Date',
      'Notes',
    ];
    const lines = trackedRows.map(({ job, result, record }) =>
      [
        record.jobTitle || job.title,
        record.organization || job.shortOrg,
        job.recruitmentCategory,
        job.verificationStatus,
        STAGE_LABEL[record.stage],
        result.statusLabel,
        result.applicableFee === null ? 'Verify in PDF' : String(result.applicableFee),
        record.dateSaved || '',
        record.applicationDeadline || job.applicationEndDate,
        record.submissionDate || '',
        record.notes.replace(/\r?\n/g, ' '),
      ]
        .map((cell) => `"${cell.replace(/"/g, '""')}"`)
        .join(',')
    );
    const blob = new Blob([[header.join(','), ...lines].join('\n')], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'naukrisync-applications.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const confirmRemove = async () => {
    if (!pendingRemove) return;
    setRemoving(true);
    try {
      await onRemoveTracked(pendingRemove.id);
    } finally {
      setRemoving(false);
      setPendingRemove(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight">
            My Applications
          </h1>
          <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1 tabular-nums">
            {trackedRows.length} tracked exam{trackedRows.length === 1 ? '' : 's'} · Known
            estimated fees: ₹{feeSummary.knownTotal.toLocaleString('en-IN')}
            {feeSummary.unknownFeeCount > 0
              ? ` (${feeSummary.unknownFeeCount} require PDF fee check)`
              : ''}
          </p>
        </div>

        {trackedRows.length > 0 && (
          <Button
            variant="secondary"
            size="sm"
            onClick={handleExportCsv}
            leftIcon={<Download className="w-4 h-4" />}
            className="self-start sm:self-auto"
          >
            Export CSV
          </Button>
        )}
      </div>

      {/* Stage filters */}
      <div
        className="flex items-center gap-1 p-1 bg-[#E2E8F0]/70 dark:bg-[#18253D] rounded-xl overflow-x-auto w-fit max-w-full"
        role="group"
        aria-label="Filter by application stage"
      >
        {(
          ['all', 'saved', 'preparing', 'applied', 'admit_card', 'result'] as (
            | ApplicationStage
            | 'all'
          )[]
        ).map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={stageFilter === key}
            onClick={() => setStageFilter(key)}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 transition-colors min-h-[34px] ${
              stageFilter === key
                ? 'bg-white dark:bg-[#18253D] text-[#142D4E] dark:text-[#F1F5F9] shadow-sm'
                : 'text-[#475569] dark:text-[#CBD5E1] hover:text-[#142D4E] dark:hover:text-[#F1F5F9]'
            }`}
          >
            {key === 'all' ? 'All stages' : STAGE_LABEL[key]}
          </button>
        ))}
      </div>

      {trackedRows.length === 0 ? (
        <EmptyState
          icon={<BookmarkCheck className="w-5 h-5" />}
          title="No tracked applications yet"
          description="Bookmark any government exam notification from your dashboard to track stages, deadlines, submission dates, and study notes here."
          action={
            <Button variant="primary" onClick={onBrowseDashboard}>
              Browse matched exams
            </Button>
          }
        />
      ) : (
        <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl overflow-hidden divide-y divide-[#E2E8F0] dark:divide-[#334155]">
          {trackedRows.map(({ job, result, record }) => (
            <div
              key={job.id}
              className="p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B]/60 transition-colors"
            >
              <button
                type="button"
                onClick={() => onSelectJob(job.id)}
                className="text-left min-w-0 flex-1"
              >
                <div className="text-xs text-[#64748B] dark:text-[#94A3B8] flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
                  <span>{record.organization || job.shortOrg}</span>
                  <span aria-hidden="true">·</span>
                  <span>{job.recruitmentCategory}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Deadline {formatIndianDate(record.applicationDeadline || job.applicationEndDate)} (IST)
                  </span>
                </div>
                <div className="font-semibold text-[#142D4E] dark:text-[#F1F5F9] mt-0.5 truncate">
                  {record.jobTitle || job.title}
                </div>
                <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                  {record.dateSaved && <span>Saved {formatIndianDate(record.dateSaved)}</span>}
                  {record.submissionDate && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-[#15803D] dark:text-[#4ADE80] font-medium">
                        Submitted {formatIndianDate(record.submissionDate)}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{job.verificationStatus}</span>
                </div>
                {record.notes && (
                  <p className="text-xs text-[#475569] dark:text-[#CBD5E1] mt-1.5 truncate max-w-xl">
                    {record.notes}
                  </p>
                )}
              </button>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <span className="font-mono text-xs text-[#334155] dark:text-[#CBD5E1] tabular-nums">
                  {result.applicableFee === null
                    ? 'Verify fee'
                    : result.applicableFee === 0
                    ? 'Exempt'
                    : `₹${result.applicableFee.toLocaleString('en-IN')}`}
                </span>
                <Select
                  value={record.stage}
                  aria-label={`Update stage for ${job.title}`}
                  onChange={(e) => void onUpdateStage(job.id, e.target.value as ApplicationStage)}
                  className="w-auto min-w-[130px] text-xs font-medium py-1.5 min-h-[38px]"
                >
                  {(['saved', 'preparing', 'applied', 'admit_card', 'result'] as ApplicationStage[]).map(
                    (st) => (
                      <option key={st} value={st}>
                        {STAGE_LABEL[st]}
                      </option>
                    )
                  )}
                </Select>
                <button
                  type="button"
                  onClick={() =>
                    setPendingRemove({ id: job.id, title: record.jobTitle || job.title })
                  }
                  aria-label={`Remove ${job.title} from tracker`}
                  className="p-2 text-[#64748B] dark:text-[#94A3B8] hover:text-[#B91C1C] dark:hover:text-[#FCA5A5] hover:bg-[#FEF2F2] dark:hover:bg-[#7F1D1D]/30 rounded-lg transition-colors min-h-[38px] min-w-[38px] inline-flex items-center justify-center"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingRemove)}
        title="Remove tracked application?"
        message={`This removes "${pendingRemove?.title ?? ''}" along with its saved stage and personal notes from your tracker.`}
        confirmLabel="Remove"
        destructive
        loading={removing}
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => void confirmRemove()}
      />
    </div>
  );
}
