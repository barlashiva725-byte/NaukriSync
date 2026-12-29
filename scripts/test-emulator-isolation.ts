import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_AUTH_EMULATOR_HOST,
  DEFAULT_EMULATOR_PROJECT_ID,
  DEFAULT_FIRESTORE_EMULATOR_HOST,
  resolveEmulatorConfig,
} from '../src/lib/firebaseEmulator.ts';

interface TestResult {
  name: string;
  passed: boolean;
  detail?: string;
}

const results: TestResult[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    results.push({ name, passed: true });
  } catch (err) {
    results.push({
      name,
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) {
    throw new Error(message);
  }
}

function assertThrows(fn: () => unknown, pattern: RegExp, message: string): void {
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    const text = err instanceof Error ? err.message : String(err);
    assert(pattern.test(text), `${message} (unexpected error: ${text})`);
  }
  assert(threw, `${message} (expected throw, did not throw)`);
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      out.push(...collectFiles(fullPath));
    } else if (/\.(js|mjs|cjs|html|css)$/i.test(entry)) {
      out.push(fullPath);
    }
  }
  return out;
}

function runUnitTests(): void {
  check('1. PROD=true disables emulator even when flag is true', () => {
    const cfg = resolveEmulatorConfig({
      PROD: true,
      MODE: 'development',
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_FIREBASE_EMULATOR_PROJECT_ID: 'demo-naukrisync',
      VITE_FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      VITE_FIREBASE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    });
    assert(cfg.enabled === false, 'Expected emulator to be disabled when PROD=true');
    assert(cfg.reason === 'production-build', `Unexpected reason: ${cfg.reason}`);
  });

  check('2. MODE=production and MODE=staging disable emulator even when flag is true', () => {
    for (const mode of ['production', 'staging', 'preview', '']) {
      const cfg = resolveEmulatorConfig({
        PROD: false,
        MODE: mode,
        VITE_USE_FIREBASE_EMULATOR: 'true',
      });
      if (cfg.enabled) {
        throw new Error(`Expected disabled for MODE="${mode}"`);
      }
      assert(cfg.reason === 'disallowed-mode', `Unexpected reason for MODE="${mode}": ${cfg.reason}`);
    }
  });

  check('3. development and test modes disable emulator unless flag is exact "true"', () => {
    for (const flag of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
      const cfg = resolveEmulatorConfig({
        PROD: false,
        MODE: 'test',
        VITE_USE_FIREBASE_EMULATOR: flag,
      });
      if (cfg.enabled) {
        throw new Error(`Expected disabled for flag="${String(flag)}"`);
      }
      assert(cfg.reason === 'flag-disabled', `Unexpected reason: ${cfg.reason}`);
    }
  });

  check('4. test mode with flag=true resolves safe defaults (demo-naukrisync loopback)', () => {
    const cfg = resolveEmulatorConfig({
      PROD: false,
      MODE: 'test',
      VITE_USE_FIREBASE_EMULATOR: 'true',
    });
    if (!cfg.enabled) {
      throw new Error('Expected enabled');
    }
    assert(cfg.projectId === DEFAULT_EMULATOR_PROJECT_ID, `Unexpected projectId: ${cfg.projectId}`);
    assert(cfg.authUrl === `http://${DEFAULT_AUTH_EMULATOR_HOST}`, `Unexpected authUrl: ${cfg.authUrl}`);
    const [fsHost, fsPort] = DEFAULT_FIRESTORE_EMULATOR_HOST.split(':');
    assert(cfg.firestoreHost === fsHost && cfg.firestorePort === Number(fsPort), 'Unexpected firestore endpoint');
  });

  check('5. development mode accepts localhost loopback endpoints and demo- prefix', () => {
    const cfg = resolveEmulatorConfig({
      PROD: false,
      MODE: 'development',
      VITE_USE_FIREBASE_EMULATOR: 'true',
      VITE_FIREBASE_EMULATOR_PROJECT_ID: 'demo-ci-suite-1',
      VITE_FIREBASE_AUTH_EMULATOR_HOST: 'http://localhost:9199',
      VITE_FIREBASE_FIRESTORE_EMULATOR_HOST: 'localhost:8180',
    });
    if (!cfg.enabled) {
      throw new Error('Expected enabled');
    }
    assert(cfg.projectId === 'demo-ci-suite-1', 'Unexpected projectId');
    assert(cfg.authHost === 'localhost' && cfg.authPort === 9199 && cfg.authUrl === 'http://localhost:9199', 'Unexpected auth endpoint');
    assert(cfg.firestoreHost === 'localhost' && cfg.firestorePort === 8180, 'Unexpected firestore endpoint');
  });

  check('6. non-demo project IDs (including production projectId) fail closed', () => {
    for (const badId of ['smooth-streamer-2c43l', 'naukrisync-prod', 'demo', 'demo_invalid', 'DEMO-UPPER']) {
      assertThrows(
        () =>
          resolveEmulatorConfig({
            PROD: false,
            MODE: 'test',
            VITE_USE_FIREBASE_EMULATOR: 'true',
            VITE_FIREBASE_EMULATOR_PROJECT_ID: badId,
          }),
        /EMULATOR_CONFIG_INVALID/,
        `Should reject projectId "${badId}"`
      );
    }
  });

  check('7. non-loopback hosts, https, credentials, paths, and invalid ports fail closed', () => {
    const badEndpoints = [
      'example.com:9099',
      '0.0.0.0:8080',
      '192.168.1.10:8080',
      '10.0.0.1:9099',
      'https://127.0.0.1:9099',
      'http://user:pass@127.0.0.1:9099',
      'http://127.0.0.1:9099/extra',
      'http://127.0.0.1:9099?foo=bar',
      '127.0.0.1',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:abc',
    ];
    for (const bad of badEndpoints) {
      assertThrows(
        () =>
          resolveEmulatorConfig({
            PROD: false,
            MODE: 'test',
            VITE_USE_FIREBASE_EMULATOR: 'true',
            VITE_FIREBASE_AUTH_EMULATOR_HOST: bad,
          }),
        /EMULATOR_CONFIG_INVALID/,
        `Should reject auth host "${bad}"`
      );
      assertThrows(
        () =>
          resolveEmulatorConfig({
            PROD: false,
            MODE: 'test',
            VITE_USE_FIREBASE_EMULATOR: 'true',
            VITE_FIREBASE_FIRESTORE_EMULATOR_HOST: bad,
          }),
        /EMULATOR_CONFIG_INVALID/,
        `Should reject firestore host "${bad}"`
      );
    }
  });

  check('8. src/lib/firebase.ts guards emulators with !PROD, dev/test mode, single-connect, and preserves named DB', () => {
    const source = readFileSync(resolve('src/lib/firebase.ts'), 'utf8');
    assert(source.includes('!import.meta.env.PROD'), 'Missing !import.meta.env.PROD guard');
    assert(
      source.includes("import.meta.env.MODE === 'development' || import.meta.env.MODE === 'test'"),
      'Missing dev/test MODE guard'
    );
    assert(
      source.includes("import.meta.env.VITE_USE_FIREBASE_EMULATOR === 'true'"),
      'Missing explicit VITE_USE_FIREBASE_EMULATOR === "true" guard'
    );
    assert(
      source.includes("Symbol.for('naukrisync.firebase.emulators.connected')"),
      'Missing single-connect Symbol guard'
    );
    assert(
      source.includes('firebaseConfig.firestoreDatabaseId'),
      'Missing named firestoreDatabaseId preservation'
    );
    assert(
      source.includes("apiKey: 'demo-api-key'"),
      'Missing placeholder demo apiKey in emulator mode'
    );
  });
}

function runDistCheck(): void {
  const distDir = resolve('dist');
  const forbidden = [
    'connectAuthEmulator',
    'demo-api-key',
    'demo-naukrisync',
    '127.0.0.1:9099',
    '127.0.0.1:8080',
    'EMULATOR_CONFIG_INVALID',
    'VITE_USE_FIREBASE_EMULATOR',
    'naukrisync.firebase.emulators.connected',
    'firebaseEmulator',
  ];

  // Firebase Firestore SDK bundles this internal warning message literal even when
  // app-level connectFirestoreEmulator calls are dead-code eliminated by Vite.
  const sdkWarningLiteral =
    'Host has been set in both settings() and connectFirestoreEmulator(), emulator host will be used.';

  check('9. production dist/ contains zero emulator code or endpoints', () => {
    const files = collectFiles(distDir);
    assert(files.length > 0, `No built assets found in ${distDir}`);
    const hits: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const needle of forbidden) {
        if (content.includes(needle)) {
          hits.push(`${file}: matched "${needle}"`);
        }
      }
      const stripped = content.replaceAll(sdkWarningLiteral, '');
      if (stripped.includes('connectFirestoreEmulator')) {
        hits.push(`${file}: matched unexpected "connectFirestoreEmulator" outside SDK warning literal`);
      }
    }
    assert(hits.length === 0, `Found emulator artifacts in dist/:\n${hits.join('\n')}`);
  });
}

const checkDist = process.argv.includes('--check-dist');
runUnitTests();
if (checkDist) {
  runDistCheck();
}

let passedCount = 0;
for (const r of results) {
  if (r.passed) {
    passedCount++;
    console.log(`PASS: ${r.name}`);
  } else {
    console.error(`FAIL: ${r.name}\n  ${r.detail}`);
  }
}

console.log(`\nEmulator isolation checks: ${passedCount}/${results.length} passed.`);
if (passedCount !== results.length) {
  process.exit(1);
}
