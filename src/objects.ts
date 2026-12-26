import {
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { check, MAX_ARCHIVE_BYTES, PlacementError } from "./format.js";

export interface Pin {
  readonly version: string;
  readonly etag: string;
}
export interface Span {
  readonly start: number;
  readonly length: number;
}
export interface Objects {
  /** Never overwrite an existing key. If occupied, return its current pin.
   * The caller checks the exact bytes before accepting any pin. */
  create(id: string, data: Buffer): Promise<Pin>;
  read(id: string, pin: Pin, size: number, span?: Span): Promise<Buffer>;
}

function pinned(response: { ETag?: string | undefined; VersionId?: string | undefined }): Pin {
  const { VersionId: version, ETag: etag } = response;
  check(version && version !== "null" && etag, "UNSUPPORTED");
  return { version, etag };
}

async function protectedIO<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (e) {
    if (e instanceof PlacementError) throw e;
    throw new PlacementError("UNAVAILABLE");
  }
}

/** Versioned, conditional S3. No object removal or unconditional put operation. */
export class S3Objects implements Objects {
  readonly #client: S3Client;
  readonly #bucket: string;
  constructor(client: S3Client, bucket: string) {
    this.#client = client;
    this.#bucket = bucket;
  }

  #location(id: string) {
    check(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id));
    return { Bucket: this.#bucket, Key: `fjell/placement/v1/${id}` };
  }

  async create(id: string, data: Buffer): Promise<Pin> {
    const location = this.#location(id);
    check(data.length > 0 && data.length <= MAX_ARCHIVE_BYTES, "LIMIT");
    return protectedIO(async () => {
      const config = await this.#client.send(
        new GetBucketVersioningCommand({ Bucket: this.#bucket }),
      );
      check(config.Status === "Enabled", "UNSUPPORTED");
      try {
        return pinned(
          await this.#client.send(
            new PutObjectCommand({
              ...location,
              Body: data,
              IfNoneMatch: "*",
              ContentType: "application/octet-stream",
            }),
          ),
        );
      } catch (err) {
        if ((err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 412)
          throw err;
        return pinned(await this.#client.send(new HeadObjectCommand(location)));
      }
    });
  }

  async read(id: string, pin: Pin, size: number, span?: Span): Promise<Buffer> {
    const location = this.#location(id);
    const { start, length } = span ?? { start: 0, length: size };
    check(
      Number.isSafeInteger(size) &&
        size > 0 &&
        size <= MAX_ARCHIVE_BYTES &&
        Number.isSafeInteger(start) &&
        start >= 0 &&
        Number.isSafeInteger(length) &&
        length > 0 &&
        start + length <= size,
      "LIMIT",
    );
    check(pin.version && pin.version !== "null" && pin.etag, "UNSUPPORTED");
    return protectedIO(async () => {
      const interval = `${start}-${start + length - 1}`;
      const response = await this.#client.send(
        new GetObjectCommand({
          ...location,
          VersionId: pin.version,
          IfMatch: pin.etag,
          ...(span ? { Range: `bytes=${interval}` } : {}),
        }),
      );
      const stream = response.Body;
      check(stream);
      try {
        check(
          response.VersionId === pin.version &&
            response.ETag === pin.etag &&
            response.ContentLength === length,
        );
        check(
          span
            ? response.$metadata.httpStatusCode === 206 &&
                response.ContentRange === `bytes ${interval}/${size}`
            : response.$metadata.httpStatusCode === 200,
        );
        const data = Buffer.alloc(length);
        let offset = 0;
        for await (const chunk of stream as AsyncIterable<Uint8Array>) {
          check(offset + chunk.length <= length);
          data.set(chunk, offset);
          offset += chunk.length;
        }
        check(offset === length);
        return data;
      } finally {
        if ("destroy" in stream) stream.destroy();
      }
    });
  }
}
