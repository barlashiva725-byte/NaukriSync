/**
 * Source Adapter Registry
 *
 * Selects the best specialized adapter for a given `ScanSourceRecord`, falling
 * back cleanly to `genericFeedAdapter` for any source without a custom adapter.
 */

import type { ScanSourceRecord } from '../scannerConfig';
import { genericFeedAdapter } from './genericFeedAdapter';
import {
  csirAdapter,
  ibpsAdapter,
  icarAdapter,
  indiaPostAdapter,
  isroAdapter,
  keralaPscAdapter,
  rbiRssAdapter,
  sbiCareersAdapter,
  uppscAdapter,
  upscAdapter,
} from './portalAdapters';
import {
  barcAdapter,
  kvsAdapter,
  ongcAdapter,
  pnbAdapter,
  sciAdapter,
  sebiAdapter,
} from './expandedPortalAdapters';
import type { SourceAdapter } from './types';

const SPECIALIZED_ADAPTERS: Array<{ match: (s: ScanSourceRecord) => boolean; adapter: SourceAdapter }> = [
  { match: (s) => s.sourceId === 'src-upsc', adapter: upscAdapter },
  { match: (s) => s.sourceId === 'src-rbi' && s.collectionMethod === 'RSS Feed', adapter: rbiRssAdapter },
  { match: (s) => s.sourceId === 'src-sbi', adapter: sbiCareersAdapter },
  { match: (s) => s.sourceId === 'src-indiapost', adapter: indiaPostAdapter },
  { match: (s) => s.sourceId === 'src-isro', adapter: isroAdapter },
  { match: (s) => s.sourceId === 'src-ibps', adapter: ibpsAdapter },
  { match: (s) => s.sourceId === 'src-uppsc', adapter: uppscAdapter },
  { match: (s) => s.sourceId === 'src-keralapsc', adapter: keralaPscAdapter },
  { match: (s) => s.sourceId === 'src-csir', adapter: csirAdapter },
  { match: (s) => s.sourceId === 'src-icar', adapter: icarAdapter },
  // Major Phase 4.12 priority validation & Wave 2 operational adapters:
  // kvsAdapter matches ONLY when run with operational Permitted HTML override (preserves Phase 4.11 baseline count=10).
  { match: (s) => s.sourceId === 'src-kvs' && s.collectionMethod === 'Permitted HTML', adapter: kvsAdapter },
  { match: (s) => s.sourceId === 'cand-barc', adapter: barcAdapter },
  { match: (s) => s.sourceId === 'cand-sebi', adapter: sebiAdapter },
  { match: (s) => s.sourceId === 'cand-sci', adapter: sciAdapter },
  { match: (s) => s.sourceId === 'cand-ongc', adapter: ongcAdapter },
  { match: (s) => s.sourceId === 'cand-pnb', adapter: pnbAdapter },
];

export function resolveSourceAdapter(source: ScanSourceRecord): SourceAdapter {
  for (const entry of SPECIALIZED_ADAPTERS) {
    if (entry.match(source)) return entry.adapter;
  }
  return genericFeedAdapter;
}

export function listSpecializedAdapterIds(): string[] {
  return SPECIALIZED_ADAPTERS.map((e) => e.adapter.adapterId);
}

export { genericFeedAdapter } from './genericFeedAdapter';
export { createTwoHopHtmlAdapter } from './twoHopHtmlAdapter';
export {
  validateFeedXmlContent,
  validatePortalHtmlContent,
  type AdapterDiscoveryResult,
  type AdapterExecutionContext,
  type PortalContentCheck,
  type PortalHealthIssue,
  type SourceAdapter,
} from './types';
