import type { Env } from '../src/worker/crypto.js';

interface StoredObj {
  body: Uint8Array;
  contentType?: string;
}

export class MemoryR2Bucket {
  readonly objects = new Map<string, StoredObj>();
  private readonly multiparts = new Map<
    string,
    { key: string; parts: Map<number, { bytes: Uint8Array; etag: string }>; contentType?: string }
  >();
  private uploadSeq = 0;

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: R2PutOptions,
  ): Promise<R2Object> {
    if (value instanceof ReadableStream) {
      throw new Error('R2 put requires a known-length body (FixedLengthStream or ArrayBuffer/Uint8Array).');
    }
    const bytes = await toBytes(value);
    const ct =
      options?.httpMetadata && !(options.httpMetadata instanceof Headers)
        ? options.httpMetadata.contentType
        : undefined;
    this.objects.set(key, { body: bytes, contentType: ct });
    return makeR2Object(key, bytes.byteLength);
  }

  async head(key: string): Promise<R2Object | null> {
    const obj = this.objects.get(key);
    return obj ? makeR2Object(key, obj.body.byteLength) : null;
  }

  async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null> {
    const obj = this.objects.get(key);
    if (!obj) return null;

    let slice = new Uint8Array(obj.body);
    const r = options?.range;
    if (r && !(r instanceof Headers)) {
      if ('offset' in r && typeof r.offset === 'number') {
        const start = r.offset;
        const end = typeof r.length === 'number' ? start + r.length : slice.byteLength;
        slice = slice.slice(start, end);
      } else if ('suffix' in r && typeof r.suffix === 'number') {
        slice = slice.slice(Math.max(0, slice.byteLength - r.suffix));
      }
    }

    return {
      ...makeR2Object(key, obj.body.byteLength),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      }),
      bodyUsed: false,
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      text: async () => new TextDecoder().decode(slice),
      json: async <T>() => JSON.parse(new TextDecoder().decode(slice)) as T,
      blob: async () => new Blob([slice]),
      bytes: async () => slice,
    } as unknown as R2ObjectBody;
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    if (list.length > 1000) {
      throw new Error(`R2 delete accepts at most 1000 keys per call (got ${list.length}).`);
    }
    for (const k of list) {
      this.objects.delete(k);
    }
  }

  async list(options?: R2ListOptions): Promise<R2Objects> {
    const prefix = options?.prefix ?? '';
    const limit = options?.limit ?? 1000;
    const allKeys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const startIndex = options?.cursor ? Number.parseInt(options.cursor, 10) : 0;
    const slice = allKeys.slice(startIndex, startIndex + limit);
    const truncated = startIndex + limit < allKeys.length;
    return {
      objects: slice.map((k) => makeR2Object(k, this.objects.get(k)!.body.byteLength)),
      truncated,
      cursor: truncated ? String(startIndex + limit) : undefined,
      delimitedPrefixes: [],
    } as unknown as R2Objects;
  }

  async createMultipartUpload(key: string, options?: R2MultipartOptions): Promise<R2MultipartUpload> {
    const uploadId = `mp-${++this.uploadSeq}`;
    const ct =
      options?.httpMetadata && !(options.httpMetadata instanceof Headers)
        ? options.httpMetadata.contentType
        : undefined;
    this.multiparts.set(uploadId, { key, parts: new Map(), contentType: ct });
    return this.resumeMultipartUpload(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUpload {
    const bucket = this;
    return {
      key,
      uploadId,
      async uploadPart(
        partNumber: number,
        value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
      ) {
        if (value instanceof ReadableStream) {
          throw new Error('R2 uploadPart requires a known-length body.');
        }
        const state = bucket.multiparts.get(uploadId);
        if (!state || state.key !== key) throw new Error('Multipart upload not found');
        const bytes = await toBytes(value);
        const etag = `etag-${partNumber}-${bytes.byteLength}`;
        state.parts.set(partNumber, { bytes, etag });
        return { partNumber, etag };
      },
      async complete(uploadedParts: R2UploadedPart[]) {
        const state = bucket.multiparts.get(uploadId);
        if (!state || state.key !== key) throw new Error('Multipart upload not found');
        const sorted = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (const p of sorted) {
          const part = state.parts.get(p.partNumber);
          if (!part) throw new Error(`Missing part ${p.partNumber}`);
          if (part.etag !== p.etag) throw new Error(`ETag mismatch for part ${p.partNumber}`);
          chunks.push(part.bytes);
          total += part.bytes.byteLength;
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        bucket.objects.set(key, { body: merged, contentType: state.contentType });
        bucket.multiparts.delete(uploadId);
        return makeR2Object(key, merged.byteLength);
      },
      async abort() {
        bucket.multiparts.delete(uploadId);
      },
    } as unknown as R2MultipartUpload;
  }
}

function makeR2Object(key: string, size: number): R2Object {
  return {
    key,
    version: '1',
    size,
    etag: `etag-${size}`,
    httpEtag: `"etag-${size}"`,
    checksums: { toJSON: () => ({}) },
    uploaded: new Date(),
    storageClass: 'Standard',
    writeHttpMetadata: () => {},
  } as unknown as R2Object;
}

async function toBytes(value: unknown): Promise<Uint8Array> {
  if (value === null || value === undefined) return new Uint8Array(0);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  throw new Error('Unsupported body type');
}

export function createTestEnv(overrides: Partial<Env> = {}): { env: Env; bucket: MemoryR2Bucket } {
  const bucket = new MemoryR2Bucket();
  const env: Env = {
    APP_BUILDS: bucket as unknown as R2Bucket,
    OTA_PUBLISH_TOKEN: 'test-publish-token-secret',
    ...overrides,
  };
  return { env, bucket };
}
