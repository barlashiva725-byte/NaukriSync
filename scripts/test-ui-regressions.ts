import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

function read(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (/\.(ts|tsx|css|html)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(h.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const la = luminance(fg);
  const lb = luminance(bg);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  const sig = buf.subarray(0, 8);
  assert.deepEqual(
    [...sig],
    [137, 80, 78, 71, 13, 10, 26, 10],
    `${filePath} must have valid PNG signature`
  );
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

test('No user-facing SarkariPath references remain in src/ or index.html', () => {
  const files = [...walkFiles(path.join(ROOT, 'src')), path.join(ROOT, 'index.html')];
  const violations: string[] = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (/sarkari\s*path/i.test(line)) {
        const isAllowedLegacyThemeKey =
          (rel === 'src/context/ThemeContext.tsx' && line.includes('LEGACY_STORAGE_KEY')) ||
          (rel === 'index.html' && line.includes("localStorage.getItem('sarkaripath-theme')"));
        if (!isAllowedLegacyThemeKey) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      }
    });
  }
  assert.deepEqual(violations, [], `Unexpected legacy brand references:\n${violations.join('\n')}`);
});

test('Favicon, manifest, Apple touch icon, and PNG icons exist and match declared sizes', () => {
  const indexHtml = read('index.html');
  assert.match(indexHtml, /<title>NaukriSync — /);
  assert.match(indexHtml, /href="\/favicon\.svg"/);
  assert.match(indexHtml, /href="\/manifest\.webmanifest"/);
  assert.match(indexHtml, /href="\/apple-touch-icon\.png"/);
  assert.match(indexHtml, /name="theme-color" content="#142D4E"/);

  const svg = read('public/favicon.svg');
  assert.match(svg, /<svg[\s\S]*#142D4E[\s\S]*#2DD4BF/);

  const manifest = JSON.parse(read('public/manifest.webmanifest')) as {
    name: string;
    short_name: string;
    start_url: string;
    display: string;
    icons: { src: string; sizes: string; type: string; purpose: string }[];
  };
  assert.ok(manifest.name.startsWith('NaukriSync'));
  assert.equal(manifest.short_name, 'NaukriSync');
  assert.ok(manifest.short_name.length <= 12);
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.length >= 3);

  for (const icon of manifest.icons) {
    const filePath = path.join(ROOT, 'public', icon.src.replace(/^\//, ''));
    assert.ok(fs.existsSync(filePath), `Missing icon asset ${icon.src}`);
    const [ew, eh] = icon.sizes.split('x').map(Number);
    const actual = readPngDimensions(filePath);
    assert.equal(actual.width, ew, `${icon.src} width mismatch`);
    assert.equal(actual.height, eh, `${icon.src} height mismatch`);
  }

  const appleDims = readPngDimensions(path.join(ROOT, 'public/apple-touch-icon.png'));
  assert.equal(appleDims.width, 180);
  assert.equal(appleDims.height, 180);
});

test('AuthView defaults terms unchecked, has non-color password checks, and accessible tabs', () => {
  const src = read('src/components/AuthView.tsx');
  assert.match(src, /const \[acceptedTerms, setAcceptedTerms\] = useState\(false\);/);
  assert.match(src, /aria-controls="auth-tabpanel"/);
  assert.match(src, /role=\{mode !== 'forgot' \? 'tabpanel' : undefined\}/);
  assert.match(src, /ArrowRight/);
  assert.match(src, /ArrowLeft/);
  assert.match(src, /<Circle className=/);
  assert.match(src, /sr-only/);
});

test('DashboardView rows/cards are keyboard accessible with valid semantics and dark hover', () => {
  const src = read('src/components/DashboardView.tsx');
  assert.match(src, /tabIndex=\{0\}/);
  assert.match(src, /e\.key === 'Enter' \|\| e\.key === ' '/);
  assert.match(src, /dark:hover:bg-\[#2563EB\]\/30/);
  assert.match(src, /gap-px bg-\[#E2E8F0\] dark:bg-\[#334155\]/);
});

test('JobDetailView hides reviewer emails/UIDs publicly and keeps feeNote inside <dd>', () => {
  const src = read('src/components/JobDetailView.tsx');
  assert.ok(!src.includes('verifiedByEmail'), 'JobDetailView must not display verifiedByEmail');
  assert.ok(!src.includes('item.byEmail'), 'JobDetailView must not display history byEmail');
  assert.ok(!src.includes('item.byUid'), 'JobDetailView must not display history byUid');
  assert.match(src, /<dd[^>]*>[\s\S]*result\.feeNote[\s\S]*<\/dd>/);
  assert.match(src, /dark:hover:bg-\[#2563EB\]\/25/);
});

test('AdminView protects internal DB details and supports mobile actions with confirmations', () => {
  const src = read('src/components/AdminView.tsx');
  assert.ok(
    !src.includes('ai-studio-726e7e9b-d458-4cf9-a3ac-28bc50ceddbc'),
    'AdminView must not expose hardcoded Firestore database ID to non-admins'
  );
  assert.match(src, /ConfirmDialog/);
  assert.match(src, /dark:hover:text-\[#60A5FA\]/);
  assert.match(src, /dark:hover:text-\[#FCA5A5\]/);
  assert.match(src, /if \(outcome\.ok\)/);
  assert.match(src, /col-span-2 lg:col-span-1/);
});

test('ProfileView and AdminJobFormModal preserve drafts on failed save and prevent duplicates', () => {
  const profileSrc = read('src/components/ProfileView.tsx');
  assert.match(profileSrc, /if \(outcome\.ok\) \{\s*setReviewOpen\(false\);/);
  assert.match(profileSrc, /Unable to save profile/);
  assert.match(profileSrc, /beforeunload/);

  const modalSrc = read('src/components/AdminJobFormModal.tsx');
  assert.match(modalSrc, /if \(saving\) return;/);
  assert.match(modalSrc, /Unable to save notification/);
  assert.match(modalSrc, /e\.key === 'Tab'|event\.key === 'Tab'/);
});

test('Modal and AppShell mobile drawer implement focus trapping and Escape handling', () => {
  const feedbackSrc = read('src/components/ui/Feedback.tsx');
  assert.match(feedbackSrc, /e\.key === 'Tab'/);
  assert.match(feedbackSrc, /prevFocused\.focus\(\)/);
  assert.match(feedbackSrc, /left-4 right-4 sm:left-auto/);

  const shellSrc = read('src/components/AppShell.tsx');
  assert.match(shellSrc, /e\.key === 'Escape'/);
  assert.match(shellSrc, /e\.key === 'Tab'/);
  assert.match(shellSrc, /prevFocused\.focus\(\)/);
});

test('ThemeContext migrates legacy key and respects prefers-color-scheme', () => {
  const src = read('src/context/ThemeContext.tsx');
  assert.match(src, /const STORAGE_KEY = 'naukrisync-theme';/);
  assert.match(src, /prefers-color-scheme: dark/);
});

test('Firestore connectivity configuration is preserved', () => {
  const firebaseSrc = read('src/lib/firebase.ts');
  assert.match(firebaseSrc, /experimentalAutoDetectLongPolling:\s*true/);
  assert.match(firebaseSrc, /ignoreUndefinedProperties:\s*true/);
});

test('WCAG 2.2 AA contrast ratios (>= 4.5:1) hold for core light/dark text and buttons', () => {
  const pairs: [string, string, string][] = [
    ['Light body text on page', '#0F172A', '#F8FAFC'],
    ['Light secondary text on card', '#475569', '#FFFFFF'],
    ['Light muted text on card', '#64748B', '#FFFFFF'],
    ['Light muted text on page', '#64748B', '#F8FAFC'],
    ['Light placeholder on white input', '#64748B', '#FFFFFF'],
    ['Light primary button', '#FFFFFF', '#2563EB'],
    ['Light success status on bg', '#15803D', '#F0FDF4'],
    ['Light warning status on bg', '#B45309', '#FFFBEB'],
    ['Light error status on bg', '#B91C1C', '#FEF2F2'],
    ['Light info status on bg', '#1D4ED8', '#EFF6FF'],
    ['Dark body text on page', '#F1F5F9', '#111B2E'],
    ['Dark secondary text on card', '#CBD5E1', '#18253D'],
    ['Dark muted text on page', '#94A3B8', '#111B2E'],
    ['Dark muted text on card', '#94A3B8', '#18253D'],
    ['Dark muted text on elevated', '#94A3B8', '#1E2F4B'],
    ['Dark placeholder on input', '#94A3B8', '#111B2E'],
    ['Dark primary button', '#FFFFFF', '#2563EB'],
    ['Dark primary button hover', '#FFFFFF', '#1D4ED8'],
    ['Dark link on card', '#60A5FA', '#18253D'],
    ['Dark error on card', '#FCA5A5', '#18253D'],
    ['Dark success on card', '#4ADE80', '#18253D'],
    ['Dark warning on card', '#FBBF24', '#18253D'],
    ['Dark teal on card', '#2DD4BF', '#18253D'],
  ];

  for (const [label, fg, bg] of pairs) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `${label} (${fg} on ${bg}) has contrast ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
});

console.log(`\nAll ${passed} UI regression checks passed.`);
