import { type S3Client } from "@aws-sdk/client-s3";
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
/** Versioned, conditional S3. No object removal or unconditional put operation. */
export declare class S3Objects implements Objects {
    #private;
    constructor(client: S3Client, bucket: string);
    create(id: string, data: Buffer): Promise<Pin>;
    read(id: string, pin: Pin, size: number, span?: Span): Promise<Buffer>;
}
