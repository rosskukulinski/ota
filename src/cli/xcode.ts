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
import {
  ALLOWED_EXPORT_METHODS,
  type BuildInfo,
  isValidExportMethod,
} from '../shared/types.js';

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
  logToStderr?: boolean;
}

function run(
  command: string,
  args: string[],
  { capture = false, cwd = process.cwd(), allowFailure = false, logToStderr = false } = {},
): { ok: boolean; stdout: string } {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: capture
      ? ['ignore', 'pipe', 'pipe']
      : logToStderr
        ? ['ignore', 'pipe', 'inherit']
        : 'inherit',
  });
  if (!capture && logToStderr && result.stdout) {
    process.stderr.write(result.stdout);
  }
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

export function escapeUnzipPattern(entry: string): string {
  return entry.replace(/[\\*?[\]]/g, (ch) => `\\${ch}`);
}

export function detectXcodeTarget(cwd: string, workspace?: string, project?: string): XcodeTarget {
  if (workspace && project) {
    throw new Error('Pass either --workspace or --project, not both.');
  }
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
    if (workspaces.length > 1) {
      throw new Error(
        `Multiple Xcode workspaces found (${workspaces.join(', ')}). Pass --workspace or --project.`,
      );
    }
    const projects = entries
      .filter((e) => e.endsWith('.xcodeproj') && !e.startsWith('.'))
      .sort();
    if (projects.length === 1) {
      return { kind: 'project', path: join(dir, projects[0]) };
    }
    if (projects.length > 1) {
      throw new Error(
        `Multiple Xcode projects found (${projects.join(', ')}). Pass --project.`,
      );
    }
  }

  throw new Error(
    'No .xcworkspace or .xcodeproj found in the current directory (or ./ios). Pass --project, --workspace, or --ipa.',
  );
}

export function extractJsonObject(raw: string): unknown {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new Error('No JSON object found in output.');
  }
  return JSON.parse(raw.slice(start, end + 1));
}

export function selectSchemeFromList(schemes: string[], targetPath: string): string {
  const candidates = schemes.filter(
    (s) => !s.startsWith('Pods-') && !s.endsWith('Tests') && !s.endsWith('UITests'),
  );
  if (candidates.length === 1) return candidates[0];

  const baseName = basename(targetPath).replace(/\.(xcworkspace|xcodeproj)$/, '');
  const exact = candidates.find((s) => s.toLowerCase() === baseName.toLowerCase());
  if (exact) return exact;

  if (candidates.length === 0) {
    throw new Error(`No buildable schemes found in ${basename(targetPath)}. Pass --scheme explicitly.`);
  }
  throw new Error(
    `Multiple schemes found (${candidates.join(', ')}). Pass --scheme or save it in ota.json.`,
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
    const parsed = extractJsonObject(stdout) as {
      workspace?: { schemes?: string[] };
      project?: { schemes?: string[] };
    };
    schemes = parsed.workspace?.schemes ?? parsed.project?.schemes ?? [];
  } catch {
    throw new Error('Could not parse output of xcodebuild -list -json. Pass --scheme explicitly.');
  }

  return selectSchemeFromList(schemes, target.path);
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

  const method = options.method || 'debugging';
  if (!isValidExportMethod(method)) {
    throw new Error(
      `Unsupported export method "${method}". Allowed: ${[...ALLOWED_EXPORT_METHODS].join(', ')}.`,
    );
  }

  const target = detectXcodeTarget(options.cwd, options.workspace, options.project);
  const scheme = options.scheme || detectScheme(target, options.cwd);
  const configuration = options.configuration || 'Release';
  const buildNumber = options.buildNumber || defaultBuildNumber();
  const log = (msg: string) => {
    if (options.logToStderr) console.error(msg);
    else console.log(msg);
  };

  const workDir = mkdtempSync(join(tmpdir(), 'ota-build-'));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  };
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    // Fixed filename avoids issues when scheme contains "/" or ".."
    const archivePath = join(workDir, 'App.xcarchive');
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

    log(`Archiving ${scheme} (${configuration}, build ${buildNumber})…`);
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
      { cwd: options.cwd, logToStderr: options.logToStderr },
    );

    log(`Signing & exporting .ipa (${method})…`);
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
      { cwd: options.cwd, logToStderr: options.logToStderr },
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
    const extracted = spawnSync('unzip', ['-p', ipaPath, escapeUnzipPattern(plistEntry)], {
      maxBuffer: 16 * 1024 * 1024,
    });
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

function readIconPrefixesFromPlist(plistFile: string): string[] {
  const res = run(
    'plutil',
    ['-extract', 'CFBundleIcons.CFBundlePrimaryIcon.CFBundleIconFiles', 'json', '-o', '-', plistFile],
    { capture: true, allowFailure: true },
  );
  if (!res.ok) return [];
  try {
    const parsed = JSON.parse(res.stdout);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
    }
  } catch {
    // Ignore
  }
  return [];
}

function scoreIconFilename(filename: string, sizeBytes: number): number {
  const dimMatch = /(\d+)x\1(?:@([23])x)?/i.exec(filename);
  if (dimMatch) {
    const basePx = Number.parseInt(dimMatch[1], 10);
    const scale = dimMatch[2] ? Number.parseInt(dimMatch[2], 10) : 1;
    const effectivePx = basePx * scale;
    // Prefer icons up to 180-1024px (60x60@3x = 180, 76x76@2x = 152, etc.)
    return effectivePx * 10_000 + sizeBytes;
  }
  return sizeBytes;
}

export function extractAppIcon(ipaPath: string): Buffer | null {
  const listRes = run('unzip', ['-Z1', ipaPath], { capture: true, allowFailure: true });
  if (!listRes.ok) return null;

  const entries = listRes.stdout.split('\n');
  const plistEntry = entries.find((entry) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry));
  const appPrefix = plistEntry ? plistEntry.slice(0, -'Info.plist'.length) : null;

  const tmp = mkdtempSync(join(tmpdir(), 'ota-icon-'));
  try {
    let iconPrefixes: string[] = [];
    if (plistEntry) {
      const plistFile = join(tmp, 'Info.plist');
      const extracted = spawnSync('unzip', ['-p', ipaPath, escapeUnzipPattern(plistEntry)], {
        maxBuffer: 16 * 1024 * 1024,
      });
      if (extracted.status === 0 && extracted.stdout?.length) {
        writeFileSync(plistFile, extracted.stdout);
        iconPrefixes = readIconPrefixesFromPlist(plistFile);
      }
    }

    let iconEntries: string[] = [];
    if (appPrefix && iconPrefixes.length > 0) {
      iconEntries = entries.filter((entry) => {
        if (!entry.startsWith(appPrefix) || !entry.toLowerCase().endsWith('.png')) return false;
        const name = entry.slice(appPrefix.length);
        if (name.includes('/')) return false;
        return iconPrefixes.some((prefix) => name.startsWith(prefix));
      });
    }

    if (iconEntries.length === 0) {
      iconEntries = entries.filter((entry) =>
        /^Payload\/[^/]+\.app\/AppIcon[^/]*\.png$/i.test(entry),
      );
    }
    if (iconEntries.length === 0) return null;

    let bestPath: string | null = null;
    let bestScore = -1;

    for (let i = 0; i < iconEntries.length; i++) {
      const entry = iconEntries[i];
      const rawPath = join(tmp, `raw-${i}.png`);
      const out = spawnSync('unzip', ['-p', ipaPath, escapeUnzipPattern(entry)], {
        maxBuffer: 16 * 1024 * 1024,
      });
      if (out.status !== 0 || !out.stdout || out.stdout.length === 0) continue;
      writeFileSync(rawPath, out.stdout);
      const size = statSync(rawPath).size;
      const score = scoreIconFilename(basename(entry), size);
      if (score > bestScore) {
        bestScore = score;
        bestPath = rawPath;
      }
    }

    if (!bestPath) return null;

    // iOS .ipa PNGs are typically CgBI-crushed; convert to standard PNG with pngcrush or sips.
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
