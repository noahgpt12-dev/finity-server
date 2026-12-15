"use strict";
/* Lịch: mỗi (tenant, kind) có chu kỳ; đến hạn → tạo job với dedupe theo "ô" thời gian → nhiều worker / khởi động lại không tạo trùng. */
const { tx } = require("./db");
const P = require("./policy");
const Q = require("./queue");

async function tick(now) {
  return tx(async c => {
    const { rows } = await c.query(`SELECT * FROM schedule WHERE enabled AND next_at <= $1 FOR UPDATE SKIP LOCKED`, [now]);
    let made = 0;
    for (const s of rows) {
      const id = await Q.enqueue(c, { tenantId: s.tenant_id, kind: s.kind, dedupeKey: P.scheduleDedupe(s.kind, now, s.every_min), triggeredBy: "schedule" });
      if (id) made++;
      await c.query(`UPDATE schedule SET next_at = $3 WHERE tenant_id = $1 AND kind = $2`, [s.tenant_id, s.kind, P.scheduleNext(now, s.every_min)]);
    }
    return made;
  });
}

/** Tạo lịch mặc định cho DN mới (chu kỳ theo policy.KINDS – GIẢ ĐỊNH). */
async function ensureDefaults(c, tenantId) {
  for (const [kind, k] of Object.entries(P.KINDS))
    await c.query(`INSERT INTO schedule (tenant_id, kind, every_min) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [tenantId, kind, k.everyMin]);
}
module.exports = { tick, ensureDefaults };
