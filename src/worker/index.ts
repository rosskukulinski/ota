import {
  type AppDirectoryEntry,
  type AppLatestResponse,
  BUILD_ID_PATTERN,
  buildIdToIso,
  type CompleteUploadRequest,
  type CompleteUploadResponse,
  type InitUploadResponse,
  isPngBytes,
  isValidBuildId,
  isValidSlug,
  parseBuildInfo,
  type UploadPartResult,
} from '../shared/types.js';
import {
  clearSessionCookie,
  type Env,
  generateBuildId,
  hasSigningSecret,
  hasValidPublishToken,
  hasValidSession,
  ICON_LINK_SECONDS,
  IPA_LINK_SECONDS,
  isSameOriginPost,
  linkValid,
  makeSessionCookie,
  MANIFEST_LINK_SECONDS,
  signedLink,
  timingSafeEqualString,
} from './crypto.js';
import {
  FAVICON_SVG,
  renderAppPage,
  renderDirectoryPage,
  renderLoginPage,
  renderNotFoundPage,
} from './html.js';
import { manifestPlist } from './plist.js';
import {
  buildJsonKey,
  deleteAppObjects,
  deleteBuildObjects,
  iconKey,
  ipaKey,
  isBuildPublished,
  keepBuildsLimit,
  listAllApps,
  listAppBuilds,
  pruneAppBuilds,
  readBuildInfo,
  sortedCompleteBuildIds,
} from './storage.js';

const BUILD_ID_SOURCE = BUILD_ID_PATTERN.source.slice(1, -1);
const SLUG_SOURCE = '[a-z0-9][a-z0-9_-]{0,62}';

const DOWNLOAD_PATH_RE = new RegExp(
  String.raw`^/api/apps/(${SLUG_SOURCE})/builds/(${BUILD_ID_SOURCE})/(manifest\.plist|app\.ipa|icon\.png)$`,
);
const API_APP_LATEST_RE = new RegExp(String.raw`^/api/apps/(${SLUG_SOURCE})/latest$`);

const PUBLISH_LATEST_RE = new RegExp(String.raw`^/api/publish/apps/(${SLUG_SOURCE})/latest$`);
const PUBLISH_INIT_RE = new RegExp(String.raw`^/api/publish/apps/(${SLUG_SOURCE})/uploads$`);
const PUBLISH_IPA_RE = new RegExp(
  String.raw`^/api/publish/apps/(${SLUG_SOURCE})/uploads/(${BUILD_ID_SOURCE})/ipa$`,
);
const PUBLISH_PART_RE = new RegExp(
  String.raw`^/api/publish/apps/(${SLUG_SOURCE})/uploads/(${BUILD_ID_SOURCE})/parts/(\d+)$`,
);
const PUBLISH_ICON_RE = new RegExp(
  String.raw`^/api/publish/apps/(${SLUG_SOURCE})/uploads/(${BUILD_ID_SOURCE})/icon$`,
);
const PUBLISH_COMPLETE_RE = new RegExp(
  String.raw`^/api/publish/apps/(${SLUG_SOURCE})/uploads/(${BUILD_ID_SOURCE})/complete$`,
);
const PUBLISH_ABORT_RE = new RegExp(
  String.raw`^/api/publish/apps/(${SLUG_SOURCE})/uploads/(${BUILD_ID_SOURCE})$`,
);
const PUBLISH_DELETE_BUILD_RE = new RegExp(
  String.raw`^/api/publish/apps/(${SLUG_SOURCE})/builds/(${BUILD_ID_SOURCE})$`,
);
const PUBLISH_DELETE_APP_RE = new RegExp(String.raw`^/api/publish/apps/(${SLUG_SOURCE})$`);

const APP_PAGE_RE = new RegExp(String.raw`^/(${SLUG_SOURCE})(?:/install)?/?$`);
const APPLE_TOUCH_ICON_RE = /^\/apple-touch-icon(?:-\d+x\d+)?(?:-precomposed)?\.png$/;
const STATIC_ICON_RE = /^\/(?:favicon\.(?:ico|png|svg)|icons\/[a-z0-9-]+\.png)$/;

function renderWebManifest(siteTitle: string, isHead: boolean): Response {
  const shortName = siteTitle.length > 16 ? 'OTA' : siteTitle;
  const body = JSON.stringify(
    {
      id: '/',
      name: siteTitle,
      short_name: shortName,
      description: 'Self-hosted over-the-air iOS app builds.',
      lang: 'en',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#f4f5f8',
      theme_color: '#f4f5f8',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    },
    null,
    2,
  );
  return new Response(isHead ? null : body, {
    headers: {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function handlePublicAsset(
  request: Request,
  env: Env,
  url: URL,
  siteTitle: string,
): Promise<Response | null> {
  if (!['GET', 'HEAD'].includes(request.method)) return null;
  const isHead = request.method === 'HEAD';

  if (url.pathname === '/manifest.webmanifest') {
    return renderWebManifest(siteTitle, isHead);
  }

  if (url.pathname === '/robots.txt') {
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.ok) return assetRes;
    }
    return new Response(isHead ? null : 'User-agent: *\nDisallow: /\n', {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  if (APPLE_TOUCH_ICON_RE.test(url.pathname)) {
    if (env.ASSETS) {
      const targetUrl = new URL('/apple-touch-icon.png', url);
      const assetRes = await env.ASSETS.fetch(new Request(targetUrl, request));
      if (assetRes.ok) return assetRes;
    }
    return new Response('Not found.', { status: 404 });
  }

  if (STATIC_ICON_RE.test(url.pathname)) {
    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.ok) return assetRes;
    }
    if (url.pathname === '/favicon.svg') {
      return new Response(isHead ? null : FAVICON_SVG, {
        headers: {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    return new Response('Not found.', { status: 404 });
  }

  return null;
}

const MAX_ICON_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_JSON_BYTES = 64 * 1024; // 64 KB
const MAX_FORM_BYTES = 8 * 1024; // 8 KB
const MAX_UPLOAD_BODY_BYTES = 95 * 1024 * 1024; // Below Cloudflare Workers 100 MB request cap
const MAX_BUFFERED_FALLBACK_BYTES = 50 * 1024 * 1024; // Cap when Content-Length is absent

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function buildDownloadPath(
  slug: string,
  id: string,
  file: 'manifest.plist' | 'app.ipa' | 'icon.png',
): string {
  return `/api/apps/${slug}/builds/${id}/${file}`;
}

export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw || raw === '/') return '/';
  // Reject backslashes, whitespace, and control chars that browsers normalize
  if (/[\\\s\x00-\x1f\x7f]/.test(raw)) return '/';
  const match = APP_PAGE_RE.exec(raw);
  if (!match || !isValidSlug(match[1])) return '/';
  return raw;
}

function parseContentLength(request: Request): number | null {
  const header = request.headers.get('Content-Length');
  if (header === null) return null;
  if (!/^\d+$/.test(header.trim())) {
    throw new ApiError(400, 'Invalid Content-Length header.');
  }
  const value = Number.parseInt(header.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(400, 'Invalid Content-Length header.');
  }
  return value;
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const cl = parseContentLength(request);
  if (cl !== null && cl > maxBytes) {
    throw new ApiError(413, `Request body exceeds limit of ${maxBytes} bytes.`);
  }
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ApiError(413, `Request body exceeds limit of ${maxBytes} bytes.`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function readBoundedJson(request: Request): Promise<unknown> {
  const bytes = await readBoundedBytes(request, MAX_JSON_BYTES);
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ApiError(400, 'Invalid JSON body.');
  }
}

/**
 * Writes an upload request body into R2 while satisfying R2's known-length requirement on
 * production Cloudflare Workers (which throws 1101 on raw unknown-length `request.body` streams).
 *
 * When `Content-Length` is present and `FixedLengthStream` is available (Workers runtime),
 * streams directly with O(1) memory. Otherwise buffers up to `MAX_BUFFERED_FALLBACK_BYTES`.
 */
async function streamUploadToR2<T>(
  request: Request,
  write: (body: ReadableStream | Uint8Array<ArrayBuffer>) => Promise<T>,
): Promise<T> {
  if (!request.body) {
    throw new ApiError(400, 'Missing upload body.');
  }

  const cl = parseContentLength(request);
  if (cl !== null) {
    if (cl === 0) throw new ApiError(400, 'Upload body must not be empty.');
    if (cl > MAX_UPLOAD_BODY_BYTES) {
      throw new ApiError(413, `Upload exceeds single-request limit of ${MAX_UPLOAD_BODY_BYTES} bytes.`);
    }
  }

  if (cl !== null && typeof FixedLengthStream === 'function') {
    const fixed = new FixedLengthStream(cl);
    const pipePromise = request.body.pipeTo(fixed.writable).catch((err) => {
      throw new ApiError(400, `Upload stream failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    const writePromise = write(fixed.readable);
    const [result] = await Promise.all([writePromise, pipePromise]);
    return result;
  }

  const bytes = await readBoundedBytes(request, MAX_BUFFERED_FALLBACK_BYTES);
  if (bytes.byteLength === 0) {
    throw new ApiError(400, 'Upload body must not be empty.');
  }
  return write(bytes);
}

interface ByteRange {
  start: number;
  end: number;
}

function parseSingleByteRange(header: string, totalSize: number): ByteRange | 'invalid' | 'unsatisfiable' {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return 'invalid';
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return 'invalid';
  if (totalSize <= 0) return 'unsatisfiable';

  if (!startStr) {
    // Suffix range: bytes=-N
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start >= totalSize) return 'unsatisfiable';

  if (!endStr) {
    return { start, end: totalSize - 1 };
  }

  const end = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(end) || end < start) return 'invalid';
  return { start, end: Math.min(end, totalSize - 1) };
}

function validateParts(raw: unknown): UploadPartResult[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10000) return null;
  const parts: UploadPartResult[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.partNumber !== 'number' ||
      !Number.isInteger(rec.partNumber) ||
      rec.partNumber < 1 ||
      rec.partNumber > 10000 ||
      seen.has(rec.partNumber) ||
      typeof rec.etag !== 'string' ||
      rec.etag.trim().length === 0
    ) {
      return null;
    }
    seen.add(rec.partNumber);
    parts.push({ partNumber: rec.partNumber, etag: rec.etag });
  }
  return parts;
}

async function resolveAppLatest(
  env: Env,
  origin: string,
  slug: string,
  now: number,
): Promise<AppLatestResponse> {
  const keepCount = keepBuildsLimit(env.KEEP_BUILDS);
  const builds = await listAppBuilds(env.APP_BUILDS, slug);
  const whole = sortedCompleteBuildIds(builds);
  const candidateIds = whole.slice(0, keepCount);

  const loaded = await Promise.all(
    candidateIds.map(async (id) => {
      const info = await readBuildInfo(env.APP_BUILDS, slug, id);
      if (!info) return null;
      const entry = builds.get(id);
      if (!entry || entry.bytes === null) return null;

      const manifestUrl = await signedLink(
        env,
        origin,
        buildDownloadPath(slug, id, 'manifest.plist'),
        MANIFEST_LINK_SECONDS,
        now,
      );
      const hasIcon = Boolean(info.hasIcon && entry.hasIconObject);
      const iconUrl = hasIcon
        ? await signedLink(env, origin, buildDownloadPath(slug, id, 'icon.png'), ICON_LINK_SECONDS, now)
        : undefined;

      return {
        id,
        info,
        bytes: entry.bytes,
        hasIcon,
        installUrl: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`,
        iconUrl,
      };
    }),
  );

  const resolved = loaded.filter((item): item is NonNullable<typeof item> => item !== null);
  if (resolved.length === 0) {
    return { app: slug, build: null, recentBuilds: [] };
  }

  const newest = resolved[0];
  return {
    app: slug,
    build: {
      id: newest.id,
      bundleId: newest.info.bundleId,
      version: newest.info.version,
      build: newest.info.build,
      title: newest.info.title,
      hasIcon: newest.hasIcon,
      notes: newest.info.notes,
      bytes: newest.bytes,
      uploadedAt: buildIdToIso(newest.id),
      iconUrl: newest.iconUrl,
    },
    recentBuilds: resolved.map((r) => ({
      id: r.id,
      version: r.info.version,
      build: r.info.build,
      bytes: r.bytes,
      uploadedAt: buildIdToIso(r.id),
      notes: r.info.notes,
      installUrl: r.installUrl,
    })),
    installUrl: newest.installUrl,
    expiresAt: new Date((Math.floor(now / 1000) + MANIFEST_LINK_SECONDS) * 1000).toISOString(),
  };
}

async function resolveDirectory(env: Env, origin: string, now: number): Promise<AppDirectoryEntry[]> {
  const allApps = await listAllApps(env.APP_BUILDS);
  const resolved = await Promise.all(
    [...allApps.entries()].map(async ([slug, builds]): Promise<AppDirectoryEntry | null> => {
      const whole = sortedCompleteBuildIds(builds);
      for (const id of whole) {
        const info = await readBuildInfo(env.APP_BUILDS, slug, id);
        if (!info) continue;
        const entry = builds.get(id);
        if (!entry || entry.bytes === null) continue;
        const hasIcon = Boolean(info.hasIcon && entry.hasIconObject);
        const iconUrl = hasIcon
          ? await signedLink(env, origin, buildDownloadPath(slug, id, 'icon.png'), ICON_LINK_SECONDS, now)
          : undefined;

        return {
          app: slug,
          latest: {
            id,
            bundleId: info.bundleId,
            version: info.version,
            build: info.build,
            title: info.title,
            hasIcon,
            notes: info.notes,
            bytes: entry.bytes,
            uploadedAt: buildIdToIso(id),
            iconUrl,
          },
          buildCount: whole.length,
          pageUrl: `${origin}/${slug}`,
        };
      }
      return null;
    }),
  );

  const entries = resolved.filter((e): e is AppDirectoryEntry => e !== null);
  entries.sort((a, b) => b.latest.id.localeCompare(a.latest.id));
  return entries;
}

async function handleDownload(
  request: Request,
  env: Env,
  url: URL,
  origin: string,
  now: number,
): Promise<Response> {
  const match = DOWNLOAD_PATH_RE.exec(url.pathname);
  if (!match) return new Response('Not found.', { status: 404 });
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response('Method not allowed.', { status: 405 });
  }

  const [, slug, id, file] = match;
  if (!isValidSlug(slug) || !isValidBuildId(id)) {
    return new Response('Not found.', { status: 404 });
  }

  const maxWindow =
    file === 'app.ipa'
      ? IPA_LINK_SECONDS
      : file === 'icon.png'
        ? ICON_LINK_SECONDS
        : MANIFEST_LINK_SECONDS;
  if (!(await linkValid(env, url, now, maxWindow))) {
    return new Response('This install link is invalid or has expired. Reload the install page.', {
      status: 403,
    });
  }

  if (file === 'manifest.plist') {
    const info = await readBuildInfo(env.APP_BUILDS, slug, id);
    if (!info) return new Response('Build not found.', { status: 404 });

    const ipaUrl = await signedLink(env, origin, buildDownloadPath(slug, id, 'app.ipa'), IPA_LINK_SECONDS, now);
    const iconUrl = info.hasIcon
      ? await signedLink(env, origin, buildDownloadPath(slug, id, 'icon.png'), ICON_LINK_SECONDS, now)
      : undefined;
    const xml = manifestPlist(info, ipaUrl, iconUrl);
    const byteLength = new TextEncoder().encode(xml).byteLength;

    return new Response(request.method === 'HEAD' ? null : xml, {
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        'Content-Length': String(byteLength),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const objectKey = file === 'app.ipa' ? ipaKey(slug, id) : iconKey(slug, id);
  const contentType = file === 'app.ipa' ? 'application/octet-stream' : 'image/png';
  const baseHeaders: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': file === 'icon.png' ? 'private, max-age=300' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(file === 'app.ipa' ? { 'Accept-Ranges': 'bytes' } : {}),
  };

  if (request.method === 'HEAD') {
    const head = await env.APP_BUILDS.head(objectKey);
    if (!head) return new Response('Not found.', { status: 404 });
    return new Response(null, {
      headers: { ...baseHeaders, 'Content-Length': String(head.size), ETag: head.httpEtag },
    });
  }

  const rangeHeader = file === 'app.ipa' ? request.headers.get('Range') : null;
  if (rangeHeader) {
    const head = await env.APP_BUILDS.head(objectKey);
    if (!head) return new Response('Not found.', { status: 404 });

    const parsedRange = parseSingleByteRange(rangeHeader, head.size);
    if (parsedRange === 'unsatisfiable') {
      return new Response('Range Not Satisfiable.', {
        status: 416,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes */${head.size}`,
        },
      });
    }
    if (parsedRange !== 'invalid') {
      const length = parsedRange.end - parsedRange.start + 1;
      const stored = await env.APP_BUILDS.get(objectKey, {
        range: { offset: parsedRange.start, length },
      });
      if (!stored) return new Response('Not found.', { status: 404 });
      return new Response(stored.body, {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${head.size}`,
          'Content-Length': String(length),
          ETag: stored.httpEtag,
        },
      });
    }
  }

  const stored = await env.APP_BUILDS.get(objectKey);
  if (!stored) return new Response('Not found.', { status: 404 });
  return new Response(stored.body, {
    headers: { ...baseHeaders, 'Content-Length': String(stored.size), ETag: stored.httpEtag },
  });
}

async function handlePublishApiInner(
  request: Request,
  env: Env,
  url: URL,
  origin: string,
  now: number,
): Promise<Response> {
  const auth = await hasValidPublishToken(env, request);
  if (auth === 'unconfigured') {
    return jsonResponse(
      { error: 'Publish API is disabled because OTA_PUBLISH_TOKEN is not configured.' },
      503,
    );
  }
  if (auth === 'unauthorized') {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  // GET /api/publish/apps
  if (url.pathname === '/api/publish/apps' && request.method === 'GET') {
    const apps = await resolveDirectory(env, origin, now);
    return jsonResponse({ apps });
  }

  // GET /api/publish/apps/:slug/latest
  const latestMatch = PUBLISH_LATEST_RE.exec(url.pathname);
  if (latestMatch && request.method === 'GET') {
    const slug = latestMatch[1];
    if (!isValidSlug(slug)) return jsonResponse({ error: 'Invalid app slug.' }, 400);
    const data = await resolveAppLatest(env, origin, slug, now);
    return jsonResponse({ ...data, pageUrl: `${origin}/${slug}` });
  }

  // POST /api/publish/apps/:slug/uploads
  const initMatch = PUBLISH_INIT_RE.exec(url.pathname);
  if (initMatch && request.method === 'POST') {
    const slug = initMatch[1];
    if (!isValidSlug(slug)) return jsonResponse({ error: 'Invalid app slug.' }, 400);

    let multipart = false;
    const ct = request.headers.get('Content-Type') ?? '';
    if (ct.includes('application/json')) {
      const body = (await readBoundedJson(request)) as { multipart?: boolean };
      multipart = Boolean(body?.multipart);
    }

    const buildId = generateBuildId(now);
    const response: InitUploadResponse = { app: slug, buildId };
    if (multipart) {
      const upload = await env.APP_BUILDS.createMultipartUpload(ipaKey(slug, buildId), {
        httpMetadata: { contentType: 'application/octet-stream' },
      });
      response.uploadId = upload.uploadId;
    }
    return jsonResponse(response, 201);
  }

  // PUT /api/publish/apps/:slug/uploads/:buildId/ipa
  const ipaMatch = PUBLISH_IPA_RE.exec(url.pathname);
  if (ipaMatch && request.method === 'PUT') {
    const [, slug, buildId] = ipaMatch;
    if (!isValidSlug(slug) || !isValidBuildId(buildId)) {
      return jsonResponse({ error: 'Invalid app slug or build id.' }, 400);
    }
    if (await isBuildPublished(env.APP_BUILDS, slug, buildId)) {
      return jsonResponse({ error: 'Build is already published and immutable.' }, 409);
    }

    const obj = await streamUploadToR2(request, (body) =>
      env.APP_BUILDS.put(ipaKey(slug, buildId), body, {
        httpMetadata: { contentType: 'application/octet-stream' },
      }),
    );
    return jsonResponse({ ok: true, bytes: obj?.size ?? 0 });
  }

  // PUT /api/publish/apps/:slug/uploads/:buildId/parts/:partNumber?uploadId=...
  const partMatch = PUBLISH_PART_RE.exec(url.pathname);
  if (partMatch && request.method === 'PUT') {
    const [, slug, buildId, partStr] = partMatch;
    const partNumber = Number.parseInt(partStr, 10);
    const uploadId = url.searchParams.get('uploadId') ?? '';
    if (!isValidSlug(slug) || !isValidBuildId(buildId) || !uploadId || partNumber < 1 || partNumber > 10000) {
      return jsonResponse({ error: 'Invalid multipart upload parameters.' }, 400);
    }
    if (await isBuildPublished(env.APP_BUILDS, slug, buildId)) {
      return jsonResponse({ error: 'Build is already published and immutable.' }, 409);
    }

    const upload = env.APP_BUILDS.resumeMultipartUpload(ipaKey(slug, buildId), uploadId);
    const uploaded = await streamUploadToR2(request, (body) => upload.uploadPart(partNumber, body));
    return jsonResponse({ partNumber: uploaded.partNumber, etag: uploaded.etag });
  }

  // PUT /api/publish/apps/:slug/uploads/:buildId/icon
  const iconMatch = PUBLISH_ICON_RE.exec(url.pathname);
  if (iconMatch && request.method === 'PUT') {
    const [, slug, buildId] = iconMatch;
    if (!isValidSlug(slug) || !isValidBuildId(buildId)) {
      return jsonResponse({ error: 'Invalid app slug or build id.' }, 400);
    }
    if (await isBuildPublished(env.APP_BUILDS, slug, buildId)) {
      return jsonResponse({ error: 'Build is already published and immutable.' }, 409);
    }

    const bytes = await readBoundedBytes(request, MAX_ICON_BYTES);
    if (bytes.byteLength === 0) {
      return jsonResponse({ error: 'Icon must not be empty.' }, 400);
    }
    if (!isPngBytes(bytes)) {
      return jsonResponse({ error: 'Icon must be a valid PNG image.' }, 400);
    }
    await env.APP_BUILDS.put(iconKey(slug, buildId), bytes, {
      httpMetadata: { contentType: 'image/png' },
    });
    return jsonResponse({ ok: true, bytes: bytes.byteLength });
  }

  // POST /api/publish/apps/:slug/uploads/:buildId/complete
  const completeMatch = PUBLISH_COMPLETE_RE.exec(url.pathname);
  if (completeMatch && request.method === 'POST') {
    const [, slug, buildId] = completeMatch;
    if (!isValidSlug(slug) || !isValidBuildId(buildId)) {
      return jsonResponse({ error: 'Invalid app slug or build id.' }, 400);
    }
    if (await isBuildPublished(env.APP_BUILDS, slug, buildId)) {
      return jsonResponse({ error: 'Build is already published and immutable.' }, 409);
    }

    const payload = (await readBoundedJson(request)) as CompleteUploadRequest;
    const info = parseBuildInfo(payload);
    if (!info) {
      return jsonResponse(
        { error: 'Invalid build metadata. Required: bundleId, version, build, title.' },
        400,
      );
    }

    if (payload.uploadId !== undefined) {
      if (typeof payload.uploadId !== 'string' || payload.uploadId.trim().length === 0) {
        return jsonResponse({ error: 'Invalid uploadId.' }, 400);
      }
      const parts = validateParts(payload.parts);
      if (!parts) {
        return jsonResponse({ error: 'Multipart completion requires valid parts ({ partNumber, etag }[]).' }, 400);
      }
      const upload = env.APP_BUILDS.resumeMultipartUpload(ipaKey(slug, buildId), payload.uploadId);
      try {
        await upload.complete(parts);
      } catch (err) {
        return jsonResponse(
          { error: `Failed to complete multipart upload: ${err instanceof Error ? err.message : String(err)}` },
          400,
        );
      }
    }

    const ipaHead = await env.APP_BUILDS.head(ipaKey(slug, buildId));
    if (!ipaHead || ipaHead.size === 0) {
      return jsonResponse({ error: 'Non-empty IPA object not found for this build.' }, 400);
    }

    const iconHead = await env.APP_BUILDS.head(iconKey(slug, buildId));
    const finalInfo = { ...info, hasIcon: Boolean(iconHead) };

    // Write build.json last so incomplete uploads are never offered.
    await env.APP_BUILDS.put(buildJsonKey(slug, buildId), JSON.stringify(finalInfo), {
      httpMetadata: { contentType: 'application/json' },
    });

    // Best-effort pruning: never fail completion once build.json is committed.
    let prunedBuilds = 0;
    try {
      const keepCount = keepBuildsLimit(env.KEEP_BUILDS);
      prunedBuilds = await pruneAppBuilds(env.APP_BUILDS, slug, keepCount, now);
    } catch {
      prunedBuilds = 0;
    }

    const manifestUrl = await signedLink(
      env,
      origin,
      buildDownloadPath(slug, buildId, 'manifest.plist'),
      MANIFEST_LINK_SECONDS,
      now,
    );
    const iconUrl = finalInfo.hasIcon
      ? await signedLink(env, origin, buildDownloadPath(slug, buildId, 'icon.png'), ICON_LINK_SECONDS, now)
      : undefined;

    const response: CompleteUploadResponse = {
      app: slug,
      build: {
        id: buildId,
        ...finalInfo,
        bytes: ipaHead.size,
        uploadedAt: buildIdToIso(buildId),
        iconUrl,
      },
      pageUrl: `${origin}/${slug}`,
      installUrl: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`,
      prunedBuilds,
    };
    return jsonResponse(response, 201);
  }

  // DELETE /api/publish/apps/:slug/uploads/:buildId (abort unpublished upload only)
  const abortMatch = PUBLISH_ABORT_RE.exec(url.pathname);
  if (abortMatch && request.method === 'DELETE') {
    const [, slug, buildId] = abortMatch;
    if (!isValidSlug(slug) || !isValidBuildId(buildId)) {
      return jsonResponse({ error: 'Invalid app slug or build id.' }, 400);
    }
    if (await isBuildPublished(env.APP_BUILDS, slug, buildId)) {
      return jsonResponse({ error: 'Cannot abort a build that is already published.' }, 409);
    }
    const uploadId = url.searchParams.get('uploadId');
    if (uploadId) {
      try {
        await env.APP_BUILDS.resumeMultipartUpload(ipaKey(slug, buildId), uploadId).abort();
      } catch {
        // Ignore if already aborted/completed
      }
    }
    await deleteBuildObjects(env.APP_BUILDS, slug, buildId);
    return jsonResponse({ ok: true });
  }

  // DELETE /api/publish/apps/:slug/builds/:buildId
  const deleteBuildMatch = PUBLISH_DELETE_BUILD_RE.exec(url.pathname);
  if (deleteBuildMatch && request.method === 'DELETE') {
    const [, slug, buildId] = deleteBuildMatch;
    if (!isValidSlug(slug) || !isValidBuildId(buildId)) {
      return jsonResponse({ error: 'Invalid app slug or build id.' }, 400);
    }
    const deleted = await deleteBuildObjects(env.APP_BUILDS, slug, buildId);
    if (!deleted) return jsonResponse({ error: 'Build not found.' }, 404);
    return jsonResponse({ ok: true, app: slug, buildId });
  }

  // DELETE /api/publish/apps/:slug
  const deleteAppMatch = PUBLISH_DELETE_APP_RE.exec(url.pathname);
  if (deleteAppMatch && request.method === 'DELETE') {
    const slug = deleteAppMatch[1];
    if (!isValidSlug(slug)) return jsonResponse({ error: 'Invalid app slug.' }, 400);
    const deletedObjects = await deleteAppObjects(env.APP_BUILDS, slug);
    if (deletedObjects === 0) return jsonResponse({ error: 'App not found.' }, 404);
    return jsonResponse({ ok: true, app: slug, deletedObjects });
  }

  return jsonResponse({ error: 'Not found.' }, 404);
}

async function handlePublishApi(
  request: Request,
  env: Env,
  url: URL,
  origin: string,
  now: number,
): Promise<Response> {
  try {
    return await handlePublishApiInner(request, env, url, origin, now);
  } catch (err) {
    if (err instanceof ApiError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    const message = err instanceof Error ? err.message : 'Internal server error.';
    return jsonResponse({ error: message }, 500);
  }
}

// Hosts where `wrangler dev` serves plain HTTP; everything else is redirected to HTTPS.
const LOCAL_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // A Custom Domain also answers plain HTTP unless the zone forces HTTPS. Redirect, so the
    // web password, session cookie and publish token never travel unencrypted. Local
    // `wrangler dev` stays on HTTP.
    if (url.protocol === 'http:' && !LOCAL_DEV_HOSTS.has(url.hostname)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 308);
    }

    const origin = (env.PUBLIC_ORIGIN?.trim() || url.origin).replace(/\/+$/, '');
    const siteTitle = env.SITE_TITLE?.trim() || 'OTA Builds';
    const secureCookie = origin.startsWith('https://');
    const now = Date.now();

    if (url.pathname === '/health') {
      return jsonResponse({ ok: true });
    }

    // Public web manifest, robots.txt, and icon assets (always accessible before session gate)
    const publicAsset = await handlePublicAsset(request, env, url, siteTitle);
    if (publicAsset) {
      return publicAsset;
    }

    // Signed iOS manifest, IPA, and icon downloads (fetched outside Safari without cookies)
    if (DOWNLOAD_PATH_RE.test(url.pathname)) {
      return handleDownload(request, env, url, origin, now);
    }

    // Authenticated Publish API (Bearer token)
    if (url.pathname.startsWith('/api/publish/')) {
      return handlePublishApi(request, env, url, origin, now);
    }

    const hasPassword = Boolean(env.OTA_PASSWORD);

    // Explicit GET /login route
    if (url.pathname === '/login' && request.method === 'GET') {
      if (!hasPassword || (await hasValidSession(env, request, now))) {
        return new Response(null, { status: 303, headers: { Location: '/' } });
      }
      return renderLoginPage(siteTitle, '/');
    }

    // Optional login / logout POST routes
    if (url.pathname === '/login' && request.method === 'POST') {
      if (!isSameOriginPost(request, origin)) {
        return new Response('Cross-origin login requests are not allowed.', { status: 403 });
      }
      if (!hasSigningSecret(env)) {
        return new Response('Server misconfigured: set OTA_PUBLISH_TOKEN or OTA_SIGNING_SECRET.', {
          status: 503,
        });
      }

      let submitted = '';
      let rawNext = '/';
      try {
        const bytes = await readBoundedBytes(request, MAX_FORM_BYTES);
        const ct = (request.headers.get('Content-Type') ?? '').toLowerCase();
        if (ct.includes('application/x-www-form-urlencoded')) {
          const params = new URLSearchParams(new TextDecoder().decode(bytes));
          submitted = params.get('password') ?? '';
          rawNext = params.get('next') ?? '/';
        } else if (ct.includes('multipart/form-data')) {
          const synthetic = new Request(request.url, {
            method: 'POST',
            headers: { 'Content-Type': request.headers.get('Content-Type') ?? '' },
            body: bytes,
          });
          const form = await synthetic.formData();
          submitted = String(form.get('password') ?? '');
          rawNext = String(form.get('next') ?? '/');
        } else {
          return new Response('Unsupported login content type.', { status: 400 });
        }
      } catch (err) {
        if (err instanceof ApiError) {
          return new Response(err.message, { status: err.status });
        }
        return new Response('Malformed login request.', { status: 400 });
      }

      const nextPath = sanitizeNextPath(rawNext);
      if (env.OTA_PASSWORD && (await timingSafeEqualString(submitted, env.OTA_PASSWORD))) {
        return new Response(null, {
          status: 303,
          headers: {
            Location: nextPath,
            'Set-Cookie': await makeSessionCookie(env, now, secureCookie),
          },
        });
      }
      return renderLoginPage(siteTitle, nextPath, 'Incorrect password.', 401);
    }

    if (url.pathname === '/logout' && request.method === 'POST') {
      if (!isSameOriginPost(request, origin)) {
        return new Response('Cross-origin logout requests are not allowed.', { status: 403 });
      }
      return new Response(null, {
        status: 303,
        headers: {
          Location: '/',
          'Set-Cookie': clearSessionCookie(secureCookie),
        },
      });
    }

    // Session gate when OTA_PASSWORD is set
    if (!(await hasValidSession(env, request, now))) {
      if (url.pathname.startsWith('/api/')) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return renderLoginPage(siteTitle, sanitizeNextPath(url.pathname));
    }

    // Require signing secret before issuing signed links
    if (!hasSigningSecret(env)) {
      if (url.pathname.startsWith('/api/')) {
        return jsonResponse(
          { error: 'Server misconfigured: set OTA_PUBLISH_TOKEN or OTA_SIGNING_SECRET.' },
          503,
        );
      }
      return new Response('Server misconfigured: set OTA_PUBLISH_TOKEN or OTA_SIGNING_SECRET.', {
        status: 503,
      });
    }

    // Web JSON APIs
    if (url.pathname === '/api/apps' && request.method === 'GET') {
      const apps = await resolveDirectory(env, origin, now);
      return jsonResponse({ apps });
    }

    const apiLatestMatch = API_APP_LATEST_RE.exec(url.pathname);
    if (apiLatestMatch && request.method === 'GET') {
      const slug = apiLatestMatch[1];
      if (!isValidSlug(slug)) return jsonResponse({ error: 'Invalid app slug.' }, 400);
      const data = await resolveAppLatest(env, origin, slug, now);
      return jsonResponse(data);
    }

    // Directory page: GET /
    if (url.pathname === '/' && request.method === 'GET') {
      const apps = await resolveDirectory(env, origin, now);
      return renderDirectoryPage(siteTitle, apps, hasPassword);
    }

    // Per-app install page: GET /<slug> (or /<slug>/install)
    const appPageMatch = APP_PAGE_RE.exec(url.pathname);
    if (appPageMatch && request.method === 'GET') {
      const slug = appPageMatch[1];
      if (!isValidSlug(slug)) {
        return renderNotFoundPage(siteTitle, 'Invalid app name.');
      }
      const data = await resolveAppLatest(env, origin, slug, now);
      return renderAppPage(siteTitle, slug, data, hasPassword);
    }

    return renderNotFoundPage(siteTitle);
  },
};
