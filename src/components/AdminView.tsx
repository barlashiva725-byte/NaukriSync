import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  History,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { RECRUITMENT_CATEGORIES } from '../data/indianStates';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import { formatIndianDate } from '../utils/eligibility';
import {
  detectDuplicateJobs,
  isVerifiedActiveJob,
  validateJobForm,
  VERIFICATION_STATUSES,
} from '../utils/jobValidation';
import { AdminJobFormModal } from './AdminJobFormModal';
import { Button, ConfirmDialog, Modal, SearchInput, Select } from './ui';
import type {
  DataVerificationStatus,
  JobNotification,
  JobVerificationHistoryEntry,
  RecruitmentCategory,
} from '../types';

interface AdminViewProps {
  userUid: string;
  userEmail: string;
  emailVerified: boolean;
  isAdmin: boolean;
  adminChecked: boolean;
  adminJobs: JobNotification[];
  loadingAdminJobs: boolean;
  saving: boolean;
  onRefreshAdminStatus: () => Promise<boolean>;
  onRefreshAdminJobs: () => Promise<void>;
  onCreateJob: (
    job: JobNotification,
    actionNote: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onUpdateJob: (
    job: JobNotification,
    existing: JobNotification,
    action: JobVerificationHistoryEntry['action'],
    actionNote: string
  ) => Promise<{ ok: boolean; error?: string }>;
  onDeleteJob: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
  onPreviewJob: (jobId: string) => void;
  onNotify: (message: string) => void;
}

function statusTone(status: DataVerificationStatus): string {
  if (status === 'Verified Official Notification') return 'text-[#15803D] dark:text-[#4ADE80]';
  if (status === 'Pending Verification') return 'text-[#B45309] dark:text-[#FBBF24]';
  if (status === 'Cancelled') return 'text-[#B91C1C] dark:text-[#FCA5A5]';
  if (status === 'Expired') return 'text-[#64748B] dark:text-[#94A3B8]';
  return 'text-[#B45309] dark:text-[#FBBF24]';
}

export function AdminView({
  userUid,
  userEmail,
  emailVerified,
  isAdmin,
  adminChecked,
  adminJobs,
  loadingAdminJobs,
  saving,
  onRefreshAdminStatus,
  onRefreshAdminJobs,
  onCreateJob,
  onUpdateJob,
  onDeleteJob,
  onPreviewJob,
  onNotify,
}: AdminViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<DataVerificationStatus | 'All'>('All');
  const [categoryFilter, setCategoryFilter] = useState<RecruitmentCategory | 'All'>('All');
  const [publishFilter, setPublishFilter] = useState<'all' | 'published' | 'draft'>('all');
  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingJob, setEditingJob] = useState<JobNotification | null>(null);
  const [historyJob, setHistoryJob] = useState<JobNotification | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    kind: 'expire' | 'cancel' | 'delete';
    job: JobNotification;
  } | null>(null);
  const [checkingAccess, setCheckingAccess] = useState(false);

  const actor = useMemo(() => ({ uid: userUid, email: userEmail }), [userUid, userEmail]);

  const duplicateMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const job of adminJobs) {
      const dups = detectDuplicateJobs(job, adminJobs);
      if (dups.length > 0) map.set(job.id, dups.length);
    }
    return map;
  }, [adminJobs]);

  const stats = useMemo(() => {
    let verifiedActive = 0;
    let pending = 0;
    let expiredOrCancelled = 0;
    let published = 0;
    const byCategory = new Map<string, number>();
    const byState = new Map<string, number>();

    for (const job of adminJobs) {
      if (job.isPublished) published++;
      if (isVerifiedActiveJob(job)) verifiedActive++;
      if (job.verificationStatus === 'Pending Verification') pending++;
      if (
        job.verificationStatus === 'Expired' ||
        job.verificationStatus === 'Cancelled' ||
        job.recruitmentStatus === 'Closed' ||
        job.recruitmentStatus === 'Cancelled'
      ) {
        expiredOrCancelled++;
      }
      byCategory.set(job.recruitmentCategory, (byCategory.get(job.recruitmentCategory) ?? 0) + 1);
      byState.set(job.state || 'All India', (byState.get(job.state || 'All India') ?? 0) + 1);
    }

    return {
      total: adminJobs.length,
      published,
      verifiedActive,
      pending,
      expiredOrCancelled,
      duplicates: duplicateMap.size,
      topCategories: Array.from(byCategory.entries()).sort((a, b) => b[1] - a[1]),
      topStates: Array.from(byState.entries()).sort((a, b) => b[1] - a[1]),
    };
  }, [adminJobs, duplicateMap]);

  const filteredJobs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return adminJobs.filter((job) => {
      if (statusFilter !== 'All' && job.verificationStatus !== statusFilter) return false;
      if (categoryFilter !== 'All' && job.recruitmentCategory !== categoryFilter) return false;
      if (publishFilter === 'published' && !job.isPublished) return false;
      if (publishFilter === 'draft' && job.isPublished) return false;
      if (q) {
        const hay =
          `${job.id} ${job.title} ${job.organization} ${job.advtNumber} ${job.state} ${job.recruitmentCategory}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [adminJobs, search, statusFilter, categoryFilter, publishFilter]);

  const handleCopyUid = async () => {
    try {
      await navigator.clipboard.writeText(userUid);
      onNotify('Copied Auth UID to clipboard.');
    } catch {
      onNotify('Could not copy UID automatically. Select and copy it manually.');
    }
  };

  const handleRecheckAccess = async () => {
    setCheckingAccess(true);
    try {
      const ok = await onRefreshAdminStatus();
      onNotify(
        ok
          ? 'Administrator access verified.'
          : 'This account does not have active administrator access yet.'
      );
    } finally {
      setCheckingAccess(false);
    }
  };

  const handleQuickPublishToggle = async (job: JobNotification) => {
    const nextPublished = !job.isPublished;
    if (nextPublished && job.verificationStatus === 'Verified Official Notification') {
      const check = validateJobForm(job, actor);
      if (!check.valid) {
        onNotify(
          `Cannot publish as verified until required evidence is complete: ${Object.values(check.errors)[0]}`
        );
        setEditingJob(job);
        setModalMode('edit');
        return;
      }
    }
    await onUpdateJob(
      { ...job, isPublished: nextPublished },
      job,
      nextPublished ? 'published' : 'unpublished',
      nextPublished ? 'Published to authenticated users' : 'Unpublished from user dashboard'
    );
  };

  const handleQuickStatus = async (
    job: JobNotification,
    nextVerification: DataVerificationStatus,
    nextRecruitment: JobNotification['recruitmentStatus'],
    action: JobVerificationHistoryEntry['action'],
    note: string
  ): Promise<{ ok: boolean; error?: string }> => {
    const next: JobNotification = {
      ...job,
      verificationStatus: nextVerification,
      recruitmentStatus: nextRecruitment,
      isPublished: nextVerification === 'Cancelled' ? false : job.isPublished,
    };
    return onUpdateJob(next, job, action, note);
  };

  const cardCls =
    'bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl';

  if (!adminChecked) {
    return (
      <div className={`${cardCls} p-12 flex items-center justify-center gap-3 text-sm text-[#475569] dark:text-[#CBD5E1]`}>
        <Loader2 className="w-4 h-4 animate-spin text-[#2563EB] dark:text-[#60A5FA]" />
        Verifying administrator privileges...
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="max-w-2xl mx-auto space-y-6">
        <div className={`${cardCls} p-6 sm:p-8 space-y-5`}>
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-xl bg-[#F1F5F9] dark:bg-[#18253D] text-[#334155] dark:text-[#CBD5E1] shrink-0">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h1 className="font-display text-2xl font-bold text-[#142D4E] dark:text-[#F1F5F9]">
                Administrator access required
              </h1>
              <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1 leading-relaxed">
                Managing central government job records in Firestore is restricted by server-enforced Security Rules. Ordinary candidate accounts cannot create, verify, publish, or delete notifications.
              </p>
            </div>
          </div>

          <div className="border border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] rounded-xl p-4 space-y-2 text-xs text-[#334155] dark:text-[#CBD5E1]">
            <div className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Your signed-in account
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Email:{' '}
                <span className="font-medium text-[#0F172A] dark:text-[#F1F5F9]">{userEmail}</span>
              </span>
              <span
                className={
                  emailVerified
                    ? 'text-[#15803D] dark:text-[#4ADE80] font-medium'
                    : 'text-[#B45309] dark:text-[#FBBF24] font-medium'
                }
              >
                {emailVerified ? 'Email verified' : 'Email verification required'}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="font-mono text-[#0F172A] dark:text-[#F1F5F9] break-all">
                UID: {userUid}
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleCopyUid()}
                leftIcon={<Copy className="w-3 h-3" />}
              >
                Copy UID
              </Button>
            </div>
          </div>

          <div className="space-y-2 text-xs text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
            <div className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Need administrator access?
            </div>
            <p>
              Administrator access is restricted to approved editorial accounts and verified on the server. If you are a designated reviewer, verify your email address and share your account UID above with the platform administrator.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-2">
            <Button
              variant="primary"
              loading={checkingAccess}
              onClick={() => void handleRecheckAccess()}
              leftIcon={<RefreshCw className="w-4 h-4" />}
            >
              Re-check admin access
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0F766E] dark:text-[#2DD4BF] mb-1">
            <ShieldCheck className="w-3.5 h-3.5" />
            Verified Administrator Workspace
          </div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight">
            Operations &amp; Exception Console
          </h1>
          <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1">
            Review pending exceptions, verify against official PDFs, resolve duplicate warnings, and
            monitor source readiness.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            loading={loadingAdminJobs}
            onClick={() => void onRefreshAdminJobs()}
            leftIcon={<RefreshCw className="w-4 h-4" />}
          >
            Refresh
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setEditingJob(null);
              setModalMode('create');
            }}
            leftIcon={<Plus className="w-4 h-4" />}
          >
            Add notification
          </Button>
        </div>
      </div>

      {/* Honest Scanner Health / Monitoring Overview */}
      <div className={`${cardCls} p-5 grid sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs`}>
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
            <Activity className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#60A5FA]" />
            Scanner health
          </div>
          <div className="text-[#475569] dark:text-[#CBD5E1]">Not deployed yet (Cloud Run scaffold ready)</div>
        </div>
        <div className="space-y-1">
          <div className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">Registered sources</div>
          <div className="font-mono text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] tabular-nums">
            {OFFICIAL_SOURCES.length} portals
          </div>
        </div>
        <div className="space-y-1">
          <div className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">Last scheduled scan</div>
          <div className="text-[#64748B] dark:text-[#94A3B8]">No production scans recorded</div>
        </div>
        <div className="space-y-1">
          <div className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">Exception queue</div>
          <div className="text-[#B45309] dark:text-[#FBBF24] font-medium tabular-nums">
            {stats.pending} pending · {stats.duplicates} duplicate warning(s)
          </div>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-px bg-[#E2E8F0] dark:bg-[#334155] border border-[#E2E8F0] dark:border-[#334155] rounded-xl overflow-hidden">
        <div className="p-4 bg-white dark:bg-[#18253D]">
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Total Firestore records
          </div>
          <div className="font-mono text-2xl font-semibold text-[#142D4E] dark:text-[#F1F5F9] tabular-nums mt-1.5">
            {stats.total}
          </div>
          <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5">
            {stats.published} published
          </div>
        </div>
        <div className="p-4 bg-white dark:bg-[#18253D]">
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Verified active
          </div>
          <div className="font-mono text-2xl font-semibold text-[#15803D] dark:text-[#4ADE80] tabular-nums mt-1.5">
            {stats.verifiedActive}
          </div>
          <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5">
            Official &amp; open
          </div>
        </div>
        <div className="p-4 bg-white dark:bg-[#18253D]">
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Pending verification
          </div>
          <div className="font-mono text-2xl font-semibold text-[#B45309] dark:text-[#FBBF24] tabular-nums mt-1.5">
            {stats.pending}
          </div>
          <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5">
            Needs PDF review
          </div>
        </div>
        <div className="p-4 bg-white dark:bg-[#18253D]">
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Expired / Cancelled
          </div>
          <div className="font-mono text-2xl font-semibold text-[#475569] dark:text-[#CBD5E1] tabular-nums mt-1.5">
            {stats.expiredOrCancelled}
          </div>
          <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5">
            Excluded from live
          </div>
        </div>
        <div className="p-4 col-span-2 lg:col-span-1 bg-white dark:bg-[#18253D]">
          <div className="text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
            Duplicate warnings
          </div>
          <div className="font-mono text-2xl font-semibold text-[#B45309] dark:text-[#FBBF24] tabular-nums mt-1.5">
            {stats.duplicates}
          </div>
          <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5">
            Matching notices
          </div>
        </div>
      </div>

      {/* Category & State Breakdown */}
      {adminJobs.length > 0 && (
        <div className="grid md:grid-cols-2 gap-4">
          <div className={`${cardCls} p-5 space-y-3`}>
            <h2 className="font-display text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Jobs by category
            </h2>
            <div className="space-y-2">
              {stats.topCategories.slice(0, 6).map(([cat, count]) => (
                <div key={cat} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[#334155] dark:text-[#CBD5E1] truncate pr-2">{cat}</span>
                    <span className="font-mono text-[#0F172A] dark:text-[#F1F5F9] tabular-nums">
                      {count}
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-[#E2E8F0] dark:bg-[#334155] overflow-hidden">
                    <div
                      className="h-full bg-[#2563EB] dark:bg-[#3B82F6] rounded-full"
                      style={{ width: `${Math.max(6, Math.round((count / stats.total) * 100))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className={`${cardCls} p-5 space-y-3`}>
            <h2 className="font-display text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Jobs by state / scope
            </h2>
            <div className="space-y-2">
              {stats.topStates.slice(0, 6).map(([st, count]) => (
                <div key={st} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-[#334155] dark:text-[#CBD5E1] truncate pr-2">{st}</span>
                    <span className="font-mono text-[#0F172A] dark:text-[#F1F5F9] tabular-nums">
                      {count}
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-[#E2E8F0] dark:bg-[#334155] overflow-hidden">
                    <div
                      className="h-full bg-[#0F766E] dark:bg-[#14B8A6] rounded-full"
                      style={{ width: `${Math.max(6, Math.round((count / stats.total) * 100))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="flex flex-wrap items-center gap-2.5">
        <SearchInput
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onClear={() => setSearch('')}
          placeholder="Search ID, title, org, advt number, state..."
          aria-label="Search admin records"
          className="flex-1 min-w-[200px]"
        />
        <Select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as DataVerificationStatus | 'All')}
          aria-label="Filter by verification status"
          className="w-auto min-w-[180px]"
        >
          <option value="All">All statuses</option>
          {VERIFICATION_STATUSES.map((vs) => (
            <option key={vs} value={vs}>
              {vs}
            </option>
          ))}
        </Select>
        <Select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value as RecruitmentCategory | 'All')}
          aria-label="Filter by category"
          className="w-auto max-w-[220px]"
        >
          <option value="All">All categories</option>
          {RECRUITMENT_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
        <Select
          value={publishFilter}
          onChange={(e) => setPublishFilter(e.target.value as 'all' | 'published' | 'draft')}
          aria-label="Filter by visibility"
          className="w-auto min-w-[160px]"
        >
          <option value="all">All visibility</option>
          <option value="published">Published only</option>
          <option value="draft">Draft / Unpublished</option>
        </Select>
      </div>

      {/* Desktop Records Table */}
      <div className={`hidden md:block ${cardCls} overflow-hidden`}>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
                <th className="py-3 px-4">Notification &amp; ID</th>
                <th className="py-3 px-3">Verification</th>
                <th className="py-3 px-3">Visibility</th>
                <th className="py-3 px-3">Closing (IST)</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]/70 dark:divide-[#334155] text-sm">
              {filteredJobs.map((job) => {
                const dupCount = duplicateMap.get(job.id) ?? 0;
                const isConfirming = confirmDeleteId === job.id;
                return (
                  <tr key={job.id} className="hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B]/60">
                    <td className="py-3 px-4 max-w-md">
                      <div className="font-medium text-[#0F172A] dark:text-[#F1F5F9] leading-snug">
                        {job.title}
                      </div>
                      <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5 flex flex-wrap items-center gap-x-2">
                        <span>{job.shortOrg}</span>
                        <span>·</span>
                        <span>{job.state}</span>
                        <span>·</span>
                        <span className="font-mono text-[11px]">{job.id}</span>
                        {dupCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-[#B45309] dark:text-[#FBBF24] font-medium">
                            <AlertTriangle className="w-3 h-3" />
                            {dupCount} possible duplicate(s)
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <div className={`text-xs font-medium ${statusTone(job.verificationStatus)}`}>
                        {job.verificationStatus}
                      </div>
                      <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                        {job.recruitmentStatus}
                      </div>
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap text-xs">
                      {job.isPublished ? (
                        <span className="inline-flex items-center gap-1 text-[#15803D] dark:text-[#4ADE80] font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Published
                        </span>
                      ) : (
                        <span className="text-[#64748B] dark:text-[#94A3B8]">Draft</span>
                      )}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap text-xs text-[#334155] dark:text-[#CBD5E1] tabular-nums">
                      {job.applicationEndDate ? formatIndianDate(job.applicationEndDate) : '—'}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-right">
                      {isConfirming ? (
                        <div className="inline-flex items-center gap-2">
                          <span className="text-xs text-[#B91C1C] dark:text-[#FCA5A5] font-medium">
                            Delete?
                          </span>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              void onDeleteJob(job.id);
                              setConfirmDeleteId(null);
                            }}
                            className="px-2.5 py-1 text-xs font-medium text-white bg-[#B91C1C] rounded-md hover:bg-[#991B1B]"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-2 py-1 text-xs text-[#475569] dark:text-[#CBD5E1] hover:underline"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            title="Preview full page"
                            aria-label="Preview full page"
                            onClick={() => onPreviewJob(job.id)}
                            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] transition-colors"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            title="Edit notification"
                            aria-label="Edit notification"
                            onClick={() => {
                              setEditingJob(job);
                              setModalMode('edit');
                            }}
                            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] transition-colors"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            title={job.isPublished ? 'Unpublish' : 'Publish'}
                            aria-label={job.isPublished ? 'Unpublish notification' : 'Publish notification'}
                            disabled={saving}
                            onClick={() => void handleQuickPublishToggle(job)}
                            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] hover:text-[#2563EB] dark:hover:text-[#60A5FA] transition-colors"
                          >
                            {job.isPublished ? (
                              <EyeOff className="w-4 h-4" />
                            ) : (
                              <CheckCircle2 className="w-4 h-4" />
                            )}
                          </button>
                          <button
                            type="button"
                            title="Verification history"
                            aria-label="Verification history"
                            onClick={() => setHistoryJob(job)}
                            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] transition-colors"
                          >
                            <History className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            title="Mark expired"
                            disabled={saving}
                            onClick={() => setConfirmAction({ kind: 'expire', job })}
                            className="min-h-[36px] px-2.5 text-[11px] font-medium text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] rounded-lg transition-colors"
                          >
                            Expire
                          </button>
                          <button
                            type="button"
                            title="Mark cancelled"
                            disabled={saving}
                            onClick={() => setConfirmAction({ kind: 'cancel', job })}
                            className="min-h-[36px] px-2.5 text-[11px] font-medium text-[#B45309] dark:text-[#FBBF24] hover:bg-[#FFFBEB] dark:hover:bg-[#78350F]/30 rounded-lg transition-colors"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            title="Delete record"
                            aria-label="Delete record"
                            onClick={() => setConfirmDeleteId(job.id)}
                            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-[#64748B] dark:text-[#94A3B8] hover:bg-[#FEF2F2] dark:hover:bg-[#7F1D1D]/30 hover:text-[#B91C1C] dark:hover:text-[#FCA5A5] transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}

              {filteredJobs.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-12 px-5 text-center space-y-2">
                    <p className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                      {adminJobs.length === 0
                        ? 'No recruitment records in Firestore /jobs yet.'
                        : 'No records match your current filters.'}
                    </p>
                    <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                      {adminJobs.length === 0
                        ? 'Click "Add notification" to create a Pending Verification or Verified Official Notification.'
                        : 'Try clearing your search query or switching status filters.'}
                    </p>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile Cards */}
      <div className="md:hidden space-y-3">
        {filteredJobs.map((job) => (
          <div key={job.id} className={`${cardCls} p-4 space-y-3`}>
            <div>
              <div className={`text-xs font-medium ${statusTone(job.verificationStatus)}`}>
                {job.verificationStatus} · {job.isPublished ? 'Published' : 'Draft'}
              </div>
              <h3 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                {job.title}
              </h3>
              <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                {job.shortOrg} · {job.state} ·{' '}
                {job.applicationEndDate ? formatIndianDate(job.applicationEndDate) : 'No date'}
              </div>
            </div>
            <div className="flex flex-wrap gap-2 pt-2 border-t border-[#E2E8F0] dark:border-[#334155]">
              <Button variant="secondary" size="sm" onClick={() => onPreviewJob(job.id)}>
                Preview
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setEditingJob(job);
                  setModalMode('edit');
                }}
              >
                Edit
              </Button>
              <Button
                variant="subtle"
                size="sm"
                disabled={saving}
                onClick={() => void handleQuickPublishToggle(job)}
              >
                {job.isPublished ? 'Unpublish' : 'Publish'}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setHistoryJob(job)}>
                History
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() => setConfirmAction({ kind: 'expire', job })}
              >
                Expire
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() => setConfirmAction({ kind: 'cancel', job })}
                className="text-[#B45309] dark:text-[#FBBF24]"
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={saving}
                onClick={() => setConfirmAction({ kind: 'delete', job })}
              >
                Delete
              </Button>
            </div>
          </div>
        ))}
        {filteredJobs.length === 0 && (
          <div className={`${cardCls} p-8 text-center text-sm text-[#64748B] dark:text-[#94A3B8]`}>
            No records match your filters.
          </div>
        )}
      </div>

      {/* Add/Edit Modal */}
      {modalMode && (
        <AdminJobFormModal
          mode={modalMode}
          initialJob={editingJob}
          allJobs={adminJobs}
          actor={actor}
          saving={saving}
          onClose={() => {
            setModalMode(null);
            setEditingJob(null);
          }}
          onSave={async (job, note) => {
            let outcome: { ok: boolean; error?: string } = {
              ok: false,
              error: 'No notification record selected.',
            };
            if (modalMode === 'create') {
              outcome = await onCreateJob(job, note);
            } else if (editingJob) {
              const action: JobVerificationHistoryEntry['action'] =
                job.verificationStatus === 'Verified Official Notification' &&
                editingJob.verificationStatus !== 'Verified Official Notification'
                  ? 'verified'
                  : job.verificationStatus === 'Expired' &&
                    editingJob.verificationStatus !== 'Expired'
                  ? 'expired'
                  : job.verificationStatus === 'Cancelled' &&
                    editingJob.verificationStatus !== 'Cancelled'
                  ? 'cancelled'
                  : 'updated';
              outcome = await onUpdateJob(job, editingJob, action, note);
            }
            if (outcome.ok) {
              setModalMode(null);
              setEditingJob(null);
            }
            return outcome;
          }}
        />
      )}

      {/* Confirmation dialog for Expire / Cancel / Delete */}
      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.kind === 'delete'
            ? 'Delete notification record?'
            : confirmAction?.kind === 'cancel'
            ? 'Mark notification as cancelled?'
            : 'Mark notification as expired?'
        }
        message={
          confirmAction?.kind === 'delete'
            ? `This will permanently delete "${confirmAction.job.title}" from Firestore.`
            : confirmAction?.kind === 'cancel'
            ? `This will mark "${confirmAction?.job.title}" as Cancelled and unpublish it from candidate dashboards.`
            : `This will mark "${confirmAction?.job.title}" as Expired and Closed.`
        }
        confirmLabel={
          confirmAction?.kind === 'delete'
            ? 'Delete permanently'
            : confirmAction?.kind === 'cancel'
            ? 'Mark cancelled'
            : 'Mark expired'
        }
        destructive={confirmAction?.kind === 'delete' || confirmAction?.kind === 'cancel'}
        loading={saving}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (!confirmAction) return;
          const target = confirmAction;
          void (async () => {
            if (target.kind === 'delete') {
              const res = await onDeleteJob(target.job.id);
              if (res.ok) setConfirmAction(null);
            } else if (target.kind === 'cancel') {
              const res = await handleQuickStatus(
                target.job,
                'Cancelled',
                'Cancelled',
                'cancelled',
                'Marked cancelled and unpublished by administrator'
              );
              if (res.ok) setConfirmAction(null);
            } else {
              const res = await handleQuickStatus(
                target.job,
                'Expired',
                'Closed',
                'expired',
                'Marked expired by administrator'
              );
              if (res.ok) setConfirmAction(null);
            }
          })();
        }}
      />

      {/* Verification History Modal */}
      <Modal
        open={Boolean(historyJob)}
        title="Verification history"
        description={historyJob?.title}
        onClose={() => setHistoryJob(null)}
        maxWidthClass="max-w-lg"
      >
        {(historyJob?.verificationHistory ?? []).length === 0 ? (
          <p className="text-sm text-[#64748B] dark:text-[#94A3B8] py-4">
            No verification history logged yet.
          </p>
        ) : (
          <ol className="divide-y divide-[#E2E8F0] dark:divide-[#334155]">
            {[...(historyJob?.verificationHistory ?? [])].reverse().map((item, idx) => (
              <li key={`${item.at}-${idx}`} className="py-3 first:pt-0 last:pb-0 text-xs">
                <div className="font-semibold text-[#142D4E] dark:text-[#F1F5F9] capitalize">
                  {item.action.replace('_', ' ')} — {item.status}
                </div>
                {item.note && (
                  <div className="text-[#475569] dark:text-[#CBD5E1] mt-0.5">{item.note}</div>
                )}
                <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5 tabular-nums">
                  {item.byEmail || item.byUid} · {item.at}
                </div>
              </li>
            ))}
          </ol>
        )}
      </Modal>
    </div>
  );
}
