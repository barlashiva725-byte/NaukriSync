export type ConnectionStatus = 'unknown' | 'online' | 'offline' | 'checking';

export interface ConnectionSnapshot {
  status: ConnectionStatus;
  epoch: number;
  lastError: string | null;
  lastUpdatedAt: number;
}

export interface ConnectionEnvironment {
  isOnline: () => boolean;
  isHidden: () => boolean;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  addBrowserListeners: (handlers: {
    onOnline: () => void;
    onOffline: () => void;
    onVisibilityChange: () => void;
  }) => () => void;
  enableNetwork: () => Promise<void>;
  probeServer: () => Promise<void>;
  isOfflineError: (error: unknown) => boolean;
  warnOffline: (message: string) => void;
}

export interface FirestoreConnectionController {
  getSnapshot: () => ConnectionSnapshot;
  getEpoch: () => number;
  isEpochCurrent: (epoch: number) => boolean;
  subscribe: (listener: (snapshot: ConnectionSnapshot) => void) => () => void;
  markOnline: (epoch?: number) => boolean;
  markOffline: (error: unknown, epoch?: number) => boolean;
  advanceEpoch: () => number;
  reconnect: (options?: { force?: boolean }) => Promise<void>;
  probe: (options?: { force?: boolean }) => Promise<boolean>;
  retry: <T>(
    operation: (context: { epoch: number; signal?: AbortSignal }) => Promise<T>,
    options?: { signal?: AbortSignal; delaysMs?: number[] }
  ) => Promise<T>;
  dispose: () => void;
}

const DEFAULT_RECONNECT_COOLDOWN_MS = 5_000;
const DEFAULT_RETRY_DELAYS_MS = [1_500, 3_000];
const DEFAULT_RECOVERY_BACKOFF_MS = [5_000, 10_000, 20_000];

export function extractFirebaseErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const rawCode = (error as { code: unknown }).code;
    if (typeof rawCode === 'string' && rawCode.trim() && rawCode.trim() !== 'unknown') {
      return rawCode.trim().toLowerCase();
    }
  }
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!message) return undefined;
  const bracketCode = message.match(/\[code=([a-z0-9/_-]+)\]/i);
  if (bracketCode?.[1]) return bracketCode[1].toLowerCase();
  const authParen = message.match(/\((auth\/[a-z0-9-]+)\)/i);
  if (authParen?.[1]) return authParen[1].toLowerCase();
  const wrappedTag = message.match(/\[[a-z0-9_]+:([a-z0-9/_-]+)\]/i);
  if (wrappedTag?.[1] && wrappedTag[1].toLowerCase() !== 'unknown') {
    return wrappedTag[1].toLowerCase();
  }
  return undefined;
}

export function sanitizeDiagnosticMessage(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [redacted]')
    .replace(/([?&](?:key|token|access_token|id_token|apiKey)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*\b/g, '[redacted-jwt]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
}

export function formatSafeFirestoreDiagnostic(operation: string, error: unknown): string {
  const code = extractFirebaseErrorCode(error) ?? 'unknown';
  const rawMessage =
    error instanceof Error ? error.message : String(error ?? 'Unknown Firestore error');
  const safeMessage = sanitizeDiagnosticMessage(rawMessage);
  return `[Firestore ${operation}] code=${code}: ${safeMessage}`;
}

export function isAlreadyInitializedFirestoreError(error: unknown): boolean {
  const code = extractFirebaseErrorCode(error);
  const message =
    error instanceof Error ? error.message : String(error ?? '');
  return (
    code === 'failed-precondition' &&
    /already been (started|initialized|called)/i.test(message)
  ) || /firestore has already been (started|initialized)/i.test(message);
}

const NON_OFFLINE_FIRESTORE_CODES = new Set([
  'permission-denied',
  'unauthenticated',
  'invalid-argument',
  'failed-precondition',
  'not-found',
  'already-exists',
  'out-of-range',
  'unimplemented',
  'data-loss',
  'aborted',
  'cancelled',
  'resource-exhausted',
  'internal',
]);

export function isAuthTokenNetworkError(error: unknown): boolean {
  const code = extractFirebaseErrorCode(error) ?? '';
  if (code && NON_OFFLINE_FIRESTORE_CODES.has(code)) return false;
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
  return (
    code === 'auth/network-request-failed' ||
    message.includes('auth/network-request-failed') ||
    (message.includes('fetching auth token failed') &&
      (message.includes('network') || message.includes('timeout') || message.includes('offline')))
  );
}

export function defaultIsOfflineConnectionError(error: unknown): boolean {
  const code = extractFirebaseErrorCode(error) ?? '';
  if (code && NON_OFFLINE_FIRESTORE_CODES.has(code)) return false;
  if (isAuthTokenNetworkError(error)) return true;
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
  return (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    message.includes('client is offline') ||
    message.includes("backend didn't respond") ||
    message.includes('could not reach cloud firestore') ||
    message.includes('timeout')
  );
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled.');
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onCallerAbort: () => void
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(toAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      onCallerAbort();
      reject(toAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Deduplicates concurrent keyed async operations across callers whether or not
 * they supply an AbortSignal. Individual caller aborts reject only that caller;
 * the underlying shared operation is aborted only when every active waiter has aborted.
 */
export function createKeyedAbortableSingleFlight<T>() {
  interface InFlightEntry {
    promise: Promise<T>;
    controller: AbortController;
    activeWaiters: number;
  }
  const inFlight = new Map<string, InFlightEntry>();

  return (
    key: string,
    task: (sharedSignal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal
  ): Promise<T> => {
    if (callerSignal?.aborted) {
      return Promise.reject(toAbortError(callerSignal));
    }

    let entry = inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightEntry = {
        promise: undefined as unknown as Promise<T>,
        controller,
        activeWaiters: 0,
      };
      created.promise = Promise.resolve()
        .then(() => task(controller.signal))
        .finally(() => {
          if (inFlight.get(key) === created) {
            inFlight.delete(key);
          }
        });
      inFlight.set(key, created);
      entry = created;
    }

    const activeEntry = entry;
    activeEntry.activeWaiters += 1;

    const releaseWaiter = (didAbort: boolean) => {
      activeEntry.activeWaiters = Math.max(0, activeEntry.activeWaiters - 1);
      if (didAbort && activeEntry.activeWaiters === 0) {
        if (inFlight.get(key) === activeEntry) {
          inFlight.delete(key);
        }
        activeEntry.controller.abort();
      }
    };

    if (!callerSignal) {
      return activeEntry.promise.finally(() => {
        releaseWaiter(false);
      });
    }

    let callerAborted = false;
    return awaitWithAbort(activeEntry.promise, callerSignal, () => {
      callerAborted = true;
      releaseWaiter(true);
    }).finally(() => {
      if (!callerAborted) {
        releaseWaiter(false);
      }
    });
  };
}

export interface AuthCheckHandle {
  signal: AbortSignal;
  isCurrent: (currentUid: string | null) => boolean;
  cancel: () => void;
}

/**
 * Coordinates overlapping auth/admin checks so sign-out, account switches,
 * newer refreshes, or unmount invalidate and abort all prior in-flight checks.
 */
export function createAuthCheckCoordinator() {
  let seq = 0;
  let disposed = false;
  let activeController: AbortController | null = null;

  const cancelActive = () => {
    seq += 1;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };

  const begin = (expectedUid: string | null): AuthCheckHandle => {
    cancelActive();
    const mySeq = seq;
    const controller = new AbortController();
    activeController = controller;
    if (disposed) {
      controller.abort();
    }
    return {
      signal: controller.signal,
      isCurrent: (currentUid: string | null) =>
        !disposed &&
        !controller.signal.aborted &&
        seq === mySeq &&
        currentUid === expectedUid,
      cancel: () => {
        if (seq === mySeq) {
          cancelActive();
        } else {
          controller.abort();
        }
      },
    };
  };

  const dispose = () => {
    disposed = true;
    cancelActive();
  };

  return { begin, cancelActive, dispose };
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createFirestoreConnectionController(
  env: ConnectionEnvironment,
  options: {
    reconnectCooldownMs?: number;
    defaultRetryDelaysMs?: number[];
    recoveryBackoffMs?: number[];
    scheduleTimer?: (fn: () => void, ms: number) => () => void;
  } = {}
): FirestoreConnectionController {
  const reconnectCooldownMs = options.reconnectCooldownMs ?? DEFAULT_RECONNECT_COOLDOWN_MS;
  const defaultRetryDelaysMs = options.defaultRetryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const recoveryBackoffMs = options.recoveryBackoffMs ?? DEFAULT_RECOVERY_BACKOFF_MS;
  const scheduleTimer =
    options.scheduleTimer ??
    ((fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    });

  let status: ConnectionStatus = env.isOnline() ? 'unknown' : 'offline';
  let epoch = 1;
  let lastError: string | null = env.isOnline() ? null : 'Browser is offline.';
  let lastUpdatedAt = env.now();
  let lastReconnectAt = 0;
  let disposed = false;
  let recoveryAttempt = 0;
  let cancelRecoveryTimer: (() => void) | null = null;

  let inFlightReconnect: { epoch: number; promise: Promise<void> } | null = null;
  let inFlightProbe: { epoch: number; promise: Promise<boolean> } | null = null;
  const listeners = new Set<(snapshot: ConnectionSnapshot) => void>();

  const getSnapshot = (): ConnectionSnapshot => ({
    status,
    epoch,
    lastError,
    lastUpdatedAt,
  });

  const emit = () => {
    const snap = getSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  };

  const clearRecoveryTimer = () => {
    if (cancelRecoveryTimer) {
      cancelRecoveryTimer();
      cancelRecoveryTimer = null;
    }
  };

  const resetRecoveryBudget = () => {
    clearRecoveryTimer();
    recoveryAttempt = 0;
  };

  const setState = (nextStatus: ConnectionStatus, nextError: string | null) => {
    if (status === nextStatus && lastError === nextError) return;
    status = nextStatus;
    lastError = nextError;
    lastUpdatedAt = env.now();
    emit();
  };

  const advanceEpoch = (): number => {
    epoch += 1;
    clearRecoveryTimer();
    return epoch;
  };

  const isEpochCurrent = (candidate: number): boolean => !disposed && candidate === epoch;

  const scheduleRecoveryIfNeeded = (expectedEpoch: number) => {
    clearRecoveryTimer();
    if (
      disposed ||
      status !== 'offline' ||
      !env.isOnline() ||
      env.isHidden() ||
      recoveryAttempt >= recoveryBackoffMs.length
    ) {
      return;
    }
    const delayMs = recoveryBackoffMs[recoveryAttempt];
    recoveryAttempt += 1;
    cancelRecoveryTimer = scheduleTimer(() => {
      cancelRecoveryTimer = null;
      if (
        !isEpochCurrent(expectedEpoch) ||
        status !== 'offline' ||
        !env.isOnline() ||
        env.isHidden()
      ) {
        return;
      }
      const recoveryEpoch = advanceEpoch();
      inFlightProbe = null;
      void reconnect({ force: false }).then(() => {
        if (
          isEpochCurrent(recoveryEpoch) &&
          env.isOnline() &&
          !env.isHidden() &&
          status === 'offline'
        ) {
          void probe({ force: false });
        }
      });
    }, delayMs);
  };

  const markOnline = (expectedEpoch?: number): boolean => {
    if (disposed) return false;
    if (expectedEpoch !== undefined && expectedEpoch !== epoch) return false;
    resetRecoveryBudget();
    setState('online', null);
    return true;
  };

  const markOffline = (error: unknown, expectedEpoch?: number): boolean => {
    if (disposed) return false;
    if (expectedEpoch !== undefined && expectedEpoch !== epoch) return false;
    const rawMessage =
      error instanceof Error ? error.message : String(error ?? 'Firestore unreachable.');
    const code = extractFirebaseErrorCode(error);
    const message =
      code && !rawMessage.toLowerCase().includes(`[code=${code}]`)
        ? `[code=${code}] ${sanitizeDiagnosticMessage(rawMessage)}`
        : sanitizeDiagnosticMessage(rawMessage);
    setState('offline', message);
    scheduleRecoveryIfNeeded(epoch);
    return true;
  };

  const reconnect = (opts: { force?: boolean } = {}): Promise<void> => {
    if (disposed || !env.isOnline()) {
      return Promise.resolve();
    }
    const force = Boolean(opts.force);
    const now = env.now();

    if (force) {
      resetRecoveryBudget();
      advanceEpoch();
      inFlightProbe = null;
    } else if (inFlightReconnect && inFlightReconnect.epoch === epoch) {
      return inFlightReconnect.promise;
    } else if (lastReconnectAt > 0 && now - lastReconnectAt < reconnectCooldownMs) {
      return Promise.resolve();
    }

    const activeEpoch = epoch;
    lastReconnectAt = now;
    const promise = env
      .enableNetwork()
      .catch(() => {
        // Network enable errors surface cleanly on the subsequent probe/read.
      })
      .finally(() => {
        if (inFlightReconnect?.promise === promise) {
          inFlightReconnect = null;
        }
      });

    inFlightReconnect = { epoch: activeEpoch, promise };
    return promise;
  };

  const probe = (opts: { force?: boolean } = {}): Promise<boolean> => {
    if (disposed || !env.isOnline() || env.isHidden()) {
      if (!env.isOnline()) {
        clearRecoveryTimer();
        setState('offline', 'Browser is offline.');
      }
      return Promise.resolve(false);
    }

    const force = Boolean(opts.force);
    if (!force && status === 'online') {
      return Promise.resolve(true);
    }
    if (!force && inFlightProbe && inFlightProbe.epoch === epoch) {
      return inFlightProbe.promise;
    }

    if (force) {
      resetRecoveryBudget();
      advanceEpoch();
    }

    const activeEpoch = epoch;
    clearRecoveryTimer();
    setState('checking', null);

    const run = async (): Promise<boolean> => {
      try {
        await env.probeServer();
        if (!isEpochCurrent(activeEpoch)) return status === 'online';
        markOnline(activeEpoch);
        return true;
      } catch (error) {
        if (!isEpochCurrent(activeEpoch)) return status === 'online';

        if (!env.isOfflineError(error)) {
          // Non-offline errors (e.g. permission-denied on nonexistent test/connection) prove server reachability.
          markOnline(activeEpoch);
          return true;
        }

        // Single bounded recovery attempt when still current, online, and visible.
        if (!env.isOnline() || env.isHidden()) {
          if (!env.isOnline()) markOffline(error, activeEpoch);
          return false;
        }

        await reconnect({ force: false });
        if (!isEpochCurrent(activeEpoch) || !env.isOnline() || env.isHidden()) {
          return status === 'online';
        }

        const waited = await env.sleep(defaultRetryDelaysMs[0] ?? 1_500);
        if (!waited || !isEpochCurrent(activeEpoch) || !env.isOnline() || env.isHidden()) {
          return status === 'online';
        }

        try {
          await env.probeServer();
          if (!isEpochCurrent(activeEpoch)) return status === 'online';
          markOnline(activeEpoch);
          return true;
        } catch (retryError) {
          if (!isEpochCurrent(activeEpoch)) return status === 'online';
          if (!env.isOfflineError(retryError)) {
            markOnline(activeEpoch);
            return true;
          }
          markOffline(retryError, activeEpoch);
          const retryCode = extractFirebaseErrorCode(retryError) ?? 'unknown';
          env.warnOffline(
            isAuthTokenNetworkError(retryError)
              ? `Could not reach Firebase Authentication to refresh your auth token during probe test/connection (code=${retryCode}, auth/network-request-failed). Check your network connection, VPN/extensions blocking securetoken.googleapis.com or identitytoolkit.googleapis.com, and retry.`
              : `Could not reach Cloud Firestore (client is offline) during probe test/connection (code=${retryCode}). Check your network connection, VPN/extensions blocking firestore.googleapis.com, or Firebase configuration.`
          );
          return false;
        }
      } finally {
        if (inFlightProbe?.promise === promise) {
          inFlightProbe = null;
        }
      }
    };

    const promise = run();
    inFlightProbe = { epoch: activeEpoch, promise };
    return promise;
  };

  const retry = async <T>(
    operation: (context: { epoch: number; signal?: AbortSignal }) => Promise<T>,
    opts: { signal?: AbortSignal; delaysMs?: number[] } = {}
  ): Promise<T> => {
    const delaysMs = opts.delaysMs ?? defaultRetryDelaysMs;
    const signal = opts.signal;
    let lastErrorThrown: unknown;

    for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Operation cancelled.');
      }

      const attemptEpoch = epoch;
      try {
        const value = await operation({ epoch: attemptEpoch, signal });
        if (!disposed && !signal?.aborted && isEpochCurrent(attemptEpoch)) {
          markOnline(attemptEpoch);
        }
        return value;
      } catch (error) {
        lastErrorThrown = error;
        const offlineErr = env.isOfflineError(error);
        const canRetry =
          offlineErr &&
          attempt < delaysMs.length &&
          !disposed &&
          !signal?.aborted &&
          env.isOnline() &&
          !env.isHidden() &&
          isEpochCurrent(attemptEpoch);

        if (!canRetry) {
          if (offlineErr && !signal?.aborted && isEpochCurrent(attemptEpoch)) {
            markOffline(error, attemptEpoch);
          }
          throw error;
        }

        await reconnect({ force: false });
        const slept = await env.sleep(delaysMs[attempt], signal);
        if (!slept || disposed || !env.isOnline() || env.isHidden() || !isEpochCurrent(attemptEpoch)) {
          throw error;
        }
      }
    }

    throw lastErrorThrown;
  };

  const detachListeners = env.addBrowserListeners({
    onOffline: () => {
      if (disposed) return;
      advanceEpoch();
      inFlightProbe = null;
      inFlightReconnect = null;
      setState('offline', 'Browser is offline.');
    },
    onOnline: () => {
      if (disposed) return;
      resetRecoveryBudget();
      const eventEpoch = advanceEpoch();
      inFlightProbe = null;
      if (status === 'offline' || status === 'unknown') {
        void reconnect({ force: false }).then(() => {
          if (isEpochCurrent(eventEpoch) && env.isOnline() && !env.isHidden() && status !== 'online') {
            void probe({ force: false });
          }
        });
      }
    },
    onVisibilityChange: () => {
      if (disposed) return;
      if (env.isHidden()) {
        // Invalidate in-flight probes and pause scheduled recovery while suspended.
        advanceEpoch();
        inFlightProbe = null;
        return;
      }
      if (!env.isOnline()) {
        setState('offline', 'Browser is offline.');
        return;
      }
      // Only reconnect/re-probe when coming back from an offline state —
      // never churn enableNetwork() when Firestore is already online or mid-handshake.
      if (status === 'offline') {
        resetRecoveryBudget();
        const eventEpoch = advanceEpoch();
        inFlightProbe = null;
        void reconnect({ force: false }).then(() => {
          if (isEpochCurrent(eventEpoch) && env.isOnline() && !env.isHidden() && status === 'offline') {
            void probe({ force: false });
          }
        });
      }
    },
  });

  const subscribe = (listener: (snapshot: ConnectionSnapshot) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    resetRecoveryBudget();
    advanceEpoch();
    inFlightProbe = null;
    inFlightReconnect = null;
    listeners.clear();
    detachListeners();
  };

  return {
    getSnapshot,
    getEpoch: () => epoch,
    isEpochCurrent,
    subscribe,
    markOnline,
    markOffline,
    advanceEpoch,
    reconnect,
    probe,
    retry,
    dispose,
  };
}
