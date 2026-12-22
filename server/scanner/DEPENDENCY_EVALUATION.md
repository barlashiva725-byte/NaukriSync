# Dependency & Package Evaluation (Phase 3)

Verified against official docs, npm registries, and licenses before adding packages.

| Package / Project | Actual Purpose | License | Install Decision | Rationale |
| --- | --- | --- | --- | --- |
| **Colibri** (`github.com/colibri-hq/colibri`, `@colibri-hq/sdk`, `@colibri-hq/pdf`) | Self-hosted ebook library manager (SvelteKit + PostgreSQL 15+ + S3/MinIO) alternative to Calibre. `@colibri-hq/pdf` is a PDF.js wrapper. | **AGPL v3.0** (strong copyleft) | **Do NOT install** | Wrong domain (ebook storage requiring Postgres + S3), AGPL v3.0 imposes network copyleft obligations, and PDF parsing is already handled cleanly by `unpdf`. |
| **Career-Ops** (`@santifer/career-ops`, `github.com/career-ops-hq/career-ops`) | Single-user CLI scaffolder (`npx @santifer/career-ops init`) that creates a local Markdown workspace (`cv.md`) for AI coding assistants (Claude Code, Codex, Copilot CLI) to score private-sector job descriptions. | **MIT** | **Do NOT install** | Designed as a local personal assistant CLI rather than a multi-user Indian government recruitment crawler, PDF verifier, or Firestore backend. Our deterministic `src/utils/eligibility.ts` + `server/scanner/` pipeline already solves multi-user government eligibility rules. |
| **`unpdf`** *(installed)* | Pure-ESM PDF text extraction for Node 22 / serverless / Cloud Run with zero native dependencies. | **MIT** | **Installed** | Powers `server/scanner/pdfExtractor.ts`. Verified extracting real `%PDF-` bytes in `scripts/test-scanner-pipeline.ts`. `bun audit` reported 0 vulnerabilities. |
| **`@google/genai`** *(already installed)* | Official Gemini SDK used optionally in `server/scanner/extractor.ts` (`process.env.GEMINI_API_KEY`). | **Apache 2.0** | **Keep (optional fallback only)** | AI-assisted extractions are strictly labeled `gemini_assisted` and can never auto-promote to `Verified Official Notification`. |
| **`firebase-admin`** | Server-side Firestore / Auth / FCM Admin SDK. | **Apache 2.0** | **Deferred until Blaze upgrade** | Cannot run Firestore/Auth/Messaging Admin calls against the Google-hosted Starter Tier project (`smooth-streamer-2c43l`) due to missing IAM/Cloud Billing. `FirestoreScannerRepository` and `FcmNotificationDispatcher` are already implemented against injectable interfaces matching `firebase-admin`. |
| **`firebase-functions`** | Cloud Functions v2 HTTP/scheduled runtime. | **MIT** | **Deferred until Blaze upgrade** | Cloud Run + Cloud Scheduler (`server/scanner/cloudRunEntrypoint.ts`, `Dockerfile.cloudrun`) is already ready and requires zero lock-in to Cloud Functions until you pick Cloud Run vs. Functions v2 after upgrading. |

## Security Audit Note
- `bun audit` checked 439 packages in this workspace and reported **0 vulnerabilities**.
- No static service account keys or credentials exist in the repository.
