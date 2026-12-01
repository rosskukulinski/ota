import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OtaClient } from '../src/cli/client.js';
import { resolveServerConfig, writeProjectConfig, writeUserConfig } from '../src/cli/config.js';
import { parseArgs } from '../src/cli/index.js';
import worker from '../src/worker/index.js';
import { createTestEnv } from './helpers.js';

test('parseArgs parses commands, flags, equals syntax, and rejects missing flag values', () => {
  const parsed = parseArgs([
    'publish',
    '--app',
    'my_app',
    '--notes=Fixed bug',
    '--no-icon',
    '--json',
  ]);
  assert.equal(parsed.command, 'publish');
  assert.equal(parsed.flags.app, 'my_app');
  assert.equal(parsed.flags.notes, 'Fixed bug');
  assert.equal(parsed.flags['no-icon'], true);
  assert.equal(parsed.flags.json, true);

  assert.throws(() => parseArgs(['publish', '--app']), /requires a value/);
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
    assert.equal(resolved.team, 'PROJTEAM02'); // project overrides user

    process.env.OTA_URL = 'https://env.example.com/';
    process.env.DEVELOPMENT_TEAM = 'ENVTEAM003';
    resolved = resolveServerConfig({}, tmp);
    assert.equal(resolved.url, 'https://env.example.com');
    assert.equal(resolved.team, 'ENVTEAM003'); // env overrides project

    resolved = resolveServerConfig({ url: 'https://flag.example.com', team: 'FLAGTEAM04' }, tmp);
    assert.equal(resolved.url, 'https://flag.example.com');
    assert.equal(resolved.team, 'FLAGTEAM04'); // flag overrides env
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

test('OtaClient publishes single-shot and multipart IPAs directly to Worker', async () => {
  const { env } = createTestEnv();
  const tmp = mkdtempSync(join(tmpdir(), 'ota-client-test-'));

  try {
    const workerFetch: typeof fetch = (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return worker.fetch(req, env);
    };

    const client = new OtaClient({
      url: 'https://ota.example.com',
      token: env.OTA_PUBLISH_TOKEN!,
      fetchImpl: workerFetch,
      multipartThresholdBytes: 100, // Low threshold so we test both modes cleanly
      partSizeBytes: 40,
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

    // 2. Large IPA (>= 100 bytes) -> multipart upload (3 parts of 40/40/30 bytes)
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
    assert.deepEqual(progress, [
      'Uploading part 1/3…',
      'Uploading part 2/3…',
      'Uploading part 3/3…',
    ]);

    // Verify listApps and getAppStatus
    const apps = await client.listApps();
    assert.equal(apps.length, 2);
    const status = await client.getAppStatus('large_app');
    assert.equal(status.build?.version, '2.1');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
