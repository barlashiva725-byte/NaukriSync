/**
 * Focused regression suite for Firestore connection lifecycle & recovery.
 * Covers offline-to-online recovery, background-to-visible recovery,
 * stale connection-check rejection, reconnect cooldown, bounded retries,
 * listener cleanup, genuine error preservation, and wiring invariants.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createAuthCheckCoordinator,
  createFirestoreConnectionController,
  createKeyedAbortableSingleFlight,
  defaultIsOfflineConnectionError,
  extractFirebaseErrorCode,
  formatSafeFirestoreDiagnostic,
  isAlreadyInitializedFirestoreError,
  isAuthTokenNetworkError,
  type ConnectionEnvironment,
} from '../src/lib/firestoreConnection';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

interface HarnessOptions {
  online?: boolean;
  hidden?: boolean;
  reconnectCooldownMs?: number;
  probeImpl?: () => Promise<void>;
  enableNetworkImpl?: () => Promise<void>;
}

function createHarness(opts: HarnessOptions = {}) {
  let online = opts.online ?? true;
  let hidden = opts.hidden ?? false;
  let nowMs = 1_000;
  let enableNetworkCalls = 0;
  let probeCalls = 0;
  let sleepCalls = 0;
  let detached = false;
  const warnings: string[] = [];
  let listeners: {
    onOnline: () => void;
    onOffline: () => void;
    onVisibilityChange: () => void;
  } | null = null;

  const env: ConnectionEnvironment = {
    isOnline: () => online,
    isHidden: () => hidden,
    now: () => nowMs,
    sleep: async () => {
      sleepCalls++;
      return true;
    },
    addBrowserListeners: (h) => {
      listeners = h;
      return () => {
        detached = true;
        listeners = null;
      };
    },
    enableNetwork: async () => {
      enableNetworkCalls++;
      if (opts.enableNetworkImpl) await opts.enableNetworkImpl();
    },
    probeServer: async () => {
      probeCalls++;
      if (opts.probeImpl) await opts.probeImpl();
    },
    isOfflineError: defaultIsOfflineConnectionError,
    warnOffline: (msg) => warnings.push(msg),
  };

  const controller = createFirestoreConnectionController(env, {
    reconnectCooldownMs: opts.reconnectCooldownMs ?? 5_000,
    defaultRetryDelaysMs: [10, 20],
  });

  return {
    controller,
    setOnline: (v: boolean) => {
      online = v;
    },
    setHidden: (v: boolean) => {
      hidden = v;
    },
    advanceTime: (ms: number) => {
      nowMs += ms;
    },
    triggerOnline: () => listeners?.onOnline(),
    triggerOffline: () => listeners?.onOffline(),
    triggerVisibility: () => listeners?.onVisibilityChange(),
    stats: () => ({ enableNetworkCalls, probeCalls, sleepCalls, detached, warnings }),
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function run() {
  await test('1. Offline startup skips probe cleanly without warning, then recovers on online event', async () => {
    const h = createHarness({ online: false });
    const statuses: string[] = [];
    const unsub = h.controller.subscribe((s) => statuses.push(s.status));

    assert.equal(h.controller.getSnapshot().status, 'offline');
    assert.equal(await h.controller.probe(), false);
    assert.equal(h.stats().probeCalls, 0);
    assert.equal(h.stats().warnings.length, 0);

    h.setOnline(true);
    h.triggerOnline();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(h.controller.getSnapshot().status, 'online');
    assert.equal(h.stats().enableNetworkCalls, 1);
    assert.equal(h.stats().probeCalls, 1);
    assert.ok(statuses.includes('checking'));
    assert.equal(statuses.at(-1), 'online');

    unsub();
    h.controller.dispose();
  });

  await test('2. Background-to-visible does not churn enableNetwork when online, recovers when offline', async () => {
    const h = createHarness({ online: true, hidden: false });
    assert.equal(await h.controller.probe(), true);
    assert.equal(h.controller.getSnapshot().status, 'online');
    assert.equal(h.stats().enableNetworkCalls, 0);

    // Hide & return while still online -> zero enableNetwork churn
    h.setHidden(true);
    h.triggerVisibility();
    h.setHidden(false);
    h.triggerVisibility();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.stats().enableNetworkCalls, 0);

    // Transition to offline, return visible -> reconnects and probes once
    h.controller.markOffline(new Error('client is offline'));
    h.setHidden(true);
    h.triggerVisibility();
    h.setHidden(false);
    h.triggerVisibility();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.stats().enableNetworkCalls, 1);
    assert.equal(h.controller.getSnapshot().status, 'online');

    h.controller.dispose();
  });

  await test('3. Stale probe failure after newer transition cannot overwrite online state or emit warning', async () => {
    const slowProbe = deferred<void>();
    const h = createHarness({
      online: true,
      probeImpl: () => slowProbe.promise,
    });

    const stalePromise = h.controller.probe();
    // Newer online recovery supersedes the stale probe
    h.controller.advanceEpoch();
    h.controller.markOnline();
    assert.equal(h.controller.getSnapshot().status, 'online');

    // Now the stale probe rejects with an offline error
    slowProbe.reject(new Error('Failed to get document because the client is offline.'));
    await stalePromise;

    assert.equal(h.controller.getSnapshot().status, 'online');
    assert.equal(h.stats().warnings.length, 0, 'Stale probe must never emit offline warning');
    assert.equal(h.stats().enableNetworkCalls, 0);

    h.controller.dispose();
  });

  await test('4. Rapid offline/online/hidden transitions discard in-flight reconnect continuation', async () => {
    const gate = deferred<void>();
    const h = createHarness({
      online: false,
      enableNetworkImpl: () => gate.promise,
    });

    h.setOnline(true);
    h.triggerOnline();
    // Go offline again before enableNetwork finishes
    h.setOnline(false);
    h.triggerOffline();
    gate.resolve();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(h.controller.getSnapshot().status, 'offline');
    assert.equal(h.stats().probeCalls, 0);

    h.controller.dispose();
  });

  await test('5. Concurrent retries share reconnect cooldown (no enableNetwork storm)', async () => {
    const h = createHarness({ online: true, reconnectCooldownMs: 5_000 });
    let callsA = 0;
    let callsB = 0;
    const op = (inc: () => number) => async () => {
      const n = inc();
      if (n === 1) throw new Error('client is offline');
      return n;
    };

    const [a, b] = await Promise.all([
      h.controller.retry(op(() => ++callsA)),
      h.controller.retry(op(() => ++callsB)),
    ]);

    assert.equal(a, 2);
    assert.equal(b, 2);
    assert.equal(h.stats().enableNetworkCalls, 1, 'Expected single throttled enableNetwork call');
    assert.equal(h.controller.getSnapshot().status, 'online');

    h.controller.dispose();
  });

  await test('6. Retries are bounded, honour AbortSignal, and preserve genuine permission errors', async () => {
    const h = createHarness({ online: true });
    let offlineAttempts = 0;
    await assert.rejects(
      () =>
        h.controller.retry(async () => {
          offlineAttempts++;
          throw new Error('Backend didn\'t respond within 10 seconds.');
        }),
      /Backend didn't respond/
    );
    assert.equal(offlineAttempts, 3, 'Initial try + 2 bounded retries');
    assert.equal(h.controller.getSnapshot().status, 'offline');

    // Genuine permission error must NOT retry and must prove server reachability
    let permAttempts = 0;
    await assert.rejects(
      () =>
        h.controller.retry(async () => {
          permAttempts++;
          const err = new Error('Missing or insufficient permissions.') as Error & { code?: string };
          err.code = 'permission-denied';
          throw err;
        }),
      /Missing or insufficient permissions/
    );
    assert.equal(permAttempts, 1, 'Permission error must not trigger offline retries');

    // AbortSignal stops retries immediately
    const ac = new AbortController();
    ac.abort(new Error('cancelled by unmount'));
    let abortedAttempts = 0;
    await assert.rejects(
      () =>
        h.controller.retry(
          async () => {
            abortedAttempts++;
            return true;
          },
          { signal: ac.signal }
        ),
      /cancelled by unmount/
    );
    assert.equal(abortedAttempts, 0);

    h.controller.dispose();
  });

  await test('7. permission-denied during probe proves reachability; dispose() detaches listeners cleanly', async () => {
    const h = createHarness({
      online: true,
      probeImpl: async () => {
        const err = new Error('Missing or insufficient permissions.') as Error & { code?: string };
        err.code = 'permission-denied';
        throw err;
      },
    });

    const ok = await h.controller.probe();
    assert.equal(ok, true);
    assert.equal(h.controller.getSnapshot().status, 'online');
    assert.equal(h.stats().warnings.length, 0);

    let firedAfterDispose = false;
    const unsub = h.controller.subscribe(() => {
      firedAfterDispose = true;
    });
    h.controller.dispose();
    assert.equal(h.stats().detached, true);
    h.controller.markOffline(new Error('late'));
    assert.equal(firedAfterDispose, false);
    unsub();
  });

  await test('8. Startup wiring invariants prevent duplicate init, auth race, and arbitrary timeout override', () => {
    const firebaseSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firebase.ts'), 'utf8');
    assert.match(firebaseSrc, /getApps\(\)\.length\s*>\s*0\s*\?\s*getApp\(\)\s*:\s*initializeApp/);
    assert.match(firebaseSrc, /getFirestore\(firebaseApp,\s*firebaseConfig\.firestoreDatabaseId\)/);
    assert.match(firebaseSrc, /experimentalAutoDetectLongPolling:\s*true/);
    assert.equal(firebaseSrc.includes('timeoutSeconds: 15'), false);

    const authSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/AuthContext.tsx'), 'utf8');
    const onAuthIdx = authSrc.indexOf('onAuthStateChanged(auth');
    const testConnIdx = authSrc.indexOf('testConnection()');
    assert.ok(onAuthIdx > 0 && testConnIdx > onAuthIdx, 'testConnection() must run inside/after onAuthStateChanged');

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /new AbortController\(\)/);
    assert.match(appSrc, /controller\.abort\(\)/);
    assert.match(appSrc, /getConnectionSnapshot\(\)\.status/);
    assert.match(appSrc, /reconnectFirestore\(\{\s*force:\s*true\s*\}\)/);

    const viteSrc = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    assert.match(viteSrc, /'firebase\/app'/);
    assert.match(viteSrc, /'firebase\/auth'/);
    assert.match(viteSrc, /'firebase\/firestore'/);
  });

  await test('9. Firestore-only >10s interruption (browser stays online) recovers via bounded backoff timers', async () => {
    let online = true;
    let hidden = false;
    let firestoreBlocked = true;
    let enableCalls = 0;
    let probeCalls = 0;
    let nowMs = 1_000;
    const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];

    const ctrl = createFirestoreConnectionController(
      {
        isOnline: () => online,
        isHidden: () => hidden,
        now: () => nowMs,
        sleep: async () => true,
        addBrowserListeners: () => () => {},
        enableNetwork: async () => {
          enableCalls++;
        },
        probeServer: async () => {
          probeCalls++;
          if (firestoreBlocked) {
            throw new Error("Backend didn't respond within 10 seconds.");
          }
        },
        isOfflineError: defaultIsOfflineConnectionError,
        warnOffline: () => {},
      },
      {
        reconnectCooldownMs: 5_000,
        defaultRetryDelaysMs: [10, 20],
        recoveryBackoffMs: [5_000, 10_000, 20_000],
        scheduleTimer: (fn, ms) => {
          const entry = { fn, ms, cancelled: false };
          scheduled.push(entry);
          return () => {
            entry.cancelled = true;
          };
        },
      }
    );

    assert.equal(await ctrl.probe(), false);
    assert.equal(ctrl.getSnapshot().status, 'offline');
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 5_000);

    // First recovery tick: Firestore still blocked -> schedules 10s retry
    nowMs += 6_000;
    scheduled[0].fn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctrl.getSnapshot().status, 'offline');
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].ms, 10_000);

    // Now Firestore becomes reachable WITHOUT any browser 'online' event
    firestoreBlocked = false;
    nowMs += 11_000;
    scheduled[1].fn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctrl.getSnapshot().status, 'online');
    assert.ok(probeCalls >= 3);
    assert.ok(enableCalls >= 2);

    // Once online, no further recovery timers are scheduled
    const timersAfterOnline = scheduled.length;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(scheduled.length, timersAfterOnline);

    ctrl.dispose();
  });

  await test('10. Recovery backoff is strictly bounded (max 3 attempts) and never runs when hidden or browser-offline', async () => {
    const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    let hidden = false;
    let nowMs = 1_000;

    const ctrl = createFirestoreConnectionController(
      {
        isOnline: () => true,
        isHidden: () => hidden,
        now: () => nowMs,
        sleep: async () => true,
        addBrowserListeners: () => () => {},
        enableNetwork: async () => {},
        probeServer: async () => {
          throw new Error('client is offline');
        },
        isOfflineError: defaultIsOfflineConnectionError,
        warnOffline: () => {},
      },
      {
        reconnectCooldownMs: 0,
        defaultRetryDelaysMs: [10],
        recoveryBackoffMs: [5_000, 10_000, 20_000],
        scheduleTimer: (fn, ms) => {
          const entry = { fn, ms, cancelled: false };
          scheduled.push(entry);
          return () => {
            entry.cancelled = true;
          };
        },
      }
    );

    ctrl.markOffline(new Error('client is offline'));
    for (let i = 0; i < 3; i++) {
      assert.equal(scheduled.length, i + 1);
      nowMs += 30_000;
      scheduled[i].fn();
      await new Promise((r) => setTimeout(r, 15));
    }
    // Exhausted all 3 backoff steps — must NOT loop infinitely
    assert.equal(scheduled.length, 3);
    assert.equal(ctrl.getSnapshot().status, 'offline');

    hidden = true;
    ctrl.markOffline(new Error('client is offline'));
    assert.equal(scheduled.length, 3, 'No recovery timer while hidden');

    ctrl.dispose();
  });

  await test('11. isAuthTokenNetworkError accurately distinguishes auth network failures from expired-token and permission errors', () => {
    const authCodeErr = Object.assign(new Error('Network request failed.'), {
      code: 'auth/network-request-failed',
    });
    assert.equal(isAuthTokenNetworkError(authCodeErr), true);
    assert.equal(defaultIsOfflineConnectionError(authCodeErr), true);

    const wrappedFirestoreAuthErr = Object.assign(
      new Error('Fetching auth token failed: Firebase: Error (auth/network-request-failed).'),
      { code: 'unknown' }
    );
    assert.equal(isAuthTokenNetworkError(wrappedFirestoreAuthErr), true);
    assert.equal(defaultIsOfflineConnectionError(wrappedFirestoreAuthErr), true);

    const expiredTokenErr = Object.assign(
      new Error("Firebase: Error (auth/user-token-expired)."),
      { code: 'auth/user-token-expired' }
    );
    assert.equal(isAuthTokenNetworkError(expiredTokenErr), false);
    assert.equal(defaultIsOfflineConnectionError(expiredTokenErr), false);

    const permissionErr = Object.assign(
      new Error('Missing or insufficient permissions.'),
      { code: 'permission-denied' }
    );
    assert.equal(isAuthTokenNetworkError(permissionErr), false);
    assert.equal(defaultIsOfflineConnectionError(permissionErr), false);

    const nonNetworkTokenErr = new Error('Fetching auth token failed: auth/invalid-user-token');
    assert.equal(isAuthTokenNetworkError(nonNetworkTokenErr), false);
    assert.equal(defaultIsOfflineConnectionError(nonNetworkTokenErr), false);
  });

  await test('12. Probe warning identifies Firebase Authentication on auth-token network errors and Firestore otherwise', async () => {
    const authHarness = createHarness({
      online: true,
      probeImpl: async () => {
        throw Object.assign(
          new Error('Fetching auth token failed: Firebase: Error (auth/network-request-failed).'),
          { code: 'unknown' }
        );
      },
    });
    assert.equal(await authHarness.controller.probe(), false);
    assert.equal(authHarness.stats().warnings.length, 1);
    const authWarning = authHarness.stats().warnings[0];
    assert.match(authWarning, /Firebase Authentication/i);
    assert.match(authWarning, /auth\/network-request-failed/);
    assert.match(authWarning, /securetoken\.googleapis\.com/);
    assert.equal(authWarning.includes('firestore.googleapis.com'), false);
    authHarness.controller.dispose();

    const fsHarness = createHarness({
      online: true,
      probeImpl: async () => {
        throw new Error("Backend didn't respond within 10 seconds.");
      },
    });
    assert.equal(await fsHarness.controller.probe(), false);
    assert.equal(fsHarness.stats().warnings.length, 1);
    assert.match(fsHarness.stats().warnings[0], /firestore\.googleapis\.com/);
    assert.match(fsHarness.stats().warnings[0], /probe test\/connection/);
    fsHarness.controller.dispose();
  });

  await test('13. extractFirebaseErrorCode and offline classifier handle [code=unavailable]: The operation could not be completed', () => {
    const sdkErr = Object.assign(new Error('The operation could not be completed'), {
      code: 'unavailable',
    });
    assert.equal(extractFirebaseErrorCode(sdkErr), 'unavailable');
    assert.equal(defaultIsOfflineConnectionError(sdkErr), true);

    const wrappedErr = new Error(
      'FirebaseError: [code=unavailable]: The operation could not be completed'
    );
    assert.equal(extractFirebaseErrorCode(wrappedErr), 'unavailable');
    assert.equal(defaultIsOfflineConnectionError(wrappedErr), true);

    const deadlineErr = Object.assign(new Error('Request timed out'), {
      code: 'deadline-exceeded',
    });
    assert.equal(extractFirebaseErrorCode(deadlineErr), 'deadline-exceeded');
    assert.equal(defaultIsOfflineConnectionError(deadlineErr), true);

    const unrelatedGeneric = new Error('The operation could not be completed');
    assert.equal(extractFirebaseErrorCode(unrelatedGeneric), undefined);
    assert.equal(defaultIsOfflineConnectionError(unrelatedGeneric), false);
  });

  await test('14. formatSafeFirestoreDiagnostic preserves operation/code and redacts tokens and API keys', () => {
    const leakyErr = Object.assign(
      new Error(
        'Failed with Bearer eyJhbGciOiJSUzI1NiJ9.abcdef123456.sig and ?key=AIzaSySecretKey1234567890123456789&token=supersecret'
      ),
      { code: 'unavailable' }
    );
    const diag = formatSafeFirestoreDiagnostic('GET users/u1', leakyErr);
    assert.match(diag, /GET users\/u1/);
    assert.match(diag, /code=unavailable/);
    assert.equal(diag.includes('eyJhbGciOiJSUzI1NiJ9'), false);
    assert.equal(diag.includes('AIzaSySecretKey'), false);
    assert.equal(diag.includes('supersecret'), false);
    assert.match(diag, /\[redacted\]/);
  });

  await test('15. initializeFirestore fallback handles only duplicate-init errors and rethrows genuine errors', () => {
    const alreadyStarted = Object.assign(
      new Error('Firestore has already been started and its settings can no longer be changed.'),
      { code: 'failed-precondition' }
    );
    assert.equal(isAlreadyInitializedFirestoreError(alreadyStarted), true);

    const badDatabase = Object.assign(
      new Error('Invalid database configuration.'),
      { code: 'invalid-argument' }
    );
    assert.equal(isAlreadyInitializedFirestoreError(badDatabase), false);

    const otherPrecondition = Object.assign(
      new Error('Query requires an index.'),
      { code: 'failed-precondition' }
    );
    assert.equal(isAlreadyInitializedFirestoreError(otherPrecondition), false);

    const firebaseSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firebase.ts'), 'utf8');
    assert.match(firebaseSrc, /isAlreadyInitializedFirestoreError\(error\)/);
    assert.match(firebaseSrc, /throw error;/);
    assert.equal(/catch\s*\{\s*return getFirestore/.test(firebaseSrc), false);
  });

  await test('16. markOffline, probe warnings, and App extractErrorMessage preserve original unavailable code', async () => {
    const h = createHarness({
      online: true,
      probeImpl: async () => {
        throw Object.assign(new Error('The operation could not be completed'), {
          code: 'unavailable',
        });
      },
    });
    assert.equal(await h.controller.probe(), false);
    assert.equal(h.controller.getSnapshot().status, 'offline');
    assert.match(h.controller.getSnapshot().lastError ?? '', /\[code=unavailable\]/);
    assert.match(h.stats().warnings[0], /code=unavailable/);
    h.controller.dispose();

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /isOfflineConnectionError\(candidate\)/);
    assert.match(appSrc, /parsed\.code/);

    const svcSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firestoreService.ts'), 'utf8');
    assert.equal(
      svcSrc.includes("throw new Error('Failed to get document because the client is offline.')"),
      false
    );
    assert.match(svcSrc, /\[code=\$\{readCode\}\]/);
  });

  await test('17. Explicit non-offline Firestore codes take precedence over message-based network/auth heuristics', () => {
    const cases = [
      { code: 'permission-denied', message: 'Fetching auth token failed: network timeout offline unavailable' },
      { code: 'unauthenticated', message: 'Fetching auth token failed: client is offline or unavailable' },
      { code: 'invalid-argument', message: 'deadline-exceeded timeout parameter invalid' },
      { code: 'failed-precondition', message: 'unavailable index precondition' },
      { code: 'not-found', message: 'document unavailable' },
      { code: 'aborted', message: 'transaction timeout unavailable' },
      { code: 'cancelled', message: 'operation cancelled after timeout unavailable' },
      { code: 'resource-exhausted', message: 'Quota exceeded timeout while reaching backend' },
      { code: 'internal', message: 'internal error unavailable timeout' },
    ];
    for (const c of cases) {
      const err = Object.assign(new Error(c.message), { code: c.code });
      assert.equal(
        isAuthTokenNetworkError(err),
        false,
        `code=${c.code} must never be classified as auth-token network error`
      );
      assert.equal(
        defaultIsOfflineConnectionError(err),
        false,
        `code=${c.code} must never be classified as offline`
      );
    }

    // Genuine auth/network-request-failed and wrapped auth error still classify as offline auth errors
    const authNetErr = Object.assign(new Error('Network error'), {
      code: 'auth/network-request-failed',
    });
    assert.equal(isAuthTokenNetworkError(authNetErr), true);
    assert.equal(defaultIsOfflineConnectionError(authNetErr), true);
  });

  await test('18. Exact [code=unavailable]: The operation could not be completed fails probe/retries boundedly and recovers cleanly to online', async () => {
    let probeShouldFail = true;
    const h = createHarness({
      online: true,
      reconnectCooldownMs: 0,
      probeImpl: async () => {
        if (probeShouldFail) {
          throw Object.assign(new Error('The operation could not be completed'), {
            code: 'unavailable',
          });
        }
      },
    });

    // Exercise probeImpl on initial failing probe -> enters offline with preserved [code=unavailable]
    assert.equal(await h.controller.probe(), false);
    assert.equal(h.stats().probeCalls, 2, 'Initial probe + single bounded probe retry');
    assert.equal(h.controller.getSnapshot().status, 'offline');
    assert.match(h.controller.getSnapshot().lastError ?? '', /\[code=unavailable\]/);

    // Subsequent probe succeeds once backend recovers -> transitions to online and clears lastError
    probeShouldFail = false;
    assert.equal(await h.controller.probe({ force: true }), true);
    assert.equal(h.controller.getSnapshot().status, 'online');
    assert.equal(h.controller.getSnapshot().lastError, null);

    // Retry path also bounds attempts (initial + 2 retries = 3) and recovers cleanly
    let retryAttempts = 0;
    await assert.rejects(
      () =>
        h.controller.retry(async () => {
          retryAttempts++;
          throw Object.assign(new Error('The operation could not be completed'), {
            code: 'unavailable',
          });
        }),
      /The operation could not be completed/
    );
    assert.equal(retryAttempts, 3, 'Expected initial try + 2 bounded retries');
    assert.equal(h.controller.getSnapshot().status, 'offline');
    assert.match(h.controller.getSnapshot().lastError ?? '', /\[code=unavailable\]/);

    const recovered = await h.controller.retry(async () => {
      retryAttempts++;
      return 'ok';
    });
    assert.equal(recovered, 'ok');
    assert.equal(retryAttempts, 4);
    assert.equal(h.controller.getSnapshot().status, 'online');
    assert.equal(h.controller.getSnapshot().lastError, null);
    h.controller.dispose();
  });

  await test('19. ensureUserProfile uses single-flight across signals, skips fallback writes on offline errors, and AuthContext uses coordinated cancellation', () => {
    const svcSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firestoreService.ts'), 'utf8');

    const ensureStart = svcSrc.indexOf('export async function ensureUserProfile');
    const ensureEnd = svcSrc.indexOf('const ALLOWED_PROFILE_KEYS');
    assert.ok(ensureStart !== -1 && ensureEnd > ensureStart, 'Could not locate ensureUserProfile');
    const ensureBody = svcSrc.slice(ensureStart, ensureEnd);

    assert.match(svcSrc, /createKeyedAbortableSingleFlight<StudentProfile>\(\)/);
    assert.match(ensureBody, /runEnsureProfileSingleFlight\(/);
    assert.match(ensureBody, /async \(sharedSignal\) =>/);
    assert.match(ensureBody, /if \(sharedSignal\.aborted\)/);
    assert.match(ensureBody, /catch \(createError\)/);
    assert.match(ensureBody, /skipping fallback write until reconnected/);
    assert.match(ensureBody, /isAuthTokenNetworkError\(createError\)/);
    assert.match(ensureBody, /isTransientOfflineError\(createError\)/);

    const transientFn = svcSrc.match(/function isTransientOfflineError\([\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(transientFn, /return isOfflineConnectionError\(error\);/);
    assert.equal(transientFn.includes("includes('unavailable')"), false);

    const adminStart = svcSrc.indexOf('export async function checkIsAdminAllowlisted');
    assert.ok(adminStart !== -1, 'Could not locate checkIsAdminAllowlisted');
    const adminBody = svcSrc.slice(adminStart, adminStart + 700);
    assert.match(adminBody, /signal\?: AbortSignal/);
    assert.match(adminBody, /retryOnTransientOffline\([\s\S]*?,\s*signal\)/);
    assert.match(adminBody, /if \(signal\?\.aborted\)\s*\{\s*return false;\s*\}/);

    const authSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/AuthContext.tsx'), 'utf8');
    assert.match(authSrc, /createAuthCheckCoordinator\(\)/);
    assert.match(authSrc, /coordinator\.cancelActive\(\)/);
    assert.match(authSrc, /coordinator\.begin\(firebaseUser\.uid\)/);
    assert.match(authSrc, /coordinator\.begin\(current\.uid\)/);
    assert.match(authSrc, /check\.isCurrent\(auth\.currentUser\?\.uid \?\? null\)/);
    assert.match(authSrc, /resolveServerVerifiedAdmin\(current,\s*check\.signal\)/);
    assert.match(authSrc, /coordinator\.dispose\(\)/);
  });

  await test('20. createKeyedAbortableSingleFlight deduplicates concurrent calls with and without AbortSignals and preserves cancellation semantics', async () => {
    const singleFlight = createKeyedAbortableSingleFlight<string>();

    // Case A: Caller without signal + caller with signal share ONE execution; aborting caller B leaves caller A unaffected
    const gateA = deferred<string>();
    let runsA = 0;
    let sharedSignalRefA: AbortSignal | undefined;
    const acB = new AbortController();

    const pNoSignal = singleFlight('uid-1', (sharedSignal) => {
      runsA++;
      sharedSignalRefA = sharedSignal;
      return gateA.promise;
    });
    const pWithSignal = singleFlight(
      'uid-1',
      () => {
        runsA++;
        return gateA.promise;
      },
      acB.signal
    );

    // Abort caller B while caller A (no signal) is still waiting
    acB.abort(new Error('caller B cancelled'));
    await assert.rejects(() => pWithSignal, /caller B cancelled/);
    assert.equal(runsA, 1, 'Concurrent calls with and without signal must share one task');
    assert.equal(sharedSignalRefA?.aborted, false, 'Shared task must stay alive for non-aborted caller');

    gateA.resolve('profile-uid-1');
    assert.equal(await pNoSignal, 'profile-uid-1');

    // Case B: Two concurrent callers BOTH with signals — aborting only the first keeps the shared task alive;
    // aborting the last aborts sharedSignal and clears the map so a new call starts cleanly.
    const gateB = deferred<string>();
    let runsB = 0;
    let sharedSignalB: AbortSignal | undefined;
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = singleFlight(
      'uid-2',
      (s) => {
        runsB++;
        sharedSignalB = s;
        return gateB.promise;
      },
      ac1.signal
    );
    const p2 = singleFlight(
      'uid-2',
      () => {
        runsB++;
        return gateB.promise;
      },
      ac2.signal
    );

    ac1.abort(new Error('first cancelled'));
    await assert.rejects(() => p1, /first cancelled/);
    assert.equal(sharedSignalB?.aborted, false);

    ac2.abort(new Error('last cancelled'));
    await assert.rejects(() => p2, /last cancelled/);
    assert.equal(sharedSignalB?.aborted, true, 'Aborting final waiter must abort sharedSignal');
    assert.equal(runsB, 1);

    // Case C: Pre-aborted signal rejects without invoking task; new call after cancel runs fresh
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    await assert.rejects(
      () =>
        singleFlight(
          'uid-2',
          async () => {
            runsB++;
            return 'never';
          },
          preAborted.signal
        ),
      /already aborted/
    );
    assert.equal(runsB, 1);

    const fresh = await singleFlight('uid-2', async () => {
      runsB++;
      return 'fresh-profile';
    });
    assert.equal(fresh, 'fresh-profile');
    assert.equal(runsB, 2);

    // Case D: Different keys run independently
    const [uA, uB] = await Promise.all([
      singleFlight('uid-A', async () => 'A'),
      singleFlight('uid-B', async () => 'B'),
    ]);
    assert.equal(uA, 'A');
    assert.equal(uB, 'B');
  });

  await test('21. createAuthCheckCoordinator cancels and rejects stale results across refreshes, account switches, sign-out, and unmount', () => {
    const coord = createAuthCheckCoordinator();

    // Overlapping refresh supersedes previous check for same UID
    const check1 = coord.begin('user-1');
    assert.equal(check1.isCurrent('user-1'), true);
    const check2 = coord.begin('user-1');
    assert.equal(check1.signal.aborted, true);
    assert.equal(check1.isCurrent('user-1'), false);
    assert.equal(check2.isCurrent('user-1'), true);

    // Account switch invalidates previous UID even if not aborted manually
    assert.equal(check2.isCurrent('user-2'), false);

    // Sign-out cancels active check
    coord.cancelActive();
    assert.equal(check2.signal.aborted, true);
    assert.equal(check2.isCurrent('user-1'), false);
    assert.equal(check2.isCurrent(null), false);

    // Unmount (dispose) cancels active check and prevents any future check from becoming current
    const check3 = coord.begin('user-2');
    assert.equal(check3.isCurrent('user-2'), true);
    coord.dispose();
    assert.equal(check3.signal.aborted, true);
    assert.equal(check3.isCurrent('user-2'), false);

    const afterDispose = coord.begin('user-2');
    assert.equal(afterDispose.signal.aborted, true);
    assert.equal(afterDispose.isCurrent('user-2'), false);
  });

  console.log(`\nALL ${passed} FIRESTORE CONNECTION REGRESSION TESTS PASSED.`);
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
