# NaukriSync

**Independent Indian Government-Job Discovery & Personalized Eligibility Tracker**

> **Transparency Notice:** NaukriSync is an independent career-discovery platform and is **not** affiliated with, endorsed by, or operated by UPSC, SSC, Indian Railways, IBPS, or any Central or State government agency. Always verify final eligibility rules and submit applications directly on the official recruitment portal linked in each notification.

---

## Live Links & Repository

| Resource | URL |
| :--- | :--- |
| **Shared Web App Preview** | https://ais-pre-u2uho74z57hutx6lhobdnt-436628555920.asia-east1.run.app |
| **GitHub Repository** | https://github.com/barlashiva725-byte/NaukriSync |
| **GitHub Releases (Android APK)** | https://github.com/barlashiva725-byte/NaukriSync/releases _(no APK attached yet — web app only in this repo)_ |

---

## System Architecture Graph

```mermaid
flowchart LR
  subgraph Client["NaukriSync Web App (React 19 + Vite + Tailwind CSS 4)"]
    Landing["Landing Page"]
    Auth["Firebase Auth\n(Email / Password / Google)"]
    Dash["Dashboard & Filters"]
    Detail["Job Detail & Eligibility Breakdown"]
    Profile["Profile Setup & Review Modal"]
    Tracker["Application Tracker & CSV Export"]
    Notif["Notification Centre"]
    Sources["Official Source Directory (36 Portals)"]
    Admin["Admin Operations Console"]
  end

  subgraph Firebase["Firebase Backend (Firestore + Security Rules)"]
    UsersDB[("users/{uid}\nProfile, Tracked Jobs, Read States")]
    JobsDB[("jobs/{jobId}\nVerified / Pending / Expired Records")]
    AdminsDB[("admins/{uid}\nServer-Verified Allowlist")]
    SourcesDB[("sources/{sourceId}\nPortal Registry")]
    Rules["firestore.rules\nRole & Evidence Gate"]
  end

  subgraph Scanner["Automated Scanner Backend (server/scanner/ — Ready for Cloud Run)"]
    Registry["Official Source Registry\n(Strict Exact-Host Allowlist)"]
    Adapters["Source Adapters\n(RSS / Atom / Two-Hop HTML / Portal)"]
    PDF["PDF Extractor (unpdf)\n+ Robots.txt & Redirect Guards"]
    Verifier["Deterministic Verifier\n+ Optional Gemini Assist"]
  end

  Landing --> Auth --> Dash
  Dash --> Detail
  Dash --> Profile
  Dash --> Tracker
  Dash --> Notif
  Dash --> Sources
  Dash --> Admin

  Client <--> Rules
  Rules <--> UsersDB
  Rules <--> JobsDB
  Rules <--> AdminsDB
  Rules <--> SourcesDB

  Registry --> Adapters --> PDF --> Verifier
  Verifier -. "Planned scheduled Cloud Run sync" .-> JobsDB
  Verifier -. "Read-only source status" .-> SourcesDB
```

---

## Tailwind CSS Design System & Colour Palette

NaukriSync uses a calm, high-contrast **Light & Dark** palette built with **Tailwind CSS v4** (`@custom-variant dark`). Every normal text combination passes **WCAG 2.2 AA (≥ 4.5:1)** and every status indicator pairs **icon + text + colour** (never colour alone).

### Brand & Semantic Colours

| Role | Light Hex | Dark Hex | Usage |
| :--- | :--- | :--- | :--- |
| **Brand Navy** | `#142D4E` | `#F1F5F9` | Logo mark, navigation titles, primary headings |
| **Primary Blue** | `#2563EB` | `#2563EB` | Primary buttons (`#FFFFFF` text = **5.17:1**), hover `#1D4ED8` |
| **Link / Accent Blue** | `#1D4ED8` | `#60A5FA` | Active links, selected filters, focus rings |
| **Secondary Teal** | `#0F766E` | `#2DD4BF` | Trust callouts, admin active indicator |
| **Success (Eligible / Verified)** | `#15803D` | `#4ADE80` | Confirmed official notices & passed checks |
| **Warning (Pending / Manual)** | `#B45309` | `#FBBF24` | Manual verification required & closing-soon dates |
| **Error (Ineligible / Alert)** | `#B91C1C` | `#FCA5A5` | Failed checks, validation errors, destructive actions |

### Surface Hierarchy

| Surface | Light Hex | Dark Hex | Usage |
| :--- | :--- | :--- | :--- |
| **Page Canvas** | `#F8FAFC` | `#111B2E` | Global background, loading states |
| **Card Surface** | `#FFFFFF` | `#18253D` | Cards, tables, modals, drawers, sidebar |
| **Elevated / Inset Surface** | `#F1F5F9` | `#1E2F4B` | Hover states, segmented tabs, secondary chips |
| **Borders & Dividers** | `#E2E8F0` / `#CBD5E1` | `#334155` / `#475569` | Hairline `gap-px` KPI grids, form controls, card borders |
| **Primary Text** | `#0F172A` | `#F1F5F9` | Headings, values, titles (**≥ 13.98:1**) |
| **Secondary Text** | `#475569` | `#CBD5E1` | Body copy, descriptions (**≥ 7.58:1**) |
| **Muted / Placeholder** | `#64748B` | `#94A3B8` | Metadata, timestamps, input placeholders (**≥ 4.76:1**) |

### Typography
- **Headings / Display:** `Bricolage Grotesque`
- **Body / UI:** `Public Sans`
- **Dates, Vacancies, Fees & IDs:** `IBM Plex Mono` (`tabular-nums`)

---

## Core Features

- **Landing Page** — Explains workflow, eligibility checks, verification tiers, independent-platform disclaimer, and accessible FAQ accordion.
- **Firebase Authentication** — Email/password registration, sign-in, password reset, email verification banner, and Google sign-in. Registration terms default unchecked.
- **Structured Profile Setup** — Personal details, DOB, category (OBC-NCL / SC / ST / EWS / PwBD / Ex-Servicemen), domicile, 10th/12th/ITI/Diploma/UG/PG education records, skills, certificates, resume link, progress bar, review-before-save modal, and unsaved-changes protection.
- **Transparent Eligibility Engine** — Rule-by-rule **Eligible / Manual Verification / Not Eligible** evaluation with exact cutoff age, category relaxations, education/branch matching, domicile checks, and applicable fee estimates (never fake percentage scores).
- **Dashboard & Job Details** — Search, multi-facet filters, sorting, pagination, keyboard-accessible rows/cards, official PDF/source/apply links, and verification history (verifier emails hidden publicly).
- **Application Tracker & CSV Export** — Save opportunities, update stages, add notes, track known estimated fees, and export `naukrisync-applications.csv`.
- **Official Source Directory** — 36 curated Indian government recruitment portals with direct official links and honest automation status.
- **Admin Operations Console** — Server-enforced `admins/{uid}` allowlist for creating, editing, verifying, publishing, expiring, cancelling, and deleting Firestore `/jobs` records with duplicate warnings, confirmation dialogs, and explicit save-error preservation.
- **Light & Dark Mode** — Automatic `prefers-color-scheme` support, persisted under `naukrisync-theme` with safe fallback migration from `sarkaripath-theme`.
- **PWA Assets** — Original `favicon.svg`, `manifest.webmanifest`, `apple-touch-icon.png`, `icon-192.png`, and `icon-512.png` (maskable & standard). _(No service worker is bundled yet; offline installability is not claimed.)_

---

## Honest Current Status

- **Web App:** Production build, TypeScript checks, ESLint security rules check, UI regression tests, and backend/scanner unit tests all pass.
- **Automated Daily Scanning:** Backend scanner architecture (`server/scanner/`) with exact-host allowlisting, `robots.txt` compliance, redirect guards, and `unpdf` extraction is built and tested offline. Scheduled Cloud Run execution is awaiting deployment.
- **Android APK:** This repository currently contains the **web SPA and TypeScript scanner backend only**—no Android/Capacitor/TWA project or signed `.apk` is built yet. To publish a downloadable APK on GitHub Releases later, wrap the published HTTPS URL using [Bubblewrap (Trusted Web Activity)](https://github.com/GoogleChromeLabs/bubblewrap) or [Capacitor](https://capacitorjs.com/), configure `/.well-known/assetlinks.json`, sign the release APK with your keystore, and upload it under **GitHub → Releases**.

---

## Local Development & Verification

```bash
# Install dependencies
npm install

# Run development server (port 3000)
npm run dev

# Type-check & production build
npm run lint
npm run build

# Run test suites
npx tsx scripts/test-ui-regressions.ts
npx tsx scripts/test-eligibility.ts
npx tsx scripts/test-job-system.ts
npx tsx scripts/test-scanner-pipeline.ts
npx tsx scripts/test-production-components.ts
npx tsx scripts/test-source-adapters.ts
npx tsx scripts/check-scanner-readiness.ts
npx eslint firestore.rules
```

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons
- **Auth & Database:** Firebase Authentication, Cloud Firestore (`firestore.rules`)
- **Scanner Backend:** Node.js / Express, TypeScript, `unpdf`, optional `@google/genai`
