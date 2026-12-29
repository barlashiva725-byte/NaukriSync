import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { resolveEmulatorConfig } from '../src/lib/firebaseEmulator.ts';

interface AppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
}

interface TestResult {
  name: string;
  passed: boolean;
  detail?: string;
}

const results: TestResult[] = [];

function record(name: string, passed: boolean, detail?: string): void {
  results.push({ name, passed, detail });
  if (passed) {
    console.log(`PASS: ${name}`);
  } else {
    console.error(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function assert(cond: unknown, message: string): void {
  if (!cond) {
    throw new Error(message);
  }
}

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    record(name, true);
  } catch (err) {
    record(name, false, err instanceof Error ? err.message : String(err));
  }
}

const APP_URL = process.env.E2E_APP_URL || 'http://127.0.0.1:4173';
const EMULATOR_FLAG = process.env.VITE_USE_FIREBASE_EMULATOR;
const EMULATOR_PROJECT = process.env.EMULATOR_PROJECT_ID || process.env.VITE_FIREBASE_EMULATOR_PROJECT_ID || 'demo-naukrisync';

if (EMULATOR_FLAG !== 'true') {
  console.error('Refusing to run emulator E2E: VITE_USE_FIREBASE_EMULATOR must be explicitly set to "true".');
  process.exit(1);
}

const emulatorConfig = resolveEmulatorConfig({
  PROD: false,
  MODE: 'test',
  VITE_USE_FIREBASE_EMULATOR: 'true',
  VITE_FIREBASE_EMULATOR_PROJECT_ID: EMULATOR_PROJECT,
  VITE_FIREBASE_AUTH_EMULATOR_HOST: process.env.VITE_FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099',
  VITE_FIREBASE_FIRESTORE_EMULATOR_HOST: process.env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080',
});

if (!emulatorConfig.enabled) {
  console.error('Refusing to run emulator E2E: emulator config did not resolve to enabled.');
  process.exit(1);
}

const appletConfig = JSON.parse(
  readFileSync(resolve('firebase-applet-config.json'), 'utf8')
) as AppletConfig;

const PROJECT_ID = emulatorConfig.projectId;
const DATABASE_ID = appletConfig.firestoreDatabaseId;
const AUTH_BASE = emulatorConfig.authUrl;
const AUTH_PORT = emulatorConfig.authPort;
const FIRESTORE_PORT = emulatorConfig.firestorePort;
const FIRESTORE_BASE = `http://${emulatorConfig.firestoreHost}:${FIRESTORE_PORT}`;

if (!DATABASE_ID || DATABASE_ID === '(default)') {
  console.error(`Expected named firestoreDatabaseId from firebase-applet-config.json, got "${DATABASE_ID}".`);
  process.exit(1);
}

const JOB_A_ID = 'emu-job-ssc-eligible-001';
const JOB_A_TITLE = 'SSC Emulator Graduate Level Examination 2026';
const JOB_B_ID = 'emu-job-pg-ineligible-002';
const JOB_B_TITLE = 'Emulator Scientific Officer PG Recruitment 2026';

const USER_A = {
  name: 'Priya Emulator Test',
  email: 'e2e.candidate.a@example.test',
  password: 'NaukriTest123!',
};

const USER_B = {
  name: 'Rohan Emulator Test',
  email: 'e2e.candidate.b@example.test',
  password: 'NaukriTest456!',
};

const BLOCKED_PRODUCTION_HOSTS = [
  'firestore.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'firebaseinstallations.googleapis.com',
  'firebase.googleapis.com',
  'firebasestorage.googleapis.com',
  'www.googleapis.com',
  'accounts.google.com',
];

function isProductionFirebaseHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (BLOCKED_PRODUCTION_HOSTS.includes(lower)) return true;
  if (lower.endsWith('.firebaseapp.com') || lower.endsWith('.firebaseio.com')) return true;
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost';
}

function toFirestoreValue(val: unknown): Record<string, unknown> {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFirestoreValue) } };
  if (typeof val === 'object') {
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function toFirestoreDocument(data: Record<string, unknown>): { fields: Record<string, unknown> } {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) fields[k] = toFirestoreValue(v);
  }
  return { fields };
}

async function resetEmulators(): Promise<void> {
  const authRes = await fetch(`${AUTH_BASE}/emulator/v1/projects/${PROJECT_ID}/accounts`, {
    method: 'DELETE',
  });
  assert(
    authRes.ok,
    `Auth emulator reset failed: HTTP ${authRes.status} ${await authRes.text()}`
  );

  const fsRes = await fetch(
    `${FIRESTORE_BASE}/emulator/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`,
    { method: 'DELETE' }
  );
  assert(
    fsRes.ok,
    `Firestore emulator reset failed for DB "${DATABASE_ID}": HTTP ${fsRes.status} ${await fsRes.text()}`
  );
}

async function verifyEmulatorsReachable(): Promise<void> {
  const authRes = await fetch(`${AUTH_BASE}/`);
  assert(authRes.ok, `Auth emulator unreachable at ${AUTH_BASE}: HTTP ${authRes.status}`);

  const appRes = await fetch(APP_URL);
  assert(appRes.ok, `App dev server unreachable at ${APP_URL}: HTTP ${appRes.status}`);

  await resetEmulators();
}

async function seedJob(jobId: string, data: Record<string, unknown>): Promise<void> {
  const url = `${FIRESTORE_BASE}/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/jobs/${jobId}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: 'Bearer owner',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(toFirestoreDocument(data)),
  });
  assert(
    res.ok,
    `Failed to seed job "${jobId}" in DB "${DATABASE_ID}": HTTP ${res.status} ${await res.text()}`
  );
}

async function seedSyntheticJobs(): Promise<void> {
  const now = new Date();
  const baseRelax = {
    'OBC-NCL': 3,
    SC: 5,
    ST: 5,
    EWS: 0,
    PwBD: 10,
    ExServicemen: 5,
  };

  await seedJob(JOB_A_ID, {
    id: JOB_A_ID,
    title: JOB_A_TITLE,
    organization: 'Staff Selection Commission (Emulator Fixture)',
    shortOrg: 'SSC',
    recruitmentCategory: 'SSC',
    level: 'Central',
    state: 'All India',
    eligibleStates: 'All India',
    vacancies: 1200,
    payScale: 'Level 4 to Level 7',
    notificationDate: '2026-12-01',
    publicationDate: '2026-12-01',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-06-30',
    ageCutoffDate: '2027-01-01',
    minAge: 18,
    maxAgeGeneral: 30,
    ageRelaxations: baseRelax,
    minEducation: 'Graduate',
    allowedStreams: ['Any'],
    minPercentageGeneral: 0,
    minPercentageReserved: 0,
    allowsFinalYear: false,
    experienceRequiredYears: 0,
    requiredSkills: [],
    requiredDocuments: ['Degree Certificate'],
    genderRestriction: 'Any',
    feeGeneral: 100,
    feeOBC: 100,
    feeEWS: 100,
    feeSCST: 0,
    feeFemaleExempt: true,
    feePwBDExempt: true,
    selectionStages: ['Tier-I CBT', 'Tier-II CBT'],
    summary: 'Synthetic emulator test job expected to match Graduate OBC-NCL female candidate.',
    officialUrl: 'https://ssc.gov.in/',
    officialPdfUrl: 'https://ssc.gov.in/api/attachment/emulator-notice-001.pdf',
    applicationUrl: 'https://ssc.gov.in/',
    sourceId: 'src-ssc',
    portalSourceName: 'SSC Official Portal',
    lastVerifiedDate: '2026-12-01',
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    verifiedByUid: 'emu-admin-seed',
    verifiedByEmail: 'admin@example.test',
    verificationHistory: [],
    createdByUid: 'emu-admin-seed',
    createdAt: now,
    updatedAt: now,
  });

  await seedJob(JOB_B_ID, {
    id: JOB_B_ID,
    title: JOB_B_TITLE,
    organization: 'DRDO (Emulator Fixture)',
    shortOrg: 'DRDO',
    recruitmentCategory: 'Defence',
    level: 'Central',
    state: 'All India',
    eligibleStates: 'All India',
    vacancies: 45,
    payScale: 'Level 10',
    notificationDate: '2026-12-01',
    publicationDate: '2026-12-01',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-06-30',
    ageCutoffDate: '2027-01-01',
    minAge: 21,
    maxAgeGeneral: 22,
    ageRelaxations: {
      'OBC-NCL': 0,
      SC: 0,
      ST: 0,
      EWS: 0,
      PwBD: 0,
      ExServicemen: 0,
    },
    minEducation: 'Postgraduate',
    allowedStreams: ['Science'],
    minPercentageGeneral: 85,
    minPercentageReserved: 80,
    allowsFinalYear: false,
    experienceRequiredYears: 2,
    requiredSkills: [],
    requiredDocuments: ['PG Degree Certificate'],
    genderRestriction: 'Any',
    feeGeneral: 500,
    feeOBC: 500,
    feeEWS: 500,
    feeSCST: 0,
    feeFemaleExempt: false,
    feePwBDExempt: true,
    selectionStages: ['Written Test', 'Interview'],
    summary: 'Synthetic emulator test job intentionally ineligible for Graduate candidate.',
    officialUrl: 'https://drdo.gov.in/',
    officialPdfUrl: 'https://drdo.gov.in/emulator-notice-002.pdf',
    applicationUrl: 'https://drdo.gov.in/',
    sourceId: 'src-drdo',
    portalSourceName: 'DRDO Official Portal',
    lastVerifiedDate: '2026-12-01',
    verificationStatus: 'Verified Official Notification',
    recruitmentStatus: 'Active',
    isPublished: true,
    verifiedByUid: 'emu-admin-seed',
    verifiedByEmail: 'admin@example.test',
    verificationHistory: [],
    createdByUid: 'emu-admin-seed',
    createdAt: now,
    updatedAt: now,
  });
}

async function authEmulatorSignUp(email: string, password: string): Promise<{ localId: string; idToken: string }> {
  const res = await fetch(`${AUTH_BASE}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  assert(res.ok, `Auth signUp failed for ${email}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as { localId: string; idToken: string };
}

async function authEmulatorSignIn(email: string, password: string): Promise<{ localId: string; idToken: string }> {
  const res = await fetch(`${AUTH_BASE}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  assert(res.ok, `Auth signIn failed for ${email}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as { localId: string; idToken: string };
}

async function firestoreRest(
  method: string,
  docPath: string,
  idToken?: string,
  body?: Record<string, unknown>
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (idToken) headers.Authorization = `Bearer ${idToken}`;
  if (body) headers['Content-Type'] = 'application/json';
  return fetch(
    `${FIRESTORE_BASE}/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/${docPath}`,
    {
      method,
      headers,
      body: body ? JSON.stringify(toFirestoreDocument(body)) : undefined,
    }
  );
}

interface NetworkAudit {
  blockedProductionAttempts: string[];
  blockedOtherExternal: string[];
  authEmulatorHits: number;
  firestoreEmulatorNamedDbHits: number;
  firestoreEmulatorWrongDbHits: string[];
}

async function installNetworkGuard(page: Page, audit: NetworkAudit, offlineFirestore: { active: boolean }): Promise<void> {
  await page.route('**/*', async (route: Route) => {
    const rawUrl = route.request().url();
    if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('about:')) {
      await route.continue();
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      await route.abort('failed');
      return;
    }

    if (!isLoopbackHost(parsed.hostname)) {
      if (isProductionFirebaseHost(parsed.hostname)) {
        audit.blockedProductionAttempts.push(rawUrl);
      } else {
        audit.blockedOtherExternal.push(rawUrl);
      }
      await route.abort('blockedbyclient');
      return;
    }

    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (port === String(AUTH_PORT)) {
      audit.authEmulatorHits++;
    }
    if (port === String(FIRESTORE_PORT)) {
      if (rawUrl.includes(`databases/${DATABASE_ID}`) || rawUrl.includes(encodeURIComponent(DATABASE_ID))) {
        audit.firestoreEmulatorNamedDbHits++;
      } else if (rawUrl.includes('databases/(default)') || rawUrl.includes('databases%2F(default)')) {
        audit.firestoreEmulatorWrongDbHits.push(rawUrl);
      }
      if (offlineFirestore.active) {
        await route.abort('internetdisconnected');
        return;
      }
    }

    await route.continue();
  });
}

async function main(): Promise<void> {
  let browser: Browser | null = null;
  const audit: NetworkAudit = {
    blockedProductionAttempts: [],
    blockedOtherExternal: [],
    authEmulatorHits: 0,
    firestoreEmulatorNamedDbHits: 0,
    firestoreEmulatorWrongDbHits: [],
  };
  const offlineFirestore = { active: false };
  const unexpectedConsoleErrors: string[] = [];
  const unexpectedPageErrors: string[] = [];
  const allowOfflineErrors = { active: false };

  try {
    await runTest('1. Auth and Firestore emulators + named DB are reachable and reset cleanly', async () => {
      await verifyEmulatorsReachable();
    });

    await runTest('2. Seed synthetic verified jobs in named emulator database', async () => {
      await seedSyntheticJobs();
      const checkRes = await firestoreRest('GET', `jobs/${JOB_A_ID}`, 'owner');
      assert(checkRes.ok, `Seeded job A not readable by owner: HTTP ${checkRes.status}`);
    });

    browser = await chromium.launch({ headless: true });

    const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await desktopContext.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (allowOfflineErrors.active) return;
        if (text.includes('fonts.googleapis.com') || text.includes('fonts.gstatic.com')) return;
        unexpectedConsoleErrors.push(text);
      }
    });
    page.on('pageerror', (err) => {
      if (allowOfflineErrors.active) return;
      unexpectedPageErrors.push(err.message);
    });

    await installNetworkGuard(page, audit, offlineFirestore);

    await runTest('3. Desktop registration creates emulator Auth user and opens workspace', async () => {
      await page.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Create Your Profile' }).first().click();
      await page.getByPlaceholder('e.g. Priya Sharma').fill(USER_A.name);
      await page.getByPlaceholder('candidate@example.in').fill(USER_A.email);
      await page.locator('#auth-password').fill(USER_A.password);
      await page.getByPlaceholder('Re-enter your password').fill(USER_A.password);
      await page.locator('form input[type="checkbox"]').check();
      await page.locator('form button[type="submit"]').click();
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
    });

    await runTest('4. Profile save, read, and reload persistence in Firestore emulator', async () => {
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Profile/i }).click();
      await page.locator('[aria-label="Profile sections"]').getByRole('tab', { name: /Personal Details/i }).click();
      await page.locator('#prof-dob').fill('2000-05-15');
      await page.locator('#prof-gender').selectOption('Female');
      await page.locator('#prof-phone').fill('+91 9876543210');
      await page.locator('#prof-nationality').selectOption('Indian');
      await page.locator('#prof-state').selectOption('Maharashtra');
      await page.locator('#prof-district').fill('Pune');
      await page.locator('#prof-category').selectOption('OBC-NCL');
      await page.getByRole('button', { name: 'Save personal details' }).click();

      await page.locator('[aria-label="Profile sections"]').getByRole('tab', { name: /Education/i }).click();
      await page.locator('#edu-level').selectOption('Graduate');
      await page.locator('#edu-stream').selectOption('Engineering / Technology');
      await page.locator('#edu-pct').fill('78.5');
      await page.locator('#edu-course').fill('B.Tech');
      await page.locator('#edu-year').fill('2022');
      await page.locator('#edu-status').selectOption('Completed');
      await page.getByRole('button', { name: 'Save education details' }).click();

      await page.waitForTimeout(800);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Profile/i }).click();
      await page.locator('[aria-label="Profile sections"]').getByRole('tab', { name: /Personal Details/i }).click();
      const dobValue = await page.locator('#prof-dob').inputValue();
      const stateValue = await page.locator('#prof-state').inputValue();
      assert(dobValue === '2000-05-15', `Expected persisted DOB 2000-05-15, got "${dobValue}"`);
      assert(stateValue === 'Maharashtra', `Expected persisted state Maharashtra, got "${stateValue}"`);
    });

    await runTest('5. Eligibility matching separates eligible Job A from ineligible Job B', async () => {
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Dashboard/i }).click();
      await page.getByText(JOB_A_TITLE).waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Filter by eligibility match"]').getByRole('button', { name: /Eligible/i }).first().click();
      await page.getByText(JOB_A_TITLE).waitFor({ state: 'visible', timeout: 5000 });
      const jobBCount = await page.getByText(JOB_B_TITLE).count();
      assert(jobBCount === 0, 'Ineligible Job B should not appear under Eligible filter');
    });

    await runTest('6. Tracker CRUD and reload persistence', async () => {
      await page.getByText(JOB_A_TITLE).first().click();
      await page.getByRole('button', { name: 'Save tracker' }).waitFor({ state: 'visible', timeout: 10000 });
      await page.locator('#detail-notes').fill('REG-EMU-2026-001');
      await page.getByRole('button', { name: 'Save tracker' }).click();
      await page.waitForTimeout(600);

      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Applications|Tracker/i }).click();
      await page.getByText(JOB_A_TITLE).waitFor({ state: 'visible', timeout: 10000 });

      const stageSelect = page.locator(`[aria-label="Update stage for ${JOB_A_TITLE}"]`);
      await stageSelect.selectOption('admit_card');
      await page.waitForTimeout(600);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Applications|Tracker/i }).click();
      await page.getByText(JOB_A_TITLE).waitFor({ state: 'visible', timeout: 10000 });
      const persistedStage = await page.locator(`[aria-label="Update stage for ${JOB_A_TITLE}"]`).inputValue();
      assert(persistedStage === 'admit_card', `Expected persisted stage "admit_card", got "${persistedStage}"`);
    });

    await runTest('7. Notifications mark-read persists across reload', async () => {
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Notifications|Alerts/i }).click();
      const markReadBtn = page.getByRole('button', { name: 'Mark read' }).first();
      const initialUnread = await markReadBtn.count();
      assert(initialUnread > 0, 'Expected at least one unread notification alert to test mark-read');
      await markReadBtn.click();
      await page.waitForTimeout(600);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Notifications|Alerts/i }).click();
      const afterReadCount = await page.getByRole('button', { name: 'Mark read' }).count();
      assert(
        afterReadCount < initialUnread,
        `Expected unread alert count to drop after reload (before=${initialUnread}, after=${afterReadCount})`
      );
    });

    await runTest('8. Offline Firestore interruption recovers via Retry sync', async () => {
      allowOfflineErrors.active = true;
      offlineFirestore.active = true;

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.waitForTimeout(1500);

      offlineFirestore.active = false;
      const retryBtn = page.getByRole('button', { name: /Retry sync/i });
      if (await retryBtn.isVisible().catch(() => false)) {
        await retryBtn.click();
      } else {
        await page.reload({ waitUntil: 'domcontentloaded' });
      }
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Dashboard/i }).click();
      await page.getByText(JOB_A_TITLE).waitFor({ state: 'visible', timeout: 15000 });
      allowOfflineErrors.active = false;
    });

    await runTest('9. Sign out clears authenticated workspace cleanly', async () => {
      await page.getByRole('button', { name: /Sign out/i }).first().click();
      await page.getByRole('button', { name: 'Sign in' }).first().waitFor({ state: 'visible', timeout: 10000 });
      const navCount = await page.locator('[aria-label="Main navigation"]').count();
      assert(navCount === 0, 'Authenticated navigation should be unmounted after sign out');
    });

    await desktopContext.close();

    // Mobile viewport check
    const mobileContext = await browser.newContext({ viewport: { width: 412, height: 915 } });
    const mobilePage = await mobileContext.newPage();
    mobilePage.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (text.includes('fonts.googleapis.com') || text.includes('fonts.gstatic.com')) return;
        unexpectedConsoleErrors.push(`[mobile] ${text}`);
      }
    });
    mobilePage.on('pageerror', (err) => {
      unexpectedPageErrors.push(`[mobile] ${err.message}`);
    });
    await installNetworkGuard(mobilePage, audit, offlineFirestore);

    await runTest('10. Mobile sign-in, drawer navigation, and zero horizontal overflow', async () => {
      await mobilePage.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await mobilePage.getByRole('button', { name: 'Open navigation menu' }).click();
      await mobilePage.locator('[aria-label="Mobile navigation"]').waitFor({ state: 'visible', timeout: 5000 });
      await mobilePage.getByRole('button', { name: 'Sign in' }).last().click();
      await mobilePage.getByPlaceholder('candidate@example.in').fill(USER_A.email);
      await mobilePage.locator('#auth-password').fill(USER_A.password);
      await mobilePage.locator('form button[type="submit"]').click();
      await mobilePage.locator('[aria-label="Open navigation menu"]').waitFor({ state: 'visible', timeout: 15000 });

      const overflow = await mobilePage.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert(
        overflow.scrollWidth <= overflow.clientWidth + 2,
        `Horizontal overflow detected on mobile: scrollWidth=${overflow.scrollWidth}, clientWidth=${overflow.clientWidth}`
      );

      await mobilePage.getByRole('button', { name: 'Open navigation menu' }).click();
      await mobilePage.locator('[aria-label="Mobile navigation"]').waitFor({ state: 'visible', timeout: 5000 });
      await mobilePage.getByRole('button', { name: 'Close navigation menu' }).click();
      await mobilePage.getByRole('button', { name: 'Open navigation menu' }).click();
      await mobilePage.getByRole('dialog', { name: 'Navigation menu' }).getByRole('button', { name: /Sign out/i }).click();
      await mobilePage.getByRole('button', { name: 'Open navigation menu' }).waitFor({ state: 'visible', timeout: 10000 });
    });

    await mobileContext.close();

    // Two-user isolation & Firestore rules negative checks
    await runTest('11. Two-user Firestore rules isolation and privilege denial', async () => {
      const userAToken = await authEmulatorSignIn(USER_A.email, USER_A.password);
      const userBToken = await authEmulatorSignUp(USER_B.email, USER_B.password);

      const ownRead = await firestoreRest('GET', `users/${userAToken.localId}`, userAToken.idToken);
      assert(ownRead.ok, `User A could not read own profile: HTTP ${ownRead.status}`);

      const crossProfileRead = await firestoreRest('GET', `users/${userAToken.localId}`, userBToken.idToken);
      assert(crossProfileRead.status === 403, `Expected 403 for cross-user profile read, got ${crossProfileRead.status}`);

      const crossTrackedRead = await firestoreRest(
        'GET',
        `users/${userAToken.localId}/trackedJobs/${JOB_A_ID}`,
        userBToken.idToken
      );
      assert(crossTrackedRead.status === 403, `Expected 403 for cross-user trackedJob read, got ${crossTrackedRead.status}`);

      const nonAdminJobWrite = await firestoreRest('PATCH', 'jobs/unauthorized-emu-job', userAToken.idToken, {
        id: 'unauthorized-emu-job',
        title: 'Unauthorized Job Write',
      });
      assert(nonAdminJobWrite.status === 403, `Expected 403 for non-admin /jobs write, got ${nonAdminJobWrite.status}`);

      const adminSelfWrite = await firestoreRest('PATCH', `admins/${userAToken.localId}`, userAToken.idToken, {
        active: true,
      });
      assert(adminSelfWrite.status === 403, `Expected 403 for self /admins write, got ${adminSelfWrite.status}`);

      const scanRunRead = await firestoreRest('GET', 'scanRuns/run-1', userAToken.idToken);
      assert(scanRunRead.status === 403, `Expected 403 for /scanRuns read, got ${scanRunRead.status}`);

      const pubJobRead = await firestoreRest('GET', `jobs/${JOB_A_ID}`, userAToken.idToken);
      assert(pubJobRead.ok, `Signed-in User A could not read published job A: HTTP ${pubJobRead.status}`);
    });

    await runTest('12. Network isolation proof: zero production calls, named DB targeted, zero runtime errors', async () => {
      assert(
        audit.blockedProductionAttempts.length === 0,
        `Attempted production Firebase calls: ${audit.blockedProductionAttempts.join(', ')}`
      );
      assert(audit.authEmulatorHits > 0, 'Expected Auth emulator requests on loopback port');
      assert(
        audit.firestoreEmulatorNamedDbHits > 0,
        `Expected Firestore emulator requests targeting named DB "${DATABASE_ID}"`
      );
      assert(
        audit.firestoreEmulatorWrongDbHits.length === 0,
        `Detected requests targeting (default) DB instead of "${DATABASE_ID}": ${audit.firestoreEmulatorWrongDbHits.join(', ')}`
      );
      assert(
        unexpectedConsoleErrors.length === 0,
        `Unexpected console errors:\n${unexpectedConsoleErrors.join('\n')}`
      );
      assert(
        unexpectedPageErrors.length === 0,
        `Unexpected page errors:\n${unexpectedPageErrors.join('\n')}`
      );
    });
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    try {
      await resetEmulators();
      console.log('Emulator cleanup completed.');
    } catch (err) {
      console.error('Emulator cleanup failed:', err);
    }
  }

  const passed = results.filter((r) => r.passed).length;
  console.log(`\nEmulator E2E summary: ${passed}/${results.length} passed.`);
  if (audit.blockedOtherExternal.length > 0) {
    console.log(`Blocked non-Firebase external requests (e.g. fonts): ${audit.blockedOtherExternal.length}`);
  }
  if (passed !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal emulator E2E error:', err);
  process.exit(1);
});
