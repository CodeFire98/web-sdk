const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const http = require('node:http');
const { once } = require('node:events');
const { chromium, firefox, webkit } = require('playwright-core');

function verifyCacheControl(value) {
  const directives = (value || '').toLowerCase().split(',').map((directive) => directive.trim()).sort();
  assert.deepEqual(directives, ['max-age=0', 'must-revalidate', 'public', 's-maxage=60']);
}

async function verifyDistribution(url, expected) {
  for (let request = 1; request <= 2; request++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
    assert.equal(response.status, 200);
    verifyCacheControl(response.headers.get('cache-control'));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    if (request === 2) {
      assert.match(response.headers.get('x-cache') || '', /^TCP_(?:REMOTE_)?HIT$/);
    }
  }
}

async function verifyBrowser(engine, origin, url, version, events) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage();
    await page.route('**/*', (route) => {
      const target = new URL(route.request().url());
      return target.origin === origin || target.href === url.href
        ? route.continue()
        : route.abort();
    });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const path = '/' + engine.name();
    const script = page.waitForResponse((response) => response.url() === url.href, { timeout: 15000 });
    await page.goto(origin + path, { timeout: 15000 });
    const response = await script;
    assert.equal(response.status(), 200);
    verifyCacheControl(response.headers()['cache-control']);
    assert.equal(await page.evaluate(() => window.lr?._version), version);
    await page.evaluate(() => window.lr.track('cdn-smoke', { verified: true }));
    await expectEvents(events, path);
    assert.deepEqual(errors, []);
    console.log(engine.name() + ': page view and custom event received');
  } finally {
    await browser.close();
  }
}

async function expectEvents(events, path) {
  const deadline = Date.now() + 10000;
  let received;
  do {
    received = events.filter((event) => event.page_path === path && event.token === 'lr_web_cdn_smoke');
    if (received.some((event) => event.event_type === 'page_view') && received.some(
      (event) => event.event_type === 'custom' && event.event_name === 'cdn-smoke' &&
        JSON.parse(event.event_data).verified === true
    )) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail('Missing page view or custom event on ' + path);
}

async function main() {
  const [, , source, version, file] = process.argv;
  const url = new URL(source);
  assert.equal(url.protocol, 'https:');
  assert.match(url.pathname, /^\/web\/(candidates\/\d+-\d+|v\d+\.\d+\.\d+)\/lr(?:\.min)?\.js$/);
  await verifyDistribution(url, await readFile(file));

  const events = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/ingest') {
      let payload = '';
      for await (const chunk of request) payload += chunk;
      try {
        events.push(JSON.parse(payload));
        response.writeHead(204).end();
      } catch {
        response.writeHead(400).end();
      }
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/html',
      'Content-Security-Policy': `default-src 'none'; script-src ${url.origin}; connect-src 'self'`,
    }).end(`<!doctype html><title>SDK smoke test</title>
      <script src="${url.href}" data-token="lr_web_cdn_smoke" data-endpoint="/ingest" defer></script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    for (const engine of [chromium, webkit, firefox]) {
      await verifyBrowser(engine, origin, url, version, events);
    }
  } finally {
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
