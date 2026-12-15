"use strict";
/* Đồng bộ app ↔ server (v0.10.0). App gửi FinityCore.syncPayload; server trả toàn bộ sao kê / HĐ + tình trạng.
 * Quy tắc (giống ghi chú trong lõi):
 *  - Chứng từ (đơn / bill): APP LÀM CHỦ – bản app thay bản server; chứng từ không còn trong app bị xóa khỏi server.
 *  - Sao kê / HĐ VAT: HỢP 2 BÊN qua mergeFeed (cùng code với nạp file). Cùng mã khác tiền → feed_conflict, không ghi đè. Kỳ đã khóa sổ → không ghi.
 *  - Liên kết khớp: APP QUYẾT ĐỊNH cho các dòng app gửi lên (kể cả gỡ = null). Dòng app chưa biết giữ liên kết server tự khớp.
 *  Tất cả trong 1 transaction + audit; xong tạo job recon (sự kiện). Không có thao tác nào đụng tiền. */
const C = require("./core");
const P = require("./policy");
const Q = require("./queue");
const { audit } = require("./audit");
const { existingFor, insertRec } = require("./handlers/ingest");

async function applySync(c, tenantId, actor, body) {
  if (!body || body.v !== 1 || !Array.isArray(body.docs) || !Array.isArray(body.stmt) || !Array.isArray(body.vat)) throw Object.assign(new Error("Gói đồng bộ không đúng định dạng (cần v=1, docs, stmt, vat)"), { status: 400 });
  const { rows: [tenant] } = await c.query(`SELECT * FROM tenant WHERE id = $1 FOR UPDATE`, [tenantId]);   // khóa: 1 lần đồng bộ / DN tại 1 thời điểm
  if (!tenant) throw Object.assign(new Error("Không có DN này"), { status: 404 });
  const out = { docs: { upsert: 0, removed: 0 }, stmt: {}, vat: {}, links: { stmt: 0, vat: 0 } };

  // 1. chứng từ
  for (const d of body.docs) {
    if (!["order", "bill"].includes(d.t) || !d.id) continue;
    await c.query(`INSERT INTO doc (tenant_id, t, id, no, partner, status, inv_no, date, dlv_date, total, no_invoice, entries, pays)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                   ON CONFLICT (tenant_id, t, id) DO UPDATE SET no = EXCLUDED.no, partner = EXCLUDED.partner, status = EXCLUDED.status, inv_no = EXCLUDED.inv_no,
                     date = EXCLUDED.date, dlv_date = EXCLUDED.dlv_date, total = EXCLUDED.total, no_invoice = EXCLUDED.no_invoice, entries = EXCLUDED.entries, pays = EXCLUDED.pays`,
      [tenantId, d.t, String(d.id), d.no || "", d.partner || "", d.status || "", d.invNo || "", d.date || null, d.dlvDate || null, Math.round(Number(d.total) || 0), !!d.noInvoice,
       JSON.stringify(d.entries || []), JSON.stringify(C.paysOf(d.t, d.entries || []))]);
    out.docs.upsert++;
  }
  const keep = body.docs.map(d => d.t + "|" + d.id);
  out.docs.removed = (await c.query(`DELETE FROM doc WHERE tenant_id = $1 AND NOT ((t || '|' || id) = ANY($2))`, [tenantId, keep])).rowCount;
  if (body.partnerTax) for (const [code, mst] of Object.entries(body.partnerTax))
    await c.query(`UPDATE doc SET partner_tax = $3 WHERE tenant_id = $1 AND partner = $2`, [tenantId, code, String(mst || "")]);

  // 2. sao kê / HĐ: hợp 2 bên
  for (const kind of ["stmt", "vat"]) {
    const recs = body[kind].map(x => x.rec).filter(Boolean), lk = P.splitLocked(recs, tenant.locked_to);
    const { existing, rejected } = await existingFor(c, tenantId, kind, lk.ok);
    const m = C.mergeFeed(kind, existing, lk.ok, rejected); let add = 0;
    for (const r of m.add) if (await insertRec(c, tenantId, kind, r, "app-sync", null)) add++;
    for (const x of m.conflict) await c.query(
      `INSERT INTO feed_conflict (tenant_id, kind, feed_key, money, rec, old_id, inbox_id) VALUES ($1,$2,$3,$4,$5,$6,NULL)
       ON CONFLICT (tenant_id, kind, feed_key, money) WHERE status = 'open' DO NOTHING`,
      [tenantId, kind, C.feedKey(kind, x.rec), kind === "stmt" ? x.rec.amt : x.rec.total, x.rec, x.old.id]);
    out[kind] = { add, dup: m.dup.length, conflict: m.conflict.length, blocked: lk.blocked.length };
  }

  // 3. liên kết khớp: app quyết định cho dòng app gửi
  for (const [kind, tb] of [["stmt", "stmt_line"], ["vat", "vat_invoice"]]) for (const x of body[kind]) {
    if (!x.key) continue;
    out.links[kind] += (await c.query(`UPDATE ${tb} SET match = $3, ignore = $4 WHERE tenant_id = $1 AND feed_key = $2 AND dup_of IS NULL
                                       AND (match IS DISTINCT FROM $3::jsonb OR ignore IS DISTINCT FROM $4)`, [tenantId, x.key, x.match ? JSON.stringify(x.match) : null, !!x.ignore])).rowCount;
  }

  await audit(c, tenantId, actor, "sync.push", "tenant", tenantId, out);
  await Q.enqueue(c, { tenantId, kind: "recon", dedupeKey: "recon@after-sync", triggeredBy: `sync:${actor}` });

  // 4. trả về cho app
  const stmt = (await c.query(`SELECT bank, coalesce(ext_id,'') AS "extId", to_char(date,'YYYY-MM-DD') AS date, amt, descr AS "desc", ref, feed_key AS key FROM stmt_line
                               WHERE tenant_id = $1 AND dup_of IS NULL ORDER BY date, id`, [tenantId])).rows.map(r => ({ ...r, amt: Number(r.amt) }));
  const vat = (await c.query(`SELECT kind, serial, no, to_char(date,'YYYY-MM-DD') AS date, mst, name, net, vat, total, lookup, feed_key AS key FROM vat_invoice
                              WHERE tenant_id = $1 AND dup_of IS NULL ORDER BY date, id`, [tenantId])).rows.map(r => ({ ...r, net: Number(r.net), vat: Number(r.vat), total: Number(r.total) }));
  const conflicts = (await c.query(`SELECT count(*)::int AS n FROM feed_conflict WHERE tenant_id = $1 AND status = 'open'`, [tenantId])).rows[0].n;
  const alerts = (await c.query(`SELECT id, level, topic, message, at FROM alert WHERE tenant_id = $1 AND NOT seen ORDER BY id DESC LIMIT 50`, [tenantId])).rows;
  const recon = (await c.query(`SELECT at, sum, delta FROM recon_snapshot WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1`, [tenantId])).rows[0] || null;
  return { pushed: out, stmt, vat, conflicts, alerts, recon, at: new Date().toISOString() };
}
module.exports = { applySync };
