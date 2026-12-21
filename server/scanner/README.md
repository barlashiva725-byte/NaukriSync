# SarkariPath Automated Portal Scanner (Scaffold Only — NOT Deployed)

**Status:** This backend scanner is **not deployed and not currently operational**. All job notifications bundled in the frontend are explicitly tagged as `Sample / Demo Data`, `Pending Verification`, or `Expired`.

## Target Architecture
- **Runtime:** Google Cloud Run (Node.js + `firebase-admin`, separate private service).
- **Scheduler:** Google Cloud Scheduler triggering daily at **6:00 PM IST** (`0 18 * * *`, time zone `Asia/Kolkata`).
- **Firestore Collections:**
  - `/sources/{sourceId}` — Registry of verified official Indian government recruitment portals (read-only from client).
  - `/jobs/{jobId}` — Extracted notices saved with `verificationStatus: 'Pending Verification'` and `isPublished: false` until verified, then promoted to `Verified Official Notification` + `isPublished: true`.
  - `/scanRuns/{runId}` — Execution logs and error diagnostics (client access completely denied in `firestore.rules`).

## Compliance & Safety Rules
- Respect `robots.txt` and per-domain rate limits (`minDelayBetweenSameDomainMs: 3000`).
- Prefer Official APIs, RSS feeds, and permitted HTML notice boards.
- **Never** bypass CAPTCHAs, login walls, or access restrictions; route blocked portals (e.g., SSC/CAPTCHA portals) to `Manual PDF Review`.
- Deduplicate using SHA-256 hash of `sourceId | advtNumber | title | officialUrl`.
- Flag notices containing `corrigendum`, `addendum`, `extended`, `revised`, or `cancelled` for priority review.

## Optional PDF Extraction
When adding structured extraction from official PDFs on the backend:
- Keep `GEMINI_API_KEY` strictly in server-side Cloud Run secrets (never in the frontend).
- Store extracted candidate fields with `verificationStatus: 'Pending Verification'` until verified against the source PDF before publishing.

## Required External Setup Before Going Live
1. Enable Cloud Billing, Cloud Run API, and Cloud Scheduler API on your GCP/Firebase project (`smooth-streamer-2c43l`).
2. Create a dedicated least-privilege service account with Firestore read/write access for `/sources`, `/jobs`, and `/scanRuns`.
3. Seed `/sources` from `src/data/officialSources.ts` via an Admin SDK script.
4. Build and deploy an Express/HTTP Cloud Run container wrapping `scannerService.ts` with OIDC-authenticated `POST /run-daily-scan`.
5. Configure Cloud Scheduler job:
   ```bash
   gcloud scheduler jobs create http sarkaripath-daily-scan \
     --schedule="0 18 * * *" \
     --time-zone="Asia/Kolkata" \
     --uri="https://YOUR-CLOUD-RUN-URL/run-daily-scan" \
     --http-method=POST \
     --oidc-service-account-email="YOUR-SCHEDULER-SA@smooth-streamer-2c43l.iam.gserviceaccount.com"
   ```
6. Review and test `firestore.rules` before promoting verified notices to live users.
