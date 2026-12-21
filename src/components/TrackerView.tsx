import { useMemo, useState } from 'react';
import { Download, Trash2 } from 'lucide-react';
import type {
  ApplicationStage,
  EligibilityResult,
  JobNotification,
  JobTrackingRecord,
} from '../types';
import { formatIndianDate } from '../utils/eligibility';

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
    a.download = 'sarkaripath-applications.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-semibold text-slate-900 tracking-tight">
            My Applications
          </h1>
          <p className="text-sm text-slate-600 mt-1 tabular-nums">
            {trackedRows.length} tracked exam{trackedRows.length === 1 ? '' : 's'} · Known
            estimated fees: ₹{feeSummary.knownTotal.toLocaleString('en-IN')}
            {feeSummary.unknownFeeCount > 0
              ? ` (${feeSummary.unknownFeeCount} require PDF fee check)`
              : ''}
          </p>
        </div>

        {trackedRows.length > 0 && (
          <button
            type="button"
            onClick={handleExportCsv}
            className="self-start sm:self-auto inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors min-h-[40px]"
          >
            <Download className="w-4 h-4" />
            Export CSV
          </button>
        )}
      </div>

      {/* Stage filters */}
      <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg overflow-x-auto w-fit max-w-full">
        {(
          ['all', 'saved', 'preparing', 'applied', 'admit_card', 'result'] as (
            | ApplicationStage
            | 'all'
          )[]
        ).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setStageFilter(key)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 transition-colors min-h-[32px] ${
              stageFilter === key
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {key === 'all' ? 'All stages' : STAGE_LABEL[key]}
          </button>
        ))}
      </div>

      {trackedRows.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
          <h2 className="font-display text-lg font-semibold text-slate-900">
            No tracked applications yet
          </h2>
          <p className="text-sm text-slate-600 mt-1 max-w-md mx-auto">
            Bookmark any government exam notification from your dashboard to track stages,
            deadlines, submission dates, and study notes here.
          </p>
          <button
            type="button"
            onClick={onBrowseDashboard}
            className="mt-5 px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors min-h-[40px]"
          >
            Browse matched exams
          </button>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
          {trackedRows.map(({ job, result, record }) => (
            <div
              key={job.id}
              className="p-5 flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-slate-50/70 transition-colors"
            >
              <button
                type="button"
                onClick={() => onSelectJob(job.id)}
                className="text-left min-w-0 flex-1"
              >
                <div className="text-xs text-slate-500 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
                  <span>{record.organization || job.shortOrg}</span>
                  <span aria-hidden="true">·</span>
                  <span>{job.recruitmentCategory}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Deadline {formatIndianDate(record.applicationDeadline || job.applicationEndDate)} (IST)
                  </span>
                </div>
                <div className="font-medium text-slate-900 mt-0.5 truncate">
                  {record.jobTitle || job.title}
                </div>
                <div className="text-xs text-slate-500 mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums">
                  {record.dateSaved && <span>Saved {formatIndianDate(record.dateSaved)}</span>}
                  {record.submissionDate && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-emerald-700 font-medium">
                        Submitted {formatIndianDate(record.submissionDate)}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{job.verificationStatus}</span>
                </div>
                {record.notes && (
                  <p className="text-xs text-slate-600 mt-1.5 truncate max-w-xl">{record.notes}</p>
                )}
              </button>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <span className="font-mono text-xs text-slate-700 tabular-nums">
                  {result.applicableFee === null
                    ? 'Verify fee'
                    : result.applicableFee === 0
                    ? 'Exempt'
                    : `₹${result.applicableFee.toLocaleString('en-IN')}`}
                </span>
                <select
                  value={record.stage}
                  aria-label={`Update stage for ${job.title}`}
                  onChange={(e) => onUpdateStage(job.id, e.target.value as ApplicationStage)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 min-h-[38px]"
                >
                  {(['saved', 'preparing', 'applied', 'admit_card', 'result'] as ApplicationStage[]).map(
                    (st) => (
                      <option key={st} value={st}>
                        {STAGE_LABEL[st]}
                      </option>
                    )
                  )}
                </select>
                <button
                  type="button"
                  onClick={() => onRemoveTracked(job.id)}
                  aria-label={`Remove ${job.title} from tracker`}
                  className="p-2 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors min-h-[38px] min-w-[38px] inline-flex items-center justify-center"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
