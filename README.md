<img src="assets/icon.svg" width="64" height="64" alt="">

# ota

A lightweight, self-hosted **over-the-air (OTA) iOS app distributor** and **CLI** powered by a single **Cloudflare Worker** and **R2 bucket**.

Instead of setting up a separate domain, DNS record, bucket, and Worker for every personal iOS project, host one `ota` service (e.g. `https://ota.example.com`) and publish any number of apps to clean URLs:

- `https://ota.example.com/` — directory of all published apps
- `https://ota.example.com/my-app` — install page for `my-app`
- `https://ota.example.com/another_app` — install page for `another_app`

> **Inspiration & Reference:** This project is based on the signed-link OTA installation workflow described in [**Build an iPhone App on Your iPhone, Then Install It Over the Air**](https://jfdi.bot/blog/build-iphone-app-on-iphone-install-over-the-air) on `jfdi.bot`.

## How It Works

1. **Build & Publish (`ota publish`)**: Archives your iOS app with `xcodebuild` using development signing (`method: debugging`), extracts metadata and the app icon from the `.ipa`, and uploads it over HTTPS to your Worker's authenticated Publish API (automatically using R2 multipart chunking for IPAs ≥ 50 MB).
2. **Install on iPhone/iPad**: Open `https://ota.example.com/<app>` in Safari on a device registered to your Apple Developer account and tap **Install**.
3. **Signed Links Outside Safari**: iOS fetches `manifest.plist` and `app.ipa` outside Safari without cookies. The Worker signs every manifest URL (1-hour TTL) and `.ipa` URL (10-minute TTL) with HMAC-SHA256, so optional web password protection (`OTA_PASSWORD`) works seamlessly alongside `itms-services://`.
4. **Atomic Visibility & Auto-Pruning**: `build.json` is written last so partial uploads are never offered, and only the newest `KEEP_BUILDS` (default `5`) builds per app are retained in R2.

## Prerequisites

- An [Apple Developer account](https://developer.apple.com/) with your iPhone/iPad UDIDs registered (and **Developer Mode** enabled on the device under *Settings → Privacy & Security → Developer Mode*)
- A Mac with Xcode Command Line Tools (`xcodebuild`, `plutil`, `unzip`) for building/signing `.ipa`s
- A [Cloudflare account](https://dash.cloudflare.com/) with R2 enabled and a domain managed in Cloudflare DNS
- Node.js 20+

## 1. Deploy the OTA Server (One-Time Setup)

Clone this repository and install dependencies:

```sh
npm install
```

Create a single R2 bucket in Cloudflare:

```sh
npx wrangler r2 bucket create ota-app-builds
```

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
  "r2_buckets": [
    { "binding": "APP_BUILDS", "bucket_name": "ota-app-builds" }
  ],
  "vars": {
    "KEEP_BUILDS": "5",
    "SITE_TITLE": "OTA Builds"
  }
}
```

Set a strong publish token (required to upload builds):

```sh
openssl rand -hex 32
npx wrangler secret put OTA_PUBLISH_TOKEN
```

Optionally, require a password to open the web install pages (`/` and `/<app>`):

```sh
npx wrangler secret put OTA_PASSWORD
```

Optionally, set a dedicated HMAC signing secret (if omitted, signing keys are derived from `OTA_PUBLISH_TOKEN` and `OTA_PASSWORD`):

```sh
npx wrangler secret put OTA_SIGNING_SECRET
```

Deploy the Worker (Cloudflare automatically provisions the Custom Domain DNS record and HTTPS certificate):

```sh
npm run deploy
```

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

Or non-interactively:

```sh
ota login --url https://ota.example.com --token <your-publish-token> --team <YOUR_TEAM_ID>
```

You can inspect your resolved configuration anytime (tokens are masked):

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

Skip `xcodebuild` and upload an `.ipa` you already built (e.g., from Xcode Organizer, Fastlane, or CI):

```sh
ota publish --app my-app --ipa build/export/MyApp.ipa
```

### Manage apps & builds

```sh
ota apps                        # List all hosted apps and latest versions
ota status my-app               # Show details and install URL for an app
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

You can also publish from CI or any language without using the CLI. All `/api/publish/*` endpoints require `Authorization: Bearer <OTA_PUBLISH_TOKEN>`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/publish/apps` | List all apps and latest builds |
| `GET` | `/api/publish/apps/:slug/latest` | Get latest build and install URL for an app |
| `POST` | `/api/publish/apps/:slug/uploads` | Start upload (`{"multipart": false \| true}`) → `{ buildId, uploadId? }` |
| `PUT` | `/api/publish/apps/:slug/uploads/:buildId/ipa` | Upload `.ipa` in one streaming request (for files < 50 MB) |
| `PUT` | `/api/publish/apps/:slug/uploads/:buildId/parts/:partNumber?uploadId=...` | Upload a multipart chunk (≥ 5 MB each except last) → `{ partNumber, etag }` |
| `PUT` | `/api/publish/apps/:slug/uploads/:buildId/icon` | Optional PNG app icon (≤ 2 MB) |
| `POST` | `/api/publish/apps/:slug/uploads/:buildId/complete` | Complete upload & publish metadata (`bundleId`, `version`, `build`, `title`, optional `notes`, `uploadId`, `parts`) |
| `DELETE` | `/api/publish/apps/:slug/uploads/:buildId` | Abort/clean up an in-progress upload |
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
- **Expired install link**: Manifest links expire after 1 hour. Reload the page in Safari (the page also auto-reloads when you return to the tab) to get a fresh signed link.
