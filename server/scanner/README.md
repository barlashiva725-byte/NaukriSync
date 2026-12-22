# Automated Official Job Discovery Pipeline (`server/scanner/`)

This directory contains the storage-agnostic backend pipeline for discovering, validating, deduplicating, reconciling, and matching official Indian government recruitment notifications.

> **Current Status:** **Implemented and unit-tested locally — NOT deployed to a live cloud schedule.**  
> Your current Firebase project (`smooth-streamer-2c43l`) is a Starter Tier project without Cloud Billing or IAM access, so Cloud Functions / Cloud Run / Cloud Scheduler and Admin SDK Firestore writes cannot be deployed from here. See [`DEPLOYMENT.md`](./DEPLOYMENT.md) for the exact upgrade and deployment steps.

## Modules

| File | Responsibility |
| --- | --- |
| `scannerConfig.ts` | Schedule (`0 18 * * *`, `Asia/Kolkata`), HTTP/compliance limits, official hostname allowlist derived from `OFFICIAL_SOURCES`, evidence & alert types, and storage-agnostic `ScannerRepository` contract. |
| `compliance.ts` | Official Indian government URL & hostname validation (blocks unsafe schemes, credentials, loopback/private/metadata IPs, and non-official hosts), RFC 9309 `robots.txt` parser & matcher, per-domain rate limiter, and CAPTCHA/login-wall challenge detector. |
| `feedParser.ts` | Pure TypeScript parsers for RSS 2.0, Atom, Official JSON APIs, and permitted HTML notice boards. Aborts cleanly on CAPTCHA/login gates and filters every discovered link through `isAllowedOfficialUrl()`. |
| `extractor.ts` | Deterministic extraction of advertisement number, post name, vacancies, pay scale, dates, age limits & category relaxations, application fees/exemptions, education, engineering/diploma branches, and selection stages with field-level evidence snippets. Optional server-side Gemini fallback (`process.env.GEMINI_API_KEY`) never auto-verifies AI-assisted fields. |
| `verifier.ts` | Strict verification gate (`Verified Official Notification` vs `Pending Verification`, `Expired`, `Cancelled`, `Sample / Demo Data`), SHA-256 + catalog similarity deduplication, corrigendum / deadline extension / cancellation reconciliation, and daily expiration sweep. |
| `matchingService.ts` | Server-side batch matching reusing `src/utils/eligibility.ts` (`evaluateEligibility`) plus deterministic, deduplicated daily personalized alert generation (`match`, `deadline`, `corrigendum`, `status_change`). |
| `scannerService.ts` | Full orchestrator (`runDiscoveryPipeline`), redirect-validated `fetchWithRetry`, `InMemoryScannerRepository`, and legacy `dryRunScanSource` helper. |

## Verification Rules (Enforced Automatically)

- **Official sources only:** Only hostnames from `OFFICIAL_SOURCES` or `.gov.in` / `.nic.in` are permitted (including redirect hops).
- **Zero bypass:** `robots.txt` Disallow rules, CAPTCHA pages, and login walls stop scanning cleanly (`skipped_policy` / `blocked_access`).
- **No fabricated or unverified publishing:** Notices missing official PDF evidence, closing date, advertisement number, or containing AI-assisted fields remain `Pending Verification` with `isPublished: false`.
- **Sample isolation:** `Sample / Demo Data` records are never promoted to `Verified Official Notification` and are excluded from automated personalized match alerts.
- **No duplicate notices or alerts:** Content hashing + duplicate catalog matching prevent duplicate job records; deterministic alert IDs prevent repeat daily notifications.

## Running Automated Tests Locally

```bash
npx tsx scripts/test-eligibility.ts
npx tsx scripts/test-job-system.ts
npx tsx scripts/test-scanner-pipeline.ts
```

## Notes

- No `firebase-admin` imports exist in runtime code. Do not import modules from `server/scanner/` into frontend React components.
- For production deployment instructions, see [`DEPLOYMENT.md`](./DEPLOYMENT.md).
