"use strict";
/* Hàng đợi job trên PostgreSQL (§7A). Không dùng thư viện ngoài để dễ đọc, dễ kiểm:
 *  - enqueue: chống tạo trùng bằng dedupe_key (UNIQUE một phần trên job đang chờ/chạy); có thể gọi TRONG transaction của chứng từ.
 *  - claim:   FOR UPDATE SKIP LOCKED – nhiều worker lấy job không đụng nhau; khóa (tenant, kind) bằng UNIQUE job_one_running_uq.
 *  - finish:  cập nhật job + ghi job_run (+ cảnh báo khi vào hàng lỗi) cùng 1 transaction.
 *  - reap:    job 'running' quá locked_until (worker chết) → trả lại 'queued'. */
const { tx, pool } = require("./db");
const P = require("./policy");

async function enqueue(c, { tenantId, kind, payload, runAt, dedupeKey, triggeredBy, maxAttempts }) {
  if (P.MONEY_KINDS.includes(kind)) throw P.permanent(`Job "${kind}" đụng tiền – không được tạo tự động; chỉ tạo qua luồng duyệt (tầng 3)`); // quy tắc 5
  if (!P.KINDS[kind]) throw P.permanent(`Loại job không hỗ trợ: ${kind}`);
  const { rows } = await (c || pool).query(
    `INSERT INTO job (tenant_id, kind, payload, run_at, dedupe_key, triggered_by, max_attempts)
     VALUES ($1,$2,$3,COALESCE($4, now()),$5,$6,COALESCE($7, 4))
     ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running') DO NOTHING
     RETURNING id`, [tenantId, kind, payload || {}, runAt || null, dedupeKey || null, triggeredBy || "schedule", maxAttempts || null]);
  return rows[0] ? rows[0].id : null;   // null = đã có job cùng khóa đang chờ/chạy
}

/** Lấy 1 job đến hạn. Bỏ qua (tenant, kind) đang có job running – khóa theo §7A quy tắc 2.
 *  Hai worker cùng lúc chọn 2 job khác nhau nhưng cùng (tenant, kind): bên commit sau vi phạm UNIQUE job_one_running_uq (23505)
 *  → trả null, job vẫn 'queued', vòng sau lấy tiếp. Không bao giờ có 2 job cùng (tenant, kind) chạy song song. */
async function claimOne(workerId) {
  try {
    return await tx(async c => {
      const { rows } = await c.query(
        `UPDATE job SET status = 'running', attempts = attempts + 1, locked_by = $1, locked_until = now() + make_interval(mins => $2), updated_at = now()
         WHERE id = (SELECT j.id FROM job j
                     WHERE j.status = 'queued' AND j.run_at <= now()
                       AND NOT EXISTS (SELECT 1 FROM job r WHERE r.tenant_id = j.tenant_id AND r.kind = j.kind AND r.status = 'running')
                     ORDER BY j.run_at, j.id
                     FOR UPDATE SKIP LOCKED LIMIT 1)
         RETURNING *`, [workerId, P.LOCK_MIN]);
      return rows[0] || null;
    });
  } catch (e) { if (e.code === "23505") return null; throw e; }
}
async function claim(workerId, n) { const out = []; for (let i = 0; i < n; i++) { const j = await claimOne(workerId); if (!j) break; out.push(j); } return out; }

/** Gia hạn khóa khi job chạy lâu (heartbeat). Trả false nếu đã mất khóa (bị reap) → worker phải dừng job. */
async function heartbeat(job, workerId) {
  const { rowCount } = await pool.query(`UPDATE job SET locked_until = now() + make_interval(mins => $3) WHERE id = $1 AND locked_by = $2 AND status = 'running'`, [job.id, workerId, P.LOCK_MIN]);
  return rowCount === 1;
}

/** Ghi kết quả trong transaction c (c là transaction đã ghi dữ liệu của job → dữ liệu + trạng thái + job_run cùng commit). */
async function finish(c, job, workerId, startedAt, outcome) {
  const ns = P.nextState(job, outcome, new Date());
  const upd = await c.query(
    `UPDATE job SET status = $2, run_at = COALESCE($3, run_at), last_error = $4, error_kind = $5, locked_by = NULL, locked_until = NULL, updated_at = now()
     WHERE id = $1 AND locked_by = $6 AND status = 'running'`, [job.id, ns.status, ns.run_at, ns.last_error, ns.error_kind, workerId]);
  if (upd.rowCount !== 1) throw P.temporary(`Mất khóa job ${job.id} (đã bị trả lại hàng đợi) – hủy kết quả lần chạy này`);
  await c.query(
    `INSERT INTO job_run (job_id, tenant_id, kind, attempt, worker, triggered_by, started_at, finished_at, outcome, records, summary, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now(),$8,$9,$10,$11)`,
    [job.id, job.tenant_id, job.kind, job.attempts, workerId, job.triggered_by, startedAt, ns.run, outcome.records || 0, outcome.summary || null, outcome.error || null]);
  if (ns.status === "dead") await c.query(`INSERT INTO alert (tenant_id, level, topic, message, job_id) VALUES ($1,'error','job',$2,$3)`,
    [job.tenant_id, `Job "${(P.KINDS[job.kind] || {}).name || job.kind}" vào hàng lỗi sau ${job.attempts} lần (${ns.error_kind === "permanent" ? "lỗi vĩnh viễn" : "hết lượt thử"}): ${outcome.error}`, job.id]);
  return ns;
}

/** Job running quá hạn khóa → trả lại hàng đợi (lần chạy đó tính là 1 lần thử). */
async function reap() {
  const { rows } = await pool.query(
    `UPDATE job SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
            last_error = 'Worker không phản hồi (quá hạn khóa)', error_kind = 'temporary', locked_by = NULL, locked_until = NULL, run_at = now(), updated_at = now()
     WHERE status = 'running' AND locked_until < now() RETURNING id, tenant_id, status`);
  for (const r of rows) if (r.status === "dead") await pool.query(`INSERT INTO alert (tenant_id, level, topic, message, job_id) VALUES ($1,'error','job','Job vào hàng lỗi: worker không phản hồi nhiều lần',$2)`, [r.tenant_id, r.id]);
  return rows.length;
}

/** Chạy lại job trong hàng lỗi (người bấm). */
async function retryDead(jobId, actor) {
  const { rowCount } = await pool.query(`UPDATE job SET status = 'queued', attempts = 0, run_at = now(), triggered_by = $2, updated_at = now() WHERE id = $1 AND status = 'dead'`, [jobId, actor]);
  return rowCount === 1;
}
module.exports = { enqueue, claim, claimOne, heartbeat, finish, reap, retryDead };
