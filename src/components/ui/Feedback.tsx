import { useEffect, useRef, type ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Info,
  Moon,
  Sun,
  X,
  XCircle,
} from 'lucide-react';
import { useTheme } from '../../context/ThemeContext';
import { Button } from './Button';

export type SemanticTone = 'success' | 'warning' | 'error' | 'info' | 'neutral' | 'teal';

const TONE_TEXT: Record<SemanticTone, string> = {
  success: 'text-[#15803D] dark:text-[#4ADE80]',
  warning: 'text-[#B45309] dark:text-[#FBBF24]',
  error: 'text-[#B91C1C] dark:text-[#FCA5A5]',
  info: 'text-[#1D4ED8] dark:text-[#60A5FA]',
  teal: 'text-[#0F766E] dark:text-[#2DD4BF]',
  neutral: 'text-[#64748B] dark:text-[#94A3B8]',
};

const TONE_ICON = {
  success: CheckCircle2,
  warning: Clock,
  error: XCircle,
  info: Info,
  teal: CheckCircle2,
  neutral: Info,
};

/**
 * Unboxed semantic status indicator with icon + text (never color alone).
 */
export function StatusLabel({
  tone,
  children,
  className = '',
}: {
  tone: SemanticTone;
  children: ReactNode;
  className?: string;
}) {
  const Icon = TONE_ICON[tone];
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap ${TONE_TEXT[tone]} ${className}`}
    >
      <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </span>
  );
}

export function ProgressBar({
  value,
  max = 100,
  label,
  tone = 'blue',
  showValue = true,
  className = '',
}: {
  value: number;
  max?: number;
  label?: string;
  tone?: 'blue' | 'teal' | 'success';
  showValue?: boolean;
  className?: string;
}) {
  const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((value / max) * 100))) : 0;
  const barCls =
    tone === 'success'
      ? 'bg-[#15803D] dark:bg-[#22C55E]'
      : tone === 'teal'
      ? 'bg-[#0F766E] dark:bg-[#14B8A6]'
      : 'bg-[#2563EB] dark:bg-[#3B82F6]';
  return (
    <div className={className}>
      {(label || showValue) && (
        <div className="flex items-center justify-between gap-2 text-xs mb-1.5">
          {label && (
            <span className="font-medium text-[#334155] dark:text-[#CBD5E1]">{label}</span>
          )}
          {showValue && (
            <span className="font-mono font-medium text-[#0F172A] dark:text-[#F1F5F9] tabular-nums">
              {pct}%
            </span>
          )}
        </div>
      )}
      <div
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label ?? 'Progress'}
        className="h-2 rounded-full bg-[#E2E8F0] dark:bg-[#334155] overflow-hidden"
      >
        <div
          className={`h-full rounded-full transition-all duration-300 ${barCls}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className = '',
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl px-6 py-12 text-center space-y-3 ${className}`}
    >
      <div className="w-11 h-11 rounded-xl bg-[#F1F5F9] dark:bg-[#18253D] text-[#64748B] dark:text-[#94A3B8] flex items-center justify-center mx-auto">
        {icon}
      </div>
      <div className="space-y-1 max-w-md mx-auto">
        <h3 className="font-display text-base font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {title}
        </h3>
        <p className="text-sm text-[#64748B] dark:text-[#94A3B8] leading-relaxed">{description}</p>
      </div>
      {action && <div className="pt-2">{action}</div>}
    </div>
  );
}

export function LoadingSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-3" aria-busy="true" aria-label="Loading content">
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className="h-16 rounded-xl bg-[#E2E8F0]/70 dark:bg-[#18253D] animate-pulse"
        />
      ))}
    </div>
  );
}

export function ErrorBanner({
  title,
  message,
  tone = 'error',
  onDismiss,
  className = '',
}: {
  title?: string;
  message: string;
  tone?: 'error' | 'warning' | 'info' | 'success';
  onDismiss?: () => void;
  className?: string;
}) {
  const styles = {
    error:
      'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B] dark:bg-[#7F1D1D]/25 dark:border-[#991B1B]/60 dark:text-[#FCA5A5]',
    warning:
      'bg-[#FFFBEB] border-[#FDE68A] text-[#92400E] dark:bg-[#78350F]/25 dark:border-[#92400E]/60 dark:text-[#FCD34D]',
    info:
      'bg-[#EFF6FF] border-[#BFDBFE] text-[#1E40AF] dark:bg-[#1E3A8A]/25 dark:border-[#1D4ED8]/50 dark:text-[#93C5FD]',
    success:
      'bg-[#F0FDF4] border-[#BBF7D0] text-[#166534] dark:bg-[#14532D]/25 dark:border-[#15803D]/60 dark:text-[#86EFAC]',
  }[tone];

  const Icon =
    tone === 'error'
      ? AlertCircle
      : tone === 'warning'
      ? AlertTriangle
      : tone === 'success'
      ? CheckCircle2
      : Info;

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={`rounded-xl border px-4 py-3 text-sm flex items-start gap-3 ${styles} ${className}`}
    >
      <Icon className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
      <div className="flex-1 min-w-0 leading-relaxed">
        {title && <div className="font-semibold mb-0.5">{title}</div>}
        <div className="text-xs sm:text-[13px]">{message}</div>
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notice"
          className="min-h-[36px] min-w-[36px] -mr-1.5 -my-1 inline-flex items-center justify-center rounded-lg opacity-80 hover:opacity-100 hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

export function Modal({
  open,
  title,
  description,
  onClose,
  children,
  footer,
  maxWidthClass = 'max-w-lg',
}: {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  maxWidthClass?: string;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const getFocusable = () => {
      const container = dialogRef.current;
      if (!container) return [] as HTMLElement[];
      return Array.from(
        container.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    };

    const focusTimer = window.setTimeout(() => {
      const items = getFocusable();
      if (items.length > 0 && dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
        items[0].focus();
      }
    }, 0);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        const items = getFocusable();
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current?.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !dialogRef.current?.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKey);
      if (prevFocused && typeof prevFocused.focus === 'function') {
        prevFocused.focus();
      }
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="fixed inset-0 bg-[#0F172A]/60 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        ref={dialogRef}
        className={`relative w-full ${maxWidthClass} max-h-[90vh] flex flex-col bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-2xl shadow-xl overflow-hidden sp-animate-in`}
      >
        <div className="px-6 py-4 border-b border-[#E2E8F0] dark:border-[#334155] flex items-start justify-between gap-4 shrink-0">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
              {title}
            </h2>
            {description && (
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5 leading-relaxed">
                {description}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="p-2 rounded-lg text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-[#1E2F4B] dark:hover:text-[#F1F5F9]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>
        {footer && (
          <div className="px-6 py-4 border-t border-[#E2E8F0] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#111B2E]/85 flex flex-wrap items-center justify-end gap-2.5 shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  loading = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open={open}
      title={title}
      onClose={onCancel}
      maxWidthClass="max-w-md"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? 'danger' : 'primary'}
            onClick={onConfirm}
            loading={loading}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed">{message}</p>
    </Modal>
  );
}

export function Breadcrumbs({
  items,
}: {
  items: { label: string; onClick?: () => void }[];
}) {
  return (
    <nav aria-label="Breadcrumb" className="text-xs text-[#64748B] dark:text-[#94A3B8]">
      <ol className="flex flex-wrap items-center gap-1.5">
        {items.map((item, idx) => (
          <li key={`${item.label}-${idx}`} className="inline-flex items-center gap-1.5">
            {idx > 0 && <ChevronRight className="w-3.5 h-3.5 opacity-60" aria-hidden="true" />}
            {item.onClick ? (
              <button
                type="button"
                onClick={item.onClick}
                className="hover:text-[#142D4E] dark:hover:text-[#F1F5F9] font-medium transition-colors"
              >
                {item.label}
              </button>
            ) : (
              <span className="text-[#0F172A] dark:text-[#E2E8F0] font-medium truncate max-w-[260px]">
                {item.label}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function Pagination({
  page,
  totalPages,
  onPageChange,
  totalItems,
}: {
  page: number;
  totalPages: number;
  onPageChange: (next: number) => void;
  totalItems?: number;
}) {
  if (totalPages <= 1) return null;
  return (
    <nav
      aria-label="Pagination"
      className="flex flex-wrap items-center justify-between gap-3 pt-2"
    >
      <span className="text-xs text-[#64748B] dark:text-[#94A3B8] tabular-nums">
        Page {page} of {totalPages}
        {totalItems !== undefined ? ` · ${totalItems} records` : ''}
      </span>
      <div className="flex items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          leftIcon={<ChevronLeft className="w-3.5 h-3.5" />}
        >
          Previous
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
          rightIcon={<ChevronRight className="w-3.5 h-3.5" />}
        >
          Next
        </Button>
      </div>
    </nav>
  );
}

export function ThemeToggle({ className = '' }: { className?: string }) {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';
  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      className={`inline-flex items-center justify-center min-h-[40px] min-w-[40px] p-2 rounded-lg border border-[#E2E8F0] bg-white text-[#475569] hover:bg-[#F1F5F9] hover:text-[#142D4E] dark:border-[#334155] dark:bg-[#111B2E] dark:text-[#CBD5E1] dark:hover:bg-[#1E2F4B] dark:hover:text-[#F1F5F9] transition-colors shrink-0 ${className}`}
    >
      {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
    </button>
  );
}

export function Toast({ message, onDismiss }: { message: string; onDismiss?: () => void }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-5 sm:bottom-5 z-50 sm:max-w-sm rounded-xl bg-[#142D4E] dark:bg-[#1E2F4B] text-white border border-white/15 px-4 py-3 text-sm font-medium shadow-lg flex items-start gap-2.5 sp-animate-in"
    >
      <span className="flex-1 min-w-0 leading-snug break-words">{message}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notification"
          className="min-h-[28px] min-w-[28px] -mr-1.5 -my-0.5 inline-flex items-center justify-center rounded-md text-white/80 hover:text-white hover:bg-white/10 shrink-0"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}
