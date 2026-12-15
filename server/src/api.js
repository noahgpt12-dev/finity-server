"use strict";
/* API cho job nền (node:http, không framework). Chạy: node src/api.js
 * XÁC THỰC (tầng 3, v0.11.0 – src/auth.js): đăng nhập tên + mật khẩu → token phiên (Bearer). Quyền theo từng DN: xem | ke-toan | quan-tri.
 *   GET  /health                                không cần đăng nhập
 *   POST /v1/auth/login     {username,password} → {token, user, tenants}   (giới hạn 20 lần / 10 phút / địa chỉ IP)
 *   POST /v1/auth/logout                        hủy phiên hiện tại
 *   POST /v1/auth/password  {oldPassword,newPassword}   bắt buộc khi đang dùng mật khẩu tạm
 *   GET  /v1/me                                 người dùng + vai trò theo DN

 *   GET  /v1/tenants                            DN người dùng có quyền (quản trị hệ thống: mọi DN) kèm vai trò
 *   POST /v1/tenants        {id,name,taxId}     tạo DN mới [quản trị hệ thống] – kèm lịch job, ghi nhật ký
 *   Quản trị hệ thống (is_admin): GET /v1/users · POST /v1/users {username,name,isAdmin} · POST /v1/users/:u/reset
 *                                 POST /v1/users/:u/active {active} · POST /v1/users/:u/roles {tenant, role|null}
 *   Theo DN [quyền cần]:
 *   POST /v1/tenants/:t/inbox            [ke-toan]  thân = nội dung file; header X-File-Name, X-Source → lưu inbox_file + tạo job ingest
 *   GET  /v1/tenants/:t/jobs              [xem]      job chờ / chạy / lỗi + 20 lần chạy gần nhất + lịch
 *   POST /v1/tenants/:t/jobs/:kind/run    [ke-toan]  chạy ngay (ingest | recon)
 *   POST /v1/jobs/:id/retry               [ke-toan của DN có job đó]
 *   GET  /v1/tenants/:t/alerts            [xem]
 *   GET  /v1/tenants/:t/recon             [xem]
 *   POST /v1/tenants/:t/sync              [ke-toan]  đồng bộ app ↔ server – xem src/sync.js
 *   GET  /v1/tenants/:t/book[?meta=1]     [xem]      cả sổ của DN (JSON app) + phiên bản; meta=1 chỉ trả phiên bản
 *   PUT  /v1/tenants/:t/book {baseVersion, data, force?} [ke-toan] lưu cả sổ; baseVersion ≠ bản hiện tại → 409 (người khác vừa lưu)
 *   POST /v1/tenants/:t/lock {to}         [quan-tri] khóa sổ đến ngày `to` (chỉ tiến, không lùi)
 * CORS: chỉ các nguồn trong CORS_ORIGINS (mặc định: null = app mở bằng file://, http://localhost:8765) */
const http = require("http");
const crypto = require("crypto");
const { pool, tx } = require("./db");
const Q = require("./queue");
const P = require("./policy");
const { audit } = require("./audit");
const { applySync } = require("./sync");
const A = require("./auth");
const fs = require("fs"), path = require("path");
// Phát app (1 file HTML) ở địa chỉ gốc khi có file app/index.html cạnh thư mục server (bản đưa lên máy chủ). Không có file → 404.
const APP_FILE = path.join(__dirname, "..", "..", "app", "index.html");

const PORT = Number(process.env.PORT || 8787), MAX_BODY = 10 * 1024 * 1024;
const CORS = String(process.env.CORS_ORIGINS || "null,http://localhost:8765").split(",").map(s => s.trim()).filter(Boolean);
const send = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
const body = req => new Promise((ok, no) => { const ch = []; let n = 0; req.on("data", d => { n += d.length; if (n > MAX_BODY) { no(Object.assign(new Error("File quá 10 MB"), { status: 413 })); req.destroy(); } else ch.push(d); }); req.on("end", () => ok(Buffer.concat(ch).toString("utf8"))); req.on("error", no); });
const json = async req => { const t = await body(req); try { return t ? JSON.parse(t) : {}; } catch (e) { throw Object.assign(new Error("JSON không hợp lệ"), { status: 400 }); } };
const ipOf = req => String(req.socket && req.socket.remoteAddress || "");
// giới hạn đăng nhập theo IP (trong bộ nhớ của 1 tiến trình API): 20 lần / 10 phút
const LOGIN_HITS = new Map(), LOGIN_MAX = 20, LOGIN_WIN = 10 * 60e3;
const loginLimited = ip => { const now = Date.now(), a = (LOGIN_HITS.get(ip) || []).filter(x => now - x < LOGIN_WIN); a.push(now); LOGIN_HITS.set(ip, a); return a.length > LOGIN_MAX; };
const bad = (status, msg) => Object.assign(new Error(msg), { status });

async function route(req, res) {
  const u = new URL(req.url, "http://x"), p = u.pathname.split("/").filter(Boolean), M = req.method;
  // CORS: app mở bằng file:// (Origin "null") hoặc localhost. Chỉ cho các nguồn trong CORS_ORIGINS.
  const org = String(req.headers.origin || ""); if (org && CORS.includes(org)) { res.setHeader("access-control-allow-origin", org); res.setHeader("vary", "origin"); res.setHeader("access-control-allow-headers", "authorization, content-type, x-file-name, x-source"); res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS"); }
  if (M === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (M === "GET" && u.pathname === "/health") { await pool.query("SELECT 1"); return send(res, 200, { ok: true }); }
  if (M === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) {
    if (!fs.existsSync(APP_FILE)) return send(res, 404, { error: "Máy chủ này không phát app" });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    return fs.createReadStream(APP_FILE).pipe(res);
  }
  const ip = ipOf(req);
  if (M === "POST" && u.pathname === "/v1/auth/login") {
    if (loginLimited(ip)) return send(res, 429, { error: "Đăng nhập quá nhiều lần – thử lại sau 10 phút" });
    const b = await json(req); return send(res, 200, await A.login({ username: b.username, password: b.password, ip }));
  }
  const ctx = await A.authenticate(req);
  if (!ctx) return send(res, 401, { error: "Chưa đăng nhập hoặc phiên đã hết hạn" });
  const actor = ctx.user.username;
  if (M === "POST" && u.pathname === "/v1/auth/logout") { await A.logout(ctx, ip); return send(res, 200, { ok: true }); }
  if (M === "POST" && u.pathname === "/v1/auth/password") return send(res, 200, await A.changePassword(ctx, await json(req), ip));
  if (M === "GET" && u.pathname === "/v1/me") return send(res, 200, { user: { id: String(ctx.user.id), username: ctx.user.username, name: ctx.user.name, isAdmin: !!ctx.user.is_admin, mustChange: !!ctx.user.must_change }, roles: ctx.roles });
  if (ctx.user.must_change) return send(res, 403, { error: "Đang dùng mật khẩu tạm – cần đổi mật khẩu trước", mustChange: true });
  if (p[0] === "v1" && p[1] === "users") {
    if (M === "GET" && !p[2]) return send(res, 200, await A.listUsers(ctx));
    if (M === "POST" && !p[2]) return send(res, 201, await A.createUser(ctx, await json(req), ip));
    if (M === "POST" && p[2] && p[3] === "reset") return send(res, 200, await A.resetPassword(ctx, p[2], ip));
    if (M === "POST" && p[2] && p[3] === "active") return send(res, 200, await A.setActive(ctx, p[2], (await json(req)).active !== false, ip));
    if (M === "POST" && p[2] && p[3] === "roles") { const b = await json(req); return send(res, 200, await A.setRole(ctx, p[2], String(b.tenant || ""), b.role == null || b.role === "" ? null : String(b.role), ip)); }
  }
  if (u.pathname === "/v1/tenants") {   // danh sách DN (theo quyền) · tạo DN mới (quản trị hệ thống)
    if (M === "GET") return send(res, 200, await A.listTenants(ctx));
    if (M === "POST") return send(res, 201, await A.createTenant(ctx, await json(req), ip));
  }
  if (M === "POST" && p[0] === "v1" && p[1] === "tenant-kind" && p[2]) {   // đổi ngành DN [quản trị hệ thống]
    return send(res, 200, await A.setTenantKind(ctx, decodeURIComponent(p[2]), (await json(req)).kind, ip));
  }
  if (p[0] === "v1" && p[1] === "tenants" && p[2]) {
    const t = p[2];
    const need = M === "GET" ? "read" : p[3] === "lock" ? "lock" : "write";
    if (!A.can(ctx, t, need)) return send(res, 403, { error: ctx.roles[t] ? `Vai trò "${ctx.roles[t]}" không được làm thao tác này trên DN ${t}` : `Không có quyền trên DN ${t}` });
    if (M === "POST" && p[3] === "inbox") {
      const text = await body(req), name = String(req.headers["x-file-name"] || "file.csv").slice(0, 200), source = String(req.headers["x-source"] || "upload").slice(0, 60);
      const sha = crypto.createHash("sha256").update(text).digest("hex");
      const out = await tx(async c => {
        const r = await c.query(`INSERT INTO inbox_file (tenant_id, source, name, sha256, content) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, sha256) DO NOTHING RETURNING id`, [t, source, name, sha, text]);
        if (!r.rows[0]) return { duplicate: true };
        await audit(c, t, actor, "inbox.receive", "inbox_file", r.rows[0].id, { name, source, sha256: sha, bytes: Buffer.byteLength(text) });
        const job = await Q.enqueue(c, { tenantId: t, kind: "ingest", dedupeKey: "ingest@inbox", triggeredBy: `user:${actor}` });   // tạo job CÙNG transaction với file
        return { inboxId: r.rows[0].id, job };
      });
      return send(res, out.duplicate ? 200 : 201, out.duplicate ? { duplicate: true, message: "File cùng nội dung đã nhận trước đó – bỏ qua" } : out);
    }
    if (M === "GET" && p[3] === "jobs") {
      const [jobs, runs, sch] = await Promise.all([
        pool.query(`SELECT id, kind, status, run_at, attempts, max_attempts, last_error, error_kind, triggered_by, updated_at FROM job WHERE tenant_id = $1 AND status IN ('queued','running','dead') ORDER BY id DESC LIMIT 100`, [t]),
        pool.query(`SELECT * FROM job_run WHERE tenant_id = $1 ORDER BY id DESC LIMIT 20`, [t]),
        pool.query(`SELECT kind, every_min, enabled, next_at FROM schedule WHERE tenant_id = $1`, [t])]);
      return send(res, 200, { jobs: jobs.rows, runs: runs.rows, schedule: sch.rows });
    }
    if (M === "POST" && p[3] === "jobs" && p[4] && p[5] === "run") {
      if (!P.KINDS[p[4]]) return send(res, 400, { error: "Loại job không hỗ trợ" });
      const id = await Q.enqueue(null, { tenantId: t, kind: p[4], dedupeKey: `${p[4]}@manual`, triggeredBy: `user:${actor}` });
      return send(res, id ? 201 : 200, id ? { job: id } : { message: "Đã có job cùng loại đang chờ / chạy" });
    }
    if (M === "POST" && p[3] === "sync") {   // đồng bộ app ↔ server – xem src/sync.js
      const b = await json(req);
      return send(res, 200, await tx(c => applySync(c, t, actor, b)));
    }
    if (p[3] === "book" && M === "GET") {   // ca so cua DN – xem migrations/005_book.sql
      const meta = u.searchParams.get("meta") === "1";
      const r = (await pool.query(`SELECT version, ${meta ? "" : "data, "}bytes, updated_by, updated_at FROM book WHERE tenant_id = $1`, [t])).rows[0];
      return send(res, 200, r || { version: 0, data: null });
    }
    if (p[3] === "book" && M === "PUT") {
      const b = await json(req), base = Number(b.baseVersion);
      if (!b.data || typeof b.data !== "object" || Array.isArray(b.data)) return send(res, 400, { error: "Thiếu dữ liệu sổ" });
      if (!Number.isInteger(base) || base < 0) return send(res, 400, { error: "Thiếu baseVersion" });
      const text = JSON.stringify(b.data), bytes = Buffer.byteLength(text);
      return send(res, 200, await tx(async c => {
        const cur = (await c.query(`SELECT version, updated_by, updated_at FROM book WHERE tenant_id = $1 FOR UPDATE`, [t])).rows[0], v = cur ? cur.version : 0;
        if (base !== v && !b.force) throw Object.assign(bad(409, `Sổ đã được ${cur.updated_by} lưu lúc ${new Date(cur.updated_at).toISOString()} (bản ${v}) – tải bản mới nhất trước khi lưu`), { extra: { version: v, updatedBy: cur.updated_by, updatedAt: cur.updated_at } });
        const nv = v + 1;
        await c.query(`INSERT INTO book (tenant_id, version, data, bytes, updated_by, updated_at) VALUES ($1,$2,$3::jsonb,$4,$5,now())
          ON CONFLICT (tenant_id) DO UPDATE SET version = $2, data = $3::jsonb, bytes = $4, updated_by = $5, updated_at = now()`, [t, nv, text, bytes, actor]);
        await c.query(`INSERT INTO book_history (tenant_id, version, data, updated_by) VALUES ($1,$2,$3::jsonb,$4)`, [t, nv, text, actor]);
        await c.query(`DELETE FROM book_history WHERE tenant_id = $1 AND id NOT IN (SELECT id FROM book_history WHERE tenant_id = $1 ORDER BY version DESC LIMIT 20)`, [t]);
        await audit(c, t, actor, b.force && base !== v ? "book.overwrite" : "book.save", "book", t, { from: v, to: nv, bytes });
        return { version: nv, bytes };
      }));
    }
    if (M === "POST" && p[3] === "lock") {   // khóa sổ: chỉ tiến. Mở lại kỳ đã khóa không làm qua API (cần biên bản, làm trực tiếp trên DB và ghi audit)
      const to = String((await json(req)).to || ""); if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) return send(res, 400, { error: "Ngày khóa sổ dạng YYYY-MM-DD" });
      return send(res, 200, await tx(async c => {
        const r = await c.query(`SELECT locked_to::text AS l FROM tenant WHERE id = $1 FOR UPDATE`, [t]); const cur = r.rows[0] && r.rows[0].l;
        if (cur && to <= cur) throw bad(400, `Đã khóa đến ${cur}. Chỉ khóa tiến; mở lại kỳ đã khóa phải có biên bản, không làm qua API`);
        await c.query(`UPDATE tenant SET locked_to = $2 WHERE id = $1`, [t, to]);
        await audit(c, t, actor, "period.lock", "tenant", t, { from: cur || null, to });
        return { tenant: t, lockedTo: to };
      }));
    }
    if (M === "GET" && p[3] === "alerts") return send(res, 200, (await pool.query(`SELECT * FROM alert WHERE tenant_id = $1 AND NOT seen ORDER BY id DESC LIMIT 200`, [t])).rows);
    if (M === "GET" && p[3] === "recon") return send(res, 200, (await pool.query(`SELECT at, sum, delta, rows FROM recon_snapshot WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1`, [t])).rows[0] || null);
  }
  if (M === "POST" && p[0] === "v1" && p[1] === "jobs" && p[2] && p[3] === "retry") {
    const j = (await pool.query(`SELECT tenant_id FROM job WHERE id = $1`, [Number(p[2]) || 0])).rows[0];
    if (!j || !A.can(ctx, j.tenant_id, "write")) return send(res, j ? 403 : 404, { error: j ? "Không có quyền trên DN của job này" : "Không có job này" });
    return send(res, 200, { ok: await Q.retryDead(Number(p[2]), `user:${actor}`) });
  }
  return send(res, 404, { error: "Không có đường dẫn này" });
}

const onError = res => e => { const st = e.status || (e.code === "23503" ? 404 : 500); if (st === 500) console.error(e);
  send(res, st, { error: e.code === "23503" ? "Không có DN này" : st === 500 ? "Lỗi máy chủ – xem log" : String(e.message || e), ...(e.extra || {}) }); };

if (require.main === module) {
  http.createServer((req, res) => route(req, res).catch(onError(res))).listen(PORT, () => console.log(`FINITY job API: http://localhost:${PORT}`));
}
module.exports = { route, onError };
