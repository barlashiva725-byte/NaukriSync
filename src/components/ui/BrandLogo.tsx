interface BrandLogoProps {
  size?: 'sm' | 'md' | 'lg';
  showTagline?: boolean;
  inverted?: boolean;
  className?: string;
}

/**
 * Original geometric brand mark representing career pathway discovery,
 * verification alignment, and forward progress. Intentionally avoids any
 * Ashoka emblem or official government seal.
 */
export function BrandLogo({
  size = 'md',
  showTagline = false,
  inverted = false,
  className = '',
}: BrandLogoProps) {
  const iconDim = size === 'sm' ? 'w-7 h-7' : size === 'lg' ? 'w-10 h-10' : 'w-8 h-8';
  const titleSize =
    size === 'sm' ? 'text-[15px]' : size === 'lg' ? 'text-xl' : 'text-[17px]';

  return (
    <span className={`inline-flex items-center gap-2.5 select-none ${className}`}>
      <svg
        viewBox="0 0 36 36"
        className={`${iconDim} shrink-0`}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <rect
          width="36"
          height="36"
          rx="10"
          className={inverted ? 'fill-white/15' : 'fill-[#142D4E] dark:fill-[#1E3A5F]'}
        />
        <path
          d="M10 24L15.5 18.5L19.5 22L26 13"
          stroke="#FFFFFF"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M21.5 13H26V17.5"
          stroke="#2DD4BF"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="10" cy="24" r="2.2" fill="#60A5FA" />
      </svg>
      <span className="flex flex-col leading-none">
        <span
          className={`font-display font-bold tracking-tight whitespace-nowrap ${titleSize} ${
            inverted ? 'text-white' : 'text-[#142D4E] dark:text-[#F1F5F9]'
          }`}
        >
          NaukriSync
        </span>
        {showTagline && (
          <span
            className={`text-[11px] font-medium mt-0.5 whitespace-nowrap ${
              inverted ? 'text-slate-200' : 'text-[#64748B] dark:text-[#94A3B8]'
            }`}
          >
            Independent job discovery
          </span>
        )}
      </span>
    </span>
  );
}
