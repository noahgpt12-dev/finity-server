"use strict";
/* node src/migrate.js – chạy các file migrations/*.sql theo thứ tự tên, mỗi file 1 lần (bảng finity.schema_migration). */
const fs = require("fs"), path = require("path");
const { pool } = require("./db");
(async () => {
  await pool.query("CREATE SCHEMA IF NOT EXISTS finity; CREATE TABLE IF NOT EXISTS finity.schema_migration (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())");
  const dir = path.join(__dirname, "..", "migrations"), done = new Set((await pool.query("SELECT name FROM finity.schema_migration")).rows.map(r => r.name));
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".sql")).sort()) {
    if (done.has(f)) continue; const c = await pool.connect();
    try { await c.query("BEGIN"); await c.query(fs.readFileSync(path.join(dir, f), "utf8")); await c.query("INSERT INTO finity.schema_migration (name) VALUES ($1)", [f]); await c.query("COMMIT"); console.log("đã chạy", f); }
    catch (e) { await c.query("ROLLBACK"); console.error("lỗi", f, e.message); process.exitCode = 1; break; } finally { c.release(); }
  }
  await pool.end();
})();
