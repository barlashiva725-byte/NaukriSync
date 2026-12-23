import { useMemo, useState } from 'react';
import { Bell, CalendarClock, CheckCheck, Globe } from 'lucide-react';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import { formatIndianDate } from '../utils/eligibility';
import { Button, EmptyState } from './ui';

export interface ComputedAlert {
  id: string;
  title: string;
  message: string;
  category: 'deadline' | 'match' | 'profile' | 'portal';
  date: string;
  jobId?: string;
  priority: 'high' | 'medium' | 'normal';
  isDemo: boolean;
}

interface NotificationsViewProps {
  alerts: ComputedAlert[];
  readMap: Record<string, boolean>;
  onMarkRead: (notifId: string) => Promise<void>;
  onMarkAllRead: () => Promise<void>;
  onOpenJob: (jobId: string) => void;
  onOpenProfile: () => void;
  onOpenSources: () => void;
}

export function NotificationsView({
  alerts,
  readMap,
  onMarkRead,
  onMarkAllRead,
  onOpenJob,
  onOpenProfile,
  onOpenSources,
}: NotificationsViewProps) {
  const [filter, setFilter] = useState<'all' | 'unread' | 'deadline' | 'match' | 'portal'>('all');

  const unreadCount = useMemo(
    () => alerts.filter((a) => !readMap[a.id]).length,
    [alerts, readMap]
  );

  const visibleAlerts = useMemo(() => {
    return alerts.filter((a) => {
      if (filter === 'unread') return !readMap[a.id];
      if (filter === 'deadline') return a.category === 'deadline';
      if (filter === 'match') return a.category === 'match';
      if (filter === 'portal') return a.category === 'portal';
      return true;
    });
  }, [alerts, readMap, filter]);

  return (
    <div className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-[#142D4E] dark:text-[#F1F5F9] tracking-tight">
            Notifications &amp; Updates
          </h1>
          <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1 tabular-nums">
            {unreadCount} unread alert{unreadCount === 1 ? '' : 's'} computed from your saved
            profile and current deadlines (IST).
          </p>
        </div>

        {unreadCount > 0 && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void onMarkAllRead()}
            leftIcon={<CheckCheck className="w-4 h-4" />}
            className="self-start sm:self-auto"
          >
            Mark all read
          </Button>
        )}
      </div>

      {/* Filter tabs */}
      <div
        className="flex items-center gap-1 p-1 bg-[#E2E8F0]/70 dark:bg-[#18253D] rounded-xl w-fit max-w-full overflow-x-auto"
        role="group"
        aria-label="Filter notifications"
      >
        {(
          [
            ['all', 'All'],
            ['unread', 'Unread'],
            ['deadline', 'Deadlines'],
            ['match', 'New matches'],
            ['portal', 'Portal updates'],
          ] as ['all' | 'unread' | 'deadline' | 'match' | 'portal', string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={filter === key}
            onClick={() => setFilter(key)}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 transition-colors min-h-[34px] ${
              filter === key
                ? 'bg-white dark:bg-[#18253D] text-[#142D4E] dark:text-[#F1F5F9] shadow-sm'
                : 'text-[#475569] dark:text-[#CBD5E1] hover:text-[#142D4E] dark:hover:text-[#F1F5F9]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Alerts list */}
      {visibleAlerts.length === 0 ? (
        <EmptyState
          icon={<Bell className="w-5 h-5" />}
          title="No alerts in this view"
          description={
            filter === 'unread'
              ? 'You are all caught up. Switch to All to review previous updates.'
              : 'Corrigenda, deadline extensions, and cancellation alerts will appear here once automated portal scanning is deployed.'
          }
          action={
            filter !== 'all' ? (
              <Button variant="secondary" size="sm" onClick={() => setFilter('all')}>
                View all alerts
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl divide-y divide-[#E2E8F0] dark:divide-[#334155] overflow-hidden">
          {visibleAlerts.map((alert) => {
            const isRead = Boolean(readMap[alert.id]);
            return (
              <div
                key={alert.id}
                className={`p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4 transition-colors ${
                  isRead
                    ? 'bg-white dark:bg-[#18253D]'
                    : 'bg-[#EFF6FF]/60 dark:bg-[#2563EB]/10'
                }`}
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#64748B] dark:text-[#94A3B8] tabular-nums">
                    <span className="capitalize">{alert.category}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatIndianDate(alert.date)}</span>
                    {alert.isDemo && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#B45309] dark:text-[#FBBF24] font-medium">
                          Sample / Demo Data
                        </span>
                      </>
                    )}
                    {!isRead && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#1D4ED8] dark:text-[#60A5FA]">
                          Unread
                        </span>
                      </>
                    )}
                  </div>
                  <h2 className="text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                    {alert.title}
                  </h2>
                  <p className="text-sm text-[#475569] dark:text-[#CBD5E1] max-w-2xl leading-relaxed">
                    {alert.message}
                  </p>
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  {alert.jobId && (
                    <button
                      type="button"
                      onClick={() => onOpenJob(alert.jobId!)}
                      className="text-xs font-semibold text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap min-h-[36px]"
                    >
                      View exam
                    </button>
                  )}
                  {alert.category === 'profile' && (
                    <button
                      type="button"
                      onClick={onOpenProfile}
                      className="text-xs font-semibold text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap min-h-[36px]"
                    >
                      Open profile
                    </button>
                  )}
                  {alert.category === 'portal' && (
                    <button
                      type="button"
                      onClick={onOpenSources}
                      className="text-xs font-semibold text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap min-h-[36px]"
                    >
                      View sources
                    </button>
                  )}
                  {!isRead && (
                    <button
                      type="button"
                      onClick={() => void onMarkRead(alert.id)}
                      className="text-xs font-medium text-[#475569] dark:text-[#CBD5E1] hover:text-[#142D4E] dark:hover:text-[#F1F5F9] whitespace-nowrap min-h-[36px]"
                    >
                      Mark read
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Honest Scanner Status Callout */}
      <section className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <CalendarClock
            className="w-5 h-5 text-[#142D4E] dark:text-[#94A3B8] mt-0.5 shrink-0"
            aria-hidden="true"
          />
          <div>
            <h2 className="font-display text-base font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              Daily automated portal scanner (not yet deployed)
            </h2>
            <p className="text-sm text-[#475569] dark:text-[#CBD5E1] mt-1 max-w-2xl leading-relaxed">
              The backend scaffold for daily 6:00 PM IST scanning (Cloud Run + Cloud Scheduler,
              deduplication, and corrigendum tracking) is prepared in the repository. It is{' '}
              <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                not currently running
              </span>{' '}
              against the{' '}
              <span className="font-mono text-xs tabular-nums">{OFFICIAL_SOURCES.length}</span>{' '}
              official government portals registered in the Source Directory.
            </p>
          </div>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={onOpenSources}
          leftIcon={<Globe className="w-4 h-4" />}
          className="self-start sm:self-auto shrink-0"
        >
          Open Source Directory
        </Button>
      </section>
    </div>
  );
}
