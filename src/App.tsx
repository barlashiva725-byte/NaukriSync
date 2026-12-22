/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AuthView } from './components/AuthView';
import { AppShell } from './components/AppShell';
import { DashboardView } from './components/DashboardView';
import { ProfileView } from './components/ProfileView';
import { TrackerView } from './components/TrackerView';
import { NotificationsView } from './components/NotificationsView';
import { SourcesView } from './components/SourcesView';
import { JobDetailView } from './components/JobDetailView';
import { AdminView } from './components/AdminView';
import { JOBS_CATALOG } from './data/jobsData';
import { createEmptyProfile } from './data/indianStates';
import {
  createAdminJob,
  deleteAdminJob,
  ensureUserProfile,
  fetchAllJobsForAdmin,
  fetchNotificationStates,
  fetchPublishedJobs,
  fetchTrackedJobs,
  saveTrackedJob,
  setNotificationReadState,
  updateAdminJob,
  updateUserProfile,
} from './lib/firestoreService';
import {
  buildComputedNotifications,
  evaluateEligibility,
  getTodayIST,
} from './utils/eligibility';
import { computeProfileCompletion } from './utils/validation';
import type {
  ActiveRoute,
  ApplicationStage,
  EligibilityResult,
  JobNotification,
  JobTrackingRecord,
  JobVerificationHistoryEntry,
  StudentProfile,
} from './types';

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    try {
      const parsed = JSON.parse(error.message);
      if (parsed && typeof parsed.error === 'string') return parsed.error;
    } catch {
      return error.message;
    }
  }
  return 'Unable to sync with Cloud Firestore right now.';
}

function AuthenticatedWorkspace() {
  const {
    user,
    emailVerified,
    isAdmin,
    adminChecked,
    signOut,
    resendVerificationEmail,
    refreshUser,
    refreshAdminStatus,
  } = useAuth();
  const [activeRoute, setActiveRoute] = useState<ActiveRoute>('dashboard');
  const [previousRoute, setPreviousRoute] = useState<ActiveRoute>('dashboard');
  const [loadingData, setLoadingData] = useState(true);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [profile, setProfile] = useState<StudentProfile | null>(null);
  const [firestoreJobs, setFirestoreJobs] = useState<JobNotification[]>([]);
  const [adminJobs, setAdminJobs] = useState<JobNotification[]>([]);
  const [loadingAdminJobs, setLoadingAdminJobs] = useState(false);
  const [trackedMap, setTrackedMap] = useState<Record<string, JobTrackingRecord>>({});
  const [readMap, setReadMap] = useState<Record<string, boolean>>({});
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const uid = user?.uid ?? null;
  const userDisplayName = user?.displayName || '';
  const userEmail = user?.email || '';

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => {
      setToast((prev) => (prev === message ? null : prev));
    }, 3600);
  }, []);

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;

    const loadAll = async () => {
      setLoadingData(true);
      setSyncError(null);
      try {
        const fetchedProfile = await ensureUserProfile(uid, userDisplayName, userEmail);
        const [tracked, notifStates, published] = await Promise.all([
          fetchTrackedJobs(uid),
          fetchNotificationStates(uid),
          fetchPublishedJobs(),
        ]);

        if (!cancelled) {
          setProfile(fetchedProfile);
          setTrackedMap(tracked);
          setReadMap(notifStates);
          setFirestoreJobs(published);
        }
      } catch (error) {
        if (!cancelled) {
          setSyncError(extractErrorMessage(error));
        }
      } finally {
        if (!cancelled) setLoadingData(false);
      }
    };

    void loadAll();
    return () => {
      cancelled = true;
    };
  }, [uid, userDisplayName, userEmail, reloadNonce]);

  const loadAdminJobs = useCallback(async () => {
    if (!isAdmin) return;
    setLoadingAdminJobs(true);
    try {
      const list = await fetchAllJobsForAdmin();
      setAdminJobs(list);
      setFirestoreJobs(list.filter((j) => j.isPublished));
    } catch (error) {
      showToast(extractErrorMessage(error));
    } finally {
      setLoadingAdminJobs(false);
    }
  }, [isAdmin, showToast]);

  useEffect(() => {
    if (isAdmin && adminChecked) {
      void loadAdminJobs();
    } else if (!isAdmin) {
      setAdminJobs([]);
    }
  }, [isAdmin, adminChecked, loadAdminJobs]);

  // Merge published Firestore `/jobs` ahead of bundled reference catalog (by id)
  const catalogJobs = useMemo(() => {
    if (firestoreJobs.length === 0) return JOBS_CATALOG;
    const byId = new Map<string, JobNotification>();
    for (const j of JOBS_CATALOG) byId.set(j.id, j);
    for (const j of firestoreJobs) byId.set(j.id, j);
    return Array.from(byId.values());
  }, [firestoreJobs]);

  // When an admin previews an unpublished draft, resolve it from adminJobs too
  const allResolvableJobs = useMemo(() => {
    if (!isAdmin || adminJobs.length === 0) return catalogJobs;
    const byId = new Map<string, JobNotification>();
    for (const j of catalogJobs) byId.set(j.id, j);
    for (const j of adminJobs) byId.set(j.id, j);
    return Array.from(byId.values());
  }, [catalogJobs, adminJobs, isAdmin]);

  const effectiveProfile = useMemo(
    () => profile ?? createEmptyProfile(userDisplayName, userEmail),
    [profile, userDisplayName, userEmail]
  );

  const profileCompletion = useMemo(
    () => computeProfileCompletion(effectiveProfile).overallPercentage,
    [effectiveProfile]
  );

  const resultsMap = useMemo(() => {
    const map: Record<string, EligibilityResult> = {};
    for (const job of allResolvableJobs) {
      map[job.id] = evaluateEligibility(effectiveProfile, job);
    }
    return map;
  }, [allResolvableJobs, effectiveProfile]);

  const alerts = useMemo(
    () =>
      buildComputedNotifications(
        catalogJobs,
        resultsMap,
        trackedMap,
        profileCompletion
      ),
    [catalogJobs, resultsMap, trackedMap, profileCompletion]
  );

  const unreadCount = useMemo(
    () => alerts.filter((a) => !readMap[a.id]).length,
    [alerts, readMap]
  );

  const handleOpenJob = (jobId: string, origin?: ActiveRoute) => {
    setPreviousRoute(origin ?? (activeRoute === 'job-detail' ? previousRoute : activeRoute));
    setSelectedJobId(jobId);
    setActiveRoute('job-detail');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSaveProfile = async (next: StudentProfile, successMessage?: string) => {
    if (!uid) return;
    setSaving(true);
    setSyncError(null);
    try {
      await updateUserProfile(uid, next);
      setProfile({ ...next, updatedAt: new Date().toISOString() });
      showToast(successMessage ?? 'Profile saved to Cloud Firestore.');
    } catch (error) {
      const msg = extractErrorMessage(error);
      setSyncError(msg);
      showToast(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTracking = async (
    jobId: string,
    record: {
      stage: ApplicationStage;
      reminderEnabled: boolean;
      notes: string;
      submissionDate?: string;
    }
  ) => {
    if (!uid) return;
    const existsAlready = Boolean(trackedMap[jobId]);
    const existing = trackedMap[jobId];
    const job = allResolvableJobs.find((j) => j.id === jobId);
    const enriched = {
      ...record,
      jobTitle: job?.title ?? existing?.jobTitle,
      organization: job?.shortOrg ?? existing?.organization,
      dateSaved: existing?.dateSaved ?? getTodayIST(),
      applicationDeadline: job?.applicationEndDate ?? existing?.applicationDeadline,
      submissionDate: record.submissionDate ?? existing?.submissionDate ?? '',
    };

    setSaving(true);
    try {
      await saveTrackedJob(uid, jobId, enriched, existsAlready);
      setTrackedMap((prev) => {
        if (record.stage === 'none' && !record.notes.trim() && !record.reminderEnabled) {
          const copy = { ...prev };
          delete copy[jobId];
          return copy;
        }
        return {
          ...prev,
          [jobId]: {
            jobId,
            ...enriched,
            updatedAt: new Date().toISOString(),
          },
        };
      });
      showToast('Application tracking updated.');
    } catch (error) {
      showToast(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleSave = async (jobId: string) => {
    const existing = trackedMap[jobId];
    if (existing && existing.stage !== 'none') {
      await handleSaveTracking(jobId, {
        stage: 'none',
        reminderEnabled: false,
        notes: '',
      });
    } else {
      await handleSaveTracking(jobId, {
        stage: 'saved',
        reminderEnabled: true,
        notes: existing?.notes ?? '',
      });
    }
  };

  const handleUpdateStage = async (jobId: string, stage: ApplicationStage) => {
    const existing = trackedMap[jobId];
    await handleSaveTracking(jobId, {
      stage,
      reminderEnabled: existing?.reminderEnabled ?? stage !== 'none',
      notes: existing?.notes ?? '',
      submissionDate: existing?.submissionDate ?? '',
    });
  };

  const handleRemoveTracked = async (jobId: string) => {
    await handleSaveTracking(jobId, {
      stage: 'none',
      reminderEnabled: false,
      notes: '',
      submissionDate: '',
    });
  };

  const handleMarkRead = async (notifId: string) => {
    if (!uid) return;
    try {
      const existsAlready = notifId in readMap;
      await setNotificationReadState(uid, notifId, true, existsAlready);
      setReadMap((prev) => ({ ...prev, [notifId]: true }));
    } catch (error) {
      showToast(extractErrorMessage(error));
    }
  };

  const handleMarkAllRead = async () => {
    if (!uid) return;
    try {
      const unread = alerts.filter((a) => !readMap[a.id]);
      await Promise.all(
        unread.map((a) => setNotificationReadState(uid, a.id, true, a.id in readMap))
      );
      const next: Record<string, boolean> = { ...readMap };
      for (const a of unread) next[a.id] = true;
      setReadMap(next);
      showToast('All notifications marked as read.');
    } catch (error) {
      showToast(extractErrorMessage(error));
    }
  };

  const handleCreateAdminJob = async (job: JobNotification, actionNote: string) => {
    if (!uid) return;
    setSaving(true);
    try {
      const created = await createAdminJob(job, { uid, email: userEmail }, actionNote);
      setAdminJobs((prev) => [created, ...prev.filter((j) => j.id !== created.id)]);
      if (created.isPublished) {
        setFirestoreJobs((prev) => [created, ...prev.filter((j) => j.id !== created.id)]);
      }
      showToast('Recruitment notification created.');
    } catch (error) {
      showToast(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateAdminJob = async (
    job: JobNotification,
    existing: JobNotification,
    action: JobVerificationHistoryEntry['action'],
    actionNote: string
  ) => {
    if (!uid) return;
    setSaving(true);
    try {
      const updated = await updateAdminJob(
        job,
        existing,
        { uid, email: userEmail },
        action,
        actionNote
      );
      setAdminJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
      setFirestoreJobs((prev) => {
        const rest = prev.filter((j) => j.id !== updated.id);
        return updated.isPublished ? [updated, ...rest] : rest;
      });
      showToast('Notification updated.');
    } catch (error) {
      showToast(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAdminJob = async (jobId: string) => {
    setSaving(true);
    try {
      await deleteAdminJob(jobId);
      setAdminJobs((prev) => prev.filter((j) => j.id !== jobId));
      setFirestoreJobs((prev) => prev.filter((j) => j.id !== jobId));
      if (selectedJobId === jobId) {
        setSelectedJobId(null);
        setActiveRoute('admin');
      }
      showToast('Notification deleted.');
    } catch (error) {
      showToast(extractErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const selectedJob = useMemo(
    () => allResolvableJobs.find((j) => j.id === selectedJobId) ?? null,
    [allResolvableJobs, selectedJobId]
  );

  const backLabel =
    previousRoute === 'admin'
      ? 'Back to Admin Console'
      : previousRoute === 'tracker'
      ? 'Back to My Applications'
      : previousRoute === 'notifications'
      ? 'Back to Notifications'
      : 'Back to Dashboard';

  if (loadingData) {
    return (
      <div className="min-h-screen bg-[#F6F7F9] flex items-center justify-center p-6">
        <div className="flex items-center gap-3 text-slate-600 text-sm">
          <Loader2 className="w-5 h-5 animate-spin text-blue-700" />
          Loading your profile and notifications...
        </div>
      </div>
    );
  }

  return (
    <AppShell
      activeRoute={activeRoute}
      onNavigate={(route) => {
        setActiveRoute(route);
        if (route !== 'job-detail') setPreviousRoute(route);
      }}
      userName={effectiveProfile.fullName || 'Student'}
      userEmail={effectiveProfile.email || user?.email || ''}
      emailVerified={emailVerified}
      isAdmin={isAdmin}
      unreadCount={unreadCount}
      profileCompletion={profileCompletion}
      onResendVerification={async () => {
        try {
          await resendVerificationEmail();
          showToast('Verification email sent. Check your inbox and spam folder.');
        } catch (err: unknown) {
          const code = (err as { code?: string })?.code;
          if (code === 'auth/too-many-requests') {
            showToast('Too many verification requests. Please wait a minute before trying again.');
          } else {
            showToast('Could not send verification email right now. Check your connection and retry.');
          }
        }
      }}
      onRefreshVerification={async () => {
        try {
          const verified = await refreshUser();
          showToast(
            verified
              ? 'Email verified successfully.'
              : 'Email not verified yet. Open the link in your inbox (or spam folder), then click "I verified".'
          );
        } catch {
          showToast('Could not refresh verification status right now. Please try again.');
        }
      }}
      onSignOut={async () => {
        await signOut();
      }}
    >
      {syncError && (
        <div
          role="alert"
          className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          <span>Cloud sync issue: {syncError}</span>
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="text-xs font-semibold text-amber-900 underline hover:text-amber-700 whitespace-nowrap"
          >
            Retry sync
          </button>
        </div>
      )}

      {activeRoute === 'dashboard' && (
        <DashboardView
          profile={effectiveProfile}
          jobs={catalogJobs}
          resultsMap={resultsMap}
          trackedMap={trackedMap}
          onSelectJob={(jobId) => handleOpenJob(jobId, 'dashboard')}
          onToggleSave={handleToggleSave}
          onNavigate={setActiveRoute}
        />
      )}

      {activeRoute === 'tracker' && (
        <TrackerView
          jobs={catalogJobs}
          resultsMap={resultsMap}
          trackedMap={trackedMap}
          onSelectJob={(jobId) => handleOpenJob(jobId, 'tracker')}
          onUpdateStage={handleUpdateStage}
          onRemoveTracked={handleRemoveTracked}
          onBrowseDashboard={() => setActiveRoute('dashboard')}
        />
      )}

      {activeRoute === 'notifications' && (
        <NotificationsView
          alerts={alerts}
          readMap={readMap}
          onMarkRead={handleMarkRead}
          onMarkAllRead={handleMarkAllRead}
          onOpenJob={(jobId) => handleOpenJob(jobId, 'notifications')}
          onOpenProfile={() => setActiveRoute('profile')}
          onOpenSources={() => setActiveRoute('sources')}
        />
      )}

      {activeRoute === 'sources' && <SourcesView />}

      {activeRoute === 'profile' && (
        <ProfileView
          profile={effectiveProfile}
          saving={saving}
          onSaveProfile={handleSaveProfile}
        />
      )}

      {activeRoute === 'job-detail' && selectedJob && resultsMap[selectedJob.id] && (
        <JobDetailView
          job={selectedJob}
          result={resultsMap[selectedJob.id]}
          tracking={trackedMap[selectedJob.id]}
          saving={saving}
          backLabel={backLabel}
          onBack={() => setActiveRoute(previousRoute)}
          onToggleSave={handleToggleSave}
          onSaveTracking={handleSaveTracking}
        />
      )}

      {activeRoute === 'admin' && (
        <AdminView
          userUid={uid ?? ''}
          userEmail={userEmail}
          emailVerified={emailVerified}
          isAdmin={isAdmin}
          adminChecked={adminChecked}
          adminJobs={adminJobs}
          loadingAdminJobs={loadingAdminJobs}
          saving={saving}
          onRefreshAdminStatus={refreshAdminStatus}
          onRefreshAdminJobs={loadAdminJobs}
          onCreateJob={handleCreateAdminJob}
          onUpdateJob={handleUpdateAdminJob}
          onDeleteJob={handleDeleteAdminJob}
          onPreviewJob={(jobId) => handleOpenJob(jobId, 'admin')}
          onNotify={showToast}
        />
      )}

      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 inline-flex items-center gap-2 bg-slate-900 text-white text-sm px-4 py-2.5 rounded-lg shadow-lg max-w-md"
        >
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{toast}</span>
        </div>
      )}
    </AppShell>
  );
}

function AppGate() {
  const { user, authReady } = useAuth();

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#F6F7F9] flex items-center justify-center p-6">
        <div className="flex items-center gap-3 text-slate-600 text-sm">
          <Loader2 className="w-5 h-5 animate-spin text-blue-700" />
          Connecting to SarkariPath...
        </div>
      </div>
    );
  }

  return user ? <AuthenticatedWorkspace /> : <AuthView />;
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AppGate />
      </AuthProvider>
    </ErrorBoundary>
  );
}
