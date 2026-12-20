// The old-site import keeps only what the client's pages really say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verify } from './oldsite.mjs';

const site = {
  site: 'https://www.gulfplumbing.example',
  pages: [{
    path: '/', title: 'Gulf Plumbing | Lake Harbor, FL', headings: ['Water Heater Repair', 'Drain Cleaning'],
    text: 'Gulf Plumbing. Call (239) 555-0142 or email office@gulfplumbing.example. Serving Lake Harbor and River City, FL since 2009. '
      + 'Water Heater Repair: Same-week repairs for tank and tankless heaters. Drain Cleaning. Open Mon-Fri 8am-5pm. License CFC1234567. '
      + 'About us: We are a small family crew who answer our own phone. "They fixed our heater the same day." - Maria G., Google, March 2024',
    tel: ['+12395550142'], mailto: ['office@gulfplumbing.example'], jsonld: '',
  }],
};

test('details written on the pages are kept', () => {
  const { found, dropped } = verify(site, {
    name: 'Gulf Plumbing', trade: 'plumbing', phone: '(239) 555-0142', email: 'office@gulfplumbing.example', city: 'Lake Harbor', region: 'FL',
    hours: 'Mon-Fri 8am-5pm', since: '2009', licenseNumber: 'CFC1234567',
    services: [{ name: 'Water Heater Repair', short: 'Same-week repairs for tank and tankless heaters.' }, { name: 'Drain Cleaning', short: '' }],
    areas: ['Lake Harbor', 'River City'], about: 'We are a small family crew who answer our own phone.',
    reviews: [{ name: 'Maria G.', text: 'They fixed our heater the same day.', date: 'March 2024', source: 'Google' }],
  }, ['plumbing', 'hvac']);
  assert.deepEqual(dropped, []);
  assert.equal(found.phone, '(239) 555-0142');
  assert.equal(found.since, '2009');
  assert.equal(found.domain, 'gulfplumbing.example');
  assert.equal(found.services.length, 2);
  assert.equal(found.reviews[0].source, 'Google');
});

test('anything the pages do not say is left out, with the reason', () => {
  const { found, dropped } = verify(site, {
    name: 'Gulf Coast Plumbing Pros', trade: 'roofing', phone: '(239) 555-9999', email: 'boss@other.example', city: 'Naples', region: 'TX',
    hours: 'Mon-Sat 7am-9pm', since: '1999', licenseNumber: 'CFC7654321',
    services: [{ name: 'Sewer Line Replacement', short: '' }, { name: 'Drain Cleaning', short: 'Fast, cheap drain cleaning.' }],
    areas: ['Naples', 'River City'], about: 'We are the best plumbers in Florida with 30 years of experience.',
    reviews: [{ name: 'Bob', text: 'Best plumber ever, five stars!', source: 'Yelp' }, { name: 'Maria G.', text: 'They fixed our heater the same day.', source: 'Yelp', date: '2019' }],
  }, ['plumbing']);
  for (const k of ['name', 'trade', 'phone', 'email', 'city', 'region', 'hours', 'since', 'licenseNumber', 'about']) assert.equal(found[k], undefined, k);
  assert.deepEqual(found.services, [{ name: 'Drain Cleaning', short: '', page: '' }], 'a made-up line about a real service is dropped');
  assert.deepEqual(found.areas, ['River City']);
  assert.equal(found.reviews.length, 1, 'an invented review is dropped');
  assert.equal(found.reviews[0].source, '', 'a source the page does not give is not kept');
  assert.equal(found.reviews[0].date, '');
  assert.ok(dropped.length >= 10);
});

test('a year without "since", "established" or "founded" is not a start year', () => {
  const s = { pages: [{ text: 'Over 2009 happy customers in Lake Harbor.' }] };
  assert.equal(verify(s, { since: '2009' }).found.since, undefined);
  assert.equal(verify({ pages: [{ text: 'Family owned, established in 2009.' }] }, { since: '2009' }).found.since, '2009');
});

test('odd answers from the agent cannot break the check', () => {
  for (const bad of [null, 'text', [], { services: 'x', areas: [null, 3], reviews: [{}, null] }]) assert.doesNotThrow(() => verify(site, bad));
  assert.doesNotThrow(() => verify(null, { name: 'x' }));
});

test('.php addresses are never opened', async () => {
  const { noPhp } = await import('./oldsite.mjs');
  for (const u of ['https://a.example/contact.php', 'https://a.example/x.PHP', 'https://a.example/old.php5', 'https://a.example/contact%2ephp',
    'https://a.example/contact%252Ephp', 'https://a.example/contact.php/details', 'https://a.example/a.php;x']) assert.ok(noPhp(new URL(u)), u);
  for (const u of ['https://a.example/', 'https://a.example/php-guide', 'https://a.example/a.php.html']) assert.equal(noPhp(new URL(u)), null, u);
});

test('what the business does is kept only as an exact phrase on one page, in ordinary words', () => {
  const v = (pages, label) => verify({ pages }, { tradeLabel: label }).found.tradeLabel ?? null;
  assert.equal(v([{ text: 'Windows and doors · London' }], 'Windows and doors'), 'Windows and doors');
  assert.equal(v([{ text: 'Carpet fitting' }], 'Car pet'), null);
  assert.equal(v([{ text: 'We install windows' }, { text: 'and doors are excluded' }], 'windows and doors'), null);
  assert.equal(v([{ text: 'Ask: Windows and doors' }], '[[ASK: Windows and doors]]'), null);
  assert.equal(v([{ text: 'Windows and doors' }], 'Windows‮ and doors'), null);
});

test('an imported label keeps no punctuation, symbols or control characters the page did not have', () => {
  const v = label => verify({ pages: [{ text: 'Windows and doors' }] }, { tradeLabel: label }).found.tradeLabel ?? null;
  for (const bad of ['Windows (and doors?)', 'Windows\u{1F6AB}and\u{1F6AB}doors', 'Windows\u0085and doors']) assert.equal(v(bad), null, JSON.stringify(bad));
  assert.equal(v('Windows and doors'), 'Windows and doors');
});
