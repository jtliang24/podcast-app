import test from 'node:test';
import assert from 'node:assert/strict';
import { generateOPML, parseOPML } from '../src/services/podcastService.ts';

test('OPML accepts nested categories and deduplicates feed URLs', () => {
  const feeds = parseOPML(`<?xml version="1.0" encoding="UTF-8"?>
    <opml version="1.0"><body>
      <outline text="Shows"><outline xmlurl="https://example.org/feed?show=1&amp;lang=en"/></outline>
      <outline xmlUrl="https://example.org/feed?show=1&amp;lang=en"/>
      <outline XMLURL="https://example.org/another"/>
      <outline text="Folder without a feed"/>
    </body></opml>`);
  assert.deepEqual(feeds, ['https://example.org/feed?show=1&lang=en', 'https://example.org/another']);
});

test('exported subscriptions round-trip with XML escaping', () => {
  const feedUrl = 'https://example.org/feed?a=1&b=2';
  const exported = generateOPML([{ title: 'News & "Interviews"', feedUrl }]);
  assert.match(exported, /type="rss"/);
  assert.match(exported, /News &amp; &quot;Interviews&quot;/);
  assert.deepEqual(parseOPML(exported), [feedUrl]);
});

test('an empty or malformed OPML document and unrelated XML contain no subscriptions', () => {
  assert.deepEqual(parseOPML(generateOPML([])), []);
  assert.deepEqual(parseOPML('<opml><body><outline xmlUrl="https://example.org/feed"/></opml>'), []);
  assert.deepEqual(parseOPML('<rss><outline xmlUrl="https://example.org/feed"/></rss>'), []);
});
