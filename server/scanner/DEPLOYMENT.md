# Production Deployment Guide — NaukriSync Automated Discovery (Phase 4.16)

> **Current status: NOT DEPLOYED (Decision C — Infrastructure Pending).**  
> Active Firebase project: `smooth-streamer-2c43l`  
> Active Firestore database: `ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc`  
> This project is on the Google-hosted **Starter Tier** without Cloud Billing, IAM, Cloud Run, Cloud Scheduler, or Admin SDK Firestore access. Live scheduled scanning, Admin SDK writes, and FCM push delivery **cannot** run until you upgrade out of Starter Tier (or migrate to a user-owned Blaze project).
>
> **Do NOT run any command below until you have reviewed and explicitly approved upgrading your Google Cloud project, IAM bindings, Firestore rules, and billing.**

---

## 1. Architecture Readiness Summary

| Component | Status | Notes |
| --- | --- | --- |
| Domain allowlist, redirect checks, `robots.txt`, rate limiter, CAPTCHA/login blocker | **Local ready** | `server/scanner/compliance.ts` (exact per-source hostname allowlist, fail-closed `robots.txt`, abortable per-host queue) |
| DNS rebinding protection & socket-pinned strict TLS HTTP client | **Local ready** | `server/scanner/networkGuard.ts` (IPv4/IPv6 non-public range blocking, socket `lookup` pinning, TLS 1.2+, streaming byte cap) |
| Official RSS/Atom, JSON API, HTML & portal adapters | **Local ready** | `server/scanner/feedParser.ts`, `server/scanner/adapters/` |
| Official source registry | **Local ready** | `server/scanner/sourceRegistry.ts` — 36 curated sources (35 active, 12 `Permitted HTML`, 23 `Manual PDF Review`, 2 verified RSS `feedUrl`s) |
| Real PDF text extraction (`unpdf`) + OCR interface contract | **Local ready** | `server/scanner/pdfExtractor.ts`, `server/scanner/ocrAdapter.ts`, `server/scanner/ocrWorkerContract.ts` (external OCR engine not deployed) |
| Deterministic extractor & optional Gemini fallback | **Local ready** | `server/scanner/extractor.ts` (`allowAiAutoVerify: false` strictly enforced) |
| Verifier, dedup, corrigendum, cancellation & expiration sweep | **Local ready** | `server/scanner/verifier.ts` (unverified/sample/pending/expired/cancelled never become verified published jobs) |
| Distributed locks & transaction-based fencing | **Local ready (mock-tested)** | `server/scanner/firestoreScannerRepository.ts`, `cloudRunHandler.ts`, `cloudRunEntrypoint.ts` (`requireTransactionalFencing: true` by default in `createCloudRunApp`) |
| Personalized matching, independent channels & persistent ledger | **Local ready (mock-tested)** | `server/scanner/matchingService.ts`, `server/scanner/firestoreScannerRepository.ts` (`notificationDeliveryLedger` cursor pagination + transactional cleanup) |
| `FcmNotificationDispatcher` | **Local ready (DISABLED / dry-run)** | `server/scanner/fcmDelivery.ts` (`enabled: false` default, cancellation/ownership checks before users and batch chunks, hashed token keys) |
| Firestore composite indexes | **Configured locally (NOT deployed)** | `firestore.indexes.json` now includes `notificationDeliveryLedger` (`userId` ASC, `ledgerId` ASC) |
| `firestore.rules` updates for backend/notification collections | **Proposed only (NOT applied)** | `server/scanner/PROPOSED_firestore.rules.patch.md` — live `/firestore.rules` untouched |
| Blaze bootstrap (`server/scanner/blazeBootstrap.ts`) | **Pending infrastructure** | Required before building `Dockerfile.cloudrun` on a user-owned Blaze project |
| Cloud Run, Cloud Scheduler (`0 18 * * *`, `Asia/Kolkata`), Secret Manager | **Blocked (Starter Tier)** | Requires Blaze billing + IAM + API enablement |

---

## 2. Firebase & Google Cloud Prerequisites

1. **Upgrade or select a user-owned Blaze project** with **Cloud Billing** and **IAM** enabled.
2. **Required Google Cloud APIs**:
   - `firestore.googleapis.com`
   - `run.googleapis.com`
   - `cloudbuild.googleapis.com`
   - `artifactregistry.googleapis.com`
   - `cloudscheduler.googleapis.com`
   - `secretmanager.googleapis.com`
   - `iam.googleapis.com`
   - `fcm.googleapis.com` (only when approving live push delivery)
3. **Environment variables & secrets** (never commit keys or JSON credentials):
   - `FIREBASE_PROJECT_ID` — `smooth-streamer-2c43l` (or target user-owned project ID)
   - `FIRESTORE_DATABASE_ID` — `ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc`
   - `SCANNER_CONTACT_EMAIL` — monitored contact email for HTTP `User-Agent`
   - `SCHEDULER_INVOKER_EMAIL` — exact email of the Cloud Scheduler invoker service account
   - `CLOUD_RUN_AUDIENCE` — exact HTTPS URL of the deployed Cloud Run service
   - `GEMINI_API_KEY` *(optional, Secret Manager only)* — AI-assisted fallback extraction (never auto-verifies)
4. **Least-privilege IAM roles (never Owner/Editor)**:
   - **Scanner runtime SA** (`naukrisync-scanner-sa`):
     - `roles/datastore.user`
     - `roles/firebasecloudmessaging.admin` *(only when live FCM is approved)*
     - `roles/secretmanager.secretAccessor` *(only if using `GEMINI_API_KEY`)*
   - **Scheduler invoker SA** (`naukrisync-scheduler-sa`):
     - `roles/run.invoker` *(scoped to the `naukrisync-scanner` Cloud Run service only)*

---

## 3. Production `blazeBootstrap.ts` Wiring (For Upgraded Blaze Project Only)

Create `server/scanner/blazeBootstrap.ts` only inside the upgraded Blaze project (after installing `firebase-admin` and `google-auth-library` in the deployment package):

```ts
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { OAuth2Client } from 'google-auth-library';
import { startCloudRunServer } from './cloudRunEntrypoint';
import { FcmNotificationDispatcher } from './fcmDelivery';
import { FirestoreScannerRepository } from './firestoreScannerRepository';

const projectId = process.env.FIREBASE_PROJECT_ID!;
const databaseId = process.env.FIRESTORE_DATABASE_ID!;
const app = getApps().length ? getApp() : initializeApp({ projectId });
const db = databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);
const oidcClient = new OAuth2Client();

const repository = new FirestoreScannerRepository(db, {
  now: () => Timestamp.now(),
  fromDate: (d: Date) => Timestamp.fromDate(d),
});

async function verifySchedulerOidc(token: string): Promise<boolean> {
  const audience = process.env.CLOUD_RUN_AUDIENCE;
  const expectedEmail = process.env.SCHEDULER_INVOKER_EMAIL;
  if (!audience || !expectedEmail) return false;
  const ticket = await oidcClient.verifyIdToken({ idToken: token, audience });
  const payload = ticket.getPayload();
  return Boolean(payload?.email_verified && payload.email === expectedEmail);
}

const fcmDispatcher = new FcmNotificationDispatcher(
  repository,
  getMessaging(app),
  { enabled: false } // Keep false until Stage E/F approval!
);

startCloudRunServer({
  repository,
  verifyBearerToken: verifySchedulerOidc,
  fcmDispatcher,
  requireTransactionalFencing: true,
  maxRunDurationMs: 480_000,
  lockTtlMs: 600_000,
  minIntervalBetweenRunsMs: 3_600_000,
});
```

---

## 4. Exact Deployment Commands (Do NOT Run Until Approved)

```bash
# 1. Select project and enable required APIs
gcloud config set project <PROJECT_ID>
gcloud services enable \
  firestore.googleapis.com \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  cloudscheduler.googleapis.com \
  secretmanager.googleapis.com \
  iam.googleapis.com

# 2. Deploy Firestore composite indexes (includes notificationDeliveryLedger userId ASC, ledgerId ASC)
firebase deploy --only firestore:indexes --project <PROJECT_ID>

# 3. Create dedicated least-privilege service accounts
gcloud iam service-accounts create naukrisync-scanner-sa \
  --display-name="NaukriSync Daily Scanner Runtime"
gcloud iam service-accounts create naukrisync-scheduler-sa \
  --display-name="NaukriSync Cloud Scheduler Invoker"

# 4. Grant Firestore access to the scanner runtime service account
gcloud projects add-iam-policy-binding <PROJECT_ID> \
  --member="serviceAccount:naukrisync-scanner-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/datastore.user"

# 5. (Optional) Store Gemini API key in Secret Manager
printf '%s' "$GEMINI_API_KEY" | gcloud secrets create gemini-api-key --data-file=-
gcloud secrets add-iam-policy-binding gemini-api-key \
  --member="serviceAccount:naukrisync-scanner-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"

# 6. Deploy private Cloud Run service (--concurrency=1, --max-instances=1, --timeout=540)
gcloud run deploy naukrisync-scanner \
  --source . \
  --region=<REGION> \
  --service-account="naukrisync-scanner-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --no-allow-unauthenticated \
  --concurrency=1 \
  --max-instances=1 \
  --memory=1Gi \
  --cpu=1 \
  --timeout=540 \
  --set-env-vars="FIREBASE_PROJECT_ID=<PROJECT_ID>,FIRESTORE_DATABASE_ID=ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc,SCANNER_CONTACT_EMAIL=<CONTACT_EMAIL>,SCHEDULER_INVOKER_EMAIL=naukrisync-scheduler-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --set-secrets="GEMINI_API_KEY=gemini-api-key:latest"

# 7. Set OIDC audience and grant invoker role ONLY to the scheduler SA
SERVICE_URL=$(gcloud run services describe naukrisync-scanner --region=<REGION> --format='value(status.url)')
gcloud run services update naukrisync-scanner --region=<REGION> \
  --update-env-vars="CLOUD_RUN_AUDIENCE=$SERVICE_URL"
gcloud run services add-iam-policy-binding naukrisync-scanner \
  --region=<REGION> \
  --member="serviceAccount:naukrisync-scheduler-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/run.invoker"

# 8. Schedule daily execution at 6:00 PM IST (0 18 * * * Asia/Kolkata)
gcloud scheduler jobs create http naukrisync-daily-discovery \
  --location=<REGION> \
  --schedule="0 18 * * *" \
  --time-zone="Asia/Kolkata" \
  --uri="$SERVICE_URL/internal/run-discovery" \
  --http-method=POST \
  --message-body='{"onlyAutomatable":true,"enablePdfExtraction":true,"enableGeminiExtraction":false}' \
  --headers="Content-Type=application/json" \
  --oidc-service-account-email="naukrisync-scheduler-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --oidc-token-audience="$SERVICE_URL"
```

---

## 5. Known Residual Distributed-Lock Consideration
- **Local clock vs. Firestore server time**: `FirestoreScannerRepository.getFenceNowDate()` reads the worker clock (`this.timestamps.now().toDate()`) because Firestore transactions cannot read a `FieldValue.serverTimestamp()` value prior to commit. Cloud Run NTP synchronization plus a 10-minute lease and `ttl / 3` renewal interval mitigate minor clock drift, but cross-worker lease safety must be validated in Stage E staging before relying on `--max-instances > 1`. Keep `--max-instances=1` and `--concurrency=1` in initial production rollout.

---

## 6. Production Notification & FCM Activation Checklist
1. Deploy `notificationDeliveryLedger` composite index (`userId` ASC, `ledgerId` ASC).
2. Review and apply `/server/scanner/PROPOSED_firestore.rules.patch.md` (including `notifications`, `fcmTokens`, explicit server-only default-deny rules, and `notificationPreferences` validation in `isValidUserProfile()`).
3. Sync `firebase-blueprint.json` with the approved schema additions.
4. Wire `FcmNotificationDispatcher` with `enabled: false` first and verify dry-run ledger records in staging.
5. Verify per-user preference opt-outs, category filtering, token registration/deletion, and hashed-only token storage in `notificationDeliveryLedger`.
6. Enable `enabled: true` only after explicit approval and staging verification with test devices.
7. Monitor `deliveryLedgerPersistenceFailed`, `deliveryPersistenceFailures`, `fcmDeliveredCount`, `fcmFailedCount`, and unresolved `ambiguous` ledger records.

---

## 7. Production Monitoring & Alerting Requirements
Alert on structured JSON Cloud Logging events (all privacy-safe, zero raw tokens/emails/PII):
- `discovery_auth_unconfigured` / `discovery_auth_rejected`
- `discovery_tx_fencing_unconfigured` / `discovery_fence_violation` / `discovery_lock_lost`
- `discovery_run_failed` / `discovery_run_timeout`
- `deliveryLedgerPersistenceFailed: true`, `healthPersistenceFailed: true`, `summaryPersistenceFailed: true`
- `sourcesFailed > 0` for 3+ consecutive runs
- `deferredQueueTruncatedCount > 0`

---

## 8. Staged Production Test Strategy
- **Stage A — Offline automated tests**: Unit & pipeline tests with mocked HTTP/PDF/AI (`PASS=27/27`, no external writes).
- **Stage B — Mock Firestore & mock FCM integration**: `StrictFakeFirestore` transactional fencing, cursor pagination, ledger retention, FCM per-token tracking (`PASS`, included in Stage A suites).
- **Stage C — Firebase Emulator Suite**: *Not run in this container.* Run `firebase emulators:start --only auth,firestore` locally/CI against `firestore.rules.test.ts` and `firestore.indexes.json`.
- **Stage D — Read-only live official-source checks**: Manual/approved read-only HTTP checks verifying `robots.txt`, DNS, TLS, and layout compatibility without Firestore writes.
- **Stage E — Controlled staging integration** *(requires approval & Blaze staging project)*: Deploy private Cloud Run (`--max-instances=1`, FCM `enabled: false`), test OIDC auth, lock contention, `notificationDeliveryLedger` index query, and dry-run alerts.
- **Stage F — Production deployment** *(requires explicit approval)*: Deploy indexes, approved rules, private Cloud Run, and Cloud Scheduler paused initially; run one monitored manual trigger before resuming daily schedule. Keep FCM disabled until explicitly approved.
