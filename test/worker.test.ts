import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { sanitizeNextPath } from '../src/worker/index.js';
import type { Env } from '../src/worker/crypto.js';
import { pruneAppBuilds } from '../src/worker/storage.js';
import { createTestEnv } from './helpers.js';

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

async function publishSampleApp(
  env: Env,
  slug: string,
  meta: { bundleId: string; version: string; build: string; title: string; notes?: string },
  ipaContent = 'FAKE-IPA-BYTES',
  iconContent?: Uint8Array,
) {
  const auth = { Authorization: `Bearer ${env.OTA_PUBLISH_TOKEN}` };
  const initRes = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/${slug}/uploads`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ multipart: false }),
    }),
    env,
  );
  assert.equal(initRes.status, 201);
  const { buildId } = (await initRes.json()) as { buildId: string };

  const putRes = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/${slug}/uploads/${buildId}/ipa`, {
      method: 'PUT',
      headers: {
        ...auth,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(Buffer.byteLength(ipaContent)),
      },
      body: ipaContent,
    }),
    env,
  );
  assert.equal(putRes.status, 200);

  if (iconContent) {
    const iconRes = await worker.fetch(
      new Request(`https://ota.example.com/api/publish/apps/${slug}/uploads/${buildId}/icon`, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'image/png' },
        body: iconContent,
      }),
      env,
    );
    assert.equal(iconRes.status, 200);
  }

  const completeRes = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/${slug}/uploads/${buildId}/complete`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(meta),
    }),
    env,
  );
  assert.equal(completeRes.status, 201);
  return (await completeRes.json()) as {
    app: string;
    build: { id: string; version: string; title: string; bytes: number; iconUrl?: string };
    pageUrl: string;
    installUrl: string;
    prunedBuilds: number;
  };
}

test('publish API fails closed without OTA_PUBLISH_TOKEN and rejects bad tokens', async () => {
  const { env: unconfigured } = createTestEnv({ OTA_PUBLISH_TOKEN: undefined });
  const res503 = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps', {
      headers: { Authorization: 'Bearer anything' },
    }),
    unconfigured,
  );
  assert.equal(res503.status, 503);

  // Signing also fails closed on web pages when no signing secret or publish token is set
  const web503 = await worker.fetch(new Request('https://ota.example.com/'), unconfigured);
  assert.equal(web503.status, 503);

  const { env } = createTestEnv();
  const res401 = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps', {
      headers: { Authorization: 'Bearer wrong-token' },
    }),
    env,
  );
  assert.equal(res401.status, 401);
});

test('multi-app publish, login, security headers, manifest HEAD, and Range/206/416 downloads', async () => {
  const { env } = createTestEnv({ OTA_PASSWORD: 'secret-web-password' });

  const pub1 = await publishSampleApp(
    env,
    'sample_app',
    {
      bundleId: 'com.example.sample',
      version: '1.2.0',
      build: '100',
      title: 'Sample <App> & "Friends"',
      notes: 'Notes <script>alert(1)</script>',
    },
    '0123456789ABCDEFGHIJ',
    VALID_PNG,
  );
  assert.equal(pub1.pageUrl, 'https://ota.example.com/sample_app');

  await publishSampleApp(
    env,
    'other-app',
    { bundleId: 'com.example.other', version: '2.0', build: '200', title: 'Other App' },
    'OTHER-IPA-DATA',
  );

  // GET /login renders login with next=/ (not /login)
  const getLogin = await worker.fetch(new Request('https://ota.example.com/login'), env);
  assert.equal(getLogin.status, 200);
  const getLoginHtml = await getLogin.text();
  assert.match(getLoginHtml, /value="\/"/);
  assert.equal(getLogin.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(getLogin.headers.get('X-Content-Type-Options'), 'nosniff');

  // Wrong password returns 401
  const badLogin = await worker.fetch(
    new Request('https://ota.example.com/login', {
      method: 'POST',
      headers: {
        Origin: 'https://ota.example.com',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ password: 'wrong', next: '/sample_app' }).toString(),
    }),
    env,
  );
  assert.equal(badLogin.status, 401);

  // Malformed login content-type returns 400 (not 500)
  const malformedLogin = await worker.fetch(
    new Request('https://ota.example.com/login', {
      method: 'POST',
      headers: { Origin: 'https://ota.example.com', 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
  );
  assert.equal(malformedLogin.status, 400);

  // Cross-origin login and logout are rejected with 403
  const crossOriginLogin = await worker.fetch(
    new Request('https://ota.example.com/login', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ password: 'secret-web-password', next: '/sample_app' }).toString(),
    }),
    env,
  );
  assert.equal(crossOriginLogin.status, 403);

  const crossOriginLogout = await worker.fetch(
    new Request('https://ota.example.com/logout', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    }),
    env,
  );
  assert.equal(crossOriginLogout.status, 403);

  // Safari sends `Origin: null` on same-origin form POSTs from a `no-referrer` page; Fetch
  // Metadata decides whether that is really this origin.
  const nullOriginLogin = (secFetchSite?: string) =>
    worker.fetch(
      new Request('https://ota.example.com/login', {
        method: 'POST',
        headers: {
          Origin: 'null',
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(secFetchSite ? { 'Sec-Fetch-Site': secFetchSite } : {}),
        },
        body: new URLSearchParams({ password: 'secret-web-password', next: '/sample_app' }).toString(),
      }),
      env,
    );
  assert.equal((await nullOriginLogin('same-origin')).status, 303);
  assert.equal((await nullOriginLogin('same-site')).status, 403);
  assert.equal((await nullOriginLogin('cross-site')).status, 403);
  assert.equal((await nullOriginLogin()).status, 403);

  // Valid login redirects safely to /sample_app
  const loginRes = await worker.fetch(
    new Request('https://ota.example.com/login', {
      method: 'POST',
      headers: {
        Origin: 'https://ota.example.com',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ password: 'secret-web-password', next: '/sample_app' }).toString(),
    }),
    env,
  );
  assert.equal(loginRes.status, 303);
  assert.equal(loginRes.headers.get('Location'), '/sample_app');
  const cookie = loginRes.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  assert.match(cookie, /^ota_session=/);

  // App install page escapes HTML and embeds signed manifest link
  const appRes = await worker.fetch(
    new Request('https://ota.example.com/sample_app', { headers: { Cookie: cookie } }),
    env,
  );
  const appHtml = await appRes.text();
  assert.doesNotMatch(appHtml, /<script>alert\(1\)<\/script>/);
  assert.match(appHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const linkMatch = /href="(itms-services:\/\/\?action=download-manifest&amp;url=[^"]+)"/.exec(appHtml);
  assert.ok(linkMatch, 'Expected itms-services link on install page');
  const rawItms = linkMatch[1].replaceAll('&amp;', '&');
  const manifestUrl = decodeURIComponent(rawItms.split('url=')[1]);

  // HEAD on manifest returns Content-Length
  const manifestHead = await worker.fetch(new Request(manifestUrl, { method: 'HEAD' }), env);
  assert.equal(manifestHead.status, 200);
  assert.ok(Number(manifestHead.headers.get('Content-Length')) > 100);

  // GET manifest without cookies succeeds
  const manifestRes = await worker.fetch(new Request(manifestUrl), env);
  assert.equal(manifestRes.status, 200);
  const xml = await manifestRes.text();
  assert.match(xml, /Sample &lt;App&gt; &amp; &quot;Friends&quot;/);
  assert.match(xml, /display-image/);

  const ipaUrlMatch = /software-package<\/string>\s*<key>url<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
  assert.ok(ipaUrlMatch);
  const ipaUrl = ipaUrlMatch[1].replaceAll('&amp;', '&');

  // Range request returns 206 Partial Content
  const rangeRes = await worker.fetch(
    new Request(ipaUrl, { headers: { Range: 'bytes=5-9' } }),
    env,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(rangeRes.headers.get('Content-Range'), 'bytes 5-9/20');
  assert.equal(rangeRes.headers.get('Content-Length'), '5');
  assert.equal(await rangeRes.text(), '56789');

  // Unsatisfiable range returns 416
  const range416 = await worker.fetch(
    new Request(ipaUrl, { headers: { Range: 'bytes=50-60' } }),
    env,
  );
  assert.equal(range416.status, 416);
  assert.equal(range416.headers.get('Content-Range'), 'bytes */20');

  // Cross-file signature replay (manifest signature used on app.ipa) fails with 403
  const replayUrl = manifestUrl.replace('manifest.plist', 'app.ipa');
  const replayRes = await worker.fetch(new Request(replayUrl), env);
  assert.equal(replayRes.status, 403);
});

test('sanitizeNextPath blocks open redirect payloads and login loops', () => {
  assert.equal(sanitizeNextPath('/'), '/');
  assert.equal(sanitizeNextPath('/my-app'), '/my-app');
  assert.equal(sanitizeNextPath('/my_app/install'), '/my_app/install');
  assert.equal(sanitizeNextPath('//evil.com'), '/');
  assert.equal(sanitizeNextPath('/\\evil.com'), '/');
  assert.equal(sanitizeNextPath('/\t/evil.com'), '/');
  assert.equal(sanitizeNextPath('/my-app\r\nX-Injected: 1'), '/');
  assert.equal(sanitizeNextPath('/login'), '/');
  assert.equal(sanitizeNextPath('/logout'), '/');
  assert.equal(sanitizeNextPath('https://evil.com'), '/');
});

test('plain HTTP is redirected to HTTPS except for local wrangler dev', async () => {
  const { env } = createTestEnv({ OTA_PASSWORD: 'secret-web-password' });

  const page = await worker.fetch(new Request('http://ota.example.com/sample_app?x=1'), env);
  assert.equal(page.status, 308);
  assert.equal(page.headers.get('Location'), 'https://ota.example.com/sample_app?x=1');

  const login = await worker.fetch(
    new Request('http://ota.example.com/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'password=secret-web-password',
    }),
    env,
  );
  assert.equal(login.status, 308);
  assert.equal(login.headers.get('Set-Cookie'), null);

  const local = await worker.fetch(new Request('http://localhost:8787/health'), env);
  assert.equal(local.status, 200);
});

test('finalized builds are immutable across upload, icon, complete, and abort endpoints', async () => {
  const { env } = createTestEnv();
  const auth = { Authorization: `Bearer ${env.OTA_PUBLISH_TOKEN}` };
  const pub = await publishSampleApp(
    env,
    'immutable-app',
    { bundleId: 'com.example.imm', version: '1.0', build: '1', title: 'Immutable' },
    'ORIGINAL-BYTES',
  );
  const id = pub.build.id;

  const overwriteIpa = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/immutable-app/uploads/${id}/ipa`, {
      method: 'PUT',
      headers: auth,
      body: 'TAMPERED-BYTES',
    }),
    env,
  );
  assert.equal(overwriteIpa.status, 409);

  const overwriteIcon = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/immutable-app/uploads/${id}/icon`, {
      method: 'PUT',
      headers: auth,
      body: VALID_PNG,
    }),
    env,
  );
  assert.equal(overwriteIcon.status, 409);

  const reComplete = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/immutable-app/uploads/${id}/complete`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundleId: 'com.example.imm', version: '1.0', build: '1', title: 'Immutable' }),
    }),
    env,
  );
  assert.equal(reComplete.status, 409);

  const abortPublished = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/immutable-app/uploads/${id}`, {
      method: 'DELETE',
      headers: auth,
    }),
    env,
  );
  assert.equal(abortPublished.status, 409);
});

test('icon validation rejects non-PNG bytes and multipart errors return structured JSON', async () => {
  const { env } = createTestEnv();
  const auth = { Authorization: `Bearer ${env.OTA_PUBLISH_TOKEN}` };

  const initRes = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps/val-app/uploads', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ multipart: false }),
    }),
    env,
  );
  const { buildId } = (await initRes.json()) as { buildId: string };

  const badIcon = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/val-app/uploads/${buildId}/icon`, {
      method: 'PUT',
      headers: auth,
      body: '<svg>not a png</svg>',
    }),
    env,
  );
  assert.equal(badIcon.status, 400);

  // Bad multipart completion returns JSON 400 instead of throwing
  const badComplete = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/val-app/uploads/${buildId}/complete`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bundleId: 'com.example.val',
        version: '1.0',
        build: '1',
        title: 'Val',
        uploadId: 'nonexistent-upload',
        parts: [{ partNumber: 1, etag: 'bad' }],
      }),
    }),
    env,
  );
  assert.equal(badComplete.status, 400);
  const errBody = (await badComplete.json()) as { error: string };
  assert.match(errBody.error, /Failed to complete multipart upload/);
});

test('pruning protects active concurrent uploads and batches >1000 R2 deletes', async () => {
  const { env, bucket } = createTestEnv({ KEEP_BUILDS: '1' });

  // Active in-progress upload A (started 10 seconds ago, no build.json yet)
  const now = Date.parse('2026-12-02T12:00:00.000Z');
  const activeId = '20261202T115950Z-aaaaaaaaaaaa';
  await bucket.put(`apps/race-app/builds/${activeId}/app.ipa`, 'IN-FLIGHT-IPA');

  // Completed build B (newer than A)
  const newerId = '20261202T115959Z-bbbbbbbbbbbb';
  await bucket.put(`apps/race-app/builds/${newerId}/app.ipa`, 'NEWER-IPA');
  await bucket.put(
    `apps/race-app/builds/${newerId}/build.json`,
    JSON.stringify({ bundleId: 'com.example.race', version: '1.0', build: '2', title: 'Race' }),
  );

  // Stale incomplete upload C (started 3 hours ago -> should be pruned)
  const staleId = '20261202T080000Z-cccccccccccc';
  await bucket.put(`apps/race-app/builds/${staleId}/app.ipa`, 'STALE-IPA');

  const pruned = await pruneAppBuilds(env.APP_BUILDS, 'race-app', 1, now);
  assert.equal(pruned, 1);
  assert.ok(await bucket.head(`apps/race-app/builds/${activeId}/app.ipa`), 'Active upload must not be pruned');
  assert.ok(await bucket.head(`apps/race-app/builds/${newerId}/app.ipa`), 'Newest build must remain');
  assert.equal(await bucket.head(`apps/race-app/builds/${staleId}/app.ipa`), null, 'Stale upload should be pruned');

  // Batching > 1000 keys (MemoryR2Bucket throws if any single delete() exceeds 1000 keys)
  for (let i = 0; i < 600; i++) {
    const hex = i.toString(16).padStart(12, '0');
    const oldId = `20261101T000000Z-${hex}`;
    await bucket.put(`apps/batch-app/builds/${oldId}/app.ipa`, 'X');
    await bucket.put(
      `apps/batch-app/builds/${oldId}/build.json`,
      JSON.stringify({ bundleId: 'com.example.batch', version: '1.0', build: String(i), title: 'Batch' }),
    );
  }
  const batchPruned = await pruneAppBuilds(env.APP_BUILDS, 'batch-app', 1, now);
  assert.equal(batchPruned, 599);
});

test('reserved slugs are rejected and delete endpoints remove builds/apps', async () => {
  const { env } = createTestEnv();
  const auth = { Authorization: `Bearer ${env.OTA_PUBLISH_TOKEN}` };

  const badSlug = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps/login/uploads', {
      method: 'POST',
      headers: auth,
    }),
    env,
  );
  assert.equal(badSlug.status, 400);

  const pub = await publishSampleApp(
    env,
    'temp-app',
    { bundleId: 'com.example.temp', version: '1.0', build: '1', title: 'Temp' },
  );

  const delBuild = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/temp-app/builds/${pub.build.id}`, {
      method: 'DELETE',
      headers: auth,
    }),
    env,
  );
  assert.equal(delBuild.status, 200);

  await publishSampleApp(
    env,
    'temp-app',
    { bundleId: 'com.example.temp', version: '1.0', build: '2', title: 'Temp' },
  );
  const delApp = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps/temp-app', {
      method: 'DELETE',
      headers: auth,
    }),
    env,
  );
  assert.equal(delApp.status, 200);
});

test('icons, apple-touch-icon variants, manifest, and robots bypass password gate and HTML advertises icons', async () => {
  const fetchedPaths: string[] = [];
  const fakeAssets = {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const reqUrl = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      fetchedPaths.push(reqUrl.pathname);
      if (reqUrl.pathname === '/apple-touch-icon.png' || reqUrl.pathname === '/favicon.png') {
        return new Response(VALID_PNG, { headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Not found', { status: 404 });
    },
  } as unknown as Fetcher;

  const { env } = createTestEnv({
    OTA_PASSWORD: 'secret-web-password',
    SITE_TITLE: 'Scott OTA',
    ASSETS: fakeAssets,
  });

  // Dynamic web manifest reflects SITE_TITLE even before sign-in
  const manifestRes = await worker.fetch(new Request('https://ota.example.com/manifest.webmanifest'), env);
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('Content-Type') ?? '', /application\/manifest\+json/);
  const manifest = (await manifestRes.json()) as { name: string; short_name: string; icons: Array<{ src: string }> };
  assert.equal(manifest.name, 'Scott OTA');
  assert.equal(manifest.short_name, 'Scott OTA');
  assert.ok(manifest.icons.some((i) => i.src === '/icons/icon-192.png'));

  // SVG favicon and robots.txt are served without session cookie
  const svgRes = await worker.fetch(new Request('https://ota.example.com/favicon.svg'), env);
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get('Content-Type') ?? '', /image\/svg\+xml/);
  assert.match(await svgRes.text(), /<svg/);

  const robotsRes = await worker.fetch(new Request('https://ota.example.com/robots.txt'), env);
  assert.equal(robotsRes.status, 200);
  assert.match(await robotsRes.text(), /Disallow: \//);

  // Apple touch icon sized/precomposed probes resolve to /apple-touch-icon.png
  const touchRes = await worker.fetch(new Request('https://ota.example.com/apple-touch-icon-120x120.png'), env);
  assert.equal(touchRes.status, 200);
  assert.equal(touchRes.headers.get('Content-Type'), 'image/png');
  assert.ok(fetchedPaths.includes('/apple-touch-icon.png'));

  // Login HTML advertises all favicon, Apple touch icon, manifest, and theme-color tags
  const loginRes = await worker.fetch(new Request('https://ota.example.com/login'), env);
  const loginHtml = await loginRes.text();
  assert.match(loginHtml, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(loginHtml, /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png"/);
  assert.match(loginHtml, /<link rel="icon" type="image\/png" sizes="256x256" href="\/favicon\.png"/);
  assert.match(loginHtml, /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg"/);
  assert.match(loginHtml, /<link rel="shortcut icon" href="\/favicon\.ico"/);
  assert.match(loginHtml, /name="theme-color" media="\(prefers-color-scheme: light\)"/);
  assert.match(loginHtml, /name="theme-color" media="\(prefers-color-scheme: dark\)"/);

  // Reserved slug 'icons' is rejected
  const badIconsSlug = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps/icons/uploads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.OTA_PUBLISH_TOKEN}` },
    }),
    env,
  );
  assert.equal(badIconsSlug.status, 400);
});
