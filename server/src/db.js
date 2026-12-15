"use strict";
const { Pool } = require("pg");

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.PG_POOL || 10), application_name: "finity-jobs" });
pool.on("connect", c => c.query("SET search_path = finity, public"));

/** Chạy fn(client) trong 1 transaction. Lỗi → ROLLBACK và ném lại. */
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
  catch (e) { try { await c.query("ROLLBACK"); } catch (_) { /* bỏ qua */ } throw e; }
  finally { c.release(); }
}
module.exports = { pool, tx };
