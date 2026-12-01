import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/worker/index.js';
import type { Env } from '../src/worker/crypto.js';
import { createTestEnv } from './helpers.js';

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
      headers: { ...auth, 'Content-Type': 'application/octet-stream' },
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

  const { env } = createTestEnv();
  const res401 = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps', {
      headers: { Authorization: 'Bearer wrong-token' },
    }),
    env,
  );
  assert.equal(res401.status, 401);
});

test('multi-app publish, directory page, per-app install page, and signed iOS manifest/IPA/icon flow', async () => {
  const { env } = createTestEnv({ OTA_PASSWORD: 'secret-web-password' });
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

  const pub1 = await publishSampleApp(
    env,
    'sample_app',
    { bundleId: 'com.example.sample', version: '1.2.0', build: '100', title: 'Sample App', notes: 'First build' },
    'SAMPLE-IPA-DATA',
    fakePng,
  );
  assert.equal(pub1.pageUrl, 'https://ota.example.com/sample_app');

  await publishSampleApp(
    env,
    'other-app',
    { bundleId: 'com.example.other', version: '2.0', build: '200', title: 'Other App' },
    'OTHER-IPA-DATA',
  );

  // Unauthenticated web request redirects to login form
  const gated = await worker.fetch(new Request('https://ota.example.com/sample_app'), env);
  assert.equal(gated.status, 200);
  const gatedHtml = await gated.text();
  assert.match(gatedHtml, /action="\/login"/);
  assert.match(gatedHtml, /value="\/sample_app"/);

  // Unauthenticated API returns 401
  const gatedApi = await worker.fetch(new Request('https://ota.example.com/api/apps'), env);
  assert.equal(gatedApi.status, 401);

  // Login with correct password redirects back to /sample_app with session cookie
  const form = new URLSearchParams({ password: 'secret-web-password', next: '/sample_app' });
  const loginRes = await worker.fetch(
    new Request('https://ota.example.com/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }),
    env,
  );
  assert.equal(loginRes.status, 303);
  assert.equal(loginRes.headers.get('Location'), '/sample_app');
  const cookie = loginRes.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  assert.match(cookie, /^ota_session=/);

  // Directory page lists both apps
  const dirRes = await worker.fetch(
    new Request('https://ota.example.com/', { headers: { Cookie: cookie } }),
    env,
  );
  const dirHtml = await dirRes.text();
  assert.match(dirHtml, /Sample App/);
  assert.match(dirHtml, /Other App/);
  assert.match(dirHtml, /href="\/sample_app"/);
  assert.match(dirHtml, /href="\/other-app"/);

  // App install page has itms-services link
  const appRes = await worker.fetch(
    new Request('https://ota.example.com/sample_app', { headers: { Cookie: cookie } }),
    env,
  );
  const appHtml = await appRes.text();
  assert.match(appHtml, /First build/);
  const linkMatch = /href="(itms-services:\/\/\?action=download-manifest&amp;url=[^"]+)"/.exec(appHtml);
  assert.ok(linkMatch, 'Expected itms-services link on install page');
  const rawItms = linkMatch[1].replaceAll('&amp;', '&');
  const manifestUrl = decodeURIComponent(rawItms.split('url=')[1]);

  // iOS fetches manifest.plist WITHOUT any cookies
  const manifestRes = await worker.fetch(new Request(manifestUrl), env);
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('Content-Type') ?? '', /text\/xml/);
  const xml = await manifestRes.text();
  assert.match(xml, /<string>com\.example\.sample<\/string>/);
  assert.match(xml, /<string>Sample App<\/string>/);
  assert.match(xml, /display-image/);

  // Extract signed IPA and icon URLs from manifest XML
  const ipaUrlMatch = /software-package<\/string>\s*<key>url<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
  assert.ok(ipaUrlMatch, 'Expected signed IPA URL in manifest');
  const ipaUrl = ipaUrlMatch[1].replaceAll('&amp;', '&');

  const ipaHead = await worker.fetch(new Request(ipaUrl, { method: 'HEAD' }), env);
  assert.equal(ipaHead.status, 200);
  assert.equal(ipaHead.headers.get('Content-Length'), String('SAMPLE-IPA-DATA'.length));

  const ipaGet = await worker.fetch(new Request(ipaUrl), env);
  assert.equal(ipaGet.status, 200);
  assert.equal(await ipaGet.text(), 'SAMPLE-IPA-DATA');

  // Tampered signature must fail with 403
  const tamperedUrl = `${ipaUrl.slice(0, -4)}AAAA`;
  const tamperedRes = await worker.fetch(new Request(tamperedUrl), env);
  assert.equal(tamperedRes.status, 403);
});

test('multipart upload reassembles parts and prunes old builds per app', async () => {
  const { env } = createTestEnv({ KEEP_BUILDS: '2' });
  const auth = { Authorization: `Bearer ${env.OTA_PUBLISH_TOKEN}` };

  // Upload 2 builds via single-shot first (with small timestamp gaps by waiting or direct)
  await publishSampleApp(
    env,
    'big-game',
    { bundleId: 'com.example.game', version: '1.0', build: '1', title: 'Big Game' },
    'OLD-BUILD-1',
  );
  // Ensure distinct timestamp-ordered build IDs
  await new Promise((r) => setTimeout(r, 1050));

  await publishSampleApp(
    env,
    'big-game',
    { bundleId: 'com.example.game', version: '1.0', build: '2', title: 'Big Game' },
    'OLD-BUILD-2',
  );
  await new Promise((r) => setTimeout(r, 1050));

  // Now upload build 3 via multipart
  const initRes = await worker.fetch(
    new Request('https://ota.example.com/api/publish/apps/big-game/uploads', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ multipart: true }),
    }),
    env,
  );
  assert.equal(initRes.status, 201);
  const { buildId, uploadId } = (await initRes.json()) as { buildId: string; uploadId: string };
  assert.ok(uploadId);

  const p1Res = await worker.fetch(
    new Request(
      `https://ota.example.com/api/publish/apps/big-game/uploads/${buildId}/parts/1?uploadId=${uploadId}`,
      { method: 'PUT', headers: auth, body: 'PART-ONE-' },
    ),
    env,
  );
  const p1 = (await p1Res.json()) as { partNumber: number; etag: string };

  const p2Res = await worker.fetch(
    new Request(
      `https://ota.example.com/api/publish/apps/big-game/uploads/${buildId}/parts/2?uploadId=${uploadId}`,
      { method: 'PUT', headers: auth, body: 'PART-TWO' },
    ),
    env,
  );
  const p2 = (await p2Res.json()) as { partNumber: number; etag: string };

  const completeRes = await worker.fetch(
    new Request(`https://ota.example.com/api/publish/apps/big-game/uploads/${buildId}/complete`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bundleId: 'com.example.game',
        version: '1.1',
        build: '3',
        title: 'Big Game',
        uploadId,
        parts: [p1, p2],
      }),
    }),
    env,
  );
  assert.equal(completeRes.status, 201);
  const done = (await completeRes.json()) as { prunedBuilds: number; build: { bytes: number } };
  assert.equal(done.prunedBuilds, 1);
  assert.equal(done.build.bytes, 'PART-ONE-PART-TWO'.length);

  // Verify only 2 builds remain
  const latestRes = await worker.fetch(new Request('https://ota.example.com/api/apps/big-game/latest'), env);
  const latest = (await latestRes.json()) as { recentBuilds: Array<{ build: string }> };
  assert.equal(latest.recentBuilds.length, 2);
  assert.deepEqual(
    latest.recentBuilds.map((b) => b.build),
    ['3', '2'],
  );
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
