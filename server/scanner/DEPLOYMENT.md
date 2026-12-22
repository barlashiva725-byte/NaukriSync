# Production Deployment Guide — Daily Automated Discovery

> **Current status: NOT DEPLOYED.**  
> Your active Firebase project (`smooth-streamer-2c43l`, Firestore database `ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc`) is a Google-hosted **Starter Tier** project without Cloud Billing or IAM access. Live scheduled scanning, Admin SDK Firestore writes, and notification delivery **cannot** run until you upgrade out of Starter Tier (or move to a user-owned Blaze project).
>
> **Do not run any command below until you have reviewed and approved upgrading your Google Cloud project.**

---

## 1. Current Audit: Implemented vs. Remaining Blockers

| Component | Status | Notes |
| --- | --- | --- |
| Domain allowlist, redirect checks, `robots.txt`, rate limiter, CAPTCHA/login blocker | **Implemented & unit-tested** | `server/scanner/compliance.ts` |
| Official RSS/Atom, JSON API & HTML notice parsers | **Implemented & unit-tested** | `server/scanner/feedParser.ts` (not yet verified live against all portals) |
| Official source registry adapter | **Implemented & unit-tested** | `server/scanner/sourceRegistry.ts` — **36 real official portals**; **8 `Permitted HTML`**, **27 active `Manual PDF Review`**, **1 inactive**, **0 RSS/API `feedUrl`s** yet |
| Real PDF text extraction (`unpdf`) | **Implemented & unit-tested** | `server/scanner/pdfExtractor.ts` — extracts selectable text, rejects non-PDF/oversized files, flags scanned image PDFs for review |
| Evidence-backed deterministic extractor & optional Gemini fallback | **Implemented & unit-tested** | `server/scanner/extractor.ts` — AI-assisted fields never auto-verify |
| Strict verifier, dedup, corrigendum, cancellation & expiration sweep | **Implemented & unit-tested** | `server/scanner/verifier.ts` — validates real calendar dates, `start <= end`, URL lengths, and official evidence URLs |
| Cloud Run / HTTP handler with fail-closed auth & overlap lock | **Implemented & unit-tested** | `server/scanner/cloudRunHandler.ts` — **not** mounted or deployed yet |
| Batch eligibility matching & deduplicated daily alert generator | **Implemented & unit-tested** | `server/scanner/matchingService.ts` — in-memory only until wired to Firestore |
| `FirestoreScannerRepository` (`firebase-admin`) | **BLOCKED (Starter Tier)** | Not implemented as active runtime code — requires IAM + Blaze project |
| Live Firestore `Timestamp` conversion & `jobHashes` collection | **BLOCKED (Starter Tier)** | `materializeJobRecord()` uses ISO strings for storage-agnostic compatibility; adapter below converts to `Timestamp` |
| Persisted in-app alert delivery (`/users/{uid}/notifications`) | **NOT IMPLEMENTED** | Frontend (`NotificationsView.tsx`) currently computes alerts client-side; `firestore.rules` has no `/users/{uid}/notifications` rule yet |
| Email / Push (FCM) notification delivery | **NOT IMPLEMENTED** | No FCM or transactional email provider configured yet |
| Cloud Run / Functions v2 deployment & `Dockerfile` | **BLOCKED (Starter Tier)** | Requires user-owned project with billing + APIs enabled |
| Cloud Scheduler (`0 18 * * *`, `Asia/Kolkata`) | **BLOCKED (Starter Tier)** | Requires deployed Cloud Run URL + invoker service account |

---

## 2. Firebase & Google Cloud Prerequisites

1. **Upgrade ("grow out") or choose a user-owned project** with **Blaze (pay-as-you-go) billing** and **IAM enabled**:
   - Starter Tier documentation: https://docs.cloud.google.com/docs/starter-tier
   - Google Cloud Console: https://console.cloud.google.com/welcome
2. **Required Google Cloud APIs**:
   - `firestore.googleapis.com` (Cloud Firestore)
   - `run.googleapis.com` (Cloud Run Admin API)
   - `cloudbuild.googleapis.com` (Cloud Build API)
   - `artifactregistry.googleapis.com` (Artifact Registry API)
   - `cloudscheduler.googleapis.com` (Cloud Scheduler API)
   - `secretmanager.googleapis.com` (Secret Manager API)
   - `iam.googleapis.com` (IAM API)
3. **Environment variables & secrets** (never commit keys or JSON credentials):
   - `GEMINI_API_KEY` *(optional)* — store in **Secret Manager** if enabling AI-assisted extraction for complex notices. AI-assisted records stay `Pending Verification` (`isPublished: false`).
   - `SCANNER_CONTACT_EMAIL` *(recommended)* — real monitored contact email included in the HTTP `User-Agent` header.
   - `SCHEDULER_INVOKER_EMAIL` — exact email of the Cloud Scheduler invoker service account verified by the OIDC bearer check.
   - `CLOUD_RUN_AUDIENCE` — exact HTTPS URL of the deployed Cloud Run service (verified as the OIDC token `aud`).
   - `FIREBASE_PROJECT_ID` — `smooth-streamer-2c43l` (or your new user-owned project ID).
   - `FIRESTORE_DATABASE_ID` — `ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc` (or your target database ID).
4. **Required IAM Roles (Least Privilege — never Owner/Editor)**:
   - **Scanner runtime SA** (`sarkaripath-scanner-sa`):
     - `roles/datastore.user` (read `/sources`, `/users`, `/jobs`, `/jobHashes`; write `/jobs`, `/jobHashes`, `/scanRuns`, `/users/{uid}/notifications`)
     - `roles/secretmanager.secretAccessor` (only if reading `GEMINI_API_KEY`)
   - **Scheduler invoker SA** (`sarkaripath-scheduler-sa`):
     - `roles/run.invoker` (on the Cloud Run scanner service only — not project-wide)

---

## 3. Production `FirestoreScannerRepository` Adapter (For Upgraded Project Only)

After upgrading out of Starter Tier, install `firebase-admin` and `google-auth-library` in the dedicated Cloud Run deployment package (not inside the Starter Tier frontend app), and implement the `ScannerRepository` contract:

```ts
// Run ONLY in your upgraded Blaze / Cloud Run deployment.
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { OAuth2Client } from 'google-auth-library';
import type {
  DailyUserAlert,
  RegisteredUserRecord,
  ScannerRepository,
  ScanRunRecord,
} from './scannerConfig';
import type { JobNotification } from '../../src/types';

const projectId = process.env.FIREBASE_PROJECT_ID!;
const databaseId = process.env.FIRESTORE_DATABASE_ID!;

const app = getApps().length ? getApp() : initializeApp({ projectId });
const db = databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);
const oidcClient = new OAuth2Client();

export async function verifySchedulerOidc(token: string): Promise<boolean> {
  const audience = process.env.CLOUD_RUN_AUDIENCE;
  const expectedEmail = process.env.SCHEDULER_INVOKER_EMAIL;
  if (!audience || !expectedEmail) return false;
  const ticket = await oidcClient.verifyIdToken({ idToken: token, audience });
  const payload = ticket.getPayload();
  return Boolean(payload?.email_verified && payload.email === expectedEmail);
}

export const firestoreScannerRepository: ScannerRepository = {
  async listExistingJobs() {
    const snap = await db.collection('jobs').get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<JobNotification, 'id'>) }));
  },
  async listKnownContentHashes() {
    const snap = await db.collection('jobHashes').get();
    return new Set(snap.docs.map((d) => d.id));
  },
  async upsertJob(job, contentHash) {
    const nowTs = Timestamp.now();
    const docRef = db.collection('jobs').doc(job.id);
    const existing = await docRef.get();
    const payload = {
      ...job,
      createdAt: existing.exists && existing.data()?.createdAt instanceof Timestamp
        ? existing.data()!.createdAt
        : nowTs,
      updatedAt: nowTs,
    };
    const batch = db.batch();
    batch.set(docRef, payload, { merge: true });
    if (contentHash) {
      batch.set(db.collection('jobHashes').doc(contentHash), {
        jobId: job.id,
        updatedAt: nowTs,
      });
    }
    await batch.commit();
  },
  async recordScanRun(run: ScanRunRecord) {
    await db.collection('scanRuns').doc(run.runId).set(run);
  },
  async listRegisteredUsers(): Promise<RegisteredUserRecord[]> {
    const usersSnap = await db.collection('users').get();
    const out: RegisteredUserRecord[] = [];
    for (const userDoc of usersSnap.docs) {
      const [existingSnap, trackedSnap] = await Promise.all([
        userDoc.ref.collection('notifications').select().get(),
        userDoc.ref.collection('trackedJobs').get(),
      ]);
      const trackedStages: Record<string, { stage: string; reminderEnabled: boolean }> = {};
      for (const t of trackedSnap.docs) {
        const d = t.data();
        trackedStages[t.id] = {
          stage: String(d.stage ?? 'none'),
          reminderEnabled: Boolean(d.reminderEnabled),
        };
      }
      out.push({
        uid: userDoc.id,
        profile: userDoc.data() as RegisteredUserRecord['profile'],
        trackedStages,
        existingAlertIds: new Set(existingSnap.docs.map((d) => d.id)),
      });
    }
    return out;
  },
  async saveUserAlerts(alerts: DailyUserAlert[]) {
    let saved = 0;
    for (const alert of alerts) {
      const ref = db.collection('users').doc(alert.userId).collection('notifications').doc(alert.id);
      try {
        await ref.create(alert); // atomic: fails with ALREADY_EXISTS on duplicates
        saved++;
      } catch (err: unknown) {
        const code = (err as { code?: number | string })?.code;
        if (code !== 6 && code !== 'already-exists') throw err;
      }
    }
    return saved;
  },
};
```

> **Note:** Wire `createHealthHandler()` on `GET /healthz` and `createDiscoveryHttpHandler({ repository: firestoreScannerRepository, verifyBearerToken: verifySchedulerOidc })` on `POST /internal/run-discovery` inside a small `express()` server listening on `process.env.PORT || 8080`.

---

## 4. Required Future `firestore.rules` Changes (Not Applied Yet)

No rules were modified in this turn. Before reading persisted alerts from the frontend app, review and add:
1. `/users/{userId}/notifications/{alertId}`: allow owner `get`/`list` and `update` only on `read` / `updatedAt`; deny client `create`/`delete` (written by Admin SDK only).
2. `/jobHashes/{hashId}`: keep default-deny (`allow read, write: if false;`) since only the backend scanner reads/writes it.
3. Update `firebase-blueprint.json` and test with the Firebase Local Emulator Suite before deploying rules.

---

## 5. Exact Deployment Commands (Do NOT Run Until Approved & Upgraded)

Replace `<PROJECT_ID>`, `<REGION>` (e.g. `asia-south1`), and `<CONTACT_EMAIL>`:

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

# 2. Create dedicated least-privilege service accounts
gcloud iam service-accounts create sarkaripath-scanner-sa \
  --display-name="SarkariPath Daily Scanner Runtime"
gcloud iam service-accounts create sarkaripath-scheduler-sa \
  --display-name="SarkariPath Cloud Scheduler Invoker"

# 3. Grant Firestore access to the scanner runtime service account
gcloud projects add-iam-policy-binding <PROJECT_ID> \
  --member="serviceAccount:sarkaripath-scanner-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/datastore.user"

# 4. (Optional) Store Gemini API key in Secret Manager for fallback extraction
printf '%s' "$GEMINI_API_KEY" | gcloud secrets create gemini-api-key --data-file=-
gcloud secrets add-iam-policy-binding gemini-api-key \
  --member="serviceAccount:sarkaripath-scanner-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/secretmanager.secretAccessor"

# 5. Deploy Cloud Run service (private — no public unauthenticated access)
gcloud run deploy sarkaripath-scanner \
  --source . \
  --region=<REGION> \
  --service-account="sarkaripath-scanner-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --no-allow-unauthenticated \
  --memory=1Gi \
  --timeout=540 \
  --max-instances=1 \
  --set-env-vars="FIREBASE_PROJECT_ID=<PROJECT_ID>,FIRESTORE_DATABASE_ID=ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc,SCANNER_CONTACT_EMAIL=<CONTACT_EMAIL>,SCHEDULER_INVOKER_EMAIL=sarkaripath-scheduler-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --set-secrets="GEMINI_API_KEY=gemini-api-key:latest"

# 6. Save service URL and grant invoker role ONLY to the scheduler SA
SERVICE_URL=$(gcloud run services describe sarkaripath-scanner --region=<REGION> --format='value(status.url)')
gcloud run services update sarkaripath-scanner --region=<REGION> \
  --update-env-vars="CLOUD_RUN_AUDIENCE=$SERVICE_URL"
gcloud run services add-iam-policy-binding sarkaripath-scanner \
  --region=<REGION> \
  --member="serviceAccount:sarkaripath-scheduler-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --role="roles/run.invoker"

# 7. Schedule daily execution at 6:00 PM IST (0 18 * * * Asia/Kolkata)
gcloud scheduler jobs create http sarkaripath-daily-discovery \
  --location=<REGION> \
  --schedule="0 18 * * *" \
  --time-zone="Asia/Kolkata" \
  --uri="$SERVICE_URL/internal/run-discovery" \
  --http-method=POST \
  --message-body='{"onlyAutomatable":true,"enablePdfExtraction":true,"enableGeminiExtraction":false}' \
  --headers="Content-Type=application/json" \
  --oidc-service-account-email="sarkaripath-scheduler-sa@<PROJECT_ID>.iam.gserviceaccount.com" \
  --oidc-token-audience="$SERVICE_URL"
```

---

## 6. Operational Rollout Checklist

1. Seed `/sources` from `src/data/officialSources.ts` and test each of the 8 `Permitted HTML` sources one at a time for `robots.txt` rules, JS-only rendering, and CAPTCHA gates.
2. Add official RSS/JSON `feedUrl`s wherever a government portal provides one.
3. For notification delivery beyond in-app alerts, integrate Firebase Cloud Messaging (web push) or a verified transactional email provider (storing credentials in Secret Manager) inside `onRunComplete`.
4. Monitor `/scanRuns` and `Pending Verification` records for the first 7 days before enabling broader automation.
5. Keep `src/components/NotificationsView.tsx` showing honest scanner status until daily runs are live and verified.
