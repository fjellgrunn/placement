import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { install, MAX_CACHE_ENTRIES, PostgresPlacement, S3Objects } from "@fjell/placement";
import { StoreCodec } from "@fjell/store-codec";
import { lab, profile, registration, season } from "../examples/lab.mjs";

let env, objects;
before(async () => {
  env = await lab();
  await install(env.pool);
  objects = new S3Objects(env.client, env.bucket);
});
after(async () => await env?.close());
const fresh = () => randomUUID();
const open = (scope, opts = {}, store = objects) =>
  new PostgresPlacement(env.pool, store, profile, { scope, warm: true, ...opts });
test("cold season reads warm only a roster and can still fetch every full field", async () => {
  const events = [];
  const db = open(fresh(), { onEvent: (event) => events.push(event) });
  const local = await db.create(season);
  const roster = await db.view(registration, "roster");
  assert.deepEqual(roster.value.fields, { shirt: 7, position: "Forward" });
  assert.equal(local.revision, 1);
  let status = await db.begin(local, { retentionSeconds: 1 });
  for (const phase of ["copied", "verified", "cold"]) {
    status = await db.step(status);
    assert.equal(status.phase, phase);
    assert.equal(status.revision, 1);
  }
  assert.equal(JSON.stringify(await db.view(registration, "roster")), JSON.stringify(roster));
  assert.ok(events.at(-1).bytes < 256);
  assert.equal(events.at(-1).kind, "range");
  assert.equal(JSON.stringify(await db.view(registration, "roster")), JSON.stringify(roster));
  assert.equal(events.at(-1).kind, "hit");
  assert.deepEqual(await db.get(registration), { value: season[3], revision: 1 });
  assert.ok(events.at(-1).bytes > 70_000);
  await db.rollback(status);
  assert.equal(JSON.stringify(await db.view(registration, "roster")), JSON.stringify(roster));
});

const spaceOf = (scope) => new StoreCodec(profile, scope).space;
async function setup(scope, phase = "cold", retentionSeconds = 600, rows = season) {
  const db = open(scope);
  let current = await db.create(rows);
  if (phase === "sql") return current;
  current = await db.begin(current, { retentionSeconds });
  while (current.phase !== phase) current = await db.step(current);
  return current;
}
async function info(scope) {
  const {
    rows: [row],
  } = await env.pool.query(
    `
  SELECT s.phase,s.revision,s.transfer,s.digest,s.bytes,octet_length(s.backup) AS standby,
   a.etag,a.version,a.verified_at,a.retain_until,
   (SELECT count(*)::integer FROM fjell_placement_v1.items i WHERE i.space=s.space AND hot IS NOT NULL) AS hot,
   (SELECT count(*)::integer FROM fjell_placement_v1.projections p WHERE p.space=s.space) AS cached
  FROM fjell_placement_v1.scopes s LEFT JOIN fjell_placement_v1.archives a USING (transfer)
  WHERE s.space=$1`,
    [spaceOf(scope)],
  );
  return row;
}
const corrected = structuredClone(season);
corrected[3].shirt = 10;
const crashed = (scope, action, mode = "after-commit") => {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("crash.mjs", import.meta.url)), scope, env.bucket, action, mode],
    { timeout: 20000, encoding: "utf8" },
  );
  assert.equal(child.status, 77, child.stderr);
};
const broken = {
  async read() {
    throw new Error("outage");
  },
  async create() {
    throw new Error("outage");
  },
};

test("create-only, revision requirements, typed zero, mismatched profiles, scope and tombstones", async () => {
  await install(env.pool);
  const scope = fresh(),
    db = open(scope);
  await assert.rejects(db.status(), { code: "MISSING" });
  await assert.rejects(db.get(registration), { code: "MISSING" });
  const status = await db.create(season);
  await assert.rejects(db.create(season), { code: "DUPLICATE" });
  await assert.rejects(db.get({ ...registration, pk: "0" }), { code: "KEY" });
  assert.deepEqual(await db.get({ ...registration, pk: 999 }), { revision: 1, value: null });
  assert.deepEqual(
    await db.get({ ...registration, loc: [registration.loc[0], { kt: "team", lk: "elsewhere" }] }),
    { revision: 1, value: null },
  );
  await assert.rejects(db.get(registration, 2), { code: "CONFLICT" });
  await assert.rejects(db.view(registration, "roster", 0), { code: "CONFLICT" });
  const other = open(fresh());
  await assert.rejects(other.view(registration, "roster"), { code: "MISSING" });
  await other.create(corrected);
  assert.equal((await other.view(registration, "roster")).value.fields.shirt, 10);
  assert.equal((await db.view(registration, "roster")).value.fields.shirt, 7);
  await assert.rejects(other.begin(status, { retentionSeconds: 1 }), { code: "CONFLICT" });
  const changed = structuredClone(profile);
  changed.items.registration.views.roster = ["notes"];
  const incompatible = new PostgresPlacement(env.pool, objects, changed, { scope });
  await assert.rejects(incompatible.status(), { code: "DOMAIN" });
  await assert.rejects(incompatible.view(registration, "roster"), { code: "DOMAIN" });
  await assert.rejects(db.replace(1, season.slice(0, -1)), { code: "TOMBSTONE" });
  const deleted = structuredClone(season);
  deleted[3].events.deleted.at = "2026-12-01T00:00:00.000Z";
  const next = await db.replace(status.revision, deleted);
  assert.equal(next.revision, 2);
  await assert.rejects(db.replace(1, season), { code: "CONFLICT" });
  assert.deepEqual(await db.get(registration), { revision: 2, value: null });
  let move = await db.begin(next, { retentionSeconds: 900 });
  while (move.phase !== "cold") move = await db.step(move);
  assert.deepEqual(await db.view(registration, "roster"), { revision: 2, value: null });
  assert.equal((await info(scope)).cached, 0);
});

test("only legal fenced transitions proceed, and releases preserve hot bodies across retention", async () => {
  const scope = fresh(),
    db = open(scope);
  const sql = await db.create(season);
  for (const retentionSeconds of [0, -1, 0.5, 31_536_001])
    await assert.rejects(db.begin(sql, { retentionSeconds }), { code: "RETENTION" });
  for (const op of ["step", "reclaim", "rollback"])
    await assert.rejects(db[op](sql), { code: "PHASE" });
  const copy = await db.begin(sql, { retentionSeconds: 3600 });
  await assert.rejects(db.begin(copy, { retentionSeconds: 3600 }), { code: "PHASE" });
  await assert.rejects(db.step(sql), { code: "CONFLICT" });
  const unpinned = open(
    scope,
    {},
    { ...broken, create: async () => ({ version: "null", etag: "unusable" }) },
  );
  await assert.rejects(unpinned.step(copy), { code: "UNSUPPORTED" });
  const copied = await db.step(copy);
  assert.equal((await info(scope)).verified_at, null);
  const verified = await db.step(copied);
  await assert.rejects(db.step(copy), { code: "CONFLICT" });
  assert.ok((await info(scope)).verified_at);
  const cold = await db.step(verified);
  assert.ok(cold.retainedUntil);
  await assert.rejects(db.reclaim(cold), { code: "RETENTION" });
  await assert.rejects(db.step(cold), { code: "PHASE" });
  await assert.rejects(db.rollback(verified), { code: "CONFLICT" });
  const meta = await info(scope);
  assert.equal(meta.hot, season.length);
  assert.equal(meta.standby, null);
  assert.equal((await db.rollback(cold)).revision, 1);
  assert.equal((await info(scope)).transfer, null);
});

test("crash at each committed stage permits verified offline rollback", async () => {
  for (const [index, phase] of ["copying", "copied", "verified", "cold", "archived"].entries()) {
    const scope = fresh();
    const prior = ["sql", "copying", "copied", "verified", "cold"][index];
    await setup(scope, prior, 1);
    if (phase === "archived") await delay(1100);
    const operation = ["begin", "step", "step", "step", "reclaim"][index];
    crashed(scope, operation, "mid-commit");
    assert.equal((await open(scope).status()).phase, prior);
    assert.equal((await info(scope)).hot, season.length);
    crashed(scope, operation);
    const restarted = open(scope, {}, broken);
    const active = await restarted.status();
    assert.equal(active.phase, phase);
    assert.deepEqual(await restarted.get(registration), { revision: 1, value: season[3] });
    const meta = await info(scope);
    if (phase === "archived") {
      assert.equal(meta.hot, 0);
      assert.ok(meta.standby > 0 && meta.standby < meta.bytes);
      assert.equal((await restarted.view(registration, "roster")).value.fields.shirt, 7);
    }
    crashed(scope, "rollback", "mid-commit");
    assert.deepEqual(await restarted.status(), active);
    crashed(scope, "rollback");
    const restored = open(scope, {}, broken);
    assert.equal((await restored.status()).phase, "sql");
    assert.equal((await info(scope)).hot, season.length);
    for (const row of season)
      assert.deepEqual(await restored.get(row.key), { revision: 1, value: row });
  }
});

test("ambiguous put, interrupted readback and mid-transaction crash recover using the original object", async () => {
  const scope = fresh();
  const start = await setup(scope, "copying");
  crashed(scope, "after-put");
  const meta = await info(scope);
  const key = { Bucket: env.bucket, Key: `fjell/placement/v1/${meta.transfer}` };
  const head = await env.client.send(new HeadObjectCommand(key));
  assert.equal(meta.version, null);
  assert.deepEqual(await open(scope).status(), start);
  const copied = await open(scope).step(start);
  assert.equal((await info(scope)).version, head.VersionId);
  crashed(scope, "after-readback");
  assert.deepEqual(await open(scope).status(), copied);
  const verified = await open(scope).step(copied);
  crashed(scope, "step", "mid-commit");
  assert.deepEqual(await open(scope).status(), verified);
  assert.equal((await info(scope)).retain_until, null);
  const cold = await open(scope).step(verified);
  assert.equal(cold.phase, "cold");
  assert.deepEqual(await open(scope).get(registration), { revision: 1, value: season[3] });
});

test("competing controllers in independent PostgreSQL sessions cannot own one stage twice", async () => {
  const scope = fresh();
  const a = open(scope),
    b = open(scope);
  const first = await a.create(season);
  async function race(operation) {
    const results = await Promise.allSettled([operation(a), operation(b)]);
    const win = results.filter((result) => result.status === "fulfilled");
    const loss = results.filter((result) => result.status === "rejected");
    assert.equal(win.length, 1);
    assert.equal(loss.length, 1);
    assert.equal(loss[0].reason.code, "CONFLICT");
    return win[0].value;
  }
  const copy = await race((db) => db.begin(first, { retentionSeconds: 1000 }));
  const copied = await race((db) => db.step(copy));
  const verified = await race((db) => db.step(copied));
  const cold = await race((db) => db.step(verified));
  const rollback = await race((db) => db.rollback(cold));
  assert.equal(rollback.revision, 1);
  const edited = await race((db) => db.replace(1, corrected));
  assert.equal(edited.revision, 2);
  assert.equal((await b.get(registration)).value.shirt, 10);
});

function pauseIO() {
  const arrived = Promise.withResolvers(),
    allowed = Promise.withResolvers();
  async function pause(result) {
    const value = await result;
    arrived.resolve();
    await allowed.promise;
    return value;
  }
  return {
    store: {
      create: (...args) => pause(objects.create(...args)),
      read: (...args) => pause(objects.read(...args)),
    },
    arrived: arrived.promise,
    resume: () => allowed.resolve(),
  };
}

test("mid-move correction fences every outstanding object operation and retires the old transfer", async () => {
  for (const phase of ["copying", "copied", "verified", "cold"]) {
    const scope = fresh();
    const ticket = await setup(scope, phase, 1);
    const { transfer } = await info(scope);
    if (phase === "cold") await delay(1100);
    const blocked = pauseIO();
    const mover = open(scope, {}, blocked.store);
    const pending = phase === "cold" ? mover.reclaim(ticket) : mover.step(ticket);
    await blocked.arrived;
    const db = open(scope);
    const active = await db.replace(1, corrected);
    blocked.resume();
    await assert.rejects(pending, { code: "CONFLICT" });
    assert.deepEqual(await mover.status(), active);
    assert.equal(active.phase, "sql");
    assert.equal(active.revision, 2);
    assert.equal((await mover.get(registration)).value.shirt, 10);
    const {
      rows: [audit],
    } = await env.pool.query(
      "SELECT closed_at FROM fjell_placement_v1.archives WHERE transfer=$1",
      [transfer],
    );
    assert.ok(audit.closed_at);
  }
});

test("replacement atomically invalidates projections and rejects in-flight warmers and full reads", async () => {
  for (const warm of [true, false]) {
    const scope = fresh();
    await setup(scope);
    const db = open(scope);
    await db.view(season[5].key, "roster");
    assert.equal((await info(scope)).cached, 1);
    const blocked = pauseIO();
    const other = open(scope, { warm }, blocked.store);
    const pending = warm ? other.view(registration, "roster") : other.get(registration);
    await blocked.arrived;
    await db.replace(1, corrected);
    blocked.resume();
    await assert.rejects(pending, { code: "CONFLICT" });
    assert.equal((await info(scope)).cached, 0);
    assert.equal((await db.view(registration, "roster")).value.fields.shirt, 10);
  }
});

test("wrong bytes and failed verification leave the SQL route and the original body intact", async () => {
  const bad = {
    async create(id, input) {
      const copy = Buffer.from(input);
      copy[0] ^= 1;
      return objects.create(id, copy);
    },
    read: (...args) => objects.read(...args),
  };
  const scope = fresh(),
    copy = await setup(scope, "copying");
  const db = open(scope, {}, bad);
  const copied = await db.step(copy);
  await assert.rejects(db.step(copied), { code: "CORRUPT" });
  assert.equal((await db.status()).phase, "copied");
  assert.deepEqual(await db.get(registration), { revision: 1, value: season[3] });
  await db.rollback(copied);
  const next = await db.begin(await db.status(), { retentionSeconds: 1 });
  const verified = await open(scope).step(await open(scope).step(next));
  await assert.rejects(open(scope, {}, broken).step(verified), /outage/);
  assert.equal((await info(scope)).hot, season.length);
  assert.equal((await db.status()).phase, "verified");
  await db.rollback(verified);
});

test("conditional versioned range reads stay bound to the verified object, even if a newer version exists", async () => {
  const scope = fresh();
  const ticket = await setup(scope);
  const meta = await info(scope);
  const location = { Bucket: env.bucket, Key: `fjell/placement/v1/${meta.transfer}` };
  const newer = await env.client.send(
    new PutObjectCommand({
      ...location,
      Body: Buffer.from("damaged replacement"),
      IfMatch: meta.etag,
    }),
  );
  assert.notEqual(newer.VersionId, meta.version);
  const wrong = await env.client.send(
    new GetObjectCommand({ ...location, VersionId: newer.VersionId }),
  );
  assert.equal(await wrong.Body.transformToString(), "damaged replacement");
  await assert.rejects(
    objects.read(meta.transfer, { version: meta.version, etag: newer.ETag }, meta.bytes),
    { code: "UNAVAILABLE" },
  );
  const events = [];
  const db = open(scope, { onEvent: (e) => events.push(e) });
  assert.deepEqual(await db.get(registration), { revision: 1, value: season[3] });
  assert.equal(events.at(-1).kind, "range");
  await db.rollback(ticket);
});

test("a lost or damaged SQL projection is rebuilt from the verified partial range only", async () => {
  const scope = fresh();
  const cold = await setup(scope);
  const events = [];
  const db = open(scope, { onEvent: (e) => events.push(e) });
  const expected = await db.view(registration, "roster");
  const {
    rows: [row],
  } = await env.pool.query("SELECT payload FROM fjell_placement_v1.projections WHERE space=$1", [
    spaceOf(scope),
  ]);
  assert.deepEqual(JSON.parse(row.payload), expected.value);
  assert.equal(row.payload.includes("training notes"), false);
  await env.pool.query("UPDATE fjell_placement_v1.projections SET payload='{}' WHERE space=$1", [
    spaceOf(scope),
  ]);
  assert.deepEqual(await db.view(registration, "roster"), expected);
  assert.equal(events.at(-1).kind, "range");
  await db.evict();
  assert.equal((await info(scope)).cached, 0);
  assert.deepEqual(await db.view(registration, "roster"), expected);
  assert.equal(events.at(-1).kind, "range");
  assert.deepEqual(await db.view(registration, "roster"), expected);
  assert.equal(events.at(-1).kind, "hit");
  assert.deepEqual(await db.status(), cold);
  const bypass = open(scope, { useCold: false, onEvent: (e) => events.push(e) }, broken);
  assert.deepEqual(await bypass.view(registration, "roster"), expected);
  assert.equal(events.at(-1).kind, "bypass");
  assert.deepEqual(await bypass.get(registration), { revision: 1, value: season[3] });
  assert.deepEqual(
    await open(scope, {
      onEvent: () => {
        throw new Error("telemetry outage");
      },
    }).get(registration),
    { revision: 1, value: season[3] },
  );
});

test("damaged object response and actual endpoint outage preserve full details before and after reclamation", async () => {
  const scope = fresh(),
    cold = await setup(scope, "cold", 1);
  const events = [];
  const unavailable = new S3Client({
    region: "us-east-1",
    endpoint: "http://127.0.0.1:1",
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  const damaged = {
    ...broken,
    read: async (...args) => {
      const body = await objects.read(...args);
      body[0] ^= 1;
      return body;
    },
  };
  const stores = [damaged, new S3Objects(unavailable, env.bucket)];
  try {
    const exercise = async () => {
      for (const store of stores) {
        const db = open(scope, { onEvent: (e) => events.push(e) }, store);
        assert.deepEqual(await db.get(registration), { revision: 1, value: season[3] });
        assert.equal(events.at(-1).kind, "fallback");
        assert.equal((await db.view(registration, "roster")).value.fields.shirt, 7);
        assert.equal(events.at(-1).kind, "fallback");
        assert.equal((await info(scope)).cached, 0);
      }
    };
    await exercise();
    await delay(1100);
    await assert.rejects(open(scope, {}, damaged).reclaim(cold), { code: "CORRUPT" });
    assert.equal((await info(scope)).hot, season.length);
    const archived = await open(scope).reclaim(cold);
    assert.equal(archived.phase, "archived");
    await exercise();
    const restored = await open(scope, {}, broken).rollback(archived);
    assert.equal(restored.phase, "sql");
    assert.equal((await info(scope)).hot, season.length);
  } finally {
    unavailable.destroy();
  }
});

test("warm operations enforce entry and byte limits and opt-in", async () => {
  const appended = Array.from({ length: MAX_CACHE_ENTRIES + 1 }, (_, index) => ({
    ...season[3],
    key: { ...registration, pk: index + 10 },
    notes: "short",
  }));
  const huge = { ...season[3], key: { ...registration, pk: 9 }, position: "x".repeat(66_000) };
  const scope = fresh();
  await setup(scope, "cold", 3600, [...season, huge, ...appended]);
  const db = open(scope);
  const disabled = new PostgresPlacement(env.pool, objects, profile, { scope });
  assert.equal((await disabled.view(registration, "roster")).value.fields.shirt, 7);
  assert.equal((await db.view(huge.key, "roster")).value.fields.position, huge.position);
  assert.equal((await info(scope)).cached, 0);
  for (let index = 0; index < appended.length; index += 8) {
    await Promise.all(appended.slice(index, index + 8).map((row) => db.view(row.key, "roster")));
  }
  assert.equal((await info(scope)).cached, MAX_CACHE_ENTRIES);
  await db.evict();
  assert.equal((await info(scope)).cached, 0);
});

test("corrupt standby is never promoted and SQL transaction faults preserve the prior route", async () => {
  const scope = fresh(),
    cold = await setup(scope, "cold", 1);
  await delay(1100);
  const db = open(scope);
  const archived = await db.reclaim(cold);
  const {
    rows: [{ backup }],
  } = await env.pool.query("SELECT backup FROM fjell_placement_v1.scopes WHERE space=$1", [
    spaceOf(scope),
  ]);
  const edit = (payload) =>
    env.pool.query("UPDATE fjell_placement_v1.scopes SET backup=$2 WHERE space=$1", [
      spaceOf(scope),
      payload,
    ]);
  await edit(Buffer.from("broken"));
  await assert.rejects(db.rollback(archived), { code: "CORRUPT" });
  assert.deepEqual(await db.status(), archived);
  await assert.rejects(open(scope, {}, broken).get(registration), { code: "CORRUPT" });
  assert.deepEqual(await db.get(registration), { revision: 1, value: season[3] });
  await edit(backup);
  await db.rollback(archived);
  assert.deepEqual(await db.get(registration), { revision: 1, value: season[3] });
});
