#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  formatBytes,
  isValidSlug,
  normalizeSlug,
} from '../shared/types.js';
import { OtaClient } from './client.js';
import {
  getUserConfigPath,
  maskSecret,
  type ProjectConfig,
  readUserConfig,
  resolveServerConfig,
  writeProjectConfig,
  writeUserConfig,
} from './config.js';
import {
  buildSignedIpa,
  describeIpa,
  detectScheme,
  detectXcodeTarget,
  extractAppIcon,
} from './xcode.js';

export interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'app',
  'ipa',
  'project',
  'workspace',
  'scheme',
  'configuration',
  'method',
  'team',
  'build-number',
  'notes',
  'icon',
  'url',
  'token',
]);

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('--')) {
            throw new Error(`Flag --${key} requires a value.`);
          }
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else if (arg === '-y') {
      flags.yes = true;
    } else {
      positionals.push(arg);
    }
  }

  const [command = 'help', ...rest] = positionals;
  return { command, positionals: rest, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true;
}

function printHelp(): void {
  console.log(`ota — publish and manage over-the-air (OTA) iOS builds

Usage:
  ota login [--url <url>] [--token <token>] [--team <TEAM_ID>]
  ota config
  ota init [--app <slug>] [--project <path>] [--workspace <path>] [--scheme <name>]
  ota publish [options]
  ota apps [--json]
  ota status [app] [--json]
  ota delete <app> [buildId] [--yes]

Publish options:
  --app <slug>            App URL slug (e.g. my-app -> https://ota.example.com/my-app)
  --ipa <path>            Upload an existing .ipa without running xcodebuild
  --project <path>        Path to .xcodeproj (auto-detected if omitted)
  --workspace <path>      Path to .xcworkspace (auto-detected if omitted)
  --scheme <name>         Xcode scheme to archive (auto-detected if omitted)
  --configuration <name>  Build configuration (default: Release)
  --method <name>         Xcode export method (default: debugging)
  --team <TEAM_ID>        10-character Apple Developer Team ID
  --build-number <val>    Override CFBundleVersion (default: UTC YYYYMMDDHHMM)
  --notes <text>          Optional release notes shown on the install page
  --icon <path>           Custom PNG icon path (auto-extracted from .ipa by default)
  --no-icon               Skip app icon upload
  --verbose               Show full xcodebuild output
  --url <url>             Override OTA server URL (or set OTA_URL)
  --token <token>         Override publish token (or set OTA_TOKEN)
  --json                  Output JSON response

Configuration precedence:
  CLI flags > env vars (OTA_URL, OTA_TOKEN, DEVELOPMENT_TEAM) > ./ota.json > ~/.config/ota/config.json
`);
}

async function cmdLogin(flags: Record<string, string | boolean>): Promise<void> {
  const existing = readUserConfig();
  let url = strFlag(flags, 'url');
  let token = strFlag(flags, 'token');
  let team = strFlag(flags, 'team');

  if (!url || !token) {
    if (!process.stdin.isTTY) {
      throw new Error('Pass --url and --token when running non-interactively.');
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!url) {
        const prompt = existing.url ? `OTA server URL [${existing.url}]: ` : 'OTA server URL (e.g. https://ota.example.com): ';
        const ans = (await rl.question(prompt)).trim();
        url = ans || existing.url;
      }
      if (!token) {
        const prompt = existing.token
          ? `Publish token [${maskSecret(existing.token)}]: `
          : 'Publish token (OTA_PUBLISH_TOKEN): ';
        const ans = (await rl.question(prompt)).trim();
        token = ans || existing.token;
      }
      if (!team) {
        const prompt = existing.team
          ? `Default Apple Team ID (optional) [${existing.team}]: `
          : 'Default Apple Team ID (10 chars, optional): ';
        const ans = (await rl.question(prompt)).trim();
        team = ans || existing.team;
      }
    } finally {
      rl.close();
    }
  }

  if (!url) throw new Error('OTA server URL is required.');
  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  if (!token) throw new Error('Publish token is required.');
  if (team && !/^[A-Z0-9]{10}$/.test(team)) {
    throw new Error('Apple Team ID must be 10 uppercase alphanumeric characters.');
  }

  const savedPath = writeUserConfig({
    url,
    token,
    team: team || existing.team,
  });
  console.log(`Saved configuration to ${savedPath}`);
}

function cmdConfig(flags: Record<string, string | boolean>): void {
  const resolved = resolveServerConfig({
    url: strFlag(flags, 'url'),
    token: strFlag(flags, 'token'),
    team: strFlag(flags, 'team'),
  });
  console.log(`User config:    ${getUserConfigPath()}`);
  console.log(`Server URL:     ${resolved.url ?? '(not set)'}`);
  console.log(`Publish token:  ${maskSecret(resolved.token)}`);
  console.log(`Apple Team ID:  ${resolved.team ?? '(not set)'}`);
  if (Object.keys(resolved.projectConfig).length > 0) {
    console.log(`Project config: ${resolve(process.cwd(), 'ota.json')}`);
    console.log(JSON.stringify(resolved.projectConfig, null, 2));
  }
}

function cmdInit(flags: Record<string, string | boolean>): void {
  const cwd = process.cwd();
  let project = strFlag(flags, 'project');
  let workspace = strFlag(flags, 'workspace');
  let scheme = strFlag(flags, 'scheme');

  if (!project && !workspace) {
    try {
      const target = detectXcodeTarget(cwd);
      const rel = target.path.startsWith(`${cwd}/`) ? target.path.slice(cwd.length + 1) : target.path;
      if (target.kind === 'workspace') workspace = rel;
      else project = rel;
      if (!scheme) {
        try {
          scheme = detectScheme(target, cwd);
        } catch {
          // Leave scheme unset if ambiguous
        }
      }
    } catch {
      // Allow init even without an Xcode project yet
    }
  }

  const rawSlug = strFlag(flags, 'app') || normalizeSlug(scheme || basename(cwd));
  if (!isValidSlug(rawSlug)) {
    throw new Error(`Invalid app slug "${rawSlug}". Use lowercase letters, numbers, hyphens, or underscores.`);
  }

  const config: ProjectConfig = { app: rawSlug };
  if (workspace) config.workspace = workspace;
  if (project) config.project = project;
  if (scheme) config.scheme = scheme;
  const configuration = strFlag(flags, 'configuration');
  if (configuration) config.configuration = configuration;

  const filePath = writeProjectConfig(config, cwd);
  console.log(`Wrote ${filePath}:`);
  console.log(JSON.stringify(config, null, 2));
}

function requireClient(flags: Record<string, string | boolean>): {
  client: OtaClient;
  resolved: ReturnType<typeof resolveServerConfig>;
} {
  const resolved = resolveServerConfig({
    url: strFlag(flags, 'url'),
    token: strFlag(flags, 'token'),
    team: strFlag(flags, 'team'),
  });
  if (!resolved.url) {
    throw new Error('No OTA server URL configured. Run `ota login` or pass --url / set OTA_URL.');
  }
  if (!resolved.token) {
    throw new Error('No publish token configured. Run `ota login` or pass --token / set OTA_TOKEN.');
  }
  return {
    client: new OtaClient({ url: resolved.url, token: resolved.token }),
    resolved,
  };
}

async function cmdPublish(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const { client, resolved } = requireClient(flags);
  const proj = resolved.projectConfig;

  const givenIpa = strFlag(flags, 'ipa');
  const workspace = strFlag(flags, 'workspace') ?? proj.workspace;
  const project = strFlag(flags, 'project') ?? proj.project;
  const schemeFlag = strFlag(flags, 'scheme') ?? proj.scheme;
  const configuration = strFlag(flags, 'configuration') ?? proj.configuration;
  const method = strFlag(flags, 'method') ?? proj.method;
  const notes = strFlag(flags, 'notes');
  const buildNumber = strFlag(flags, 'build-number');
  const customIcon = strFlag(flags, 'icon');
  const noIcon = boolFlag(flags, 'no-icon');
  const verbose = boolFlag(flags, 'verbose');
  const asJson = boolFlag(flags, 'json');

  let cleanup: (() => void) | undefined;
  let ipaPath: string;
  let detectedScheme: string | undefined = schemeFlag;

  try {
    if (givenIpa) {
      ipaPath = resolve(cwd, givenIpa);
      if (!existsSync(ipaPath)) {
        throw new Error(`IPA file not found: ${ipaPath}`);
      }
    } else {
      if (!resolved.team) {
        throw new Error(
          'No Apple Development Team ID found. Set it via `ota login --team <TEAM_ID>`, DEVELOPMENT_TEAM, or --team.',
        );
      }
      const built = buildSignedIpa({
        cwd,
        workspace,
        project,
        scheme: schemeFlag,
        configuration,
        method,
        team: resolved.team,
        buildNumber,
        quiet: !verbose,
      });
      ipaPath = built.ipaPath;
      detectedScheme = built.scheme;
      cleanup = built.cleanup;
    }

    const rawSlug = strFlag(flags, 'app') || proj.app || normalizeSlug(detectedScheme || basename(cwd));
    if (!isValidSlug(rawSlug)) {
      throw new Error(
        `Invalid app slug "${rawSlug}". Pass --app <slug> using lowercase letters, numbers, hyphens, or underscores.`,
      );
    }

    const info = describeIpa(ipaPath, rawSlug);
    if (notes) info.notes = notes;

    let iconBytes: Buffer | null = null;
    if (!noIcon) {
      if (customIcon) {
        const iconPath = resolve(cwd, customIcon);
        if (!existsSync(iconPath)) throw new Error(`Icon file not found: ${iconPath}`);
        iconBytes = readFileSync(iconPath);
      } else {
        iconBytes = extractAppIcon(ipaPath);
      }
    }

    const size = statSync(ipaPath).size;
    if (!asJson) {
      console.log(
        `Uploading ${info.title} ${info.version} (${info.build}) · ${formatBytes(size)} → ${rawSlug}…`,
      );
    }

    const result = await client.publishBuild({
      slug: rawSlug,
      ipaPath,
      info,
      iconBytes,
      onProgress: asJson ? undefined : (msg) => console.log(`  ${msg}`),
    });

    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`\nPublished ${result.build.title} ${result.build.version} (${result.build.build})`);
      console.log(`  Install page: ${result.pageUrl}`);
      if (result.prunedBuilds > 0) {
        console.log(`  Pruned ${result.prunedBuilds} older build(s)`);
      }
    }
  } finally {
    cleanup?.();
  }
}

async function cmdApps(flags: Record<string, string | boolean>): Promise<void> {
  const { client } = requireClient(flags);
  const apps = await client.listApps();
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify({ apps }, null, 2));
    return;
  }
  if (apps.length === 0) {
    console.log('No apps published yet.');
    return;
  }
  for (const entry of apps) {
    const b = entry.latest;
    console.log(
      `${entry.app.padEnd(22)} ${b.title} v${b.version} (${b.build}) · ${formatBytes(b.bytes)} · ${entry.pageUrl}`,
    );
  }
}

async function cmdStatus(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const { client, resolved } = requireClient(flags);
  const slug = positionals[0] || strFlag(flags, 'app') || resolved.projectConfig.app;
  if (!slug) {
    throw new Error('Specify an app slug: `ota status <app>` (or run inside a directory with ota.json).');
  }
  if (!isValidSlug(slug)) {
    throw new Error(`Invalid app slug "${slug}".`);
  }
  const status = await client.getAppStatus(slug);
  if (boolFlag(flags, 'json')) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  if (!status.build) {
    console.log(`No builds published for "${slug}".`);
    return;
  }
  const b = status.build;
  console.log(`${b.title} (${slug})`);
  console.log(`  Version:      ${b.version} (Build ${b.build})`);
  console.log(`  Bundle ID:    ${b.bundleId}`);
  console.log(`  Size:         ${formatBytes(b.bytes)}`);
  console.log(`  Uploaded:     ${b.uploadedAt}`);
  if (b.notes) console.log(`  Notes:        ${b.notes}`);
  console.log(`  Install page: ${status.pageUrl}`);
  console.log(`  Kept builds:  ${status.recentBuilds.length}`);
}

async function cmdDelete(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const { client } = requireClient(flags);
  const [slug, buildId] = positionals;
  if (!slug || !isValidSlug(slug)) {
    throw new Error('Usage: ota delete <app> [buildId] [--yes]');
  }

  if (!boolFlag(flags, 'yes')) {
    if (!process.stdin.isTTY) {
      throw new Error('Pass --yes to confirm deletion in non-interactive mode.');
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const target = buildId ? `build ${buildId} of "${slug}"` : `ALL builds of "${slug}"`;
      const ans = (await rl.question(`Delete ${target}? [y/N]: `)).trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('Cancelled.');
        return;
      }
    } finally {
      rl.close();
    }
  }

  if (buildId) {
    await client.deleteBuild(slug, buildId);
    console.log(`Deleted build ${buildId} of ${slug}.`);
  } else {
    const res = await client.deleteApp(slug);
    console.log(`Deleted ${slug} (${res.deletedObjects} object(s) removed).`);
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseArgs(argv);
  if (boolFlag(parsed.flags, 'version')) {
    console.log('ota 0.1.0');
    return;
  }
  if (boolFlag(parsed.flags, 'help') || parsed.command === 'help') {
    printHelp();
    return;
  }

  switch (parsed.command) {
    case 'login':
      await cmdLogin(parsed.flags);
      break;
    case 'config':
      cmdConfig(parsed.flags);
      break;
    case 'init':
      cmdInit(parsed.flags);
      break;
    case 'publish':
      await cmdPublish(parsed.flags);
      break;
    case 'apps':
    case 'list':
      await cmdApps(parsed.flags);
      break;
    case 'status':
      await cmdStatus(parsed.positionals, parsed.flags);
      break;
    case 'delete':
    case 'rm':
      await cmdDelete(parsed.positionals, parsed.flags);
      break;
    default:
      throw new Error(`Unknown command "${parsed.command}". Run \`ota help\` for usage.`);
  }
}

let isDirectRun = false;
if (process.argv[1]) {
  try {
    isDirectRun = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isDirectRun = false;
  }
}

if (isDirectRun) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
