import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import type { BuildInfo } from '../shared/types.js';

export interface XcodeTarget {
  kind: 'workspace' | 'project';
  path: string;
}

export interface BuildIpaOptions {
  cwd: string;
  workspace?: string;
  project?: string;
  scheme?: string;
  configuration?: string;
  method?: string;
  team: string;
  buildNumber?: string;
  quiet?: boolean;
}

function run(
  command: string,
  args: string[],
  { capture = false, cwd = process.cwd(), allowFailure = false } = {},
): { ok: boolean; stdout: string } {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (result.error) {
    if (allowFailure) return { ok: false, stdout: '' };
    throw new Error(`${command} could not be run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (allowFailure) return { ok: false, stdout: result.stdout ?? '' };
    const stderr = capture && result.stderr ? `\n${result.stderr.trim()}` : '';
    throw new Error(`${command} ${args[0] ?? ''} failed with exit code ${result.status}.${stderr}`);
  }
  return { ok: true, stdout: result.stdout ?? '' };
}

export function detectXcodeTarget(cwd: string, workspace?: string, project?: string): XcodeTarget {
  if (workspace) {
    const abs = resolve(cwd, workspace);
    if (!existsSync(abs)) throw new Error(`Workspace not found: ${abs}`);
    return { kind: 'workspace', path: abs };
  }
  if (project) {
    const abs = resolve(cwd, project);
    if (!existsSync(abs)) throw new Error(`Project not found: ${abs}`);
    return { kind: 'project', path: abs };
  }

  const searchDirs = [cwd, join(cwd, 'ios')].filter((d) => existsSync(d));
  for (const dir of searchDirs) {
    const entries = readdirSync(dir);
    const workspaces = entries
      .filter((e) => e.endsWith('.xcworkspace') && !e.startsWith('.'))
      .sort();
    if (workspaces.length === 1) {
      return { kind: 'workspace', path: join(dir, workspaces[0]) };
    }
    const projects = entries
      .filter((e) => e.endsWith('.xcodeproj') && !e.startsWith('.'))
      .sort();
    if (projects.length === 1) {
      return { kind: 'project', path: join(dir, projects[0]) };
    }
    if (workspaces.length > 1 || projects.length > 1) {
      const found = [...workspaces, ...projects].join(', ');
      throw new Error(`Multiple Xcode projects/workspaces found (${found}). Pass --project or --workspace.`);
    }
  }

  throw new Error(
    'No .xcworkspace or .xcodeproj found in the current directory (or ./ios). Pass --project, --workspace, or --ipa.',
  );
}

export function detectScheme(target: XcodeTarget, cwd: string): string {
  const flag = target.kind === 'workspace' ? '-workspace' : '-project';
  const { stdout } = run('xcodebuild', ['-list', '-json', flag, target.path], {
    capture: true,
    cwd,
  });

  let schemes: string[] = [];
  try {
    const parsed = JSON.parse(stdout) as {
      workspace?: { schemes?: string[] };
      project?: { schemes?: string[] };
    };
    schemes = parsed.workspace?.schemes ?? parsed.project?.schemes ?? [];
  } catch {
    throw new Error('Could not parse output of xcodebuild -list -json. Pass --scheme explicitly.');
  }

  const candidates = schemes.filter(
    (s) => !s.startsWith('Pods-') && !s.endsWith('Tests') && !s.endsWith('UITests'),
  );
  if (candidates.length === 1) return candidates[0];

  const baseName = basename(target.path).replace(/\.(xcworkspace|xcodeproj)$/, '');
  const exact = candidates.find((s) => s.toLowerCase() === baseName.toLowerCase());
  if (exact) return exact;

  if (candidates.length === 0) {
    throw new Error(`No buildable schemes found in ${basename(target.path)}. Pass --scheme explicitly.`);
  }
  throw new Error(
    `Multiple schemes found (${candidates.join(', ')}). Pass --scheme or save it in ota.json.`,
  );
}

export function defaultBuildNumber(now = new Date()): string {
  const pad = (v: number) => String(v).padStart(2, '0');
  return [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
  ].join('');
}

export function buildSignedIpa(options: BuildIpaOptions): {
  ipaPath: string;
  scheme: string;
  cleanup: () => void;
} {
  if (!/^[A-Z0-9]{10}$/.test(options.team)) {
    throw new Error(
      'Invalid or missing Apple Development Team ID. Set it via `ota login --team <TEAM_ID>`, DEVELOPMENT_TEAM, or --team.',
    );
  }

  const target = detectXcodeTarget(options.cwd, options.workspace, options.project);
  const scheme = options.scheme || detectScheme(target, options.cwd);
  const configuration = options.configuration || 'Release';
  const method = options.method || 'debugging';
  const buildNumber = options.buildNumber || defaultBuildNumber();

  const workDir = mkdtempSync(join(tmpdir(), 'ota-build-'));
  const cleanup = () => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  };

  try {
    const archivePath = join(workDir, `${scheme}.xcarchive`);
    const exportDir = join(workDir, 'export');
    const exportOptionsPath = join(workDir, 'ExportOptions.plist');

    writeFileSync(
      exportOptionsPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>${method}</string>
  <key>teamID</key>
  <string>${options.team}</string>
  <key>signingStyle</key>
  <string>automatic</string>
</dict>
</plist>
`,
    );

    const targetFlag = target.kind === 'workspace' ? '-workspace' : '-project';

    console.log(`Archiving ${scheme} (${configuration}, build ${buildNumber})…`);
    run(
      'xcodebuild',
      [
        'archive',
        ...(options.quiet !== false ? ['-quiet'] : []),
        targetFlag,
        target.path,
        '-scheme',
        scheme,
        '-configuration',
        configuration,
        '-destination',
        'generic/platform=iOS',
        '-archivePath',
        archivePath,
        '-allowProvisioningUpdates',
        `DEVELOPMENT_TEAM=${options.team}`,
        `CURRENT_PROJECT_VERSION=${buildNumber}`,
      ],
      { cwd: options.cwd },
    );

    console.log(`Signing & exporting .ipa (${method})…`);
    run(
      'xcodebuild',
      [
        '-exportArchive',
        ...(options.quiet !== false ? ['-quiet'] : []),
        '-archivePath',
        archivePath,
        '-exportOptionsPlist',
        exportOptionsPath,
        '-exportPath',
        exportDir,
        '-allowProvisioningUpdates',
      ],
      { cwd: options.cwd },
    );

    const ipas = readdirSync(exportDir).filter((f) => f.endsWith('.ipa'));
    if (ipas.length === 0) {
      throw new Error(`xcodebuild exported no .ipa file into ${exportDir}.`);
    }

    return {
      ipaPath: join(exportDir, ipas[0]),
      scheme,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

export function describeIpa(ipaPath: string, fallbackTitle: string): BuildInfo {
  const { stdout: listing } = run('unzip', ['-Z1', ipaPath], { capture: true });
  const plistEntry = listing
    .split('\n')
    .find((entry) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry));
  if (!plistEntry) {
    throw new Error(`${ipaPath} does not contain a Payload/<App>.app/Info.plist.`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'ota-plist-'));
  try {
    const plistFile = join(tmp, 'Info.plist');
    const extracted = spawnSync('unzip', ['-p', ipaPath, plistEntry], { maxBuffer: 16 * 1024 * 1024 });
    if (extracted.status !== 0) {
      throw new Error(`Could not extract Info.plist from ${ipaPath}.`);
    }
    writeFileSync(plistFile, extracted.stdout);

    const readKey = (key: string): string | undefined => {
      const res = run('plutil', ['-extract', key, 'raw', '-o', '-', plistFile], {
        capture: true,
        allowFailure: true,
      });
      const val = res.stdout.trim();
      return res.ok && val.length > 0 ? val : undefined;
    };

    const bundleId = readKey('CFBundleIdentifier');
    const version = readKey('CFBundleShortVersionString') ?? '1.0';
    const build = readKey('CFBundleVersion') ?? '1';
    const title =
      readKey('CFBundleDisplayName') ??
      readKey('CFBundleName') ??
      readKey('CFBundleExecutable') ??
      fallbackTitle;

    if (!bundleId) {
      throw new Error('Could not read CFBundleIdentifier from Info.plist.');
    }

    return { bundleId, version, build, title };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function extractAppIcon(ipaPath: string): Buffer | null {
  const listRes = run('unzip', ['-Z1', ipaPath], { capture: true, allowFailure: true });
  if (!listRes.ok) return null;

  const iconEntries = listRes.stdout
    .split('\n')
    .filter((entry) => /^Payload\/[^/]+\.app\/AppIcon[^/]*\.png$/i.test(entry));
  if (iconEntries.length === 0) return null;

  const tmp = mkdtempSync(join(tmpdir(), 'ota-icon-'));
  try {
    // Extract candidates and pick the largest (usually 60x60@3x = 180px or 76x76@2x = 152px)
    let bestPath: string | null = null;
    let bestScore = -1;

    for (let i = 0; i < iconEntries.length; i++) {
      const entry = iconEntries[i];
      const rawPath = join(tmp, `raw-${i}.png`);
      const out = spawnSync('unzip', ['-p', ipaPath, entry], { maxBuffer: 16 * 1024 * 1024 });
      if (out.status !== 0 || !out.stdout || out.stdout.length === 0) continue;
      writeFileSync(rawPath, out.stdout);
      const size = statSync(rawPath).size;
      const bonus = entry.includes('@3x') ? 1_000_000 : entry.includes('@2x') ? 500_000 : 0;
      const score = bonus + size;
      if (score > bestScore) {
        bestScore = score;
        bestPath = rawPath;
      }
    }

    if (!bestPath) return null;

    // iOS .ipa PNGs are typically CgBI-crushed; convert to standard PNG with sips (macOS) or pngcrush.
    const cleanPath = join(tmp, 'icon.png');
    const pngcrush = run(
      'xcrun',
      ['pngcrush', '-revert-iphone-optimizations', '-q', bestPath, cleanPath],
      { capture: true, allowFailure: true },
    );
    if (pngcrush.ok && existsSync(cleanPath) && statSync(cleanPath).size > 0) {
      return readFileSync(cleanPath);
    }

    const sips = run('sips', ['-s', 'format', 'png', bestPath, '--out', cleanPath], {
      capture: true,
      allowFailure: true,
    });
    if (sips.ok && existsSync(cleanPath) && statSync(cleanPath).size > 0) {
      return readFileSync(cleanPath);
    }

    // Fallback: return raw PNG only if it's already a standard PNG (not CgBI)
    const raw = readFileSync(bestPath);
    if (!raw.subarray(12, 16).equals(Buffer.from('CgBI'))) {
      return raw;
    }
    return null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
