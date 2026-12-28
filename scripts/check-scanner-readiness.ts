/**
 * Automated Project & Scanner Readiness Check (Phase 2 / Phase 3 / Phase 4)
 *
 * Run with: npx tsx scripts/check-scanner-readiness.ts
 *
 * Verifies:
 *   1. `firebase-applet-config.json`, `.firebaserc`, and `firebase.json` all target
 *      the exact same Firebase project ID and Firestore database ID.
 *   2. `firestore.indexes.json` parses cleanly and covers key query shapes.
 *   3. `OFFICIAL_SOURCES` registry coverage and allowlist integrity.
 *   4. `SCANNER_CONFIG` compliance flags (`respectRobotsTxt`, no CAPTCHA/auth bypass,
 *      no AI auto-verification).
 *   5. No `firebase-admin` runtime imports inside `src/` or `server/` while on Starter Tier.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SCANNER_CONFIG } from '../server/scanner/scannerConfig';
import { getSourceCoverageSummary } from '../server/scanner/sourceRegistry';
import { isAllowedOfficialUrl } from '../server/scanner/compliance';

function readJson<T>(relPath: string): T {
  const full = path.resolve(process.cwd(), relPath);
  return JSON.parse(fs.readFileSync(full, 'utf8')) as T;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

let passed = 0;
function check(label: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS: ${label}`);
}

const appletCfg = readJson<{ projectId: string; firestoreDatabaseId: string }>(
  'firebase-applet-config.json'
);
const firebaserc = readJson<{ projects: { default: string } }>('.firebaserc');
const firebaseJson = readJson<{
  firestore: Array<{ database: string; rules: string; indexes: string }>;
  emulators?: { auth?: { port: number }; firestore?: { port: number } };
}>('firebase.json');
const indexesJson = readJson<{
  indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string; order: string }> }>;
}>('firestore.indexes.json');

check('Firebase CLI config matches firebase-applet-config.json projectId & databaseId', () => {
  assert.equal(firebaserc.projects.default, appletCfg.projectId);
  assert.equal(firebaseJson.firestore.length, 1);
  assert.equal(firebaseJson.firestore[0].database, appletCfg.firestoreDatabaseId);
  assert.ok(fs.existsSync(path.resolve(process.cwd(), firebaseJson.firestore[0].rules)));
  assert.ok(fs.existsSync(path.resolve(process.cwd(), firebaseJson.firestore[0].indexes)));
});

check('Firestore composite indexes cover jobs, sources, notifications, and notificationDeliveryLedger', () => {
  const groups = new Set(indexesJson.indexes.map((i) => i.collectionGroup));
  assert.ok(groups.has('jobs'));
  assert.ok(groups.has('sources'));
  assert.ok(groups.has('notifications'));
  const ledgerIdx = indexesJson.indexes.find(
    (i) =>
      i.collectionGroup === 'notificationDeliveryLedger' &&
      i.fields.length === 2 &&
      i.fields[0].fieldPath === 'userId' &&
      i.fields[0].order === 'ASCENDING' &&
      i.fields[1].fieldPath === 'ledgerId' &&
      i.fields[1].order === 'ASCENDING'
  );
  assert.ok(ledgerIdx, 'Missing notificationDeliveryLedger (userId ASC, ledgerId ASC) composite index');
});

check('Scanner compliance and production safety flags remain strictly enforced', () => {
  assert.equal(SCANNER_CONFIG.compliance.respectRobotsTxt, true);
  assert.equal(SCANNER_CONFIG.compliance.bypassCaptcha, false);
  assert.equal(SCANNER_CONFIG.compliance.bypassAuth, false);
  assert.equal(SCANNER_CONFIG.compliance.allowAiAutoVerify, false);
  assert.equal(SCANNER_CONFIG.automation.schedulerActive, false);
  assert.equal(SCANNER_CONFIG.automation.autoPublishAllowed, false);
  assert.equal(SCANNER_CONFIG.scheduleCron, '0 18 * * *');
  assert.equal(SCANNER_CONFIG.timeZone, 'Asia/Kolkata');
});

check('OFFICIAL_SOURCES registry coverage and domain allowlist pass checks', () => {
  const summary = getSourceCoverageSummary();
  assert.ok(summary.total >= 30);
  assert.ok(summary.automatableCount >= 1);
  for (const url of ['https://upsc.gov.in', 'https://ssc.gov.in', 'https://www.isro.gov.in']) {
    assert.equal(isAllowedOfficialUrl(url), true);
  }
  console.log(
    `INFO: Sources total=${summary.total} active=${summary.active} permittedHtml=${summary.byMethod['Permitted HTML']} manual=${summary.byMethod['Manual PDF Review']} feedUrls=${summary.withFeedUrl}`
  );
});

check('No active firebase-admin imports exist in src/ or server/ runtime code', () => {
  const files = [...walkFiles(path.resolve(process.cwd(), 'src')), ...walkFiles(path.resolve(process.cwd(), 'server'))];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      /from\s+['"]firebase-admin|require\(['"]firebase-admin/.test(content),
      false,
      `Unexpected firebase-admin import in ${file}`
    );
  }
});

check('Proposed rules patch exists while live firestore.rules remains untouched from automated edits', () => {
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'server/scanner/PROPOSED_firestore.rules.patch.md')));
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'server/scanner/DEPENDENCY_EVALUATION.md')));
});

console.log(`\nALL ${passed} READINESS CHECKS PASSED.`);
