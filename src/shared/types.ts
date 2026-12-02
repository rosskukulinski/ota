export interface BuildInfo {
  bundleId: string;
  version: string;
  build: string;
  title: string;
  hasIcon?: boolean;
  notes?: string;
}

export interface BuildSummary extends BuildInfo {
  id: string;
  bytes: number;
  uploadedAt: string;
  iconUrl?: string;
}

export interface AppLatestResponse {
  app: string;
  build: BuildSummary | null;
  recentBuilds: Array<{
    id: string;
    version: string;
    build: string;
    bytes: number;
    uploadedAt: string;
    notes?: string;
    installUrl: string;
  }>;
  installUrl?: string;
  expiresAt?: string;
}

export interface AppDirectoryEntry {
  app: string;
  latest: BuildSummary;
  buildCount: number;
  pageUrl: string;
}

export interface InitUploadResponse {
  app: string;
  buildId: string;
  uploadId?: string;
}

export interface UploadPartResult {
  partNumber: number;
  etag: string;
}

export interface CompleteUploadRequest extends BuildInfo {
  uploadId?: string;
  parts?: UploadPartResult[];
}

export interface CompleteUploadResponse {
  app: string;
  build: BuildSummary;
  pageUrl: string;
  installUrl: string;
  prunedBuilds: number;
}

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const BUILD_ID_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{12}$/;

// XML 1.0 disallowed control characters (allow \t, \n, \r in notes; none in title)
const XML_FORBIDDEN_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const SINGLE_LINE_CONTROL_RE = /[\x00-\x1F\x7F]/;

export const ALLOWED_EXPORT_METHODS = new Set([
  'debugging',
  'development',
  'ad-hoc',
  'enterprise',
  'release-testing',
  'app-store-connect',
  'app-store',
]);

export const RESERVED_SLUGS = new Set([
  'api',
  'login',
  'logout',
  'health',
  'favicon.ico',
  'robots.txt',
  'apple-touch-icon.png',
  'icons',
  'assets',
  'static',
]);

export function isValidSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug) && !RESERVED_SLUGS.has(slug);
}

export function normalizeSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 63);
}

export function isValidBuildId(id: string): boolean {
  return BUILD_ID_PATTERN.test(id);
}

export function isValidExportMethod(method: string): boolean {
  return ALLOWED_EXPORT_METHODS.has(method);
}

export function buildIdToIso(id: string): string {
  return `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T${id.slice(9, 11)}:${id.slice(11, 13)}:${id.slice(13, 15)}.000Z`;
}

export function buildIdToTimestampMs(id: string): number {
  return Date.parse(buildIdToIso(id));
}

export function isPngBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

export function parseBuildInfo(raw: unknown): BuildInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;

  if (
    typeof r.bundleId !== 'string' ||
    !/^[A-Za-z0-9._-]{1,155}$/.test(r.bundleId) ||
    typeof r.version !== 'string' ||
    !/^[A-Za-z0-9._+-]{1,40}$/.test(r.version) ||
    typeof r.build !== 'string' ||
    !/^[A-Za-z0-9._+-]{1,40}$/.test(r.build) ||
    typeof r.title !== 'string'
  ) {
    return null;
  }

  const title = r.title.trim();
  if (title.length === 0 || title.length > 100 || SINGLE_LINE_CONTROL_RE.test(title)) {
    return null;
  }

  const info: BuildInfo = {
    bundleId: r.bundleId,
    version: r.version,
    build: r.build,
    title,
  };

  if (typeof r.hasIcon === 'boolean') {
    info.hasIcon = r.hasIcon;
  }

  if (typeof r.notes === 'string') {
    if (XML_FORBIDDEN_CONTROL_RE.test(r.notes)) {
      return null;
    }
    const trimmed = r.notes.trim();
    if (trimmed.length > 0) {
      info.notes = trimmed.slice(0, 500);
    }
  }

  return info;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_000_000) {
    return `${Math.max(1, Math.round(bytes / 1_000))} KB`;
  }
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
