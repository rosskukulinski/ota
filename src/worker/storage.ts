import {
  BUILD_ID_PATTERN,
  type BuildInfo,
  isValidSlug,
  parseBuildInfo,
} from '../shared/types.js';

export const DEFAULT_KEEP_BUILDS = 5;

const APP_BUILD_KEY_RE = new RegExp(
  String.raw`^apps/([a-z0-9][a-z0-9_-]{0,62})/builds/(${BUILD_ID_PATTERN.source.slice(1, -1)})/(build\.json|app\.ipa|icon\.png)$`,
);

export function ipaKey(slug: string, id: string): string {
  return `apps/${slug}/builds/${id}/app.ipa`;
}

export function iconKey(slug: string, id: string): string {
  return `apps/${slug}/builds/${id}/icon.png`;
}

export function buildJsonKey(slug: string, id: string): string {
  return `apps/${slug}/builds/${id}/build.json`;
}

export function keepBuildsLimit(raw?: string): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 100) return parsed;
  return DEFAULT_KEEP_BUILDS;
}

export interface StoredBuildEntry {
  id: string;
  keys: string[];
  bytes: number | null; // non-null only when both app.ipa AND build.json exist
  hasIconObject: boolean;
}

export async function readBuildInfo(bucket: R2Bucket, slug: string, id: string): Promise<BuildInfo | null> {
  const obj = await bucket.get(buildJsonKey(slug, id));
  if (!obj) return null;
  try {
    return parseBuildInfo(JSON.parse(await obj.text()));
  } catch {
    return null;
  }
}

export async function listAppBuilds(bucket: R2Bucket, slug: string): Promise<Map<string, StoredBuildEntry>> {
  const raw = new Map<string, { keys: string[]; ipa: number | null; described: boolean; hasIcon: boolean }>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `apps/${slug}/builds/`, cursor });
    for (const object of page.objects) {
      const m = APP_BUILD_KEY_RE.exec(object.key);
      if (!m || m[1] !== slug) continue;
      const [, , id, file] = m;
      const entry = raw.get(id) ?? { keys: [], ipa: null, described: false, hasIcon: false };
      entry.keys.push(object.key);
      if (file === 'app.ipa') entry.ipa = object.size;
      else if (file === 'build.json') entry.described = true;
      else if (file === 'icon.png') entry.hasIcon = true;
      raw.set(id, entry);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const out = new Map<string, StoredBuildEntry>();
  for (const [id, entry] of raw) {
    out.set(id, {
      id,
      keys: entry.keys,
      bytes: entry.described ? entry.ipa : null,
      hasIconObject: entry.hasIcon,
    });
  }
  return out;
}

export async function listAllApps(bucket: R2Bucket): Promise<Map<string, Map<string, StoredBuildEntry>>> {
  const raw = new Map<
    string,
    Map<string, { keys: string[]; ipa: number | null; described: boolean; hasIcon: boolean }>
  >();

  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: 'apps/', cursor });
    for (const object of page.objects) {
      const m = APP_BUILD_KEY_RE.exec(object.key);
      if (!m) continue;
      const [, slug, id, file] = m;
      if (!isValidSlug(slug)) continue;
      let appMap = raw.get(slug);
      if (!appMap) {
        appMap = new Map();
        raw.set(slug, appMap);
      }
      const entry = appMap.get(id) ?? { keys: [], ipa: null, described: false, hasIcon: false };
      entry.keys.push(object.key);
      if (file === 'app.ipa') entry.ipa = object.size;
      else if (file === 'build.json') entry.described = true;
      else if (file === 'icon.png') entry.hasIcon = true;
      appMap.set(id, entry);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const out = new Map<string, Map<string, StoredBuildEntry>>();
  for (const [slug, appMap] of raw) {
    const builds = new Map<string, StoredBuildEntry>();
    for (const [id, entry] of appMap) {
      builds.set(id, {
        id,
        keys: entry.keys,
        bytes: entry.described ? entry.ipa : null,
        hasIconObject: entry.hasIcon,
      });
    }
    out.set(slug, builds);
  }
  return out;
}

export function sortedCompleteBuildIds(builds: Map<string, StoredBuildEntry>): string[] {
  return [...builds.values()]
    .filter((b) => b.bytes !== null)
    .map((b) => b.id)
    .sort()
    .reverse();
}

export async function pruneAppBuilds(
  bucket: R2Bucket,
  slug: string,
  keepCount: number,
  preloaded?: Map<string, StoredBuildEntry>,
): Promise<number> {
  const builds = preloaded ?? (await listAppBuilds(bucket, slug));
  const whole = sortedCompleteBuildIds(builds);
  const oldestKept = whole[keepCount - 1];
  if (!oldestKept) return 0;

  const toDeleteIds = [...builds.keys()].filter((id) => id < oldestKept);
  const oldKeys = toDeleteIds.flatMap((id) => builds.get(id)?.keys ?? []);
  if (oldKeys.length > 0) {
    await bucket.delete(oldKeys);
  }
  return toDeleteIds.length;
}

export async function deleteBuildObjects(bucket: R2Bucket, slug: string, id: string): Promise<boolean> {
  const keys = [ipaKey(slug, id), buildJsonKey(slug, id), iconKey(slug, id)];
  const existing = await Promise.all(keys.map((k) => bucket.head(k)));
  const foundKeys = keys.filter((_, i) => existing[i] !== null);
  if (foundKeys.length === 0) return false;
  await bucket.delete(foundKeys);
  return true;
}

export async function deleteAppObjects(bucket: R2Bucket, slug: string): Promise<number> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `apps/${slug}/`, cursor });
    for (const obj of page.objects) {
      keys.push(obj.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  if (keys.length === 0) return 0;
  // R2 delete accepts up to 1000 keys per call
  for (let i = 0; i < keys.length; i += 1000) {
    await bucket.delete(keys.slice(i, i + 1000));
  }
  return keys.length;
}
