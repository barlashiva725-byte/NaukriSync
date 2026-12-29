import {
  createContext,
  useCallback,
  useContext,
  useEffect,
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

async function resolveServerVerifiedAdmin(firebaseUser: User | null): Promise<boolean> {
  if (!firebaseUser) return false;
  try {
    const tokenResult = await firebaseUser.getIdTokenResult();
    if (tokenResult.claims?.admin === true) {
      return true;
    }
    if (!firebaseUser.emailVerified) {
      return false;
    }
    return await checkIsAdminAllowlisted(firebaseUser.uid);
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

  useEffect(() => {
    let active = true;
    let initialProbeStarted = false;
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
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
      void resolveServerVerifiedAdmin(firebaseUser).then((verifiedAdmin) => {
        if (active && auth.currentUser?.uid === firebaseUser.uid) {
          setIsAdmin(verifiedAdmin);
          setAdminChecked(true);
        }
      });
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const refreshAdminStatus = useCallback(async (): Promise<boolean> => {
    const current = auth.currentUser;
    if (!current) {
      setIsAdmin(false);
      setAdminChecked(true);
      return false;
    }
    try {
      await current.reload();
      await current.getIdToken(true);
      setEmailVerified(Boolean(current.emailVerified));
      setUser(current);
    } catch {
      // Continue with current session token if reload temporarily fails
    }
    const nextAdmin = await resolveServerVerifiedAdmin(auth.currentUser);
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
    if (!auth.currentUser) return false;
    await auth.currentUser.reload();
    const verified = Boolean(auth.currentUser.emailVerified);
    if (verified) {
      // Force-refresh ID token so Firestore/Auth sees email_verified: true immediately
      await auth.currentUser.getIdToken(true);
    }
    setEmailVerified(verified);
    setUser(auth.currentUser);
    const nextAdmin = await resolveServerVerifiedAdmin(auth.currentUser);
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
