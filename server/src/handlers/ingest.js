"use strict";
/* Job "ingest": đọc file mới trong hộp nhận (inbox_file) của 1 DN → bản ghi chuẩn → chống trùng → ghi stmt_line / vat_invoice.
 * Idempotent 3 lớp: (1) inbox_file UNIQUE(tenant, sha256); (2) mergeFeed của lõi; (3) UNIQUE(tenant, feed_key) + ON CONFLICT DO NOTHING.
 * File hỏng KHÔNG làm job lỗi: file đó ghi status 'error' + lý do; job vẫn xử lý file khác.
 * Ngày ≤ ngày khóa sổ → không ghi, báo cảnh báo (quy tắc 7). */
const C = require("../core");
const P = require("../policy");
const { audit } = require("../audit");
const BATCH = 50;

function parseFile(name, text, tenant) {
  const kind = C.routeFile(name, text), bank = tenant.main_bank || "";
  if (kind === "xml") { const x = C.parseInvoiceXML(text, "", tenant.tax_id || ""); return { kind: "vat", recs: x.rec ? [x.rec] : [], errors: x.error ? [{ line: 0, msg: x.error }] : [] }; }
  if (kind === "api") { try { const b = C.normBankApi(text, bank); return { kind: "stmt", recs: b.recs, errors: b.errors, cursor: b.cursor }; } catch (e) { return { kind: "", recs: [], errors: [{ line: 0, msg: "JSON không hợp lệ: " + e.message }] }; } }
  if (kind === "stmt" || kind === "vat") { const r = C.readStdCsv(kind, text, { bank }); return { kind, recs: r.recs, errors: r.errors }; }
  return { kind: "", recs: [], errors: [{ line: 0, msg: "Không nhận ra định dạng chuẩn (FINITY-SAOKE-v1 / FINITY-HOADON-v1 / XML HĐĐT / FINITY-BANKAPI-v1)" }] };
}

async function existingFor(c, tenantId, kind, recs) {
  if (!recs.length) return { existing: [], rejected: [] };
  const keys = recs.map(r => C.feedKey(kind, r));
  let rows;
  if (kind === "stmt") { const ds = recs.map(r => r.date).sort();
    ({ rows } = await c.query(`SELECT id, bank, ext_id, to_char(date,'YYYY-MM-DD') AS date, amt, descr, ref FROM stmt_line
       WHERE tenant_id = $1 AND dup_of IS NULL AND (feed_key = ANY($2) OR date BETWEEN $3 AND $4)`, [tenantId, keys, ds[0], ds[ds.length - 1]]));
    rows = rows.map(r => ({ id: r.id, bank: r.bank, extId: r.ext_id || "", date: r.date, amt: Number(r.amt), desc: r.descr, ref: r.ref })); }
  else { ({ rows } = await c.query(`SELECT id, kind, serial, no, mst, total FROM vat_invoice WHERE tenant_id = $1 AND dup_of IS NULL AND feed_key = ANY($2)`, [tenantId, keys]));
    rows = rows.map(r => ({ ...r, total: Number(r.total) })); }
  const rj = await c.query(`SELECT feed_key AS key, money FROM feed_rejected WHERE tenant_id = $1 AND kind = $2 AND feed_key = ANY($3)`, [tenantId, kind, keys]);
  return { existing: rows, rejected: rj.rows.map(r => ({ key: r.key, money: Number(r.money) })) };
}

async function insertRec(c, tenantId, kind, r, src, inboxId) {
  const key = C.feedKey(kind, r);
  const q = kind === "stmt"
    ? c.query(`INSERT INTO stmt_line (tenant_id, bank, ext_id, date, amt, descr, ref, feed_key, src, inbox_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               ON CONFLICT (tenant_id, feed_key) WHERE dup_of IS NULL DO NOTHING RETURNING id`, [tenantId, r.bank, r.extId || null, r.date, r.amt, r.desc || "", r.ref || "", key, src, inboxId])
    : c.query(`INSERT INTO vat_invoice (tenant_id, kind, serial, no, date, mst, name, net, vat, total, lookup, feed_key, src, inbox_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
               ON CONFLICT (tenant_id, feed_key) WHERE dup_of IS NULL DO NOTHING RETURNING id`, [tenantId, r.kind, r.serial || "", r.no, r.date, r.mst || "", r.name || "", r.net || 0, r.vat || 0, r.total, r.lookup || "", key, src, inboxId]);
  const { rows } = await q; return rows[0] ? rows[0].id : null;
}

/** ctx: {job, actor}. Trả {records, summary, enqueueRecon}. */
async function run(c, ctx) {
  const tenantId = ctx.job.tenant_id, actor = ctx.actor;
  const { rows: [tenant] } = await c.query(`SELECT * FROM tenant WHERE id = $1`, [tenantId]);
  if (!tenant) throw P.permanent(`Không có DN ${tenantId}`);
  const { rows: files } = await c.query(`SELECT * FROM inbox_file WHERE tenant_id = $1 AND status = 'new' ORDER BY id LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`, [tenantId]);
  const sum = { files: files.length, add: 0, dup: 0, conflict: 0, errors: 0, blocked: 0, badFiles: 0 };
  for (const f of files) {
    const p = parseFile(f.name, f.content, tenant), src = "server:" + f.source;
    if (!p.kind) { sum.badFiles++; await c.query(`UPDATE inbox_file SET status = 'error', result = $2, processed_at = now() WHERE id = $1`, [f.id, { errors: p.errors }]);
      await audit(c, tenantId, actor, "inbox.reject", "inbox_file", f.id, { name: f.name, errors: p.errors }); continue; }
    const lk = P.splitLocked(p.recs, tenant.locked_to);
    const { existing, rejected } = await existingFor(c, tenantId, p.kind, lk.ok);
    const m = C.mergeFeed(p.kind, existing, lk.ok, rejected);
    let add = 0;
    for (const r of m.add) if (await insertRec(c, tenantId, p.kind, r, src, f.id)) add++; else m.dup.push({ rec: r });   // lớp 3 bắt trùng
    for (const x of m.conflict) await c.query(
      `INSERT INTO feed_conflict (tenant_id, kind, feed_key, money, rec, old_id, inbox_id) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant_id, kind, feed_key, money) WHERE status = 'open' DO NOTHING`,
      [tenantId, p.kind, C.feedKey(p.kind, x.rec), p.kind === "stmt" ? x.rec.amt : x.rec.total, x.rec, x.old.id, f.id]);
    const res = { kind: p.kind, add, dup: m.dup.length, conflict: m.conflict.length, errors: p.errors, blocked: lk.blocked.length, cursor: p.cursor || "" };
    await c.query(`UPDATE inbox_file SET status = 'done', result = $2, processed_at = now() WHERE id = $1`, [f.id, res]);
    if (lk.blocked.length) await c.query(`INSERT INTO alert (tenant_id, level, topic, message, job_id) VALUES ($1,'warn','khoa-so',$2,$3)`,
      [tenantId, `File ${f.name}: ${lk.blocked.length} dòng có ngày trong kỳ đã khóa sổ (đến ${String(tenant.locked_to).slice(0, 10)}) – không ghi`, ctx.job.id]);
    if (m.conflict.length) await c.query(`INSERT INTO alert (tenant_id, level, topic, message, job_id) VALUES ($1,'warn','xung-dot',$2,$3)`,
      [tenantId, `File ${f.name}: ${m.conflict.length} xung đột (cùng mã, khác số tiền) chờ xử lý`, ctx.job.id]);
    await audit(c, tenantId, actor, "inbox.ingest", "inbox_file", f.id, { name: f.name, ...res, errors: p.errors.length });
    sum.add += add; sum.dup += res.dup; sum.conflict += res.conflict; sum.errors += p.errors.length; sum.blocked += lk.blocked.length;
  }
  return { records: sum.add, summary: sum, skipped: !files.length, enqueueRecon: sum.add > 0, more: files.length === BATCH };
}
module.exports = { run, parseFile, existingFor, insertRec };
