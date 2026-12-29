'use strict';

// Sign-in flows put credentials in the URL (#access_token=..., ?token_hash=...), and
// every event carries the page URL, the entry page and the referrer. These tests pin
// that a credential's value never reaches a payload or storage, and that nothing else
// in a URL changes: the collector reads campaign params back out of page_url.

var test = require('node:test');
var assert = require('node:assert');

var harness = require('./helpers/sdk-harness');
var loadSdk = harness.loadSdk;
var createStorage = harness.createStorage;

var ACCESS = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl';
var REFRESH = 'v1.refresh-9f8e7d';

function assertNowhere(sdk, secret) {
  var wire = JSON.stringify(sdk.attempts);
  assert.strictEqual(wire.indexOf(secret), -1, 'sent: ' + secret);
  [sdk.localStorage, sdk.sessionStorage].forEach(function (storage) {
    storage.keys().forEach(function (key) {
      assert.strictEqual(String(storage.getItem(key)).indexOf(secret), -1, 'stored in ' + key + ': ' + secret);
    });
  });
}

test('a password-reset link sends neither token from its hash', function () {
  var sdk = loadSdk({
    url: 'https://app.example.com/reset-password#access_token=' + ACCESS +
      '&expires_in=3600&refresh_token=' + REFRESH + '&token_type=bearer&type=recovery',
  });
  var view = sdk.pageView();

  assert.strictEqual(view.page_hash,
    '#access_token=REDACTED&expires_in=3600&refresh_token=REDACTED&token_type=bearer&type=recovery');
  assert.strictEqual(view.page_url, 'https://app.example.com/reset-password' + view.page_hash);
  assert.strictEqual(view.entry_page, view.page_url);
  assert.strictEqual(view.page_path, '/reset-password');
  assertNowhere(sdk, ACCESS);
  assertNowhere(sdk, REFRESH);
});

test('a later event on the same page is redacted too', function () {
  var sdk = loadSdk({ url: 'https://app.example.com/reset-password#access_token=' + ACCESS + '&type=recovery' });
  sdk.pageView();
  var event = sdk.track('password_changed', { method: 'email' });

  assert.strictEqual(event.page_hash, '#access_token=REDACTED&type=recovery');
  assert.strictEqual(event.entry_page, 'https://app.example.com/reset-password#access_token=REDACTED&type=recovery');
  sdk.sandbox.window.lr.identify('user_42');
  assertNowhere(sdk, ACCESS);
});

test('credentials in the query string are redacted and campaign params are kept as written', function () {
  var sdk = loadSdk({
    url: 'https://app.example.com/auth/confirm?utm_source=email&utm_campaign=Welcome%20back' +
      '&token_hash=pkce_3f9a&type=email&gclid=Cj0KCQ&next=%2Fhome',
  });
  var view = sdk.pageView();

  assert.strictEqual(view.page_search,
    '?utm_source=email&utm_campaign=Welcome%20back&token_hash=REDACTED&type=email&gclid=Cj0KCQ&next=%2Fhome');
  assert.strictEqual(view.page_url, 'https://app.example.com/auth/confirm' + view.page_search);
  assert.strictEqual(view.utm_source, 'email');
  assert.strictEqual(view.utm_campaign, 'Welcome back');
  assert.strictEqual(view.gclid, 'Cj0KCQ');
  assertNowhere(sdk, 'pkce_3f9a');
});

test('a hash route keeps its path and loses only the secret after it', function () {
  var sdk = loadSdk({ url: 'https://app.example.com/?a=1#/auth/callback?id_token=' + ACCESS + '&tab=billing' });
  var view = sdk.pageView();

  assert.strictEqual(view.page_hash, '#/auth/callback?id_token=REDACTED&tab=billing');
  assert.strictEqual(view.page_url, 'https://app.example.com/?a=1#/auth/callback?id_token=REDACTED&tab=billing');
  assertNowhere(sdk, ACCESS);
});

test('the names sign-in systems use are all recognised, whatever their case or encoding', function () {
  var names = [
    'access_token', 'refresh_token', 'id_token', 'provider_token', 'token', 'token_hash',
    'reset_password_token', 'confirmation_token', 'invitation_token', 'authToken', 'ACCESS_TOKEN',
    'client_secret', 'password', 'user%5Bpassword%5D', 'passwd', 'pwd', 'pass', 'apiKey', 'api_key',
    'x-api-key', 'jwt', 'X-Amz-Signature', 'X-Amz-Credential', 'oobCode', 'otp', 'auth',
    'authorization', 'sessionid', 'session_id', 'PHPSESSID', 'jsessionid', 'SAMLResponse', 'assertion',
    '__clerk_ticket', 'sig', 'passcode', 'passphrase', 'passkey', 'pw', 'otp_code', 'email_otp',
    'verification_code', 'auth_code', 'ASP.NET_SessionId', 'sessid', 'session-id', 'client_assertion',
    'private_key', 'authkey', 'bearer', 'access_key',
    // An exact name as the last key of a nested name, with or without an array index.
    'user%5Bauth%5D', 'data[pass]', 'creds.otp', 'auth[]', 'user[pw][]', 'otp[0]',
    // A path segment after the name.
    'access_token/v2',
  ];
  var query = names.map(function (name, i) { return name + '=s3cr3t-' + i + '-end'; }).join('&');
  var sdk = loadSdk({ url: 'https://app.example.com/callback?' + query });
  var view = sdk.pageView();

  assert.strictEqual(view.page_search, '?' + names.map(function (name) { return name + '=REDACTED'; }).join('&'));
  assertNowhere(sdk, 's3cr3t-');
});

test('no parameter the SDK or the collector reads is ever redacted', function () {
  // UTMs, sub slots and their aliases, click ids and their URL spellings, the Google and
  // Meta campaign params, the affiliate click id, the referral code and the test session.
  var names = [
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_id', 'utm_term', 'utm_content',
    'lr_sub1', 'lr_sub2', 'lr_sub3', 'lr_sub4', 'lr_sub5',
    'af_siteid', 'af_sub1', 'af_sub_siteid', 'source', 'af_sub2', 'af_sub3', 'af_sub4',
    'gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'ttclid', 'twclid', 'msclkid', 'li_fat_id',
    'dclid', 'irclickid', 'oppref', 'hsClkId', 'hsclkid', 'ScCid', 'sc_cid', 'sccid', 'rdt_cid',
    'gad_campaignid', 'gad_source', 'campaign_id', 'adset_id', 'ad_set_id', 'ad_id', 'placement',
    'site_source', 'lr_click_id', 'referrer', 'lr_test',
    // Everyday parameters that only look close to a sensitive name.
    'code', 'state', 'author', 'session', 'passenger', 'q', 'page', 'key', 'id', 'sid', 'ticket', 'step',
    // Contain "token" and carry no credential.
    'token_type', 'tokenId', 'token_id', 'token_address', 'tokens',
  ];
  var search = '?' + names.map(function (name, i) { return name + '=v' + i; }).join('&');
  var sdk = loadSdk({ url: 'https://shop.example.com/landing' + search + '#reviews' });
  var view = sdk.pageView();

  assert.strictEqual(view.page_search, search);
  assert.strictEqual(view.page_hash, '#reviews');
  assert.strictEqual(view.page_url, 'https://shop.example.com/landing' + search + '#reviews');
});

test('a URL with nothing sensitive is sent byte for byte', function () {
  var urls = [
    'https://shop.example.com/',
    'https://shop.example.com/p/shoe?size=9&colour=red%2Fblue&flag&empty=&ref=100%',
    'https://shop.example.com/#/orders/123',
    'https://shop.example.com/search?q=a+b=c==#top',
    // Hash routes whose path looks sensitive and whose parameter is not.
    'https://app.example.com/#/tokens/page=2',
    'https://app.example.com/#/reset-password/step=2',
    'https://app.example.com/#/settings/api-keys/tab=usage',
    // ';' separators, a URL and an install referrer carried in a value.
    'https://shop.example.com/list?a=1;b=2;c=3',
    'https://shop.example.com/go?next=https%3A%2F%2Fshop.example.com%2Fp%3Fsize%3D9%26colour%3Dred',
    'https://shop.example.com/app?referrer=utm_source%3Dgoogle%26utm_medium%3Dcpc%26utm_id%3D42',
    'https://shop.example.com/go?to=/cart?step=2&x=1',
    // Base64 with encoded padding whose letters spell a sensitive part, and prose with
    // an encoded '=': neither is a parameter name.
    'https://shop.example.com/l?utm_id=42&lr_click_id=QUJDpwdREVGR0g%3D%3D',
    'https://shop.example.com/l?oppref=QUJDpwdREVGR0g%3D%3D&igshid=MzRlODBiNWp3dA%3D%3D&utm_id=7',
    'https://shop.example.com/l?_kx=tokenAbCjwtPwd-secret_x%3D.QuaVcE&utm_source=klaviyo',
    'https://shop.example.com/l?text=Your%20secret%20santa%20gift%20%3D%20socks',
    'https://shop.example.com/l?utm_campaign=Reset%20password%20flow%20%3D%20v2&utm_id=7',
    'https://shop.example.com/l?q=is%20this%20ok%3F%20my%20password%20%3D%20x',
  ];
  urls.forEach(function (url) {
    var sdk = loadSdk({ url: url });
    var view = sdk.pageView();
    var parsed = new URL(url);
    assert.strictEqual(view.page_url, parsed.href, url);
    assert.strictEqual(view.page_search, parsed.search, url);
    assert.strictEqual(view.page_hash, parsed.hash, url);
  });
});

test('a value keeps nothing after its first "=", and an empty value is left alone', function () {
  var sdk = loadSdk({ url: 'https://app.example.com/cb?token=YWJj=ZGVm==&secret=&jwt&x=1' });
  var view = sdk.pageView();

  assert.strictEqual(view.page_search, '?token=REDACTED&secret=&jwt&x=1');
});

test('a "?", "#", ";" or "/" in front of a name does not hide it', function () {
  var S = 'S3CRET-value';
  var cases = [
    // A sign-in redirect onto a hash route that already has a query.
    ['https://app.example.com/#/reset?x=1#access_token=' + S + '&refresh_token=' + REFRESH + '&type=recovery',
      'page_hash', '#/reset?x=1#access_token=REDACTED&refresh_token=REDACTED&type=recovery'],
    ['https://app.example.com/#access_token=' + S + '&state=/home?tab=1', 'page_hash', '#access_token=REDACTED&state=/home?tab=1'],
    ['https://app.example.com/#access_token=' + S + '?x=1', 'page_hash', '#access_token=REDACTED'],
    ['https://app.example.com/#/login#auth=' + S, 'page_hash', '#/login#auth=REDACTED'],
    ['https://app.example.com/#/cb/auth=' + S, 'page_hash', '#/cb/auth=REDACTED'],
    ['https://app.example.com/#!auth=' + S, 'page_hash', '#!auth=REDACTED'],
    ['https://app.example.com/cb??auth=' + S, 'page_search', '??auth=REDACTED'],
    ['https://app.example.com/cb?a=1&?auth=' + S + '&b=2', 'page_search', '?a=1&?auth=REDACTED&b=2'],
    // From the sensitive name on, the rest of the '&' piece goes.
    ['https://app.example.com/cb?a=1;access_token=' + S + ';b=2&c=3', 'page_search', '?a=1;access_token=REDACTED&c=3'],
  ];
  cases.forEach(function (c) {
    var sdk = loadSdk({ url: c[0] });
    var view = sdk.pageView();
    assert.strictEqual(view[c[1]], c[2], c[0]);
    assertNowhere(sdk, S);
    assertNowhere(sdk, REFRESH);
  });
});

test('a return URL that carries a credential is hidden, encoded or not', function () {
  var S = 'S3CRET-value';
  var cases = [
    ['https://app.example.com/login?next=https%3A%2F%2Fapp.example.com%2Fcb%3Faccess_token%3D' + S + '&x=1',
      'page_search', '?next=REDACTED&x=1'],
    ['https://app.example.com/login?next=%252Fcb%253Ftoken%253D' + S + '&x=1', 'page_search', '?next=REDACTED&x=1'],
    ['https://app.example.com/#/login?returnTo=%2Fcb%3Ftoken%3D' + S, 'page_hash', '#/login?returnTo=REDACTED'],
    ['https://app.example.com/login?redirect=https://app.example.com/cb?access_token=' + S + '&x=1',
      'page_search', '?redirect=https://app.example.com/cb?access_token=REDACTED&x=1'],
  ];
  cases.forEach(function (c) {
    var sdk = loadSdk({ url: c[0] });
    var view = sdk.pageView();
    assert.strictEqual(view[c[1]], c[2], c[0]);
    assertNowhere(sdk, S);
  });
});

test('a hostile URL cannot stall the page: the work stays linear in its length', function () {
  var n = 200000;
  function repeat(text) { return new Array(n + 1).join(text); }
  var urls = [
    'https://app.example.com/x?a' + repeat('+') + 'b=1',
    'https://app.example.com/x?a' + repeat('%20') + 'b=1',
    'https://app.example.com/x#a' + repeat('%20') + 'b=1',
    'https://app.example.com/x?a' + repeat(']') + 'b=1',
    'https://app.example.com/x?' + repeat(';') + 'a=1',
    'https://app.example.com/x?' + repeat('a=1;') + 'b=2',
    'https://app.example.com/x?' + repeat('a=1&') + 'b=2',
    'https://app.example.com/x?next=' + repeat('%253D') + '&b=2',
  ];
  urls.forEach(function (url) {
    var sdk = loadSdk({ url: url });
    var started = process.hrtime.bigint();
    var view = sdk.pageView();
    sdk.track('signup');
    var ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(view, 'a page view was sent');
    // Each of these took between 1 and 100 seconds with a backtracking trim.
    assert.ok(ms < 1500, url.substring(0, 60) + '... took ' + Math.round(ms) + 'ms');
  });
});

test('the referrer is redacted, and its domain still read', function () {
  var sdk = loadSdk({
    url: 'https://app.example.com/home',
    referrer: 'https://login.example.org/done?access_token=' + ACCESS + '&lang=en#refresh_token=' + REFRESH,
  });
  var view = sdk.pageView();

  assert.strictEqual(view.document_referrer,
    'https://login.example.org/done?access_token=REDACTED&lang=en#refresh_token=REDACTED');
  assert.strictEqual(view.referring_domain, 'login.example.org');
  assertNowhere(sdk, ACCESS);
  assertNowhere(sdk, REFRESH);
});

test('an entry page stored raw by an older build is redacted when it is sent', function () {
  var session = createStorage({
    lr_entry: 'https://app.example.com/reset-password#access_token=' + ACCESS,
    lr_spc: '3',
  });
  var sdk = loadSdk({ url: 'https://app.example.com/home', sessionStorage: session });
  var view = sdk.pageView();

  assert.strictEqual(view.entry_page, 'https://app.example.com/reset-password#access_token=REDACTED');
  // The stored copy is replaced too, not only the one sent.
  assert.strictEqual(session.getItem('lr_entry'), view.entry_page);
  assertNowhere(sdk, ACCESS);
});

test('redactParams adds the site\'s own parameters, by whole name and ignoring case', function () {
  var url = 'https://oota.example.com/share?url=https%3A%2F%2Fmaps.example%2Fplace%3Fid%3D7&Text=dinner%20here' +
    '&title=Saturday&texture=matte&utm_source=share';
  var sdk = loadSdk({
    url: url,
    config: { token: 'test_token_193', spa: false, debug: false, redactParams: ['url', ' TEXT ', 'title', ''] },
  });
  var view = sdk.pageView();

  assert.strictEqual(view.page_search,
    '?url=REDACTED&Text=REDACTED&title=REDACTED&texture=matte&utm_source=share');
  assertNowhere(sdk, 'maps.example');
  assertNowhere(sdk, 'dinner');
});

test('data-redact-params on the script tag does the same', function () {
  var sdk = loadSdk({
    url: 'https://oota.example.com/share?url=https%3A%2F%2Fmaps.example%2Fplace&email=a%40b.co&x=1',
    config: {},
    scriptAttrs: { 'data-token': 'test_token_193', 'data-spa': 'false', 'data-debug': 'false', 'data-redact-params': 'url, Email' },
  });
  var view = sdk.pageView();

  assert.strictEqual(view.page_search, '?url=REDACTED&email=REDACTED&x=1');
});

test('names from LinkrunnerConfig and from the script tag are both used', function () {
  var sdk = loadSdk({
    url: 'https://oota.example.com/share?url=a&email=b&text=c&x=1',
    config: { redactParams: ['url'] },
    scriptAttrs: { 'data-token': 'test_token_193', 'data-spa': 'false', 'data-redact-params': 'email' },
  });

  assert.strictEqual(sdk.pageView().page_search, '?url=REDACTED&email=REDACTED&text=c&x=1');
});

test('keepParams exempts a name the built-in list would redact, and nothing else', function () {
  var url = 'https://book.example.com/class?session_id=42&inputToken=USDC&access_token=' + ACCESS;
  var byConfig = loadSdk({
    url: url,
    config: { token: 'test_token_193', spa: false, debug: false, keepParams: ['Session_ID', 'inputtoken'] },
  });
  assert.strictEqual(byConfig.pageView().page_search, '?session_id=42&inputToken=USDC&access_token=REDACTED');
  assertNowhere(byConfig, ACCESS);

  var byAttr = loadSdk({
    url: url,
    config: {},
    scriptAttrs: { 'data-token': 'test_token_193', 'data-spa': 'false', 'data-keep-params': 'session_id' },
  });
  assert.strictEqual(byAttr.pageView().page_search, '?session_id=42&inputToken=REDACTED&access_token=REDACTED');

  var neither = loadSdk({ url: url });
  assert.strictEqual(neither.pageView().page_search, '?session_id=REDACTED&inputToken=REDACTED&access_token=REDACTED');
});

test('a name in both lists is redacted', function () {
  var url = 'https://app.example.com/cb?session_id=42';
  var kept = loadSdk({
    url: url,
    config: { token: 'test_token_193', spa: false, debug: false, keepParams: ['session_id'] },
  });
  assert.strictEqual(kept.pageView().page_search, '?session_id=42');

  var both = loadSdk({
    url: url,
    config: { token: 'test_token_193', spa: false, debug: false, keepParams: ['session_id'], redactParams: ['session_id'] },
  });
  assert.strictEqual(both.pageView().page_search, '?session_id=REDACTED');
});

test('keepParams goes by the whole name: keeping "pass" does not keep "user[pass]"', function () {
  var sdk = loadSdk({
    url: 'https://app.example.com/cb?pass=gold&user[pass]=hunter2&login.pass=hunter3&api_key[id]=AKIA123',
    config: { token: 'test_token_193', spa: false, debug: false, keepParams: ['pass', 'id'] },
  });

  assert.strictEqual(sdk.pageView().page_search,
    '?pass=gold&user[pass]=REDACTED&login.pass=REDACTED&api_key[id]=REDACTED');
  assertNowhere(sdk, 'hunter');
  assertNowhere(sdk, 'AKIA123');
});

test('random base64 values with encoded padding are never mistaken for a return URL', function () {
  var alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  var seed = 20261229;
  function next() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; }
  var planted = ['pwd', 'jwt', 'token', 'secret', 'sig'];
  for (var n = 0; n < 2000; n++) {
    var value = '';
    for (var i = 0; i < 40; i++) value += alphabet.charAt(next() % 64);
    // Plant a sensitive part in the middle of every value: chance alone does it to 1 in 400.
    value = value.substring(0, 17) + planted[n % planted.length] + value.substring(17) + '%3D%3D';
    var url = 'https://shop.example.com/l?utm_id=42&lr_click_id=' + value + '&oppref=' + value;
    var view = loadSdk({ url: url }).pageView();
    assert.strictEqual(view.page_url, url);
  }
});

test('if the redaction itself fails, the query and hash are dropped, and the event is still sent', function () {
  var sdk = loadSdk({ url: 'https://app.example.com/reset?token_hash=' + REFRESH + '&x=1#access_token=' + ACCESS });
  sdk.pageView();
  require('node:vm').runInContext(
    "String.prototype.lastIndexOf = function () { throw new Error('broken by the page'); };", sdk.sandbox);
  var before = sdk.attempts.length;
  var event = sdk.track('signup');

  assert.strictEqual(sdk.attempts.length, before + 1, 'the event was sent');
  assert.strictEqual(event.page_url, 'https://app.example.com/reset');
  assert.strictEqual(event.page_search, '');
  assert.strictEqual(event.page_hash, '');
  assertNowhere(sdk, ACCESS);
  assertNowhere(sdk, REFRESH);
});

test('a redactParams or keepParams value of the wrong shape never stops the SDK loading', function () {
  var hostile = { toString: function () { throw new Error('no'); } };
  var values = [
    Object.create(null), [Object.create(null)], [hostile], hostile, 42, true, {}, [null, undefined, 7, {}],
    'url, ,email',
  ];
  values.forEach(function (value, i) {
    ['redactParams', 'keepParams'].forEach(function (option) {
      var config = { token: 'test_token_193', spa: false, debug: false };
      config[option] = value;
      var sdk = loadSdk({ url: 'https://app.example.com/cb?access_token=' + ACCESS + '&x=1', config: config });
      var view = sdk.pageView();
      assert.ok(view, option + ' #' + i + ': a page view was sent');
      assert.strictEqual(view.page_search, '?access_token=REDACTED&x=1', option + ' #' + i);
    });
  });
});

test('the canonical URL is redacted', function () {
  var sdk = loadSdk({
    url: 'https://app.example.com/reset',
    canonical: 'https://app.example.com/reset?token=' + ACCESS + '&lang=en',
  });

  assert.strictEqual(sdk.pageView().canonical_url, 'https://app.example.com/reset?token=REDACTED&lang=en');
  assertNowhere(sdk, ACCESS);
});

test('debug logging never prints a credential', function () {
  var lines = [];
  function capture() { lines.push(Array.prototype.slice.call(arguments).map(function (a) {
    return typeof a === 'string' ? a : JSON.stringify(a);
  }).join(' ')); }
  var sdk = loadSdk({
    url: 'https://app.example.com/reset-password?token_hash=' + REFRESH + '#access_token=' + ACCESS,
    referrer: 'https://mail.example.com/open?token=' + REFRESH,
    config: { token: 'test_token_193', spa: false, debug: true },
    console: { log: capture, warn: capture, error: capture, info: capture, debug: capture },
  });
  sdk.pageView();
  sdk.track('signup');

  assert.ok(lines.length > 0, 'debug logging is on');
  var printed = lines.join('\n');
  assert.strictEqual(printed.indexOf(ACCESS), -1);
  assert.strictEqual(printed.indexOf(REFRESH), -1);
});

test('without redactParams the site\'s own parameters are sent as before', function () {
  var url = 'https://oota.example.com/share?url=https%3A%2F%2Fmaps.example%2Fplace&title=Saturday';
  var sdk = loadSdk({ url: url });
  var view = sdk.pageView();

  assert.strictEqual(view.page_url, url);
});
