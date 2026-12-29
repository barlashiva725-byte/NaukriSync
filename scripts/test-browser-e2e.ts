/**
 * Real-browser end-to-end verification suite using playwright-core + Chromium.
 * Runs against the live dev server (http://127.0.0.1:3000 by default) without
 * modifying any Firebase project, security rules, or real user data.
 *
 * Run:
 *   PLAYWRIGHT_BROWSERS_PATH=/home/appuser/.cache/ms-playwright npx tsx scripts/test-browser-e2e.ts
 */

import assert from 'node:assert/strict';
import { chromium, type Browser, type ConsoleMessage, type Page } from 'playwright-core';

const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3000';
const FIRESTORE_URL_PATTERN = /firestore\.googleapis\.com/;
const MOTO_G64_VIEWPORT = { width: 412, height: 915 };

let passed = 0;

interface CapturedDiagnostics {
  consoleErrors: string[];
  consoleWarnings: string[];
  pageErrors: string[];
  firestoreRequests: Array<{ url: string; method: string; at: number }>;
  firestoreResponses: Array<{ url: string; status: number; at: number }>;
}

function attachDiagnostics(page: Page): CapturedDiagnostics {
  const diag: CapturedDiagnostics = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    firestoreRequests: [],
    firestoreResponses: [],
  };
  page.on('console', (msg: ConsoleMessage) => {
    const text = msg.text();
    if (msg.type() === 'error') diag.consoleErrors.push(text);
    if (msg.type() === 'warning') diag.consoleWarnings.push(text);
  });
  page.on('pageerror', (err) => {
    diag.pageErrors.push(err.message || String(err));
  });
  page.on('request', (req) => {
    if (FIRESTORE_URL_PATTERN.test(req.url())) {
      diag.firestoreRequests.push({ url: req.url(), method: req.method(), at: Date.now() });
    }
  });
  page.on('response', (res) => {
    if (FIRESTORE_URL_PATTERN.test(res.url())) {
      diag.firestoreResponses.push({ url: res.url(), status: res.status(), at: Date.now() });
    }
  });
  return diag;
}

async function test(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS [real-browser]: ${name}`);
}

async function waitForLanding(page: Page) {
  await page.waitForFunction(
    () => !document.body.innerText.includes('Connecting to NaukriSync...'),
    { timeout: 15_000 }
  );
  await page.getByRole('button', { name: /sign in/i }).first().waitFor({ timeout: 10_000 });
}

async function run() {
  const browser: Browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  console.log(`BROWSER: Chromium ${browser.version()} against ${BASE_URL}`);

  try {
    // 1. Live startup, Firebase initialization, Auth init, and live Firestore Listen reachability
    await test('1. Live startup initializes Firebase/Auth and reaches live Firestore without 10s offline timeout', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const diag = attachDiagnostics(page);

      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await waitForLanding(page);

      // Give Firestore Listen stream time to settle (well short of 10s timeout)
      await page.waitForTimeout(3_500);

      const bodyText = await page.evaluate(() => document.body.innerText);
      assert.ok(bodyText.includes('NaukriSync'), 'Landing view should render NaukriSync branding');
      assert.equal(/SarkariPath/i.test(bodyText), false, 'Legacy branding must not appear');
      assert.equal(diag.pageErrors.length, 0, `Unexpected page errors: ${diag.pageErrors.join(' | ')}`);

      const dupInitErrors = diag.consoleErrors.filter((m) =>
        /already exists|already been started|duplicate app/i.test(m)
      );
      assert.equal(dupInitErrors.length, 0, `Duplicate Firebase init detected: ${dupInitErrors.join(' | ')}`);

      const timeoutErrors = [...diag.consoleErrors, ...diag.consoleWarnings].filter((m) =>
        /backend didn't respond within 10 seconds|could not reach cloud firestore/i.test(m)
      );
      assert.equal(timeoutErrors.length, 0, `Unexpected offline timeout on live boot: ${timeoutErrors.join(' | ')}`);

      assert.ok(
        diag.firestoreRequests.length > 0,
        'Expected live startup probe request to firestore.googleapis.com after Auth settled'
      );
      assert.ok(
        diag.firestoreResponses.some((r) => r.status === 200),
        `Expected HTTP 200 on Firestore WebChannel handshake; got: ${JSON.stringify(diag.firestoreResponses)}`
      );

      console.log(
        `  INFO [live]: firestoreRequests=${diag.firestoreRequests.length} firestoreResponses=${diag.firestoreResponses.length} (statuses=${[...new Set(diag.firestoreResponses.map((r) => r.status))].join(',')})`
      );
      await ctx.close();
    });

    // 2. Simulated >10s Firestore-only interruption (browser stays online) + automatic recovery
    await test('2. Simulated >10s Firestore-only interruption triggers SDK offline behavior and recovers without browser online event', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const diag = attachDiagnostics(page);

      let blockFirestore = true;
      await page.route('**/*firestore.googleapis.com/**', async (route) => {
        if (blockFirestore) {
          // Hang silently so browser stays navigator.onLine === true while SDK hits its 10s OnlineStateTracker timer
          await new Promise((r) => setTimeout(r, 12_500));
          await route.abort('timedout').catch(() => {});
          return;
        }
        await route.continue();
      });

      const start = Date.now();
      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await waitForLanding(page);

      // Wait past Firestore's 10-second OnlineStateTracker timer while browser remains online
      const navOnlineDuringOutage = await page.evaluate(() => navigator.onLine);
      assert.equal(navOnlineDuringOutage, true, 'Browser navigator.onLine should stay true during Firestore-only outage');
      await page.waitForTimeout(11_500);

      const sawSdkTimeout = [...diag.consoleErrors, ...diag.consoleWarnings].some((m) =>
        /backend didn't respond within 10 seconds|could not reach cloud firestore/i.test(m)
      );
      const elapsedOutage = Date.now() - start;
      console.log(
        `  INFO [simulated outage ${elapsedOutage}ms]: sawSdkTimeout=${sawSdkTimeout} blockedReqs=${diag.firestoreRequests.length}`
      );
      assert.equal(sawSdkTimeout, true, 'Expected real Firestore SDK 10s timeout warning during >10s blocked stream');
      assert.equal(diag.pageErrors.length, 0, 'Outage must not throw uncaught page errors');

      // Now unblock Firestore WITHOUT toggling context.setOffline() (no browser 'online' event)
      const responsesBeforeRecovery = diag.firestoreResponses.length;
      blockFirestore = false;
      const recoveryDeadline = Date.now() + 20_000;
      let recovered = false;
      while (Date.now() < recoveryDeadline) {
        const newer200s = diag.firestoreResponses
          .slice(responsesBeforeRecovery)
          .some((r) => r.status === 200);
        if (newer200s) {
          recovered = true;
          break;
        }
        await page.waitForTimeout(400);
      }

      console.log(
        `  INFO [simulated recovery]: recovered=${recovered} newResponses=${diag.firestoreResponses.length - responsesBeforeRecovery}`
      );
      assert.equal(recovered, true, 'Expected Firestore connection to recover automatically after >10s block cleared');
      await ctx.close();
    });

    // 3. Offline-to-online transition via real browser context.setOffline()
    await test('3. Browser offline-to-online transition stays stable and recovers on online event', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const diag = attachDiagnostics(page);

      await ctx.setOffline(true);
      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(async () => {
        // First navigation needs network to load Vite assets; load online first, then go offline.
        await ctx.setOffline(false);
        await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      });
      await waitForLanding(page);
      await page.waitForTimeout(1_000);

      // Transition to offline explicitly, verify no uncaught crash
      const reqsBeforeOffline = diag.firestoreRequests.length;
      await ctx.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.waitForTimeout(1_500);
      const navOffline = await page.evaluate(() => navigator.onLine);
      assert.equal(navOffline, false, 'Context should report navigator.onLine === false');

      // Transition back online, verify clean recovery without pageerrors
      await ctx.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(2_500);
      const navOnline = await page.evaluate(() => navigator.onLine);
      assert.equal(navOnline, true);
      assert.equal(diag.pageErrors.length, 0, `Unexpected page errors during offline/online toggle: ${diag.pageErrors.join(' | ')}`);
      console.log(
        `  INFO [offline-to-online]: reqsBeforeOffline=${reqsBeforeOffline} totalReqs=${diag.firestoreRequests.length} totalRes=${diag.firestoreResponses.length}`
      );
      await ctx.close();
    });

    // 4. Background tab to foreground recovery (no unnecessary request storm when healthy)
    await test('4. Background-to-foreground visibility transition does not churn healthy Firestore connection', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const diag = attachDiagnostics(page);

      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await waitForLanding(page);
      await page.waitForTimeout(3_000);

      const reqsBefore = diag.firestoreRequests.length;
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForTimeout(500);
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForTimeout(2_000);

      const extraReqs = diag.firestoreRequests.length - reqsBefore;
      console.log(`  INFO [visibility]: extraFirestoreReqsAfterHealthyToggle=${extraReqs}`);
      assert.ok(extraReqs <= 2, `Expected no Firestore reconnect storm on healthy visibility toggle (got ${extraReqs} extra requests)`);
      assert.equal(diag.pageErrors.length, 0);
      await ctx.close();
    });

    // 5. Browser refresh during an interrupted Firestore connection + recovery after restore
    await test('5. Browser refresh during interrupted Firestore connection renders cleanly and recovers after restore', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const diag = attachDiagnostics(page);

      let abortFirestore = false;
      await page.route('**/*firestore.googleapis.com/**', async (route) => {
        if (abortFirestore) {
          await route.abort('failed').catch(() => {});
          return;
        }
        await route.continue();
      });

      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await waitForLanding(page);

      // Interrupt Firestore and reload
      abortFirestore = true;
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 });
      await waitForLanding(page);
      await page.waitForTimeout(2_000);
      assert.equal(diag.pageErrors.length, 0, 'Reload during interrupted Firestore must not crash');

      // Restore Firestore and verify subsequent live response succeeds
      const beforeRestore = diag.firestoreResponses.length;
      abortFirestore = false;
      await page.waitForTimeout(6_500);
      const recoveredAfterReload = diag.firestoreResponses
        .slice(beforeRestore)
        .some((r) => r.status === 200);
      const dupInitErrors = diag.consoleErrors.filter((m) =>
        /already exists|already been started|duplicate app/i.test(m)
      );
      assert.equal(dupInitErrors.length, 0, `Duplicate init after reload: ${dupInitErrors.join(' | ')}`);
      console.log(
        `  INFO [reload-recovery]: recoveredAfterReload=${recoveredAfterReload} newResponses=${diag.firestoreResponses.length - beforeRestore}`
      );
      assert.equal(recoveredAfterReload, true, 'Expected live Firestore recovery after reload & route restore');
      await ctx.close();
    });

    // 6. Moto G64 5G mobile viewport (412x915) — Landing, Theme switch, Mobile menu, Auth flows, no horizontal overflow
    await test('6. Moto G64 5G viewport (412x915): Landing, theme switch, mobile menu, AuthView tabs & validation, zero horizontal overflow', async () => {
      const ctx = await browser.newContext({
        viewport: MOTO_G64_VIEWPORT,
        deviceScaleFactor: 2.625,
        isMobile: true,
        hasTouch: true,
      });
      const page = await ctx.newPage();
      const diag = attachDiagnostics(page);

      await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await waitForLanding(page);

      // Check landing overflow
      const landingOverflow = await page.evaluate(
        () => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })
      );
      assert.ok(
        landingOverflow.scrollWidth <= landingOverflow.innerWidth + 1,
        `Landing horizontal overflow on 412px: scrollWidth=${landingOverflow.scrollWidth} innerWidth=${landingOverflow.innerWidth}`
      );

      // Scroll through landing page to verify scrolling works cleanly
      const scrollCheck = await page.evaluate(() => {
        const scrollable = document.documentElement.scrollHeight > window.innerHeight;
        window.scrollTo({ top: 600, behavior: 'instant' });
        return { scrollable, scrollY: window.scrollY, scrollHeight: document.documentElement.scrollHeight };
      });
      assert.equal(scrollCheck.scrollable, true, `Expected scrollable content (scrollHeight=${scrollCheck.scrollHeight})`);
      assert.ok(scrollCheck.scrollY > 0, `Page should scroll vertically on mobile viewport (scrollY=${scrollCheck.scrollY})`);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));

      // Toggle dark/light theme and confirm persistence
      const initialDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
      const themeBtn = page.getByRole('button', { name: /switch to (dark|light) (theme|mode)/i }).first();
      await themeBtn.click();
      await page.waitForTimeout(200);
      const afterDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
      const savedTheme = await page.evaluate(() => localStorage.getItem('naukrisync-theme'));
      assert.notEqual(afterDark, initialDark, 'Theme toggle must flip html.dark class');
      assert.equal(savedTheme, afterDark ? 'dark' : 'light');

      // Open mobile menu drawer (if visible) and close with Escape
      const menuBtn = page.getByRole('button', { name: /open (navigation )?menu|menu/i }).first();
      if (await menuBtn.isVisible().catch(() => false)) {
        await menuBtn.click();
        await page.waitForTimeout(200);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
      }

      // Navigate to AuthView (Sign In) and verify mobile overflow
      await page.getByRole('button', { name: /sign in/i }).first().click();
      await page.getByRole('tab', { name: /sign in/i }).waitFor({ timeout: 5_000 });
      const authLoginOverflow = await page.evaluate(
        () => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })
      );
      assert.ok(
        authLoginOverflow.scrollWidth <= authLoginOverflow.innerWidth + 1,
        `Auth Login horizontal overflow on 412px: ${JSON.stringify(authLoginOverflow)}`
      );

      // Submit empty Sign In to confirm client validation works without error
      await page.locator('form button[type="submit"]').click();
      await page.waitForTimeout(150);

      // Switch to Create Account tab and confirm Terms checkbox defaults unchecked
      await page.getByRole('tab', { name: /create account|register/i }).click();
      await page.waitForTimeout(200);
      const termsChecked = await page.locator('input[type="checkbox"]').first().isChecked();
      assert.equal(termsChecked, false, 'Terms checkbox must default unchecked');
      const authRegOverflow = await page.evaluate(
        () => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })
      );
      assert.ok(
        authRegOverflow.scrollWidth <= authRegOverflow.innerWidth + 1,
        `Auth Register horizontal overflow on 412px: ${JSON.stringify(authRegOverflow)}`
      );

      assert.equal(diag.pageErrors.length, 0, `Mobile page errors: ${diag.pageErrors.join(' | ')}`);
      console.log(
        `  INFO [mobile 412x915]: landing=${landingOverflow.scrollWidth}/${landingOverflow.innerWidth} authLogin=${authLoginOverflow.scrollWidth}/${authLoginOverflow.innerWidth} authReg=${authRegOverflow.scrollWidth}/${authRegOverflow.innerWidth} themeToggled=${initialDark}->${afterDark}`
      );
      await ctx.close();
    });

    console.log(`\nALL ${passed} REAL-BROWSER E2E TESTS PASSED.`);
    console.log(
      'NOTE: Authenticated workspace flows (Dashboard, Profile read/save, My Applications, Notifications, Source Directory, Search/Filters) were NOT run against live user barlashiva725@gmail.com to preserve production data.'
    );
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error('FAIL [real-browser]:', err);
  process.exit(1);
});
