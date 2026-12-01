import { openSync, readSync, closeSync, statSync, readFileSync } from 'node:fs';
import type {
  AppDirectoryEntry,
  AppLatestResponse,
  BuildInfo,
  CompleteUploadRequest,
  CompleteUploadResponse,
  InitUploadResponse,
  UploadPartResult,
} from '../shared/types.js';

export const DEFAULT_MULTIPART_THRESHOLD_BYTES = 50 * 1024 * 1024; // 50 MB
export const DEFAULT_PART_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB (R2 min is 5 MB; Cloudflare body limit is 100 MB)

export interface OtaClientOptions {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
  multipartThresholdBytes?: number;
  partSizeBytes?: number;
}

export interface PublishBuildOptions {
  slug: string;
  ipaPath: string;
  info: BuildInfo;
  iconBytes?: Buffer | null;
  onProgress?: (message: string) => void;
}

export class OtaClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly multipartThresholdBytes: number;
  private readonly partSizeBytes: number;

  constructor(options: OtaClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.multipartThresholdBytes = options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES;
    this.partSizeBytes = options.partSizeBytes ?? DEFAULT_PART_SIZE_BYTES;
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.token}`);
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Plain text error body
    }
    if (!response.ok) {
      const msg =
        parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string'
          ? parsed.error
          : text || response.statusText;
      throw new Error(`HTTP ${response.status} from ${path}: ${msg}`);
    }
    return parsed as T;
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
    await this.requestJson(`/api/publish/apps/${encodeURIComponent(slug)}/builds/${encodeURIComponent(buildId)}`, {
      method: 'DELETE',
    });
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
        await this.requestJson(
          `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/ipa`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: data,
          },
        );
      }

      if (iconBytes && iconBytes.byteLength > 0) {
        await this.requestJson(
          `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/icon`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'image/png' },
            body: new Uint8Array(iconBytes),
          },
        );
      }

      const completeBody: CompleteUploadRequest = {
        ...info,
        ...(uploadId ? { uploadId, parts } : {}),
      };

      return await this.requestJson<CompleteUploadResponse>(
        `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(completeBody),
        },
      );
    } catch (err) {
      // Best-effort abort/cleanup so partial uploads don't linger
      const query = uploadId ? `?uploadId=${encodeURIComponent(uploadId)}` : '';
      try {
        await this.requestJson(
          `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}${query}`,
          { method: 'DELETE' },
        );
      } catch {
        // Ignore cleanup failure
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
          if (n === 0) break;
          bytesRead += n;
        }
        const chunk = bytesRead === length ? buf : buf.subarray(0, bytesRead);
        onProgress?.(`Uploading part ${partNumber}/${totalParts}…`);

        const result = await this.requestJson<UploadPartResult>(
          `/api/publish/apps/${encodeURIComponent(slug)}/uploads/${encodeURIComponent(buildId)}/parts/${partNumber}?uploadId=${encodeURIComponent(uploadId)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: new Uint8Array(chunk),
          },
        );
        parts.push(result);
      }
    } finally {
      closeSync(fd);
    }

    return parts;
  }
}
