import { useState, type ReactNode } from 'react';
import {
  Bell,
  BookmarkCheck,
  Globe,
  LayoutDashboard,
  LogOut,
  Mail,
  Menu,
  RefreshCw,
  Shield,
  User,
  X,
} from 'lucide-react';
import type { ActiveRoute } from '../types';

const AVATAR_PATH = '/src/assets/images/student_avatar_default_1797851444108.jpg';

const NAV_ITEMS: { id: ActiveRoute; label: string; icon: typeof LayoutDashboard }[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'tracker', label: 'My Applications', icon: BookmarkCheck },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'sources', label: 'Source Directory', icon: Globe },
  { id: 'profile', label: 'Profile', icon: User },
  { id: 'admin', label: 'Admin Console', icon: Shield },
];

interface AppShellProps {
  activeRoute: ActiveRoute;
  onNavigate: (route: ActiveRoute) => void;
  userName: string;
  userEmail: string;
  emailVerified: boolean;
  isAdmin?: boolean;
  unreadCount: number;
  profileCompletion: number;
  onResendVerification: () => Promise<void>;
  onRefreshVerification: () => Promise<void>;
  onSignOut: () => Promise<void>;
  children: ReactNode;
}

export function AppShell({
  activeRoute,
  onNavigate,
  userName,
  userEmail,
  emailVerified,
  isAdmin = false,
  unreadCount,
  profileCompletion,
  onResendVerification,
  onRefreshVerification,
  onSignOut,
  children,
}: AppShellProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [avatarError, setAvatarError] = useState(false);
  const [verificationDismissed, setVerificationDismissed] = useState(false);
  const [resendingEmail, setResendingEmail] = useState(false);
  const [checkingVerification, setCheckingVerification] = useState(false);

  const handleResendClick = async () => {
    if (resendingEmail) return;
    setResendingEmail(true);
    try {
      await onResendVerification();
    } finally {
      setResendingEmail(false);
    }
  };

  const handleVerifyCheckClick = async () => {
    if (checkingVerification) return;
    setCheckingVerification(true);
    try {
      await onRefreshVerification();
    } finally {
      setCheckingVerification(false);
    }
  };

  const routeLabel =
    activeRoute === 'job-detail'
      ? 'Notification Details'
      : NAV_ITEMS.find((item) => item.id === activeRoute)?.label ?? 'Dashboard';

  const handleNav = (route: ActiveRoute) => {
    onNavigate(route);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-[#F6F7F9] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-[248px] shrink-0 flex-col bg-white border-r border-slate-200 sticky top-0 h-screen">
        <div className="h-16 px-6 flex items-center border-b border-slate-200">
          <button
            type="button"
            onClick={() => handleNav('dashboard')}
            className="font-display text-xl font-bold tracking-tight text-slate-900 whitespace-nowrap"
          >
            SarkariPath
          </button>
        </div>

        <nav className="flex-1 p-4 space-y-1" aria-label="Main navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeRoute === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNav(item.id)}
                className={`w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-blue-50 text-blue-700'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" />
                  {item.label}
                </span>
                {item.id === 'notifications' && unreadCount > 0 && (
                  <span className="font-mono text-xs tabular-nums text-blue-700">
                    {unreadCount}
                  </span>
                )}
                {item.id === 'profile' && (
                  <span className="font-mono text-xs tabular-nums text-slate-500">
                    {profileCompletion}%
                  </span>
                )}
                {item.id === 'admin' && isAdmin && (
                  <span className="w-2 h-2 rounded-full bg-emerald-600 shrink-0" aria-label="Verified admin" />
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-3">
          <button
            type="button"
            onClick={() => handleNav('profile')}
            className="w-full flex items-center gap-3 p-2 rounded-lg hover:bg-slate-50 transition-colors text-left"
          >
            {!avatarError ? (
              <img
                src={AVATAR_PATH}
                alt={userName}
                referrerPolicy="no-referrer"
                onError={() => setAvatarError(true)}
                className="w-9 h-9 rounded-full object-cover border border-slate-200 shrink-0"
              />
            ) : (
              <div className="w-9 h-9 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center text-sm font-semibold text-slate-700 shrink-0">
                {(userName || 'S').slice(0, 1).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <div className="text-sm font-medium text-slate-900 truncate">{userName}</div>
              <div className="text-xs text-slate-500 truncate">{userEmail}</div>
            </div>
          </button>

          <button
            type="button"
            onClick={onSignOut}
            className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm font-medium text-slate-600 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors"
          >
            <LogOut className="w-4 h-4" />
            Sign out
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-72 max-w-[82vw] bg-white h-full border-r border-slate-200 flex flex-col">
            <div className="h-14 px-5 flex items-center justify-between border-b border-slate-200">
              <span className="font-display text-lg font-bold text-slate-900">SarkariPath</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close menu"
                className="p-2 text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-4 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeRoute === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNav(item.id)}
                    className={`w-full flex items-center justify-between px-3.5 py-3 rounded-lg text-sm font-medium ${
                      active ? 'bg-blue-50 text-blue-700' : 'text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <Icon className="w-4 h-4" />
                      {item.label}
                    </span>
                    {item.id === 'notifications' && unreadCount > 0 && (
                      <span className="font-mono text-xs tabular-nums text-blue-700">
                        {unreadCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-200">
              <div className="text-xs text-slate-500 truncate mb-2">{userEmail}</div>
              <button
                type="button"
                onClick={onSignOut}
                className="w-full flex items-center gap-2 px-3 py-2.5 text-sm font-medium text-red-700 bg-red-50 rounded-lg"
              >
                <LogOut className="w-4 h-4" />
                Sign out
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 h-14 lg:h-16 bg-white/95 backdrop-blur border-b border-slate-200 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open menu"
              className="lg:hidden p-2 -ml-2 text-slate-700 rounded-lg hover:bg-slate-100"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-sm text-slate-500 truncate">
              <span className="hidden sm:inline">SarkariPath / </span>
              <span className="font-medium text-slate-900">{routeLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => handleNav(activeRoute === 'profile' ? 'dashboard' : 'profile')}
              className="px-3.5 py-1.5 text-xs font-medium text-slate-800 border border-slate-300 bg-white rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              {activeRoute === 'profile' ? 'View dashboard' : 'Edit profile'}
            </button>
          </div>
        </header>

        {/* Email verification notice for unverified email/password accounts */}
        {!emailVerified && !verificationDismissed && (
          <div className="bg-amber-50 border-b border-amber-200 px-4 sm:px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
            <div className="flex items-center gap-2 min-w-0">
              <Mail className="w-4 h-4 shrink-0 text-amber-700" />
              <span>
                Please verify your email address ({userEmail}) using the link sent to your inbox or spam folder.
              </span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                disabled={resendingEmail || checkingVerification}
                onClick={() => void handleResendClick()}
                className="font-medium text-amber-900 underline hover:text-amber-700 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                {resendingEmail ? 'Sending...' : 'Resend email'}
              </button>
              <button
                type="button"
                disabled={checkingVerification || resendingEmail}
                onClick={() => void handleVerifyCheckClick()}
                className="inline-flex items-center gap-1 font-medium text-amber-900 underline hover:text-amber-700 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                <RefreshCw className={`w-3 h-3 ${checkingVerification ? 'animate-spin' : ''}`} />
                {checkingVerification ? 'Checking...' : 'I verified'}
              </button>
              <button
                type="button"
                onClick={() => setVerificationDismissed(true)}
                aria-label="Dismiss verification reminder for this session"
                className="p-0.5 text-amber-700 hover:text-amber-900 rounded"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        <main className="flex-1 w-full max-w-[1200px] mx-auto px-4 sm:px-6 lg:px-8 py-6 lg:py-8">
          {children}
        </main>
      </div>
    </div>
  );
}
