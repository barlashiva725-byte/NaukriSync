import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import {
  DEFAULT_EMULATOR_PROJECT_ID,
  resolveEmulatorConfig,
} from '../src/lib/firebaseEmulator.ts';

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
const PREFLIGHT_ONLY = process.argv.includes('--preflight-only');

function record(name: string, passed: boolean, detail?: string): void {
  results.push({ name, passed, detail });
  if (passed) {
    console.log(`PASS: ${name}`);
  } else {
    console.error(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function assert(cond: unknown, message: string): asserts cond {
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

const REQUIRED_PROJECT_ID = DEFAULT_EMULATOR_PROJECT_ID; // 'demo-naukrisync'
const APP_URL = process.env.E2E_APP_URL || 'http://127.0.0.1:4173';
const EMULATOR_FLAG = process.env.VITE_USE_FIREBASE_EMULATOR;
const RAW_EMULATOR_PROJECT =
  process.env.EMULATOR_PROJECT_ID ??
  process.env.VITE_FIREBASE_EMULATOR_PROJECT_ID ??
  REQUIRED_PROJECT_ID;

if (EMULATOR_FLAG !== 'true') {
  console.error(
    'Refusing to run emulator E2E: VITE_USE_FIREBASE_EMULATOR must be explicitly set to "true".'
  );
  process.exit(1);
}

if (RAW_EMULATOR_PROJECT.trim() !== REQUIRED_PROJECT_ID) {
  console.error(
    `Refusing to run emulator E2E: project ID must be exact "${REQUIRED_PROJECT_ID}", got "${RAW_EMULATOR_PROJECT}".`
  );
  process.exit(1);
}

if (
  process.env.VITE_FIREBASE_EMULATOR_PROJECT_ID !== undefined &&
  process.env.VITE_FIREBASE_EMULATOR_PROJECT_ID.trim() !== REQUIRED_PROJECT_ID
) {
  console.error(
    `Refusing to run emulator E2E: VITE_FIREBASE_EMULATOR_PROJECT_ID must be exact "${REQUIRED_PROJECT_ID}", got "${process.env.VITE_FIREBASE_EMULATOR_PROJECT_ID}".`
  );
  process.exit(1);
}

const emulatorConfig = resolveEmulatorConfig({
  PROD: false,
  MODE: 'test',
  VITE_USE_FIREBASE_EMULATOR: 'true',
  VITE_FIREBASE_EMULATOR_PROJECT_ID: REQUIRED_PROJECT_ID,
  VITE_FIREBASE_AUTH_EMULATOR_HOST:
    process.env.VITE_FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099',
  VITE_FIREBASE_FIRESTORE_EMULATOR_HOST:
    process.env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080',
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
  console.error(
    `Expected named firestoreDatabaseId from firebase-applet-config.json, got "${DATABASE_ID}".`
  );
  process.exit(1);
}

const JOB_A_ID = 'emu-job-ssc-eligible-001';
const JOB_A_TITLE = 'SSC Emulator Graduate Level Examination 2026';
const JOB_B_ID = 'emu-job-pg-ineligible-002';
const JOB_B_TITLE = 'Emulator Scientific Officer PG Recruitment 2026';
const JOB_DRAFT_ID = 'emu-job-draft-unpublished-003';
const PREFLIGHT_DOC_ID = 'emu-preflight-sentinel';
const TRACKED_NOTES = 'REG-EMU-2026-001';
const SEC_TRACKED_ID = 'emu-sec-tracked-001';
const SEC_NOTIF_ID = 'portal-scheduler-roadmap';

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

function buildValidJobPayload(
  jobId: string,
  overrides: Record<string, unknown>
): Record<string, unknown> {
  const now = new Date();
  return {
    id: jobId,
    title: 'Emulator Default Job Notification 2026',
    organization: 'Staff Selection Commission (Emulator Fixture)',
    shortOrg: 'SSC',
    recruitmentCategory: 'SSC',
    level: 'Central',
    state: 'All India',
    eligibleStates: 'All India',
    vacancies: 100,
    payScale: 'Level 4 to Level 7',
    notificationDate: '2026-12-01',
    publicationDate: '2026-12-01',
    applicationStartDate: '2026-12-01',
    applicationEndDate: '2027-06-30',
    ageCutoffDate: '2027-01-01',
    minAge: 18,
    maxAgeGeneral: 30,
    ageRelaxations: {
      'OBC-NCL': 3,
      SC: 5,
      ST: 5,
      EWS: 0,
      PwBD: 10,
      ExServicemen: 5,
    },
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
    selectionStages: ['Tier-I CBT'],
    summary: 'Synthetic emulator fixture record.',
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
    ...overrides,
  };
}

async function resetEmulators(): Promise<void> {
  const authRes = await fetch(`${AUTH_BASE}/emulator/v1/projects/${PROJECT_ID}/accounts`, {
    method: 'DELETE',
  });
  if (!authRes.ok) {
    assert(false, `Auth emulator reset failed: HTTP ${authRes.status} ${await authRes.text()}`);
  }

  const fsRes = await fetch(
    `${FIRESTORE_BASE}/emulator/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`,
    { method: 'DELETE' }
  );
  if (!fsRes.ok) {
    assert(
      false,
      `Firestore emulator reset failed for DB "${DATABASE_ID}": HTTP ${fsRes.status} ${await fsRes.text()}`
    );
  }
}

async function firestoreRest(
  method: string,
  docPath: string,
  idToken?: string,
  body?: Record<string, unknown>,
  databaseId: string = DATABASE_ID
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (idToken) headers.Authorization = `Bearer ${idToken}`;
  if (body) headers['Content-Type'] = 'application/json';
  return fetch(
    `${FIRESTORE_BASE}/v1/projects/${PROJECT_ID}/databases/${databaseId}/documents/${docPath}`,
    {
      method,
      headers,
      body: body ? JSON.stringify(toFirestoreDocument(body)) : undefined,
    }
  );
}

async function runNamedDatabasePreflight(): Promise<void> {
  const authRes = await fetch(`${AUTH_BASE}/`);
  assert(authRes.ok, `Auth emulator unreachable at ${AUTH_BASE}: HTTP ${authRes.status}`);

  // 1. Reset named database and confirm REST endpoint succeeds
  await resetEmulators();

  // 2. Write sentinel directly to the configured named database
  const marker = `named-db-check-${Date.now()}`;
  const writeRes = await firestoreRest(
    'PATCH',
    `jobs/${PREFLIGHT_DOC_ID}`,
    'owner',
    buildValidJobPayload(PREFLIGHT_DOC_ID, {
      title: marker,
      isPublished: false,
      verificationStatus: 'Pending Verification',
      officialPdfUrl: '',
      lastVerifiedDate: '',
      verifiedByUid: '',
    }),
    DATABASE_ID
  );
  if (!writeRes.ok) {
    assert(
      false,
      `Preflight write to named DB "${DATABASE_ID}" failed: HTTP ${writeRes.status} ${await writeRes.text()}`
    );
  }

  // 3. Read sentinel back from the exact named database
  const readNamedRes = await firestoreRest(
    'GET',
    `jobs/${PREFLIGHT_DOC_ID}`,
    'owner',
    undefined,
    DATABASE_ID
  );
  assert(
    readNamedRes.ok,
    `Preflight read from named DB "${DATABASE_ID}" failed: HTTP ${readNamedRes.status}`
  );
  const readNamedJson = (await readNamedRes.json()) as {
    fields?: { title?: { stringValue?: string } };
  };
  assert(
    readNamedJson.fields?.title?.stringValue === marker,
    `Preflight sentinel mismatch in named DB "${DATABASE_ID}"`
  );

  // 4. Confirm sentinel did NOT silently land in (default) database
  const readDefaultRes = await firestoreRest(
    'GET',
    `jobs/${PREFLIGHT_DOC_ID}`,
    'owner',
    undefined,
    '(default)'
  );
  assert(
    readDefaultRes.status === 404,
    `Named DB isolation violated: expected 404 in "(default)" database, got HTTP ${readDefaultRes.status}`
  );

  // 5. Reset named DB and verify sentinel is actually cleared from that named DB
  await resetEmulators();
  const afterResetRes = await firestoreRest(
    'GET',
    `jobs/${PREFLIGHT_DOC_ID}`,
    'owner',
    undefined,
    DATABASE_ID
  );
  assert(
    afterResetRes.status === 404,
    `Preflight reset did not clear sentinel from named DB "${DATABASE_ID}": got HTTP ${afterResetRes.status}`
  );
}

async function seedJob(jobId: string, data: Record<string, unknown>): Promise<void> {
  const res = await firestoreRest('PATCH', `jobs/${jobId}`, 'owner', data, DATABASE_ID);
  if (!res.ok) {
    assert(
      false,
      `Failed to seed job "${jobId}" in DB "${DATABASE_ID}": HTTP ${res.status} ${await res.text()}`
    );
  }
}

async function seedSyntheticJobs(): Promise<void> {
  await seedJob(
    JOB_A_ID,
    buildValidJobPayload(JOB_A_ID, {
      title: JOB_A_TITLE,
      vacancies: 1200,
      summary: 'Synthetic emulator test job expected to match Graduate OBC-NCL female candidate.',
    })
  );

  await seedJob(
    JOB_B_ID,
    buildValidJobPayload(JOB_B_ID, {
      title: JOB_B_TITLE,
      organization: 'DRDO (Emulator Fixture)',
      shortOrg: 'DRDO',
      recruitmentCategory: 'Defence',
      vacancies: 45,
      payScale: 'Level 10',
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
      experienceRequiredYears: 2,
      requiredDocuments: ['PG Degree Certificate'],
      feeGeneral: 500,
      feeOBC: 500,
      feeEWS: 500,
      feeFemaleExempt: false,
      selectionStages: ['Written Test', 'Interview'],
      summary: 'Synthetic emulator test job intentionally ineligible for Graduate candidate.',
      officialUrl: 'https://drdo.gov.in/',
      officialPdfUrl: 'https://drdo.gov.in/emulator-notice-002.pdf',
      applicationUrl: 'https://drdo.gov.in/',
      sourceId: 'src-drdo',
      portalSourceName: 'DRDO Official Portal',
    })
  );

  await seedJob(
    JOB_DRAFT_ID,
    buildValidJobPayload(JOB_DRAFT_ID, {
      title: 'Unpublished Draft Job For Security Rule Test',
      isPublished: false,
      verificationStatus: 'Pending Verification',
      officialPdfUrl: '',
      lastVerifiedDate: '',
      verifiedByUid: '',
    })
  );
}

async function authEmulatorSignUp(
  email: string,
  password: string
): Promise<{ localId: string; idToken: string }> {
  const res = await fetch(
    `${AUTH_BASE}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  if (!res.ok) {
    assert(false, `Auth signUp failed for ${email}: HTTP ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as { localId: string; idToken: string };
}

async function authEmulatorSignIn(
  email: string,
  password: string
): Promise<{ localId: string; idToken: string }> {
  const res = await fetch(
    `${AUTH_BASE}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  if (!res.ok) {
    assert(false, `Auth signIn failed for ${email}: HTTP ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as { localId: string; idToken: string };
}

interface NetworkAudit {
  blockedProductionAttempts: string[];
  blockedOtherExternal: string[];
  authEmulatorHits: number;
  firestoreEmulatorNamedDbHits: number;
  firestoreEmulatorWrongDbHits: string[];
}

async function installNetworkGuard(
  page: Page,
  audit: NetworkAudit,
  offlineFirestore: { active: boolean }
): Promise<void> {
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
      if (
        rawUrl.includes(`databases/${DATABASE_ID}`) ||
        rawUrl.includes(encodeURIComponent(DATABASE_ID))
      ) {
        audit.firestoreEmulatorNamedDbHits++;
      } else if (
        rawUrl.includes('databases/(default)') ||
        rawUrl.includes('databases%2F(default)')
      ) {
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

async function assertNoHorizontalOverflow(page: Page, viewName: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert(
    overflow.scrollWidth <= overflow.clientWidth + 2,
    `Horizontal overflow detected on mobile ${viewName}: scrollWidth=${overflow.scrollWidth}, clientWidth=${overflow.clientWidth}`
  );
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
    await runTest(
      '1. Named DB preflight: write, read, (default) isolation, and reset target configured database',
      async () => {
        await runNamedDatabasePreflight();
      }
    );

    if (PREFLIGHT_ONLY) {
      const preflightFailed = results.some((r) => !r.passed);
      if (preflightFailed) {
        process.exitCode = 1;
      }
      return;
    }

    // Abort full suite immediately if named-DB preflight failed
    if (results.some((r) => !r.passed)) {
      throw new Error('Named database preflight failed; aborting authenticated E2E suite.');
    }

    await runTest('2. App dev server reachable and synthetic jobs seeded in named DB', async () => {
      const appRes = await fetch(APP_URL);
      assert(appRes.ok, `App dev server unreachable at ${APP_URL}: HTTP ${appRes.status}`);

      await seedSyntheticJobs();
      const checkRes = await firestoreRest('GET', `jobs/${JOB_A_ID}`, 'owner', undefined, DATABASE_ID);
      assert(checkRes.ok, `Seeded job A not readable by owner in "${DATABASE_ID}": HTTP ${checkRes.status}`);
    });

    browser = await chromium.launch({ headless: true });

    const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await desktopContext.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (allowOfflineErrors.active) return;
        if (text.includes('fonts.googleapis.com') || text.includes('fonts.gstatic.com')) return;
        if (text.includes('ERR_BLOCKED_BY_CLIENT')) return;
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
      await page.getByText('Personal details saved to Cloud Firestore.').waitFor({ state: 'visible', timeout: 10000 });

      await page.locator('[aria-label="Profile sections"]').getByRole('tab', { name: /Education/i }).click();
      await page.locator('#edu-level').selectOption('Graduate');
      await page.locator('#edu-stream').selectOption('Engineering');
      await page.locator('#edu-pct').fill('78.5');
      await page.locator('#edu-course').fill('B.Tech');
      await page.locator('#edu-year').fill('2022');
      await page.locator('#edu-status').selectOption('Completed');
      await page.getByRole('button', { name: 'Save education details' }).click();
      await page.getByText('Education details saved to Cloud Firestore.').waitFor({ state: 'visible', timeout: 10000 });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Profile/i }).click();
      await page.locator('[aria-label="Profile sections"]').getByRole('tab', { name: /Personal Details/i }).click();
      assert((await page.locator('#prof-dob').inputValue()) === '2000-05-15', 'DOB did not persist across reload');
      assert((await page.locator('#prof-state').inputValue()) === 'Maharashtra', 'State did not persist across reload');

      await page.locator('[aria-label="Profile sections"]').getByRole('tab', { name: /Education/i }).click();
      assert((await page.locator('#edu-level').inputValue()) === 'Graduate', 'Education level did not persist');
      assert((await page.locator('#edu-pct').inputValue()) === '78.5', 'Percentage did not persist');
    });

    await runTest('5. Eligibility matching separates eligible Job A from ineligible Job B', async () => {
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Dashboard/i }).click();
      await page.getByText(JOB_A_TITLE).first().waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Filter by eligibility match"]').getByRole('button', { name: /^Eligible$/i }).click();
      await page.getByText(JOB_A_TITLE).first().waitFor({ state: 'visible', timeout: 5000 });
      const jobBCount = await page.locator('table').getByText(JOB_B_TITLE).count();
      assert(jobBCount === 0, 'Ineligible Job B should not appear under Eligible filter');
    });

    await runTest('6. Tracker create, stage update, notes reload persistence, and remove', async () => {
      await page.getByText(JOB_A_TITLE).first().click();
      await page.locator('#detail-stage').waitFor({ state: 'visible', timeout: 10000 });

      // Explicitly select a valid non-"none" stage so TrackerView lists the job
      await page.locator('#detail-stage').selectOption('applied');
      await page.locator('#detail-sub-date').fill('2026-12-20');
      await page.locator('#detail-notes').fill(TRACKED_NOTES);
      await page.getByRole('button', { name: 'Save tracker' }).click();
      await page.getByText('Application tracking updated.').waitFor({ state: 'visible', timeout: 10000 });

      // Verify Job A, stage, and notes appear in TrackerView
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /My Applications/i }).click();
      await page.getByText(JOB_A_TITLE).first().waitFor({ state: 'visible', timeout: 10000 });
      const stageSelect = page.locator(`[aria-label="Update stage for ${JOB_A_TITLE}"]`);
      assert((await stageSelect.inputValue()) === 'applied', 'Expected initial tracked stage "applied"');
      await page.getByText(TRACKED_NOTES).waitFor({ state: 'visible', timeout: 5000 });

      // Reload and confirm initial stage + notes persisted
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /My Applications/i }).click();
      await page.getByText(JOB_A_TITLE).first().waitFor({ state: 'visible', timeout: 10000 });
      assert(
        (await page.locator(`[aria-label="Update stage for ${JOB_A_TITLE}"]`).inputValue()) === 'applied',
        'Tracked stage "applied" did not persist across reload'
      );
      await page.getByText(TRACKED_NOTES).waitFor({ state: 'visible', timeout: 5000 });

      // Update stage to admit_card and verify reload persistence with notes preserved
      await page.locator(`[aria-label="Update stage for ${JOB_A_TITLE}"]`).selectOption('admit_card');
      await page.getByText('Application tracking updated.').waitFor({ state: 'visible', timeout: 10000 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /My Applications/i }).click();
      await page.getByText(JOB_A_TITLE).first().waitFor({ state: 'visible', timeout: 10000 });
      assert(
        (await page.locator(`[aria-label="Update stage for ${JOB_A_TITLE}"]`).inputValue()) === 'admit_card',
        'Updated stage "admit_card" did not persist across reload'
      );
      await page.getByText(TRACKED_NOTES).waitFor({ state: 'visible', timeout: 5000 });

      // Remove tracked job and verify it disappears (including after reload)
      await page.locator(`[aria-label="Remove ${JOB_A_TITLE} from tracker"]`).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
      await page.getByText(JOB_A_TITLE).first().waitFor({ state: 'hidden', timeout: 10000 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /My Applications/i }).click();
      assert((await page.getByText(JOB_A_TITLE).count()) === 0, 'Removed tracked job reappeared after reload');
    });

    await runTest('7. Notifications mark-read decrements unread count by exactly 1 and persists target read state', async () => {
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Notifications/i }).click();
      await page.getByRole('heading', { name: /Notifications & Updates/i }).waitFor({ state: 'visible', timeout: 10000 });

      const allMarkReadButtons = page.getByRole('button', { name: 'Mark read' });
      const initialUnread = await allMarkReadButtons.count();
      assert(initialUnread > 0, 'Expected at least one unread notification alert to test mark-read');

      // Capture the exact heading of the first unread alert before clicking Mark read
      const targetAlertHeading = (
        await allMarkReadButtons.first().locator('xpath=ancestor::div[2]//h2').innerText()
      ).trim();
      assert(targetAlertHeading.length > 0, 'Could not read target unread notification heading');

      await allMarkReadButtons.first().click();
      await page
        .getByText(`${initialUnread - 1} unread alert${initialUnread - 1 === 1 ? '' : 's'}`, { exact: false })
        .waitFor({ state: 'visible', timeout: 10000 });

      // Reload and confirm exact decrement of 1 and that the selected alert stayed read
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });
      await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Notifications/i }).click();
      await page.getByRole('heading', { name: /Notifications & Updates/i }).waitFor({ state: 'visible', timeout: 10000 });

      const afterReadCount = await page.getByRole('button', { name: 'Mark read' }).count();
      assert(
        afterReadCount === initialUnread - 1,
        `Expected unread count to decrease by exactly 1 (before=${initialUnread}, expected=${initialUnread - 1}, after=${afterReadCount})`
      );

      const targetHeadingEl = page.locator('h2', { hasText: targetAlertHeading }).first();
      await targetHeadingEl.waitFor({ state: 'visible', timeout: 5000 });
      const targetRow = targetHeadingEl.locator('xpath=ancestor::div[2]');
      assert(
        (await targetRow.getByRole('button', { name: 'Mark read' }).count()) === 0,
        `Target notification "${targetAlertHeading}" reverted to unread after reload`
      );
      assert(
        (await targetRow.getByText('Unread', { exact: true }).count()) === 0,
        `Target notification "${targetAlertHeading}" still shows Unread label after reload`
      );
    });

    await runTest('8. Offline Firestore interruption surfaces error banner and recovers via Retry sync', async () => {
      allowOfflineErrors.active = true;
      offlineFirestore.active = true;

      try {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('[aria-label="Main navigation"]').waitFor({ state: 'visible', timeout: 15000 });

        // Must detect the interruption and display the documented offline/sync banner + Retry sync control
        const syncBanner = page.getByText(/Cloud sync issue:/i);
        const retryBtn = page.getByRole('button', { name: 'Retry sync' }).first();
        await syncBanner.waitFor({ state: 'visible', timeout: 25000 });
        await retryBtn.waitFor({ state: 'visible', timeout: 5000 });

        // Restore Firestore traffic and recover via Retry sync (no silent reload fallback)
        offlineFirestore.active = false;
        await retryBtn.click();

        await syncBanner.waitFor({ state: 'hidden', timeout: 20000 });
        await page.locator('[aria-label="Main navigation"]').getByRole('button', { name: /Dashboard/i }).click();
        await page.getByText(JOB_A_TITLE).first().waitFor({ state: 'visible', timeout: 15000 });
      } finally {
        offlineFirestore.active = false;
        allowOfflineErrors.active = false;
      }
    });

    await runTest('9. Desktop sign out returns to unauthenticated landing page', async () => {
      await page.getByRole('button', { name: /Sign out/i }).first().click();
      await page.getByRole('button', { name: 'Create Your Profile' }).first().waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: 'Sign in' }).first().waitFor({ state: 'visible', timeout: 5000 });
      assert((await page.locator('[aria-label="Main navigation"]').count()) === 0, 'Authenticated nav still mounted after sign out');
      assert((await page.getByRole('button', { name: /Sign out/i }).count()) === 0, 'Sign out button still visible after sign out');
    });

    await desktopContext.close();

    // Mobile viewport check across all primary authenticated views
    const mobileContext = await browser.newContext({ viewport: { width: 412, height: 915 } });
    const mobilePage = await mobileContext.newPage();
    mobilePage.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (text.includes('fonts.googleapis.com') || text.includes('fonts.gstatic.com')) return;
        if (text.includes('ERR_BLOCKED_BY_CLIENT')) return;
        unexpectedConsoleErrors.push(`[mobile] ${text}`);
      }
    });
    mobilePage.on('pageerror', (err) => {
      unexpectedPageErrors.push(`[mobile] ${err.message}`);
    });
    await installNetworkGuard(mobilePage, audit, offlineFirestore);

    await runTest('10. Mobile sign-in, authenticated views overflow check, drawer, and unauthenticated sign-out', async () => {
      await mobilePage.goto(APP_URL, { waitUntil: 'domcontentloaded' });
      await mobilePage.getByRole('button', { name: 'Open navigation menu' }).click();
      await mobilePage.locator('[aria-label="Mobile navigation"]').waitFor({ state: 'visible', timeout: 5000 });
      await mobilePage.getByRole('button', { name: 'Sign in' }).last().click();
      await mobilePage.getByPlaceholder('candidate@example.in').fill(USER_A.email);
      await mobilePage.locator('#auth-password').fill(USER_A.password);
      await mobilePage.locator('form button[type="submit"]').click();
      await mobilePage.locator('[aria-label="Open navigation menu"]').waitFor({ state: 'visible', timeout: 15000 });

      await mobilePage.getByText(JOB_A_TITLE).first().waitFor({ state: 'visible', timeout: 15000 });
      await assertNoHorizontalOverflow(mobilePage, 'Dashboard');

      for (const navLabel of ['Profile', 'My Applications', 'Notifications']) {
        await mobilePage.waitForTimeout(300);
        await mobilePage.getByRole('button', { name: 'Open navigation menu' }).click({ force: true });
        const drawer = mobilePage.getByRole('dialog', { name: 'Navigation menu' });
        await drawer.waitFor({ state: 'visible', timeout: 5000 });
        await drawer.getByRole('button', { name: new RegExp(navLabel, 'i') }).click();
        await drawer.waitFor({ state: 'hidden', timeout: 5000 });
        await assertNoHorizontalOverflow(mobilePage, navLabel);
      }

      // Open & close drawer cleanly, then sign out
      await mobilePage.waitForTimeout(300);
      await mobilePage.getByRole('button', { name: 'Open navigation menu' }).click({ force: true });
      await mobilePage.getByRole('dialog', { name: 'Navigation menu' }).waitFor({ state: 'visible', timeout: 5000 });
      await mobilePage.getByRole('button', { name: 'Close navigation menu' }).click();
      await mobilePage.getByRole('dialog', { name: 'Navigation menu' }).waitFor({ state: 'hidden', timeout: 5000 });

      await mobilePage.waitForTimeout(300);
      await mobilePage.getByRole('button', { name: 'Open navigation menu' }).click({ force: true });
      await mobilePage.getByRole('dialog', { name: 'Navigation menu' }).getByRole('button', { name: /Sign out/i }).click();

      // Assert unauthenticated landing-page controls explicitly
      await mobilePage.locator('[aria-label="Open navigation menu"]').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
      await mobilePage.locator('[aria-label="Main navigation"]').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
      await mobilePage.getByRole('button', { name: 'Create Your Profile' }).last().waitFor({ state: 'visible', timeout: 20000 });
      await mobilePage.getByRole('button', { name: 'Sign in' }).last().waitFor({ state: 'visible', timeout: 5000 });
      assert((await mobilePage.getByRole('dialog', { name: 'Navigation menu' }).count()) === 0, 'Authenticated drawer should not remain open after sign out');
      assert((await mobilePage.getByRole('button', { name: /My Applications/i }).count()) === 0, 'Authenticated route button should not appear on landing page');
    });

    await mobileContext.close();

    // Two-user isolation, unauthenticated denial, unpublished job denial, and valid-shaped non-admin write denials
    await runTest('11. Firestore security rules enforce owner isolation, unauth denial, draft privacy, and admin-only writes', async () => {
      const userAToken = await authEmulatorSignIn(USER_A.email, USER_A.password);
      const userBToken = await authEmulatorSignUp(USER_B.email, USER_B.password);
      const now = new Date();

      // Seed dedicated tracked job under User A via owner REST so cross-user tests hit existing docs
      const seedTrackedRes = await firestoreRest(
        'PATCH',
        `users/${userAToken.localId}/trackedJobs/${SEC_TRACKED_ID}`,
        'owner',
        {
          ownerId: userAToken.localId,
          jobId: SEC_TRACKED_ID,
          stage: 'saved',
          reminderEnabled: true,
          notes: 'private-user-a-note',
          createdAt: now,
          updatedAt: now,
        }
      );
      assert(seedTrackedRes.ok, `Failed to seed security test trackedJob: HTTP ${seedTrackedRes.status}`);

      // Positive baseline checks for User A
      assert((await firestoreRest('GET', `users/${userAToken.localId}`, userAToken.idToken)).ok, 'User A could not read own profile');
      assert((await firestoreRest('GET', `jobs/${JOB_A_ID}`, userAToken.idToken)).ok, 'User A could not read published Job A');
      assert(
        (await firestoreRest('GET', `users/${userAToken.localId}/trackedJobs/${SEC_TRACKED_ID}`, userAToken.idToken)).ok,
        'User A could not read own trackedJob'
      );

      // Unauthenticated denials
      assert((await firestoreRest('GET', `users/${userAToken.localId}`)).status === 403, 'Unauth profile read must be 403');
      assert((await firestoreRest('GET', `jobs/${JOB_A_ID}`)).status === 403, 'Unauth published job read must be 403');
      assert((await firestoreRest('PATCH', `users/${userAToken.localId}`, undefined, { fullName: 'Hacker' })).status === 403, 'Unauth profile write must be 403');
      assert((await firestoreRest('PATCH', 'jobs/unauth-emu-job', undefined, buildValidJobPayload('unauth-emu-job', {}))).status === 403, 'Unauth job write must be 403');

      // Unpublished draft job read denial for signed-in non-admin user
      assert(
        (await firestoreRest('GET', `jobs/${JOB_DRAFT_ID}`, userAToken.idToken)).status === 403,
        'Non-admin read of unpublished job draft must be 403'
      );

      // Cross-user isolation: User B -> User A profile (read/update/delete)
      assert((await firestoreRest('GET', `users/${userAToken.localId}`, userBToken.idToken)).status === 403, 'Cross-user profile GET must be 403');
      assert(
        (await firestoreRest('PATCH', `users/${userAToken.localId}`, userBToken.idToken, {
          ownerId: userAToken.localId,
          fullName: 'Cross User Overwrite',
          email: USER_A.email,
          updatedAt: now,
        })).status === 403,
        'Cross-user profile PATCH must be 403'
      );
      assert((await firestoreRest('DELETE', `users/${userAToken.localId}`, userBToken.idToken)).status === 403, 'Cross-user profile DELETE must be 403');

      // Cross-user isolation: User B -> User A trackedJobs (read/write/delete)
      assert(
        (await firestoreRest('GET', `users/${userAToken.localId}/trackedJobs/${SEC_TRACKED_ID}`, userBToken.idToken)).status === 403,
        'Cross-user trackedJob GET must be 403'
      );
      assert(
        (await firestoreRest('PATCH', `users/${userAToken.localId}/trackedJobs/${SEC_TRACKED_ID}`, userBToken.idToken, {
          ownerId: userAToken.localId,
          jobId: SEC_TRACKED_ID,
          stage: 'applied',
          reminderEnabled: false,
          notes: 'tampered',
          createdAt: now,
          updatedAt: now,
        })).status === 403,
        'Cross-user trackedJob PATCH must be 403'
      );
      assert(
        (await firestoreRest('DELETE', `users/${userAToken.localId}/trackedJobs/${SEC_TRACKED_ID}`, userBToken.idToken)).status === 403,
        'Cross-user trackedJob DELETE must be 403'
      );

      // Cross-user isolation: User B -> User A notificationStates (read/write/delete)
      assert(
        (await firestoreRest('GET', `users/${userAToken.localId}/notificationStates/${SEC_NOTIF_ID}`, userBToken.idToken)).status === 403,
        'Cross-user notificationState GET must be 403'
      );
      assert(
        (await firestoreRest('PATCH', `users/${userAToken.localId}/notificationStates/${SEC_NOTIF_ID}`, userBToken.idToken, {
          ownerId: userAToken.localId,
          notifId: SEC_NOTIF_ID,
          read: false,
          updatedAt: now,
        })).status === 403,
        'Cross-user notificationState PATCH must be 403'
      );
      assert(
        (await firestoreRest('DELETE', `users/${userAToken.localId}/notificationStates/${SEC_NOTIF_ID}`, userBToken.idToken)).status === 403,
        'Cross-user notificationState DELETE must be 403'
      );

      // Non-admin writes with valid-shaped payloads to protected collections
      assert(
        (await firestoreRest(
          'PATCH',
          'jobs/emu-job-nonadmin-valid-001',
          userAToken.idToken,
          buildValidJobPayload('emu-job-nonadmin-valid-001', {
            title: 'Non-admin Valid Payload Job Attempt',
            createdByUid: userAToken.localId,
            verifiedByUid: userAToken.localId,
          })
        )).status === 403,
        'Non-admin valid-shaped /jobs write must be 403'
      );
      assert(
        (await firestoreRest('PATCH', 'sources/src-emu-nonadmin', userAToken.idToken, {
          id: 'src-emu-nonadmin',
          name: 'Unauthorized Source',
          url: 'https://ssc.gov.in/',
          active: true,
          updatedAt: now,
        })).status === 403,
        'Non-admin /sources write must be 403'
      );
      assert(
        (await firestoreRest('DELETE', 'sources/src-emu-nonadmin', userAToken.idToken)).status === 403,
        'Non-admin /sources delete must be 403'
      );
      assert(
        (await firestoreRest('PATCH', `admins/${userAToken.localId}`, userAToken.idToken, {
          active: true,
          updatedAt: now,
        })).status === 403,
        'Self /admins write must be 403'
      );
      assert(
        (await firestoreRest('GET', 'scanRuns/run-1', userAToken.idToken)).status === 403,
        '/scanRuns read must be 403'
      );
    });

    await runTest(
      '12. Network isolation proof: zero production calls, named DB targeted, zero runtime errors',
      async () => {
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
      }
    );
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
    console.log(
      `Blocked non-Firebase external requests (e.g. fonts): ${audit.blockedOtherExternal.length}`
    );
  }
  if (passed !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal emulator E2E error:', err);
  process.exit(1);
});
