import { PostgresPlacement, S3Objects } from "@fjell/placement";
import { connections, profile } from "../examples/lab.mjs";

// Deliberately terminate without closing clients, persisting state in JavaScript,
// or returning operation receipts to the parent.
const [scope, bucket, action, mode] = process.argv.slice(2);
const { pool, client } = connections();
const store = new S3Objects(client, bucket);
const stop = () => process.exit(77);
const objects = {
  async create(id, data) {
    const result = await store.create(id, data);
    if (action === "after-put") stop();
    return result;
  },
  async read(...args) {
    const data = await store.read(...args);
    if (action === "after-readback") stop();
    return data;
  },
};
if (mode === "mid-commit") {
  const connect = pool.connect.bind(pool);
  pool.connect = async (callback) => {
    if (callback) return connect(callback);
    const c = await connect();
    const query = c.query.bind(c);
    c.query = async (sql, params) => {
      if (sql === "COMMIT") stop();
      return query(sql, params);
    };
    return c;
  };
}
const db = new PostgresPlacement(pool, objects, profile, { scope });
const status = await db.status();
if (action === "begin") await db.begin(status, { retentionSeconds: 1 });
else if (action === "reclaim") await db.reclaim(status);
else if (action === "rollback") await db.rollback(status);
else await db.step(status);
stop();
