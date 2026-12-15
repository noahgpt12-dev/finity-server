"use strict";
/* Job "recon":
 *  B1. Tự khớp (v0.9.0): FinityCore.matchStmt / matchVat – cùng thuật toán với app – trên dòng sao kê / HĐ VAT CHƯA khớp.
 *      Chỉ THÊM liên kết (UPDATE ... WHERE match IS NULL), không gỡ / đổi liên kết đã có → chạy lại không đổi kết quả.
 *      Server không có sổ cái → bỏ bậc khớp với dòng sổ 112 (lương, vay, nhập tay); bậc đó vẫn chạy ở app.
 *  B2. Khớp 3 nguồn (reconcile3) → so lần trước (reconDelta) → xấu đi thì cảnh báo. */
const C = require("../core");
const { audit } = require("../audit");

async function loadDocs(c, tenantId) {
  return (await c.query(`SELECT t, id, no, partner, partner_tax, status, inv_no, to_char(date,'YYYY-MM-DD') AS date, to_char(dlv_date,'YYYY-MM-DD') AS dlv_date,
                                total, no_invoice, pays, entries FROM doc WHERE tenant_id = $1 ORDER BY t, id`, [tenantId])).rows
    .map(d => ({ ...d, total: Number(d.total) }));
}

async function autoMatch(c, tenantId, docs) {
  const tenant = (await c.query(`SELECT main_bank FROM tenant WHERE id = $1`, [tenantId])).rows[0] || {};
  const stmt = (await c.query(`SELECT id::text AS id, bank, to_char(date,'YYYY-MM-DD') AS date, amt, descr AS "desc", ref, match, ignore FROM stmt_line
                               WHERE tenant_id = $1 AND dup_of IS NULL ORDER BY date, id`, [tenantId])).rows.map(l => ({ ...l, amt: Number(l.amt) }));
  const vatInv = (await c.query(`SELECT id::text AS id, kind, no, mst, to_char(date,'YYYY-MM-DD') AS date, net, vat, total, match, ignore FROM vat_invoice
                                 WHERE tenant_id = $1 AND dup_of IS NULL ORDER BY date, id`, [tenantId])).rows.map(v => ({ ...v, net: Number(v.net), vat: Number(v.vat), total: Number(v.total) }));
  // chỉ chứng từ có entries mới tham gia khớp sao kê (cần biết phiếu thu / chi để gắn)
  const withE = docs.filter(d => Array.isArray(d.entries));
  const toApp = d => ({ id: d.id, no: d.no, status: d.status, partner: d.partner, date: d.date, dlvDate: d.dlv_date, invNo: d.inv_no, total: d.total });
  const orders = withE.filter(d => d.t === "order").map(d => ({ ...toApp(d), receipts: JSON.parse(JSON.stringify(d.entries)) }));
  const bills = withE.filter(d => d.t === "bill").map(d => ({ ...toApp(d), payments: JSON.parse(JSON.stringify(d.entries)) }));
  const partnerTax = Object.fromEntries(docs.filter(d => d.partner_tax).map(d => [d.partner, d.partner_tax]));
  const before = new Map([...orders.map(o => ["order|" + o.id, JSON.stringify(o.receipts)]), ...bills.map(b => ["bill|" + b.id, JSON.stringify(b.payments)])]);
  const s0 = new Set(stmt.filter(l => l.match).map(l => l.id)), v0 = new Set(vatInv.filter(v => v.match).map(v => v.id));

  const nS = C.matchStmt({ stmt, orders, bills, lines: [], mainBank: tenant.main_bank || "" });
  // HĐ VAT khớp với MỌI chứng từ (không cần entries)
  const nV = C.matchVat({ vatInv, orders: docs.filter(d => d.t === "order").map(toApp), bills: docs.filter(d => d.t === "bill").map(toApp), partnerTax });

  let wS = 0, wV = 0, wD = 0;
  for (const l of stmt) if (l.match && !s0.has(l.id)) wS += (await c.query(`UPDATE stmt_line SET match = $3 WHERE tenant_id = $1 AND id = $2 AND match IS NULL`, [tenantId, l.id, l.match])).rowCount;
  for (const v of vatInv) if (v.match && !v0.has(v.id)) wV += (await c.query(`UPDATE vat_invoice SET match = $3 WHERE tenant_id = $1 AND id = $2 AND match IS NULL`, [tenantId, v.id, v.match])).rowCount;
  for (const [t, list, key] of [["order", orders, "receipts"], ["bill", bills, "payments"]]) for (const d of list) {
    const now = JSON.stringify(d[key]); if (now === before.get(t + "|" + d.id)) continue;
    wD += (await c.query(`UPDATE doc SET entries = $4, pays = $5 WHERE tenant_id = $1 AND t = $2 AND id = $3`, [tenantId, t, d.id, now, JSON.stringify(C.paysOf(t, d[key]))])).rowCount;
    const src = docs.find(x => x.t === t && x.id === d.id); src.entries = d[key]; }
  const res = { stmtMatched: nS, vatMatched: nV, written: { stmt: wS, vat: wV, docs: wD } };
  if (nS || nV) await audit(c, tenantId, "auto-match", "match.auto", "tenant", tenantId, res);
  return res;
}

async function run(c, ctx) {
  const tenantId = ctx.job.tenant_id;
  const docs = await loadDocs(c, tenantId);
  const am = await autoMatch(c, tenantId, docs);
  const docsR = docs.map(d => ({ t: d.t, id: d.id, no: d.no, partner: d.partner, date: d.date, total: d.total, noInvoice: d.no_invoice,
    pays: Array.isArray(d.entries) ? C.paysOf(d.t, d.entries) : (d.pays || []) }));
  const vatInv = (await c.query(`SELECT id, kind, no, total, match FROM vat_invoice WHERE tenant_id = $1 AND dup_of IS NULL`, [tenantId])).rows.map(v => ({ ...v, total: Number(v.total) }));
  const stmt = (await c.query(`SELECT id, amt, match FROM stmt_line WHERE tenant_id = $1`, [tenantId])).rows.map(l => ({ ...l, amt: Number(l.amt) }));
  const X = C.reconcile3({ docs: docsR, vatInv, stmt, tol: 1 });
  const prev = (await c.query(`SELECT sum FROM recon_snapshot WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1`, [tenantId])).rows[0];
  const delta = C.reconDelta(prev && prev.sum, X.sum);
  await c.query(`INSERT INTO recon_snapshot (tenant_id, job_id, sum, delta, rows) VALUES ($1,$2,$3,$4,$5)`,
    [tenantId, ctx.job.id, X.sum, JSON.stringify(delta), JSON.stringify(X.rows.filter(r => r.status !== "Khớp 3 nguồn"))]);
  if (delta.length) await c.query(`INSERT INTO alert (tenant_id, level, topic, message, job_id) VALUES ($1,'warn','khop-3-nguon',$2,$3)`,
    [tenantId, "Khớp 3 nguồn xấu đi: " + delta.map(d => `${d.what} ${d.from}→${d.to}`).join(", "), ctx.job.id]);
  await audit(c, tenantId, ctx.actor, "recon.snapshot", "recon_snapshot", null, { sum: X.sum, delta, autoMatch: am });
  return { records: X.sum.docs, summary: { ...X.sum, delta, autoMatch: am } };
}
module.exports = { run, autoMatch };
