import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'subtle';
export type ButtonSize = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  leftIcon?: ReactNode;
  rightIcon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'bg-[#2563EB] text-white border border-transparent hover:bg-[#1D4ED8] active:bg-[#1E40AF] dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8] dark:active:bg-[#1E40AF]',
  secondary:
    'bg-white text-[#142D4E] border border-[#CBD5E1] hover:bg-[#F1F5F9] active:bg-[#E2E8F0] dark:bg-[#111B2E] dark:text-[#E2E8F0] dark:border-[#475569] dark:hover:bg-[#1E2F4B]',
  ghost:
    'bg-transparent text-[#475569] border border-transparent hover:bg-[#F1F5F9] hover:text-[#0F172A] dark:text-[#CBD5E1] dark:hover:bg-[#1E2F4B] dark:hover:text-[#F1F5F9]',
  subtle:
    'bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] hover:bg-[#DBEAFE] dark:bg-[#2563EB]/15 dark:text-[#93C5FD] dark:border-[#3B82F6]/40 dark:hover:bg-[#2563EB]/25',
  danger:
    'bg-[#B91C1C] text-white border border-transparent hover:bg-[#991B1B] dark:bg-[#DC2626] dark:hover:bg-[#B91C1C]',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'min-h-[36px] px-3 py-1.5 text-xs gap-1.5 rounded-lg',
  md: 'min-h-[42px] px-4 py-2 text-sm gap-2 rounded-lg',
  lg: 'min-h-[48px] px-5 py-2.5 text-sm sm:text-[15px] gap-2 rounded-xl',
};

export function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  leftIcon,
  rightIcon,
  disabled,
  className = '',
  children,
  type = 'button',
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center font-medium whitespace-nowrap transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      {...props}
    >
      {loading ? <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" /> : leftIcon}
      <span>{children}</span>
      {!loading && rightIcon}
    </button>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  variant?: 'ghost' | 'secondary' | 'danger';
  size?: 'sm' | 'md';
}

export function IconButton({
  label,
  variant = 'ghost',
  size = 'md',
  className = '',
  children,
  type = 'button',
  ...props
}: IconButtonProps) {
  const variantCls =
    variant === 'secondary'
      ? 'bg-white border border-[#CBD5E1] text-[#334155] hover:bg-[#F1F5F9] dark:bg-[#111B2E] dark:border-[#475569] dark:text-[#CBD5E1] dark:hover:bg-[#1E2F4B]'
      : variant === 'danger'
      ? 'text-[#64748B] hover:bg-[#FEF2F2] hover:text-[#B91C1C] dark:text-[#94A3B8] dark:hover:bg-[#7F1D1D]/30 dark:hover:text-[#FCA5A5]'
      : 'text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-[#1E2F4B] dark:hover:text-[#F1F5F9]';
  const sizeCls = size === 'sm' ? 'min-h-[36px] min-w-[36px] p-1.5' : 'min-h-[40px] min-w-[40px] p-2';

  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={`inline-flex items-center justify-center rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${variantCls} ${sizeCls} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
}
