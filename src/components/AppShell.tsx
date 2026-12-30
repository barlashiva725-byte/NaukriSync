import { useEffect, useRef, useState, type ReactNode } from 'react';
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
  ShieldCheck,
  User,
  X,
} from 'lucide-react';
import defaultAvatarImg from '../assets/images/student_avatar_default_1797851444108.jpg';
import type { ActiveRoute } from '../types';
import { BrandLogo, ThemeToggle } from './ui';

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
  const drawerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const getFocusable = () => {
      const container = drawerRef.current;
      if (!container) return [] as HTMLElement[];
      return Array.from(
        container.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    };

    const focusTimer = window.setTimeout(() => {
      const items = getFocusable();
      if (items.length > 0 && drawerRef.current && !drawerRef.current.contains(document.activeElement)) {
        items[0].focus();
      }
    }, 0);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMobileMenuOpen(false);
        return;
      }
      if (e.key === 'Tab') {
        const items = getFocusable();
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !drawerRef.current?.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !drawerRef.current?.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKey);
      if (prevFocused && typeof prevFocused.focus === 'function') {
        prevFocused.focus();
      }
    };
  }, [mobileMenuOpen]);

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
    <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#111B2E] text-[#0F172A] dark:text-[#E2E8F0] flex">
      <a
        href="#workspace-main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-[#142D4E] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>

      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-[252px] shrink-0 flex-col bg-white dark:bg-[#18253D] border-r border-[#E2E8F0] dark:border-[#334155] sticky top-0 h-screen">
        <div className="h-16 px-5 flex items-center border-b border-[#E2E8F0] dark:border-[#334155]">
          <button
            type="button"
            onClick={() => handleNav('dashboard')}
            className="rounded-lg focus-visible:outline-[#2563EB]"
          >
            <BrandLogo size="md" />
          </button>
        </div>

        <nav className="flex-1 p-3.5 space-y-1 overflow-y-auto" aria-label="Main navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon === Shield && isAdmin ? ShieldCheck : item.icon;
            const active = activeRoute === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => handleNav(item.id)}
                className={`w-full flex items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap min-h-[42px] ${
                  active
                    ? 'bg-[#EFF6FF] dark:bg-[#2563EB]/18 text-[#1D4ED8] dark:text-[#93C5FD]'
                    : 'text-[#475569] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] hover:text-[#142D4E] dark:hover:text-[#F1F5F9]'
                }`}
              >
                <span className="inline-flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.id === 'notifications' && unreadCount > 0 && (
                  <span className="font-mono text-xs font-semibold tabular-nums text-[#1D4ED8] dark:text-[#93C5FD]">
                    {unreadCount}
                  </span>
                )}
                {item.id === 'profile' && (
                  <span className="font-mono text-xs tabular-nums text-[#64748B] dark:text-[#94A3B8]">
                    {profileCompletion}%
                  </span>
                )}
                {item.id === 'admin' && isAdmin && (
                  <span className="text-[11px] font-medium text-[#0F766E] dark:text-[#2DD4BF]">
                    Active
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3.5 border-t border-[#E2E8F0] dark:border-[#334155] space-y-2.5">
          <button
            type="button"
            onClick={() => handleNav('profile')}
            className="w-full flex items-center gap-3 p-2 rounded-lg hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] transition-colors text-left"
          >
            {!avatarError ? (
              <img
                src={defaultAvatarImg}
                alt={userName}
                onError={() => setAvatarError(true)}
                className="w-9 h-9 rounded-full object-cover border border-[#E2E8F0] dark:border-[#334155] shrink-0"
              />
            ) : (
              <div className="w-9 h-9 rounded-full bg-[#EFF6FF] dark:bg-[#18253D] border border-[#BFDBFE] dark:border-[#475569] flex items-center justify-center text-sm font-semibold text-[#142D4E] dark:text-[#E2E8F0] shrink-0">
                {(userName || 'S').slice(0, 1).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <div className="text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9] truncate">
                {userName}
              </div>
              <div className="text-xs text-[#64748B] dark:text-[#94A3B8] truncate">{userEmail}</div>
            </div>
          </button>

          <button
            type="button"
            onClick={onSignOut}
            className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm font-medium text-[#475569] dark:text-[#CBD5E1] hover:text-[#B91C1C] dark:hover:text-[#FCA5A5] hover:bg-[#FEF2F2] dark:hover:bg-[#7F1D1D]/30 rounded-lg transition-colors min-h-[40px]"
          >
            <LogOut className="w-4 h-4" aria-hidden="true" />
            Sign out
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex" role="dialog" aria-modal="true" aria-label="Navigation menu">
          <div
            className="fixed inset-0 bg-[#0F172A]/50 backdrop-blur-[1px]"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside
            ref={drawerRef}
            className="relative w-72 max-w-[84vw] bg-white dark:bg-[#18253D] h-full border-r border-[#E2E8F0] dark:border-[#334155] flex flex-col"
          >
            <div className="h-14 px-4 flex items-center justify-between border-b border-[#E2E8F0] dark:border-[#334155]">
              <BrandLogo size="sm" />
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation menu"
                className="min-h-[40px] min-w-[40px] p-2 inline-flex items-center justify-center text-[#475569] dark:text-[#CBD5E1] rounded-lg hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B]"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 p-3.5 space-y-1 overflow-y-auto" aria-label="Mobile navigation">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon === Shield && isAdmin ? ShieldCheck : item.icon;
                const active = activeRoute === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => handleNav(item.id)}
                    className={`w-full flex items-center justify-between px-3.5 py-3 rounded-lg text-sm font-medium min-h-[44px] ${
                      active
                        ? 'bg-[#EFF6FF] dark:bg-[#2563EB]/20 text-[#1D4ED8] dark:text-[#93C5FD]'
                        : 'text-[#334155] dark:text-[#CBD5E1] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2.5">
                      <Icon className="w-4 h-4" aria-hidden="true" />
                      {item.label}
                    </span>
                    {item.id === 'notifications' && unreadCount > 0 && (
                      <span className="font-mono text-xs font-semibold tabular-nums text-[#1D4ED8] dark:text-[#93C5FD]">
                        {unreadCount}
                      </span>
                    )}
                    {item.id === 'profile' && (
                      <span className="font-mono text-xs tabular-nums text-[#64748B] dark:text-[#94A3B8]">
                        {profileCompletion}%
                      </span>
                    )}
                    {item.id === 'admin' && isAdmin && (
                      <span className="text-[11px] font-medium text-[#0F766E] dark:text-[#2DD4BF]">
                        Active
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-[#E2E8F0] dark:border-[#334155] space-y-2.5">
              <div className="text-xs text-[#64748B] dark:text-[#94A3B8] truncate">{userEmail}</div>
              <button
                type="button"
                onClick={onSignOut}
                className="w-full flex items-center justify-center gap-2 px-3 py-2.5 text-sm font-medium text-[#B91C1C] dark:text-[#FCA5A5] bg-[#FEF2F2] dark:bg-[#7F1D1D]/25 rounded-lg min-h-[44px]"
              >
                <LogOut className="w-4 h-4" aria-hidden="true" />
                Sign out
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 max-w-full overflow-x-hidden flex flex-col">
        <header className="sticky top-0 z-30 h-14 lg:h-16 bg-white/95 dark:bg-[#111B2E]/95 backdrop-blur-sm border-b border-[#E2E8F0] dark:border-[#334155] px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden min-h-[40px] min-w-[40px] p-2 -ml-2 text-[#334155] dark:text-[#CBD5E1] rounded-lg hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] inline-flex items-center justify-center"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-sm text-[#64748B] dark:text-[#94A3B8] truncate">
              <span className="hidden sm:inline">NaukriSync / </span>
              <span className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                {routeLabel}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <ThemeToggle />
            <button
              type="button"
              onClick={() => handleNav(activeRoute === 'profile' ? 'dashboard' : 'profile')}
              className="px-3.5 py-2 text-xs font-medium text-[#142D4E] dark:text-[#E2E8F0] border border-[#CBD5E1] dark:border-[#475569] bg-white dark:bg-[#18253D] rounded-lg hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] transition-colors whitespace-nowrap min-h-[40px]"
            >
              {activeRoute === 'profile' ? 'View dashboard' : 'Edit profile'}
            </button>
          </div>
        </header>

        {/* Email verification notice for unverified email/password accounts */}
        {!emailVerified && !verificationDismissed && (
          <div className="bg-[#FFFBEB] dark:bg-[#78350F]/25 border-b border-[#FDE68A] dark:border-[#92400E]/60 px-4 sm:px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-[#92400E] dark:text-[#FCD34D]">
            <div className="flex items-center gap-2 min-w-0">
              <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>
                Please verify your email address ({userEmail}) using the link sent to your inbox or spam folder.
              </span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                disabled={resendingEmail || checkingVerification}
                onClick={() => void handleResendClick()}
                className="font-semibold underline hover:opacity-80 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                {resendingEmail ? 'Sending...' : 'Resend email'}
              </button>
              <button
                type="button"
                disabled={checkingVerification || resendingEmail}
                onClick={() => void handleVerifyCheckClick()}
                className="inline-flex items-center gap-1 font-semibold underline hover:opacity-80 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                <RefreshCw className={`w-3 h-3 ${checkingVerification ? 'animate-spin' : ''}`} />
                {checkingVerification ? 'Checking...' : 'I verified'}
              </button>
              <button
                type="button"
                onClick={() => setVerificationDismissed(true)}
                aria-label="Dismiss verification reminder for this session"
                className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center hover:opacity-80 hover:bg-black/5 dark:hover:bg-white/10 rounded-lg transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        <main
          id="workspace-main"
          className="flex-1 w-full max-w-[1240px] min-w-0 overflow-x-hidden mx-auto px-4 sm:px-6 lg:px-8 py-6 lg:py-8"
        >
          {children}
        </main>

        <footer className="border-t border-[#E2E8F0] dark:border-[#334155] px-4 sm:px-6 lg:px-8 py-4 text-xs text-[#64748B] dark:text-[#94A3B8] flex flex-wrap items-center justify-between gap-2">
          <span>
            NaukriSync is an independent job-discovery platform, not an official government website.
          </span>
          <span>Verify all rules on the official notification PDF before applying.</span>
        </footer>
      </div>
    </div>
  );
}
