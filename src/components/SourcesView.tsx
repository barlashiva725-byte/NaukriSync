import { useMemo, useState } from 'react';
import { CalendarClock, ExternalLink, Search } from 'lucide-react';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import type { OfficialRecruitmentSource } from '../types';

type SourceGroup = OfficialRecruitmentSource['group'];

const GROUPS: SourceGroup[] = [
  'Central Government',
  'Defence',
  'Railways',
  'Banking',
  'Research Organizations',
  'PSUs',
  'State Government',
  'District Recruitment',
  'Universities',
  'Courts',
  'Health & Education',
];

export function SourcesView() {
  const [groupFilter, setGroupFilter] = useState<SourceGroup | 'All'>('All');
  const [stateFilter, setStateFilter] = useState<string>('All');
  const [search, setSearch] = useState('');

  const availableStates = useMemo(() => {
    const set = new Set<string>();
    for (const s of OFFICIAL_SOURCES) {
      if (s.state) set.add(s.state);
    }
    return Array.from(set).sort();
  }, []);

  const filteredSources = useMemo(() => {
    const q = search.trim().toLowerCase();
    return OFFICIAL_SOURCES.filter((src) => {
      if (groupFilter !== 'All' && src.group !== groupFilter) return false;
      if (stateFilter !== 'All' && src.state !== stateFilter) return false;
      if (q) {
        const hay =
          `${src.organizationName} ${src.shortCode} ${src.recruitmentCategory} ${src.state} ${src.coverageNotes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [groupFilter, stateFilter, search]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-semibold text-slate-900 tracking-tight">
            Official Recruitment Sources
          </h1>
          <p className="text-sm text-slate-600 mt-1 tabular-nums">
            {OFFICIAL_SOURCES.length} curated Indian government recruitment portals across Central,
            State PSCs, District, Defence, Railways, Banking, PSUs, Research, Universities, Courts,
            and Health departments.
          </p>
        </div>
      </div>

      {/* Honest Scanner Status Notice */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-start gap-3 text-sm text-slate-700">
        <CalendarClock className="w-5 h-5 text-slate-600 shrink-0 mt-0.5" />
        <div>
          <span className="font-medium text-slate-900">
            Automated scanning status: Not deployed yet.
          </span>{' '}
          Planned schedule is daily at 6:00 PM IST (Cloud Run + Cloud Scheduler). Use the direct
          official links below to confirm live notices, corrigenda, and PDF notifications.
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative flex-1 min-w-[200px] sm:max-w-xs">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search portal, state, exam..."
            className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm placeholder:text-slate-400 min-h-[40px]"
          />
        </div>

        <select
          value={groupFilter}
          onChange={(e) => setGroupFilter(e.target.value as SourceGroup | 'All')}
          aria-label="Filter by source group"
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 min-h-[40px]"
        >
          <option value="All">All groups ({GROUPS.length})</option>
          {GROUPS.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </select>

        <select
          value={stateFilter}
          onChange={(e) => setStateFilter(e.target.value)}
          aria-label="Filter by state or jurisdiction"
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-700 min-h-[40px]"
        >
          <option value="All">All jurisdictions</option>
          {availableStates.map((st) => (
            <option key={st} value={st}>
              {st}
            </option>
          ))}
        </select>
      </div>

      {/* Desktop Table */}
      <div className="hidden md:block bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-3 px-5">Organization & Coverage</th>
                <th className="py-3 px-4">Group / State</th>
                <th className="py-3 px-4">Collection Method</th>
                <th className="py-3 px-4">Last Scan</th>
                <th className="py-3 px-5 text-right">Official Links</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredSources.map((src) => (
                <tr key={src.sourceId} className="hover:bg-slate-50/70 transition-colors">
                  <td className="py-3.5 px-5 max-w-sm">
                    <div className="font-medium text-slate-900">
                      {src.organizationName} ({src.shortCode})
                    </div>
                    <div className="text-xs text-slate-500 mt-0.5">{src.coverageNotes}</div>
                  </td>
                  <td className="py-3.5 px-4 text-xs text-slate-700 whitespace-nowrap">
                    <div>{src.group}</div>
                    <div className="text-slate-500 mt-0.5">{src.state}</div>
                  </td>
                  <td className="py-3.5 px-4 text-xs text-slate-700 whitespace-nowrap">
                    {src.collectionMethod}
                  </td>
                  <td className="py-3.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                    {src.lastSuccessfulScanAt ? src.lastSuccessfulScanAt : 'Not scanned yet'}
                  </td>
                  <td className="py-3.5 px-5 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-3 text-xs font-medium">
                      <a
                        href={src.officialWebsite}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
                      >
                        Site
                        <ExternalLink className="w-3 h-3" />
                      </a>
                      <a
                        href={src.officialRecruitmentPage}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-700 hover:underline inline-flex items-center gap-1"
                      >
                        Notices
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  </td>
                </tr>
              ))}
              {filteredSources.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-10 px-5 text-center text-sm text-slate-600">
                    No official sources match your current filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile Cards */}
      <div className="md:hidden space-y-3">
        {filteredSources.map((src) => (
          <div
            key={src.sourceId}
            className="bg-white border border-slate-200 rounded-xl p-4 space-y-2.5"
          >
            <div>
              <div className="text-xs text-slate-500">
                {src.group} · {src.state}
              </div>
              <h2 className="text-sm font-semibold text-slate-900 mt-0.5">
                {src.organizationName} ({src.shortCode})
              </h2>
              <p className="text-xs text-slate-600 mt-1">{src.coverageNotes}</p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
              <span className="text-slate-500">{src.collectionMethod} · Not scanned yet</span>
              <div className="flex items-center gap-3 font-medium">
                <a
                  href={src.officialWebsite}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-slate-700 inline-flex items-center gap-1"
                >
                  Site <ExternalLink className="w-3 h-3" />
                </a>
                <a
                  href={src.officialRecruitmentPage}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-700 inline-flex items-center gap-1"
                >
                  Notices <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
          </div>
        ))}
        {filteredSources.length === 0 && (
          <div className="bg-white border border-slate-200 rounded-xl p-8 text-center text-sm text-slate-600">
            No official sources match your filters.
          </div>
        )}
      </div>
    </div>
  );
}
