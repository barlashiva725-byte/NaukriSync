/**
 * End-to-End Automated Discovery, Compliance, Verification, Reconciliation,
 * Expiration Sweep & Personalized Daily Alert Tests
 *
 * Run with: npx tsx scripts/test-scanner-pipeline.ts
 *
 * All network requests use an injected deterministic mock `fetchFn` so no
 * live government portals are contacted during unit testing.
 */

import assert from 'node:assert/strict';
import {
  isAllowedOfficialUrl,
  isPathAllowedByRobots,
  parseRobotsTxt,
} from '../server/scanner/compliance';
import {
  createDiscoveryHttpHandler,
  createHealthHandler,
} from '../server/scanner/cloudRunHandler';
import { extractStructuredNotice } from '../server/scanner/extractor';
import {
  parseOfficialHtmlNotices,
  parseOfficialJsonFeed,
  parseRssOrAtomFeed,
} from '../server/scanner/feedParser';
import {
  extractTextFromPdfBytes,
  fetchAndExtractOfficialPdf,
  hasPdfMagicHeader,
} from '../server/scanner/pdfExtractor';
import {
  InMemoryScannerRepository,
  fetchWithRetry,
  runDiscoveryPipeline,
} from '../server/scanner/scannerService';
import type { DailyUserAlert, RegisteredUserRecord, ScanSourceRecord } from '../server/scanner/scannerConfig';
import {
  getOfficialScanSources,
  getSourceCoverageSummary,
} from '../server/scanner/sourceRegistry';
import {
  isValidIsoCalendarDate,
  reconcileCandidateWithExisting,
  sweepExpiredJobs,
  verifyCandidateEvidence,
} from '../server/scanner/verifier';
import { evaluateEligibility } from '../src/utils/eligibility';
import { createEmptyJobDraft } from '../src/utils/jobValidation';
import { createEmptyProfile } from '../src/data/indianStates';
import type { JobNotification, StudentProfile } from '../src/types';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

const FIXED_NOW = new Date('2026-12-22T06:30:00Z'); // 2026-12-22 12:00 PM IST

import { detectDuplicateJobs } from '../src/utils/jobValidation';

const SOURCE_SSC: ScanSourceRecord = {
  sourceId: 'src-ssc',
  organizationName: 'Staff Selection Commission',
  shortCode: 'SSC',
  officialWebsite: 'https://ssc.gov.in',
  officialRecruitmentPage: 'https://ssc.gov.in/home/notice-board',
  feedUrl: 'https://ssc.gov.in/api/notices.json',
  collectionMethod: 'Official API',
  active: true,
};

const SOURCE_UPSC_RSS: ScanSourceRecord = {
  sourceId: 'src-upsc',
  organizationName: 'Union Public Service Commission',
  shortCode: 'UPSC',
  officialWebsite: 'https://upsc.gov.in',
  officialRecruitmentPage: 'https://www.upsc.gov.in/active-examinations/',
  feedUrl: 'https://upsc.gov.in/rss/notices.xml',
  collectionMethod: 'RSS Feed',
  active: true,
};

const SOURCE_HTML_BLOCKED: ScanSourceRecord = {
  sourceId: 'src-drdo',
  organizationName: 'DRDO Recruitment',
  shortCode: 'DRDO',
  officialWebsite: 'https://drdo.gov.in',
  officialRecruitmentPage: 'https://drdo.gov.in/careers',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const SOURCE_ROBOTS_DISALLOWED: ScanSourceRecord = {
  sourceId: 'src-rpsc',
  organizationName: 'Rajasthan Public Service Commission',
  shortCode: 'RPSC',
  officialWebsite: 'https://rpsc.rajasthan.gov.in',
  officialRecruitmentPage: 'https://rpsc.rajasthan.gov.in/restricted/notices',
  collectionMethod: 'Permitted HTML',
  active: true,
};

const SOURCE_MANUAL: ScanSourceRecord = {
  sourceId: 'src-mpsc',
  organizationName: 'Maharashtra Public Service Commission',
  shortCode: 'MPSC',
  officialWebsite: 'https://mpsc.gov.in',
  officialRecruitmentPage: 'https://mpsc.gov.in/adv_notification',
  collectionMethod: 'Manual PDF Review',
  active: true,
};

function makeProfile(overrides: Partial<StudentProfile>): StudentProfile {
  const base = createEmptyProfile();
  return {
    ...base,
    ...overrides,
    skills: {
      ...base.skills,
      ...(overrides.skills ?? {}),
    },
  };
}

function makeResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', ...headers },
  });
}

async function run() {
  await test('URL allowlist permits official Indian gov hosts and blocks unsafe/external URLs', () => {
    assert.equal(isAllowedOfficialUrl('https://upsc.gov.in/sites/default/files/notice.pdf'), true);
    assert.equal(isAllowedOfficialUrl('https://ssc.gov.in/api/notices.json'), true);
    assert.equal(isAllowedOfficialUrl('https://ibps.in/index.php'), true);

    assert.equal(isAllowedOfficialUrl('https://evil-example.com/fake.pdf'), false);
    assert.equal(isAllowedOfficialUrl('http://127.0.0.1:8080/internal'), false);
    assert.equal(isAllowedOfficialUrl('http://169.254.169.254/latest/meta-data/'), false);
    assert.equal(isAllowedOfficialUrl('http://10.0.0.5/admin'), false);
    assert.equal(isAllowedOfficialUrl('https://user:pass@upsc.gov.in/notice.pdf'), false);
    assert.equal(isAllowedOfficialUrl('javascript:alert(1)'), false);
  });

  await test('Redirect guard blocks official domain redirecting to external host', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response('', {
        status: 302,
        headers: { location: 'https://untrusted-site.example/phish' },
      });
    await assert.rejects(
      () => fetchWithRetry('https://ssc.gov.in/redirect', mockFetch, { baseBackoffMs: 0 }),
      /Blocked redirect to non-official domain/
    );
  });

  await test('robots.txt parser honors Disallow, Allow tie-breaks, and Crawl-delay', () => {
    const rules = parseRobotsTxt(`
      User-agent: *
      Disallow: /restricted/
      Allow: /restricted/public/
      Crawl-delay: 5
    `);
    assert.equal(rules.crawlDelayMs, 5000);
    assert.equal(isPathAllowedByRobots('/restricted/notices', rules), false);
    assert.equal(isPathAllowedByRobots('/restricted/public/feed.xml', rules), true);
    assert.equal(isPathAllowedByRobots('/whats-new', rules), true);
  });

  await test('RSS 2.0 and Atom parsers extract official items and drop non-official links', () => {
    const rss = `
      <rss version="2.0"><channel>
        <item>
          <title>Advt No. 12/2026 - Scientific Officer (Computer Science)</title>
          <link>https://upsc.gov.in/sites/default/files/advt-12-2026.pdf</link>
          <description>Total Vacancies: 45. Last Date to Apply: 15-01-2027. Age limit 21-35 years.</description>
          <pubDate>2026-12-20</pubDate>
        </item>
        <item>
          <title>Malicious external link should be dropped</title>
          <link>https://evil-spam.com/notice.pdf</link>
          <description>Fake</description>
        </item>
      </channel></rss>
    `;
    const rssItems = parseRssOrAtomFeed(rss, SOURCE_UPSC_RSS.sourceId, SOURCE_UPSC_RSS.officialWebsite);
    assert.equal(rssItems.length, 1);
    assert.equal(rssItems[0].officialPdfUrl, 'https://upsc.gov.in/sites/default/files/advt-12-2026.pdf');

    const atom = `
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>Combined Recruitment Notification 2027</title>
          <link href="https://upsc.gov.in/notices/2027.pdf" />
          <updated>2026-12-21T00:00:00Z</updated>
          <summary>Advt. No. 01/2027 Total posts: 120</summary>
        </entry>
      </feed>
    `;
    const atomItems = parseRssOrAtomFeed(atom, SOURCE_UPSC_RSS.sourceId, SOURCE_UPSC_RSS.officialWebsite);
    assert.equal(atomItems.length, 1);
    assert.equal(atomItems[0].publicationDate, '2026-12-21');
  });

  await test('HTML parser detects recruitment links and aborts cleanly on CAPTCHA or 403 login wall', () => {
    const cleanHtml = `
      <table><tr>
        <td>2026-12-20</td>
        <td><a href="/uploads/advt-05-2026.pdf">Recruitment for Junior Engineer (Mechanical) Advt 05/2026</a></td>
        <td><a href="/home">Home</a></td>
      </tr></table>
    `;
    const parsed = parseOfficialHtmlNotices(cleanHtml, 'src-ssc', 'https://ssc.gov.in/notices', 200);
    assert.equal(parsed.blockedReason, null);
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0].officialPdfUrl, 'https://ssc.gov.in/uploads/advt-05-2026.pdf');

    const captchaHtml = `<div class="g-recaptcha">Please verify you are human</div>`;
    const blockedCaptcha = parseOfficialHtmlNotices(captchaHtml, 'src-drdo', 'https://drdo.gov.in/careers', 200);
    assert.equal(blockedCaptcha.blockedReason, 'captcha_detected');
    assert.equal(blockedCaptcha.items.length, 0);

    const blocked403 = parseOfficialHtmlNotices('Forbidden', 'src-drdo', 'https://drdo.gov.in/careers', 403);
    assert.equal(blocked403.blockedReason, 'auth_required');
  });

  await test('JSON API parser normalizes structured notices safely', () => {
    const items = parseOfficialJsonFeed(
      {
        notifications: [
          {
            title: 'Junior Engineer Recruitment 2026',
            advtNumber: 'SSC/JE/2026',
            officialUrl: 'https://ssc.gov.in/je-2026',
            officialPdfUrl: 'https://ssc.gov.in/files/je-2026.pdf',
            date: '2026-12-18',
            summary: 'Total vacancies: 950. Pay Level 6. Age 18-32 years. Last date: 2027-01-03.',
          },
          {
            title: 'External spoof dropped',
            officialUrl: 'https://not-gov.example/fake',
          },
        ],
      },
      SOURCE_SSC.sourceId,
      SOURCE_SSC.officialWebsite
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].advtNumberHint, 'SSC/JE/2026');
  });

  await test('Deterministic extractor captures evidence snippets, branches, fees, relaxations, and dates', () => {
    const extraction = extractStructuredNotice(
      {
        sourceId: SOURCE_SSC.sourceId,
        title: 'Recruitment of Technical Assistant (Computer Science) Advt. No. 09/2026',
        officialUrl: 'https://ssc.gov.in/advt-09-2026',
        officialPdfUrl: 'https://ssc.gov.in/files/advt-09-2026.pdf',
        summaryText:
          'Post Name: Technical Assistant. Total Vacancies: 1,250. Pay Scale: Level 7 (Rs. 44,900 - 1,42,400). ' +
          'Qualification: Bachelor Degree in Computer Science or Information Technology. ' +
          'Age Limit: 18-30 years as on 01-01-2027. OBC relaxation 3 years, SC/ST 5 years, PwBD 10 years. ' +
          'Application Fee: Rs. 100. SC/ST and Female candidates exempted. ' +
          'Last date to apply: 04-01-2027. Selection: CBT and Document Verification.',
        extractionSource: 'official_api',
      },
      SOURCE_SSC
    );
    assert.equal(extraction.advtNumber, '09/2026');
    assert.equal(extraction.extractedJob.vacancies, 1250);
    assert.equal(extraction.extractedJob.minAge, 18);
    assert.equal(extraction.extractedJob.maxAgeGeneral, 30);
    assert.equal(extraction.extractedJob.ageCutoffDate, '2027-01-01');
    assert.equal(extraction.extractedJob.applicationEndDate, '2027-01-04');
    assert.equal(extraction.extractedJob.ageRelaxations?.['OBC-NCL'], 3);
    assert.equal(extraction.extractedJob.ageRelaxations?.SC, 5);
    assert.equal(extraction.extractedJob.ageRelaxations?.PwBD, 10);
    assert.equal(extraction.extractedJob.feeGeneral, 100);
    assert.equal(extraction.extractedJob.feeSCST, 0);
    assert.equal(extraction.extractedJob.feeFemaleExempt, true);
    assert.ok(extraction.extractedJob.courseAndBranchRequirements?.includes('Computer Science'));
    assert.ok(extraction.evidence.applicationEndDate?.snippet.length);
  });

  await test('Verification gate never auto-promotes AI-assisted, incomplete, non-gov, or Sample records', () => {
    const baseCandidate = {
      sourceId: SOURCE_SSC.sourceId,
      advtNumber: 'SSC/2026/01',
      title: 'Verified Eligible Notice',
      officialUrl: 'https://ssc.gov.in/n1',
      officialPdfUrl: 'https://ssc.gov.in/n1.pdf',
      contentHash: 'abc',
      isCorrigendum: false,
      noticeKind: 'new_notification' as const,
      verificationStatus: 'Pending Verification' as const,
      extractedJob: { applicationEndDate: '2027-01-15' },
      evidence: {
        title: { value: 'Verified Eligible Notice', sourceUrl: 'https://ssc.gov.in/n1', snippet: 'Verified', confidence: 'high' as const, extractionMethod: 'official_feed' as const },
        officialPdfUrl: { value: 'https://ssc.gov.in/n1.pdf', sourceUrl: 'https://ssc.gov.in/n1', snippet: 'PDF', confidence: 'high' as const, extractionMethod: 'official_feed' as const },
      },
      uncertainFields: [],
      usedAiExtraction: false,
    };

    assert.equal(verifyCandidateEvidence(baseCandidate, SOURCE_SSC, FIXED_NOW).verificationStatus, 'Verified Official Notification');
    assert.equal(verifyCandidateEvidence({ ...baseCandidate, usedAiExtraction: true }, SOURCE_SSC, FIXED_NOW).verificationStatus, 'Pending Verification');
    assert.equal(verifyCandidateEvidence({ ...baseCandidate, officialPdfUrl: '' }, SOURCE_SSC, FIXED_NOW).verificationStatus, 'Pending Verification');
    assert.equal(verifyCandidateEvidence({ ...baseCandidate, isCorrigendum: true }, SOURCE_SSC, FIXED_NOW).verificationStatus, 'Pending Verification');
    assert.equal(
      verifyCandidateEvidence(
        { ...baseCandidate, extractedJob: { ...baseCandidate.extractedJob, verificationStatus: 'Sample / Demo Data' } },
        SOURCE_SSC,
        FIXED_NOW
      ).verificationStatus,
      'Sample / Demo Data'
    );
  });

  await test('Eligibility engine matches engineering/diploma branches and generic attempt caps', () => {
    const job: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'isro-sc-cs-2027',
      title: 'Scientist Engineer SC (Computer Science)',
      organization: 'ISRO',
      shortOrg: 'ISRO',
      advtNumber: 'ISRO/CS/2027',
      applicationStartDate: '2026-12-10',
      applicationEndDate: '2027-01-15',
      ageCutoffDate: '2027-01-15',
      minAge: 18,
      maxAgeGeneral: 28,
      minEducation: 'Graduate',
      allowedStreams: ['Engineering'],
      courseAndBranchRequirements: 'B.E./B.Tech in Computer Science or Information Technology.',
      maxAttemptsGeneral: 4,
      maxAttemptsOBC: 7,
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
    };

    const csStudent = makeProfile({
      fullName: 'Ananya',
      dateOfBirth: '2001-06-15',
      gender: 'Female',
      category: 'General',
      nationality: 'Indian',
      domicileState: 'Karnataka',
      educationLevel: 'Graduate',
      currentEducationStatus: 'Completed',
      stream: 'Engineering',
      branchSpecialization: 'Computer Science & Engineering',
      courseName: 'B.Tech',
      percentage: 78,
      upscAttemptsUsed: 1,
    });
    const civilStudent = makeProfile({
      ...csStudent,
      fullName: 'Rohan',
      branchSpecialization: 'Civil Engineering',
    });
    const missingBranchStudent = makeProfile({
      ...csStudent,
      fullName: 'Kiran',
      branchSpecialization: '',
      courseName: 'B.Tech',
    });
    const exhaustedAttemptsStudent = makeProfile({
      ...csStudent,
      fullName: 'Vikram',
      upscAttemptsUsed: 5,
    });

    assert.equal(evaluateEligibility(csStudent, job, FIXED_NOW).status, 'eligible');
    assert.equal(evaluateEligibility(civilStudent, job, FIXED_NOW).status, 'not_eligible');
    assert.equal(evaluateEligibility(missingBranchStudent, job, FIXED_NOW).status, 'manual_verification');
    assert.equal(evaluateEligibility(exhaustedAttemptsStudent, job, FIXED_NOW).status, 'not_eligible');
  });

  await test('Full pipeline: discovery, verification, dedup, corrigendum, cancellation, robots, CAPTCHA, expiration & daily alerts', async () => {
    const expiredSeed: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'old-open-job',
      title: 'Old Open Notification',
      organization: 'SSC',
      shortOrg: 'SSC',
      advtNumber: 'SSC/OLD/2026',
      officialUrl: 'https://ssc.gov.in/old-2026',
      officialPdfUrl: 'https://ssc.gov.in/files/old-2026.pdf',
      lastVerifiedDate: '2026-11-05',
      applicationStartDate: '2026-11-01',
      applicationEndDate: '2026-12-10', // past FIXED_NOW (2026-12-22)
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
    };

    const existingToExtend: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'ssc-cgl-extend',
      title: 'SSC Combined Graduate Level Examination 2026',
      organization: 'Staff Selection Commission',
      shortOrg: 'SSC',
      sourceId: 'src-ssc',
      advtNumber: 'SSC/CGL/2026',
      officialUrl: 'https://ssc.gov.in/cgl-2026',
      officialPdfUrl: 'https://ssc.gov.in/files/cgl-2026.pdf',
      lastVerifiedDate: '2026-12-02',
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2026-12-28',
      ageCutoffDate: '2027-01-01',
      minAge: 18,
      maxAgeGeneral: 30,
      minEducation: 'Graduate',
      allowedStreams: ['Any'],
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
    };

    const existingToCancel: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'upsc-cancel-2026',
      title: 'UPSC Special Technical Post 2026',
      organization: 'Union Public Service Commission',
      shortOrg: 'UPSC',
      sourceId: 'src-upsc',
      advtNumber: 'UPSC/TECH/2026',
      officialUrl: 'https://upsc.gov.in/tech-2026',
      officialPdfUrl: 'https://upsc.gov.in/files/tech-2026.pdf',
      lastVerifiedDate: '2026-12-02',
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2027-01-10',
      minEducation: 'Graduate',
      allowedStreams: ['Any'],
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
    };

    const sampleSeed: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'demo-record',
      title: 'Sample Demo Notification',
      organization: 'Demo Org',
      shortOrg: 'DEMO',
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2027-01-20',
      verificationStatus: 'Sample / Demo Data',
      recruitmentStatus: 'Active',
      isPublished: true,
    };

    const user: RegisteredUserRecord = {
      uid: 'student-1',
      profile: makeProfile({
        fullName: 'Meera',
        dateOfBirth: '2000-05-10',
        gender: 'Female',
        category: 'OBC-NCL',
        nationality: 'Indian',
        domicileState: 'Telangana',
        educationLevel: 'Graduate',
        currentEducationStatus: 'Completed',
        stream: 'Engineering',
        branchSpecialization: 'Computer Science',
        percentage: 80,
      }),
      trackedStages: {
        'old-open-job': { stage: 'saved', reminderEnabled: true },
        'upsc-cancel-2026': { stage: 'applied', reminderEnabled: true },
      },
      existingAlertIds: new Set<string>(),
    };

    const repo = new InMemoryScannerRepository({
      jobs: [expiredSeed, existingToExtend, existingToCancel, sampleSeed],
      users: [user],
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://ssc.gov.in/robots.txt') return makeResponse('User-agent: *\nAllow: /\n');
      if (url === 'https://upsc.gov.in/robots.txt') return makeResponse('User-agent: *\nAllow: /\n');
      if (url === 'https://www.upsc.gov.in/robots.txt') return makeResponse('User-agent: *\nAllow: /\n');
      if (url === 'https://drdo.gov.in/robots.txt') return makeResponse('User-agent: *\nAllow: /\n');
      if (url === 'https://rpsc.rajasthan.gov.in/robots.txt') return makeResponse('User-agent: *\nDisallow: /restricted/\n');
      if (url === 'https://www.upsc.gov.in/active-examinations/') {
        return makeResponse('<html><body>No active recruitment notifications at present.</body></html>');
      }

      if (url === 'https://ssc.gov.in/api/notices.json') {
        return makeResponse(
          JSON.stringify({
            notifications: [
              {
                title: 'SSC Scientific Assistant (CS) Recruitment 2026',
                advtNumber: 'SSC/SA/2026',
                officialUrl: 'https://ssc.gov.in/sa-2026',
                officialPdfUrl: 'https://ssc.gov.in/files/sa-2026.pdf',
                date: '2026-12-20',
                summary:
                  'Total vacancies: 350. Graduate in Computer Science. Age 18-30 years as on 01-01-2027. Last date to apply: 03-01-2027.',
                structuredPayload: {
                  minAge: 18,
                  maxAgeGeneral: 30,
                  minEducation: 'Graduate',
                  allowedStreams: ['Engineering'],
                  courseAndBranchRequirements: 'B.Tech/B.E. in Computer Science',
                },
              },
              {
                title: 'Corrigendum: Last date extended for SSC CGL 2026',
                advtNumber: 'SSC/CGL/2026',
                officialUrl: 'https://ssc.gov.in/cgl-2026-corrigendum.pdf',
                officialPdfUrl: 'https://ssc.gov.in/cgl-2026-corrigendum.pdf',
                date: '2026-12-22',
                summary: 'Last date extended till 15-01-2027 for Advt SSC/CGL/2026.',
              },
              {
                title: 'Incomplete Notice Without PDF',
                officialUrl: 'https://ssc.gov.in/incomplete-notice',
                summary: 'Details to be announced soon.',
              },
            ],
          }),
          200,
          { 'content-type': 'application/json' }
        );
      }

      if (url === 'https://upsc.gov.in/rss/notices.xml') {
        return makeResponse(`
          <rss version="2.0"><channel>
            <item>
              <title>Cancellation Notice: UPSC Special Technical Post 2026 (Advt UPSC/TECH/2026)</title>
              <link>https://upsc.gov.in/files/tech-2026-cancel.pdf</link>
              <description>Recruitment Advt No. UPSC/TECH/2026 is hereby cancelled.</description>
              <pubDate>2026-12-22</pubDate>
            </item>
          </channel></rss>
        `);
      }

      if (url === 'https://drdo.gov.in/careers') {
        return makeResponse('<html><body><div class="cf-turnstile">Enter captcha</div></body></html>');
      }

      return makeResponse('Not found', 404);
    };

    const sources = [SOURCE_SSC, SOURCE_UPSC_RSS, SOURCE_HTML_BLOCKED, SOURCE_ROBOTS_DISALLOWED, SOURCE_MANUAL];

    // Run 1
    const summary1 = await runDiscoveryPipeline(sources, repo, {
      fetchFn: mockFetch,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });

    assert.equal(summary1.verifiedJobs, 1, 'Expected 1 newly verified official job');
    assert.equal(summary1.pendingJobs, 1, 'Expected 1 incomplete job kept in Pending Verification');
    assert.equal(summary1.updatedJobs, 2, 'Expected 1 deadline extension + 1 cancellation');
    assert.equal(summary1.expiredCount, 1, 'Expected old open job swept to Expired');
    assert.deepEqual(summary1.blockedSources, ['src-drdo']);

    const robotsRun = summary1.runs.find((r) => r.sourceId === 'src-rpsc');
    assert.equal(robotsRun?.status, 'skipped_policy');
    const manualRun = summary1.runs.find((r) => r.sourceId === 'src-mpsc');
    assert.equal(manualRun?.status, 'skipped_policy');

    const extendedJob = repo.jobs.get('ssc-cgl-extend');
    assert.equal(extendedJob?.applicationEndDate, '2027-01-15');

    const cancelledJob = repo.jobs.get('upsc-cancel-2026');
    assert.equal(cancelledJob?.verificationStatus, 'Cancelled');
    assert.equal(cancelledJob?.isPublished, false);

    const expiredJob = repo.jobs.get('old-open-job');
    assert.equal(expiredJob?.verificationStatus, 'Expired');

    const savedAlerts = Array.from(repo.savedAlerts.values());
    assert.ok(savedAlerts.some((a) => a.category === 'match' && a.title.includes('Scientific Assistant')));
    assert.ok(savedAlerts.some((a) => a.category === 'deadline' && a.title.includes('SSC')));
    assert.ok(savedAlerts.some((a) => a.category === 'corrigendum' && a.jobId === 'ssc-cgl-extend'));
    assert.ok(savedAlerts.some((a) => a.category === 'status_change' && a.jobId === 'upsc-cancel-2026'));
    assert.ok(savedAlerts.some((a) => a.category === 'status_change' && a.jobId === 'old-open-job'));
    assert.ok(!savedAlerts.some((a) => a.jobId === 'demo-record'), 'Sample/Demo records must never produce alerts');
    assert.ok(summary1.alertsCreated >= 5);

    // Run 2 (idempotency — exact same upstream data!)
    const summary2 = await runDiscoveryPipeline(sources, repo, {
      fetchFn: mockFetch,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(summary2.newJobs, 0, 'Re-run must not create duplicate jobs');
    assert.equal(summary2.updatedJobs, 0, 'Re-run must not re-apply duplicate corrigenda');
    assert.equal(summary2.alertsCreated, 0, 'Re-run must not create duplicate personalized alerts');
    assert.ok(summary2.duplicatesSkipped >= 4, 'Re-run must skip duplicate hashes');
  });

  await test('Source registry reports exact coverage of real OFFICIAL_SOURCES entries', () => {
    const all = getOfficialScanSources();
    const summary = getSourceCoverageSummary(all);
    assert.equal(summary.total, 36);
    assert.equal(summary.total, all.length);
    assert.equal(
      summary.byMethod['Permitted HTML'] + summary.byMethod['RSS Feed'] + summary.byMethod['Official API'],
      summary.automatableCount
    );
    assert.equal(summary.byMethod['RSS Feed'], 1);
    assert.equal(summary.withFeedUrl, 2);
    const automatable = getOfficialScanSources({ onlyAutomatable: true });
    assert.equal(automatable.length, summary.automatableCount);
    assert.equal(automatable.length, 13);
    assert.ok(automatable.every((s) => s.active && s.collectionMethod !== 'Manual PDF Review'));
  });

  await test('PDF extractor validates headers, blocks unsafe URLs, and extracts real PDF text via unpdf', async () => {
    // Reject HTML disguised as PDF
    const fakePdf = Buffer.from('<html><body>Not a PDF</body></html>', 'utf8');
    assert.equal(hasPdfMagicHeader(fakePdf), false);
    const rejectedNotPdf = await extractTextFromPdfBytes(fakePdf);
    assert.equal(rejectedNotPdf.status, 'not_pdf');

    // Reject non-official PDF URL before network request
    const blocked = await fetchAndExtractOfficialPdf('https://evil.example/notice.pdf');
    assert.equal(blocked.status, 'blocked_domain');

    // Build a valid minimal single-page PDF containing selectable recruitment text
    const textContent =
      'BT /F1 12 Tf 40 720 Td (Advt No. 15/2026 Total Vacancies: 250 Last Date: 2027-01-20) Tj ET';
    const objects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
      `4 0 obj\n<< /Length ${textContent.length} >>\nstream\n${textContent}\nendstream\nendobj\n`,
      '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets: number[] = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdf, 'ascii'));
      pdf += obj;
    }
    const xrefPos = Buffer.byteLength(pdf, 'ascii');
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

    const pdfBytes = new Uint8Array(Buffer.from(pdf, 'ascii'));
    const extracted = await fetchAndExtractOfficialPdf(
      'https://upsc.gov.in/sites/default/files/advt-15-2026.pdf',
      async () =>
        new Response(pdfBytes, {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        })
    );
    assert.equal(extracted.status, 'extracted');
    assert.equal(extracted.totalPages, 1);
    assert.ok(extracted.text.includes('Advt No. 15/2026'));
    assert.ok(extracted.text.includes('250'));
    assert.ok(extracted.text.includes('2027-01-20'));
  });

  await test('Hardened verifier rejects impossible calendar dates, start>end, non-gov evidence URLs, and implicit AI evidence', () => {
    assert.equal(isValidIsoCalendarDate('2027-01-15'), true);
    assert.equal(isValidIsoCalendarDate('2027-02-31'), false);

    const base = {
      sourceId: SOURCE_SSC.sourceId,
      advtNumber: 'SSC/2026/99',
      title: 'Hardening Test Notice',
      officialUrl: 'https://ssc.gov.in/n99',
      officialPdfUrl: 'https://ssc.gov.in/n99.pdf',
      contentHash: 'hash99',
      isCorrigendum: false,
      noticeKind: 'new_notification' as const,
      verificationStatus: 'Pending Verification' as const,
      extractedJob: {
        applicationStartDate: '2027-01-10',
        applicationEndDate: '2027-01-20',
      },
      evidence: {
        title: { value: 'Hardening Test Notice', sourceUrl: 'https://ssc.gov.in/n99', snippet: 'title', confidence: 'high' as const, extractionMethod: 'official_feed' as const },
        officialPdfUrl: { value: 'https://ssc.gov.in/n99.pdf', sourceUrl: 'https://ssc.gov.in/n99', snippet: 'pdf', confidence: 'high' as const, extractionMethod: 'official_feed' as const },
      },
      uncertainFields: [],
      usedAiExtraction: false,
    };

    assert.equal(
      verifyCandidateEvidence(
        { ...base, extractedJob: { applicationStartDate: '2027-01-10', applicationEndDate: '2027-02-31' } },
        SOURCE_SSC,
        FIXED_NOW
      ).verificationStatus,
      'Pending Verification'
    );
    assert.equal(
      verifyCandidateEvidence(
        { ...base, extractedJob: { applicationStartDate: '2027-01-25', applicationEndDate: '2027-01-20' } },
        SOURCE_SSC,
        FIXED_NOW
      ).verificationStatus,
      'Pending Verification'
    );
    assert.equal(
      verifyCandidateEvidence(
        {
          ...base,
          evidence: {
            ...base.evidence,
            title: { ...base.evidence.title, sourceUrl: 'https://evil.example/spoof' },
          },
        },
        SOURCE_SSC,
        FIXED_NOW
      ).verificationStatus,
      'Pending Verification'
    );
    assert.equal(
      verifyCandidateEvidence(
        {
          ...base,
          usedAiExtraction: false,
          evidence: {
            ...base.evidence,
            vacancies: {
              value: 100,
              sourceUrl: 'https://ssc.gov.in/n99',
              snippet: 'AI guess',
              confidence: 'medium' as const,
              extractionMethod: 'gemini_assisted' as const,
            },
          },
        },
        SOURCE_SSC,
        FIXED_NOW
      ).verificationStatus,
      'Pending Verification'
    );
  });

  await test('Reconciliation hardening: weak-score cancellation blocked, invalid/early deadlines rejected, vacancy revisions guarded, and expiration history recorded', () => {
    const existing: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'ssc-tech-2026',
      title: 'Staff Selection Commission Technical Officer Examination 2026',
      organization: 'Staff Selection Commission',
      shortOrg: 'SSC',
      sourceId: 'src-ssc',
      advtNumber: 'SSC/TO/2026',
      officialUrl: 'https://ssc.gov.in/to-2026',
      officialPdfUrl: 'https://ssc.gov.in/files/to-2026.pdf',
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2027-01-10',
      vacancies: 100,
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
    };

    // Weak-score cancellation (title similarity only, different advtNumber & PDF) must NOT mutate existing job
    const weakCancel = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ssc',
        advtNumber: 'SSC/OTHER/999',
        title: 'Staff Selection Commission Technical Officer Examination 2026',
        officialUrl: 'https://ssc.gov.in/other-cancel',
        officialPdfUrl: 'https://ssc.gov.in/files/other-cancel.pdf',
        contentHash: 'hash-weak-cancel',
        isCorrigendum: true,
        noticeKind: 'cancellation',
        verificationStatus: 'Pending Verification',
      },
      [existing],
      new Set()
    );
    // Phase 4.14: unmatched cancellation corrigendum is held unresolved (never mutates unrelated job or creates standalone vacancy)
    assert.equal(weakCancel.action, 'corrigendum_unresolved');
    assert.equal(weakCancel.matchedJobId, undefined);

    // Impossible calendar deadline (2027-02-31) must NOT overwrite existing closing date
    const impossibleDeadline = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ssc',
        advtNumber: 'SSC/TO/2026',
        title: 'Corrigendum for SSC TO 2026',
        officialUrl: 'https://ssc.gov.in/to-2026-corr1',
        officialPdfUrl: 'https://ssc.gov.in/files/to-2026-corr1.pdf',
        contentHash: 'hash-impossible-date',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-02-31' },
      },
      [existing],
      new Set()
    );
    assert.notEqual(impossibleDeadline.action, 'corrigendum_deadline_change');
    assert.equal(impossibleDeadline.updatedFields?.applicationEndDate, undefined);

    // Deadline preceding applicationStartDate must NOT overwrite existing closing date
    const earlyDeadline = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ssc',
        advtNumber: 'SSC/TO/2026',
        title: 'Corrigendum for SSC TO 2026',
        officialUrl: 'https://ssc.gov.in/to-2026-corr2',
        officialPdfUrl: 'https://ssc.gov.in/files/to-2026-corr2.pdf',
        contentHash: 'hash-early-date',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2026-11-15' },
      },
      [existing],
      new Set()
    );
    assert.notEqual(earlyDeadline.action, 'corrigendum_deadline_change');
    assert.equal(earlyDeadline.updatedFields?.applicationEndDate, undefined);

    // Deterministic vacancy_revision updates vacancies
    const detVacancy = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ssc',
        advtNumber: 'SSC/TO/2026',
        title: 'Corrigendum: Revised Vacancies for SSC TO 2026',
        officialUrl: 'https://ssc.gov.in/to-2026-vac',
        officialPdfUrl: 'https://ssc.gov.in/files/to-2026-vac.pdf',
        contentHash: 'hash-det-vac',
        isCorrigendum: true,
        noticeKind: 'vacancy_revision',
        verificationStatus: 'Pending Verification',
        usedAiExtraction: false,
        extractedJob: { vacancies: 245 },
        evidence: {
          vacancies: {
            value: 245,
            sourceUrl: 'https://ssc.gov.in/files/to-2026-vac.pdf',
            snippet: 'Revised vacancies: 245',
            confidence: 'high',
            extractionMethod: 'official_feed',
          },
        },
      },
      [existing],
      new Set()
    );
    assert.equal(detVacancy.action, 'corrigendum_update');
    assert.equal(detVacancy.updatedFields?.vacancies, 245);

    // AI-assisted vacancy_revision must NOT update vacancies
    const aiVacancy = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ssc',
        advtNumber: 'SSC/TO/2026',
        title: 'Corrigendum: Revised Vacancies for SSC TO 2026',
        officialUrl: 'https://ssc.gov.in/to-2026-vac-ai',
        officialPdfUrl: 'https://ssc.gov.in/files/to-2026-vac-ai.pdf',
        contentHash: 'hash-ai-vac',
        isCorrigendum: true,
        noticeKind: 'vacancy_revision',
        verificationStatus: 'Pending Verification',
        usedAiExtraction: true,
        extractedJob: { vacancies: 999 },
        evidence: {
          vacancies: {
            value: 999,
            sourceUrl: 'https://ssc.gov.in/files/to-2026-vac-ai.pdf',
            snippet: 'AI guess',
            confidence: 'high',
            extractionMethod: 'gemini_assisted',
          },
        },
      },
      [existing],
      new Set()
    );
    assert.equal(aiVacancy.updatedFields?.vacancies, undefined);

    // Expiration sweep records audit entry in verificationHistory
    const expiredSeed: JobNotification = {
      ...existing,
      id: 'ssc-expired-history',
      applicationEndDate: '2026-12-01',
      verificationHistory: [],
    };
    const swept = sweepExpiredJobs([expiredSeed], FIXED_NOW);
    assert.equal(swept.updated.length, 1);
    const latest = swept.updated[0].verificationHistory?.at(-1);
    assert.equal(latest?.status, 'Expired');
    assert.equal(latest?.action, 'expired');
    assert.equal(latest?.at, FIXED_NOW.toISOString());
    assert.ok((latest?.note ?? '').length > 0 && (latest?.note ?? '').length <= 500);
  });

  await test('Corrigendum verificationNotes truncated <= 1000 chars and history note <= 500 chars', async () => {
    const longExisting: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'ssc-long-notes',
      title: 'SSC Long Notes Test 2026',
      organization: 'Staff Selection Commission',
      shortOrg: 'SSC',
      sourceId: 'src-ssc',
      advtNumber: 'SSC/LONG/2026',
      officialUrl: 'https://ssc.gov.in/long-2026',
      officialPdfUrl: 'https://ssc.gov.in/files/long-2026.pdf',
      applicationStartDate: '2026-12-01',
      applicationEndDate: '2027-01-10',
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      isPublished: true,
      verificationNotes: 'N'.repeat(920),
    };
    const repo = new InMemoryScannerRepository({ jobs: [longExisting] });
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) return makeResponse('User-agent: *\nAllow: /\n');
      return makeResponse(
        JSON.stringify({
          notifications: [
            {
              title: `Corrigendum ${'A'.repeat(600)} Advt SSC/LONG/2026`,
              advtNumber: 'SSC/LONG/2026',
              officialUrl: 'https://ssc.gov.in/long-2026-corr',
              officialPdfUrl: 'https://ssc.gov.in/files/long-2026-corr.pdf',
              date: '2026-12-22',
              summary: 'General corrigendum update for Advt SSC/LONG/2026.',
            },
          ],
        }),
        200,
        { 'content-type': 'application/json' }
      );
    };

    const summary = await runDiscoveryPipeline([SOURCE_SSC], repo, {
      fetchFn: mockFetch,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      enablePdfExtraction: false,
      now: FIXED_NOW,
    });
    assert.equal(summary.updatedJobs, 1);
    const updated = repo.jobs.get('ssc-long-notes')!;
    const notesLen = (updated.verificationNotes ?? '').length;
    assert.ok(notesLen > 0 && notesLen <= 1000, `Expected 1..1000 chars, got ${notesLen}`);
    const latestHistory = updated.verificationHistory?.at(-1);
    assert.ok((latestHistory?.note ?? '').length <= 500, `Expected history note <= 500 chars, got ${(latestHistory?.note ?? '').length}`);
  });

  await test('Default enablePdfExtraction triggers PDF extraction when critical fields are missing', async () => {
    const textContent =
      'BT /F1 12 Tf 40 720 Td (Advt No. 22/2026 Total Vacancies: 321 Last Date: 2027-01-25) Tj ET';
    const objects = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
      `4 0 obj\n<< /Length ${textContent.length} >>\nstream\n${textContent}\nendstream\nendobj\n`,
      '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets: number[] = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdf, 'ascii'));
      pdf += obj;
    }
    const xrefPos = Buffer.byteLength(pdf, 'ascii');
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    const pdfBytes = new Uint8Array(Buffer.from(pdf, 'ascii'));

    const repo = new InMemoryScannerRepository();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) return makeResponse('User-agent: *\nAllow: /\n');
      if (url.endsWith('.pdf')) {
        return new Response(pdfBytes, {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      return makeResponse(
        JSON.stringify({
          notifications: [
            {
              title: 'SSC PDF Default Test Recruitment',
              officialUrl: 'https://ssc.gov.in/pdf-default',
              officialPdfUrl: 'https://ssc.gov.in/files/advt-22-2026.pdf',
              date: '2026-12-20',
              summary: 'See official notification PDF for details.',
            },
          ],
        }),
        200,
        { 'content-type': 'application/json' }
      );
    };

    // Intentionally omit enablePdfExtraction to verify it defaults to true
    const summary = await runDiscoveryPipeline([SOURCE_SSC], repo, {
      fetchFn: mockFetch,
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(summary.pdfStats.attempted, 1);
    assert.equal(summary.pdfStats.extracted, 1);
    const savedJob = Array.from(repo.jobs.values())[0];
    assert.equal(savedJob.vacancies, 321);
    assert.equal(savedJob.applicationEndDate, '2027-01-25');
  });

  await test('Cloud Run HTTP handler fails closed without auth verifier, forwards onlyAutomatable, and emits only newly created alerts', async () => {
    const makeMockRes = () => {
      let statusCode = 200;
      let body: unknown = null;
      const res = {
        status(code: number) {
          statusCode = code;
          return res;
        },
        json(payload: unknown) {
          body = payload;
          return res;
        },
      };
      return { res: res as unknown as ExpressResponse, getStatus: () => statusCode, getBody: () => body };
    };

    const healthOut = makeMockRes();
    createHealthHandler()({ method: 'GET' } as ExpressRequest, healthOut.res);
    assert.equal(healthOut.getStatus(), 200);
    assert.deepEqual(healthOut.getBody(), { ok: true, status: 'ready' });

    const user: RegisteredUserRecord = {
      uid: 'handler-u1',
      profile: makeProfile({
        fullName: 'Priya',
        dateOfBirth: '2001-04-10',
        gender: 'Female',
        category: 'General',
        nationality: 'Indian',
        educationLevel: 'Graduate',
        currentEducationStatus: 'Completed',
        stream: 'Engineering',
        branchSpecialization: 'Computer Science',
      }),
      existingAlertIds: new Set<string>(),
    };
    const repo = new InMemoryScannerRepository({ users: [user] });
    const unconfigured = createDiscoveryHttpHandler({ repository: repo, getSources: () => [] });
    const out503 = makeMockRes();
    await unconfigured({ method: 'POST', headers: {} } as ExpressRequest, out503.res);
    assert.equal(out503.getStatus(), 503);

    const seenOnlyAutomatable: boolean[] = [];
    const persistedBatches: DailyUserAlert[][] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/robots.txt')) return makeResponse('User-agent: *\nAllow: /\n');
      return makeResponse(
        JSON.stringify({
          notifications: [
            {
              title: 'SSC Handler Callback Test 2026',
              advtNumber: 'SSC/HC/2026',
              officialUrl: 'https://ssc.gov.in/hc-2026',
              officialPdfUrl: 'https://ssc.gov.in/files/hc-2026.pdf',
              date: '2026-12-20',
              summary: 'Total vacancies: 50. Last date to apply: 2027-01-18.',
              structuredPayload: {
                minAge: 18,
                maxAgeGeneral: 30,
                minEducation: 'Graduate',
                allowedStreams: ['Any'],
              },
            },
          ],
        }),
        200,
        { 'content-type': 'application/json' }
      );
    };

    const handler = createDiscoveryHttpHandler({
      repository: repo,
      fetchFn: mockFetch,
      getSources: ({ onlyAutomatable }) => {
        seenOnlyAutomatable.push(onlyAutomatable);
        return [SOURCE_SSC];
      },
      onAlertsPersisted: (createdAlerts) => {
        persistedBatches.push(createdAlerts);
      },
      verifyBearerToken: (tok) => tok === 'valid-oidc-token',
    });
    const out405 = makeMockRes();
    await handler({ method: 'GET', headers: {} } as ExpressRequest, out405.res);
    assert.equal(out405.getStatus(), 405);

    const out401 = makeMockRes();
    await handler(
      { method: 'POST', headers: { authorization: 'Bearer wrong' } } as ExpressRequest,
      out401.res
    );
    assert.equal(out401.getStatus(), 401);

    const outRun1 = makeMockRes();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer valid-oidc-token' },
        body: { onlyAutomatable: true, enablePdfExtraction: false },
      } as ExpressRequest,
      outRun1.res
    );
    assert.equal(outRun1.getStatus(), 200);
    assert.equal((outRun1.getBody() as { ok: boolean }).ok, true);
    assert.deepEqual(seenOnlyAutomatable, [true]);
    assert.equal(persistedBatches.length, 1);
    assert.ok(persistedBatches[0].length >= 1, 'Expected newly created alerts on Run 1');
    assert.equal('createdAlerts' in (outRun1.getBody() as Record<string, unknown>), false);

    const outRun2 = makeMockRes();
    await handler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer valid-oidc-token' },
        body: { onlyAutomatable: false, enablePdfExtraction: false },
      } as ExpressRequest,
      outRun2.res
    );
    assert.equal(outRun2.getStatus(), 200);
    assert.deepEqual(seenOnlyAutomatable, [true, false]);
    assert.equal(persistedBatches.length, 2);
    assert.equal(persistedBatches[1].length, 0, 'Expected empty newly created alerts on duplicate Run 2');
  });

  await test('Phase 4.6 hardening: robots.txt $ anchor, fail-closed 403/500/timeout, PDF robots block, multi-hop redirects, loop cap, Crawl-delay, and rate limiter', async () => {
    const endRules = parseRobotsTxt('User-agent: *\nDisallow: /secret$\nDisallow: /pdfs/\nCrawl-delay: 1\n');
    assert.equal(isPathAllowedByRobots('/secret', endRules), false);
    assert.equal(isPathAllowedByRobots('/secret/public', endRules), true);
    assert.equal(isPathAllowedByRobots('/pdfs/notice.pdf', endRules), false);

    // Fail-closed robots.txt on 403, 500, and timeout/error
    for (const mode of ['403', '500', 'throw'] as const) {
      const repoFail = new InMemoryScannerRepository();
      const summary = await runDiscoveryPipeline([SOURCE_SSC], repoFail, {
        fetchFn: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/robots.txt')) {
            if (mode === 'throw') throw new Error('robots timeout');
            return makeResponse('Blocked', mode === '403' ? 403 : 500);
          }
          throw new Error('Should NEVER fetch portal when robots.txt is unavailable');
        },
        minDelayBetweenSameDomainMs: 0,
        baseBackoffMs: 0,
        now: FIXED_NOW,
      });
      assert.equal(summary.runs[0].status, 'skipped_policy', `robots.txt ${mode} must fail closed`);
    }

    // PDF URL blocked by robots.txt must NOT be downloaded
    let pdfDownloaded = false;
    const repoPdfRobots = new InMemoryScannerRepository();
    const pdfBlockedSummary = await runDiscoveryPipeline([SOURCE_SSC], repoPdfRobots, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return makeResponse('User-agent: *\nDisallow: /pdfs/\n');
        if (url.endsWith('.pdf')) {
          pdfDownloaded = true;
          return makeResponse('should not reach');
        }
        return makeResponse(
          JSON.stringify({
            notifications: [
              {
                title: 'SSC PDF Robots Test 2026',
                officialUrl: 'https://ssc.gov.in/item',
                officialPdfUrl: 'https://ssc.gov.in/pdfs/blocked.pdf',
                summary: 'See PDF for details.',
              },
            ],
          }),
          200,
          { 'content-type': 'application/json' }
        );
      },
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      now: FIXED_NOW,
    });
    assert.equal(pdfDownloaded, false, 'PDF blocked by robots.txt must not be fetched');
    assert.equal(pdfBlockedSummary.pdfStats.attempted, 1);

    // Multi-hop redirect gov -> gov -> evil blocked
    let hopCount = 0;
    await assert.rejects(
      () =>
        fetchWithRetry(
          'https://ssc.gov.in/hop1',
          async (input) => {
            hopCount++;
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith('/hop1')) {
              return new Response('', { status: 302, headers: { location: 'https://ssc.gov.in/hop2' } });
            }
            return new Response('', { status: 302, headers: { location: 'https://evil.example/payload' } });
          },
          { baseBackoffMs: 0 }
        ),
      /Blocked redirect to non-official domain/
    );
    assert.equal(hopCount, 2);

    // >3 redirect loop terminated with non-retryable error
    let loopHops = 0;
    await assert.rejects(
      () =>
        fetchWithRetry(
          'https://ssc.gov.in/loop',
          async () => {
            loopHops++;
            return new Response('', { status: 302, headers: { location: 'https://ssc.gov.in/loop' } });
          },
          { baseBackoffMs: 0 }
        ),
      /too many redirects/
    );
    assert.equal(loopHops, 4);

    // DomainRateLimiter enforces minimum delay between same-host requests
    const { DomainRateLimiter } = await import('../server/scanner/compliance');
    const recordedSleeps: number[] = [];
    const limiter = new DomainRateLimiter(50, async (ms) => {
      recordedSleeps.push(ms);
    });
    await limiter.waitForDomain('https://ssc.gov.in/a');
    await limiter.waitForDomain('https://ssc.gov.in/b', 200);
    assert.equal(recordedSleeps.length, 1);
    assert.ok(recordedSleeps[0] > 0 && recordedSleeps[0] <= 200);
  });

  await test('Phase 4.6 PDF hardening: oversized PDF, custom maxResponseBytes, page cap, scanned_or_empty, corrupt bytes, and redirect cap', async () => {
    // Oversized custom maxResponseBytes forwarded to extractTextFromPdfBytes
    const smallBytes = new Uint8Array(Buffer.from('%PDF-1.4\n' + 'x'.repeat(200), 'ascii'));
    const tooLarge = await extractTextFromPdfBytes(smallBytes, { maxResponseBytes: 100 });
    assert.equal(tooLarge.status, 'too_large');

    // Corrupt %PDF- bytes fail cleanly
    const corrupt = await extractTextFromPdfBytes(new Uint8Array(Buffer.from('%PDF-1.4\ngarbage', 'ascii')));
    assert.equal(corrupt.status, 'failed');

    // Scanned / empty 1-page PDF
    const blankContent = 'BT /F1 12 Tf 40 720 Td () Tj ET';
    const makeMultiPagePdf = (pageTexts: string[]) => {
      const objs: string[] = [];
      const kids: string[] = [];
      const pageObjNums: number[] = [];
      // obj 1 = Catalog, obj 2 = Pages, obj 3 = Font
      for (let i = 0; i < pageTexts.length; i++) {
        const pageNum = 4 + i * 2;
        const streamNum = pageNum + 1;
        pageObjNums.push(pageNum);
        kids.push(`${pageNum} 0 R`);
        const content = `BT /F1 12 Tf 40 720 Td (${pageTexts[i]}) Tj ET`;
        objs.push(
          `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${streamNum} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`
        );
        objs.push(
          `${streamNum} 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`
        );
      }
      const allObjs = [
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        `2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageTexts.length} >>\nendobj\n`,
        '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
        ...objs,
      ];
      let pdf = '%PDF-1.4\n';
      const offsets: number[] = [0];
      for (const o of allObjs) {
        offsets.push(Buffer.byteLength(pdf, 'ascii'));
        pdf += o;
      }
      const xref = Buffer.byteLength(pdf, 'ascii');
      pdf += `xref\n0 ${allObjs.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= allObjs.length; i++) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      pdf += `trailer\n<< /Size ${allObjs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      return new Uint8Array(Buffer.from(pdf, 'ascii'));
    };

    const scanned = await extractTextFromPdfBytes(makeMultiPagePdf([blankContent]));
    assert.equal(scanned.status, 'scanned_or_empty');

    // 2-page PDF with maxPages: 1 extracts only page 1
    const twoPage = makeMultiPagePdf([
      'Page One Content: Advt No 01/2027 Total Vacancies 50 Last Date 2027-01-30',
      'Page Two Content: Should NOT be extracted under maxPages 1 cap',
    ]);
    const capped = await extractTextFromPdfBytes(twoPage, { maxPages: 1 });
    assert.equal(capped.status, 'extracted');
    assert.equal(capped.totalPages, 2);
    assert.equal(capped.pagesExtracted, 1);
    assert.ok(capped.text.includes('Page One Content'));
    assert.equal(capped.text.includes('Page Two Content'), false);

    // >3 redirects on PDF returns failed status
    const redirectFail = await fetchAndExtractOfficialPdf(
      'https://ssc.gov.in/loop.pdf',
      async () => new Response('', { status: 302, headers: { location: 'https://ssc.gov.in/loop.pdf' } })
    );
    assert.equal(redirectFail.status, 'failed');
    assert.ok((redirectFail.reason ?? '').includes('Too many redirects'));
  });

  await test('Phase 4.6 integrity: corrigenda never reactivate Expired/Cancelled jobs, newest notes preserved, and PDF query-string dedup works', async () => {
    const expiredJob: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'ssc-exp-locked',
      title: 'SSC Expired Locked 2026',
      organization: 'SSC',
      shortOrg: 'SSC',
      sourceId: 'src-ssc',
      advtNumber: 'SSC/EXP/2026',
      officialUrl: 'https://ssc.gov.in/exp',
      officialPdfUrl: 'https://ssc.gov.in/exp.pdf',
      applicationStartDate: '2026-10-01',
      applicationEndDate: '2026-11-01',
      verificationStatus: 'Expired',
      recruitmentStatus: 'Closed',
      isPublished: false,
    };
    const cancelledJob: JobNotification = {
      ...expiredJob,
      id: 'ssc-can-locked',
      advtNumber: 'SSC/CAN/2026',
      verificationStatus: 'Cancelled',
    };

    const extOnExpired = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ssc',
        advtNumber: 'SSC/EXP/2026',
        title: 'Corrigendum: Last date extended for SSC/EXP/2026',
        officialUrl: 'https://ssc.gov.in/exp-corr',
        officialPdfUrl: 'https://ssc.gov.in/exp-corr.pdf',
        contentHash: 'h-exp-corr',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-02-01' },
      },
      [expiredJob],
      new Set()
    );
    assert.equal(extOnExpired.action, 'corrigendum_update');
    assert.equal(extOnExpired.updatedFields?.verificationStatus, undefined, 'Must NOT reactivate Expired job');
    assert.equal(extOnExpired.updatedFields?.applicationEndDate, undefined);

    const extOnCancelled = reconcileCandidateWithExisting(
      {
        sourceId: 'src-ssc',
        advtNumber: 'SSC/CAN/2026',
        title: 'Corrigendum: Last date extended for SSC/CAN/2026',
        officialUrl: 'https://ssc.gov.in/can-corr',
        officialPdfUrl: 'https://ssc.gov.in/can-corr.pdf',
        contentHash: 'h-can-corr',
        isCorrigendum: true,
        noticeKind: 'deadline_extension',
        verificationStatus: 'Pending Verification',
        extractedJob: { applicationEndDate: '2027-02-01' },
      },
      [cancelledJob],
      new Set()
    );
    assert.equal(extOnCancelled.action, 'corrigendum_update');
    assert.equal(extOnCancelled.updatedFields?.verificationStatus, undefined, 'Must NOT reactivate Cancelled job');

    // Newest corrigendum note preserved when total >1000 chars
    const oldNotesJob: JobNotification = {
      ...expiredJob,
      id: 'ssc-notes-order',
      advtNumber: 'SSC/NOTES/2026',
      verificationStatus: 'Verified Official Notification',
      recruitmentStatus: 'Active',
      applicationEndDate: '2027-01-20',
      verificationNotes: 'OLD_NOTE_'.repeat(120),
    };
    const repoNotes = new InMemoryScannerRepository({ jobs: [oldNotesJob] });
    await runDiscoveryPipeline([SOURCE_SSC], repoNotes, {
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/robots.txt')) return makeResponse('User-agent: *\nAllow: /\n');
        return makeResponse(
          JSON.stringify({
            notifications: [
              {
                title: 'Corrigendum LATEST_CORR_MARKER for Advt SSC/NOTES/2026',
                advtNumber: 'SSC/NOTES/2026',
                officialUrl: 'https://ssc.gov.in/notes-corr',
                officialPdfUrl: 'https://ssc.gov.in/notes-corr.pdf',
                summary: 'Corrigendum update for Advt SSC/NOTES/2026.',
              },
            ],
          }),
          200,
          { 'content-type': 'application/json' }
        );
      },
      minDelayBetweenSameDomainMs: 0,
      baseBackoffMs: 0,
      enablePdfExtraction: false,
      now: FIXED_NOW,
    });
    const savedNotes = repoNotes.jobs.get('ssc-notes-order')?.verificationNotes ?? '';
    assert.ok(savedNotes.length <= 1000);
    assert.ok(savedNotes.includes('LATEST_CORR_MARKER'), 'Newest corrigendum note must be preserved');

    // PDF duplicate detection with query string (?v=2)
    const dupA: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'dup-a',
      title: 'Notice A',
      officialPdfUrl: 'https://ssc.gov.in/files/notice.pdf?v=2',
    };
    const dupB: JobNotification = {
      ...createEmptyJobDraft(),
      id: 'dup-b',
      title: 'Notice B',
      officialPdfUrl: 'https://ssc.gov.in/files/notice.pdf?v=2',
    };
    const dupCheck = detectDuplicateJobs(dupB, [dupA]);
    assert.ok(dupCheck.length >= 1, 'Expected identical PDF URL with query string to be flagged as duplicate');
  });

  console.log(`\nALL ${passed} SCANNER PIPELINE TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
