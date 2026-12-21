import { useMemo, useState } from 'react';
import { CalendarClock, CheckCheck, Globe } from 'lucide-react';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import { formatIndianDate } from '../utils/eligibility';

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
  const [filter, setFilter] = useState<'all' | 'unread' | 'deadline' | 'match'>('all');

  const unreadCount = useMemo(
    () => alerts.filter((a) => !readMap[a.id]).length,
    [alerts, readMap]
  );

  const visibleAlerts = useMemo(() => {
    return alerts.filter((a) => {
      if (filter === 'unread') return !readMap[a.id];
      if (filter === 'deadline') return a.category === 'deadline';
      if (filter === 'match') return a.category === 'match';
      return true;
    });
  }, [alerts, readMap, filter]);

  return (
    <div className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-semibold text-slate-900 tracking-tight">
            Notifications & Updates
          </h1>
          <p className="text-sm text-slate-600 mt-1 tabular-nums">
            {unreadCount} unread alert{unreadCount === 1 ? '' : 's'} computed from your saved
            profile and current deadlines (IST).
          </p>
        </div>

        {unreadCount > 0 && (
          <button
            type="button"
            onClick={onMarkAllRead}
            className="self-start sm:self-auto inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors min-h-[40px]"
          >
            <CheckCheck className="w-4 h-4" />
            Mark all read
          </button>
        )}
      </div>

      {/* Filter tabs */}
      <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg w-fit max-w-full overflow-x-auto">
        {(
          [
            ['all', 'All'],
            ['unread', 'Unread'],
            ['deadline', 'Deadlines'],
            ['match', 'New matches'],
          ] as ['all' | 'unread' | 'deadline' | 'match', string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 transition-colors min-h-[32px] ${
              filter === key
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Alerts list */}
      <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-100 overflow-hidden">
        {visibleAlerts.map((alert) => {
          const isRead = Boolean(readMap[alert.id]);
          return (
            <div
              key={alert.id}
              className={`p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4 ${
                isRead ? 'bg-white' : 'bg-blue-50/35'
              }`}
            >
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 tabular-nums">
                  <span className="capitalize">{alert.category}</span>
                  <span aria-hidden="true">·</span>
                  <span>{formatIndianDate(alert.date)}</span>
                  {alert.isDemo && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-amber-700 font-medium">Sample / Demo Data</span>
                    </>
                  )}
                  {!isRead && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-medium text-blue-700">Unread</span>
                    </>
                  )}
                </div>
                <h2 className="text-sm font-semibold text-slate-900">{alert.title}</h2>
                <p className="text-sm text-slate-600 max-w-2xl">{alert.message}</p>
              </div>

              <div className="flex items-center gap-3 shrink-0">
                {alert.jobId && (
                  <button
                    type="button"
                    onClick={() => onOpenJob(alert.jobId!)}
                    className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap min-h-[34px]"
                  >
                    View exam
                  </button>
                )}
                {alert.category === 'profile' && (
                  <button
                    type="button"
                    onClick={onOpenProfile}
                    className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap min-h-[34px]"
                  >
                    Open profile
                  </button>
                )}
                {alert.category === 'portal' && (
                  <button
                    type="button"
                    onClick={onOpenSources}
                    className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap min-h-[34px]"
                  >
                    View sources
                  </button>
                )}
                {!isRead && (
                  <button
                    type="button"
                    onClick={() => onMarkRead(alert.id)}
                    className="text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap min-h-[34px]"
                  >
                    Mark read
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {visibleAlerts.length === 0 && (
          <div className="p-10 text-center text-sm text-slate-600">
            No notifications in this filter.
          </div>
        )}
      </div>

      {/* Honest Scanner Status Callout */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <CalendarClock className="w-5 h-5 text-slate-700 mt-0.5 shrink-0" />
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              Daily automated portal scanner (not yet deployed)
            </h2>
            <p className="text-sm text-slate-600 mt-1 max-w-2xl">
              The backend scaffold for daily 6:00 PM IST scanning (Cloud Run + Cloud Scheduler,
              deduplication, and corrigendum tracking) is prepared in the repository. It is{' '}
              <span className="font-medium text-slate-900">not currently running</span> against the{' '}
              <span className="font-mono text-xs tabular-nums">{OFFICIAL_SOURCES.length}</span>{' '}
              official government portals registered in the Source Directory.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onOpenSources}
          className="self-start sm:self-auto inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 min-h-[40px]"
        >
          <Globe className="w-4 h-4" />
          Open Source Directory
        </button>
      </section>
    </div>
  );
}
