import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface UserConfig {
  url?: string;
  token?: string;
  team?: string;
}

export interface ProjectConfig {
  app?: string;
  project?: string;
  workspace?: string;
  scheme?: string;
  configuration?: string;
  method?: string;
  team?: string;
}

export function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  );
}

export function validateServerUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid OTA server URL: "${rawUrl}".`);
  }
  if (parsed.protocol === 'https:') {
    return parsed.toString().replace(/\/+$/, '');
  }
  if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/, '');
  }
  throw new Error(
    `Refusing to send publish tokens over plaintext HTTP to "${parsed.hostname}". Use https:// (http:// is only allowed for localhost/127.0.0.1).`,
  );
}

export function getUserConfigPath(): string {
  if (process.env.OTA_CONFIG_PATH) {
    return resolve(process.env.OTA_CONFIG_PATH);
  }
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'ota', 'config.json');
}

export function readUserConfig(): UserConfig {
  const filePath = getUserConfigPath();
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object');
    }
    return parsed as UserConfig;
  } catch (err) {
    throw new Error(`Failed to parse ${filePath}: ${(err as Error).message}`);
  }
}

export function writeUserConfig(config: UserConfig): string {
  const filePath = getUserConfigPath();
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const cleaned: UserConfig = {};
  if (config.url) cleaned.url = validateServerUrl(config.url);
  if (config.token) cleaned.token = config.token;
  if (config.team) cleaned.team = config.team;
  writeFileSync(filePath, `${JSON.stringify(cleaned, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems that do not support chmod
  }
  return filePath;
}

export function getProjectConfigPath(cwd = process.cwd()): string {
  return join(cwd, 'ota.json');
}

export function readProjectConfig(cwd = process.cwd()): ProjectConfig {
  const filePath = getProjectConfigPath(cwd);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object');
    }
    return parsed as ProjectConfig;
  } catch (err) {
    throw new Error(`Failed to parse ${filePath}: ${(err as Error).message}`);
  }
}

export function writeProjectConfig(config: ProjectConfig, cwd = process.cwd()): string {
  const filePath = getProjectConfigPath(cwd);
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`);
  return filePath;
}

export function findTeamFromXcconfig(cwd = process.cwd()): string | undefined {
  const candidates = [
    join(cwd, 'Config', 'Local.xcconfig'),
    join(cwd, 'ios', 'Config', 'Local.xcconfig'),
    join(cwd, 'Local.xcconfig'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const text = readFileSync(candidate, 'utf8');
    const match = /^\s*DEVELOPMENT_TEAM\s*=\s*([A-Z0-9]{10})\b/m.exec(text);
    if (match) return match[1];
  }
  return undefined;
}

export function resolveServerConfig(
  flags: { url?: string; token?: string; team?: string },
  cwd = process.cwd(),
): {
  url?: string;
  token?: string;
  team?: string;
  projectConfig: ProjectConfig;
} {
  const user = readUserConfig();
  const projectConfig = readProjectConfig(cwd);

  const rawUrl = flags.url || process.env.OTA_URL || user.url;
  const url = rawUrl ? rawUrl.replace(/\/+$/, '') : undefined;
  const token = flags.token || process.env.OTA_TOKEN || user.token;
  const team =
    flags.team ||
    process.env.DEVELOPMENT_TEAM ||
    projectConfig.team ||
    user.team ||
    findTeamFromXcconfig(cwd);

  return { url, token, team, projectConfig };
}

export function maskSecret(secret?: string): string {
  if (!secret) return '(not set)';
  if (secret.length <= 8) return '••••••••';
  return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}
