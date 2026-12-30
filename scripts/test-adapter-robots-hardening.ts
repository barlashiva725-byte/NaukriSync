/**
 * Offline Hardening Tests — Two-Hop Adapter, RFC 9309 robots.txt Precedence & Maintenance Error Detection
 */

import assert from 'node:assert/strict';
import { isPathAllowedByRobots, parseRobotsTxt } from '../server/scanner/compliance';
import { createTwoHopHtmlAdapter } from '../server/scanner/adapters/twoHopHtmlAdapter';
import { validatePortalHtmlContent, type AdapterExecutionContext } from '../server/scanner/adapters/types';
import type { ScanSourceRecord } from '../server/scanner/scannerConfig';

const SOURCE: ScanSourceRecord = {
  sourceId: 'src-isro',
  organizationName: 'Indian Space Research Organisation',
  shortCode: 'ISRO',
  officialWebsite: 'https://www.isro.gov.in',
  officialRecruitmentPage: 'https://www.isro.gov.in/Careers.html',
  collectionMethod: 'Permitted HTML',
  active: true,
};

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`PASS: ${name}`);
}

async function run() {
  console.log('\n=== Adapter & RFC 9309 robots.txt Hardening Tests ===\n');

  await test('1. parseRobotsTxt gives specific NaukriSync group precedence over wildcard * (disallow overrides allow)', () => {
    const robots = [
      'User-agent: *',
      'Allow: /',
      'Crawl-delay: 2',
      '',
      'User-agent: NaukriSync',
      'Disallow: /careers/',
    ].join('\n');
    const rules = parseRobotsTxt(robots);
    assert.equal(isPathAllowedByRobots('/careers/list.html', rules), false);
    assert.equal(isPathAllowedByRobots('/about.html', rules), true);
    assert.equal(rules.crawlDelayMs, 2000);
  });

  await test('2. parseRobotsTxt gives specific NaukriSync Allow precedence over wildcard Disallow: /', () => {
    const robots = [
      'User-agent: *',
      'Disallow: /',
      '',
      'User-agent: naukrisync-bot',
      'Allow: /recruitment/',
      'Disallow: /admin/',
    ].join('\n');
    const rules = parseRobotsTxt(robots);
    assert.equal(isPathAllowedByRobots('/recruitment/notice.html', rules), true);
    assert.equal(isPathAllowedByRobots('/admin/panel', rules), false);
    assert.equal(isPathAllowedByRobots('/other/page.html', rules), true);
  });

  await test('3. parseRobotsTxt ignores unrelated agents and uses wildcard * when no specific group exists', () => {
    const robots = [
      'User-agent: BadCrawler',
      'Disallow: /',
      '',
      'User-agent: *',
      'Disallow: /private/',
    ].join('\n');
    const rules = parseRobotsTxt(robots);
    assert.equal(isPathAllowedByRobots('/private/x', rules), false);
    assert.equal(isPathAllowedByRobots('/public/x', rules), true);
  });

  await test('4. parseRobotsTxt preserves RFC 9309 Allow tie-break & longest-match inside winning group', () => {
    const robots = [
      'User-agent: *',
      'Disallow: /careers/',
      'Allow: /careers/public/',
      'Disallow: /careers/public/internal/',
    ].join('\n');
    const rules = parseRobotsTxt(robots);
    assert.equal(isPathAllowedByRobots('/careers/secret.html', rules), false);
    assert.equal(isPathAllowedByRobots('/careers/public/advt.html', rules), true);
    assert.equal(isPathAllowedByRobots('/careers/public/internal/x', rules), false);
  });

  await test('5. validatePortalHtmlContent detects HTTP 200 maintenance and 504 gateway timeout pages', () => {
    const maintTitle = '<html><head><title>Scheduled Maintenance</title></head><body><a href="/">Home</a><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a><a href="/d">D</a></body></html>';
    const maintHeading = '<html><head><title>ISRO Portal</title></head><body><h1>Site Under Maintenance</h1><p>Back shortly.</p><a href="/">Home</a></body></html>';
    const gw504 = '<html><head><title>Portal</title></head><body><h2>504 Gateway Timeout</h2><p>Upstream timed out.</p></body></html>';
    const svcUnavail = '<html><head><title>Portal</title></head><body><h1>Service Temporarily Unavailable</h1></body></html>';

    assert.equal(validatePortalHtmlContent(maintTitle, SOURCE).issue, 'error_page');
    assert.equal(validatePortalHtmlContent(maintHeading, SOURCE).issue, 'error_page');
    assert.equal(validatePortalHtmlContent(gw504, SOURCE).issue, 'error_page');
    assert.equal(validatePortalHtmlContent(svcUnavail, SOURCE).issue, 'error_page');

    const legitimate = '<html><head><title>ISRO Careers</title></head><body><h1>Current Recruitment Opportunities</h1><a href="/advt1.html">Recruitment of Scientist 2026</a></body></html>';
    assert.equal(validatePortalHtmlContent(legitimate, SOURCE).ok, true);
  });

  await test('6. twoHopHtmlAdapter extracts Liferay .pdf/<uuid> PDFs, decodes hex/decimal entities, and deduplicates fragment variants', async () => {
    const fetchedDetails: string[] = [];
    const adapter = createTwoHopHtmlAdapter({
      adapterId: 'test-two-hop',
      sourceIds: ['src-isro'],
      detailUrlPattern: /\/detail\/\d+/i,
      maxDetailPages: 5,
    });
    const ctx: AdapterExecutionContext = {
      allowedHostnames: new Set(['www.isro.gov.in']),
      maxDetailPagesPerRun: 5,
      maxNoticesPerSource: 10,
      resumeDeferredUrls: ['https://www.isro.gov.in/detail/102#section'],
      prepareRequest: async () => ({ allowed: true, crawlDelayMs: null }),
      fetchText: async (url) => {
        if (url === SOURCE.officialRecruitmentPage) {
          return {
            status: 200,
            url,
            contentType: 'text/html',
            blockedReason: null,
            body: `<html><body><ul>
              <li><a href="https://www.isro.gov.in/detail/101">Recruitment Notification 101 Engineer</a></li>
              <li><a href="https://www.isro.gov.in/detail/102">Recruitment Notification 102 Scientist</a></li>
              <li><a href="https://www.isro.gov.in/detail/102#top">Recruitment Notification 102 Duplicate Anchor</a></li>
            </ul></body></html>`,
          };
        }
        fetchedDetails.push(url);
        return {
          status: 200,
          url,
          contentType: 'text/html',
          blockedReason: null,
          body: `<html><body>
            <a href="/documents/100/advt_detailed.pdf/12345678-abcd-ef12-3456-7890abcdef12#page=1">Detailed Advt &#x2013; Eng &#38; Tech</a>
            <a href="/documents/100/advt_detailed.pdf/12345678-abcd-ef12-3456-7890abcdef12#page=2">Duplicate Fragment Link</a>
            <a href="https://evil.example.com/fake.pdf/12345678-abcd-ef12-3456-7890abcdef12">Spoofed PDF</a>
          </body></html>`,
        };
      },
    };

    const res = await adapter.discover(SOURCE, ctx);
    // Detail 102 resumed first because resumeDeferredUrls stripped #section fragment!
    assert.equal(fetchedDetails[0], 'https://www.isro.gov.in/detail/102');
    // Fragment duplicate (/detail/102#top) was NOT fetched twice!
    assert.equal(fetchedDetails.length, 2);
    assert.equal(res.items.length, 2);
    assert.equal(
      res.items[0].officialPdfUrl,
      'https://www.isro.gov.in/documents/100/advt_detailed.pdf/12345678-abcd-ef12-3456-7890abcdef12'
    );
    assert.ok(res.items[0].rawContent?.includes('Detailed Advt – Eng & Tech'));
    assert.ok(!res.items.some((i) => i.officialPdfUrl.includes('evil.example.com')));
  });

  console.log(`\nALL ${passed} ADAPTER & ROBOTS HARDENING TESTS PASSED.\n`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
