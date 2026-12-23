import {
  useId,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { Eye, EyeOff, Search, X } from 'lucide-react';

export const inputBaseClasses =
  'w-full rounded-lg border bg-white text-[#0F172A] placeholder:text-[#64748B] border-[#CBD5E1] focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/20 focus:outline-none disabled:bg-[#F1F5F9] disabled:text-[#475569] dark:bg-[#111B2E] dark:text-[#F1F5F9] dark:placeholder:text-[#94A3B8] dark:border-[#334155] dark:focus:border-[#60A5FA] dark:focus:ring-[#60A5FA]/25 dark:disabled:bg-[#1E2F4B] dark:disabled:text-[#94A3B8] transition-colors';

interface FormFieldProps {
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  required?: boolean;
  children: ReactNode;
  className?: string;
}

export function FormField({
  label,
  htmlFor,
  hint,
  error,
  required,
  children,
  className = '',
}: FormFieldProps) {
  return (
    <div className={className}>
      <label
        htmlFor={htmlFor}
        className="block text-xs sm:text-[13px] font-medium text-[#334155] dark:text-[#CBD5E1] mb-1.5"
      >
        {label}
        {required && <span className="text-[#B91C1C] dark:text-[#FCA5A5] ml-0.5">*</span>}
      </label>
      {children}
      {hint && !error && (
        <p className="text-[11px] sm:text-xs text-[#64748B] dark:text-[#94A3B8] mt-1 leading-relaxed">
          {hint}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-[#B91C1C] dark:text-[#FCA5A5] mt-1">
          {error}
        </p>
      )}
    </div>
  );
}

interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  hasError?: boolean;
}

export function Input({ hasError, className = '', ...props }: InputProps) {
  return (
    <input
      aria-invalid={hasError ? true : undefined}
      className={`${inputBaseClasses} px-3.5 py-2.5 text-sm min-h-[42px] ${
        hasError ? 'border-[#DC2626] dark:border-[#F87171]' : ''
      } ${className}`}
      {...props}
    />
  );
}

interface PasswordInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  hasError?: boolean;
}

export function PasswordInput({ hasError, className = '', ...props }: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input
        type={visible ? 'text' : 'password'}
        aria-invalid={hasError ? true : undefined}
        className={`${inputBaseClasses} pl-3.5 pr-11 py-2.5 text-sm min-h-[42px] ${
          hasError ? 'border-[#DC2626] dark:border-[#F87171]' : ''
        } ${className}`}
        {...props}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-2 rounded-md text-[#64748B] hover:text-[#0F172A] hover:bg-[#F1F5F9] dark:text-[#94A3B8] dark:hover:text-[#F1F5F9] dark:hover:bg-[#1E2F4B]"
      >
        {visible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
      </button>
    </div>
  );
}

interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  hasError?: boolean;
}

export function Select({ hasError, className = '', children, ...props }: SelectProps) {
  return (
    <select
      aria-invalid={hasError ? true : undefined}
      className={`${inputBaseClasses} px-3 py-2.5 text-sm min-h-[42px] ${
        hasError ? 'border-[#DC2626] dark:border-[#F87171]' : ''
      } ${className}`}
      {...props}
    >
      {children}
    </select>
  );
}

interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  hasError?: boolean;
}

export function Textarea({ hasError, className = '', ...props }: TextareaProps) {
  return (
    <textarea
      aria-invalid={hasError ? true : undefined}
      className={`${inputBaseClasses} px-3.5 py-2.5 text-sm leading-relaxed ${
        hasError ? 'border-[#DC2626] dark:border-[#F87171]' : ''
      } ${className}`}
      {...props}
    />
  );
}

interface SearchInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  onClear?: () => void;
}

export function SearchInput({ value, onClear, className = '', ...props }: SearchInputProps) {
  const hasValue = typeof value === 'string' && value.length > 0;
  return (
    <div className={`relative ${className}`}>
      <Search
        className="w-4 h-4 text-[#64748B] dark:text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
        aria-hidden="true"
      />
      <input
        type="search"
        value={value}
        className={`${inputBaseClasses} pl-9 ${hasValue && onClear ? 'pr-9' : 'pr-3.5'} py-2 text-sm min-h-[42px]`}
        {...props}
      />
      {hasValue && onClear && (
        <button
          type="button"
          onClick={onClear}
          aria-label="Clear search"
          className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-[#64748B] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-[#F1F5F9]"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
}

export function Switch({ checked, onChange, label, description, disabled }: SwitchProps) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <label htmlFor={id} className="cursor-pointer">
        <span className="block text-sm font-medium text-[#0F172A] dark:text-[#F1F5F9]">
          {label}
        </span>
        {description && (
          <span className="block text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
            {description}
          </span>
        )}
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 shrink-0 rounded-full border-2 border-transparent transition-colors disabled:opacity-50 ${
          checked
            ? 'bg-[#2563EB] dark:bg-[#3B82F6]'
            : 'bg-[#CBD5E1] dark:bg-[#475569]'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
            checked ? 'translate-x-5' : 'translate-x-0'
          }`}
        />
      </button>
    </div>
  );
}

interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label: ReactNode;
  description?: string;
}

export function Checkbox({ label, description, className = '', ...props }: CheckboxProps) {
  const generatedId = useId();
  const id = props.id ?? generatedId;
  return (
    <label
      htmlFor={id}
      className={`inline-flex items-start gap-2.5 text-sm text-[#334155] dark:text-[#CBD5E1] cursor-pointer ${className}`}
    >
      <input
        id={id}
        type="checkbox"
        className="mt-0.5 h-4 w-4 rounded border-[#CBD5E1] text-[#2563EB] focus:ring-[#2563EB] dark:border-[#475569] dark:bg-[#111B2E]"
        {...props}
      />
      <span>
        <span className="block font-medium text-[#0F172A] dark:text-[#F1F5F9]">{label}</span>
        {description && (
          <span className="block text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
            {description}
          </span>
        )}
      </span>
    </label>
  );
}

interface FilterChipProps {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  count?: number;
}

export function FilterChip({ active, onClick, children, count }: FilterChipProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors min-h-[36px] ${
        active
          ? 'bg-[#EFF6FF] text-[#1D4ED8] border-[#93C5FD] dark:bg-[#2563EB]/20 dark:text-[#93C5FD] dark:border-[#3B82F6]/60'
          : 'bg-white text-[#475569] border-[#E2E8F0] hover:bg-[#F8FAFC] hover:text-[#0F172A] dark:bg-[#111B2E] dark:text-[#CBD5E1] dark:border-[#334155] dark:hover:bg-[#1E2F4B]'
      }`}
    >
      <span>{children}</span>
      {count !== undefined && (
        <span
          className={`font-mono text-[11px] tabular-nums ${
            active ? 'text-[#1D4ED8] dark:text-[#BFDBFE]' : 'text-[#64748B] dark:text-[#94A3B8]'
          }`}
        >
          {count}
        </span>
      )}
    </button>
  );
}
