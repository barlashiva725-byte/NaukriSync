import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Bell,
  CheckCircle2,
  ChevronDown,
  FileSearch,
  Globe,
  Menu,
  Scale,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import civicCampusImg from '../assets/images/login_civic_campus_1797851443756.jpg';
import { OFFICIAL_SOURCES } from '../data/officialSources';
import { BrandLogo, Button, ThemeToggle } from './ui';

interface LandingViewProps {
  onGetStarted: () => void;
  onSignIn: () => void;
}

const HOW_IT_WORKS_STEPS = [
  {
    step: '01',
    title: 'Build your profile once',
    description:
      'Enter your date of birth, category, domicile state, education qualifications, and branch once. Save it securely to your private account.',
    icon: UserCheck,
  },
  {
    step: '02',
    title: 'Official source directory',
    description: `Browse ${OFFICIAL_SOURCES.length} curated official Indian government recruitment portals spanning Central, State, Defence, Railways, Banking, PSUs, Courts, and Research bodies.`,
    icon: Globe,
  },
  {
    step: '03',
    title: 'Transparent eligibility checks',
    description:
      'Compare every notification against your exact age at cutoff date, reservation relaxations, degree stream, percentage, domicile rule, and applicable fee.',
    icon: Scale,
  },
  {
    step: '04',
    title: 'Track deadlines calmly',
    description:
      'Save opportunities, track application stages from Preparing to Result, export your tracker to CSV, and review direct official PDF links before applying.',
    icon: Bell,
  },
];

const FAQ_ITEMS = [
  {
    q: 'Is NaukriSync an official government website?',
    a: 'No. NaukriSync is an independent career-discovery and eligibility-tracking platform built to help candidates organize public recruitment information. Always verify final rules and submit applications directly on the official government portal linked in each notification.',
  },
  {
    q: 'Is automated daily scanning live right now?',
    a: 'Not yet. The source registry and backend scanner pipeline are prepared, and scheduled cloud execution is awaiting deployment. Today, any illustrative entries are explicitly labeled "Sample / Demo Data" and never disguised as live verified notifications.',
  },
  {
    q: 'How does eligibility matching work? Do you show a match percentage?',
    a: 'We evaluate concrete rules from each notification—age at cutoff date, OBC-NCL/SC/ST/PwBD/Ex-Servicemen relaxations, minimum qualification, stream, percentage, domicile, and gender restrictions—and show each check as Pass, Fail, or Manual Verification Required. We intentionally avoid misleading percentage scores.',
  },
  {
    q: 'Who can see my personal profile and saved applications?',
    a: 'Your profile, education records, saved jobs, and application tracker are stored under your private authenticated Firebase account protected by Firestore Security Rules. Other users cannot access your personal information.',
  },
  {
    q: 'What is the difference between Verified, Pending, and Sample notices?',
    a: '"Verified Official Notification" means official source URL, PDF URL, and verification date are recorded. "Pending Verification" means details still need confirmation against the official PDF. "Sample / Demo Data" is clearly marked reference data for testing the interface.',
  },
];

const NAV_LINKS = [
  { label: 'How it works', href: '#how-it-works' },
  { label: 'Matching', href: '#matching' },
  { label: 'Transparency', href: '#transparency' },
  { label: 'FAQ', href: '#faq' },
];

export function LandingView({ onGetStarted, onSignIn }: LandingViewProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileMenuOpen]);

  const sourceCount = OFFICIAL_SOURCES.length;

  return (
    <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#111B2E] text-[#0F172A] dark:text-[#F1F5F9] flex flex-col">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-[#142D4E] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
      >
        Skip to main content
      </a>

      {/* Clean 3-zone top navbar */}
      <header className="sticky top-0 z-40 h-16 bg-white/95 dark:bg-[#111B2E]/95 backdrop-blur-sm border-b border-[#E2E8F0] dark:border-[#334155]">
        <div className="max-w-7xl mx-auto h-full px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          <a href="#top" className="shrink-0 focus-visible:rounded-lg">
            <BrandLogo size="md" />
          </a>

          <nav aria-label="Primary" className="hidden md:flex items-center gap-6">
            {NAV_LINKS.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="text-sm font-medium text-[#475569] hover:text-[#142D4E] dark:text-[#CBD5E1] dark:hover:text-[#F1F5F9] whitespace-nowrap shrink-0 transition-colors"
              >
                {item.label}
              </a>
            ))}
          </nav>

          <div className="hidden md:flex items-center gap-2.5 shrink-0">
            <ThemeToggle />
            <Button variant="ghost" size="sm" onClick={onSignIn}>
              Sign in
            </Button>
            <Button variant="primary" size="sm" onClick={onGetStarted}>
              Create Your Profile
            </Button>
          </div>

          <div className="flex md:hidden items-center gap-2 shrink-0">
            <ThemeToggle />
            <button
              type="button"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileMenuOpen}
              className="min-h-[40px] min-w-[40px] p-2 rounded-lg border border-[#E2E8F0] dark:border-[#334155] text-[#334155] dark:text-[#CBD5E1] inline-flex items-center justify-center"
            >
              {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <div className="md:hidden bg-white dark:bg-[#18253D] border-b border-[#E2E8F0] dark:border-[#334155] px-4 py-4 space-y-3 shadow-lg">
            <nav aria-label="Mobile navigation" className="flex flex-col space-y-1">
              {NAV_LINKS.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="px-3 py-2.5 rounded-lg text-sm font-medium text-[#334155] hover:bg-[#F1F5F9] dark:text-[#CBD5E1] dark:hover:bg-[#1E2F4B]"
                >
                  {item.label}
                </a>
              ))}
            </nav>
            <div className="flex flex-col gap-2 pt-2 border-t border-[#E2E8F0] dark:border-[#334155]">
              <Button variant="secondary" onClick={onSignIn} className="w-full">
                Sign in
              </Button>
              <Button variant="primary" onClick={onGetStarted} className="w-full">
                Create Your Profile
              </Button>
            </div>
          </div>
        )}
      </header>

      <main id="main-content" className="flex-1">
        {/* Hero Section */}
        <section
          id="top"
          className="border-b border-[#E2E8F0] dark:border-[#334155] bg-white dark:bg-[#152136]"
        >
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-14 sm:py-20 lg:py-24 grid lg:grid-cols-12 gap-10 lg:gap-12 items-center">
            <div className="lg:col-span-7 space-y-6">
              <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[#0F766E] dark:text-[#2DD4BF]">
                Independent Indian government-job discovery platform
              </p>

              <h1
                className="font-display font-bold tracking-[-0.025em] leading-[1.08] text-[#142D4E] dark:text-[#F8FAFC]"
                style={{ fontSize: 'clamp(2.2rem, 4.2vw, 3.6rem)' }}
              >
                Know which government jobs fit your profile—without checking dozens of portals.
              </h1>

              <p className="text-base sm:text-lg text-[#475569] dark:text-[#CBD5E1] max-w-[60ch] leading-relaxed">
                Create your education and reservation profile once. NaukriSync organizes official
                recruitment notices, checks age relaxations and qualifications transparently, and
                helps you track deadlines from one calm workspace.
              </p>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Button
                  variant="primary"
                  size="lg"
                  onClick={onGetStarted}
                  rightIcon={<ArrowRight className="w-4 h-4" />}
                >
                  Create Your Profile
                </Button>
                <a
                  href="#how-it-works"
                  className="inline-flex items-center justify-center min-h-[48px] px-5 py-2.5 rounded-xl text-sm sm:text-[15px] font-medium border border-[#CBD5E1] dark:border-[#475569] bg-white dark:bg-[#18253D] text-[#142D4E] dark:text-[#E2E8F0] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2F4B] whitespace-nowrap transition-colors"
                >
                  Explore How It Works
                </a>
              </div>

              <div className="pt-4 border-t border-[#E2E8F0] dark:border-[#334155] flex flex-wrap gap-x-6 gap-y-2 text-xs sm:text-[13px] text-[#64748B] dark:text-[#94A3B8]">
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <CheckCircle2 className="w-4 h-4 text-[#0F766E] dark:text-[#2DD4BF] shrink-0" />
                  {sourceCount} official portals catalogued
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-[#0F766E] dark:text-[#2DD4BF] shrink-0" />
                  Transparent pass / fail / manual checks
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-[#0F766E] dark:text-[#2DD4BF] shrink-0" />
                  Not affiliated with any government agency
                </span>
              </div>
            </div>

            <div className="lg:col-span-5">
              <div className="relative rounded-2xl overflow-hidden border border-[#E2E8F0] dark:border-[#334155] aspect-[4/3] bg-gradient-to-br from-[#142D4E] via-[#1E3A5F] to-[#0F766E]">
                <img
                  src={civicCampusImg}
                  alt="Architecture of a calm modern civic study campus representing Indian public service preparation"
                  className="w-full h-full object-cover"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-[#0B1728]/85 via-[#0B1728]/25 to-transparent" />
                <div className="absolute inset-x-0 bottom-0 p-5 sm:p-6 text-white space-y-1.5">
                  <div className="text-xs font-medium text-[#99F6E4]">
                    Built for clarity and trust
                  </div>
                  <p className="font-display text-lg font-semibold leading-snug">
                    Official links, visible verification states, and zero fake urgency.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* How NaukriSync Works */}
        <section id="how-it-works" className="py-16 sm:py-20">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-12">
            <div className="max-w-2xl space-y-2.5">
              <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[#2563EB] dark:text-[#60A5FA]">
                How NaukriSync works
              </p>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#142D4E] dark:text-[#F1F5F9]">
                One simple workflow from profile to application tracking
              </h2>
              <p className="text-sm sm:text-base text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                Designed so candidates spend their time preparing for exams instead of sorting
                through repetitive recruitment notices every day.
              </p>
            </div>

            <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {HOW_IT_WORKS_STEPS.map((item) => {
                const Icon = item.icon;
                return (
                  <div
                    key={item.step}
                    className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-6 space-y-4 flex flex-col"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-xs font-semibold text-[#2563EB] dark:text-[#60A5FA] tabular-nums">
                        {item.step}
                      </span>
                      <Icon
                        className="w-5 h-5 text-[#142D4E] dark:text-[#94A3B8]"
                        aria-hidden="true"
                      />
                    </div>
                    <div className="space-y-2">
                      <h3 className="font-display text-lg font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                        {item.title}
                      </h3>
                      <p className="text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                        {item.description}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Eligibility Matching & Automated Discovery */}
        <section
          id="matching"
          className="py-16 sm:py-20 bg-white dark:bg-[#152136] border-y border-[#E2E8F0] dark:border-[#334155]"
        >
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 grid lg:grid-cols-2 gap-10 lg:gap-14">
            <div className="space-y-5">
              <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[#0F766E] dark:text-[#2DD4BF]">
                Eligibility-based matching
              </p>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#142D4E] dark:text-[#F1F5F9]">
                Clear criterion checks—never misleading match percentages
              </h2>
              <p className="text-sm sm:text-base text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                Government notifications have exact cutoff dates and reservation rules. Rather than
                showing an arbitrary score, NaukriSync checks each published requirement one by one
                and highlights anything that still needs manual reading in the official PDF.
              </p>
              <dl className="divide-y divide-[#E2E8F0] dark:divide-[#334155] border-t border-b border-[#E2E8F0] dark:border-[#334155] text-sm">
                {[
                  ['Age & category relaxation', 'Exact age on the cutoff date plus OBC-NCL, SC, ST, EWS, PwBD, and Ex-Servicemen limits'],
                  ['Education & branch', '10th, 12th, ITI, Diploma, Graduate, Postgraduate, stream, percentage, and final-year status'],
                  ['Domicile & fee estimate', 'All-India vs. state eligibility and category / female / PwBD fee exemptions where specified'],
                ].map(([term, desc]) => (
                  <div key={term} className="py-3.5 grid sm:grid-cols-3 gap-1 sm:gap-4">
                    <dt className="font-semibold text-[#142D4E] dark:text-[#F1F5F9]">{term}</dt>
                    <dd className="sm:col-span-2 text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                      {desc}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>

            <div className="space-y-5">
              <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[#2563EB] dark:text-[#60A5FA]">
                Automated discovery roadmap
              </p>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#142D4E] dark:text-[#F1F5F9]">
                Structured around official sources, not scraped rumours
              </h2>
              <p className="text-sm sm:text-base text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                Our architecture maps {sourceCount} official recruitment portals with strict
                hostname allowlisting, deduplication, and PDF-evidence verification gates. When a
                field cannot be confirmed automatically, it is surfaced as Pending Verification.
              </p>
              <div className="bg-[#F8FAFC] dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-5 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-[#142D4E] dark:text-[#F1F5F9]">
                  <FileSearch className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA]" aria-hidden="true" />
                  Current automation status (honest disclosure)
                </div>
                <p className="text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                  The scheduled cloud scanner is engineered and awaiting deployment. Inside the app,
                  every source clearly states &ldquo;Not deployed yet&rdquo;, and any illustrative
                  job entries are explicitly labeled as Sample / Demo Data.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* Trust & Transparency */}
        <section id="transparency" className="py-16 sm:py-20">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-10">
            <div className="max-w-2xl space-y-2.5">
              <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[#0F766E] dark:text-[#2DD4BF]">
                Trust & transparency
              </p>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#142D4E] dark:text-[#F1F5F9]">
                Every record shows how it was verified
              </h2>
              <p className="text-sm sm:text-base text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                We distinguish verified official notices from pending reviews and sample data—and we
                never pretend to be a government body.
              </p>
            </div>

            <div className="grid md:grid-cols-3 gap-6">
              <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-6 space-y-2.5">
                <div className="text-xs font-semibold text-[#15803D] dark:text-[#4ADE80]">
                  Verified Official Notification
                </div>
                <p className="text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                  Backed by an official source URL, official notification PDF link, and recorded
                  verification date so you can double-check every detail directly.
                </p>
              </div>
              <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-6 space-y-2.5">
                <div className="text-xs font-semibold text-[#B45309] dark:text-[#FBBF24]">
                  Pending Verification
                </div>
                <p className="text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                  Extracted or draft recruitment information that still awaits confirmation against
                  the original official PDF before being treated as final.
                </p>
              </div>
              <div className="bg-white dark:bg-[#18253D] border border-[#E2E8F0] dark:border-[#334155] rounded-xl p-6 space-y-2.5">
                <div className="text-xs font-semibold text-[#64748B] dark:text-[#94A3B8]">
                  Sample / Demo Data
                </div>
                <p className="text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
                  Illustrative reference records used solely to demonstrate eligibility matching,
                  relaxation calculations, and deadline tracking while live scanning is not deployed.
                </p>
              </div>
            </div>

            <div className="bg-[#EFF6FF] dark:bg-[#1E3A8A]/20 border border-[#BFDBFE] dark:border-[#1D4ED8]/50 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center gap-4">
              <ShieldCheck
                className="w-6 h-6 text-[#1D4ED8] dark:text-[#60A5FA] shrink-0"
                aria-hidden="true"
              />
              <p className="text-sm text-[#1E3A8A] dark:text-[#DBEAFE] leading-relaxed">
                <strong>Independent platform notice:</strong> NaukriSync is not affiliated with,
                endorsed by, or operated by UPSC, SSC, Indian Railways, IBPS, or any Central or State
                government department. Always verify final eligibility and apply directly through the
                official recruitment portal.
              </p>
            </div>
          </div>
        </section>

        {/* FAQ Accordion */}
        <section
          id="faq"
          className="py-16 sm:py-20 bg-white dark:bg-[#152136] border-t border-[#E2E8F0] dark:border-[#334155]"
        >
          <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8">
            <div className="space-y-2 text-center sm:text-left">
              <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[#2563EB] dark:text-[#60A5FA]">
                Frequently asked questions
              </p>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#142D4E] dark:text-[#F1F5F9]">
                Clear answers before you sign up
              </h2>
            </div>

            <div className="divide-y divide-[#E2E8F0] dark:divide-[#334155] border-t border-b border-[#E2E8F0] dark:border-[#334155]">
              {FAQ_ITEMS.map((item, idx) => {
                const isOpen = openFaq === idx;
                const btnId = `faq-trigger-${idx}`;
                const panelId = `faq-panel-${idx}`;
                return (
                  <div key={item.q}>
                    <button
                      id={btnId}
                      type="button"
                      aria-expanded={isOpen}
                      aria-controls={panelId}
                      onClick={() => setOpenFaq(isOpen ? null : idx)}
                      className="w-full py-5 flex items-center justify-between gap-4 text-left text-sm sm:text-base font-semibold text-[#142D4E] dark:text-[#F1F5F9] hover:text-[#2563EB] dark:hover:text-[#60A5FA] transition-colors"
                    >
                      <span>{item.q}</span>
                      <ChevronDown
                        className={`w-4 h-4 shrink-0 text-[#64748B] dark:text-[#94A3B8] transition-transform ${
                          isOpen ? 'rotate-180' : ''
                        }`}
                        aria-hidden="true"
                      />
                    </button>
                    {isOpen && (
                      <div
                        id={panelId}
                        role="region"
                        aria-labelledby={btnId}
                        className="pb-5 pr-8 text-sm text-[#475569] dark:text-[#CBD5E1] leading-relaxed"
                      >
                        {item.a}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Bottom CTA */}
        <section className="py-16 sm:py-20 bg-[#142D4E] text-white">
          <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 text-center space-y-5">
            <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight">
              Set up your profile once and see where you qualify
            </h2>
            <p className="text-sm sm:text-base text-slate-200 max-w-xl mx-auto leading-relaxed">
              Your personal data stays private to your account. You can update qualifications,
              preferences, and tracked applications anytime.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              <Button
                variant="primary"
                size="lg"
                onClick={onGetStarted}
                rightIcon={<ArrowRight className="w-4 h-4" />}
              >
                Create Your Profile
              </Button>
              <button
                type="button"
                onClick={onSignIn}
                className="inline-flex items-center justify-center min-h-[48px] px-5 py-2.5 rounded-xl text-sm sm:text-[15px] font-medium border border-white/25 text-white hover:bg-white/10 transition-colors"
              >
                Sign in to existing account
              </button>
            </div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="bg-white dark:bg-[#18253D] border-t border-[#E2E8F0] dark:border-[#334155]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2 max-w-md">
            <BrandLogo size="sm" showTagline />
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8] leading-relaxed">
              NaukriSync is an independent job-discovery platform, not an official government
              website. Always confirm eligibility rules on the official notification PDF before
              applying.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs font-medium text-[#475569] dark:text-[#CBD5E1]">
            {NAV_LINKS.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className="hover:text-[#142D4E] dark:hover:text-[#F1F5F9] whitespace-nowrap"
              >
                {item.label}
              </a>
            ))}
            <button
              type="button"
              onClick={onSignIn}
              className="hover:text-[#142D4E] dark:hover:text-[#F1F5F9] whitespace-nowrap"
            >
              Sign in
            </button>
            <button
              type="button"
              onClick={onGetStarted}
              className="text-[#2563EB] dark:text-[#60A5FA] hover:underline whitespace-nowrap"
            >
              Create profile
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
