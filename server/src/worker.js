"use strict";
/* Worker: vòng lặp  reap → lịch → lấy job → chạy handler trong 1 transaction (dữ liệu + trạng thái job + job_run + audit cùng commit).
 * Chạy: node src/worker.js   (nhiều tiến trình / nhiều máy cùng lúc được – khóa nằm ở DB). Dừng: SIGTERM/SIGINT → chạy nốt job đang dở rồi thoát. */
const os = require("os");
const { tx, pool } = require("./db");
const P = require("./policy");
const Q = require("./queue");
const S = require("./scheduler");
const HANDLERS = { ingest: require("./handlers/ingest"), recon: require("./handlers/recon") };

const WORKER_ID = process.env.WORKER_ID || `${os.hostname()}:${process.pid}`;
const POLL_MS = Number(process.env.POLL_MS || 5000), CONCURRENCY = Number(process.env.CONCURRENCY || 2);
let stopping = false; const running = new Set();
const log = (lv, msg, extra) => console[lv === "error" ? "error" : "log"](JSON.stringify({ at: new Date().toISOString(), lv, worker: WORKER_ID, msg, ...extra }));

async function runJob(job) {
  const startedAt = new Date(), actor = `job:${job.id}`, h = HANDLERS[job.kind];
  const hb = setInterval(() => Q.heartbeat(job, WORKER_ID).then(ok => { if (!ok) log("warn", "mất khóa", { job: job.id }); }).catch(() => {}), P.LOCK_MIN * 60000 / 3);
  try {
    if (!h) throw P.permanent(`Không có handler cho "${job.kind}"`);
    const out = await tx(async c => {
      const r = await h.run(c, { job, actor });
      const ns = await Q.finish(c, job, WORKER_ID, startedAt, { ok: true, skipped: !!r.skipped, records: r.records, summary: r.summary });
      // sự kiện nối tiếp (§7A): nạp xong có dữ liệu mới → khớp 3 nguồn ngay; còn file → nạp tiếp
      if (r.enqueueRecon) await Q.enqueue(c, { tenantId: job.tenant_id, kind: "recon", dedupeKey: "recon@after-ingest", triggeredBy: `event:${job.id}` });
      if (r.more) await Q.enqueue(c, { tenantId: job.tenant_id, kind: job.kind, dedupeKey: `${job.kind}@more`, triggeredBy: `event:${job.id}` });
      return { r, ns };
    });
    log("info", "job xong", { job: job.id, tenant: job.tenant_id, kind: job.kind, records: out.r.records, skipped: !!out.r.skipped });
  } catch (e) {
    const kind = P.classify(e), msg = String(e && e.message || e);
    try { const ns = await tx(c => Q.finish(c, job, WORKER_ID, startedAt, { ok: false, error: msg, errorKind: kind }));
      log(ns.status === "dead" ? "error" : "warn", ns.status === "dead" ? "job vào hàng lỗi" : "job lỗi – sẽ thử lại", { job: job.id, kind: job.kind, attempt: job.attempts, errorKind: kind, error: msg, retryAt: ns.run_at });
    } catch (e2) { log("error", "không ghi được trạng thái lỗi – job sẽ được reap khi hết hạn khóa", { job: job.id, error: String(e2.message || e2) }); }
  } finally { clearInterval(hb); }
}

async function loop() {
  let lastMaint = 0;
  while (!stopping) {
    try {
      if (Date.now() - lastMaint > 30000) { lastMaint = Date.now(); const r = await Q.reap(); const s = await S.tick(new Date()); if (r || s) log("info", "bảo trì", { reaped: r, scheduled: s }); }
      const free = CONCURRENCY - running.size;
      if (free > 0) for (const job of await Q.claim(WORKER_ID, free)) { const p = runJob(job).finally(() => running.delete(p)); running.add(p); }
    } catch (e) { log("error", "vòng lặp lỗi", { error: String(e.message || e) }); }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
  await Promise.allSettled([...running]); await pool.end(); log("info", "đã dừng");
}
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { if (!stopping) { stopping = true; log("info", "nhận " + sig + " – chạy nốt job đang dở"); } });
if (require.main === module) { log("info", "khởi động", { concurrency: CONCURRENCY, pollMs: POLL_MS }); loop(); }
module.exports = { runJob, HANDLERS, WORKER_ID };
