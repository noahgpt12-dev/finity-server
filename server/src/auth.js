"use strict";
/* Tầng 3 – đăng nhập & phân quyền (v0.11.0).
 * - Mật khẩu: scrypt (node:crypto), muối ngẫu nhiên 16 byte. Không lưu, không ghi log bản rõ.
 * - Phiên: token ngẫu nhiên 32 byte; DB chỉ giữ SHA-256 của token. Hết hạn: 8 giờ không dùng hoặc 7 ngày kể từ lúc đăng nhập.
 * - Sai mật khẩu 5 lần liên tiếp → khóa 15 phút. Tên không tồn tại vẫn tốn thời gian băm như tên có thật (không lộ tên).
 * - Quyền theo DN (membership): xem < ke-toan < quan-tri. is_admin chỉ quản lý người dùng, không tự xem được dữ liệu DN.
 * - Mật khẩu tạm (must_change): chỉ được gọi /v1/me, đổi mật khẩu, đăng xuất. */
const crypto = require("crypto");
const { pool, tx } = require("./db");

const IDLE_MS = 8 * 3600e3, MAX_MS = 7 * 24 * 3600e3, MAX_FAIL = 5, LOCK_MS = 15 * 60e3, MIN_PW = 10;
const SC = { N: 16384, r: 8, p: 1, len: 64 };
const RANK = { xem: 1, "ke-toan": 2, "quan-tri": 3 };
/** Quyền cần cho từng loại thao tác. read: xem job / cảnh báo / khớp; write: nạp file, đồng bộ, chạy / chạy lại job; lock: khóa sổ. */
const NEED = { read: 1, write: 2, lock: 3 };

const err = (status, msg) => Object.assign(new Error(msg), { status });
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, SC.len, { N: SC.N, r: SC.r, p: SC.p, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? no(e) : ok(k)));

async function hashPw(pw) {
  const salt = crypto.randomBytes(16), k = await scrypt(String(pw), salt);
  return `scrypt$${SC.N}$${SC.r}$${SC.p}$${salt.toString("base64")}$${k.toString("base64")}`;
}
async function verifyPw(pw, stored) {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([^$]+)\$([^$]+)$/.exec(String(stored || ""));
  if (!m) return false;
  const want = Buffer.from(m[5], "base64");
  const k = await new Promise((ok, no) => crypto.scrypt(String(pw), Buffer.from(m[4], "base64"), want.length, { N: +m[1], r: +m[2], p: +m[3], maxmem: 64 * 1024 * 1024 }, (e, x) => e ? no(e) : ok(x)));
  return k.length === want.length && crypto.timingSafeEqual(k, want);
}
const DUMMY = hashPw("khong-phai-mat-khau-that");   // để tên không tồn tại cũng tốn thời gian như tên có thật

/** Quy tắc mật khẩu: ≥ 10 ký tự, không chứa tên đăng nhập, có ít nhất 2 trong 4 nhóm (chữ thường, chữ hoa, số, ký hiệu). Trả thông báo lỗi hoặc null. */
function pwProblem(pw, username) {
  pw = String(pw || "");
  if (pw.length < MIN_PW) return `Mật khẩu cần ít nhất ${MIN_PW} ký tự`;
  if (pw.length > 200) return "Mật khẩu quá dài";
  if (username && pw.toLowerCase().includes(String(username).toLowerCase())) return "Mật khẩu không được chứa tên đăng nhập";
  const groups = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter(r => r.test(pw)).length;
  if (groups < 2) return "Mật khẩu cần ít nhất 2 loại: chữ thường, chữ hoa, số, ký hiệu";
  return null;
}
/** Mật khẩu tạm ngẫu nhiên (đưa cho người dùng 1 lần, bắt đổi khi đăng nhập). */
const tempPw = () => crypto.randomBytes(12).toString("base64url") + "-7a";

const event = (c, e) => c.query(`INSERT INTO auth_event (username, user_id, event, ip, actor, detail) VALUES ($1,$2,$3,$4,$5,$6)`,
  [e.username || null, e.userId || null, e.event, e.ip || null, e.actor || null, e.detail || null]);

async function rolesOf(userId) {
  const { rows } = await pool.query(`SELECT m.tenant_id, m.role, t.name FROM membership m JOIN tenant t ON t.id = m.tenant_id WHERE m.user_id = $1 ORDER BY m.tenant_id`, [userId]);
  return rows;
}
const pubUser = u => ({ id: String(u.id), username: u.username, name: u.name, isAdmin: !!u.is_admin, mustChange: !!u.must_change });

async function login({ username, password, ip }) {
  const un = String(username || "").trim().toLowerCase();
  const { rows } = await pool.query(`SELECT * FROM app_user WHERE username = $1`, [un]);
  const u = rows[0];
  if (!u) { await verifyPw(password, await DUMMY); await event(pool, { username: un.slice(0, 40), event: "login.fail", ip, detail: { why: "no-user" } }); throw err(401, "Sai tên đăng nhập hoặc mật khẩu"); }
  if (u.locked_until && new Date(u.locked_until) > new Date()) { await event(pool, { username: un, userId: u.id, event: "login.locked", ip }); throw err(423, "Tài khoản tạm khóa do sai mật khẩu nhiều lần – thử lại sau 15 phút"); }
  const ok = u.active && await verifyPw(password, u.pw_hash);
  if (!ok) {
    if (u.active) {
      const n = u.failed + 1, lock = n >= MAX_FAIL;
      await pool.query(`UPDATE app_user SET failed = $2, locked_until = $3 WHERE id = $1`, [u.id, lock ? 0 : n, lock ? new Date(Date.now() + LOCK_MS) : null]);
      await event(pool, { username: un, userId: u.id, event: lock ? "login.locked" : "login.fail", ip, detail: { failed: n } });
    } else await event(pool, { username: un, userId: u.id, event: "login.fail", ip, detail: { why: "inactive" } });
    throw err(401, "Sai tên đăng nhập hoặc mật khẩu");
  }
  const token = crypto.randomBytes(32).toString("base64url");
  await tx(async c => {
    await c.query(`UPDATE app_user SET failed = 0, locked_until = NULL WHERE id = $1`, [u.id]);
    await c.query(`INSERT INTO session (token_hash, user_id, expires_at, ip) VALUES ($1,$2,$3,$4)`, [sha(token), u.id, new Date(Date.now() + MAX_MS), ip || null]);
    await event(c, { username: un, userId: u.id, event: "login.ok", ip });
  });
  return { token, user: pubUser(u), tenants: await rolesOf(u.id), expiresInHours: IDLE_MS / 3600e3 };
}

/** Đọc "Authorization: Bearer <token>" → ngữ cảnh { user, roles: {DN: vai trò}, tokenHash } hoặc null. Gia hạn last_seen. */
async function authenticate(req) {
  const h = String(req.headers.authorization || ""), t = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!t || t.length > 200) return null;
  const th = sha(t);
  const { rows } = await pool.query(`SELECT s.token_hash, s.last_seen, s.expires_at, s.revoked, u.* FROM session s JOIN app_user u ON u.id = s.user_id WHERE s.token_hash = $1`, [th]);
  const s = rows[0], now = Date.now();
  if (!s || s.revoked || !s.active || new Date(s.expires_at) <= now || now - new Date(s.last_seen) > IDLE_MS) return null;
  await pool.query(`UPDATE session SET last_seen = now() WHERE token_hash = $1`, [th]);
  const roles = Object.fromEntries((await rolesOf(s.id)).map(r => [r.tenant_id, r.role]));
  return { user: s, roles, tokenHash: th, actor: "user:" + s.username };
}

/** ctx có được làm thao tác `need` (read | write | lock) trên DN không. */
function can(ctx, tenantId, need) {
  if (!ctx || ctx.user.must_change) return false;
  const r = ctx.roles[tenantId];
  return !!r && RANK[r] >= NEED[need];
}

async function logout(ctx, ip) {
  await pool.query(`UPDATE session SET revoked = true WHERE token_hash = $1`, [ctx.tokenHash]);
  await event(pool, { username: ctx.user.username, userId: ctx.user.id, event: "logout", ip });
}

/** Đổi mật khẩu của chính mình. Đúng mật khẩu cũ mới đổi; đổi xong hủy mọi phiên khác. */
async function changePassword(ctx, { oldPassword, newPassword }, ip) {
  const u = ctx.user;
  if (!await verifyPw(oldPassword, u.pw_hash)) throw err(400, "Mật khẩu hiện tại không đúng");
  const bad = pwProblem(newPassword, u.username); if (bad) throw err(400, bad);
  if (await verifyPw(newPassword, u.pw_hash)) throw err(400, "Mật khẩu mới phải khác mật khẩu cũ");
  const ph = await hashPw(newPassword);
  await tx(async c => {
    await c.query(`UPDATE app_user SET pw_hash = $2, must_change = false, pw_changed_at = now() WHERE id = $1`, [u.id, ph]);
    await c.query(`UPDATE session SET revoked = true WHERE user_id = $1 AND token_hash <> $2`, [u.id, ctx.tokenHash]);
    await event(c, { username: u.username, userId: u.id, event: "password.change", ip });
  });
  return { ok: true };
}

/* ---------- quản trị người dùng (chỉ is_admin) ---------- */
const needAdmin = ctx => { if (!ctx || !ctx.user.is_admin || ctx.user.must_change) throw err(403, "Chỉ quản trị hệ thống được làm việc này"); };

async function listUsers(ctx) {
  needAdmin(ctx);
  const { rows } = await pool.query(`SELECT u.id, u.username, u.name, u.is_admin, u.active, u.must_change, u.locked_until, u.created_at,
      COALESCE(json_agg(json_build_object('tenant', m.tenant_id, 'role', m.role)) FILTER (WHERE m.tenant_id IS NOT NULL), '[]') AS roles
    FROM app_user u LEFT JOIN membership m ON m.user_id = u.id GROUP BY u.id ORDER BY u.username`);
  return rows;
}

/** Tạo người dùng với mật khẩu tạm (trả về 1 lần duy nhất). Dùng cho cả lệnh khởi tạo admin đầu tiên (ctx = null, actor = 'cli'). */
async function createUser(ctx, { username, name, isAdmin }, ip, actor) {
  if (ctx) needAdmin(ctx);
  const un = String(username || "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(un)) throw err(400, "Tên đăng nhập: 3–40 ký tự, chỉ gồm a-z, 0-9, dấu chấm, gạch dưới, gạch ngang");
  if (!String(name || "").trim()) throw err(400, "Cần họ tên");
  const pw = tempPw(), ph = await hashPw(pw), by = actor || ctx.actor;
  const id = await tx(async c => {
    const r = await c.query(`INSERT INTO app_user (username, name, pw_hash, is_admin) VALUES ($1,$2,$3,$4) ON CONFLICT (username) DO NOTHING RETURNING id`, [un, String(name).trim().slice(0, 120), ph, !!isAdmin]);
    if (!r.rows[0]) throw err(409, "Tên đăng nhập đã có");
    await event(c, { username: un, userId: r.rows[0].id, event: "user.create", ip, actor: by, detail: { isAdmin: !!isAdmin } });
    return r.rows[0].id;
  });
  return { id: String(id), username: un, tempPassword: pw, note: "Mật khẩu tạm chỉ hiện 1 lần – người dùng phải đổi khi đăng nhập lần đầu" };
}

async function findUser(c, username) {
  const { rows } = await c.query(`SELECT * FROM app_user WHERE username = $1`, [String(username || "").toLowerCase()]);
  if (!rows[0]) throw err(404, "Không có người dùng này"); return rows[0];
}

/** Cấp lại mật khẩu tạm + hủy mọi phiên + mở khóa. */
async function resetPassword(ctx, username, ip) {
  needAdmin(ctx);
  const pw = tempPw(), ph = await hashPw(pw);
  await tx(async c => { const u = await findUser(c, username);
    await c.query(`UPDATE app_user SET pw_hash = $2, must_change = true, failed = 0, locked_until = NULL WHERE id = $1`, [u.id, ph]);
    await c.query(`UPDATE session SET revoked = true WHERE user_id = $1`, [u.id]);
    await event(c, { username: u.username, userId: u.id, event: "user.reset", ip, actor: ctx.actor }); });
  return { username, tempPassword: pw };
}

/** Khóa / mở người dùng. Không tự khóa chính mình (tránh mất quyền quản trị). Khóa thì hủy mọi phiên. */
async function setActive(ctx, username, active, ip) {
  needAdmin(ctx);
  return tx(async c => { const u = await findUser(c, username);
    if (String(u.id) === String(ctx.user.id) && !active) throw err(400, "Không tự khóa tài khoản của mình");
    await c.query(`UPDATE app_user SET active = $2 WHERE id = $1`, [u.id, !!active]);
    if (!active) await c.query(`UPDATE session SET revoked = true WHERE user_id = $1`, [u.id]);
    await event(c, { username: u.username, userId: u.id, event: "user.active", ip, actor: ctx.actor, detail: { active: !!active } });
    return { username: u.username, active: !!active }; });
}

/** Gán / đổi / bỏ (role = null) vai trò của người dùng trên 1 DN. Ghi cả audit_log của DN đó (chuỗi hash). */
async function setRole(ctx, username, tenantId, role, ip) {
  needAdmin(ctx);
  if (role != null && !RANK[role]) throw err(400, "Vai trò chỉ gồm: xem, ke-toan, quan-tri");
  const { audit } = require("./audit");
  return tx(async c => { const u = await findUser(c, username);
    const t = await c.query(`SELECT id FROM tenant WHERE id = $1`, [tenantId]); if (!t.rows[0]) throw err(404, "Không có DN này");
    if (role == null) await c.query(`DELETE FROM membership WHERE user_id = $1 AND tenant_id = $2`, [u.id, tenantId]);
    else await c.query(`INSERT INTO membership (user_id, tenant_id, role, granted_by) VALUES ($1,$2,$3,$4)
      ON CONFLICT (user_id, tenant_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by, granted_at = now()`, [u.id, tenantId, role, ctx.actor]);
    await event(c, { username: u.username, userId: u.id, event: "role.set", ip, actor: ctx.actor, detail: { tenant: tenantId, role } });
    await audit(c, tenantId, ctx.actor, "member.role", "app_user", u.username, { role });
    return { username: u.username, tenant: tenantId, role }; });
}


/** Danh sách DN: quản trị hệ thống thấy mọi DN; người khác chỉ thấy DN mình có vai trò. Kèm vai trò của chính người hỏi. */
async function listTenants(ctx) {
  const { rows } = await pool.query(`SELECT t.id, t.name, t.tax_id, t.kind, m.role FROM tenant t LEFT JOIN membership m ON m.tenant_id = t.id AND m.user_id = $1
    WHERE $2 OR m.role IS NOT NULL ORDER BY t.id`, [ctx.user.id, !!ctx.user.is_admin]);
  return rows;
}
/** Tạo DN mới (chỉ quản trị hệ thống). Mã DN: chữ in hoa / số / gạch, 2–20 ký tự – là mã dùng trên máy chủ và trong app. Tạo kèm lịch job nạp 15 phút / khớp 60 phút. */
const KIND_RE = /^[a-z0-9+][a-z0-9+,-]{1,399}$/; // v0.11.7: nhieu nganh – ma VSIC 2025 + the +yhct / +bhyt, cach nhau dau phay   // mã ngành do app định nghĩa (vd. yhct, bep, san-xuat)
async function createTenant(ctx, { id, name, taxId, kind }, ip) {
  needAdmin(ctx);
  id = String(id || "").trim().toUpperCase(); name = String(name || "").trim();
  if (!/^[A-Z0-9_-]{2,20}$/.test(id)) throw err(400, "Mã DN chỉ gồm chữ không dấu, số, gạch; 2–20 ký tự (vd. KITCHEN)");
  if (!name) throw err(400, "Cần tên doanh nghiệp");
  kind = kind ? String(kind).trim() : null; if (kind && !KIND_RE.test(kind)) throw err(400, "Mã ngành không hợp lệ");
  const { audit } = require("./audit");
  return tx(async c => {
    const r = await c.query(`INSERT INTO tenant (id, name, tax_id, kind) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING RETURNING id`, [id, name, taxId ? String(taxId).trim() : null, kind]);
    if (!r.rows[0]) throw err(409, `Mã DN ${id} đã có`);
    await c.query(`INSERT INTO schedule (tenant_id, kind, every_min) VALUES ($1,'ingest',15),($1,'recon',60) ON CONFLICT DO NOTHING`, [id]);
    await event(c, { username: ctx.user.username, userId: ctx.user.id, event: "tenant.create", ip, actor: ctx.actor, detail: { tenant: id, name } });
    await audit(c, id, ctx.actor, "tenant.create", "tenant", id, { name, kind });
    return { id, name, kind };
  });
}
/** Đổi ngành của DN (chỉ quản trị hệ thống) – app bật / ẩn mục theo ngành. Ghi nhật ký. */
async function setTenantKind(ctx, id, kind, ip) {
  needAdmin(ctx);
  kind = kind ? String(kind).trim() : null; if (kind && !KIND_RE.test(kind)) throw err(400, "Mã ngành không hợp lệ");
  const { audit } = require("./audit");
  return tx(async c => {
    const r = await c.query(`UPDATE tenant SET kind = $2 WHERE id = $1 RETURNING id`, [id, kind]); if (!r.rows[0]) throw err(404, "Không có DN này");
    await event(c, { username: ctx.user.username, userId: ctx.user.id, event: "tenant.kind", ip, actor: ctx.actor, detail: { tenant: id, kind } });
    await audit(c, id, ctx.actor, "tenant.kind", "tenant", id, { kind });
    return { id, kind };
  });
}
module.exports = { hashPw, verifyPw, pwProblem, tempPw, login, authenticate, can, logout, changePassword, listUsers, createUser, resetPassword, setActive, setRole, listTenants, createTenant, setTenantKind, RANK, NEED, IDLE_MS, MAX_MS, MAX_FAIL };
