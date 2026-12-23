import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  Clock,
  Info,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import { EDUCATION_LEVELS, RECRUITMENT_CATEGORIES } from '../data/indianStates';
import type {
  ActiveRoute,
  DataVerificationStatus,
  EducationLevel,
  EligibilityResult,
  JobNotification,
  JobTrackingRecord,
  RecruitmentCategory,
  StudentProfile,
} from '../types';
import { computeExactAge, formatIndianDate, getTodayIST } from '../utils/eligibility';
import { computeProfileCompletion } from '../utils/validation';
import { isVerifiedActiveJob } from '../utils/jobValidation';
import {
  Button,
  EmptyState,
  Pagination,
  ProgressBar,
  SearchInput,
  Select,
  StatusLabel,
} from './ui';

type MatchFilter =
  | 'all'
  | 'eligible'
  | 'manual_verification'
  | 'saved'
  | 'applied'
  | 'not_eligible';

type VerificationFilter = 'active_all' | 'verified' | 'pending' | 'sample' | 'closed';

type DeadlineFilter = 'all' | '7d' | '14d' | '30d';

type SortOption = 'deadline' | 'vacancies' | 'status';

const PAGE_SIZE = 12;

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
  const [educationFilter, setEducationFilter] = useState<Exclude<EducationLevel, ''> | 'All'>('All');
  const [stateFilter, setStateFilter] = useState<string>('All');
  const [orgFilter, setOrgFilter] = useState<string>('All');
  const [deadlineFilter, setDeadlineFilter] = useState<DeadlineFilter>('all');
  const [sortBy, setSortBy] = useState<SortOption>('deadline');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const completion = useMemo(() => computeProfileCompletion(profile), [profile]);

  const currentAge = useMemo(() => {
    if (!profile.dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(profile.dateOfBirth)) return null;
    return computeExactAge(profile.dateOfBirth, getTodayIST()).years;
  }, [profile.dateOfBirth]);

  const availableStates = useMemo(() => {
    const set = new Set<string>();
    for (const j of jobs) {
      if (j.state) set.add(j.state);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [jobs]);

  const availableOrgs = useMemo(() => {
    const set = new Set<string>();
    for (const j of jobs) {
      if (j.shortOrg) set.add(j.shortOrg);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [jobs]);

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
      if (educationFilter !== 'All' && job.minEducation !== educationFilter) return false;
      if (stateFilter !== 'All' && job.state !== stateFilter) return false;
      if (orgFilter !== 'All' && job.shortOrg !== orgFilter) return false;
      if (deadlineFilter !== 'all') {
        const maxDays = deadlineFilter === '7d' ? 7 : deadlineFilter === '14d' ? 14 : 30;
        if (res.isClosed || res.daysLeft > maxDays) return false;
      }

      if (q) {
        const hay =
          `${job.title} ${job.organization} ${job.shortOrg} ${job.recruitmentCategory} ${job.advtNumber} ${job.state} ${job.minEducation}`.toLowerCase();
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
  }, [
    jobs,
    resultsMap,
    trackedMap,
    filter,
    verificationFilter,
    category,
    educationFilter,
    stateFilter,
    orgFilter,
    deadlineFilter,
    search,
    sortBy,
  ]);

  const hasActiveFilters =
    filter !== 'all' ||
    verificationFilter !== 'active_all' ||
    category !== 'All' ||
    educationFilter !== 'All' ||
    stateFilter !== 'All' ||
    orgFilter !== 'All' ||
    deadlineFilter !== 'all' ||
    search.trim().length > 0;

  const resetAllFilters = () => {
    setFilter('all');
    setVerificationFilter('active_all');
    setCategory('All');
    setEducationFilter('All');
    setStateFilter('All');
    setOrgFilter('All');
    setDeadlineFilter('all');
    setSearch('');
    setPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(filteredJobs.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageJobs = filteredJobs.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const firstName = profile.fullName ? profile.fullName.trim().split(' ')[0] : '';

  return (
    <div className="space-y-8">
      {/* Welcome & Profile Summary Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight">
            {firstName ? `Welcome, ${firstName}` : 'Eligibility Dashboard'}
          </h1>
          <p className="text-sm text-[#475569] dark:text-[#CBD5E1] flex flex-wrap items-center gap-x-2 gap-y-0.5">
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
          className="self-start md:self-auto px-4 py-2 text-sm font-medium text-[#142D4E] dark:text-[#E2E8F0] bg-white dark:bg-[#18253D] border border-[#CBD5E1] dark:border-[#475569] rounded-lg hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] transition-colors whitespace-nowrap min-h-[42px] tabular-nums"
        >
          Profile {completion.overallPercentage}% complete
        </button>
      </div>

      {/* Honest Data Verification Notice when catalog only has sample/pending data */}
      {stats.verifiedCount === 0 && (
        <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm text-[#475569] dark:text-[#CBD5E1]">
            <Info className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA] shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              Showing{' '}
              <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9]">Sample / Demo</span>{' '}
              and{' '}
              <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                Pending Verification
              </span>{' '}
              reference records ({stats.sampleCount} sample open, {stats.closedCount} expired).
              Verify dates, vacancies, and fees in official PDFs before applying.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('sources')}
            className="self-start sm:self-auto text-xs font-semibold text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap shrink-0"
          >
            Open Source Directory
          </button>
        </div>
      )}

      {/* Incomplete profile callout */}
      {completion.overallPercentage < 60 && (
        <div className="bg-white dark:bg-[#18253D] border border-[#FDE68A] dark:border-[#92400E]/60 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
          <div className="space-y-3 flex-1 min-w-0">
            <div className="flex items-start gap-3">
              <AlertCircle
                className="w-5 h-5 text-[#B45309] dark:text-[#FBBF24] shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <div>
                <h2 className="text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                  Complete your profile for accurate matching
                </h2>
                <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-0.5">
                  Missing fields are flagged as Manual Verification Required instead of failing your
                  eligibility. Add DOB, category, qualification, and domicile state to refine results.
                </p>
              </div>
            </div>
            <ProgressBar
              value={completion.overallPercentage}
              label="Profile completeness"
              tone="teal"
              className="max-w-sm"
            />
          </div>
          <Button
            variant="primary"
            onClick={() => onNavigate('profile')}
            className="self-start sm:self-auto shrink-0"
          >
            Complete profile
          </Button>
        </div>
      )}

      {/* 4-Column Flat KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-[#E2E8F0] dark:bg-[#334155] border border-[#E2E8F0] dark:border-[#334155] rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => {
            setVerificationFilter('active_all');
            setFilter('eligible');
            setPage(1);
          }}
          className="p-4 sm:p-5 text-left bg-white dark:bg-[#18253D] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] transition-colors"
        >
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Verified eligible (open)
          </div>
          <div className="font-mono text-3xl font-semibold text-[#15803D] dark:text-[#4ADE80] tabular-nums mt-2">
            {stats.eligibleVerifiedOpen}
          </div>
          <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1 tabular-nums">
            +{stats.eligibleSampleOpen} sample/demo matches
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setVerificationFilter('active_all');
            setFilter('manual_verification');
            setPage(1);
          }}
          className="p-4 sm:p-5 text-left bg-white dark:bg-[#18253D] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] transition-colors"
        >
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Manual verification
          </div>
          <div className="font-mono text-3xl font-semibold text-[#B45309] dark:text-[#FBBF24] tabular-nums mt-2">
            {stats.manualReviewOpen}
          </div>
          <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1 tabular-nums">
            {stats.closingSoon} closing within 14d (IST)
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setFilter('saved');
            setPage(1);
          }}
          className="p-4 sm:p-5 text-left bg-white dark:bg-[#18253D] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] transition-colors"
        >
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">Tracked exams</div>
          <div className="font-mono text-3xl font-semibold text-[#142D4E] dark:text-[#F1F5F9] tabular-nums mt-2">
            {stats.saved}
          </div>
          <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1">
            Saved or in progress
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setFilter('applied');
            setPage(1);
          }}
          className="p-4 sm:p-5 text-left bg-white dark:bg-[#18253D] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] transition-colors"
        >
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Applications submitted
          </div>
          <div className="font-mono text-3xl font-semibold text-[#2563EB] dark:text-[#60A5FA] tabular-nums mt-2">
            {stats.applied}
          </div>
          <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1">
            Applied / Admit Card / Result
          </div>
        </button>
      </div>

      {/* Verified Official Notifications Strip */}
      {verifiedHighlights.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Verified official notifications
            </h2>
            <button
              type="button"
              onClick={() => {
                setVerificationFilter('verified');
                setPage(1);
              }}
              className="text-xs font-semibold text-[#15803D] dark:text-[#4ADE80] hover:underline"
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
                  className="bg-white dark:bg-[#18253D] border border-[#BBF7D0] dark:border-[#15803D]/50 rounded-xl p-5 text-left hover:border-[#15803D] dark:hover:border-[#4ADE80] transition-colors flex flex-col justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-[#15803D] dark:text-[#4ADE80] font-semibold truncate">
                        Verified · {job.shortOrg}
                      </span>
                      <span className="font-mono text-[#475569] dark:text-[#CBD5E1] tabular-nums shrink-0">
                        {res ? `${res.daysLeft}d left` : 'Open'}
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] mt-1.5 leading-snug">
                      {job.title}
                    </h3>
                  </div>
                  <div className="flex items-center justify-between text-xs text-[#64748B] dark:text-[#94A3B8] pt-3 border-t border-[#E2E8F0] dark:border-[#334155] tabular-nums">
                    <span>{formatVacancies(job.vacancies)}</span>
                    <span>
                      {res?.status === 'eligible'
                        ? 'Eligible'
                        : res?.status === 'manual_verification'
                        ? 'Manual verify'
                        : 'Check details'}
                    </span>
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
          <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
            Upcoming deadlines (IST)
          </h2>
          <div className="grid md:grid-cols-3 gap-4">
            {urgentJobs.map((job) => {
              const res = resultsMap[job.id];
              return (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => onSelectJob(job.id)}
                  className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-5 text-left hover:border-[#93C5FD] dark:hover:border-[#3B82F6] transition-colors flex flex-col justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs text-[#64748B] dark:text-[#94A3B8]">
                      <span className="truncate">
                        {job.shortOrg} · {shortVerificationLabel(job.verificationStatus)}
                      </span>
                      <span className="font-mono font-semibold text-[#B45309] dark:text-[#FBBF24] tabular-nums shrink-0">
                        {res.daysLeft}d left
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] mt-1.5 leading-snug">
                      {job.title}
                    </h3>
                  </div>
                  <div className="flex items-center justify-between text-xs text-[#475569] dark:text-[#CBD5E1] pt-3 border-t border-[#E2E8F0] dark:border-[#334155] tabular-nums">
                    <span>{formatVacancies(job.vacancies)}</span>
                    <span>{formatFee(res.applicableFee)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Recently Listed Reference Notices */}
      {recentlyPublished.length > 0 && verifiedHighlights.length === 0 && (
        <section className="space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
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
                  className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-5 text-left hover:border-[#93C5FD] dark:hover:border-[#3B82F6] transition-colors flex flex-col justify-between gap-2.5"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 text-xs text-[#64748B] dark:text-[#94A3B8]">
                      <span className="truncate">{job.shortOrg}</span>
                      <span className="text-[#B45309] dark:text-[#FBBF24] shrink-0">
                        {shortVerificationLabel(job.verificationStatus)}
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] mt-1 leading-snug">
                      {job.title}
                    </h3>
                  </div>
                  <div className="flex items-center justify-between text-xs text-[#64748B] dark:text-[#94A3B8] pt-2.5 border-t border-[#E2E8F0] dark:border-[#334155] tabular-nums">
                    <span>{job.publicationDate ? formatIndianDate(job.publicationDate) : '—'}</span>
                    <span>
                      {res?.status === 'eligible'
                        ? 'Eligible'
                        : res?.status === 'manual_verification'
                        ? 'Manual verify'
                        : 'Not eligible'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Job Discovery Search, Filters & Results */}
      <section className="space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div
            className="flex items-center gap-1 p-1 bg-[#E2E8F0]/70 dark:bg-[#18253D] rounded-xl overflow-x-auto max-w-full"
            role="group"
            aria-label="Filter by eligibility match"
          >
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
                aria-pressed={filter === key}
                onClick={() => {
                  setFilter(key);
                  setPage(1);
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 transition-colors min-h-[34px] ${
                  filter === key
                    ? 'bg-white dark:bg-[#18253D] text-[#142D4E] dark:text-[#F1F5F9] shadow-sm'
                    : 'text-[#475569] dark:text-[#CBD5E1] hover:text-[#142D4E] dark:hover:text-[#F1F5F9]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2.5">
            <span className="text-xs text-[#64748B] dark:text-[#94A3B8] tabular-nums whitespace-nowrap">
              {filteredJobs.length} result{filteredJobs.length === 1 ? '' : 's'}
            </span>
            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={resetAllFilters}
                leftIcon={<RotateCcw className="w-3.5 h-3.5" />}
              >
                Clear filters
              </Button>
            )}
          </div>
        </div>

        {/* Multi-filter Toolbar */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-2.5">
          <SearchInput
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            onClear={() => {
              setSearch('');
              setPage(1);
            }}
            placeholder="Search title, body, advt..."
            aria-label="Search notifications"
            className="sm:col-span-2 xl:col-span-2"
          />

          <Select
            value={educationFilter}
            onChange={(e) => {
              setEducationFilter(e.target.value as Exclude<EducationLevel, ''> | 'All');
              setPage(1);
            }}
            aria-label="Filter by minimum qualification"
          >
            <option value="All">All qualifications</option>
            {EDUCATION_LEVELS.map((lvl) => (
              <option key={lvl} value={lvl}>
                {lvl}
              </option>
            ))}
          </Select>

          <Select
            value={stateFilter}
            onChange={(e) => {
              setStateFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter by state or jurisdiction"
          >
            <option value="All">All states / scope</option>
            {availableStates.map((st) => (
              <option key={st} value={st}>
                {st}
              </option>
            ))}
          </Select>

          <Select
            value={orgFilter}
            onChange={(e) => {
              setOrgFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter by organization"
          >
            <option value="All">All organizations</option>
            {availableOrgs.map((org) => (
              <option key={org} value={org}>
                {org}
              </option>
            ))}
          </Select>

          <Select
            value={category}
            onChange={(e) => {
              setCategory(e.target.value as RecruitmentCategory | 'All');
              setPage(1);
            }}
            aria-label="Filter by recruitment category"
          >
            <option value="All">All categories</option>
            {RECRUITMENT_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>

          <div className="flex gap-2">
            <Select
              value={deadlineFilter}
              onChange={(e) => {
                setDeadlineFilter(e.target.value as DeadlineFilter);
                setPage(1);
              }}
              aria-label="Filter by deadline window"
              className="flex-1 min-w-0"
            >
              <option value="all">Any deadline</option>
              <option value="7d">Next 7d</option>
              <option value="14d">Next 14d</option>
              <option value="30d">Next 30d</option>
            </Select>
          </div>
        </div>

        {/* Status & Sort row */}
        <div className="flex flex-wrap items-center gap-2.5">
          <Select
            value={verificationFilter}
            onChange={(e) => {
              setVerificationFilter(e.target.value as VerificationFilter);
              setPage(1);
            }}
            aria-label="Filter by verification status"
            className="w-auto min-w-[180px]"
          >
            <option value="active_all">Status: Open / Active</option>
            <option value="verified">Verified Official</option>
            <option value="pending">Pending Verification</option>
            <option value="sample">Sample / Demo</option>
            <option value="closed">Expired / Closed ({stats.closedCount})</option>
          </Select>

          <Select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortOption)}
            aria-label="Sort exams"
            className="w-auto min-w-[165px]"
          >
            <option value="deadline">Sort: Deadline</option>
            <option value="status">Sort: Eligibility</option>
            <option value="vacancies">Sort: Vacancies</option>
          </Select>
        </div>

        {/* Desktop Table */}
        <div className="hidden md:block bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
                  <th className="py-3 px-5">Notification &amp; Conducting Body</th>
                  <th className="py-3 px-4">Eligibility</th>
                  <th className="py-3 px-4">Age Fit</th>
                  <th className="py-3 px-4 text-right">Vacancies</th>
                  <th className="py-3 px-4 text-right">Your Fee</th>
                  <th className="py-3 px-4 text-right">Last Date (IST)</th>
                  <th className="py-3 px-4 text-center">Track</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]/70 dark:divide-[#334155] text-sm">
                {pageJobs.map((job) => {
                  const res = resultsMap[job.id];
                  const rec = trackedMap[job.id];
                  const isSaved = Boolean(rec && rec.stage !== 'none');
                  return (
                    <tr
                      key={job.id}
                      tabIndex={0}
                      className="hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B]/60 focus-visible:bg-[#EFF6FF]/60 dark:focus-visible:bg-[#1E2F4B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#2563EB] dark:focus-visible:ring-[#60A5FA] transition-colors cursor-pointer"
                      onClick={() => onSelectJob(job.id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectJob(job.id);
                        }
                      }}
                    >
                      <td className="py-3.5 px-5 max-w-sm">
                        <div className="font-medium text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                          {job.title}
                        </div>
                        <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span>{job.shortOrg}</span>
                          <span aria-hidden="true">·</span>
                          <span>{job.minEducation}</span>
                          <span aria-hidden="true">·</span>
                          <span>{job.state}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              job.verificationStatus === 'Verified Official Notification'
                                ? 'text-[#15803D] dark:text-[#4ADE80] font-medium'
                                : job.verificationStatus === 'Expired' ||
                                  job.verificationStatus === 'Cancelled'
                                ? 'text-[#64748B] dark:text-[#94A3B8]'
                                : 'text-[#B45309] dark:text-[#FBBF24]'
                            }
                          >
                            {shortVerificationLabel(job.verificationStatus)}
                          </span>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        {res.status === 'eligible' ? (
                          <StatusLabel tone="success">Eligible</StatusLabel>
                        ) : res.status === 'manual_verification' ? (
                          <StatusLabel tone="warning">Manual verify</StatusLabel>
                        ) : (
                          <StatusLabel tone="error">Not eligible</StatusLabel>
                        )}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap font-mono text-xs text-[#334155] dark:text-[#CBD5E1] tabular-nums">
                        {res.ageAtCutoffYears !== null && res.effectiveMaxAge !== null
                          ? `${res.ageAtCutoffYears} / ${res.effectiveMaxAge}y`
                          : res.effectiveMaxAge !== null
                          ? `≤ ${res.effectiveMaxAge}y`
                          : 'Check PDF'}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap text-right font-mono text-xs text-[#0F172A] dark:text-[#E2E8F0] tabular-nums">
                        {formatVacancies(job.vacancies)}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap text-right font-mono text-xs text-[#0F172A] dark:text-[#E2E8F0] tabular-nums">
                        {formatFee(res.applicableFee)}
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap text-right tabular-nums">
                        <div className="text-xs text-[#0F172A] dark:text-[#F1F5F9] font-medium">
                          {formatIndianDate(job.applicationEndDate)}
                        </div>
                        <div
                          className={`text-[11px] mt-0.5 ${
                            res.isClosed
                              ? 'text-[#64748B] dark:text-[#94A3B8]'
                              : res.isClosingSoon
                              ? 'text-[#B45309] dark:text-[#FBBF24] font-medium'
                              : 'text-[#64748B] dark:text-[#94A3B8]'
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
                          className={`p-2 rounded-lg transition-colors min-h-[38px] min-w-[38px] inline-flex items-center justify-center ${
                            isSaved
                              ? 'text-[#2563EB] dark:text-[#93C5FD] bg-[#EFF6FF] dark:bg-[#2563EB]/20 hover:bg-[#DBEAFE] dark:hover:bg-[#2563EB]/30'
                              : 'text-[#64748B] dark:text-[#94A3B8] hover:text-[#142D4E] dark:hover:text-[#F1F5F9] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B]'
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
                      <p className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                        No notifications match the current filters.
                      </p>
                      <button
                        type="button"
                        onClick={resetAllFilters}
                        className="mt-3 text-sm font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline"
                      >
                        Clear all filters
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
          {pageJobs.map((job) => {
            const res = resultsMap[job.id];
            const rec = trackedMap[job.id];
            const isSaved = Boolean(rec && rec.stage !== 'none');
            return (
              <div
                key={job.id}
                className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onSelectJob(job.id)}
                    className="min-w-0 flex-1 text-left rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] dark:focus-visible:ring-[#60A5FA]"
                  >
                    <div className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                      {job.shortOrg} · {job.minEducation} · {job.state} ·{' '}
                      {shortVerificationLabel(job.verificationStatus)}
                    </div>
                    <h3 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] mt-0.5 leading-snug hover:text-[#2563EB] dark:hover:text-[#60A5FA] transition-colors">
                      {job.title}
                    </h3>
                  </button>
                  <button
                    type="button"
                    aria-label={isSaved ? 'Remove from tracked' : 'Save job'}
                    onClick={() => onToggleSave(job.id)}
                    className={`p-2 rounded-lg shrink-0 min-h-[42px] min-w-[42px] flex items-center justify-center transition-colors ${
                      isSaved
                        ? 'text-[#2563EB] dark:text-[#93C5FD] bg-[#EFF6FF] dark:bg-[#2563EB]/20 hover:bg-[#DBEAFE] dark:hover:bg-[#2563EB]/30'
                        : 'text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B]'
                    }`}
                  >
                    {isSaved ? (
                      <BookmarkCheck className="w-4 h-4" />
                    ) : (
                      <Bookmark className="w-4 h-4" />
                    )}
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-2.5 border-t border-[#E2E8F0] dark:border-[#334155] tabular-nums">
                  {res.status === 'eligible' ? (
                    <span className="inline-flex items-center gap-1 font-medium text-[#15803D] dark:text-[#4ADE80]">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Eligible
                    </span>
                  ) : res.status === 'manual_verification' ? (
                    <span className="inline-flex items-center gap-1 font-medium text-[#B45309] dark:text-[#FBBF24]">
                      <Clock className="w-3.5 h-3.5" />
                      Manual verify
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 font-medium text-[#B91C1C] dark:text-[#FCA5A5]">
                      <XCircle className="w-3.5 h-3.5" />
                      Not eligible
                    </span>
                  )}
                  <span className="text-[#475569] dark:text-[#CBD5E1]">
                    {formatVacancies(job.vacancies)}
                  </span>
                  <span
                    className={
                      res.isClosed
                        ? 'text-[#64748B] dark:text-[#94A3B8]'
                        : res.isClosingSoon
                        ? 'text-[#B45309] dark:text-[#FBBF24] font-medium'
                        : 'text-[#475569] dark:text-[#CBD5E1]'
                    }
                  >
                    {res.isClosed ? 'Closed' : `${res.daysLeft}d left (IST)`}
                  </span>
                </div>
              </div>
            );
          })}

          {filteredJobs.length === 0 && (
            <EmptyState
              icon={<Info className="w-5 h-5" />}
              title="No matching notifications"
              description="Try clearing a filter or broadening your qualification, state, or deadline range."
              action={
                <Button variant="secondary" size="sm" onClick={resetAllFilters}>
                  Clear all filters
                </Button>
              }
            />
          )}
        </div>

        <Pagination
          page={safePage}
          totalPages={totalPages}
          totalItems={filteredJobs.length}
          onPageChange={setPage}
        />
      </section>
    </div>
  );
}
