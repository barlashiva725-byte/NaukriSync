import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import { auth, googleProvider, testConnection } from '../lib/firebase';
import { createAuthCheckCoordinator } from '../lib/firestoreConnection';
import { checkIsAdminAllowlisted, ensureUserProfile } from '../lib/firestoreService';

interface AuthContextValue {
  user: User | null;
  emailVerified: boolean;
  isAdmin: boolean;
  adminChecked: boolean;
  authReady: boolean;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  registerWithEmail: (
    fullName: string,
    email: string,
    password: string
  ) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  resendVerificationEmail: () => Promise<void>;
  refreshUser: () => Promise<boolean>;
  refreshAdminStatus: () => Promise<boolean>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function resolveServerVerifiedAdmin(
  firebaseUser: User | null,
  signal?: AbortSignal
): Promise<boolean> {
  if (!firebaseUser || signal?.aborted) return false;
  try {
    const tokenResult = await firebaseUser.getIdTokenResult();
    if (signal?.aborted) return false;
    if (tokenResult.claims?.admin === true) {
      return true;
    }
    if (!firebaseUser.emailVerified) {
      return false;
    }
    return await checkIsAdminAllowlisted(firebaseUser.uid, signal);
  } catch {
    return false;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [emailVerified, setEmailVerified] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [adminChecked, setAdminChecked] = useState(false);
  const [authReady, setAuthReady] = useState(false);

  const coordinatorRef = useRef<ReturnType<typeof createAuthCheckCoordinator> | null>(null);

  useEffect(() => {
    const coordinator = createAuthCheckCoordinator();
    coordinatorRef.current = coordinator;
    let initialProbeStarted = false;
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      coordinator.cancelActive();
      setUser(firebaseUser);
      setEmailVerified(Boolean(firebaseUser?.emailVerified));
      setAuthReady(true);

      // Run startup connectivity probe AFTER initial auth state settles so Firestore's
      // handleCredentialChange does not tear down and restart an in-flight Listen stream.
      // When signed in, AuthenticatedWorkspace's profile read verifies reachability directly.
      if (!initialProbeStarted) {
        initialProbeStarted = true;
        if (!firebaseUser) {
          void testConnection();
        }
      }

      if (!firebaseUser) {
        setIsAdmin(false);
        setAdminChecked(true);
        return;
      }

      setAdminChecked(false);
      const check = coordinator.begin(firebaseUser.uid);
      void resolveServerVerifiedAdmin(firebaseUser, check.signal).then((verifiedAdmin) => {
        if (check.isCurrent(auth.currentUser?.uid ?? null)) {
          setIsAdmin(verifiedAdmin);
          setAdminChecked(true);
        }
      });
    });

    return () => {
      coordinator.dispose();
      if (coordinatorRef.current === coordinator) {
        coordinatorRef.current = null;
      }
      unsubscribe();
    };
  }, []);

  const refreshAdminStatus = useCallback(async (): Promise<boolean> => {
    const current = auth.currentUser;
    const coordinator = coordinatorRef.current;
    if (!current || !coordinator) {
      if (!current) {
        coordinator?.cancelActive();
        setIsAdmin(false);
        setAdminChecked(true);
      }
      return false;
    }
    const check = coordinator.begin(current.uid);
    try {
      await current.reload();
      if (!check.isCurrent(auth.currentUser?.uid ?? null)) return false;
      await current.getIdToken(true);
      if (!check.isCurrent(auth.currentUser?.uid ?? null)) return false;
      setEmailVerified(Boolean(current.emailVerified));
      setUser(current);
    } catch {
      if (!check.isCurrent(auth.currentUser?.uid ?? null)) return false;
      // Continue with current session token if reload temporarily fails
    }
    const nextAdmin = await resolveServerVerifiedAdmin(current, check.signal);
    if (!check.isCurrent(auth.currentUser?.uid ?? null)) return false;
    setIsAdmin(nextAdmin);
    setAdminChecked(true);
    return nextAdmin;
  }, []);

  const signInWithEmail = async (email: string, password: string) => {
    await signInWithEmailAndPassword(auth, email.trim(), password);
  };

  const registerWithEmail = async (
    fullName: string,
    email: string,
    password: string
  ) => {
    const cleanName = fullName.trim();
    const cleanEmail = email.trim();
    const credential = await createUserWithEmailAndPassword(auth, cleanEmail, password);

    await updateProfile(credential.user, { displayName: cleanName });

    // Guarded profile creation (safe against onAuthStateChanged firing concurrently)
    await ensureUserProfile(credential.user.uid, cleanName, cleanEmail);

    // Trigger Firebase email verification (non-blocking if mail service is throttled)
    try {
      await sendEmailVerification(credential.user);
    } catch {
      // Verification email can be resent from the in-app banner
    }

    setUser(credential.user);
    setEmailVerified(Boolean(credential.user.emailVerified));
  };

  const signInWithGoogle = async () => {
    // AuthenticatedWorkspace's loadAll() atomically ensures the user profile document exists
    await signInWithPopup(auth, googleProvider);
  };

  const resetPassword = async (email: string) => {
    await sendPasswordResetEmail(auth, email.trim());
  };

  const resendVerificationEmail = async () => {
    if (auth.currentUser) {
      await sendEmailVerification(auth.currentUser);
    }
  };

  const refreshUser = async (): Promise<boolean> => {
    const current = auth.currentUser;
    const coordinator = coordinatorRef.current;
    if (!current || !coordinator) return false;
    const check = coordinator.begin(current.uid);
    await current.reload();
    if (!check.isCurrent(auth.currentUser?.uid ?? null)) return false;
    const verified = Boolean(current.emailVerified);
    if (verified) {
      // Force-refresh ID token so Firestore/Auth sees email_verified: true immediately
      await current.getIdToken(true);
      if (!check.isCurrent(auth.currentUser?.uid ?? null)) return false;
    }
    setEmailVerified(verified);
    setUser(current);
    const nextAdmin = await resolveServerVerifiedAdmin(current, check.signal);
    if (!check.isCurrent(auth.currentUser?.uid ?? null)) return false;
    setIsAdmin(nextAdmin);
    setAdminChecked(true);
    return verified;
  };

  const signOut = async () => {
    await firebaseSignOut(auth);
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        emailVerified,
        isAdmin,
        adminChecked,
        authReady,
        signInWithEmail,
        registerWithEmail,
        signInWithGoogle,
        resetPassword,
        resendVerificationEmail,
        refreshUser,
        refreshAdminStatus,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
