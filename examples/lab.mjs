import { readFileSync } from "node:fs";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Pool } from "pg";

const read = (name) =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url)));
export const profile = read("season");
export const season = read("items");
season[3].notes = "Archived training notes. ".repeat(3000);
export const registration = season[3].key;

// Synthetic exercise only. Never inherit AWS credentials or a deployed database.
export function connections() {
  const pgURL = new URL(process.env.PLACEMENT_TEST_PG);
  const s3URL = new URL(process.env.PLACEMENT_TEST_S3);
  if (
    ![pgURL, s3URL].every(
      (url) => url.hostname === "127.0.0.1" && url.port && !url.search && !url.hash,
    ) ||
    pgURL.protocol !== "postgres:" ||
    pgURL.pathname !== "/placement" ||
    s3URL.protocol !== "http:" ||
    s3URL.username ||
    s3URL.password ||
    s3URL.pathname !== "/"
  )
    throw new Error("Use the disposable loopback lab described in docs/playbooks.md");
  const pool = new Pool({ connectionString: pgURL.href, max: 8 });
  const client = new S3Client({
    region: "us-east-1",
    endpoint: s3URL.href,
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  return { pool, client };
}

export async function lab() {
  const { pool, client } = connections();
  const bucket = process.env.PLACEMENT_TEST_BUCKET ?? "fjell-lab-placement";
  if (!/^fjell-lab-[a-z0-9-]{1,45}$/.test(bucket)) throw new Error("Use a disposable lab bucket");
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch (err) {
    if (err.$metadata?.httpStatusCode !== 404) throw err;
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    await client.send(
      new PutBucketVersioningCommand({
        Bucket: bucket,
        VersioningConfiguration: { Status: "Enabled" },
      }),
    );
  }
  return {
    pool,
    client,
    bucket,
    async close() {
      client.destroy();
      await pool.end();
    },
  };
}
