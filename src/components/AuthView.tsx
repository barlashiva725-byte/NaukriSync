import { useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Circle,
  Eye,
  EyeOff,
  Loader2,
  Mail,
} from 'lucide-react';
import civicCampusImg from '../assets/images/login_civic_campus_1797851443756.jpg';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import { useAuth } from '../context/AuthContext';
import { getFirebaseAuthMessage } from '../lib/firebase';
import {
  getPasswordStrength,
  validateForgotPasswordEmail,
  validateLoginForm,
  validateRegistrationForm,
  type ValidationErrors,
} from '../utils/validation';
import { BrandLogo, ThemeToggle } from './ui';

export type AuthMode = 'login' | 'register' | 'forgot';

interface AuthViewProps {
  initialMode?: AuthMode;
  onBackToLanding?: () => void;
}

export function AuthView({ initialMode = 'login', onBackToLanding }: AuthViewProps) {
  const { signInWithEmail, registerWithEmail, signInWithGoogle, resetPassword } = useAuth();

  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [imageError, setImageError] = useState(false);

  // Form fields
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Validation & feedback
  const [errors, setErrors] = useState<ValidationErrors>({});
  const [authError, setAuthError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);

  const passwordStrength = getPasswordStrength(password);
  const hasMinLen = password.length >= 8;
  const hasLetter = /[A-Za-z]/.test(password);
  const hasNumber = /\d/.test(password);

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setErrors({});
    setAuthError(null);
    setInfoMessage(null);
    if (nextMode === 'forgot') {
      setPassword('');
      setConfirmPassword('');
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setInfoMessage(null);

    if (mode === 'forgot') {
      const emailErr = validateForgotPasswordEmail(email);
      if (emailErr) {
        setErrors({ email: emailErr });
        return;
      }
      setErrors({});
      setSubmitting(true);
      try {
        await resetPassword(email);
        setInfoMessage(
          `Password reset link sent to ${email.trim()}. Check your inbox and spam folder.`
        );
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code;
        setAuthError(getFirebaseAuthMessage(code));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (mode === 'login') {
      const validation = validateLoginForm(email, password);
      if (Object.keys(validation).length > 0) {
        setErrors(validation);
        return;
      }
      setErrors({});
      setSubmitting(true);
      try {
        await signInWithEmail(email, password);
      } catch (err: unknown) {
        const code = (err as { code?: string })?.code;
        setAuthError(getFirebaseAuthMessage(code));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // Registration flow
    const validation = validateRegistrationForm({
      fullName,
      email,
      password,
      confirmPassword,
      acceptedTerms,
    });
    if (Object.keys(validation).length > 0) {
      setErrors(validation);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      await registerWithEmail(fullName, email, password);
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      setAuthError(getFirebaseAuthMessage(code));
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setAuthError(null);
    setInfoMessage(null);
    setGoogleSubmitting(true);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      setAuthError(getFirebaseAuthMessage(code));
    } finally {
      setGoogleSubmitting(false);
    }
  };

  const inputCls = (hasError?: boolean) =>
    `w-full rounded-lg border px-3.5 py-2.5 text-sm text-[#0F172A] dark:text-[#F1F5F9] placeholder:text-[#64748B] dark:placeholder:text-[#94A3B8] bg-white dark:bg-[#18253D] transition-colors min-h-[44px] focus:outline-none focus:ring-2 ${
      hasError
        ? 'border-[#DC2626] dark:border-[#FCA5A5] focus:ring-[#DC2626]/20'
        : 'border-[#CBD5E1] dark:border-[#334155] focus:border-[#2563EB] dark:focus:border-[#60A5FA] focus:ring-[#2563EB]/20'
    }`;

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      switchMode(mode === 'login' ? 'register' : 'login');
    } else if (e.key === 'Home') {
      e.preventDefault();
      switchMode('login');
    } else if (e.key === 'End') {
      e.preventDefault();
      switchMode('register');
    }
  };

  return (
    <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#111B2E] grid lg:grid-cols-12 items-stretch">
      {/* Left editorial photography column */}
      <div className="hidden lg:flex lg:col-span-6 xl:col-span-7 relative bg-[#142D4E] overflow-hidden">
        {!imageError ? (
          <img
            src={civicCampusImg}
            alt="Sunlit modern university library courtyard"
            onError={() => setImageError(true)}
            className="w-full h-full object-cover opacity-85"
          />
        ) : (
          <div className="w-full h-full bg-gradient-to-br from-[#142D4E] via-[#1E3A5F] to-[#0F766E]" />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-[#0B1728]/92 via-[#0B1728]/45 to-[#0B1728]/20" />

        <div className="absolute inset-0 p-12 flex flex-col justify-between text-white">
          <div className="flex items-center justify-between gap-4">
            <button
              type="button"
              onClick={onBackToLanding}
              className="text-left rounded-lg focus-visible:outline-white"
            >
              <BrandLogo size="md" showTagline inverted />
            </button>
          </div>

          <div className="max-w-xl">
            <h1 className="font-display text-4xl xl:text-[2.65rem] font-semibold leading-[1.12] tracking-tight text-balance mb-5">
              Know exactly which government exams you qualify for before deadlines close.
            </h1>
            <p className="text-slate-200 text-base leading-relaxed max-w-lg mb-8">
              Match your date of birth, category relaxations, education stream, and domicile state
              against structured recruitment notifications—always linked to official sources.
            </p>

            <div className="grid grid-cols-2 gap-6 pt-6 border-t border-white/20 text-sm">
              <div>
                <div className="font-mono text-2xl font-semibold tabular-nums text-white">
                  {OFFICIAL_SOURCES.length}
                </div>
                <div className="text-slate-300 text-xs mt-1">
                  Curated official recruitment portals
                </div>
              </div>
              <div>
                <div className="font-mono text-2xl font-semibold text-white">Transparent</div>
                <div className="text-slate-300 text-xs mt-1">
                  Age, category & qualification rules
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Right auth form column */}
      <div className="lg:col-span-6 xl:col-span-5 flex flex-col justify-center px-5 py-8 sm:px-10 lg:px-14 bg-white dark:bg-[#18253D] lg:border-l border-[#E2E8F0] dark:border-[#334155]">
        <div className="w-full max-w-md mx-auto">
          {/* Top utility bar */}
          <div className="flex items-center justify-between gap-3 mb-7">
            <div className="flex items-center gap-3 min-w-0">
              {onBackToLanding && (
                <button
                  type="button"
                  onClick={onBackToLanding}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-[#475569] dark:text-[#CBD5E1] hover:text-[#142D4E] dark:hover:text-[#F1F5F9] whitespace-nowrap py-1.5"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Home
                </button>
              )}
              <div className="lg:hidden">
                <BrandLogo size="sm" />
              </div>
            </div>
            <ThemeToggle />
          </div>

          {/* Mode switch tabs */}
          {mode !== 'forgot' && (
            <div
              className="grid grid-cols-2 p-1 bg-[#F1F5F9] dark:bg-[#111B2E] rounded-xl mb-7"
              role="tablist"
              aria-label="Authentication mode"
              onKeyDown={handleTabKeyDown}
            >
              <button
                id="auth-tab-login"
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                aria-controls="auth-tabpanel"
                tabIndex={mode === 'login' ? 0 : -1}
                onClick={() => switchMode('login')}
                className={`py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap min-h-[42px] ${
                  mode === 'login'
                    ? 'bg-white dark:bg-[#1E2F4B] text-[#142D4E] dark:text-[#F1F5F9] shadow-sm'
                    : 'text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9]'
                }`}
              >
                Sign in
              </button>
              <button
                id="auth-tab-register"
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                aria-controls="auth-tabpanel"
                tabIndex={mode === 'register' ? 0 : -1}
                onClick={() => switchMode('register')}
                className={`py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap min-h-[42px] ${
                  mode === 'register'
                    ? 'bg-white dark:bg-[#1E2F4B] text-[#142D4E] dark:text-[#F1F5F9] shadow-sm'
                    : 'text-[#475569] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9]'
                }`}
              >
                Create account
              </button>
            </div>
          )}

          {/* Heading */}
          <div className="mb-6">
            <h2 className="font-display text-2xl font-semibold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight">
              {mode === 'login'
                ? 'Welcome back'
                : mode === 'register'
                ? 'Create your account'
                : 'Reset your password'}
            </h2>
            <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1.5 leading-relaxed">
              {mode === 'login'
                ? 'Sign in with your email and password to view matched notifications.'
                : mode === 'register'
                ? 'Save your eligibility profile, track applications, and manage deadlines in one place.'
                : 'Enter your registered email address and we will send a password reset link.'}
            </p>
          </div>

          {/* Feedback alerts */}
          {authError && (
            <div
              role="alert"
              className="mb-5 flex items-start gap-2.5 rounded-xl border border-[#FECACA] dark:border-[#991B1B]/60 bg-[#FEF2F2] dark:bg-[#7F1D1D]/25 px-3.5 py-3 text-sm text-[#991B1B] dark:text-[#FCA5A5]"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{authError}</span>
            </div>
          )}

          {infoMessage && (
            <div
              role="status"
              className="mb-5 flex items-start gap-2.5 rounded-xl border border-[#BBF7D0] dark:border-[#15803D]/60 bg-[#F0FDF4] dark:bg-[#14532D]/25 px-3.5 py-3 text-sm text-[#166534] dark:text-[#86EFAC]"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{infoMessage}</span>
            </div>
          )}

          <form
            id="auth-tabpanel"
            role={mode !== 'forgot' ? 'tabpanel' : undefined}
            aria-labelledby={
              mode === 'login'
                ? 'auth-tab-login'
                : mode === 'register'
                ? 'auth-tab-register'
                : undefined
            }
            onSubmit={handleSubmit}
            noValidate
            className="space-y-4"
          >
            {mode === 'register' && (
              <div>
                <label
                  htmlFor="auth-fullname"
                  className="block text-sm font-medium text-[#334155] dark:text-[#CBD5E1] mb-1.5"
                >
                  Full name
                </label>
                <input
                  id="auth-fullname"
                  type="text"
                  autoComplete="name"
                  value={fullName}
                  onChange={(e) => {
                    setFullName(e.target.value);
                    if (errors.fullName) setErrors((prev) => ({ ...prev, fullName: '' }));
                  }}
                  placeholder="e.g. Priya Sharma"
                  aria-invalid={Boolean(errors.fullName)}
                  className={inputCls(Boolean(errors.fullName))}
                />
                {errors.fullName && (
                  <p role="alert" className="mt-1.5 text-xs text-[#B91C1C] dark:text-[#FCA5A5]">
                    {errors.fullName}
                  </p>
                )}
              </div>
            )}

            <div>
              <label
                htmlFor="auth-email"
                className="block text-sm font-medium text-[#334155] dark:text-[#CBD5E1] mb-1.5"
              >
                Email address
              </label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (errors.email) setErrors((prev) => ({ ...prev, email: '' }));
                }}
                placeholder="candidate@example.in"
                aria-invalid={Boolean(errors.email)}
                className={inputCls(Boolean(errors.email))}
              />
              {errors.email && (
                <p role="alert" className="mt-1.5 text-xs text-[#B91C1C] dark:text-[#FCA5A5]">
                  {errors.email}
                </p>
              )}
            </div>

            {mode !== 'forgot' && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="auth-password"
                    className="block text-sm font-medium text-[#334155] dark:text-[#CBD5E1]"
                  >
                    Password
                  </label>
                  {mode === 'login' && (
                    <button
                      type="button"
                      onClick={() => switchMode('forgot')}
                      className="text-xs font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline"
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="auth-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (errors.password) setErrors((prev) => ({ ...prev, password: '' }));
                    }}
                    placeholder={
                      mode === 'register'
                        ? 'Min 8 characters with letters & numbers'
                        : 'Enter password'
                    }
                    aria-invalid={Boolean(errors.password)}
                    className={`${inputCls(Boolean(errors.password))} pr-11`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 p-2 rounded-md text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {errors.password && (
                  <p role="alert" className="mt-1.5 text-xs text-[#B91C1C] dark:text-[#FCA5A5]">
                    {errors.password}
                  </p>
                )}

                {mode === 'register' && (
                  <div className="mt-2.5 space-y-2">
                    {password.length > 0 && (
                      <>
                        <div className="grid grid-cols-4 gap-1.5">
                          {[1, 2, 3, 4].map((step) => (
                            <div
                              key={step}
                              className={`h-1 rounded-full transition-colors ${
                                passwordStrength.score >= step
                                  ? passwordStrength.colorClass
                                  : 'bg-[#E2E8F0] dark:bg-[#334155]'
                              }`}
                            />
                          ))}
                        </div>
                        <p className="text-xs text-[#475569] dark:text-[#94A3B8]">
                          Strength:{' '}
                          <span className="font-medium text-[#0F172A] dark:text-[#E2E8F0]">
                            {passwordStrength.label}
                          </span>
                        </p>
                      </>
                    )}
                    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                      {[
                        { ok: hasMinLen, text: '8+ characters' },
                        { ok: hasLetter, text: 'One letter' },
                        { ok: hasNumber, text: 'One number' },
                      ].map((req) => (
                        <li
                          key={req.text}
                          className={`inline-flex items-center gap-1 ${
                            req.ok ? 'text-[#15803D] dark:text-[#4ADE80] font-medium' : ''
                          }`}
                        >
                          {req.ok ? (
                            <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
                          ) : (
                            <Circle className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                          )}
                          <span>
                            {req.text}
                            <span className="sr-only">{req.ok ? ' (met)' : ' (required)'}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {mode === 'register' && (
              <div>
                <label
                  htmlFor="auth-confirm-password"
                  className="block text-sm font-medium text-[#334155] dark:text-[#CBD5E1] mb-1.5"
                >
                  Confirm password
                </label>
                <div className="relative">
                  <input
                    id="auth-confirm-password"
                    type={showConfirmPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      if (errors.confirmPassword) {
                        setErrors((prev) => ({ ...prev, confirmPassword: '' }));
                      }
                    }}
                    placeholder="Re-enter your password"
                    aria-invalid={Boolean(errors.confirmPassword)}
                    className={`${inputCls(Boolean(errors.confirmPassword))} pr-11`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    aria-label={
                      showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                    }
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 p-2 rounded-md text-[#64748B] dark:text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
                  >
                    {showConfirmPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
                {errors.confirmPassword && (
                  <p role="alert" className="mt-1.5 text-xs text-[#B91C1C] dark:text-[#FCA5A5]">
                    {errors.confirmPassword}
                  </p>
                )}
              </div>
            )}

            {mode === 'register' && (
              <div>
                <label className="flex items-start gap-2.5 cursor-pointer text-xs text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                  <input
                    type="checkbox"
                    checked={acceptedTerms}
                    onChange={(e) => {
                      setAcceptedTerms(e.target.checked);
                      if (errors.acceptedTerms) {
                        setErrors((prev) => ({ ...prev, acceptedTerms: '' }));
                      }
                    }}
                    className="mt-0.5 h-4 w-4 rounded border-[#CBD5E1] dark:border-[#475569] text-[#2563EB] focus:ring-[#2563EB]"
                  />
                  <span>
                    I understand NaukriSync is an independent platform and that eligibility rules
                    must be verified against each official notification before applying.
                  </span>
                </label>
                {errors.acceptedTerms && (
                  <p role="alert" className="mt-1.5 text-xs text-[#B91C1C] dark:text-[#FCA5A5]">
                    {errors.acceptedTerms}
                  </p>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || googleSubmitting}
              className="w-full mt-2 inline-flex items-center justify-center gap-2 rounded-lg bg-[#2563EB] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#1D4ED8] disabled:opacity-60 disabled:cursor-not-allowed transition-colors min-h-[46px]"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : mode === 'forgot' ? (
                <Mail className="w-4 h-4" />
              ) : (
                <ArrowRight className="w-4 h-4" />
              )}
              {mode === 'login'
                ? 'Sign in with email'
                : mode === 'register'
                ? 'Create account'
                : 'Send reset link'}
            </button>
          </form>

          {mode !== 'forgot' && (
            <>
              <div className="my-5 flex items-center gap-3 text-xs text-[#64748B] dark:text-[#94A3B8]">
                <div className="flex-1 h-px bg-[#E2E8F0] dark:bg-[#334155]" />
                <span>or</span>
                <div className="flex-1 h-px bg-[#E2E8F0] dark:bg-[#334155]" />
              </div>

              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={submitting || googleSubmitting}
                className="w-full inline-flex items-center justify-center gap-2.5 rounded-lg border border-[#CBD5E1] dark:border-[#475569] bg-white dark:bg-[#111B2E] px-4 py-2.5 text-sm font-medium text-[#0F172A] dark:text-[#E2E8F0] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B] disabled:opacity-60 transition-colors min-h-[46px]"
              >
                {googleSubmitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                    />
                  </svg>
                )}
                Continue with Google
              </button>
            </>
          )}

          {mode === 'forgot' && (
            <button
              type="button"
              onClick={() => switchMode('login')}
              className="mt-5 inline-flex items-center gap-1.5 text-sm font-medium text-[#2563EB] dark:text-[#60A5FA] hover:underline"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to sign in
            </button>
          )}

          <p className="mt-6 text-xs text-[#64748B] dark:text-[#94A3B8] leading-relaxed">
            Your account is secured with Firebase Authentication. NaukriSync is an independent
            job-discovery platform and is not affiliated with any government agency.
          </p>
        </div>
      </div>
    </div>
  );
}
