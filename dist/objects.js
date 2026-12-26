import { GetBucketVersioningCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, } from "@aws-sdk/client-s3";
import { check, MAX_ARCHIVE_BYTES, PlacementError } from "./format.js";
function pinned(response) {
    const { VersionId: version, ETag: etag } = response;
    check(version && version !== "null" && etag, "UNSUPPORTED");
    return { version, etag };
}
async function protectedIO(operation) {
    try {
        return await operation();
    }
    catch (e) {
        if (e instanceof PlacementError)
            throw e;
        throw new PlacementError("UNAVAILABLE");
    }
}
/** Versioned, conditional S3. No object removal or unconditional put operation. */
export class S3Objects {
    #client;
    #bucket;
    constructor(client, bucket) {
        this.#client = client;
        this.#bucket = bucket;
    }
    #location(id) {
        check(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id));
        return { Bucket: this.#bucket, Key: `fjell/placement/v1/${id}` };
    }
    async create(id, data) {
        const location = this.#location(id);
        check(data.length > 0 && data.length <= MAX_ARCHIVE_BYTES, "LIMIT");
        return protectedIO(async () => {
            const config = await this.#client.send(new GetBucketVersioningCommand({ Bucket: this.#bucket }));
            check(config.Status === "Enabled", "UNSUPPORTED");
            try {
                return pinned(await this.#client.send(new PutObjectCommand({
                    ...location,
                    Body: data,
                    IfNoneMatch: "*",
                    ContentType: "application/octet-stream",
                })));
            }
            catch (err) {
                if (err?.$metadata?.httpStatusCode !== 412)
                    throw err;
                return pinned(await this.#client.send(new HeadObjectCommand(location)));
            }
        });
    }
    async read(id, pin, size, span) {
        const location = this.#location(id);
        const { start, length } = span ?? { start: 0, length: size };
        check(Number.isSafeInteger(size) &&
            size > 0 &&
            size <= MAX_ARCHIVE_BYTES &&
            Number.isSafeInteger(start) &&
            start >= 0 &&
            Number.isSafeInteger(length) &&
            length > 0 &&
            start + length <= size, "LIMIT");
        check(pin.version && pin.version !== "null" && pin.etag, "UNSUPPORTED");
        return protectedIO(async () => {
            const interval = `${start}-${start + length - 1}`;
            const response = await this.#client.send(new GetObjectCommand({
                ...location,
                VersionId: pin.version,
                IfMatch: pin.etag,
                ...(span ? { Range: `bytes=${interval}` } : {}),
            }));
            const stream = response.Body;
            check(stream);
            try {
                check(response.VersionId === pin.version &&
                    response.ETag === pin.etag &&
                    response.ContentLength === length);
                check(span
                    ? response.$metadata.httpStatusCode === 206 &&
                        response.ContentRange === `bytes ${interval}/${size}`
                    : response.$metadata.httpStatusCode === 200);
                const data = Buffer.alloc(length);
                let offset = 0;
                for await (const chunk of stream) {
                    check(offset + chunk.length <= length);
                    data.set(chunk, offset);
                    offset += chunk.length;
                }
                check(offset === length);
                return data;
            }
            finally {
                if ("destroy" in stream)
                    stream.destroy();
            }
        });
    }
}
