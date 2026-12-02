import { type AppDirectoryEntry, type AppLatestResponse, formatBytes } from '../shared/types.js';
import { escapeXml as esc } from './plist.js';

export const HTML_SECURITY_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'X-Robots-Tag': 'noindex, nofollow',
};

function slugHue(slug: string): number {
  let hash = 0;
  for (let i = 0; i < slug.length; i++) {
    hash = (hash * 31 + slug.charCodeAt(i)) % 360;
  }
  return hash;
}

function renderBadge(title: string, slug: string, iconUrl?: string, size: 'sm' | 'lg' = 'lg'): string {
  const cls = size === 'sm' ? 'app-icon app-icon-sm' : 'app-icon app-icon-lg';
  if (iconUrl) {
    return `<img class="${cls}" src="${esc(iconUrl)}" alt="${esc(title)} icon" />`;
  }
  const firstChar = Array.from(title.trim())[0] ?? Array.from(slug)[0] ?? 'A';
  const letter = firstChar.toUpperCase();
  const hue = slugHue(slug);
  return `<div class="${cls} app-monogram" style="--hue:${hue}" aria-hidden="true">${esc(letter)}</div>`;
}

function layout(title: string, body: string, maxWidth = 460, status = 200): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>${esc(title)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100svh;
      display: grid;
      place-items: center;
      padding: 24px 16px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Rounded", "SF Pro Text", system-ui, sans-serif;
      background: radial-gradient(circle at 50% 0%, #1d2744 0%, #0d1221 55%, #070a12 100%);
      color: #f3f6ff;
    }
    .shell {
      width: 100%;
      max-width: ${maxWidth}px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 14px;
      padding: 0 4px;
      font-size: 13px;
      color: rgba(235, 242, 255, 0.65);
    }
    .topbar a, .topbar button {
      color: rgba(235, 242, 255, 0.78);
      text-decoration: none;
      background: none;
      border: 0;
      padding: 0;
      font: inherit;
      cursor: pointer;
    }
    .topbar a:hover, .topbar button:hover { color: #ffffff; }
    .card {
      background: rgba(17, 24, 42, 0.88);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 24px;
      padding: 28px 24px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.48);
    }
    .center { text-align: center; }
    .app-icon {
      display: block;
      object-fit: cover;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.35);
      flex-shrink: 0;
    }
    .app-icon-lg {
      width: 76px;
      height: 76px;
      border-radius: 18px;
      margin: 0 auto 16px;
    }
    .app-icon-sm {
      width: 48px;
      height: 48px;
      border-radius: 12px;
    }
    .app-monogram {
      display: grid;
      place-items: center;
      font-weight: 800;
      color: #ffffff;
      background: linear-gradient(135deg, hsl(var(--hue), 72%, 52%), hsl(calc(var(--hue) + 28), 70%, 38%));
    }
    .app-icon-lg.app-monogram { font-size: 32px; }
    .app-icon-sm.app-monogram { font-size: 20px; }
    h1 {
      margin: 0 0 6px;
      font-size: 26px;
      font-weight: 800;
      letter-spacing: -0.025em;
    }
    .sub {
      margin: 0 0 20px;
      color: rgba(235, 242, 255, 0.74);
      font-size: 15px;
      line-height: 1.45;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      padding: 15px 20px;
      border-radius: 16px;
      border: 0;
      font-size: 17px;
      font-weight: 700;
      color: #fff;
      text-decoration: none;
      cursor: pointer;
      background: linear-gradient(135deg, #4f7cff, #3358e6);
      box-shadow: 0 10px 26px rgba(51, 88, 230, 0.42);
      transition: transform 0.1s ease;
    }
    .btn:active { transform: scale(0.985); }
    .meta {
      margin-top: 16px;
      padding: 13px 15px;
      border-radius: 14px;
      background: rgba(255, 255, 255, 0.055);
      font-size: 13px;
      color: rgba(235, 242, 255, 0.8);
      line-height: 1.55;
    }
    .notes {
      margin-top: 12px;
      padding: 12px 14px;
      border-radius: 12px;
      background: rgba(79, 124, 255, 0.1);
      border: 1px solid rgba(79, 124, 255, 0.22);
      font-size: 13.5px;
      color: rgba(235, 242, 255, 0.88);
      line-height: 1.45;
      text-align: left;
      white-space: pre-wrap;
    }
    .note {
      margin-top: 16px;
      font-size: 12.5px;
      color: rgba(235, 242, 255, 0.56);
      line-height: 1.45;
    }
    .app-list {
      display: grid;
      gap: 10px;
      margin-top: 18px;
    }
    .app-row {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 12px 14px;
      border-radius: 16px;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.08);
      text-decoration: none;
      color: inherit;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    .app-row:hover {
      background: rgba(255, 255, 255, 0.09);
      border-color: rgba(255, 255, 255, 0.18);
    }
    .app-row-info { min-width: 0; flex: 1; }
    .app-row-title {
      font-size: 16px;
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .app-row-sub {
      font-size: 12.5px;
      color: rgba(235, 242, 255, 0.65);
      margin-top: 2px;
    }
    .chev { color: rgba(235, 242, 255, 0.45); font-size: 18px; }
    details {
      margin-top: 16px;
      text-align: left;
      border-top: 1px solid rgba(255, 255, 255, 0.09);
      padding-top: 12px;
    }
    summary {
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
      color: rgba(235, 242, 255, 0.68);
      user-select: none;
    }
    .history-list {
      display: grid;
      gap: 8px;
      margin-top: 10px;
    }
    .history-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(255, 255, 255, 0.045);
      font-size: 12.5px;
    }
    .history-item a {
      color: #82a8ff;
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
    }
    input[type="password"] {
      width: 100%;
      padding: 13px 14px;
      border-radius: 12px;
      border: 1px solid rgba(255, 255, 255, 0.2);
      background: rgba(0, 0, 0, 0.28);
      color: #fff;
      font-size: 16px;
      margin-bottom: 12px;
    }
    .error { color: #ff8a8a; font-size: 14px; margin: 0 0 12px; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12.5px;
      background: rgba(255, 255, 255, 0.09);
      padding: 2px 6px;
      border-radius: 6px;
    }
  </style>
</head>
<body>
  <div class="shell">
    ${body}
  </div>
  <script>
    for (const el of document.querySelectorAll('[data-iso]')) {
      const d = new Date(el.dataset.iso);
      if (!Number.isNaN(d.getTime())) el.textContent = d.toLocaleString();
    }
  </script>
</body>
</html>`,
    { status, headers: HTML_SECURITY_HEADERS },
  );
}

function logoutButton(hasPassword: boolean): string {
  if (!hasPassword) return '';
  return `<form method="POST" action="/logout"><button type="submit">Sign out</button></form>`;
}

export function renderDirectoryPage(
  siteTitle: string,
  apps: AppDirectoryEntry[],
  hasPassword: boolean,
): Response {
  const rows =
    apps.length === 0
      ? `<div class="meta center">No builds published yet.<br/>Run <code>ota publish --app my-app</code> from your Mac to publish your first iOS build.</div>`
      : `<div class="app-list">${apps
          .map(
            (entry) => `<a class="app-row" href="/${esc(entry.app)}">
              ${renderBadge(entry.latest.title, entry.app, entry.latest.iconUrl, 'sm')}
              <div class="app-row-info">
                <div class="app-row-title">${esc(entry.latest.title)}</div>
                <div class="app-row-sub">
                  v${esc(entry.latest.version)} (${esc(entry.latest.build)}) · ${formatBytes(entry.latest.bytes)} · <span data-iso="${esc(entry.latest.uploadedAt)}">${esc(entry.latest.uploadedAt)}</span>
                </div>
              </div>
              <span class="chev" aria-hidden="true">›</span>
            </a>`,
          )
          .join('')}</div>`;

  const topbar = hasPassword
    ? `<div class="topbar"><span>${esc(siteTitle)}</span>${logoutButton(hasPassword)}</div>`
    : '';

  return layout(
    siteTitle,
    `${topbar}
    <main class="card">
      <h1>${esc(siteTitle)}</h1>
      <p class="sub">Open an app in Safari on your registered iPhone or iPad to install over the air.</p>
      ${rows}
    </main>`,
    520,
  );
}

export function renderAppPage(
  siteTitle: string,
  slug: string,
  data: AppLatestResponse,
  hasPassword: boolean,
): Response {
  const topbar = `<div class="topbar"><a href="/">← All apps</a>${logoutButton(hasPassword)}</div>`;

  if (!data.build || !data.installUrl) {
    return layout(
      `${slug} · ${siteTitle}`,
      `${topbar}
      <main class="card center">
        ${renderBadge(slug, slug, undefined, 'lg')}
        <h1>${esc(slug)}</h1>
        <p class="sub">No iOS builds have been published for <code>${esc(slug)}</code> yet.</p>
        <div class="meta">Run <code>ota publish --app ${esc(slug)}</code> on your Mac to build, sign, and upload.</div>
      </main>`,
    );
  }

  const b = data.build;
  const previousBuilds = data.recentBuilds.slice(1);
  const historyHtml =
    previousBuilds.length > 0
      ? `<details>
          <summary>Previous builds (${previousBuilds.length})</summary>
          <div class="history-list">
            ${previousBuilds
              .map(
                (prev) => `<div class="history-item">
                  <div>
                    <strong>v${esc(prev.version)}</strong> (${esc(prev.build)}) · ${formatBytes(prev.bytes)}<br/>
                    <span style="color:rgba(235,242,255,0.58)" data-iso="${esc(prev.uploadedAt)}">${esc(prev.uploadedAt)}</span>
                  </div>
                  <a href="${esc(prev.installUrl)}">Install</a>
                </div>`,
              )
              .join('')}
          </div>
        </details>`
      : '';

  const notesHtml = b.notes ? `<div class="notes">${esc(b.notes)}</div>` : '';

  return layout(
    `Install ${b.title} · ${siteTitle}`,
    `${topbar}
    <main class="card center">
      ${renderBadge(b.title, slug, b.iconUrl, 'lg')}
      <h1>${esc(b.title)}</h1>
      <p class="sub">Open this page in Safari on your iPhone or iPad and tap below to install over the air.</p>
      <a class="btn" href="${esc(data.installUrl)}">Install ${esc(b.title)} ${esc(b.version)}</a>
      <div class="meta">
        <strong>Version ${esc(b.version)}</strong> (Build ${esc(b.build)})<br/>
        ${formatBytes(b.bytes)} · Uploaded <span data-iso="${esc(b.uploadedAt)}">${esc(b.uploadedAt)}</span>
      </div>
      ${notesHtml}
      ${historyHtml}
      <p class="note">
        Installs on devices registered to your Apple Developer account with Developer Mode enabled.
        After tapping Install, return to your Home Screen to watch it download.
      </p>
      <script>
        const loadedAt = Date.now();
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && Date.now() - loadedAt > 60000) {
            location.reload();
          }
        });
      </script>
    </main>`,
  );
}

export function renderLoginPage(
  siteTitle: string,
  nextPath: string,
  error = '',
  status = 200,
): Response {
  return layout(
    `Sign in · ${siteTitle}`,
    `<main class="card center">
      <h1>${esc(siteTitle)}</h1>
      <p class="sub">Enter the install password to continue.</p>
      ${error ? `<p class="error">${esc(error)}</p>` : ''}
      <form method="POST" action="/login">
        <input type="hidden" name="next" value="${esc(nextPath)}" />
        <input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus />
        <button class="btn" type="submit">Unlock</button>
      </form>
    </main>`,
    460,
    status,
  );
}

export function renderNotFoundPage(siteTitle: string, message = 'Page not found.'): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Not found · ${esc(siteTitle)}</title><style>body{margin:0;min-height:100svh;display:grid;place-items:center;background:#090d19;color:#f3f6ff;font-family:-apple-system,system-ui,sans-serif;text-align:center;padding:24px}a{color:#82a8ff}</style></head><body><div><h1>Not found</h1><p>${esc(message)}</p><p><a href="/">Back to all apps</a></p></div></body></html>`,
    { status: 404, headers: HTML_SECURITY_HEADERS },
  );
}
