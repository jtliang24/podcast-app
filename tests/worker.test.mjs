import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { allowedWorkerTarget } from '../server/worker.ts';
import { feedRelayEndpoint, feedRelayHeader } from '../src/services/feedRelay.ts';
import { substackFeedEndpoint, substackFeedHeader } from '../src/services/substackFeed.ts';

const origin = 'https://podcast.example';
const xml = '<rss version="2.0"><channel><title>Show</title></channel></rss>';
const assets = { fetch: async request => new Response(`asset ${new URL(request.url).pathname}`) };

function call(path, headers = {}, method = 'POST') {
  return worker.fetch(new Request(origin + path, { method, headers }), { ASSETS: assets });
}

const relay = (url, method) => call(feedRelayEndpoint, url === undefined ? {} : { [feedRelayHeader]: url }, method);

test('paths other than the relays are served from the static assets', async t => {
  const calls = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  assert.equal(await (await call('/some/route', {}, 'GET')).text(), 'asset /some/route');
  assert.equal(calls.mock.callCount(), 0);
});

test('the Worker relay only accepts POST requests for named HTTP(S) hosts on default ports', async t => {
  const calls = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected request'); });
  const get = await relay('https://example.com/feed', 'GET');
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('Allow'), 'POST');
  for (const url of [undefined, '', 'file:///etc/passwd', 'ftp://example.com/feed', 'https://example.com:8443/feed',
    'https://user:pass@example.com/feed', 'http://127.0.0.1/feed', 'http://2130706433/feed', 'http://[::1]/feed',
    'http://93.184.216.34/feed']) {
    assert.equal((await relay(url)).status, 400, url);
  }
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(allowedWorkerTarget(new URL('https://audioboom.com/channels/1.rss')), true);
});

test('the Worker relay returns the feed with headers that stop the browser from sniffing it', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, 'https://audioboom.com/channels/1.rss');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Accept, 'application/rss+xml');
    return new Response(xml);
  });
  const res = await call(feedRelayEndpoint, { [feedRelayHeader]: 'https://audioboom.com/channels/1.rss', Accept: 'application/rss+xml' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(await res.text(), xml);
});

test('the Worker relay checks each redirect before following it', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url.href);
    if (url.hostname === 'cdn.example') return Response.redirect('http://127.0.0.1/admin', 302);
    return Response.redirect('https://cdn.example/feed.rss', 301);
  });
  assert.equal((await relay('https://feeds.example/show')).status, 502);
  assert.deepEqual(urls, ['https://feeds.example/show', 'https://cdn.example/feed.rss']);
});

test('the Worker relay follows at most 20 redirects', async t => {
  let hops = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.redirect(`https://feeds.example/${++hops}`, 302));
  assert.equal((await relay('https://feeds.example/0')).status, 502);
  assert.equal(hops, 21);
});

test('the Worker relay passes upstream errors through and reports other failures as 502', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/missing') return new Response(null, { status: 404 });
    if (url.pathname === '/moved') return new Response(null, { status: 304 });
    throw new TypeError('fetch failed');
  });
  assert.equal((await relay('https://feeds.example/missing')).status, 404);
  assert.equal((await relay('https://feeds.example/moved')).status, 502);
  assert.equal((await relay('https://feeds.example/down')).status, 502);
});

test('the Worker relay refuses or cuts off responses over 64 MB', async t => {
  const chunk = new Uint8Array(16 * 1024 * 1024);
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/declared') return new Response('x', { headers: { 'Content-Length': String(65 * 1024 * 1024) } });
    let sent = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent++ < 5) controller.enqueue(chunk);
        else controller.close();
      },
    }));
  });
  assert.equal((await relay('https://feeds.example/declared')).status, 413);
  const streamed = await relay('https://feeds.example/streamed');
  assert.equal(streamed.status, 200);
  await assert.rejects(streamed.arrayBuffer(), /too large/);
});

test('the Worker relays private Substack feeds and nothing else on that path', async t => {
  const feed = 'https://api.substack.com/feed/podcast/12/s/34/private/sample.rss?sig=abc';
  const calls = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.href, feed);
    return new Response(xml);
  });
  const rejected = await call(substackFeedEndpoint, { [substackFeedHeader]: 'https://example.com/feed' });
  assert.equal(rejected.status, 400);
  assert.equal(calls.mock.callCount(), 0);
  const res = await call(substackFeedEndpoint, { [substackFeedHeader]: feed });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(await res.text(), xml);
});
