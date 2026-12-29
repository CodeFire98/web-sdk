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
    '#access_token=REDACTED&expires_in=3600&refresh_token=REDACTED&token_type=REDACTED&type=recovery');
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
    'code', 'state', 'author', 'session', 'passenger', 'q', 'page', 'key', 'id',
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
  assert.strictEqual(JSON.stringify(sdk.attempts).indexOf(ACCESS), -1);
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
  // The harness answers every querySelector with the script tag, which has no href.
  assert.strictEqual(view.canonical_url, '');
});

test('without redactParams the site\'s own parameters are sent as before', function () {
  var url = 'https://oota.example.com/share?url=https%3A%2F%2Fmaps.example%2Fplace&title=Saturday';
  var sdk = loadSdk({ url: url });
  var view = sdk.pageView();

  assert.strictEqual(view.page_url, url);
});
