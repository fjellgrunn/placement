import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { MAX_ARCHIVE_BYTES, MAX_ITEMS, PostgresPlacement, S3Objects } from "@fjell/placement";
import { transaction } from "../dist/db.js";
import { expand, Format, hash, slice, verified } from "../dist/format.js";
import { profile, registration, season } from "../examples/lab.mjs";

const format = new Format(profile, "fixture");
test("scope, schema, full typed key, scalar profile and canonical bytes", () => {
  const a = format.pack(season, 1);
  const b = format.pack([...season].reverse(), 1);
  assert.deepEqual(a, b);
  assert.notEqual(a.digest, format.pack(season, 2).digest);
  assert.notEqual(a.digest, new Format(profile, "elsewhere").pack(season, 1).digest);
  const row = a.rows.find((entry) => entry.address === format.address(registration));
  const full = row.segments[""];
  assert.deepEqual(format.decode(slice(a.body, full), full, registration), season[3]);
  const partial = row.segments.roster;
  const projection = format.decode(slice(a.body, partial), partial, registration, "roster");
  assert.deepEqual(projection.fields, { position: "Forward", shirt: 7 });
  assert.throws(() => format.pack([projection], 1), { code: "ITEM" });
  assert.throws(() => format.decode(slice(a.body, partial), partial, season[5].key, "roster"), {
    code: "CORRUPT",
  });
  assert.throws(() => format.decode(slice(a.body, partial), partial, registration, "unknown"), {
    code: "CORRUPT",
  });
  assert.throws(() => format.decode(slice(a.body, full), full, season[5].key), {
    name: "InvalidStorage",
  });
  assert.throws(() => format.address({ ...registration, pk: "0" }), { code: "KEY" });
  assert.throws(() => format.address({ ...registration, loc: [...registration.loc].reverse() }), {
    code: "KEY",
  });
  assert.throws(() => new Format(profile, "../foreign"), { name: "InvalidStorage" });
  assert.throws(() => format.pack([...season, season[3]], 1), { code: "DUPLICATE" });
  assert.throws(() => format.pack(season.slice(1), 1), { code: "MISSING" });
  const bad = structuredClone(season);
  bad[3].notes = "invalid\x00";
  assert.throws(() => format.pack(bad, 1), { code: "ITEM" });
  const tombstone = structuredClone(season[3]);
  tombstone.events.deleted.at = tombstone.events.updated.at;
  assert.throws(() => format.full(format.codec.pack(tombstone).body, registration), {
    code: "CORRUPT",
  });
});

test("bounded input, archive integrity and corrupt standby", () => {
  for (const rows of [null, [], new Array(MAX_ITEMS + 1)])
    assert.throws(() => format.pack(rows, 1), { code: "LIMIT" });
  for (const rev of [-1, 0, 1.2, 2147483648])
    assert.throws(() => format.pack(season, rev), { code: "LIMIT" });
  const excessive = structuredClone(profile);
  for (let n = 0; n < 33; n++) excessive.items.registration.views[`demo${n}`] = ["shirt"];
  assert.throws(() => new Format(excessive, "fixture"), { code: "LIMIT" });
  const large = Array.from({ length: 18 }, (_, index) => ({
    ...season[3],
    key: { ...registration, pk: index + 100 },
    notes: "x".repeat(1_000_000),
  }));
  assert.throws(() => format.pack([...season, ...large], 1), { code: "LIMIT" });
  const a = format.pack(season, 1);
  assert.throws(() => verified(a.body.subarray(1), a), { code: "CORRUPT" });
  assert.throws(() => verified(a.body, { ...a, digest: hash("wrong") }), { code: "CORRUPT" });
  assert.throws(() => expand(Buffer.from("damaged"), a), { code: "CORRUPT" });
  assert.throws(() => expand(gzipSync(Buffer.alloc(MAX_ARCHIVE_BYTES + 1)), a), {
    code: "CORRUPT",
  });
});

const version = "immutable-1",
  etag = '"etag"',
  pin = { version, etag },
  id = randomUUID();
const stub = (send) => new S3Objects({ send }, "lab");
const response = () => ({
  $metadata: { httpStatusCode: 206 },
  VersionId: version,
  ETag: etag,
  ContentLength: 3,
  ContentRange: "bytes 1-3/4",
  Body: Readable.from([Buffer.from("abc")]),
});
test("S3 refuses absent versioning, invalid ranges, unsupported receipts and non-conditional responses", async () => {
  const body = Buffer.from("abcd"),
    span = { start: 1, length: 3 };
  await assert.rejects(stub(() => ({})).create(id, body), { code: "UNSUPPORTED" });
  await assert.rejects(
    stub(() => ({ Status: "Enabled", VersionId: "null", ETag: etag })).create(id, body),
    { code: "UNSUPPORTED" },
  );
  await assert.rejects(stub(() => ({ Status: "Enabled", VersionId: version })).create(id, body), {
    code: "UNSUPPORTED",
  });
  await assert.rejects(stub(() => ({})).create("untrusted", body), { code: "CORRUPT" });
  for (const data of [Buffer.alloc(0), Buffer.alloc(MAX_ARCHIVE_BYTES + 1)]) {
    await assert.rejects(stub(() => ({})).create(id, data), { code: "LIMIT" });
  }
  await assert.rejects(stub(() => ({})).read(id, { ...pin, version: "null" }, 4), {
    code: "UNSUPPORTED",
  });
  for (const [size, start, length] of [
    [0, 0, 1],
    [0.5, 0, 1],
    [MAX_ARCHIVE_BYTES + 1, 0, 1],
    [4, 0, 5],
    [4, 0.1, 1],
    [4, -1, 1],
    [4, 0, 0],
    [4, 0, 1.1],
  ]) {
    await assert.rejects(stub(() => ({})).read(id, pin, size, { start, length }), {
      code: "LIMIT",
    });
  }
  for (const bad of [
    { Body: undefined },
    { VersionId: "x" },
    { ETag: "x" },
    { ContentLength: 5 },
    { ContentRange: "bytes 0-2/3" },
    { $metadata: { httpStatusCode: 200 } },
    { Body: Readable.from([Buffer.from("a")]) },
    { Body: Readable.from([Buffer.from("abcdef")]) },
  ]) {
    await assert.rejects(stub(() => ({ ...response(), ...bad })).read(id, pin, 4, span), {
      code: "CORRUPT",
    });
  }
  await assert.rejects(stub(response).read(id, pin, 3), { code: "CORRUPT" });
  const offline = stub((command) => {
    if (command.constructor.name === "GetBucketVersioningCommand") return { Status: "Enabled" };
    throw new Error("private storage details");
  });
  await assert.rejects(offline.create(id, body), { code: "UNAVAILABLE", message: "UNAVAILABLE" });
  await assert.rejects(offline.read(id, pin, 4), { code: "UNAVAILABLE", message: "UNAVAILABLE" });
  const data = await stub(() => ({
    ...response(),
    Body: (async function* () {
      yield Buffer.from("abc");
    })(),
  })).read(id, pin, 4, span);
  assert.equal(data.toString(), "abc");
});

test("transaction rollback preserves the initiating error and retires a broken connection", async () => {
  let discarded;
  const pool = {
    connect: async () => ({
      query: async (sql) => {
        if (sql === "ROLLBACK") throw new Error("offline");
      },
      release: (flag) => {
        discarded = flag;
      },
    }),
  };
  await assert.rejects(
    transaction(pool, () => {
      throw new Error("primary");
    }),
    /primary/,
  );
  assert.equal(discarded, true);
});

test("a missing or foreign view can never become a complete detail request", async () => {
  const db = new PostgresPlacement(null, null, profile, { scope: "synthetic" });
  for (const name of [null, undefined, "", "unknown", "toString", true])
    await assert.rejects(db.view(registration, name), { code: "VIEW" });
});

test("async telemetry rejection leaves the read intact and produces no unhandled rejection", async () => {
  const packed = format.pack(season, 1);
  const entry = packed.rows.find((row) => row.address === format.address(registration));
  const rows = [
    {
      ...entry,
      phase: "sql",
      revision: 1,
      model: format.fingerprint,
      full_hash: entry.segments[""].hash,
      segment: entry.segments.roster,
    },
  ];
  const events = [];
  const db = new PostgresPlacement({ query: async () => ({ rows }) }, null, profile, {
    scope: "fixture",
    onEvent: async (event) => {
      await Promise.resolve();
      events.push(event);
      throw new Error("async telemetry offline");
    },
  });
  assert.equal((await db.view(registration, "roster", 1)).value.fields.shirt, 7);
  // node:test reports an unhandled rejection as a test failure on the next turn.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [{ kind: "sql", bytes: Buffer.byteLength(entry.hot) }]);
});
