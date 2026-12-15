"use strict";
/* Chính sách job (§7A) – hàm thuần, không đụng DB, test được ở mọi nơi.
 * Các số dưới đây là GIẢ ĐỊNH theo §7A, mục "Cần chốt" (số lần thử lại, giãn cách, tần suất). */

const RETRY_DELAYS_MIN = [1, 5, 30];           // thử lại lần 1 → 1 phút, lần 2 → 5 phút, lần 3 → 30 phút [GIẢ ĐỊNH]
const LOCK_MIN = 10;                           // job đang chạy giữ khóa 10 phút; worker gia hạn mỗi 1/3 thời gian; quá hạn → coi như worker chết, trả lại hàng đợi
const KINDS = {
  ingest: { name: "Nạp file trong hộp nhận (CSV chuẩn / XML HĐĐT / JSON API)", everyMin: 15 },
  recon:  { name: "Khớp 3 nguồn + cảnh báo xấu đi", everyMin: 60 },
};
// Quy tắc 5: job đụng tiền KHÔNG được tạo tự động. Danh sách này để chặn cứng ở hàng đợi.
const MONEY_KINDS = ["payout", "payroll-batch", "pay-supplier"];

class JobError extends Error {
  /** kind: 'temporary' (thử lại) | 'permanent' (vào hàng lỗi ngay, báo người phụ trách) */
  constructor(message, kind) { super(message); this.name = "JobError"; this.kind = kind === "permanent" ? "permanent" : "temporary"; }
}
const permanent = msg => new JobError(msg, "permanent");
const temporary = msg => new JobError(msg, "temporary");

/** Phân loại lỗi không phải JobError: lỗi mạng / time-out / DB tạm → tạm; còn lại (lỗi code, dữ liệu sai) → vĩnh viễn để không lặp vô ích. */
function classify(err) {
  if (err && err.kind) return err.kind;
  const code = err && (err.code || ""), msg = String(err && err.message || err || "");
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE)$/.test(code)) return "temporary";
  if (/^(40001|40P01|57P01|53300|08\d{3})$/.test(code)) return "temporary";   // Postgres: serialization, deadlock, admin shutdown, too many connections, connection_exception
  if (/time-?out|timed out|socket hang up/i.test(msg)) return "temporary";
  return "permanent";
}

/** Sau khi chạy: trả về trạng thái tiếp theo của job. now: Date. */
function nextState(job, outcome, now) {
  if (outcome.ok) return { status: "done", run_at: null, attempts: job.attempts, last_error: null, error_kind: null, run: outcome.skipped ? "skipped" : "ok" };
  const attempts = job.attempts;                // đã tính lần vừa chạy (claim tăng attempts)
  const kind = outcome.errorKind || "permanent";
  if (kind === "permanent" || attempts >= job.max_attempts) return { status: "dead", run_at: null, attempts, last_error: outcome.error, error_kind: kind, run: "dead" };
  const d = RETRY_DELAYS_MIN[Math.min(attempts - 1, RETRY_DELAYS_MIN.length - 1)];
  return { status: "queued", run_at: new Date(now.getTime() + d * 60000), attempts, last_error: outcome.error, error_kind: kind, run: "retry" };
}

/** Lịch: lần tới, căn theo bội số chu kỳ để nhiều worker / khởi động lại không lệch lịch; dedupe theo "ô" thời gian. */
function slotOf(now, everyMin) { const ms = everyMin * 60000; return Math.floor(now.getTime() / ms) * ms; }
function scheduleNext(now, everyMin) { return new Date(slotOf(now, everyMin) + everyMin * 60000); }
function scheduleDedupe(kind, now, everyMin) { return `${kind}@${new Date(slotOf(now, everyMin)).toISOString()}`; }

/** Quy tắc 7: dữ liệu có ngày ≤ ngày khóa sổ bị chặn – tách ra để báo, không ghi lùi. */
function splitLocked(recs, lockedTo) {
  if (!lockedTo) return { ok: recs, blocked: [] };
  const lt = typeof lockedTo === "string" ? lockedTo.slice(0, 10) : new Date(lockedTo).toISOString().slice(0, 10);
  const ok = [], blocked = []; for (const r of recs) (String(r.date) <= lt ? blocked : ok).push(r); return { ok, blocked };
}

module.exports = { RETRY_DELAYS_MIN, LOCK_MIN, KINDS, MONEY_KINDS, JobError, permanent, temporary, classify, nextState, slotOf, scheduleNext, scheduleDedupe, splitLocked };
