"use strict";
/* Audit log có chuỗi hash (tầng 6). Ghi CÙNG transaction với thay đổi dữ liệu.
 * Khóa tư vấn theo tenant để 2 transaction không đọc cùng prev_hash (chuỗi không bị rẽ nhánh). */
const crypto = require("crypto");
const C = require("./core");

async function audit(c, tenantId, actor, action, entity, entityId, detail) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext('audit:' || $1))", [tenantId]);
  const { rows } = await c.query("SELECT hash FROM audit_log WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", [tenantId]);
  const prev = rows[0] ? rows[0].hash : "";
  const at = new Date().toISOString();
  const body = C.canonJSON({ tenantId, at, actor, action, entity: entity || "", entityId: entityId == null ? "" : String(entityId), detail: detail || null });
  const hash = crypto.createHash("sha256").update(prev + body).digest("hex");
  await c.query("INSERT INTO audit_log (tenant_id, at, actor, action, entity, entity_id, detail, prev_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [tenantId, at, actor, action, entity || null, entityId == null ? null : String(entityId), detail || null, prev || null, hash]);
  return hash;
}

/** Kiểm chuỗi (job hằng ngày §7A): tính lại từng dòng, trả dòng đầu tiên sai. */
async function verifyChain(c, tenantId) {
  const { rows } = await c.query("SELECT * FROM audit_log WHERE tenant_id = $1 ORDER BY id", [tenantId]); let prev = "";
  for (const r of rows) {
    const body = C.canonJSON({ tenantId, at: new Date(r.at).toISOString(), actor: r.actor, action: r.action, entity: r.entity || "", entityId: r.entity_id || "", detail: r.detail || null });
    const h = crypto.createHash("sha256").update(prev + body).digest("hex");
    if ((r.prev_hash || "") !== prev || r.hash !== h) return { ok: false, badId: r.id, count: rows.length };
    prev = r.hash;
  }
  return { ok: true, count: rows.length };
}
module.exports = { audit, verifyChain };
