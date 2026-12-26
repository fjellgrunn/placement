import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { install, PostgresPlacement, S3Objects } from "@fjell/placement";
import { lab, profile, registration, season } from "./lab.mjs";

const env = await lab();
try {
  await install(env.pool);
  const events = [];
  const stats = { uploadBytes: 0, readbackBytes: 0, ranges: 0, rangeBytes: 0 };
  const adapter = new S3Objects(env.client, env.bucket);
  const objects = {
    async create(id, data) {
      stats.uploadBytes += data.length;
      return adapter.create(id, data);
    },
    async read(id, pin, size, span) {
      const data = await adapter.read(id, pin, size, span);
      if (span) {
        stats.ranges++;
        stats.rangeBytes += data.length;
      } else stats.readbackBytes += data.length;
      return data;
    },
  };
  const db = new PostgresPlacement(env.pool, objects, profile, {
    scope: randomUUID(),
    warm: true,
    onEvent: (e) => events.push(e),
  });
  const local = await db.create(season);
  const roster = await db.view(registration, "roster", local.revision);
  const copying = await db.begin(local, { retentionSeconds: 1 });
  const copied = await db.step(copying);
  const verified = await db.step(copied);
  const cold = await db.step(verified);
  assert.equal(cold.phase, "cold");
  // This one-second window is for the disposable lab only.
  await delay(1100);
  const archived = await db.reclaim(cold);
  assert.equal(archived.phase, "archived");
  assert.equal(JSON.stringify(await db.view(registration, "roster", 1)), JSON.stringify(roster));
  assert.equal(stats.ranges, 1);
  assert.equal(stats.rangeBytes < 256, true);
  const rosterBytes = stats.rangeBytes;
  assert.deepEqual(await db.view(registration, "roster", 1), roster);
  assert.equal(stats.ranges, 1);
  assert.deepEqual(await db.get(registration, 1), { revision: 1, value: season[3] });
  assert.equal(stats.ranges, 2);
  const restored = await db.rollback(archived);
  assert.equal(restored.phase, "sql");
  assert.deepEqual(await db.view(registration, "roster", 1), roster);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["sql", "range", "hit", "range", "sql"],
  );
  console.log(
    JSON.stringify({
      format: "fjell.placement-demo/1",
      revision: restored.revision,
      items: season.length,
      rosterBytes,
      fullDetailBytes: stats.rangeBytes - rosterBytes,
      cachedObjectBytes: 0,
      ...stats,
      rollbackVerified: true,
    }),
  );
} finally {
  await env.close();
}
