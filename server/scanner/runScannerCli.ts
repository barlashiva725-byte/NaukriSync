/**
 * NaukriSync — Safe Dry-Run CLI Entry Point (Stage 2 GitHub Actions Foundation)
 *
 * Reuses the existing `resolvePipelineSources()` and `runDiscoveryPipeline()`
 * implementation with `InMemoryScannerRepository` only.
 *
 * Safety defaults:
 *   - Dry-run is ALWAYS enabled (even with zero CLI args).
 *   - Live/production execution flags and env overrides are rejected (fail-closed).
 *   - Gemini AI extraction and FCM push delivery are strictly disabled.
 *   - Contains zero `firebase`, `firebase-admin`, or Firestore imports.
 *   - Produces concise, redacted JSON output only (no tokens, PII, secrets, or env dumps).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSensitiveText } from './retryPolicy';
import { SCANNER_CONFIG, type ScanSourceRecord } from './scannerConfig';
import {
  InMemoryScannerRepository,
  runDiscoveryPipeline,
  type PipelineOptions,
  type PipelineSummary,
} from './scannerService';
import { resolvePipelineSources } from './sourceRegistry';

export const DEFAULT_CLI_TIMEOUT_MS = 480_000; // 8 minutes (fits inside 10-min Actions job timeout)
export const MIN_CLI_TIMEOUT_MS = 50;
export const MAX_CLI_TIMEOUT_MS = 540_000; // 9 minutes hard ceiling

export interface OfflineFixtureResponse {
  status: number;
  contentType: string;
  body: string;
}

export interface ParsedCliArgs {
  help: boolean;
  dryRun: true;
  offline: boolean;
  onlyAutomatable: boolean;
  enablePdfExtraction: boolean;
  timeoutMs: number;
}

export interface RedactedCliSummary {
  ok: boolean;
  mode: 'dry_run' | 'offline_dry_run';
  repositoryType: 'in_memory';
  executionId: string;
  status: PipelineSummary['status'];
  cancelled: boolean;
  dryRun: true;
  offline: boolean;
  fixtureMode: boolean;
  networkAccessAllowed: boolean;
  blockedNetworkAttempts: number;
  fcmEnabled: false;
  geminiExtractionEnabled: false;
  pdfExtractionEnabled: boolean;
  onlyAutomatable: boolean;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  sourcesTotal: number;
  sourcesAttempted: number;
  sourcesSucceeded: number;
  sourcesFailed: number;
  sourcesSkipped: number;
  fetchesSucceeded: number;
  fetchesFailed: number;
  extractionsAttempted: number;
  extractionsSucceeded: number;
  extractionsFailed: number;
  retriesTotal: number;
  newJobs: number;
  verifiedJobs: number;
  pendingJobs: number;
  rejectedJobs: number;
  updatedJobs: number;
  duplicatesSkipped: number;
  blockedSources: string[];
  alertsCreated: number;
  errorClassifications: PipelineSummary['errorClassifications'];
  schedulerActive: false;
  autoPublishAllowed: false;
}

export interface ScannerCliOptions {
  argv?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  fetchFn?: typeof fetch;
  offlineFixtures?: Readonly<Record<string, OfflineFixtureResponse>>;
  repository?: InMemoryScannerRepository;
  sources?: ScanSourceRecord[];
  signal?: AbortSignal;
  timeoutMs?: number;
  attachProcessSignals?: boolean;
  writeOut?: (line: string) => void;
  writeErr?: (line: string) => void;
  resolveSourcesFn?: typeof resolvePipelineSources;
  runPipelineFn?: typeof runDiscoveryPipeline;
}

export interface ScannerCliResult {
  exitCode: number;
  summary: RedactedCliSummary | null;
  cancelled: boolean;
  timedOut: boolean;
  blockedNetworkAttempts?: number;
  errorMessage?: string;
}

export const OFFLINE_FIXTURE_SOURCES: readonly ScanSourceRecord[] = Object.freeze([
  Object.freeze({
    sourceId: 'src-rbi',
    organizationName: 'Reserve Bank of India (Offline Fixture)',
    shortCode: 'RBI',
    officialWebsite: 'https://opportunities.rbi.org.in',
    officialRecruitmentPage: 'https://opportunities.rbi.org.in/Scripts/Vacancies.aspx',
    feedUrl: 'https://rbi.org.in/notifications_rss.xml',
    collectionMethod: 'RSS Feed' as const,
    active: true,
  }),
]);

export const DEFAULT_OFFLINE_FIXTURES: Readonly<Record<string, OfflineFixtureResponse>> =
  Object.freeze({
    'https://rbi.org.in/robots.txt': Object.freeze({
      status: 200,
      contentType: 'text/plain; charset=utf-8',
      body: 'User-agent: *\nAllow: /\n',
    }),
    'https://rbi.org.in/notifications_rss.xml': Object.freeze({
      status: 200,
      contentType: 'application/rss+xml; charset=utf-8',
      body: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<rss version="2.0">',
        '  <channel>',
        '    <title>Reserve Bank of India — Offline Fixture Feed</title>',
        '    <link>https://rbi.org.in/notifications_rss.xml</link>',
        '    <description>Deterministic synthetic offline fixture for Stage 2 pipeline validation.</description>',
        '    <item>',
        '      <title>Direct Recruitment of Officers in Grade B (Offline Fixture) Advt OFFLINE-FIXTURE-2026-01</title>',
        '      <link>https://rbi.org.in/Scripts/Vacancies.aspx</link>',
        '      <pubDate>Mon, 28 Dec 2026 12:30:00 GMT</pubDate>',
        '      <description>Synthetic offline fixture recruitment notice. Not a live government announcement. Total Vacancies: 10.</description>',
        '    </item>',
        '  </channel>',
        '</rss>',
      ].join('\n'),
    }),
  });

const REJECTED_LIVE_FLAGS = new Set([
  '--live',
  '--no-dry-run',
  '--write',
  '--production',
  '--enable-fcm',
  '--enable-gemini',
  '--firestore',
  '--offline=false',
  '--no-offline',
  '--network',
  '--allow-network',
  '--live-fetch',
  '--fetch-live',
  '--external-fetch',
]);

let globalFetchGuardDepth = 0;
let originalGlobalFetch: typeof fetch | null = null;

function createBlockedGlobalFetch(): typeof fetch {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    throw new Error(
      `OFFLINE_NETWORK_BLOCKED: Direct network fetch blocked in offline mode: ${redactSensitiveText(rawUrl, 120)}`
    );
  };
}

function getLiveGlobalFetchRef(): typeof fetch {
  return originalGlobalFetch ?? globalThis.fetch;
}

async function withGlobalFetchBlocked<T>(
  onBlocked: (url: string) => void,
  fn: () => Promise<T>
): Promise<T> {
  if (globalFetchGuardDepth === 0) {
    originalGlobalFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
          ? input.toString()
          : input.url;
      const safeUrl = redactSensitiveText(rawUrl, 120) || 'unknown';
      onBlocked(safeUrl);
      throw new Error(
        `OFFLINE_NETWORK_BLOCKED: Direct network fetch blocked in offline mode: ${safeUrl}`
      );
    };
  }
  globalFetchGuardDepth++;
  try {
    return await fn();
  } finally {
    globalFetchGuardDepth--;
    if (globalFetchGuardDepth === 0 && originalGlobalFetch) {
      globalThis.fetch = originalGlobalFetch;
      originalGlobalFetch = null;
    }
  }
}

export function getOfflineFixtureSources(onlyAutomatable: boolean): ScanSourceRecord[] {
  const mapped = OFFLINE_FIXTURE_SOURCES.map((s) => ({ ...s }));
  return onlyAutomatable
    ? mapped.filter((s) => s.active && s.collectionMethod !== 'Manual PDF Review')
    : mapped;
}

export function createOfflineFixtureFetch(
  fixtures: Readonly<Record<string, OfflineFixtureResponse>> = DEFAULT_OFFLINE_FIXTURES,
  onBlocked?: (url: string) => void
): { fetchFn: typeof fetch; getBlockedUrls: () => string[] } {
  const blockedUrls: string[] = [];
  const fetchFn: typeof fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const fixture = Object.prototype.hasOwnProperty.call(fixtures, rawUrl)
      ? fixtures[rawUrl]
      : undefined;

    if (!fixture) {
      const safeUrl = redactSensitiveText(rawUrl, 120) || 'unknown';
      blockedUrls.push(safeUrl);
      onBlocked?.(safeUrl);
      throw new Error(
        `OFFLINE_NETWORK_BLOCKED: External HTTP request blocked in offline mode: ${safeUrl}`
      );
    }

    if (
      !Number.isInteger(fixture.status) ||
      fixture.status < 100 ||
      fixture.status > 599 ||
      typeof fixture.body !== 'string' ||
      typeof fixture.contentType !== 'string'
    ) {
      const safeUrl = redactSensitiveText(rawUrl, 120) || 'unknown';
      blockedUrls.push(safeUrl);
      onBlocked?.(safeUrl);
      throw new Error(
        `OFFLINE_FIXTURE_INVALID: Deterministic offline fixture is invalid for ${safeUrl}`
      );
    }

    const response = new Response(fixture.body, {
      status: fixture.status,
      headers: { 'content-type': fixture.contentType },
    });
    Object.defineProperty(response, 'url', { value: rawUrl, enumerable: true });
    return response;
  };

  return {
    fetchFn,
    getBlockedUrls: () => [...blockedUrls],
  };
}

function assertSafeDryRunEnv(env: Readonly<Record<string, string | undefined>>): {
  offline: boolean;
  explicitlyDisabledOffline: boolean;
} {
  const mode = env.SCANNER_MODE?.trim().toLowerCase();
  if (mode && mode !== 'dry-run' && mode !== 'dry_run' && mode !== 'offline') {
    throw new Error('LIVE_EXECUTION_REJECTED: SCANNER_MODE must be dry-run or offline in Stage 2.');
  }
  const dryRunEnv = env.DRY_RUN?.trim().toLowerCase();
  if (dryRunEnv && dryRunEnv !== 'true' && dryRunEnv !== '1') {
    throw new Error('LIVE_EXECUTION_REJECTED: DRY_RUN cannot be disabled in Stage 2.');
  }
  const offlineEnv = env.OFFLINE_MODE?.trim().toLowerCase();
  if (
    offlineEnv &&
    offlineEnv !== 'true' &&
    offlineEnv !== '1' &&
    offlineEnv !== 'false' &&
    offlineEnv !== '0'
  ) {
    throw new Error('INVALID_ARGUMENT: OFFLINE_MODE must be true or false when set.');
  }
  const explicitlyDisabledOffline = offlineEnv === 'false' || offlineEnv === '0';
  if (mode === 'offline' && explicitlyDisabledOffline) {
    throw new Error('INCOMPATIBLE_OPTIONS: SCANNER_MODE=offline conflicts with OFFLINE_MODE=false.');
  }
  const allowNetwork = env.ALLOW_NETWORK?.trim().toLowerCase();
  if (allowNetwork && allowNetwork !== 'false' && allowNetwork !== '0') {
    throw new Error('LIVE_EXECUTION_REJECTED: ALLOW_NETWORK cannot be enabled in Stage 2.');
  }
  const fcmEnv = env.ENABLE_FCM?.trim().toLowerCase();
  if (fcmEnv && fcmEnv !== 'false' && fcmEnv !== '0') {
    throw new Error('FCM_DISABLED: Push notifications are disabled in Stage 2.');
  }
  const geminiEnv = env.ENABLE_GEMINI_EXTRACTION?.trim().toLowerCase();
  if (geminiEnv && geminiEnv !== 'false' && geminiEnv !== '0') {
    throw new Error('GEMINI_DISABLED: AI extraction is disabled in Stage 2.');
  }
  return {
    offline: mode === 'offline' || offlineEnv === 'true' || offlineEnv === '1',
    explicitlyDisabledOffline,
  };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let help = false;
  let offline = false;
  let onlyAutomatable = false;
  let enablePdfExtraction = true;
  let timeoutMs = DEFAULT_CLI_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i].trim();
    if (!raw) continue;

    if (raw === '--help' || raw === '-h') {
      help = true;
      continue;
    }
    if (raw === '--dry-run' || raw === '--dry-run=true') {
      continue;
    }
    if (raw === '--offline' || raw === '--offline=true') {
      offline = true;
      continue;
    }
    if (raw === '--dry-run=false' || REJECTED_LIVE_FLAGS.has(raw)) {
      throw new Error(`LIVE_EXECUTION_REJECTED: Flag "${redactSensitiveText(raw, 40)}" is disallowed in Stage 2.`);
    }
    if (raw === '--only-automatable') {
      onlyAutomatable = true;
      continue;
    }
    if (raw === '--no-pdf') {
      enablePdfExtraction = false;
      continue;
    }
    if (raw.startsWith('--timeout-ms=')) {
      const value = Number(raw.slice('--timeout-ms='.length));
      if (!Number.isFinite(value) || value < MIN_CLI_TIMEOUT_MS || value > MAX_CLI_TIMEOUT_MS) {
        throw new Error(
          `INVALID_ARGUMENT: --timeout-ms must be between ${MIN_CLI_TIMEOUT_MS} and ${MAX_CLI_TIMEOUT_MS}.`
        );
      }
      timeoutMs = Math.floor(value);
      continue;
    }
    if (raw === '--timeout-ms') {
      const next = argv[++i];
      const value = Number(next);
      if (!next || !Number.isFinite(value) || value < MIN_CLI_TIMEOUT_MS || value > MAX_CLI_TIMEOUT_MS) {
        throw new Error(
          `INVALID_ARGUMENT: --timeout-ms must be between ${MIN_CLI_TIMEOUT_MS} and ${MAX_CLI_TIMEOUT_MS}.`
        );
      }
      timeoutMs = Math.floor(value);
      continue;
    }

    throw new Error(`INVALID_ARGUMENT: Unsupported flag "${redactSensitiveText(raw, 40)}".`);
  }

  return {
    help,
    dryRun: true,
    offline,
    onlyAutomatable,
    enablePdfExtraction,
    timeoutMs,
  };
}

export function buildRedactedCliSummary(
  summary: PipelineSummary,
  meta: {
    sourcesTotal: number;
    onlyAutomatable: boolean;
    pdfExtractionEnabled: boolean;
    offline: boolean;
    fixtureMode: boolean;
    blockedNetworkAttempts: number;
  }
): RedactedCliSummary {
  const safeBlocked = summary.blockedSources
    .slice(0, 25)
    .map((id) => redactSensitiveText(id, 64))
    .filter(Boolean);

  return {
    ok: !summary.cancelled && summary.status !== 'failed' && meta.blockedNetworkAttempts === 0,
    mode: meta.offline ? 'offline_dry_run' : 'dry_run',
    repositoryType: 'in_memory',
    executionId: redactSensitiveText(summary.executionId, 80),
    status: summary.status,
    cancelled: summary.cancelled,
    dryRun: true,
    offline: meta.offline,
    fixtureMode: meta.fixtureMode,
    networkAccessAllowed: !meta.offline,
    blockedNetworkAttempts: meta.blockedNetworkAttempts,
    fcmEnabled: false,
    geminiExtractionEnabled: false,
    pdfExtractionEnabled: meta.pdfExtractionEnabled,
    onlyAutomatable: meta.onlyAutomatable,
    startedAt: summary.startedAt,
    completedAt: summary.completedAt,
    durationMs: summary.durationMs,
    sourcesTotal: meta.sourcesTotal,
    sourcesAttempted: summary.sourcesAttempted,
    sourcesSucceeded: summary.sourcesSucceeded,
    sourcesFailed: summary.sourcesFailed,
    sourcesSkipped: summary.sourcesSkipped,
    fetchesSucceeded: summary.fetchesSucceeded,
    fetchesFailed: summary.fetchesFailed,
    extractionsAttempted: summary.extractionsAttempted,
    extractionsSucceeded: summary.extractionsSucceeded,
    extractionsFailed: summary.extractionsFailed,
    retriesTotal: summary.retriesTotal,
    newJobs: summary.newJobs,
    verifiedJobs: summary.verifiedJobs,
    pendingJobs: summary.pendingJobs,
    rejectedJobs: summary.rejectedJobs,
    updatedJobs: summary.updatedJobs,
    duplicatesSkipped: summary.duplicatesSkipped,
    blockedSources: safeBlocked,
    alertsCreated: summary.alertsCreated,
    errorClassifications: summary.errorClassifications,
    schedulerActive: false,
    autoPublishAllowed: false,
  };
}

function getUsageText(): string {
  return JSON.stringify({
    usage: 'tsx server/scanner/runScannerCli.ts [--offline] [--dry-run] [--only-automatable] [--no-pdf] [--timeout-ms <ms>]',
    mode: 'dry_run_only',
    notes: [
      'Dry-run is always enforced using InMemoryScannerRepository.',
      'Use --offline (or SCANNER_MODE=offline) for deterministic in-memory fixtures with all network requests blocked.',
      'Live Firestore writes, FCM notifications, and Gemini AI extraction are disabled in Stage 2.',
    ],
  });
}

function redactErrorReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown scanner CLI error');
  return redactSensitiveText(raw, 240) || 'Scanner CLI failed';
}

export async function runScannerCli(options: ScannerCliOptions = {}): Promise<ScannerCliResult> {
  const writeOut = options.writeOut ?? ((line: string) => console.log(line));
  const writeErr = options.writeErr ?? ((line: string) => console.error(line));
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const resolveSourcesFn = options.resolveSourcesFn ?? resolvePipelineSources;
  const runPipelineFn = options.runPipelineFn ?? runDiscoveryPipeline;

  let parsed: ParsedCliArgs;
  let effectiveOffline = false;
  try {
    const envFlags = assertSafeDryRunEnv(env);
    parsed = parseCliArgs(argv);
    if (parsed.offline && envFlags.explicitlyDisabledOffline) {
      throw new Error('INCOMPATIBLE_OPTIONS: --offline conflicts with OFFLINE_MODE=false.');
    }
    effectiveOffline = parsed.offline || envFlags.offline;
    if (effectiveOffline && options.fetchFn && options.fetchFn === getLiveGlobalFetchRef()) {
      throw new Error(
        'OFFLINE_NETWORK_BLOCKED: Live global fetch cannot be injected in offline mode.'
      );
    }
  } catch (err) {
    const errorMessage = redactErrorReason(err);
    writeErr(
      JSON.stringify({
        ok: false,
        mode: effectiveOffline ? 'offline_dry_run' : 'dry_run',
        offline: effectiveOffline,
        cancelled: false,
        timedOut: false,
        error: errorMessage,
        schedulerActive: false,
        autoPublishAllowed: false,
      })
    );
    return { exitCode: 1, summary: null, cancelled: false, timedOut: false, errorMessage };
  }

  if (parsed.help) {
    writeOut(getUsageText());
    return { exitCode: 0, summary: null, cancelled: false, timedOut: false };
  }

  const effectiveTimeoutMs =
    options.timeoutMs !== undefined
      ? Math.max(MIN_CLI_TIMEOUT_MS, Math.min(Math.floor(options.timeoutMs), MAX_CLI_TIMEOUT_MS))
      : parsed.timeoutMs;

  const repository = options.repository ?? new InMemoryScannerRepository();
  const abortController = new AbortController();
  let timedOut = false;
  let signalExitCode = 1;
  const blockedNetworkUrls: string[] = [];
  const recordBlockedUrl = (url: string) => {
    blockedNetworkUrls.push(redactSensitiveText(url, 120) || 'unknown');
  };

  const triggerAbort = (reason: Error, code = 1, isTimeout = false) => {
    if (isTimeout) timedOut = true;
    signalExitCode = code;
    if (!abortController.signal.aborted) {
      abortController.abort(reason);
    }
  };

  const onSigInt = () => {
    triggerAbort(new Error('EXECUTION_CANCELLED: received SIGINT'), 130);
  };
  const onSigTerm = () => {
    triggerAbort(new Error('EXECUTION_CANCELLED: received SIGTERM'), 143);
  };
  const onExternalAbort = () => {
    const reason =
      options.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error('EXECUTION_CANCELLED: external abort signal');
    triggerAbort(reason, 1);
  };

  if (options.attachProcessSignals !== false) {
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timeoutHandle = setTimeout(() => {
    triggerAbort(new Error(`EXECUTION_TIMEOUT: exceeded ${effectiveTimeoutMs}ms`), 124, true);
  }, effectiveTimeoutMs);

  let onAbortReject: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbortReject = () => {
      reject(
        abortController.signal.reason instanceof Error
          ? abortController.signal.reason
          : new Error('EXECUTION_CANCELLED: scanner execution aborted')
      );
    };
    if (abortController.signal.aborted) {
      onAbortReject();
    } else {
      abortController.signal.addEventListener('abort', onAbortReject, { once: true });
    }
  });

  const executePipeline = async (): Promise<ScannerCliResult> => {
    const fixtureMode = effectiveOffline && !options.sources;
    const sources = options.sources
      ? options.sources
      : effectiveOffline
      ? getOfflineFixtureSources(parsed.onlyAutomatable)
      : (
          await Promise.race([
            resolveSourcesFn(repository, { onlyAutomatable: parsed.onlyAutomatable }),
            abortPromise,
          ])
        ).sources;

    let effectiveFetchFn = options.fetchFn;
    if (effectiveOffline) {
      const fixtureFetch = createOfflineFixtureFetch(
        options.offlineFixtures ?? DEFAULT_OFFLINE_FIXTURES,
        recordBlockedUrl
      );
      effectiveFetchFn = options.fetchFn ?? fixtureFetch.fetchFn;
    }

    const pipelineOptions: PipelineOptions = {
      dryRun: true,
      enableGeminiExtraction: false,
      enablePdfExtraction: parsed.enablePdfExtraction,
      respectRobotsTxt: SCANNER_CONFIG.compliance.respectRobotsTxt,
      trigger: 'manual_local',
      signal: abortController.signal,
      ...(effectiveFetchFn
        ? { fetchFn: effectiveFetchFn }
        : effectiveOffline
        ? { fetchFn: createBlockedGlobalFetch() }
        : {}),
    };

    const rawSummary = await Promise.race([
      runPipelineFn(sources, repository, pipelineOptions),
      abortPromise,
    ]);

    const blockedCount = blockedNetworkUrls.length;
    const redacted = buildRedactedCliSummary(rawSummary, {
      sourcesTotal: sources.length,
      onlyAutomatable: parsed.onlyAutomatable,
      pdfExtractionEnabled: parsed.enablePdfExtraction,
      offline: effectiveOffline,
      fixtureMode,
      blockedNetworkAttempts: blockedCount,
    });

    if (rawSummary.cancelled || abortController.signal.aborted) {
      const code = timedOut ? 124 : signalExitCode || 1;
      writeErr(JSON.stringify(redacted));
      return {
        exitCode: code,
        summary: redacted,
        cancelled: true,
        timedOut,
        blockedNetworkAttempts: blockedCount,
        errorMessage: timedOut ? `EXECUTION_TIMEOUT: exceeded ${effectiveTimeoutMs}ms` : 'EXECUTION_CANCELLED',
      };
    }

    if (blockedCount > 0) {
      const errorMessage = `OFFLINE_NETWORK_BLOCKED: Blocked ${blockedCount} non-fixture network attempt(s) in offline mode.`;
      writeErr(JSON.stringify({ ...redacted, error: errorMessage }));
      return {
        exitCode: 1,
        summary: redacted,
        cancelled: false,
        timedOut: false,
        blockedNetworkAttempts: blockedCount,
        errorMessage,
      };
    }

    if (rawSummary.status === 'failed') {
      writeErr(JSON.stringify(redacted));
      return {
        exitCode: 1,
        summary: redacted,
        cancelled: false,
        timedOut: false,
        blockedNetworkAttempts: blockedCount,
      };
    }

    writeOut(JSON.stringify(redacted));
    return {
      exitCode: 0,
      summary: redacted,
      cancelled: false,
      timedOut: false,
      blockedNetworkAttempts: blockedCount,
    };
  };

  try {
    return effectiveOffline
      ? await withGlobalFetchBlocked(recordBlockedUrl, executePipeline)
      : await executePipeline();
  } catch (err) {
    const errorMessage = redactErrorReason(err);
    const isCancelled =
      abortController.signal.aborted ||
      errorMessage.includes('EXECUTION_CANCELLED:') ||
      errorMessage.includes('EXECUTION_TIMEOUT:');
    const exitCode = timedOut || errorMessage.includes('EXECUTION_TIMEOUT:')
      ? 124
      : isCancelled
      ? signalExitCode || 1
      : 1;
    writeErr(
      JSON.stringify({
        ok: false,
        mode: effectiveOffline ? 'offline_dry_run' : 'dry_run',
        repositoryType: 'in_memory',
        cancelled: isCancelled,
        timedOut: timedOut || errorMessage.includes('EXECUTION_TIMEOUT:'),
        dryRun: true,
        offline: effectiveOffline,
        networkAccessAllowed: !effectiveOffline,
        blockedNetworkAttempts: blockedNetworkUrls.length,
        fcmEnabled: false,
        geminiExtractionEnabled: false,
        error: errorMessage,
        schedulerActive: false,
        autoPublishAllowed: false,
      })
    );
    return {
      exitCode,
      summary: null,
      cancelled: isCancelled,
      timedOut: timedOut || errorMessage.includes('EXECUTION_TIMEOUT:'),
      blockedNetworkAttempts: blockedNetworkUrls.length,
      errorMessage,
    };
  } finally {
    clearTimeout(timeoutHandle);
    if (onAbortReject) {
      abortController.signal.removeEventListener('abort', onAbortReject);
    }
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
    if (options.attachProcessSignals !== false) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMainModule) {
  void runScannerCli().then((result) => {
    process.exitCode = result.exitCode;
  });
}
