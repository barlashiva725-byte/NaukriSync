import { useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Mail,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getFirebaseAuthMessage } from '../lib/firebase';
import {
  getPasswordStrength,
  validateForgotPasswordEmail,
  validateLoginForm,
  validateRegistrationForm,
  type ValidationErrors,
} from '../utils/validation';

type AuthMode = 'login' | 'register' | 'forgot';

const CAMPUS_IMAGE_PATH = '/src/assets/images/login_civic_campus_1797851443756.jpg';

export function AuthView() {
  const { signInWithEmail, registerWithEmail, signInWithGoogle, resetPassword } = useAuth();

  const [mode, setMode] = useState<AuthMode>('login');
  const [imageError, setImageError] = useState(false);

  // Form fields
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Validation & feedback
  const [errors, setErrors] = useState<ValidationErrors>({});
  const [authError, setAuthError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);

  const passwordStrength = getPasswordStrength(password);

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

  return (
    <div className="min-h-screen bg-[#F6F7F9] grid lg:grid-cols-12 items-stretch">
      {/* Left editorial photography column */}
      <div className="hidden lg:flex lg:col-span-6 xl:col-span-7 relative bg-slate-900 overflow-hidden">
        {!imageError ? (
          <img
            src={CAMPUS_IMAGE_PATH}
            alt="Sunlit modern Indian university library courtyard"
            referrerPolicy="no-referrer"
            onError={() => setImageError(true)}
            className="w-full h-full object-cover opacity-85"
          />
        ) : (
          <div className="w-full h-full bg-gradient-to-br from-slate-900 via-slate-800 to-blue-950" />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-950/40 to-slate-950/20" />

        <div className="absolute inset-0 p-12 flex flex-col justify-between text-white">
          <div className="flex items-center gap-3">
            <span className="font-display text-2xl font-bold tracking-tight">
              SarkariPath
            </span>
          </div>

          <div className="max-w-xl">
            <h1 className="font-display text-4xl xl:text-[2.75rem] font-semibold leading-[1.12] tracking-tight text-balance mb-5">
              Know exactly which government exams you qualify for before deadlines close.
            </h1>
            <p className="text-slate-200 text-base leading-relaxed max-w-lg mb-10">
              Match your date of birth, category relaxations, education stream, and domicile state
              against active UPSC, SSC, Banking, Railway, Defence, and State PSC notifications.
            </p>

            <div className="grid grid-cols-3 gap-6 pt-6 border-t border-white/20 text-sm">
              <div>
                <div className="font-mono text-2xl font-semibold tabular-nums text-white">16+</div>
                <div className="text-slate-300 text-xs mt-1">Active exam notifications</div>
              </div>
              <div>
                <div className="font-mono text-2xl font-semibold tabular-nums text-white">8</div>
                <div className="text-slate-300 text-xs mt-1">Central & State sectors</div>
              </div>
              <div>
                <div className="font-mono text-2xl font-semibold tabular-nums text-white">Live</div>
                <div className="text-slate-300 text-xs mt-1">Category & age relaxation math</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Right auth form column */}
      <div className="lg:col-span-6 xl:col-span-5 flex flex-col justify-center px-6 py-10 sm:px-12 lg:px-14 bg-white border-l border-slate-200">
        <div className="w-full max-w-md mx-auto">
          {/* Mobile brand mark */}
          <div className="lg:hidden mb-8">
            <span className="font-display text-2xl font-bold tracking-tight text-slate-900">
              SarkariPath
            </span>
            <p className="text-sm text-slate-600 mt-1">
              Government job eligibility & notification tracker
            </p>
          </div>

          {/* Mode switch tabs */}
          {mode !== 'forgot' && (
            <div
              className="grid grid-cols-2 p-1 bg-slate-100 rounded-lg mb-8"
              role="tablist"
              aria-label="Authentication mode"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                onClick={() => switchMode('login')}
                className={`py-2.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'login'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                onClick={() => switchMode('register')}
                className={`py-2.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'register'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Create account
              </button>
            </div>
          )}

          {/* Heading */}
          <div className="mb-6">
            <h2 className="font-display text-2xl font-semibold text-slate-900 tracking-tight">
              {mode === 'login'
                ? 'Welcome back'
                : mode === 'register'
                ? 'Create your student account'
                : 'Reset your password'}
            </h2>
            <p className="text-sm text-slate-600 mt-1.5">
              {mode === 'login'
                ? 'Sign in with your email and password to view matched notifications.'
                : mode === 'register'
                ? 'Save your eligibility profile, track applications, and get deadline reminders.'
                : 'Enter your registered email address and we will send a password reset link.'}
            </p>
          </div>

          {/* Feedback alerts */}
          {authError && (
            <div
              role="alert"
              className="mb-5 flex items-start gap-2.5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-3 text-sm text-red-800"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-700" />
              <span>{authError}</span>
            </div>
          )}

          {infoMessage && (
            <div
              role="status"
              className="mb-5 flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-sm text-emerald-900"
            >
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700" />
              <span>{infoMessage}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {mode === 'register' && (
              <div>
                <label
                  htmlFor="auth-fullname"
                  className="block text-sm font-medium text-slate-700 mb-1.5"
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
                  className={`w-full rounded-lg border px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 bg-white transition-colors ${
                    errors.fullName
                      ? 'border-red-500 focus:border-red-600'
                      : 'border-slate-300 focus:border-blue-700'
                  }`}
                />
                {errors.fullName && (
                  <p className="mt-1.5 text-xs text-red-700">{errors.fullName}</p>
                )}
              </div>
            )}

            <div>
              <label
                htmlFor="auth-email"
                className="block text-sm font-medium text-slate-700 mb-1.5"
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
                placeholder="student@example.in"
                aria-invalid={Boolean(errors.email)}
                className={`w-full rounded-lg border px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 bg-white transition-colors ${
                  errors.email
                    ? 'border-red-500 focus:border-red-600'
                    : 'border-slate-300 focus:border-blue-700'
                }`}
              />
              {errors.email && (
                <p className="mt-1.5 text-xs text-red-700">{errors.email}</p>
              )}
            </div>

            {mode !== 'forgot' && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label
                    htmlFor="auth-password"
                    className="block text-sm font-medium text-slate-700"
                  >
                    Password
                  </label>
                  {mode === 'login' && (
                    <button
                      type="button"
                      onClick={() => switchMode('forgot')}
                      className="text-xs font-medium text-blue-700 hover:text-blue-800 hover:underline"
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
                      mode === 'register' ? 'Min 8 characters with letters & numbers' : 'Enter password'
                    }
                    aria-invalid={Boolean(errors.password)}
                    className={`w-full rounded-lg border pl-3.5 pr-11 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 bg-white transition-colors ${
                      errors.password
                        ? 'border-red-500 focus:border-red-600'
                        : 'border-slate-300 focus:border-blue-700'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-500 hover:text-slate-800"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {errors.password && (
                  <p className="mt-1.5 text-xs text-red-700">{errors.password}</p>
                )}

                {mode === 'register' && password.length > 0 && (
                  <div className="mt-2">
                    <div className="grid grid-cols-4 gap-1.5">
                      {[1, 2, 3, 4].map((step) => (
                        <div
                          key={step}
                          className={`h-1 rounded-full transition-colors ${
                            passwordStrength.score >= step
                              ? passwordStrength.colorClass
                              : 'bg-slate-200'
                          }`}
                        />
                      ))}
                    </div>
                    <p className="text-xs text-slate-600 mt-1">
                      Strength: <span className="font-medium text-slate-800">{passwordStrength.label}</span>
                    </p>
                  </div>
                )}
              </div>
            )}

            {mode === 'register' && (
              <div>
                <label
                  htmlFor="auth-confirm-password"
                  className="block text-sm font-medium text-slate-700 mb-1.5"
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
                    className={`w-full rounded-lg border pl-3.5 pr-11 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 bg-white transition-colors ${
                      errors.confirmPassword
                        ? 'border-red-500 focus:border-red-600'
                        : 'border-slate-300 focus:border-blue-700'
                    }`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-500 hover:text-slate-800"
                  >
                    {showConfirmPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
                {errors.confirmPassword && (
                  <p className="mt-1.5 text-xs text-red-700">{errors.confirmPassword}</p>
                )}
              </div>
            )}

            {mode === 'register' && (
              <div>
                <label className="flex items-start gap-2.5 cursor-pointer text-xs text-slate-600 leading-relaxed">
                  <input
                    type="checkbox"
                    checked={acceptedTerms}
                    onChange={(e) => {
                      setAcceptedTerms(e.target.checked);
                      if (errors.acceptedTerms) {
                        setErrors((prev) => ({ ...prev, acceptedTerms: '' }));
                      }
                    }}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-700"
                  />
                  <span>
                    I understand eligibility matches are guidance only and must be verified against
                    each official commission notification before applying.
                  </span>
                </label>
                {errors.acceptedTerms && (
                  <p className="mt-1.5 text-xs text-red-700">{errors.acceptedTerms}</p>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || googleSubmitting}
              className="w-full mt-2 inline-flex items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-60 disabled:cursor-not-allowed transition-colors min-h-[44px]"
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
              <div className="my-5 flex items-center gap-3 text-xs text-slate-500">
                <div className="flex-1 h-px bg-slate-200" />
                <span>or</span>
                <div className="flex-1 h-px bg-slate-200" />
              </div>

              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={submitting || googleSubmitting}
                className="w-full inline-flex items-center justify-center gap-2.5 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-60 transition-colors min-h-[44px]"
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
              className="mt-5 text-sm font-medium text-blue-700 hover:text-blue-800 hover:underline"
            >
              Back to sign in
            </button>
          )}

          <p className="mt-6 text-xs text-slate-500 leading-relaxed">
            Secured with Firebase Authentication and Cloud Firestore. Enable Email/Password in your
            Firebase Console under Authentication → Sign-in method before registering email users.
          </p>
        </div>
      </div>
    </div>
  );
}
