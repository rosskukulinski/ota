import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import type {
  AppDirectoryEntry,
  AppLatestResponse,
  BuildInfo,
  CompleteUploadRequest,
  CompleteUploadResponse,
  InitUploadResponse,
  UploadPartResult,
} from '../shared/types.js';
import { validateServerUrl } from './config.js';

export const DEFAULT_MULTIPART_THRESHOLD_BYTES = 25 * 1024 * 1024; // 25 MB
export const DEFAULT_PART_SIZE_BYTES = 16 * 1024 * 1024; // 16 MB (R2 min is 5 MB; CF Workers cap is 100 MB)
const DEFAULT_JSON_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_RETRIES = 3;

export interface OtaClientOptions {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
  multipartThresholdBytes?: number;
  partSizeBytes?: number;
  maxRetries?: number;
}

export interface PublishBuildOptions {
  slug: string;
  ipaPath: string;
  info: BuildInfo;
  iconBytes?: Buffer | null;
  onProgress?: (message: string) => void;
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(`HTTP ${status} from ${path}: ${message}`);
  }
}

export class OtaClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly multipartThresholdBytes: number;
  private readonly partSizeBytes: number;
  private readonly maxRetries: number;

  constructor(options: OtaClientOptions) {
    this.baseUrl = validateServerUrl(options.url);
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.multipartThresholdBytes = options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES;
    this.partSizeBytes = options.partSizeBytes ?? DEFAULT_PART_SIZE_BYTES;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs = DEFAULT_JSON_TIMEOUT_MS,
  ): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.token}`);
    const signal = init.signal ?? AbortSignal.timeout(timeoutMs);

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
      signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Plain text or HTML error body
    }
    if (!response.ok) {
      const msg =
        parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string'
          ? parsed.error
          : text.slice(0, 240) || response.statusText;
      throw new HttpStatusError(response.status, path, msg);
    }
    return parsed as T;
  }

  private async withRetry<T>(operation: () => Promise<T>, label: string, onProgress?: (m: string) => void): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await operation();
      } catch (err) {
        lastError = err;
        // Do not retry 4xx client errors
        if (err instanceof HttpStatusError && err.status >= 400 && err.status < 500) {
          throw err;
        }
        if (attempt < this.maxRetries) {
          const delayMs = 500 * 2 ** (attempt - 1);
          onProgress?.(`${label} failed (attempt ${attempt}/${this.maxRetries}), retrying…`);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }
    throw lastError;
  }

  async listApps(): Promise<AppDirectoryEntry[]> {
    const res = await this.requestJson<{ apps: AppDirectoryEntry[] }>('/api/publish/apps');
    return res.apps;
  }

  async getAppStatus(slug: string): Promise<AppLatestResponse & { pageUrl: string }> {
    return this.requestJson<AppLatestResponse & { pageUrl: string }>(
      `/api/publish/apps/${encodeURIComponent(slug)}/latest`,
    );
  }

  async deleteBuild(slug: string, buildId: string): Promise<void> {
    await this.requestJson(
      `/api/publish/apps/${encodeURIComponent(slug)}/builds/${encodeURIComponent(buildId)}`,
      { method: 'DELETE' },
    );
  }

  async deleteApp(slug: string): Promise<{ deletedObjects: number }> {
    return this.requestJson<{ deletedObjects: number }>(
      `/api/publish/apps/${encodeURIComponent(slug)}`,
      { method: 'DELETE' },
    );
  }

  async publishBuild(options: PublishBuildOptions): Promise<CompleteUploadResponse> {
    const { slug, ipaPath, info, iconBytes, onProgress } = options;
    const size = statSync(ipaPath).size;
    if (size === 0) {
      throw new Error(`IPA file is empty: ${ipaPath}`);
    }
    const useMultipart = size >= this.multipartThresholdBytes;

    const init = await this.requestJson<InitUploadResponse>(
      `/api/publish/apps/${encodeURIComponent(slug)}/uploads`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ multipart: useMultipart }),
      },
    );

    const { buildId, uploadId } = init;
    let completeAttempted = false;

    try {
      let parts: UploadPartResult[] | undefined;

      if (useMultipart) {
        if (!uploadId) {
          throw new Error('Server did not return an uploadId for multipart upload.');
        }
        parts = await this.uploadMultipart(slug, buildId, uploadId, ipaPath, size, onProgress);
      } else {
        onProgress?.(`Uploading ${ipaPath}…`);
        const data = readFileSync(ipaPath);
        const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        await this.withRetry(
          () =>
            this.requestJson(
              `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/ipa`,
              {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'Content-Length': String(view.byteLength),
                },
                body: view,
              },
              DEFAULT_UPLOAD_TIMEOUT_MS,
            ),
          'IPA upload',
          onProgress,
        );
      }

      if (iconBytes && iconBytes.byteLength > 0) {
        try {
          const iconView = new Uint8Array(
            iconBytes.buffer,
            iconBytes.byteOffset,
            iconBytes.byteLength,
          );
          await this.requestJson(
            `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/icon`,
            {
              method: 'PUT',
              headers: {
                'Content-Type': 'image/png',
                'Content-Length': String(iconView.byteLength),
              },
              body: iconView,
            },
          );
        } catch (iconErr) {
          onProgress?.(
            `Warning: skipped app icon (${iconErr instanceof Error ? iconErr.message : String(iconErr)})`,
          );
        }
      }

      const completeBody: CompleteUploadRequest = {
        ...info,
        ...(uploadId ? { uploadId, parts } : {}),
      };

      // Once /complete is sent, do NOT abort on catch: the build may already be live.
      completeAttempted = true;
      return await this.requestJson<CompleteUploadResponse>(
        `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(completeBody),
        },
        DEFAULT_UPLOAD_TIMEOUT_MS,
      );
    } catch (err) {
      if (!completeAttempted) {
        const query = uploadId ? `?uploadId=${encodeURIComponent(uploadId)}` : '';
        try {
          await this.requestJson(
            `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}${query}`,
            { method: 'DELETE' },
          );
        } catch {
          // Ignore cleanup failure
        }
      }
      throw err;
    }
  }

  private async uploadMultipart(
    slug: string,
    buildId: string,
    uploadId: string,
    ipaPath: string,
    totalSize: number,
    onProgress?: (message: string) => void,
  ): Promise<UploadPartResult[]> {
    const totalParts = Math.ceil(totalSize / this.partSizeBytes);
    const parts: UploadPartResult[] = [];
    const fd = openSync(ipaPath, 'r');

    try {
      for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
        const offset = (partNumber - 1) * this.partSizeBytes;
        const length = Math.min(this.partSizeBytes, totalSize - offset);
        const buf = Buffer.allocUnsafe(length);
        let bytesRead = 0;
        while (bytesRead < length) {
          const n = readSync(fd, buf, bytesRead, length - bytesRead, offset + bytesRead);
          if (n === 0) {
            throw new Error(`Unexpected EOF while reading ${ipaPath} at offset ${offset + bytesRead}.`);
          }
          bytesRead += n;
        }
        const chunkView = new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
        onProgress?.(`Uploading part ${partNumber}/${totalParts}…`);

        const result = await this.withRetry(
          () =>
            this.requestJson<UploadPartResult>(
              `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/parts/${partNumber}?uploadId=${encodeURIComponent(uploadId)}`,
              {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'Content-Length': String(chunkView.byteLength),
                },
                body: chunkView,
              },
              DEFAULT_UPLOAD_TIMEOUT_MS,
            ),
          `Part ${partNumber}/${totalParts}`,
          onProgress,
        );
        parts.push(result);
      }
    } finally {
      closeSync(fd);
    }

    return parts;
  }
}
