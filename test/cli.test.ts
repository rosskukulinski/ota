import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OtaClient } from '../src/cli/client.js';
import {
  resolveServerConfig,
  validateServerUrl,
  writeProjectConfig,
  writeUserConfig,
} from '../src/cli/config.js';
import { parseArgs, resolveXcodeTargetFlags } from '../src/cli/index.js';
import {
  detectXcodeTarget,
  escapeUnzipPattern,
  extractJsonObject,
  selectSchemeFromList,
} from '../src/cli/xcode.js';
import worker from '../src/worker/index.js';
import { createTestEnv } from './helpers.js';

test('parseArgs parses flags, rejects missing flag values, and rejects unknown flags', () => {
  const parsed = parseArgs([
    'publish',
    '--app',
    'my_app',
    '--notes=--dash-note',
    '--no-icon',
    '--json',
  ]);
  assert.equal(parsed.command, 'publish');
  assert.equal(parsed.flags.app, 'my_app');
  assert.equal(parsed.flags.notes, '--dash-note');
  assert.equal(parsed.flags['no-icon'], true);
  assert.equal(parsed.flags.json, true);

  assert.throws(() => parseArgs(['publish', '--app']), /requires a value/);
  assert.throws(() => parseArgs(['publish', '--shceme', 'Foo']), /Unknown flag --shceme/);
  assert.throws(() => parseArgs(['publish', '-z']), /Unknown flag -z/);
});

test('validateServerUrl allows HTTPS and loopback HTTP, rejects remote plaintext HTTP', () => {
  assert.equal(validateServerUrl('https://ota.example.com/'), 'https://ota.example.com');
  assert.equal(validateServerUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.equal(validateServerUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.throws(() => validateServerUrl('http://ota.example.com'), /plaintext HTTP/);
});

test('resolveXcodeTargetFlags makes --project and --workspace mutually exclusive with ota.json', () => {
  assert.deepEqual(
    resolveXcodeTargetFlags({ project: 'Alt.xcodeproj' }, { workspace: 'Main.xcworkspace' }),
    { project: 'Alt.xcodeproj' },
  );
  assert.deepEqual(
    resolveXcodeTargetFlags({ workspace: 'Alt.xcworkspace' }, { project: 'Main.xcodeproj' }),
    { workspace: 'Alt.xcworkspace' },
  );
  assert.throws(
    () => resolveXcodeTargetFlags({ project: 'A.xcodeproj', workspace: 'B.xcworkspace' }, {}),
    /not both/,
  );
});

test('xcode helpers detect targets cleanly, handle multiple workspaces, parse noisy JSON, and escape globs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ota-xcode-test-'));
  try {
    mkdirSync(join(tmp, 'One.xcworkspace'));
    mkdirSync(join(tmp, 'Two.xcworkspace'));
    mkdirSync(join(tmp, 'Only.xcodeproj'));
    assert.throws(() => detectXcodeTarget(tmp), /Multiple Xcode workspaces/);

    rmSync(join(tmp, 'Two.xcworkspace'), { recursive: true, force: true });
    const detected = detectXcodeTarget(tmp);
    assert.equal(detected.kind, 'workspace');
    assert.equal(detected.path, join(tmp, 'One.xcworkspace'));

    const noisy = '2026-12-02 xcodebuild[123] warning: noise\n{"project":{"schemes":["Pods-App","MyAppTests","MyApp"]}}\n';
    const parsed = extractJsonObject(noisy) as { project: { schemes: string[] } };
    assert.equal(selectSchemeFromList(parsed.project.schemes, '/tmp/MyApp.xcodeproj'), 'MyApp');

    assert.equal(escapeUnzipPattern('Payload/App [1]?.app/Info.plist'), 'Payload/App \\[1\\]\\?.app/Info.plist');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('config resolution respects precedence: flags > env > ota.json > user config', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ota-cfg-test-'));
  const prevCfg = process.env.OTA_CONFIG_PATH;
  const prevUrl = process.env.OTA_URL;
  const prevToken = process.env.OTA_TOKEN;
  const prevTeam = process.env.DEVELOPMENT_TEAM;

  try {
    process.env.OTA_CONFIG_PATH = join(tmp, 'user-config.json');
    delete process.env.OTA_URL;
    delete process.env.OTA_TOKEN;
    delete process.env.DEVELOPMENT_TEAM;

    writeUserConfig({ url: 'https://user.example.com/', token: 'user-tok', team: 'USERTEAM01' });
    writeProjectConfig({ app: 'demo', team: 'PROJTEAM02' }, tmp);

    let resolved = resolveServerConfig({}, tmp);
    assert.equal(resolved.url, 'https://user.example.com');
    assert.equal(resolved.token, 'user-tok');
    assert.equal(resolved.team, 'PROJTEAM02');

    process.env.OTA_URL = 'https://env.example.com/';
    process.env.DEVELOPMENT_TEAM = 'ENVTEAM003';
    resolved = resolveServerConfig({}, tmp);
    assert.equal(resolved.url, 'https://env.example.com');
    assert.equal(resolved.team, 'ENVTEAM003');

    resolved = resolveServerConfig({ url: 'https://flag.example.com', team: 'FLAGTEAM04' }, tmp);
    assert.equal(resolved.url, 'https://flag.example.com');
    assert.equal(resolved.team, 'FLAGTEAM04');
  } finally {
    if (prevCfg === undefined) delete process.env.OTA_CONFIG_PATH;
    else process.env.OTA_CONFIG_PATH = prevCfg;
    if (prevUrl === undefined) delete process.env.OTA_URL;
    else process.env.OTA_URL = prevUrl;
    if (prevToken === undefined) delete process.env.OTA_TOKEN;
    else process.env.OTA_TOKEN = prevToken;
    if (prevTeam === undefined) delete process.env.DEVELOPMENT_TEAM;
    else process.env.DEVELOPMENT_TEAM = prevTeam;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('OtaClient publishes single-shot and multipart IPAs, retries transient 5xx, and does not abort after /complete', async () => {
  const { env } = createTestEnv();
  const tmp = mkdtempSync(join(tmpdir(), 'ota-client-test-'));

  try {
    let failFirstPartOnce = true;
    const workerFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (failFirstPartOnce && req.url.includes('/parts/1')) {
        failFirstPartOnce = false;
        return new Response(JSON.stringify({ error: 'Transient 502' }), { status: 502 });
      }
      return worker.fetch(req, env);
    };

    const client = new OtaClient({
      url: 'https://ota.example.com',
      token: env.OTA_PUBLISH_TOKEN!,
      fetchImpl: workerFetch,
      multipartThresholdBytes: 100,
      partSizeBytes: 40,
      maxRetries: 2,
    });

    // 1. Small IPA (< 100 bytes) -> single-shot PUT
    const smallPath = join(tmp, 'Small.ipa');
    writeFileSync(smallPath, Buffer.from('SMALL-IPA-PAYLOAD'));
    const smallRes = await client.publishBuild({
      slug: 'small-app',
      ipaPath: smallPath,
      info: { bundleId: 'com.example.small', version: '1.0', build: '1', title: 'Small App' },
    });
    assert.equal(smallRes.pageUrl, 'https://ota.example.com/small-app');
    assert.equal(smallRes.build.bytes, 'SMALL-IPA-PAYLOAD'.length);

    // 2. Large IPA (>= 100 bytes) -> multipart upload with retry on part 1
    const largeBytes = Buffer.alloc(110);
    for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = i % 256;
    const largePath = join(tmp, 'Large.ipa');
    writeFileSync(largePath, largeBytes);

    const progress: string[] = [];
    const largeRes = await client.publishBuild({
      slug: 'large_app',
      ipaPath: largePath,
      info: { bundleId: 'com.example.large', version: '2.1', build: '42', title: 'Large App' },
      onProgress: (m) => progress.push(m),
    });
    assert.equal(largeRes.pageUrl, 'https://ota.example.com/large_app');
    assert.equal(largeRes.build.bytes, 110);
    assert.ok(progress.some((m) => m.includes('retrying')));

    // 3. Dropped response AFTER /complete commits must NOT trigger abort DELETE
    let abortCalled = false;
    const dropCompleteFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.method === 'DELETE' && req.url.includes('/uploads/')) {
        abortCalled = true;
      }
      const res = await worker.fetch(req, env);
      if (req.url.endsWith('/complete')) {
        throw new Error('Simulated dropped connection after commit');
      }
      return res;
    };
    const dropClient = new OtaClient({
      url: 'https://ota.example.com',
      token: env.OTA_PUBLISH_TOKEN!,
      fetchImpl: dropCompleteFetch,
    });
    await assert.rejects(
      () =>
        dropClient.publishBuild({
          slug: 'drop-app',
          ipaPath: smallPath,
          info: { bundleId: 'com.example.drop', version: '1.0', build: '1', title: 'Drop App' },
        }),
      /Simulated dropped connection/,
    );
    assert.equal(abortCalled, false, 'Client must not DELETE upload after /complete was sent');

    // Verify committed build is still intact on the server
    const dropStatus = await client.getAppStatus('drop-app');
    assert.equal(dropStatus.build?.version, '1.0');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
