/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LandingView } from './components/LandingView';
import { AuthView, type AuthMode } from './components/AuthView';
import { AppShell } from './components/AppShell';
import { ErrorBanner, Toast } from './components/ui';
import { DashboardView } from './components/DashboardView';
import { ProfileView } from './components/ProfileView';
import { TrackerView } from './components/TrackerView';
import { NotificationsView } from './components/NotificationsView';
import { SourcesView } from './components/SourcesView';
import { JobDetailView } from './components/JobDetailView';
import { AdminView } from './components/AdminView';
import { createEmptyProfile } from './data/indianStates';
import {
  extractFirebaseErrorCode,
  getConnectionSnapshot,
  isAuthTokenNetworkError,
  isOfflineConnectionError,
  reconnectFirestore,
  subscribeConnectionStatus,
} from './lib/firebase';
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
import { filterVerifiedOpenJobs, isVerifiedPublishedJob } from './utils/jobValidation';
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
  const formatMsg = (raw: string, explicitCode?: string): string => {
    const candidate = explicitCode ? { code: explicitCode, message: raw } : raw;
    const code = explicitCode ?? extractFirebaseErrorCode(raw);
    const lower = raw.toLowerCase();
    if (isAuthTokenNetworkError(candidate)) {
      return `Could not reach Cloud Firestore or refresh your sign-in session right now (${code ?? 'auth/network-request-failed'}). Check your internet connection, VPN, or browser extensions blocking securetoken.googleapis.com and firestore.googleapis.com, then click Retry sync.`;
    }
    if (
      isOfflineConnectionError(candidate) ||
      lower.includes('client is offline') ||
      lower.includes('could not reach cloud firestore') ||
      lower.includes("backend didn't respond")
    ) {
      const codeHint = code ? ` (code: ${code})` : '';
      return `Could not reach Cloud Firestore right now${codeHint}. Check your internet connection, VPN, or browser extensions blocking firestore.googleapis.com, then click Retry sync.`;
    }
    return code && !lower.includes(code) ? `${raw} (code: ${code})` : raw;
  };
  if (error instanceof Error) {
    const directCode = extractFirebaseErrorCode(error);
    try {
      const parsed = JSON.parse(error.message);
      if (parsed && typeof parsed.error === 'string') {
        const parsedCode =
          typeof parsed.code === 'string' && parsed.code.trim()
            ? parsed.code.trim()
            : directCode;
        return formatMsg(parsed.error, parsedCode);
      }
    } catch {
      return formatMsg(error.message, directCode);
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
  const [jobsLoadError, setJobsLoadError] = useState<string | null>(null);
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

  const handleRetrySync = useCallback(() => {
    void reconnectFirestore({ force: true }).finally(() => {
      setReloadNonce((n) => n + 1);
    });
  }, []);

  // Automatically retry data load once when Firestore recovers from an offline failure,
  // without dismissing genuine permission or validation errors.
  useEffect(() => {
    if (!uid) return;
    let prevStatus: string = getConnectionSnapshot().status;
    const unsubscribe = subscribeConnectionStatus((snapshot) => {
      const recovered =
        prevStatus === 'offline' && snapshot.status === 'online';
      prevStatus = snapshot.status;
      if (recovered && syncError && isOfflineConnectionError(syncError)) {
        setReloadNonce((n) => n + 1);
      }
    });
    return unsubscribe;
  }, [uid, syncError]);

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    const controller = new AbortController();

    const loadAll = async () => {
      setLoadingData(true);
      setSyncError(null);
      setJobsLoadError(null);
      try {
        const fetchedProfile = await ensureUserProfile(
          uid,
          userDisplayName,
          userEmail,
          controller.signal
        );
        if (cancelled) return;
        const [tracked, notifStates] = await Promise.all([
          fetchTrackedJobs(uid, controller.signal),
          fetchNotificationStates(uid, controller.signal),
        ]);
        if (cancelled) return;

        let published: JobNotification[] = [];
        let publishedError: string | null = null;
        try {
          published = await fetchPublishedJobs(controller.signal);
        } catch (err) {
          if (cancelled) return;
          publishedError = extractErrorMessage(err);
        }

        if (!cancelled) {
          setProfile(fetchedProfile);
          setTrackedMap(tracked);
          setReadMap(notifStates);
          setFirestoreJobs(published);
          setJobsLoadError(publishedError);
          if (publishedError) setSyncError(publishedError);
        }
      } catch (error) {
        if (!cancelled) {
          const msg = extractErrorMessage(error);
          setSyncError(msg);
          setJobsLoadError(msg);
        }
      } finally {
        if (!cancelled) setLoadingData(false);
      }
    };

    void loadAll();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [uid, userDisplayName, userEmail, reloadNonce]);

  const loadAdminJobs = useCallback(async () => {
    if (!isAdmin) return;
    setLoadingAdminJobs(true);
    try {
      const list = await fetchAllJobsForAdmin();
      setAdminJobs(list);
      setFirestoreJobs(list.filter(isVerifiedPublishedJob));
      setJobsLoadError(null);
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

  // Published verified official records (including closed ones) for user's saved tracker history
  const verifiedPublishedJobs = useMemo(
    () => firestoreJobs.filter(isVerifiedPublishedJob),
    [firestoreJobs]
  );

  // Strictly active, published, genuinely verified official notifications only — never sample/demo fallbacks
  const catalogJobs = useMemo(
    () => filterVerifiedOpenJobs(firestoreJobs),
    [firestoreJobs]
  );

  // When an admin previews an unpublished/pending/sample record from AdminView, resolve it from adminJobs
  const allResolvableJobs = useMemo(() => {
    if (!isAdmin || adminJobs.length === 0) return verifiedPublishedJobs;
    const byId = new Map<string, JobNotification>();
    for (const j of verifiedPublishedJobs) byId.set(j.id, j);
    for (const j of adminJobs) byId.set(j.id, j);
    return Array.from(byId.values());
  }, [verifiedPublishedJobs, adminJobs, isAdmin]);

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

  const handleSaveProfile = async (
    next: StudentProfile,
    successMessage?: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!uid) return { ok: false, error: 'You must be signed in to save your profile.' };
    setSaving(true);
    setSyncError(null);
    try {
      await updateUserProfile(uid, next);
      setProfile({ ...next, updatedAt: new Date().toISOString() });
      showToast(successMessage ?? 'Profile saved to Cloud Firestore.');
      return { ok: true };
    } catch (error) {
      const msg = extractErrorMessage(error);
      setSyncError(msg);
      showToast(msg);
      return { ok: false, error: msg };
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

  const handleCreateAdminJob = async (
    job: JobNotification,
    actionNote: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!uid) return { ok: false, error: 'You must be signed in as an admin.' };
    setSaving(true);
    try {
      const created = await createAdminJob(job, { uid, email: userEmail }, actionNote);
      setAdminJobs((prev) => [created, ...prev.filter((j) => j.id !== created.id)]);
      if (isVerifiedPublishedJob(created)) {
        setFirestoreJobs((prev) => [created, ...prev.filter((j) => j.id !== created.id)]);
      }
      showToast('Recruitment notification created.');
      return { ok: true };
    } catch (error) {
      const msg = extractErrorMessage(error);
      showToast(msg);
      return { ok: false, error: msg };
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateAdminJob = async (
    job: JobNotification,
    existing: JobNotification,
    action: JobVerificationHistoryEntry['action'],
    actionNote: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!uid) return { ok: false, error: 'You must be signed in as an admin.' };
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
        return isVerifiedPublishedJob(updated) ? [updated, ...rest] : rest;
      });
      showToast('Notification updated.');
      return { ok: true };
    } catch (error) {
      const msg = extractErrorMessage(error);
      showToast(msg);
      return { ok: false, error: msg };
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAdminJob = async (
    jobId: string
  ): Promise<{ ok: boolean; error?: string }> => {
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
      return { ok: true };
    } catch (error) {
      const msg = extractErrorMessage(error);
      showToast(msg);
      return { ok: false, error: msg };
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
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#111B2E] flex items-center justify-center p-6">
        <div className="flex items-center gap-3 text-[#475569] dark:text-[#CBD5E1] text-sm">
          <Loader2 className="w-5 h-5 animate-spin text-[#2563EB] dark:text-[#60A5FA]" />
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
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <ErrorBanner
            tone="warning"
            message={`Cloud sync issue: ${syncError}`}
            className="flex-1 min-w-[240px]"
          />
          <button
            type="button"
            onClick={handleRetrySync}
            className="text-xs font-semibold text-[#1D4ED8] dark:text-[#60A5FA] underline hover:opacity-80 whitespace-nowrap"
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
          jobsLoadError={jobsLoadError}
          onRetrySync={handleRetrySync}
          onSelectJob={(jobId) => handleOpenJob(jobId, 'dashboard')}
          onToggleSave={handleToggleSave}
          onNavigate={setActiveRoute}
        />
      )}

      {activeRoute === 'tracker' && (
        <TrackerView
          jobs={verifiedPublishedJobs}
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

      {activeRoute === 'job-detail' && (!selectedJob || !resultsMap[selectedJob.id]) && (
        <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-2xl p-8 text-center max-w-lg mx-auto space-y-4">
          <h1 className="font-display text-xl font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
            Notification not found
          </h1>
          <p className="text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
            This recruitment notification may have been removed, unpublished, or is no longer available in your current view.
          </p>
          <button
            type="button"
            onClick={() => setActiveRoute(previousRoute)}
            className="inline-flex items-center justify-center min-h-[42px] px-5 py-2 rounded-lg bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-medium transition-colors"
          >
            {backLabel}
          </button>
        </div>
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

      {toast && <Toast message={toast} onDismiss={() => setToast(null)} />}
    </AppShell>
  );
}

function AppGate() {
  const { user, authReady } = useAuth();
  const [unauthScreen, setUnauthScreen] = useState<'landing' | 'auth'>('landing');
  const [authInitialMode, setAuthInitialMode] = useState<AuthMode>('login');

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#111B2E] flex items-center justify-center p-6">
        <div className="flex items-center gap-3 text-[#475569] dark:text-[#CBD5E1] text-sm">
          <Loader2 className="w-5 h-5 animate-spin text-[#2563EB] dark:text-[#60A5FA]" />
          Connecting to NaukriSync...
        </div>
      </div>
    );
  }

  if (user) return <AuthenticatedWorkspace />;

  if (unauthScreen === 'auth') {
    return (
      <AuthView
        key={authInitialMode}
        initialMode={authInitialMode}
        onBackToLanding={() => setUnauthScreen('landing')}
      />
    );
  }

  return (
    <LandingView
      onGetStarted={() => {
        setAuthInitialMode('register');
        setUnauthScreen('auth');
      }}
      onSignIn={() => {
        setAuthInitialMode('login');
        setUnauthScreen('auth');
      }}
    />
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <AuthProvider>
          <AppGate />
        </AuthProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
