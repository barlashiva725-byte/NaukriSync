import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  Clock,
  Info,
  Search,
  XCircle,
} from 'lucide-react';
import { RECRUITMENT_CATEGORIES } from '../data/indianStates';
import type {
  ActiveRoute,
  DataVerificationStatus,
  EligibilityResult,
  JobNotification,
  JobTrackingRecord,
  RecruitmentCategory,
  StudentProfile,
} from '../types';
import { computeExactAge, formatIndianDate, getTodayIST } from '../utils/eligibility';
import { computeProfileCompletion } from '../utils/validation';
import { isVerifiedActiveJob } from '../utils/jobValidation';

type MatchFilter =
  | 'all'
  | 'eligible'
  | 'manual_verification'
  | 'saved'
  | 'applied'
  | 'not_eligible';

type VerificationFilter =
  | 'active_all'
  | 'verified'
  | 'pending'
  | 'sample'
  | 'closed';

type SortOption = 'deadline' | 'vacancies' | 'status';

interface DashboardViewProps {
  profile: StudentProfile;
  jobs: JobNotification[];
  resultsMap: Record<string, EligibilityResult>;
  trackedMap: Record<string, JobTrackingRecord>;
  onSelectJob: (jobId: string) => void;
  onToggleSave: (jobId: string) => void;
  onNavigate: (route: ActiveRoute) => void;
}

function formatVacancies(vacancies: number | null): string {
  return vacancies === null ? 'Refer notice' : vacancies.toLocaleString('en-IN');
}

function formatFee(fee: number | null): string {
  if (fee === null) return 'Verify PDF';
  return fee === 0 ? 'Exempt' : `₹${fee.toLocaleString('en-IN')}`;
}

function shortVerificationLabel(status: DataVerificationStatus): string {
  if (status === 'Verified Official Notification') return 'Verified';
  if (status === 'Pending Verification') return 'Pending verification';
  if (status === 'Sample / Demo Data') return 'Sample data';
  if (status === 'Expired') return 'Expired';
  return 'Cancelled';
}

export function DashboardView({
  profile,
  jobs,
  resultsMap,
  trackedMap,
  onSelectJob,
  onToggleSave,
  onNavigate,
}: DashboardViewProps) {
  const [filter, setFilter] = useState<MatchFilter>('all');
  const [verificationFilter, setVerificationFilter] = useState<VerificationFilter>('active_all');
  const [category, setCategory] = useState<RecruitmentCategory | 'All'>('All');
  const [sortBy, setSortBy] = useState<SortOption>('deadline');
  const [search, setSearch] = useState('');

  const completion = useMemo(() => computeProfileCompletion(profile), [profile]);

  const currentAge = useMemo(() => {
    if (!profile.dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(profile.dateOfBirth)) return null;
    return computeExactAge(profile.dateOfBirth, getTodayIST()).years;
  }, [profile.dateOfBirth]);

  const stats = useMemo(() => {
    let eligibleVerifiedOpen = 0;
    let eligibleSampleOpen = 0;
    let manualReviewOpen = 0;
    let closingSoon = 0;
    let saved = 0;
    let applied = 0;
    let verifiedCount = 0;
    let sampleCount = 0;
    let closedCount = 0;

    for (const job of jobs) {
      const res = resultsMap[job.id];
      const rec = trackedMap[job.id];
      const isActive =
        Boolean(res) &&
        !res.isClosed &&
        job.verificationStatus !== 'Expired' &&
        job.verificationStatus !== 'Cancelled';

      if (rec && rec.stage !== 'none') saved++;
      if (
        rec &&
        (rec.stage === 'applied' || rec.stage === 'admit_card' || rec.stage === 'result')
      ) {
        applied++;
      }

      if (!isActive) {
        closedCount++;
        continue;
      }

      if (job.verificationStatus === 'Verified Official Notification') {
        verifiedCount++;
        if (res.status === 'eligible') eligibleVerifiedOpen++;
      } else if (job.verificationStatus === 'Sample / Demo Data') {
        sampleCount++;
        if (res.status === 'eligible') eligibleSampleOpen++;
      }

      if (res.status === 'manual_verification') manualReviewOpen++;
      if (res.status !== 'not_eligible' && res.isClosingSoon) closingSoon++;
    }

    return {
      eligibleVerifiedOpen,
      eligibleSampleOpen,
      manualReviewOpen,
      closingSoon,
      saved,
      applied,
      verifiedCount,
      sampleCount,
      closedCount,
    };
  }, [jobs, resultsMap, trackedMap]);

  const urgentJobs = useMemo(() => {
    return jobs
      .filter((job) => {
        const res = resultsMap[job.id];
        const rec = trackedMap[job.id];
        const alreadyApplied =
          rec &&
          (rec.stage === 'applied' || rec.stage === 'admit_card' || rec.stage === 'result');
        return (
          res &&
          !res.isClosed &&
          res.isClosingSoon &&
          res.status !== 'not_eligible' &&
          !alreadyApplied
        );
      })
      .sort((a, b) => (resultsMap[a.id]?.daysLeft ?? 999) - (resultsMap[b.id]?.daysLeft ?? 999))
      .slice(0, 3);
  }, [jobs, resultsMap, trackedMap]);

  const verifiedHighlights = useMemo(() => {
    return jobs
      .filter((job) => isVerifiedActiveJob(job))
      .sort((a, b) => (b.publicationDate || '').localeCompare(a.publicationDate || ''))
      .slice(0, 3);
  }, [jobs]);

  const recentlyPublished = useMemo(() => {
    return jobs
      .filter((job) => {
        const res = resultsMap[job.id];
        return (
          res &&
          !res.isClosed &&
          job.verificationStatus !== 'Expired' &&
          job.verificationStatus !== 'Cancelled' &&
          Boolean(job.publicationDate)
        );
      })
      .sort((a, b) => (b.publicationDate || '').localeCompare(a.publicationDate || ''))
      .slice(0, 3);
  }, [jobs, resultsMap]);

  const filteredJobs = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = jobs.filter((job) => {
      const res = resultsMap[job.id];
      const rec = trackedMap[job.id];
      if (!res) return false;

      if (verificationFilter === 'active_all' && res.isClosed) return false;
      if (
        verificationFilter === 'verified' &&
        job.verificationStatus !== 'Verified Official Notification'
      ) {
        return false;
      }
      if (
        verificationFilter === 'pending' &&
        job.verificationStatus !== 'Pending Verification'
      ) {
        return false;
      }
      if (
        verificationFilter === 'sample' &&
        job.verificationStatus !== 'Sample / Demo Data'
      ) {
        return false;
      }
      if (verificationFilter === 'closed' && !res.isClosed) return false;

      if (category !== 'All' && job.recruitmentCategory !== category) return false;
      if (q) {
        const hay =
          `${job.title} ${job.organization} ${job.shortOrg} ${job.recruitmentCategory} ${job.advtNumber} ${job.state}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      if (filter === 'eligible') return res.status === 'eligible';
      if (filter === 'manual_verification') return res.status === 'manual_verification';
      if (filter === 'not_eligible') return res.status === 'not_eligible';
      if (filter === 'saved') return Boolean(rec && rec.stage !== 'none');
      if (filter === 'applied') {
        return Boolean(
          rec && (rec.stage === 'applied' || rec.stage === 'admit_card' || rec.stage === 'result')
        );
      }
      return true;
    });

    const statusOrder = { eligible: 0, manual_verification: 1, not_eligible: 2 };
    return list.sort((a, b) => {
      const ra = resultsMap[a.id];
      const rb = resultsMap[b.id];
      if (sortBy === 'vacancies') {
        return (b.vacancies ?? -1) - (a.vacancies ?? -1);
      }
      if (sortBy === 'status') {
        return statusOrder[ra.status] - statusOrder[rb.status] || ra.daysLeft - rb.daysLeft;
      }
      if (ra.isClosed !== rb.isClosed) return ra.isClosed ? 1 : -1;
      return ra.daysLeft - rb.daysLeft;
    });
  }, [jobs, resultsMap, trackedMap, filter, verificationFilter, category, search, sortBy]);

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-semibold text-slate-900 tracking-tight">
            Eligibility Dashboard
          </h1>
          <p className="text-sm text-slate-600 mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span>{currentAge !== null ? `${currentAge} yrs` : 'DOB not provided'}</span>
            <span aria-hidden="true">·</span>
            <span>{profile.category || 'Category not provided'}</span>
            <span aria-hidden="true">·</span>
            <span>
              {profile.educationLevel || 'Education not provided'}
              {profile.stream ? ` (${profile.stream})` : ''}
            </span>
            {profile.domicileState && (
              <>
                <span aria-hidden="true">·</span>
                <span>{profile.domicileState}</span>
              </>
            )}
          </p>
        </div>

        <button
          type="button"
          onClick={() => onNavigate('profile')}
          className="self-start md:self-auto px-4 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap min-h-[40px]"
        >
          Profile {completion.overallPercentage}% complete
        </button>
      </div>

      {/* Honest Data Verification Notice when catalog only has sample/pending data */}
      {stats.verifiedCount === 0 && (
        <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm text-slate-700">
            <Info className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
            <span>
              Showing <span className="font-medium text-slate-900">Sample / Demo</span> and{' '}
              <span className="font-medium text-slate-900">Pending Verification</span> reference
              records ({stats.sampleCount} sample open, {stats.closedCount} expired). Verify dates,
              vacancies, and fees in official PDFs before applying.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('sources')}
            className="self-start sm:self-auto text-xs font-semibold text-blue-700 hover:underline whitespace-nowrap shrink-0"
          >
            Open Source Directory
          </button>
        </div>
      )}

      {/* Incomplete profile callout */}
      {completion.overallPercentage < 60 && (
        <div className="bg-white border border-amber-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Complete your profile for accurate matching
              </h2>
              <p className="text-sm text-slate-600 mt-0.5">
                Missing fields are flagged as Manual Verification Required instead of failing your
                eligibility. Add DOB, category, qualification, and domicile state to refine results.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('profile')}
            className="self-start sm:self-auto px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
          >
            Complete profile
          </button>
        </div>
      )}

      {/* 4-Column Flat KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 divide-x divide-slate-200 overflow-hidden">
        <button
          type="button"
          onClick={() => {
            setVerificationFilter('active_all');
            setFilter('eligible');
          }}
          className="p-5 text-left hover:bg-slate-50 transition-colors"
        >
          <div className="text-xs font-medium text-slate-500">Verified eligible (open)</div>
          <div className="font-mono text-3xl font-semibold text-emerald-700 tabular-nums mt-2">
            {stats.eligibleVerifiedOpen}
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            +{stats.eligibleSampleOpen} sample/demo matches
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setVerificationFilter('active_all');
            setFilter('manual_verification');
          }}
          className="p-5 text-left hover:bg-slate-50 transition-colors"
        >
          <div className="text-xs font-medium text-slate-500">Manual verification</div>
          <div className="font-mono text-3xl font-semibold text-amber-700 tabular-nums mt-2">
            {stats.manualReviewOpen}
          </div>
          <div className="text-xs text-slate-500 mt-1 tabular-nums">
            {stats.closingSoon} closing within 14d (IST)
          </div>
        </button>

        <button
          type="button"
          onClick={() => setFilter('saved')}
          className="p-5 text-left hover:bg-slate-50 transition-colors"
        >
          <div className="text-xs font-medium text-slate-500">Tracked exams</div>
          <div className="font-mono text-3xl font-semibold text-slate-900 tabular-nums mt-2">
            {stats.saved}
          </div>
          <div className="text-xs text-slate-500 mt-1">Saved or in progress</div>
        </button>

        <button
          type="button"
          onClick={() => setFilter('applied')}
          className="p-5 text-left hover:bg-slate-50 transition-colors"
        >
          <div className="text-xs font-medium text-slate-500">Applications submitted</div>
          <div className="font-mono text-3xl font-semibold text-blue-700 tabular-nums mt-2">
            {stats.applied}
          </div>
          <div className="text-xs text-slate-500 mt-1">Applied / Admit Card / Result</div>
        </button>
      </div>

      {/* Verified Official Notifications Strip (when genuinely verified live records exist) */}
      {verifiedHighlights.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Verified official notifications
            </h2>
            <button
              type="button"
              onClick={() => setVerificationFilter('verified')}
              className="text-xs font-semibold text-emerald-700 hover:underline"
            >
              View all verified ({stats.verifiedCount})
            </button>
          </div>
          <div className="grid md:grid-cols-3 gap-4">
            {verifiedHighlights.map((job) => {
              const res = resultsMap[job.id];
              return (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => onSelectJob(job.id)}
                  className="bg-white border border-emerald-200 rounded-xl p-5 text-left hover:border-emerald-300 transition-colors flex flex-col justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-emerald-700 font-medium truncate">
                        Verified · {job.shortOrg}
                      </span>
                      <span className="font-mono text-slate-600 tabular-nums shrink-0">
                        {res ? `${res.daysLeft}d left` : 'Open'}
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-slate-900 mt-1.5 leading-snug">
                      {job.title}
                    </h3>
                  </div>
                  <div className="flex items-center justify-between text-xs text-slate-600 pt-3 border-t border-slate-100 tabular-nums">
                    <span>{formatVacancies(job.vacancies)}</span>
                    <span>{res?.status === 'eligible' ? 'Eligible' : res?.status === 'manual_verification' ? 'Manual verify' : 'Check details'}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Urgent Deadlines Strip */}
      {urgentJobs.length > 0 && (
        <section className="space-y-3">
          <h2 className="font-display text-lg font-semibold text-slate-900">
            Closing soon (IST)
          </h2>
          <div className="grid md:grid-cols-3 gap-4">
            {urgentJobs.map((job) => {
              const res = resultsMap[job.id];
              return (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => onSelectJob(job.id)}
                  className="bg-white border border-slate-200 rounded-xl p-5 text-left hover:border-slate-300 transition-colors flex flex-col justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
                      <span className="truncate">
                        {job.shortOrg} · {shortVerificationLabel(job.verificationStatus)}
                      </span>
                      <span className="font-mono font-medium text-amber-700 tabular-nums shrink-0">
                        {res.daysLeft}d left
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-slate-900 mt-1.5 leading-snug">
                      {job.title}
                    </h3>
                  </div>
                  <div className="flex items-center justify-between text-xs text-slate-600 pt-3 border-t border-slate-100 tabular-nums">
                    <span>{formatVacancies(job.vacancies)}</span>
                    <span>{formatFee(res.applicableFee)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Recently Published (IST) */}
      {recentlyPublished.length > 0 && verifiedHighlights.length === 0 && (
        <section className="space-y-3">
          <h2 className="font-display text-lg font-semibold text-slate-900">
            Recently listed reference notices
          </h2>
          <div className="grid md:grid-cols-3 gap-4">
            {recentlyPublished.map((job) => {
              const res = resultsMap[job.id];
              return (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => onSelectJob(job.id)}
                  className="bg-white border border-slate-200 rounded-xl p-5 text-left hover:border-slate-300 transition-colors flex flex-col justify-between gap-2.5"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
                      <span className="truncate">{job.shortOrg}</span>
                      <span className="text-amber-700 shrink-0">
                        {shortVerificationLabel(job.verificationStatus)}
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-slate-900 mt-1 leading-snug">
                      {job.title}
                    </h3>
                  </div>
                  <div className="flex items-center justify-between text-xs text-slate-500 pt-2.5 border-t border-slate-100 tabular-nums">
                    <span>{job.publicationDate ? formatIndianDate(job.publicationDate) : '—'}</span>
                    <span>{res?.status === 'eligible' ? 'Match' : res?.status === 'manual_verification' ? 'Manual verify' : 'Not eligible'}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Search, Segmented Filters & Table */}
      <section className="space-y-4">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg overflow-x-auto max-w-full">
            {(
              [
                ['all', 'All'],
                ['eligible', 'Eligible'],
                ['manual_verification', 'Manual verify'],
                ['saved', 'Tracked'],
                ['applied', 'Applied'],
                ['not_eligible', 'Not eligible'],
              ] as [MatchFilter, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 transition-colors min-h-[32px] ${
                  filter === key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[180px] sm:w-60">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search exam, body, state..."
                className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm placeholder:text-slate-400 min-h-[40px]"
              />
            </div>

            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as RecruitmentCategory | 'All')}
              aria-label="Filter by recruitment category"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 max-w-[220px] min-h-[40px]"
            >
              <option value="All">All categories (23)</option>
              {RECRUITMENT_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>

            <select
              value={verificationFilter}
              onChange={(e) => setVerificationFilter(e.target.value as VerificationFilter)}
              aria-label="Filter by verification status"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 min-h-[40px]"
            >
              <option value="active_all">Open / Active</option>
              <option value="verified">Verified Official</option>
              <option value="pending">Pending Verification</option>
              <option value="sample">Sample / Demo</option>
              <option value="closed">Expired / Closed ({stats.closedCount})</option>
            </select>

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortOption)}
              aria-label="Sort exams"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 min-h-[40px]"
            >
              <option value="deadline">Sort: Deadline</option>
              <option value="status">Sort: Eligibility</option>
              <option value="vacancies">Sort: Vacancies</option>
            </select>
          </div>
        </div>

        {/* Desktop Table */}
        <div className="hidden md:block bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 px-5">Notification & Conducting Body</th>
                  <th className="py-3 px-4">Eligibility</th>
                  <th className="py-3 px-4">Age Fit</th>
                  <th className="py-3 px-4 text-right">Vacancies</th>
                  <th className="py-3 px-4 text-right">Your Fee</th>
                  <th className="py-3 px-4 text-right">Last Date (IST)</th>
                  <th className="py-3 px-4 text-center">Track</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredJobs.map((job) => {
                  const res = resultsMap[job.id];
                  const rec = trackedMap[job.id];
                  const isSaved = Boolean(rec && rec.stage !== 'none');
                  return (
                    <tr
                      key={job.id}
                      className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                      onClick={() => onSelectJob(job.id)}
                    >
                      <td className="py-3.5 px-5 max-w-sm">
                        <div className="font-medium text-slate-900 leading-snug">{job.title}</div>
                        <div className="text-xs text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span>{job.shortOrg}</span>
                          <span aria-hidden="true">·</span>
                          <span>{job.minEducation}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              job.verificationStatus === 'Verified Official Notification'
                                ? 'text-emerald-700 font-medium'
                                : job.verificationStatus === 'Expired' ||
                                  job.verificationStatus === 'Cancelled'
                                ? 'text-slate-400'
                                : 'text-amber-700'
                            }
                          >
                            {shortVerificationLabel(job.verificationStatus)}
                          </span>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        {res.status === 'eligible' ? (
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Eligible
                          </span>
                        ) : res.status === 'manual_verification' ? (
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700">
                            <Clock className="w-3.5 h-3.5" />
                            Manual verify
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700">
                            <XCircle className="w-3.5 h-3.5" />
                            Not eligible
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap font-mono text-xs text-slate-700 tabular-nums">
                        {res.ageAtCutoffYears !== null && res.effectiveMaxAge !== null
                          ? `${res.ageAtCutoffYears} / ${res.effectiveMaxAge}y`
                          : res.effectiveMaxAge !== null
                          ? `≤ ${res.effectiveMaxAge}y`
                          : 'Check PDF'}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap text-right font-mono text-xs text-slate-800 tabular-nums">
                        {formatVacancies(job.vacancies)}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap text-right font-mono text-xs text-slate-800 tabular-nums">
                        {formatFee(res.applicableFee)}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap text-right tabular-nums">
                        <div className="text-xs text-slate-900 font-medium">
                          {formatIndianDate(job.applicationEndDate)}
                        </div>
                        <div
                          className={`text-[11px] mt-0.5 ${
                            res.isClosed
                              ? 'text-slate-400'
                              : res.isClosingSoon
                              ? 'text-amber-700 font-medium'
                              : 'text-slate-500'
                          }`}
                        >
                          {res.isClosed ? 'Closed' : `${res.daysLeft} days left`}
                        </div>
                      </td>
                      <td
                        className="py-3.5 px-4 text-center"
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleSave(job.id);
                        }}
                      >
                        <button
                          type="button"
                          aria-label={isSaved ? 'Remove from tracked' : 'Save job'}
                          className={`p-2 rounded-lg transition-colors min-h-[36px] min-w-[36px] inline-flex items-center justify-center ${
                            isSaved
                              ? 'text-blue-700 bg-blue-50 hover:bg-blue-100'
                              : 'text-slate-400 hover:text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          {isSaved ? (
                            <BookmarkCheck className="w-4 h-4" />
                          ) : (
                            <Bookmark className="w-4 h-4" />
                          )}
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {filteredJobs.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-12 px-5 text-center">
                      <p className="text-sm font-medium text-slate-800">
                        No notifications match the current filters.
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setFilter('all');
                          setCategory('All');
                          setVerificationFilter('active_all');
                          setSearch('');
                        }}
                        className="mt-3 text-sm font-medium text-blue-700 hover:underline"
                      >
                        Reset filters
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Mobile Cards */}
        <div className="md:hidden space-y-3">
          {filteredJobs.map((job) => {
            const res = resultsMap[job.id];
            const rec = trackedMap[job.id];
            const isSaved = Boolean(rec && rec.stage !== 'none');
            return (
              <div
                key={job.id}
                onClick={() => onSelectJob(job.id)}
                className="bg-white border border-slate-200 rounded-xl p-4 space-y-3 active:bg-slate-50"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs text-slate-500">
                      {job.shortOrg} · {job.minEducation} ·{' '}
                      {shortVerificationLabel(job.verificationStatus)}
                    </div>
                    <h3 className="text-sm font-semibold text-slate-900 mt-0.5 leading-snug">
                      {job.title}
                    </h3>
                  </div>
                  <button
                    type="button"
                    aria-label={isSaved ? 'Remove from tracked' : 'Save job'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleSave(job.id);
                    }}
                    className={`p-2 rounded-lg shrink-0 min-h-[40px] min-w-[40px] flex items-center justify-center ${
                      isSaved ? 'text-blue-700 bg-blue-50' : 'text-slate-400'
                    }`}
                  >
                    {isSaved ? (
                      <BookmarkCheck className="w-4 h-4" />
                    ) : (
                      <Bookmark className="w-4 h-4" />
                    )}
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-2 border-t border-slate-100 tabular-nums">
                  {res.status === 'eligible' ? (
                    <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Eligible
                    </span>
                  ) : res.status === 'manual_verification' ? (
                    <span className="inline-flex items-center gap-1 font-medium text-amber-700">
                      <Clock className="w-3.5 h-3.5" />
                      Manual verify
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 font-medium text-red-700">
                      <XCircle className="w-3.5 h-3.5" />
                      Not eligible
                    </span>
                  )}
                  <span className="text-slate-600">{formatVacancies(job.vacancies)}</span>
                  <span
                    className={
                      res.isClosed
                        ? 'text-slate-400'
                        : res.isClosingSoon
                        ? 'text-amber-700 font-medium'
                        : 'text-slate-600'
                    }
                  >
                    {res.isClosed ? 'Closed' : `${res.daysLeft}d left (IST)`}
                  </span>
                </div>
              </div>
            );
          })}

          {filteredJobs.length === 0 && (
            <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
              <p className="text-sm text-slate-700">No notifications match your filters.</p>
              <button
                type="button"
                onClick={() => {
                  setFilter('all');
                  setCategory('All');
                  setVerificationFilter('active_all');
                  setSearch('');
                }}
                className="mt-2 text-sm font-medium text-blue-700 hover:underline"
              >
                Reset filters
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
