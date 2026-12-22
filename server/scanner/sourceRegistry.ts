/**
 * Adapter connecting the curated `OFFICIAL_SOURCES` directory (`src/data/officialSources.ts`)
 * to the backend scanner's `ScanSourceRecord[]` contract.
 *
 * Also reports exact, honest coverage statistics (how many sources are eligible
 * for automated fetching vs set to `Manual PDF Review` or inactive).
 */

import { OFFICIAL_SOURCES } from '../../src/data/officialSources';
import type { CollectionMethod, ScannerRepository, ScanSourceRecord } from './scannerConfig';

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
 * Converts `OFFICIAL_SOURCES` entries into `ScanSourceRecord[]`.
 * Note: `src/data/officialSources.ts` currently stores official portal URLs
 * without RSS/JSON `feedUrl` values; all 8 `Permitted HTML` sources can be
 * attempted once live network access & parser tuning are verified.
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
    feedUrl: overrides[src.sourceId] || undefined,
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
 * non-empty; otherwise falls back to the curated `OFFICIAL_SOURCES` directory.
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
