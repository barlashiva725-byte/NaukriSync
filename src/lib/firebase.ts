import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  abortableSleep,
  createFirestoreConnectionController,
  defaultIsOfflineConnectionError,
  isAuthTokenNetworkError,
  type ConnectionSnapshot,
  type ConnectionStatus,
} from './firestoreConnection';

export type { ConnectionSnapshot, ConnectionStatus };

const app: FirebaseApp = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

const isBrowser = typeof window !== 'undefined';

function getOrInitializeFirestore(firebaseApp: FirebaseApp): Firestore {
  try {
    return initializeFirestore(
      firebaseApp,
      {
        ...(isBrowser ? { experimentalAutoDetectLongPolling: true } : {}),
        ignoreUndefinedProperties: true,
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);
  }
}

// Pass explicit firestoreDatabaseId provisioned by AI Studio.
export const db: Firestore = getOrInitializeFirestore(app);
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

export { isAuthTokenNetworkError };
export const isOfflineConnectionError = defaultIsOfflineConnectionError;

const connectionController = createFirestoreConnectionController({
  isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
  isHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  now: () => Date.now(),
  sleep: abortableSleep,
  addBrowserListeners: ({ onOnline, onOffline, onVisibilityChange }) => {
    if (!isBrowser) return () => {};
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  },
  enableNetwork: () => enableNetwork(db),
  probeServer: async () => {
    await getDocFromServer(doc(db, 'test', 'connection'));
  },
  isOfflineError: isOfflineConnectionError,
  warnOffline: (message) => {
    console.warn(message);
  },
});

export function getConnectionSnapshot(): ConnectionSnapshot {
  return connectionController.getSnapshot();
}

export function subscribeConnectionStatus(
  listener: (snapshot: ConnectionSnapshot) => void
): () => void {
  return connectionController.subscribe(listener);
}

export function reconnectFirestore(options?: { force?: boolean }): Promise<void> {
  return connectionController.reconnect(options);
}

export function testConnection(options?: { force?: boolean }): Promise<boolean> {
  return connectionController.probe(options);
}

export function retryFirestoreOperation<T>(
  operation: (context: { epoch: number; signal?: AbortSignal }) => Promise<T>,
  options?: { signal?: AbortSignal; delaysMs?: number[] }
): Promise<T> {
  return connectionController.retry(operation, options);
}

export function markFirestoreOnline(epoch?: number): boolean {
  return connectionController.markOnline(epoch);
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
