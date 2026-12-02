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

export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1565d8"/><path d="M9.2 9a9.6 9.6 0 0 1 13.6 0M12.2 11.9a5.4 5.4 0 0 1 7.6 0" fill="none" stroke="#7dd3fc" stroke-width="2.3" stroke-linecap="round"/><path d="M16 13.8V21M12.3 17.7 16 21.4l3.7-3.7M9.5 23v1.2a1.6 1.6 0 0 0 1.6 1.6h9.8a1.6 1.6 0 0 0 1.6-1.6V23" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const ICON_DOWNLOAD =
  '<svg class="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5v9.5M6 9.5 10 13.5l4-4M4 15.5h12"/></svg>';
const ICON_CHEVRON_RIGHT =
  '<svg class="ico chev" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7.5 4.5 5.5 5.5-5.5 5.5"/></svg>';
const ICON_ARROW_LEFT =
  '<svg class="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.5 10h-11M9.5 5l-5 5 5 5"/></svg>';
const ICON_ARROW_RIGHT =
  '<svg class="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 10h11M10.5 5l5 5-5 5"/></svg>';
const ICON_SIGN_OUT =
  '<svg class="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 16H4.8A1.8 1.8 0 0 1 3 14.2V5.8A1.8 1.8 0 0 1 4.8 4H8M13 13.5 16.5 10 13 6.5M16.5 10H8"/></svg>';
const ICON_INFO =
  '<svg class="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><path d="M10 9v4.5M10 6.5h.01"/></svg>';
const ICON_EMPTY_APPS =
  '<svg class="empty-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2.5" width="12" height="19" rx="2.75"/><path d="M10.5 18h3M12 7v5.5M9.5 10.2 12 12.7l2.5-2.5"/></svg>';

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

function renderHeader(siteTitle: string, hasPassword: boolean): string {
  const signOut = hasPassword
    ? `<form method="POST" action="/logout" class="logout-form">
        <button class="ghost-btn" type="submit">${ICON_SIGN_OUT}<span>Sign out</span></button>
      </form>`
    : '';
  return `<header class="app-header">
    <div class="header-inner">
      <a class="brand" href="/">
        <img class="brand-mark" src="/favicon.svg" alt="" width="26" height="26" />
        <span>${esc(siteTitle)}</span>
      </a>
      ${signOut}
    </div>
  </header>`;
}

interface LayoutOptions {
  title: string;
  siteTitle: string;
  body: string;
  status?: number;
  centered?: boolean;
}

function layout({ title, siteTitle, body, status = 200, centered = false }: LayoutOptions): Response {
  const bodyClass = centered ? ' class="centered-page"' : '';
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" media="(prefers-color-scheme: light)" content="#f4f5f8" />
  <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#13161d" />
  <meta name="description" content="Self-hosted over-the-air iOS app builds." />
  <meta name="application-name" content="${esc(siteTitle)}" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="${esc(siteTitle)}" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
  <link rel="icon" type="image/png" sizes="256x256" href="/favicon.png" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <link rel="shortcut icon" href="/favicon.ico" />
  <title>${esc(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --ink: #1d2230;
      --muted: #5f6677;
      --faint: #848c9e;
      --line: #dcdfe6;
      --line-subtle: #eaecf1;
      --paper: #ffffff;
      --page: #f4f5f8;
      --tint: #eceef3;
      --row-hover: #f7f8fb;
      --accent: #1565d8;
      --accent-hover: #1052b5;
      --on-accent: #ffffff;
      --accent-bg: rgba(21, 101, 216, 0.09);
      --accent-line: rgba(21, 101, 216, 0.22);
      --error: #b3261e;
      --error-bg: rgba(179, 38, 30, 0.08);
      --error-line: rgba(179, 38, 30, 0.22);
      --focus: #2f6fdb;
      --icon-ring: rgba(16, 20, 30, 0.08);
      --shadow-card: 0 1px 2px rgba(16, 20, 30, 0.04), 0 10px 28px -14px rgba(16, 20, 30, 0.14);
      --shadow-icon: 0 4px 12px rgba(16, 20, 30, 0.12);
      --shadow-btn: 0 1px 2px rgba(21, 101, 216, 0.2), 0 6px 16px -6px rgba(21, 101, 216, 0.38);
      --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Segoe UI", system-ui, sans-serif;
      --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --ink: #e8eaf0;
        --muted: #9aa1b2;
        --faint: #6f7689;
        --line: #303645;
        --line-subtle: #262b38;
        --paper: #1c2029;
        --page: #13161d;
        --tint: #252a35;
        --row-hover: #222733;
        --accent: #5e9cff;
        --accent-hover: #7bb0ff;
        --on-accent: #0b1526;
        --accent-bg: rgba(94, 156, 255, 0.14);
        --accent-line: rgba(94, 156, 255, 0.26);
        --error: #ff8a80;
        --error-bg: rgba(255, 138, 128, 0.12);
        --error-line: rgba(255, 138, 128, 0.28);
        --focus: #7aa7ff;
        --icon-ring: rgba(255, 255, 255, 0.12);
        --shadow-card: 0 1px 2px rgba(0, 0, 0, 0.32), 0 14px 32px -14px rgba(0, 0, 0, 0.52);
        --shadow-icon: 0 6px 16px rgba(0, 0, 0, 0.42);
        --shadow-btn: 0 1px 2px rgba(0, 0, 0, 0.25), 0 8px 18px -8px rgba(94, 156, 255, 0.35);
      }
    }
    * { box-sizing: border-box; }
    html {
      background: var(--page);
      color: var(--ink);
      font-family: var(--font-sans);
      font-synthesis: none;
      text-rendering: optimizeLegibility;
      -webkit-font-smoothing: antialiased;
    }
    body {
      margin: 0;
      min-height: 100svh;
      background: var(--page);
      color: var(--ink);
      padding-left: env(safe-area-inset-left);
      padding-right: env(safe-area-inset-right);
      padding-bottom: env(safe-area-inset-bottom);
    }
    body.centered-page {
      display: grid;
      place-items: center;
      padding: calc(24px + env(safe-area-inset-top)) calc(20px + env(safe-area-inset-right)) calc(32px + env(safe-area-inset-bottom)) calc(20px + env(safe-area-inset-left));
    }
    a, button, input, summary {
      -webkit-tap-highlight-color: transparent;
    }
    button, input {
      font: inherit;
      color: inherit;
    }
    a:focus-visible, button:focus-visible, input:focus-visible, summary:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }
    .ico {
      width: 17px;
      height: 17px;
      flex-shrink: 0;
      display: block;
    }

    /* Header */
    .app-header {
      border-bottom: 1px solid var(--line);
      background: var(--page);
      padding-top: env(safe-area-inset-top);
    }
    .header-inner {
      width: min(620px, 100%);
      margin: 0 auto;
      padding: 12px 20px;
      min-height: 58px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.025em;
      color: var(--ink);
      text-decoration: none;
      min-width: 0;
    }
    .brand span {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .brand-mark {
      display: block;
      width: 26px;
      height: 26px;
      border-radius: 6.5px;
      flex-shrink: 0;
    }
    .logout-form { margin: 0; }
    .ghost-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-height: 36px;
      padding: 6px 10px;
      border: 1px solid transparent;
      border-radius: 8px;
      background: transparent;
      color: var(--muted);
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.14s ease, color 0.14s ease;
    }
    .ghost-btn:hover {
      background: var(--tint);
      color: var(--ink);
    }

    /* Main container */
    .container {
      width: min(620px, 100%);
      margin: 0 auto;
      padding: 28px 20px 56px;
    }
    .container-narrow {
      width: min(520px, 100%);
    }

    /* Page heading */
    .page-head {
      margin-bottom: 18px;
    }
    .page-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 6px;
    }
    h1 {
      margin: 0;
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.028em;
      line-height: 1.2;
    }
    .count-pill {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 22px;
      height: 22px;
      padding: 0 7px;
      border-radius: 999px;
      background: var(--tint);
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .sub {
      margin: 0;
      color: var(--muted);
      font-size: 15px;
      line-height: 1.5;
    }

    /* Back link */
    .back-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: -4px 0 16px -6px;
      padding: 6px 8px;
      border-radius: 8px;
      color: var(--muted);
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      transition: background 0.14s ease, color 0.14s ease;
    }
    .back-link:hover {
      background: var(--tint);
      color: var(--ink);
    }

    /* Paper card */
    .card {
      background: var(--paper);
      border: 1px solid var(--line);
      border-radius: 18px;
      box-shadow: var(--shadow-card);
      overflow: hidden;
    }

    /* App icons & monograms */
    .app-icon {
      display: block;
      object-fit: cover;
      flex-shrink: 0;
      box-shadow: inset 0 0 0 1px var(--icon-ring), var(--shadow-icon);
      background: var(--tint);
    }
    .app-icon-lg {
      width: 84px;
      height: 84px;
      border-radius: 20px;
      margin: 0 auto 16px;
    }
    .app-icon-sm {
      width: 52px;
      height: 52px;
      border-radius: 13px;
    }
    .app-monogram {
      display: grid;
      place-items: center;
      font-weight: 700;
      color: #ffffff;
      background: linear-gradient(145deg, hsl(var(--hue), 64%, 48%), hsl(calc(var(--hue) + 22), 68%, 36%));
    }
    .app-icon-lg.app-monogram { font-size: 34px; }
    .app-icon-sm.app-monogram { font-size: 21px; }

    /* Directory list */
    .app-list {
      display: flex;
      flex-direction: column;
    }
    .app-row {
      display: flex;
      align-items: center;
      gap: 15px;
      padding: 16px 18px;
      text-decoration: none;
      color: inherit;
      transition: background 0.14s ease;
    }
    .app-row + .app-row {
      border-top: 1px solid var(--line-subtle);
    }
    .app-row:hover {
      background: var(--row-hover);
    }
    .app-row:hover .chev {
      color: var(--ink);
      transform: translateX(2px);
    }
    .app-row-info {
      min-width: 0;
      flex: 1;
    }
    .app-row-head {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .app-row-title {
      font-size: 16px;
      font-weight: 650;
      letter-spacing: -0.015em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 100%;
    }
    .ver-pill {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--accent-bg);
      color: var(--accent);
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
      line-height: 1.35;
      white-space: nowrap;
    }
    .app-row-meta {
      margin-top: 4px;
      font-size: 13px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      line-height: 1.4;
    }
    .app-row-notes {
      margin-top: 4px;
      font-size: 13px;
      color: var(--faint);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .chev {
      color: var(--faint);
      transition: transform 0.14s ease, color 0.14s ease;
    }

    /* App detail hero */
    .hero {
      padding: 30px 24px 24px;
      text-align: center;
    }
    .bundle-id {
      margin: 6px 0 22px;
      font-family: var(--font-mono);
      font-size: 12.5px;
      color: var(--muted);
      word-break: break-all;
    }

    /* Buttons */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      width: 100%;
      min-height: 48px;
      padding: 12px 20px;
      border-radius: 12px;
      border: 1px solid transparent;
      font-size: 16px;
      font-weight: 650;
      letter-spacing: -0.01em;
      color: var(--on-accent);
      background: var(--accent);
      box-shadow: var(--shadow-btn);
      text-decoration: none;
      cursor: pointer;
      transition: background 0.14s ease, transform 0.1s ease;
    }
    .btn:hover { background: var(--accent-hover); }
    .btn:active { transform: scale(0.985); }

    .btn-secondary {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 36px;
      padding: 7px 13px;
      border-radius: 9px;
      border: 1px solid var(--line);
      background: var(--paper);
      color: var(--ink);
      font-size: 13.5px;
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .btn-secondary:hover {
      background: var(--tint);
    }

    /* Structured metadata grid */
    .stats {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      border-top: 1px solid var(--line-subtle);
      background: var(--row-hover);
    }
    .stat {
      padding: 14px 16px;
      min-width: 0;
    }
    .stat + .stat {
      border-left: 1px solid var(--line-subtle);
    }
    .stat-label {
      font-size: 11.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--faint);
      margin-bottom: 3px;
    }
    .stat-value {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--ink);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Release notes */
    .section {
      padding: 18px 24px;
      border-top: 1px solid var(--line-subtle);
    }
    .section-label {
      font-size: 12px;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.045em;
      color: var(--muted);
      margin: 0 0 8px;
    }
    .notes-body {
      margin: 0;
      font-size: 14.5px;
      line-height: 1.55;
      color: var(--ink);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    /* Collapsible previous builds */
    details.history {
      border-top: 1px solid var(--line-subtle);
    }
    details.history summary {
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 15px 24px;
      cursor: pointer;
      user-select: none;
      font-size: 14px;
      font-weight: 600;
      color: var(--muted);
      transition: background 0.14s ease, color 0.14s ease;
    }
    details.history summary::-webkit-details-marker { display: none; }
    details.history summary:hover {
      background: var(--row-hover);
      color: var(--ink);
    }
    .summary-left {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    details.history[open] summary .chev {
      transform: rotate(90deg);
      color: var(--ink);
    }
    .history-list {
      border-top: 1px solid var(--line-subtle);
    }
    .history-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 13px 24px;
    }
    .history-item + .history-item {
      border-top: 1px solid var(--line-subtle);
    }
    .history-meta {
      min-width: 0;
      flex: 1;
    }
    .history-ver {
      font-size: 14px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .history-sub {
      margin-top: 2px;
      font-size: 12.5px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .history-notes {
      margin-top: 3px;
      font-size: 12.5px;
      color: var(--faint);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Footer install tip */
    .tip {
      margin-top: 16px;
      padding: 0 4px;
      display: flex;
      align-items: flex-start;
      gap: 9px;
      font-size: 13px;
      line-height: 1.5;
      color: var(--muted);
    }
    .tip .ico {
      margin-top: 1px;
      color: var(--faint);
    }

    /* Empty & 404 states */
    .empty-card {
      padding: 36px 24px;
      text-align: center;
    }
    .empty-badge {
      width: 52px;
      height: 52px;
      margin: 0 auto 14px;
      border-radius: 14px;
      background: var(--tint);
      color: var(--muted);
      display: grid;
      place-items: center;
    }
    .empty-ico {
      width: 24px;
      height: 24px;
    }
    .empty-card h2 {
      margin: 0 0 6px;
      font-size: 18px;
      font-weight: 650;
      letter-spacing: -0.015em;
    }
    .empty-card p {
      margin: 0 auto;
      max-width: 360px;
      font-size: 14.5px;
      line-height: 1.55;
      color: var(--muted);
    }
    .cmd-box {
      display: inline-block;
      margin-top: 18px;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--line);
      background: var(--page);
      font-family: var(--font-mono);
      font-size: 13px;
      color: var(--ink);
      max-width: 100%;
      overflow-x: auto;
    }
    code {
      font-family: var(--font-mono);
      font-size: 0.9em;
      background: var(--tint);
      padding: 2px 6px;
      border-radius: 6px;
    }

    /* Login screen (Blab / Blabbed style) */
    .login-shell {
      width: min(360px, 100%);
    }
    .login-brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 20px;
      font-weight: 700;
      letter-spacing: -0.025em;
      color: var(--ink);
      margin-bottom: 24px;
    }
    .login-brand .brand-mark {
      width: 28px;
      height: 28px;
      border-radius: 7px;
    }
    .login-shell h1 {
      font-size: 30px;
      font-weight: 650;
      letter-spacing: -0.03em;
      margin-bottom: 6px;
    }
    .login-shell > .sub {
      margin-bottom: 22px;
    }
    .login-card {
      padding: 22px;
    }
    label {
      display: block;
      font-size: 13.5px;
      font-weight: 600;
      color: var(--ink);
      margin: 0 0 8px;
    }
    input[type="password"] {
      width: 100%;
      min-height: 44px;
      padding: 10px 13px;
      border-radius: 10px;
      border: 1px solid var(--line);
      background: var(--page);
      color: var(--ink);
      font-size: 16px;
      margin-bottom: 14px;
      transition: border-color 0.14s ease, background 0.14s ease;
    }
    input[type="password"]:focus {
      border-color: var(--focus);
      background: var(--paper);
      outline: none;
      box-shadow: 0 0 0 3px var(--accent-bg);
    }
    input[type="password"]::placeholder {
      color: var(--faint);
    }
    .alert-error {
      margin: 0 0 14px;
      padding: 10px 12px;
      border-radius: 10px;
      background: var(--error-bg);
      border: 1px solid var(--error-line);
      color: var(--error);
      font-size: 13.5px;
      font-weight: 500;
      line-height: 1.45;
    }

    /* 404 centered */
    .notfound-shell {
      width: min(420px, 100%);
      text-align: center;
    }
    .status-code {
      display: inline-block;
      margin-bottom: 12px;
      padding: 3px 9px;
      border-radius: 999px;
      background: var(--tint);
      color: var(--muted);
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
    }
    .notfound-actions {
      margin-top: 20px;
    }

    @media (max-width: 480px) {
      .container { padding: 20px 16px 44px; }
      .header-inner { padding: 10px 16px; }
      .hero { padding: 26px 20px 22px; }
      .section { padding: 16px 20px; }
      details.history summary { padding: 14px 20px; }
      .history-item { padding: 12px 20px; }
      .stats { grid-template-columns: 1fr; }
      .stat {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 11px 20px;
      }
      .stat + .stat {
        border-left: 0;
        border-top: 1px solid var(--line-subtle);
      }
      .stat-label { margin-bottom: 0; }
    }
  </style>
</head>
<body${bodyClass}>
  ${body}
  <script>
    (() => {
      const now = new Date();
      const sameDay = (a, b) =>
        a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate();
      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
      const dateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      const yearFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      for (const el of document.querySelectorAll('[data-iso]')) {
        const d = new Date(el.dataset.iso);
        if (Number.isNaN(d.getTime())) continue;
        el.title = d.toLocaleString();
        if (sameDay(d, now)) {
          el.textContent = 'Today, ' + timeFmt.format(d);
        } else if (sameDay(d, yesterday)) {
          el.textContent = 'Yesterday, ' + timeFmt.format(d);
        } else if (d.getFullYear() === now.getFullYear()) {
          el.textContent = dateFmt.format(d);
        } else {
          el.textContent = yearFmt.format(d);
        }
      }
    })();
  </script>
</body>
</html>`,
    { status, headers: HTML_SECURITY_HEADERS },
  );
}

export function renderDirectoryPage(
  siteTitle: string,
  apps: AppDirectoryEntry[],
  hasPassword: boolean,
): Response {
  const countBadge =
    apps.length > 0
      ? `<span class="count-pill">${apps.length} ${apps.length === 1 ? 'app' : 'apps'}</span>`
      : '';

  const content =
    apps.length === 0
      ? `<div class="card empty-card">
          <div class="empty-badge">${ICON_EMPTY_APPS}</div>
          <h2>No builds published yet</h2>
          <p>Publish your first signed iOS build from your Mac and it will appear here ready for over-the-air install.</p>
          <div class="cmd-box">ota publish --app my-app</div>
        </div>`
      : `<div class="card app-list">${apps
          .map((entry) => {
            const buildWord = entry.buildCount === 1 ? '1 build' : `${entry.buildCount} builds`;
            const notesPreview = entry.latest.notes
              ? `<div class="app-row-notes">${esc(entry.latest.notes.split(/\r?\n/, 1)[0])}</div>`
              : '';
            return `<a class="app-row" href="/${esc(entry.app)}">
              ${renderBadge(entry.latest.title, entry.app, entry.latest.iconUrl, 'sm')}
              <div class="app-row-info">
                <div class="app-row-head">
                  <span class="app-row-title">${esc(entry.latest.title)}</span>
                  <span class="ver-pill">v${esc(entry.latest.version)}</span>
                </div>
                <div class="app-row-meta">
                  Build ${esc(entry.latest.build)} · ${formatBytes(entry.latest.bytes)} · <time data-iso="${esc(entry.latest.uploadedAt)}">${esc(entry.latest.uploadedAt)}</time>${entry.buildCount > 1 ? ` · ${buildWord}` : ''}
                </div>
                ${notesPreview}
              </div>
              ${ICON_CHEVRON_RIGHT}
            </a>`;
          })
          .join('')}</div>`;

  return layout({
    title: siteTitle,
    siteTitle,
    body: `${renderHeader(siteTitle, hasPassword)}
    <main class="container">
      <div class="page-head">
        <div class="page-title-row">
          <h1>Apps</h1>
          ${countBadge}
        </div>
        <p class="sub">Open an app in Safari on your registered iPhone or iPad to install over the air.</p>
      </div>
      ${content}
    </main>`,
  });
}

export function renderAppPage(
  siteTitle: string,
  slug: string,
  data: AppLatestResponse,
  hasPassword: boolean,
): Response {
  const header = renderHeader(siteTitle, hasPassword);
  const backLink = `<a class="back-link" href="/">${ICON_ARROW_LEFT}<span>All apps</span></a>`;

  if (!data.build || !data.installUrl) {
    return layout({
      title: `${slug} · ${siteTitle}`,
      siteTitle,
      body: `${header}
      <main class="container container-narrow">
        ${backLink}
        <div class="card empty-card">
          ${renderBadge(slug, slug, undefined, 'lg')}
          <h2>${esc(slug)}</h2>
          <p>No iOS builds have been published for <code>${esc(slug)}</code> yet.</p>
          <div class="cmd-box">ota publish --app ${esc(slug)}</div>
        </div>
      </main>`,
    });
  }

  const b = data.build;
  const previousBuilds = data.recentBuilds.slice(1);
  const historyHtml =
    previousBuilds.length > 0
      ? `<details class="history">
          <summary>
            <span class="summary-left">
              <span>Previous builds</span>
              <span class="count-pill">${previousBuilds.length}</span>
            </span>
            ${ICON_CHEVRON_RIGHT}
          </summary>
          <div class="history-list">
            ${previousBuilds
              .map((prev) => {
                const prevNote = prev.notes
                  ? `<div class="history-notes">${esc(prev.notes.split(/\r?\n/, 1)[0])}</div>`
                  : '';
                return `<div class="history-item">
                  <div class="history-meta">
                    <div class="history-ver">v${esc(prev.version)} <span style="color:var(--muted);font-weight:500">(${esc(prev.build)})</span></div>
                    <div class="history-sub">${formatBytes(prev.bytes)} · <time data-iso="${esc(prev.uploadedAt)}">${esc(prev.uploadedAt)}</time></div>
                    ${prevNote}
                  </div>
                  <a class="btn-secondary" href="${esc(prev.installUrl)}">Install</a>
                </div>`;
              })
              .join('')}
          </div>
        </details>`
      : '';

  const notesHtml = b.notes
    ? `<section class="section">
        <h2 class="section-label">Release notes</h2>
        <p class="notes-body">${esc(b.notes)}</p>
      </section>`
    : '';

  return layout({
    title: `Install ${b.title} · ${siteTitle}`,
    siteTitle,
    body: `${header}
    <main class="container container-narrow">
      ${backLink}
      <article class="card">
        <div class="hero">
          ${renderBadge(b.title, slug, b.iconUrl, 'lg')}
          <h1>${esc(b.title)}</h1>
          <div class="bundle-id">${esc(b.bundleId)}</div>
          <a class="btn" href="${esc(data.installUrl)}">${ICON_DOWNLOAD}<span>Install ${esc(b.title)} ${esc(b.version)}</span></a>
        </div>
        <div class="stats">
          <div class="stat">
            <div class="stat-label">Version</div>
            <div class="stat-value">v${esc(b.version)} (${esc(b.build)})</div>
          </div>
          <div class="stat">
            <div class="stat-label">Size</div>
            <div class="stat-value">${formatBytes(b.bytes)}</div>
          </div>
          <div class="stat">
            <div class="stat-label">Uploaded</div>
            <div class="stat-value"><time data-iso="${esc(b.uploadedAt)}">${esc(b.uploadedAt)}</time></div>
          </div>
        </div>
        ${notesHtml}
        ${historyHtml}
      </article>
      <p class="tip">
        ${ICON_INFO}
        <span>Open in Safari on a device registered to your Apple Developer account with Developer Mode enabled. After tapping Install, return to your Home Screen to watch it download.</span>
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
  });
}

export function renderLoginPage(
  siteTitle: string,
  nextPath: string,
  error = '',
  status = 200,
): Response {
  return layout({
    title: `Sign in · ${siteTitle}`,
    siteTitle,
    status,
    centered: true,
    body: `<main class="login-shell">
      <div class="login-brand">
        <img class="brand-mark" src="/favicon.svg" alt="" width="28" height="28" />
        <span>${esc(siteTitle)}</span>
      </div>
      <h1>Sign in</h1>
      <p class="sub">Enter the install password to view and install builds.</p>
      <div class="card login-card">
        ${error ? `<p class="alert-error" role="alert">${esc(error)}</p>` : ''}
        <form method="POST" action="/login">
          <input type="hidden" name="next" value="${esc(nextPath)}" />
          <label for="password">Password</label>
          <input id="password" type="password" name="password" placeholder="Enter password" autocomplete="current-password" required autofocus />
          <button class="btn" type="submit"><span>Unlock</span>${ICON_ARROW_RIGHT}</button>
        </form>
      </div>
    </main>`,
  });
}

export function renderNotFoundPage(siteTitle: string, message = 'Page not found.'): Response {
  return layout({
    title: `Not found · ${siteTitle}`,
    siteTitle,
    status: 404,
    centered: true,
    body: `<main class="notfound-shell">
      <div class="card empty-card">
        <span class="status-code">404</span>
        <h2>Not found</h2>
        <p>${esc(message)}</p>
        <div class="notfound-actions">
          <a class="btn-secondary" href="/">${ICON_ARROW_LEFT}<span>Back to all apps</span></a>
        </div>
      </div>
    </main>`,
  });
}
