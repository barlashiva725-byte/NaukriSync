import { useMemo, useState } from 'react';
import { CalendarClock, ExternalLink, Globe, RotateCcw } from 'lucide-react';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import type { OfficialRecruitmentSource } from '../types';
import { Button, EmptyState, SearchInput, Select } from './ui';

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

  const hasFilters = groupFilter !== 'All' || stateFilter !== 'All' || search.trim().length > 0;

  const resetFilters = () => {
    setGroupFilter('All');
    setStateFilter('All');
    setSearch('');
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight">
            Official Recruitment Sources
          </h1>
          <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1 tabular-nums">
            {OFFICIAL_SOURCES.length} curated Indian government recruitment portals across Central,
            State PSCs, District, Defence, Railways, Banking, PSUs, Research, Universities, Courts,
            and Health departments.
          </p>
        </div>
      </div>

      {/* Honest Scanner Status Notice */}
      <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-4 flex items-start gap-3 text-sm text-[#475569] dark:text-[#CBD5E1]">
        <CalendarClock
          className="w-5 h-5 text-[#142D4E] dark:text-[#94A3B8] shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <div className="leading-relaxed">
          <span className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
            Automated scanning status: Not deployed yet.
          </span>{' '}
          Planned schedule is daily at 6:00 PM IST (Cloud Run + Cloud Scheduler). Use the direct
          official links below to confirm live notices, corrigenda, and PDF notifications.
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2.5">
        <SearchInput
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onClear={() => setSearch('')}
          placeholder="Search portal, state, exam..."
          aria-label="Search official sources"
          className="flex-1 min-w-[200px] sm:max-w-xs"
        />

        <Select
          value={groupFilter}
          onChange={(e) => setGroupFilter(e.target.value as SourceGroup | 'All')}
          aria-label="Filter by source group"
          className="w-auto min-w-[180px]"
        >
          <option value="All">All groups ({GROUPS.length})</option>
          {GROUPS.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </Select>

        <Select
          value={stateFilter}
          onChange={(e) => setStateFilter(e.target.value)}
          aria-label="Filter by state or jurisdiction"
          className="w-auto min-w-[180px]"
        >
          <option value="All">All jurisdictions</option>
          {availableStates.map((st) => (
            <option key={st} value={st}>
              {st}
            </option>
          ))}
        </Select>

        {hasFilters && (
          <Button
            variant="ghost"
            size="sm"
            onClick={resetFilters}
            leftIcon={<RotateCcw className="w-3.5 h-3.5" />}
          >
            Clear
          </Button>
        )}
      </div>

      {/* Desktop Table */}
      <div className="hidden md:block bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E] text-xs font-medium text-[#64748B] dark:text-[#94A3B8]">
                <th className="py-3 px-5">Organization &amp; Coverage</th>
                <th className="py-3 px-4">Group / State</th>
                <th className="py-3 px-4">Collection Method</th>
                <th className="py-3 px-4">Last Scan</th>
                <th className="py-3 px-5 text-right">Official Links</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]/70 dark:divide-[#334155]">
              {filteredSources.map((src) => (
                <tr
                  key={src.sourceId}
                  className="hover:bg-[#F8FAFC] dark:hover:bg-[#1E2F4B]/60 transition-colors"
                >
                  <td className="py-3.5 px-5 max-w-sm">
                    <div className="font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                      {src.organizationName} ({src.shortCode})
                    </div>
                    <div className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                      {src.coverageNotes}
                    </div>
                  </td>
                  <td className="py-3.5 px-4 text-xs text-[#334155] dark:text-[#CBD5E1] whitespace-nowrap">
                    <div>{src.group}</div>
                    <div className="text-[#64748B] dark:text-[#94A3B8] mt-0.5">{src.state}</div>
                  </td>
                  <td className="py-3.5 px-4 text-xs text-[#334155] dark:text-[#CBD5E1] whitespace-nowrap">
                    {src.collectionMethod}
                  </td>
                  <td className="py-3.5 px-4 text-xs text-[#64748B] dark:text-[#94A3B8] whitespace-nowrap">
                    {src.lastSuccessfulScanAt ? src.lastSuccessfulScanAt : 'Not scanned yet'}
                  </td>
                  <td className="py-3.5 px-5 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-3 text-xs font-medium">
                      <a
                        href={src.officialWebsite}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[#475569] dark:text-[#CBD5E1] hover:text-[#142D4E] dark:hover:text-[#F1F5F9] inline-flex items-center gap-1"
                      >
                        Site
                        <ExternalLink className="w-3 h-3" />
                      </a>
                      <a
                        href={src.officialRecruitmentPage}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[#2563EB] dark:text-[#60A5FA] hover:underline inline-flex items-center gap-1"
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
                  <td colSpan={5} className="py-10 px-5 text-center text-sm text-[#64748B] dark:text-[#94A3B8]">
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
            className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-4 space-y-2.5"
          >
            <div>
              <div className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                {src.group} · {src.state}
              </div>
              <h2 className="text-sm font-semibold text-[#0F172A] dark:text-[#F1F5F9] mt-0.5">
                {src.organizationName} ({src.shortCode})
              </h2>
              <p className="text-xs text-[#475569] dark:text-[#CBD5E1] mt-1">{src.coverageNotes}</p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-[#E2E8F0] dark:border-[#334155] text-xs">
              <span className="text-[#64748B] dark:text-[#94A3B8]">
                {src.collectionMethod} · {src.lastSuccessfulScanAt ? src.lastSuccessfulScanAt : 'Not scanned yet'}
              </span>
              <div className="flex items-center gap-3 font-medium">
                <a
                  href={src.officialWebsite}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[#334155] dark:text-[#CBD5E1] inline-flex items-center gap-1"
                >
                  Site <ExternalLink className="w-3 h-3" />
                </a>
                <a
                  href={src.officialRecruitmentPage}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[#2563EB] dark:text-[#60A5FA] inline-flex items-center gap-1"
                >
                  Notices <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
          </div>
        ))}
        {filteredSources.length === 0 && (
          <EmptyState
            icon={<Globe className="w-5 h-5" />}
            title="No official sources found"
            description="Adjust your search or clear the selected group/state filters."
            action={
              <Button variant="secondary" size="sm" onClick={resetFilters}>
                Clear filters
              </Button>
            }
          />
        )}
      </div>
    </div>
  );
}
