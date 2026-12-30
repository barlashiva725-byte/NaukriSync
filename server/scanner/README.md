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
| `networkGuard.ts` | DNS-rebinding protection (public-IP pinning), TLS 1.2+, streaming byte caps, and bounded `gzip`/`deflate`/`br` decompression (`maxOutputLength: maxResponseBytes`) with `Accept-Encoding: identity` default. |
| `sourceIntelligence.ts` | Phase 4.11 evidence-backed official source intelligence overlay built on `OFFICIAL_SOURCES`, recording classifications, `robots.txt` observations, independent `officialIdentityVerified` and per-path `pathPermissions`, adapter capabilities, duplicate detection, and fail-closed discovery gating (`autoPublishAllowed: false`). |
| `ocrAdapter.ts` | Major Phase 4.12 modular OCR adapter interface (`UnavailableOcrAdapter` default), `native_pdf_text` vs `ocr_derived_text` vs `ai_interpreted` provenance separation, duplicate/low-confidence/language checks, and 5-engine OCR technology evaluation (`autoVerifyAllowed: false` on OCR output). |
| `sourceHealth.ts` | Major Phase 4.12 source health state machine (10 distinct health states, consecutive-failure tracking so a single error never disables a source) and declarative scheduling metadata (`schedulerActive: false`) for future Major Phase 4.14 readiness. |
| `sourceCoverageAudit.ts` | Major Phase 4.12 read-only 36-source live audit matrix (2026-12-25) and declarative automation plan overlay keeping `src/data/officialSources.ts` untouched. |
| `candidateSources.ts` | Separate catalog of 22 candidate additional official Indian government recruitment portals strictly isolated from the frozen 36 sources (`allowAutomatedDiscovery: false`, `autoPublishAllowed: false`). |

## Verification Rules (Enforced Automatically)

- **Official sources only:** Only hostnames from `OFFICIAL_SOURCES` or approved per-source extra hostnames are permitted (including redirect hops).
- **Zero bypass:** `robots.txt` Disallow rules, CAPTCHA pages, and login walls stop scanning cleanly (`skipped_policy` / `blocked_access`).
- **No fabricated or unverified publishing:** Notices missing official PDF evidence, closing date, advertisement number, generic link/organization titles (`isGenericRecruitmentTitle`), or containing AI-assisted fields remain `Pending Verification` with `isPublished: false`.
- **Boilerplate & procedural safety:** Header-scoped corrigendum/cancellation/extension checks avoid false positives from late-page legal clauses; SBI, Kerala PSC, IBPS, UPPSC, ISRO, and CSIR adapters filter post-application procedural documents (results, interview schedules, response sheets, admit cards).
- **Sample isolation:** `Sample / Demo Data` records are never promoted to `Verified Official Notification` and are excluded from automated personalized match alerts.
- **No duplicate notices or alerts:** Content hashing + duplicate catalog matching prevent duplicate job records; deterministic alert IDs prevent repeat daily notifications.

## Phase 4.12 Controlled Live Validation Notes

- Validated read-only (`dryRun` / `InMemoryScannerRepository`, zero Firestore writes) across the six eligible sources (`src-ibps`, `src-sbi`, `src-isro`, `src-csir`, `src-uppsc`, `src-keralapsc`), plus listing-host-only verification on `src-indiapost`.
- Fixed gzip decompression in `networkGuard.ts` (restoring `src-sbi`: 0 → 14 notices, 14/14 PDFs extracted), Liferay `.pdf/<uuid>` URL detection in `feedParser.ts`, separator-normalized SBI filtering and two-hop `detailPdfFilter` coverage in `portalAdapters.ts`, colon-delimited title-first `advtNumber` parsing and header-scoped corrigendum detection in `extractor.ts`, and `isGenericRecruitmentTitle()` in `verifier.ts`.
- Preserved restrictions: `src-upsc` (intermittent `robots.txt` 403), `src-indiapost` (extra PDF host `503`/timeout), `src-rrb` (manual review; `rrb.indianrailways.gov.in` timed out), `src-tspsc` (`tgpsc.gov.in` `robots.txt` 403), `src-rbi` (HTTP 418), and `src-icar` (`robots.txt` 403).

## Phase 4.13 Extraction & Portal Mapping Notes

- **PDF-derived titles (`extractor.ts` + `scannerService.ts`)**: When listing anchors are generic (e.g., SBI `"English (1 MB)"`), `extractPdfRecruitmentTitle()` reads PDF pages 1–3, skips marketing banners (e.g., Global Finance award headers), promotes real headings from page 2, and preserves exact PDF page provenance plus original listing anchor text in `verificationNotes`.
- **Tabular & banking date-range extraction (`extractor.ts`)**: `extractTabularApplicationDates()` parses SBI `ONLINE REGISTRATION OF APPLICATION (AND|&) PAYMENT OF FEES: [FROM] DD.MM.YYYY TO DD.MM.YYYY` ranges and pipe/tab table rows, rejects non-application columns (`Exam`, `Interview`, `Fee Reconciliation`, `Modification`, `Representation`, `Cut-off`), and refuses to guess on conflicting dates.
- **IBPS entry-point mapping (`portalAdapters.ts`)**: Maps `/index.php/recruitment/` supplementally to verified official `/index.php/crp-updates/` on the same allowlisted `www.ibps.in` hostname (zero new hostnames), supports real CRP slugs (`management-trainees-`, `specialist-officers-`, `clerical-cadre-`, `regional-rural-bank-`), and excludes tenders/call letters/annexures.
- **UPPSC GridView1 mapping (`portalAdapters.ts`)**: `parseUppscNotificationRows()` deterministically reads server-rendered `Examination Name`, `Advertisement Number`, `Start Date`, and `Last Date` (ignoring fee reconciliation `08/01/2027`), while handling `View_Advertisement.aspx?ID=... → /default.aspx` redirects without session/auth bypass (`officialPdfUrl: ''`, kept `Pending Verification`).
- **ISRO targeted long-PDF paging (`pdfExtractor.ts`)**: Exports `selectTargetedPageNumbers(totalPages, maxPages, priorityPageNumbers?)` keeping all resource caps strictly unchanged (`src-isro`: 20, hard limit: 40, 5 MB, 15s timeout) and preserving `partial`/`truncated` status.

## Phase 4.14 Corrigendum Reconciliation, Stable Identity & TOC-Guided PDF Extraction

- **Corrigendum data model & parent relationship (`scannerConfig.ts`, `verifier.ts`, `scannerService.ts`)**:
  - `matchParentAdvertisement()` links corrigenda, deadline extensions, vacancy revisions, revised advertisements, and cancellations strictly to existing parents under the same source/organization using normalized exact advertisement numbers (`normalizeAdvtNumber()`), with PDF-URL fallback only when no conflicting advertisement number exists. **Never** links by title similarity alone.
  - Ambiguous multi-parent matches hold the amendment as `corrigendum_ambiguous` without mutating any parent; unmatched amendments hold as `corrigendum_unresolved` (never converted into standalone recruitment vacancies) and are automatically reconciled once the parent advertisement arrives in a later notice or run.
  - To stay strictly compatible with frozen `firestore.rules` and frontend schemas, `amendmentRecords`, `pendingAmendments`, `ambiguousAmendments`, and immutable `originalSnapshots` live in scanner-side maps (`InMemoryScannerRepository` and `PipelineSummary`), while job records receive only schema-valid fields (`verificationNotes`, `verificationHistory`).
- **Structured amendment extraction, history & conflict handling (`extractor.ts`, `verifier.ts`)**:
  - `extractAmendmentDetails()` extracts parent advertisement number, corrigendum identifier, explicit publication date (`dated` / `corrigendum dated` preferred over loose snippet dates), previous/revised start and closing dates, previous/revised vacancy counts, other changed fields, exact evidence snippets/page numbers, confidence, and internal conflicts.
  - Excludes misleading dates (fee reconciliation, exam, interview, modification, representation, cut-off, admit card/call letter).
  - Enforces deterministic amendment idempotency (`buildAmendmentKey()`), chronological precedence (older-dated amendments cannot roll back newer revisions), conflict holds (refuses overwrite on conflicting closing dates or vacancy counts), and non-reactivation of `Expired`/`Cancelled` jobs.
- **Stable identity & deduplication (`scannerService.ts`, `verifier.ts`)**:
  - `computeStableIdentityKey()` derives stable identity from `sourceId + normalizedAdvtNumber`, falling back to `sourceId + normalizedPdfUrl`, then `sourceId + canonicalUrl + title`.
  - `computeNoticeHash()` omits mutable `title` whenever a normalized advertisement number is present, so replacing a generic listing anchor (e.g., `"English (1 MB)"`) with a PDF-derived heading never creates a duplicate notice or changes the identity hash. Distinct advertisement numbers never merge even with identical titles.
- **HTML snippet boundary clamping (`feedParser.ts`)**:
  - `extractLinksFromHtml()` clamps each anchor's surrounding `contextSnippet` to its own `<li>`/`<tr>`/`<p>`/`<div>`/sibling `<a>` boundary (keeping same-row `<td>` cells intact) so adjacent corrigendum and parent advertisement links never bleed into each other.
- **TOC-guided PDF priority-page selection & fallbacks (`pdfExtractor.ts`)**:
  - `extractTextFromPdfBytes()` inspects embedded PDF outlines (`getOutline()`/`getPageIndex()`) and performs a bounded two-pass text TOC scan within the leading 4 pages (zero extra HTTP requests).
  - `detectPrintedPageOffset()` calibrates printed page numbers to physical PDF page indexes only when corroborated; `detectPriorityHeadingPages()` provides heading-based fallback when no TOC exists; unreliable/scrambled TOCs fall back to the exact balanced head+tail split (`selectTargetedPageNumbers()`).
  - Records `selectionStrategy`, `tocDetected`, `printedPageOffset`, `tocEntriesFound`, and per-page `pageSelectionReasons` inside `PdfCoverageSummary`. Never exceeds per-source limits (`src-isro`: 20, `src-ibps`: 25) or `HARD_MAX_PAGES = 40`, and never labels partial/truncated PDFs as complete.
- **Known limitations & manual-review cases**:
  - Unmatched or ambiguous corrigenda, conflicting dates/vacancies, scanned/image-only PDFs, UPPSC redirect-only `View_Advertisement.aspx` entries, and sources with blocked/flaky access (`src-upsc`, `src-indiapost`, `src-tspsc`, `src-rbi`, `src-icar`, `src-rrb`) remain conservatively held for manual review. `autoPublishAllowed` remains `false` for all 36 sources.

## Phase 4.15 IBPS Cycle-ID Linking, Amendment Ordering & PDF Offset Calibration

- **Canonical IBPS recruitment-cycle identifiers (`scannerConfig.ts`, `extractor.ts`, `verifier.ts`, `scannerService.ts`)**:
  - `normalizeRecruitmentCycleId()` and `extractIbpsRecruitmentCycleId()` extract and normalize official IBPS cycle IDs (`CRP-CSA-XVI`, `CRP-PO/MT-XVI`, `CRP-SPL-XVI`, `CRP-RRBs-XV`, `CRP-Clerks-XIV`) while keeping `rawRecruitmentCycleId` and source evidence intact.
  - Stored in dedicated `recruitmentCycleId` fields — kept strictly distinct from conventional `advtNumber`. Rejects bare generic words (`CRP`, `PO`, `CSA`, `RRB`) and invalid Roman numerals.
  - `matchParentAdvertisement()` performs exact `advtNumber` matching first (`linked_exact_advt`), then exact normalized `recruitmentCycleId` matching (`linked_exact_cycle`) strictly within the same source/organization without conflicting `advtNumber`s, then PDF-URL fallback (`linked_pdf_url`). Multiple matching parents return `ambiguous_multiple_parents`.
  - `computeStableIdentityKey()` uses `normAdvt` → `normCycle` → `normPdf` → `url+title`, keeping distinct cycles strictly separate.
- **Same-run deterministic amendment ordering & lifecycle safeguards (`scannerService.ts`, `verifier.ts`, `extractor.ts`)**:
  - `runDiscoveryPipeline()` processes each batch in 4 deterministic steps: (1) extract & fetch PDFs into `preparedEntries` (skipping `post_application_notice`); (2) materialize parent advertisements first, deferring `Expired` stamping when a non-conflicting same-run extension exists (`revisedApplicationEndDate >= today`); (3) reconcile amendments sorted chronologically by `amendmentPublicationDate || publicationDate || originalIndex`; (4) finalize lifecycle status & verification outcome for deferred parents.
  - `extractAmendmentDetails()` separates `parentAdvertisementDate` (`Refer to advertisement no. ... dated <DATE>`) from `amendmentPublicationDate` (preferring explicit amendment date headers, then signature-block `Date: DD.MM.YYYY`, then bare `dated` after stripping parent-ad references).
  - Stored `Expired` parents are never blindly reactivated during default reconciliation; `evaluateControlledExpiredCorrection()` documents the explicit safety rule (requires no conflicts, valid `amendmentPublicationDate <= applicationEndDate`, `revisedApplicationEndDate >= todayIST`, and yields `Pending Verification` with `isPublished: false`). `Cancelled` records are never reactivated.
- **Draft advertisement vs corrigendum classification (`extractor.ts`, `verifier.ts`)**:
  - `classifyNoticeKind()` strips future-revision boilerplate (e.g., `"ALL REVISIONS/ CORRIGENDUM (IF ANY) WILL BE HOSTED..."`, `"corrigendum, if any"`) before checking corrigendum keywords so advertisements containing standard disclaimers (such as SBI `CRPD/SCO/2026-27/29` `"FINAL DRAFT ADVERTISEMENT"`) classify as `new_notification`. Draft-followed-by-final documents sharing a normalized `advtNumber` under the same source deduplicate cleanly.
- **IBPS printed-page offset calibration (`pdfExtractor.ts`)**:
  - `calibratePrintedPageOffsetWithEvidence()` evaluates explicit `Page X of Y` and edge markers (`Page N`, `- N -`, `GO TO INDEX N`), requiring strict majority agreement and rejecting ties/conflicts with explicit reason strings and marker evidence.
  - When physical page 4 carries a single printed-page marker and offset is still unresolved (with `totalPages >= 5 && maxPages >= 6`), `extractTextFromPdfBytes()` probes **only physical page 5** (zero extra HTTP requests, strictly inside `maxPages`) before running TOC parsing. All per-source limits (`src-ibps`: 25, `src-isro`: 20, `HARD_MAX_PAGES = 40`) remain strictly enforced.
- **Known limitations & manual-review cases**:
  - Ambiguous/unmatched amendments, conflicting dates/vacancies, post-deadline extensions, scanned/image-only PDFs, and blocked/restricted sources (`src-upsc`, `src-indiapost`, `src-tspsc`, `src-rbi`, `src-icar`, `src-rrb`) remain conservatively held for manual review. `autoPublishAllowed` remains `false` for all 36 sources.

## Official Six-Major-Phase Roadmap

1. **Major Phase 4.11 – Source intelligence** (Complete.)
2. **Major Phase 4.12 – Full source coverage** (Partially complete. — all 36 sources audited read-only, separate 22-candidate catalog, OCR adapter interface & evaluation, 10-state health model, and IBPS ambiguity hardening implemented; 6/36 remain Phase 4.11 eligible while restricted/unreachable/SPA sources remain conservatively fail-closed)
3. **Major Phase 4.13 – Complete automated pipeline** (Complete. locally on offline fixtures + read-only live checks; no production Firestore writes or cloud deployment)
4. **Major Phase 4.14 – Daily automation** (Implemented and mock-tested locally; cloud scheduler/deployment BLOCKED under Stage 4 Starter Tier IAM restrictions.)
5. **Major Phase 4.15 – Personalized notifications** (Implemented and mock-tested locally; live FCM and rules activation NOT STARTED.)
6. **Major Phase 4.16 – Production readiness** (Local readiness components implemented and mock-tested; production Blaze deployment, rules/index deployment, and Stage 5+ NOT STARTED.)

## Major Phase 4.13 — IBPS Adapter Hygiene & End-to-End Pipeline Audit

- **Contextual O.M. vs advertisement filtering (`extractor.ts`)**: `classifyDocumentReference()` and `extractContextualRecruitmentAdvtNumber()` separate government Office Memoranda, file numbers, circulars, policies, and statutory/court orders (e.g., `38-16/2020-DD-III`, `F. No. ...`) into `nonRecruitmentReferences` while preserving legitimate and unfamiliar advertisement formats (`URSC:04:2026`, `CRPD/SCO/2026-27/32`, `ENG/2026/01-SPECIAL`).
- **IBPS caution & mega-menu exclusion (`portalAdapters.ts`)**: `isIbpsCautionOrNavNotice()` and `classifyIbpsListingItem()` exclude trademark/proprietary-rights caution notices, fake-offer warnings, and concatenated navigation anchors (`-->`, `OVERVIEW CAREERS TENDERS...`) while retaining genuine CRP listings, corrigenda, PwD clarifications, and vacancy annexures.
- **Vacancy annexure handling (`extractor.ts`, `verifier.ts`, `portalAdapters.ts`)**: Recognizes `vacancy_annexure` separately from proforma/certificate annexures; `extractVacancyBreakdown()` separates `declaredTotal` from `categoryWise`, `stateWise`, `regionWise`, `bankWise`, and `postWise` entries (never double-adding supplementary counts and flagging mismatches); verifier never auto-publishes an annexure as a standalone job.
- **Single bounded IBPS detail-page budget (`portalAdapters.ts`, `twoHopHtmlAdapter.ts`)**: Shares one `maxDetailPagesPerRun` budget across `/index.php/crp-updates/` (primary) and `/index.php/recruitment/` (secondary), fetches parent CRP pages before corrigenda/annexures via `prioritizeDetailItem`, deduplicates detail URLs across hubs, and records overflow URLs in `deferredDetailUrls`.
- **Cross-run persistence & recovery (`scannerConfig.ts`, `firestoreScannerRepository.ts`, `scannerService.ts`)**: Added `listAmendments`, `saveAmendment`, `listOriginalSnapshots`, and `saveOriginalSnapshot` hooks (`scanAmendments`, `scanOriginalSnapshots` collections) implemented in both `InMemoryScannerRepository` and `FirestoreScannerRepository` (zero `firebase-admin` imports). Stabilized `computeNoticeHash()` and `slugifyJobId()` with `recruitmentCycleId`, copied `recruitmentCycleId` into `OriginalJobSnapshot`, isolated individual `sweepExpiredJobs` write failures so matching/alerts continue, and hoisted per-source counters so mid-source errors preserve counts with `status: 'partial'`.
- **Four-state matching classification (`matchingService.ts`)**: Explicitly emits `eligible`, `potentially_eligible`, `ineligible`, and `insufficient_information` (when mandatory profile fields are missing and zero mandatory failures exist).

## Running Automated Tests Locally

```bash
npx tsx scripts/test-eligibility.ts
npx tsx scripts/test-job-system.ts
npx tsx scripts/test-scanner-pipeline.ts
npx tsx scripts/test-phase410-accuracy.ts
npx tsx scripts/test-phase411-source-intelligence.ts
npx tsx scripts/test-phase412-live-validation.ts
npx tsx scripts/test-phase413-extraction.ts
npx tsx scripts/test-phase414-reconciliation.ts
npx tsx scripts/test-phase415-cycle-ordering.ts
npx tsx scripts/test-major-phase413-audit.ts
npx tsx scripts/test-major-phase412-coverage.ts
```

## Notes

- No `firebase-admin` imports exist in runtime code. Do not import modules from `server/scanner/` into frontend React components.
- For production deployment instructions, see [`DEPLOYMENT.md`](./DEPLOYMENT.md).
