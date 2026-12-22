import { useMemo, useState } from 'react';
import {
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
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { RECRUITMENT_CATEGORIES } from '../data/indianStates';
import { formatIndianDate } from '../utils/eligibility';
import {
  detectDuplicateJobs,
  isVerifiedActiveJob,
  validateJobForm,
  VERIFICATION_STATUSES,
} from '../utils/jobValidation';
import { AdminJobFormModal } from './AdminJobFormModal';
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
  onCreateJob: (job: JobNotification, actionNote: string) => Promise<void>;
  onUpdateJob: (
    job: JobNotification,
    existing: JobNotification,
    action: JobVerificationHistoryEntry['action'],
    actionNote: string
  ) => Promise<void>;
  onDeleteJob: (jobId: string) => Promise<void>;
  onPreviewJob: (jobId: string) => void;
  onNotify: (message: string) => void;
}

function statusTone(status: DataVerificationStatus): string {
  if (status === 'Verified Official Notification') return 'text-emerald-700';
  if (status === 'Pending Verification') return 'text-amber-700';
  if (status === 'Cancelled') return 'text-red-700';
  if (status === 'Expired') return 'text-slate-500';
  return 'text-amber-700';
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
  ) => {
    const next: JobNotification = {
      ...job,
      verificationStatus: nextVerification,
      recruitmentStatus: nextRecruitment,
      isPublished: nextVerification === 'Cancelled' ? false : job.isPublished,
    };
    await onUpdateJob(next, job, action, note);
  };

  if (!adminChecked) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-12 flex items-center justify-center gap-3 text-sm text-slate-600">
        <Loader2 className="w-4 h-4 animate-spin text-blue-700" />
        Verifying administrator privileges...
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="max-w-2xl mx-auto space-y-6">
        <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-5">
          <div className="flex items-start gap-3">
            <div className="p-2.5 rounded-lg bg-slate-100 text-slate-700 shrink-0">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h1 className="font-display text-2xl font-semibold text-slate-900">
                Administrator access required
              </h1>
              <p className="text-sm text-slate-600 mt-1 leading-relaxed">
                Managing central government job records in Firestore is restricted by server-enforced Security Rules. Ordinary student accounts cannot create, verify, publish, or delete notifications.
              </p>
            </div>
          </div>

          <div className="border border-slate-200 bg-slate-50 rounded-xl p-4 space-y-2 text-xs text-slate-700">
            <div className="font-semibold text-slate-900">Your signed-in account</div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>Email: <span className="font-medium text-slate-900">{userEmail}</span></span>
              <span className={emailVerified ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
                {emailVerified ? 'Email verified' : 'Email verification required'}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="font-mono text-slate-900 break-all">UID: {userUid}</span>
              <button
                type="button"
                onClick={() => void handleCopyUid()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 shrink-0"
              >
                <Copy className="w-3 h-3" />
                Copy UID
              </button>
            </div>
          </div>

          <div className="space-y-2 text-xs text-slate-600 leading-relaxed">
            <div className="font-semibold text-slate-900">How to grant admin access (Starter Tier project)</div>
            <p>
              Because this app runs on a Google-hosted (Starter Tier) Firebase project without IAM / Admin SDK access, administrator rights are verified via a read-only Firestore allowlist (or custom claims after upgrading to a standard Cloud project).
            </p>
            <ol className="list-decimal list-inside space-y-1 pl-1">
              <li>Verify your email address first using the verification link in your inbox.</li>
              <li>Open Firebase Console → Firestore Database (<span className="font-mono">ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc</span>).</li>
              <li>Create collection <span className="font-mono">admins</span> with document ID equal to your Auth UID above.</li>
              <li>Add field <span className="font-mono">active</span> (boolean) = <span className="font-mono">true</span>, plus optional <span className="font-mono">email</span> and <span className="font-mono">role</span> = <span className="font-mono">&quot;admin&quot;</span>.</li>
            </ol>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-2">
            <button
              type="button"
              disabled={checkingAccess}
              onClick={() => void handleRecheckAccess()}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 disabled:opacity-60"
            >
              <RefreshCw className={`w-4 h-4 ${checkingAccess ? 'animate-spin' : ''}`} />
              Re-check admin access
            </button>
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
          <div className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 mb-1">
            <ShieldCheck className="w-3.5 h-3.5" />
            Verified Administrator Workspace
          </div>
          <h1 className="font-display text-2xl sm:text-3xl font-semibold text-slate-900 tracking-tight">
            Government Job Database Admin
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Create, verify against official PDFs, detect duplicates, and manage published recruitment records.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loadingAdminJobs}
            onClick={() => void onRefreshAdminJobs()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 min-h-[40px]"
          >
            <RefreshCw className={`w-4 h-4 ${loadingAdminJobs ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => {
              setEditingJob(null);
              setModalMode('create');
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-lg hover:bg-blue-800 min-h-[40px]"
          >
            <Plus className="w-4 h-4" />
            Add notification
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 bg-white border border-slate-200 rounded-xl divide-y lg:divide-y-0 divide-x divide-slate-200 overflow-hidden">
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Firestore records</div>
          <div className="font-mono text-2xl font-semibold text-slate-900 tabular-nums mt-1.5">
            {stats.total}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">{stats.published} published</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Verified active</div>
          <div className="font-mono text-2xl font-semibold text-emerald-700 tabular-nums mt-1.5">
            {stats.verifiedActive}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Official & open</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Pending verification</div>
          <div className="font-mono text-2xl font-semibold text-amber-700 tabular-nums mt-1.5">
            {stats.pending}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Needs PDF review</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Expired / Cancelled</div>
          <div className="font-mono text-2xl font-semibold text-slate-600 tabular-nums mt-1.5">
            {stats.expiredOrCancelled}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Excluded from live</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Duplicate warnings</div>
          <div className="font-mono text-2xl font-semibold text-amber-700 tabular-nums mt-1.5">
            {stats.duplicates}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">Matching notices</div>
        </div>
      </div>

      {/* Category & State Breakdown */}
      {adminJobs.length > 0 && (
        <div className="grid md:grid-cols-2 gap-4">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h2 className="font-display text-sm font-semibold text-slate-900">Jobs by category</h2>
            <div className="space-y-2">
              {stats.topCategories.slice(0, 6).map(([cat, count]) => (
                <div key={cat} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-700 truncate pr-2">{cat}</span>
                    <span className="font-mono text-slate-900 tabular-nums">{count}</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className="h-full bg-blue-700 rounded-full"
                      style={{ width: `${Math.max(6, Math.round((count / stats.total) * 100))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h2 className="font-display text-sm font-semibold text-slate-900">Jobs by state / scope</h2>
            <div className="space-y-2">
              {stats.topStates.slice(0, 6).map(([st, count]) => (
                <div key={st} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-700 truncate pr-2">{st}</span>
                    <span className="font-mono text-slate-900 tabular-nums">{count}</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className="h-full bg-emerald-700 rounded-full"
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
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search ID, title, org, advt number, state..."
            className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm min-h-[40px]"
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as DataVerificationStatus | 'All')}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm min-h-[40px]"
        >
          <option value="All">All statuses</option>
          {VERIFICATION_STATUSES.map((vs) => (
            <option key={vs} value={vs}>
              {vs}
            </option>
          ))}
        </select>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value as RecruitmentCategory | 'All')}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm max-w-[210px] min-h-[40px]"
        >
          <option value="All">All categories</option>
          {RECRUITMENT_CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <select
          value={publishFilter}
          onChange={(e) => setPublishFilter(e.target.value as 'all' | 'published' | 'draft')}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm min-h-[40px]"
        >
          <option value="all">All visibility</option>
          <option value="published">Published only</option>
          <option value="draft">Draft / Unpublished</option>
        </select>
      </div>

      {/* Desktop Records Table */}
      <div className="hidden md:block bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-3 px-4">Notification & ID</th>
                <th className="py-3 px-3">Verification</th>
                <th className="py-3 px-3">Visibility</th>
                <th className="py-3 px-3">Closing (IST)</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filteredJobs.map((job) => {
                const dupCount = duplicateMap.get(job.id) ?? 0;
                const isConfirming = confirmDeleteId === job.id;
                return (
                  <tr key={job.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4 max-w-md">
                      <div className="font-medium text-slate-900 leading-snug">{job.title}</div>
                      <div className="text-xs text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-2">
                        <span>{job.shortOrg}</span>
                        <span>·</span>
                        <span>{job.state}</span>
                        <span>·</span>
                        <span className="font-mono text-[11px]">{job.id}</span>
                        {dupCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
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
                      <div className="text-[11px] text-slate-500">{job.recruitmentStatus}</div>
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap text-xs">
                      {job.isPublished ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Published
                        </span>
                      ) : (
                        <span className="text-slate-500">Draft</span>
                      )}
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap text-xs text-slate-700 tabular-nums">
                      {job.applicationEndDate ? formatIndianDate(job.applicationEndDate) : '—'}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap text-right">
                      {isConfirming ? (
                        <div className="inline-flex items-center gap-2">
                          <span className="text-xs text-red-700 font-medium">Delete?</span>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              void onDeleteJob(job.id);
                              setConfirmDeleteId(null);
                            }}
                            className="px-2.5 py-1 text-xs font-medium text-white bg-red-700 rounded-md hover:bg-red-800"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-2 py-1 text-xs text-slate-600 hover:text-slate-900"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            title="Preview full page"
                            onClick={() => onPreviewJob(job.id)}
                            className="p-1.5 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                          >
                            <Eye className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            title="Edit notification"
                            onClick={() => {
                              setEditingJob(job);
                              setModalMode('edit');
                            }}
                            className="p-1.5 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            title={job.isPublished ? 'Unpublish' : 'Publish'}
                            disabled={saving}
                            onClick={() => void handleQuickPublishToggle(job)}
                            className="p-1.5 rounded-md text-slate-600 hover:bg-slate-100 hover:text-blue-700"
                          >
                            {job.isPublished ? <EyeOff className="w-4 h-4" /> : <CheckCircle2 className="w-4 h-4" />}
                          </button>
                          <button
                            type="button"
                            title="Verification history"
                            onClick={() => setHistoryJob(job)}
                            className="p-1.5 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                          >
                            <History className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            title="Mark expired"
                            disabled={saving}
                            onClick={() =>
                              void handleQuickStatus(
                                job,
                                'Expired',
                                'Closed',
                                'expired',
                                'Marked expired by administrator'
                              )
                            }
                            className="px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 rounded-md"
                          >
                            Expire
                          </button>
                          <button
                            type="button"
                            title="Mark cancelled"
                            disabled={saving}
                            onClick={() =>
                              void handleQuickStatus(
                                job,
                                'Cancelled',
                                'Cancelled',
                                'cancelled',
                                'Marked cancelled and unpublished by administrator'
                              )
                            }
                            className="px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-50 rounded-md"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            title="Delete record"
                            onClick={() => setConfirmDeleteId(job.id)}
                            className="p-1.5 rounded-md text-slate-400 hover:bg-red-50 hover:text-red-700"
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
                    <p className="text-sm font-medium text-slate-800">
                      {adminJobs.length === 0
                        ? 'No recruitment records in Firestore /jobs yet.'
                        : 'No records match your current filters.'}
                    </p>
                    <p className="text-xs text-slate-500">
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
          <div key={job.id} className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
            <div>
              <div className={`text-xs font-medium ${statusTone(job.verificationStatus)}`}>
                {job.verificationStatus} · {job.isPublished ? 'Published' : 'Draft'}
              </div>
              <h3 className="text-sm font-semibold text-slate-900 mt-0.5">{job.title}</h3>
              <div className="text-xs text-slate-500 mt-0.5">
                {job.shortOrg} · {job.state} · {job.applicationEndDate ? formatIndianDate(job.applicationEndDate) : 'No date'}
              </div>
            </div>
            <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => onPreviewJob(job.id)}
                className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-lg text-slate-700"
              >
                Preview
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingJob(job);
                  setModalMode('edit');
                }}
                className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-lg text-slate-700"
              >
                Edit
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleQuickPublishToggle(job)}
                className="px-3 py-1.5 text-xs font-medium border border-blue-200 bg-blue-50 rounded-lg text-blue-700"
              >
                {job.isPublished ? 'Unpublish' : 'Publish'}
              </button>
              <button
                type="button"
                onClick={() => setHistoryJob(job)}
                className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-lg text-slate-700"
              >
                History
              </button>
            </div>
          </div>
        ))}
        {filteredJobs.length === 0 && (
          <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-600">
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
            if (modalMode === 'create') {
              await onCreateJob(job, note);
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
              await onUpdateJob(job, editingJob, action, note);
            }
            setModalMode(null);
            setEditingJob(null);
          }}
        />
      )}

      {/* Verification History Modal */}
      {historyJob && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setHistoryJob(null)}
            aria-hidden="true"
          />
          <div className="relative w-full max-w-lg bg-white border border-slate-200 rounded-2xl p-6 space-y-4 max-h-[85vh] overflow-y-auto shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Verification history
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">{historyJob.title}</p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryJob(null)}
                aria-label="Close history"
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {(historyJob.verificationHistory ?? []).length === 0 ? (
              <p className="text-sm text-slate-500 py-4">No verification history logged yet.</p>
            ) : (
              <ol className="space-y-3">
                {[...(historyJob.verificationHistory ?? [])].reverse().map((item, idx) => (
                  <li key={`${item.at}-${idx}`} className="text-xs border-l-2 border-slate-200 pl-3 py-0.5">
                    <div className="font-semibold text-slate-900 capitalize">
                      {item.action.replace('_', ' ')} — {item.status}
                    </div>
                    {item.note && <div className="text-slate-700 mt-0.5">{item.note}</div>}
                    <div className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
                      {item.byEmail || item.byUid} · {item.at}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
