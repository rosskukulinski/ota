import {
  type AppDirectoryEntry,
  type AppLatestResponse,
  BUILD_ID_PATTERN,
  buildIdToIso,
  type CompleteUploadRequest,
  type CompleteUploadResponse,
  type InitUploadResponse,
  isValidBuildId,
  isValidSlug,
  parseBuildInfo,
} from '../shared/types.js';
import {
  clearSessionCookie,
  type Env,
  generateBuildId,
  hasValidPublishToken,
  hasValidSession,
  ICON_LINK_SECONDS,
  IPA_LINK_SECONDS,
  linkValid,
  makeSessionCookie,
  MANIFEST_LINK_SECONDS,
  signedLink,
  timingSafeEqualString,
} from './crypto.js';
import {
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

const MAX_ICON_BYTES = 2 * 1024 * 1024; // 2 MB

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function buildDownloadPath(slug: string, id: string, file: 'manifest.plist' | 'app.ipa' | 'icon.png'): string {
  return `/api/apps/${slug}/builds/${id}/${file}`;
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

  const resolved: Array<{
    id: string;
    info: NonNullable<Awaited<ReturnType<typeof readBuildInfo>>>;
    bytes: number;
    hasIcon: boolean;
    installUrl: string;
    iconUrl?: string;
  }> = [];

  for (const id of whole.slice(0, keepCount)) {
    const info = await readBuildInfo(env.APP_BUILDS, slug, id);
    if (!info) continue;
    const entry = builds.get(id);
    if (!entry || entry.bytes === null) continue;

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

    resolved.push({
      id,
      info,
      bytes: entry.bytes,
      hasIcon,
      installUrl: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`,
      iconUrl,
    });
  }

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
  const entries: AppDirectoryEntry[] = [];

  for (const [slug, builds] of allApps) {
    const whole = sortedCompleteBuildIds(builds);
    if (whole.length === 0) continue;

    for (const id of whole) {
      const info = await readBuildInfo(env.APP_BUILDS, slug, id);
      if (!info) continue;
      const entry = builds.get(id);
      if (!entry || entry.bytes === null) continue;
      const hasIcon = Boolean(info.hasIcon && entry.hasIconObject);
      const iconUrl = hasIcon
        ? await signedLink(env, origin, buildDownloadPath(slug, id, 'icon.png'), ICON_LINK_SECONDS, now)
        : undefined;

      entries.push({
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
      });
      break;
    }
  }

  entries.sort((a, b) => b.latest.id.localeCompare(a.latest.id));
  return entries;
}

async function handleDownload(request: Request, env: Env, url: URL, origin: string, now: number): Promise<Response> {
  const match = DOWNLOAD_PATH_RE.exec(url.pathname);
  if (!match) return new Response('Not found.', { status: 404 });
  if (!['GET', 'HEAD'].includes(request.method)) {
    return new Response('Method not allowed.', { status: 405 });
  }

  const [, slug, id, file] = match;
  if (!isValidSlug(slug) || !isValidBuildId(id)) {
    return new Response('Not found.', { status: 404 });
  }

  const maxWindow = file === 'app.ipa' ? IPA_LINK_SECONDS : MANIFEST_LINK_SECONDS;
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

    return new Response(request.method === 'HEAD' ? null : manifestPlist(info, ipaUrl, iconUrl), {
      headers: { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const objectKey = file === 'app.ipa' ? ipaKey(slug, id) : iconKey(slug, id);
  const contentType = file === 'app.ipa' ? 'application/octet-stream' : 'image/png';
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': file === 'icon.png' ? 'private, max-age=300' : 'no-store',
  };

  if (request.method === 'HEAD') {
    const head = await env.APP_BUILDS.head(objectKey);
    if (!head) return new Response('Not found.', { status: 404 });
    return new Response(null, { headers: { ...headers, 'Content-Length': String(head.size) } });
  }

  const stored = await env.APP_BUILDS.get(objectKey);
  if (!stored) return new Response('Not found.', { status: 404 });
  return new Response(stored.body, { headers: { ...headers, 'Content-Length': String(stored.size) } });
}

async function handlePublishApi(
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
  const latestMatch = new RegExp(String.raw`^/api/publish/apps/(${SLUG_SOURCE})/latest$`).exec(url.pathname);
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
      try {
        const body = (await request.json()) as { multipart?: boolean };
        multipart = Boolean(body?.multipart);
      } catch {
        return jsonResponse({ error: 'Invalid JSON body.' }, 400);
      }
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
    if (!request.body) {
      return jsonResponse({ error: 'Missing IPA body.' }, 400);
    }
    const obj = await env.APP_BUILDS.put(ipaKey(slug, buildId), request.body, {
      httpMetadata: { contentType: 'application/octet-stream' },
    });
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
    if (!request.body) {
      return jsonResponse({ error: 'Missing part body.' }, 400);
    }
    const upload = env.APP_BUILDS.resumeMultipartUpload(ipaKey(slug, buildId), uploadId);
    const uploaded = await upload.uploadPart(partNumber, request.body);
    return jsonResponse({ partNumber: uploaded.partNumber, etag: uploaded.etag });
  }

  // PUT /api/publish/apps/:slug/uploads/:buildId/icon
  const iconMatch = PUBLISH_ICON_RE.exec(url.pathname);
  if (iconMatch && request.method === 'PUT') {
    const [, slug, buildId] = iconMatch;
    if (!isValidSlug(slug) || !isValidBuildId(buildId)) {
      return jsonResponse({ error: 'Invalid app slug or build id.' }, 400);
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ICON_BYTES) {
      return jsonResponse({ error: 'Icon must be between 1 byte and 2 MB.' }, 400);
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

    let payload: CompleteUploadRequest;
    try {
      payload = (await request.json()) as CompleteUploadRequest;
    } catch {
      return jsonResponse({ error: 'Invalid JSON body.' }, 400);
    }

    const info = parseBuildInfo(payload);
    if (!info) {
      return jsonResponse(
        { error: 'Invalid build metadata. Required: bundleId, version, build, title.' },
        400,
      );
    }

    if (payload.uploadId) {
      if (!Array.isArray(payload.parts) || payload.parts.length === 0) {
        return jsonResponse({ error: 'Multipart completion requires parts.' }, 400);
      }
      const upload = env.APP_BUILDS.resumeMultipartUpload(ipaKey(slug, buildId), payload.uploadId);
      await upload.complete(payload.parts);
    }

    const ipaHead = await env.APP_BUILDS.head(ipaKey(slug, buildId));
    if (!ipaHead) {
      return jsonResponse({ error: 'IPA object not found for this build.' }, 400);
    }

    const iconHead = await env.APP_BUILDS.head(iconKey(slug, buildId));
    const finalInfo = { ...info, hasIcon: Boolean(iconHead) };

    // Write build.json last so incomplete uploads are never offered.
    await env.APP_BUILDS.put(buildJsonKey(slug, buildId), JSON.stringify(finalInfo), {
      httpMetadata: { contentType: 'application/json' },
    });

    const keepCount = keepBuildsLimit(env.KEEP_BUILDS);
    const prunedBuilds = await pruneAppBuilds(env.APP_BUILDS, slug, keepCount);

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

  // DELETE /api/publish/apps/:slug/uploads/:buildId
  const abortMatch = PUBLISH_ABORT_RE.exec(url.pathname);
  if (abortMatch && request.method === 'DELETE') {
    const [, slug, buildId] = abortMatch;
    if (!isValidSlug(slug) || !isValidBuildId(buildId)) {
      return jsonResponse({ error: 'Invalid app slug or build id.' }, 400);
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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = (env.PUBLIC_ORIGIN ?? url.origin).replace(/\/$/, '');
    const siteTitle = env.SITE_TITLE?.trim() || 'OTA Builds';
    const secureCookie = origin.startsWith('https://');
    const now = Date.now();

    if (url.pathname === '/health') {
      return jsonResponse({ ok: true });
    }

    // Signed iOS manifest, IPA, and icon downloads (fetched outside Safari without cookies)
    if (DOWNLOAD_PATH_RE.test(url.pathname)) {
      return handleDownload(request, env, url, origin, now);
    }

    // Authenticated Publish API (Bearer token)
    if (url.pathname.startsWith('/api/publish/')) {
      return handlePublishApi(request, env, url, origin, now);
    }

    // Optional login / logout routes
    if (url.pathname === '/login' && request.method === 'POST') {
      const form = await request.formData();
      const submitted = String(form.get('password') ?? '');
      const rawNext = String(form.get('next') ?? '/');
      const nextPath = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/';

      if (env.OTA_PASSWORD && (await timingSafeEqualString(submitted, env.OTA_PASSWORD))) {
        return new Response(null, {
          status: 303,
          headers: {
            Location: nextPath,
            'Set-Cookie': await makeSessionCookie(env, now, secureCookie),
          },
        });
      }
      return renderLoginPage(siteTitle, nextPath, 'Incorrect password.');
    }

    if (url.pathname === '/logout' && request.method === 'POST') {
      return new Response(null, {
        status: 303,
        headers: {
          Location: '/',
          'Set-Cookie': clearSessionCookie(secureCookie),
        },
      });
    }

    // Session gate when OTA_PASSWORD is set
    const hasPassword = Boolean(env.OTA_PASSWORD);
    if (!(await hasValidSession(env, request, now))) {
      if (url.pathname.startsWith('/api/')) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return renderLoginPage(siteTitle, url.pathname);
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
