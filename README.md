<img src="assets/icon.svg" width="64" height="64" alt="">

# ota

A lightweight, self-hosted **over-the-air (OTA) iOS app distributor** and **CLI** powered by a single **Cloudflare Worker** and **R2 bucket**.

Instead of setting up a separate domain, DNS record, bucket, and Worker for every personal iOS project, host one `ota` service (e.g. `https://ota.example.com`) and publish any number of apps to clean URLs:

- `https://ota.example.com/` — directory of all published apps
- `https://ota.example.com/my-app` — install page for `my-app`
- `https://ota.example.com/another_app` — install page for `another_app`

> **Inspiration & Reference:** This project is based on the signed-link OTA installation workflow described in [**Build an iPhone App on Your iPhone, Then Install It Over the Air**](https://jfdi.bot/blog/build-iphone-app-on-iphone-install-over-the-air) on `jfdi.bot`.

## How It Works

1. **Build & Publish (`ota publish`)**: Archives your iOS app with `xcodebuild` using development signing (`method: debugging`, Xcode 15.3+), extracts metadata and the app icon from the `.ipa`, and uploads it over HTTPS to your Worker's authenticated Publish API (automatically switching to 16 MB R2 multipart chunks for IPAs ≥ 25 MB).
2. **Install on iPhone/iPad**: Open `https://ota.example.com/<app>` in Safari on a device registered to your Apple Developer account and tap **Install**.
3. **Signed Links Outside Safari**: iOS fetches `manifest.plist` and `app.ipa` outside Safari without cookies. The Worker signs every manifest, `.ipa`, and icon URL with HMAC-SHA256 (1-hour TTL, with HTTP `Range` / `206` support for resumable `.ipa` downloads), so optional web password protection (`OTA_PASSWORD`) works seamlessly alongside `itms-services://`.
4. **Atomic Visibility & Auto-Pruning**: `build.json` is written last so partial uploads are never offered. Published builds are immutable, and only the newest `KEEP_BUILDS` (default `5`) builds per app are retained in R2.

## Prerequisites

- An [Apple Developer account](https://developer.apple.com/) with your iPhone/iPad UDIDs registered (and **Developer Mode** enabled on the device under *Settings → Privacy & Security → Developer Mode*)
- A Mac with Xcode 15.3+ Command Line Tools (`xcodebuild`, `plutil`, `unzip`) for building/signing `.ipa`s and running `ota publish`
- A [Cloudflare account](https://dash.cloudflare.com/) with R2 enabled and a domain managed in Cloudflare DNS
- Node.js 22.12+ (required by Wrangler)

## 1. Deploy the OTA Server (One-Time Setup)

Clone this repository and install dependencies:

```sh
npm install
```

Create a single R2 bucket in Cloudflare:

```sh
npx wrangler r2 bucket create ota-app-builds
```

> **Tip:** Consider adding an R2 object lifecycle rule on your bucket to abort incomplete multipart uploads after 1 day (Cloudflare Dashboard → R2 → Bucket → Settings → Object lifecycle rules).

Copy the example Wrangler config and edit it with your own domain and bucket name (`wrangler.jsonc` is gitignored so your personal config stays private):

```sh
cp wrangler.example.jsonc wrangler.jsonc
```

Edit `wrangler.jsonc`:

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "ota",
  "main": "src/worker/index.ts",
  "compatibility_date": "2026-09-21",
  "workers_dev": false,
  "routes": [
    { "pattern": "ota.example.com", "custom_domain": true }
  ],
  "assets": {
    "directory": "./public",
    "binding": "ASSETS"
  },
  "r2_buckets": [
    { "binding": "APP_BUILDS", "bucket_name": "ota-app-builds" }
  ],
  "vars": {
    "KEEP_BUILDS": "5",
    "SITE_TITLE": "OTA Builds"
  }
}
```

Deploy the Worker (Cloudflare automatically provisions the Custom Domain DNS record and HTTPS certificate; the Publish API stays closed until `OTA_PUBLISH_TOKEN` is set):

```sh
npm run deploy
```

Set a strong publish token (required to upload builds and sign download links):

```sh
openssl rand -hex 32
npx wrangler secret put OTA_PUBLISH_TOKEN
```

Optionally, require a password to open the web install pages (`/` and `/<app>`). Without `OTA_PASSWORD`, `/` and `/api/apps` list your hosted apps and bundle IDs publicly (though `.ipa`s remain restricted to registered UDIDs):

```sh
npx wrangler secret put OTA_PASSWORD
```

> **Security note:** Use a strong, high-entropy `OTA_PASSWORD` and consider adding a Cloudflare WAF rate-limit rule on `POST /login` to block password brute-force attempts.

Optional environment variables/secrets:
- `OTA_SIGNING_SECRET` — dedicated secret for HMAC-signing download links and sessions (if omitted, keys derive from `OTA_PUBLISH_TOKEN` + `OTA_PASSWORD`; rotating any of these invalidates existing links and sessions).
- `PUBLIC_ORIGIN` — explicit public origin (e.g. `https://ota.example.com`) if the Worker sits behind a proxy whose request URL differs from the public URL.

## 2. Install & Configure the `ota` CLI

Build the CLI and link it globally on your Mac:

```sh
npm run build
npm link
```

Save your server URL, publish token, and default 10-character Apple Development Team ID once in `~/.config/ota/config.json` (mode `0600`):

```sh
ota login
```

For non-interactive setup, prefer environment variables over `--token` so the token stays out of shell history:

```sh
OTA_URL=https://ota.example.com OTA_TOKEN=... ota login --team <YOUR_TEAM_ID>
```

Inspect your resolved configuration anytime (tokens are masked):

```sh
ota config
```

## 3. Publish Any iOS App

### Zero-config publish

Run from any iOS project directory (auto-detects `.xcworkspace`/`.xcodeproj` in `.` or `./ios/` and its buildable scheme):

```sh
ota publish --app my-app
```

### With a project `ota.json` (recommended)

Create a small, secret-free `ota.json` in your app repository:

```sh
ota init --app my-app
```

Example `ota.json`:

```json
{
  "app": "my-app",
  "project": "MyApp.xcodeproj",
  "scheme": "MyApp",
  "configuration": "Release"
}
```

Then publish anytime with a single command (or wire it to an npm/Makefile script):

```sh
ota publish
ota publish --notes "Fixed crash on launch"
```

### Upload a pre-built `.ipa`

Skip `xcodebuild` and upload an `.ipa` you already built (on macOS, where `plutil` is available; on Linux CI, use the HTTP API below):

```sh
ota publish --app my-app --ipa build/export/MyApp.ipa
```

### Manage apps & builds

```sh
ota apps                        # List all hosted apps and latest versions
ota status my-app               # Show details and install page URL for an app
ota delete my-app <buildId>     # Delete a single build
ota delete my-app               # Delete all builds for an app
```

### Configuration precedence

1. CLI flags (`--url`, `--token`, `--team`, `--app`, `--project`, `--workspace`, `--scheme`, etc.)
2. Environment variables (`OTA_URL`, `OTA_TOKEN`, `DEVELOPMENT_TEAM`)
3. Project `./ota.json`
4. User `~/.config/ota/config.json` (or `OTA_CONFIG_PATH`)
5. For `DEVELOPMENT_TEAM`: falls back to `Config/Local.xcconfig` or `ios/Config/Local.xcconfig` if present

## Publish HTTP API

You can also publish from CI (including Linux runners) or any language without installing the CLI. All `/api/publish/*` endpoints require `Authorization: Bearer <OTA_PUBLISH_TOKEN>` over HTTPS.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/publish/apps` | List all apps and latest builds |
| `GET` | `/api/publish/apps/:slug/latest` | Get latest build and install URL for an app |
| `POST` | `/api/publish/apps/:slug/uploads` | Start upload (`{"multipart": false \| true}`) → `{ buildId, uploadId? }` |
| `PUT` | `/api/publish/apps/:slug/uploads/:buildId/ipa` | Upload `.ipa` in one request (send `Content-Length`; < 95 MB) |
| `PUT` | `/api/publish/apps/:slug/uploads/:buildId/parts/:partNumber?uploadId=...` | Upload a multipart chunk (send `Content-Length`; ≥ 5 MB each except last) → `{ partNumber, etag }` |
| `PUT` | `/api/publish/apps/:slug/uploads/:buildId/icon` | Optional PNG app icon (≤ 2 MB, PNG magic bytes validated) |
| `POST` | `/api/publish/apps/:slug/uploads/:buildId/complete` | Complete upload & publish metadata (`bundleId`, `version`, `build`, `title`, optional `notes`, `uploadId`, `parts`) |
| `DELETE` | `/api/publish/apps/:slug/uploads/:buildId` | Abort/clean up an unpublished upload (`409` if already published) |
| `DELETE` | `/api/publish/apps/:slug/builds/:buildId` | Delete a specific build |
| `DELETE` | `/api/publish/apps/:slug` | Delete an app and all its builds |

Minimal `curl` example for a small `.ipa`:

```sh
BUILD_ID=$(curl -sf -X POST \
  -H "Authorization: Bearer $OTA_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"multipart":false}' \
  "$OTA_URL/api/publish/apps/my-app/uploads" | jq -r .buildId)

curl -sf -X PUT \
  -H "Authorization: Bearer $OTA_TOKEN" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @MyApp.ipa \
  "$OTA_URL/api/publish/apps/my-app/uploads/$BUILD_ID/ipa"

curl -sf -X POST \
  -H "Authorization: Bearer $OTA_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"bundleId":"com.example.myapp","version":"1.0","build":"1","title":"My App"}' \
  "$OTA_URL/api/publish/apps/my-app/uploads/$BUILD_ID/complete"
```

## Local Development & Testing

```sh
cp .dev.vars.example .dev.vars
cp wrangler.example.jsonc wrangler.jsonc
npm run dev          # Starts local Cloudflare Worker on http://127.0.0.1:8787
npm run typecheck    # Typechecks Worker, CLI, and tests
npm test             # Runs the test suite
```

> Note: iOS cannot install over `itms-services://` from `http://127.0.0.1` — real device installs require HTTPS with a valid certificate (automatically provided by Cloudflare Custom Domains when deployed).

## Troubleshooting

- **"This provisioning profile cannot be installed on this device"**: Register the device UDID in Apple Developer → Certificates, Identifiers & Profiles → Devices, clear cached profiles under `~/Library/Developer/Xcode/UserData/Provisioning Profiles`, and re-run `ota publish`.
- **Developer Mode required**: On iOS 16+, enable *Settings → Privacy & Security → Developer Mode* and restart the device.
- **Expired install link**: Download links expire after 1 hour. Reload the page in Safari (the page also auto-reloads when returning to the tab after 60+ seconds) to get a fresh signed link.
- **Headless CI builds**: `xcodebuild -allowProvisioningUpdates` requires a signed-in Xcode account on the build Mac. For headless CI, build the `.ipa` with your signing setup and publish with `ota publish --ipa ...` (macOS) or the HTTP Publish API.
