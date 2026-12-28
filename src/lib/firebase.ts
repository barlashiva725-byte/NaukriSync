import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  doc,
  enableNetwork,
  getDocFromServer,
  initializeFirestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

// Pass explicit firestoreDatabaseId provisioned by AI Studio.
// Use auto-detected long polling so modern browsers use streaming WebChannel by default
// while automatically falling back to long-polling behind restrictive proxies or iframes.
const isBrowser = typeof window !== 'undefined';
export const db = initializeFirestore(
  app,
  {
    ...(isBrowser
      ? {
          experimentalAutoDetectLongPolling: true,
          experimentalLongPollingOptions: { timeoutSeconds: 15 },
        }
      : {}),
    ignoreUndefinedProperties: true,
  },
  firebaseConfig.firestoreDatabaseId
);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let inFlightConnectionTest: Promise<boolean> | null = null;
let inFlightReconnect: Promise<void> | null = null;

export function isOfflineConnectionError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code: unknown }).code).toLowerCase()
      : '';
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    message.includes('client is offline') ||
    message.includes("backend didn't respond") ||
    message.includes('could not reach cloud firestore') ||
    message.includes('timeout')
  );
}

export function reconnectFirestore(): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return Promise.resolve();
  }
  if (inFlightReconnect) return inFlightReconnect;
  inFlightReconnect = enableNetwork(db)
    .catch(() => {
      // Ignore network wake failures; callers handle retry/error display cleanly.
    })
    .finally(() => {
      inFlightReconnect = null;
    });
  return inFlightReconnect;
}

if (isBrowser) {
  window.addEventListener('online', () => {
    void reconnectFirestore();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void reconnectFirestore();
    }
  });
}

function isTabHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

export function testConnection(): Promise<boolean> {
  if ((typeof navigator !== 'undefined' && navigator.onLine === false) || isTabHidden()) {
    return Promise.resolve(false);
  }
  if (inFlightConnectionTest) return inFlightConnectionTest;

  const attempt = async (): Promise<boolean> => {
    const delaysMs = [1500];
    for (let i = 0; i <= delaysMs.length; i++) {
      try {
        await getDocFromServer(doc(db, 'test', 'connection'));
        return true;
      } catch (error) {
        if (!isOfflineConnectionError(error)) {
          // Permission denied on nonexistent test/connection doc is expected and confirms server reachability
          return true;
        }
        if (i < delaysMs.length && !isTabHidden()) {
          await reconnectFirestore();
          await new Promise((resolve) => setTimeout(resolve, delaysMs[i]));
          continue;
        }
        console.warn(
          'Could not reach Cloud Firestore (client is offline). Check your network connection, VPN/extensions blocking firestore.googleapis.com, or Firebase configuration.'
        );
        return false;
      }
    }
    return false;
  };

  inFlightConnectionTest = attempt().finally(() => {
    inFlightConnectionTest = null;
  });
  return inFlightConnectionTest;
}

export function getFirebaseAuthMessage(code?: string): string {
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Incorrect email or password. Please check your credentials and try again.';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Try signing in instead.';
    case 'auth/weak-password':
      return 'Password is too weak. Use at least 8 characters with letters and numbers.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a minute before trying again.';
    case 'auth/network-request-failed':
      return 'Network error. Please check your internet connection and retry.';
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled yet in the Firebase Console. Enable it under Authentication → Sign-in method.';
    case 'auth/popup-closed-by-user':
      return 'Sign-in window was closed before completing login.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the sign-in popup. Please allow popups or use email/password.';
    default:
      return 'Unable to complete authentication right now. Please try again.';
  }
}
