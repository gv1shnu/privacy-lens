// PostgreSQL stores all history and queue state. DATABASE_URL points at a real
// server. Without it, PGlite (PostgreSQL compiled to WebAssembly) keeps a local
// database in .data/, which suits trials and tests but not a CI runner.
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LOCK_KEY = 7205417; // arbitrary, shared by every pipeline process

export async function openDatabase({ url = process.env.DATABASE_URL, dir, env = process.env } = {}) {
  let run, exec, close, tryLock;
  if (url) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15000 });
    await client.connect();
    run = async (sql, params) => (await client.query(sql, params)).rows;
    exec = (sql) => client.query(sql);
    close = () => client.end();
    // Held until the connection closes, so two publishing jobs cannot overlap.
    tryLock = async () => (await run("select pg_try_advisory_lock($1) as ok", [LOCK_KEY]))[0].ok;
  } else {
    if (env.CI && dir !== "memory://") {
      throw new Error("DATABASE_URL is not set. A CI runner is deleted after each job, so history needs an external database.");
    }
    const { PGlite } = await import("@electric-sql/pglite");
    const path = dir || fileURLToPath(new URL("../.data/pglite", import.meta.url));
    if (path !== "memory://") mkdirSync(path, { recursive: true });
    const lite = await PGlite.create(path);
    run = async (sql, params) => (await lite.query(sql, params)).rows;
    exec = (sql) => lite.exec(sql);
    close = () => lite.close();
    tryLock = async () => true;
  }

  // One connection is shared by concurrent visits, so statements take turns and a
  // transaction keeps its turn until it ends.
  let turn = Promise.resolve();
  const exclusive = (fn) => {
    const result = turn.then(fn);
    turn = result.catch(() => {});
    return result;
  };
  const db = {
    kind: url ? "postgres" : "pglite",
    query: (sql, params = []) => exclusive(() => run(sql, params)),
    tx: (fn) => exclusive(async () => {
      await exec("begin");
      try {
        const value = await fn((sql, params = []) => run(sql, params));
        await exec("commit");
        return value;
      } catch (err) {
        await exec("rollback");
        throw err;
      }
    }),
    tryLock,
    close,
  };
  await exec(readFileSync(new URL("./migrations.sql", import.meta.url), "utf8"));
  return db;
}

/** Insert objects whose keys are column names from this codebase, never user input. */
export async function insert(query, table, row, suffix = "") {
  const keys = Object.keys(row);
  return query(`insert into ${table} (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) ${suffix}`, Object.values(row));
}
