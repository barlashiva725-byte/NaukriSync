/**
 * Adapter connecting the curated `OFFICIAL_SOURCES` directory (`src/data/officialSources.ts`)
 * to the backend scanner's `ScanSourceRecord[]` contract.
 *
 * Also reports exact, honest coverage statistics (how many sources are eligible
 * for automated fetching vs set to `Manual PDF Review` or inactive).
 */

import { OFFICIAL_SOURCES } from '../../src/data/officialSources';
import {
  VERIFIED_DEFAULT_FEED_URLS,
  type CollectionMethod,
  type ScannerRepository,
  type ScanSourceRecord,
} from './scannerConfig';

export { VERIFIED_DEFAULT_FEED_URLS };

export interface SourceCoverageSummary {
  total: number;
  active: number;
  inactive: number;
  byMethod: Record<CollectionMethod, number>;
  withFeedUrl: number;
  automatableCount: number;
  automatableSourceIds: string[];
}

/**
 * Converts `OFFICIAL_SOURCES` entries into `ScanSourceRecord[]`, applying
 * verified official RSS `feedUrl` defaults (overridable via `feedUrlOverrides`).
 */
export function getOfficialScanSources(options?: {
  onlyAutomatable?: boolean;
  feedUrlOverrides?: Record<string, string>;
}): ScanSourceRecord[] {
  const overrides = options?.feedUrlOverrides ?? {};
  const mapped: ScanSourceRecord[] = OFFICIAL_SOURCES.map((src) => ({
    sourceId: src.sourceId,
    organizationName: src.organizationName,
    shortCode: src.shortCode,
    officialWebsite: src.officialWebsite,
    officialRecruitmentPage: src.officialRecruitmentPage,
    feedUrl: overrides[src.sourceId] || VERIFIED_DEFAULT_FEED_URLS[src.sourceId] || undefined,
    collectionMethod: src.collectionMethod,
    active: src.active,
  }));

  if (options?.onlyAutomatable) {
    return mapped.filter((s) => s.active && s.collectionMethod !== 'Manual PDF Review');
  }
  return mapped;
}

/**
 * Loads active sources from the repository (`/sources`) when available and
 * non-empty; otherwise falls back to the curated `OFFICIAL_SOURCES` directory
 * and accurately reports `origin: 'official_registry'`.
 */
export async function resolvePipelineSources(
  repository: ScannerRepository,
  options?: { onlyAutomatable?: boolean; feedUrlOverrides?: Record<string, string> }
): Promise<{ sources: ScanSourceRecord[]; origin: 'repository' | 'official_registry' }> {
  if (repository.listActiveSources) {
    const dbSources = await repository.listActiveSources();
    if (dbSources.length > 0) {
      const filtered = options?.onlyAutomatable
        ? dbSources.filter((s) => s.active && s.collectionMethod !== 'Manual PDF Review')
        : dbSources;
      return { sources: filtered, origin: 'repository' };
    }
  }
  return {
    sources: getOfficialScanSources(options),
    origin: 'official_registry',
  };
}

export function getSourceCoverageSummary(sources: ScanSourceRecord[] = getOfficialScanSources()): SourceCoverageSummary {
  const byMethod: Record<CollectionMethod, number> = {
    'Official API': 0,
    'RSS Feed': 0,
    'Permitted HTML': 0,
    'Manual PDF Review': 0,
  };
  let active = 0;
  let inactive = 0;
  let withFeedUrl = 0;
  const automatableSourceIds: string[] = [];

  for (const s of sources) {
    if (s.active) active++;
    else inactive++;
    byMethod[s.collectionMethod]++;
    if (s.feedUrl) withFeedUrl++;
    if (s.active && s.collectionMethod !== 'Manual PDF Review') {
      automatableSourceIds.push(s.sourceId);
    }
  }

  return {
    total: sources.length,
    active,
    inactive,
    byMethod,
    withFeedUrl,
    automatableCount: automatableSourceIds.length,
    automatableSourceIds,
  };
}

export {
  canSourceRunAutomatedDiscovery,
  classifyUnknownSourceCandidate,
  detectDuplicateSources,
  getAllSourceIntelligence,
  getSourceIntelligenceById,
  getSourceIntelligenceSummary,
  validateSourceIntelligenceEntry,
  type DuplicateSourceFinding,
  type NoticeFormat,
  type PathPermissionCheck,
  type RobotsObservationStatus,
  type SourceConfidence,
  type SourceIntelligenceClassification,
  type SourceIntelligenceRecord,
  type SourceIntelligenceSummary,
  type SourceJurisdiction,
  type SourceValidationResult,
} from './sourceIntelligence';

import {
  KVS_OPERATIONAL_OVERRIDE,
  PROMOTED_OPERATIONAL_SOURCES,
  getPromotedOperationalSourceById,
  type PromotedOperationalSourceRecord,
} from './expandedSources';

/**
 * Returns the expanded operational scanner registry (original 36 with verified
 * `src-kvs` migration override + promoted `cand-barc`, `cand-sci`, `cand-ongc`,
 * and listing-only `cand-pnb` = 40 total).
 * Keeps `getOfficialScanSources()` returning the exact frozen 36 sources.
 */
export function getExpandedOperationalScanSources(options?: {
  onlyAutomatable?: boolean;
  feedUrlOverrides?: Record<string, string>;
}): ScanSourceRecord[] {
  const base = getOfficialScanSources({ feedUrlOverrides: options?.feedUrlOverrides }).map((s) =>
    s.sourceId === 'src-kvs' ? { ...KVS_OPERATIONAL_OVERRIDE.source } : s
  );
  const promoted: ScanSourceRecord[] = PROMOTED_OPERATIONAL_SOURCES.map((p) => ({
    sourceId: p.sourceId,
    organizationName: p.organizationName,
    shortCode: p.shortCode,
    officialWebsite: p.officialWebsite,
    officialRecruitmentPage: p.officialRecruitmentPage,
    collectionMethod: p.collectionMethod,
    active: p.active,
  }));
  const combined = [...base, ...promoted];
  if (options?.onlyAutomatable) {
    return combined.filter((s) => s.active && s.collectionMethod !== 'Manual PDF Review');
  }
  return combined;
}

export {
  KVS_OPERATIONAL_OVERRIDE,
  PROMOTED_OPERATIONAL_SOURCES,
  getPromotedOperationalSourceById,
  type PromotedOperationalSourceRecord,
};
