-- FINITY server – job nền (§7A) + dữ liệu nạp tầng 4. PostgreSQL ≥ 13.
-- Chạy: psql "$DATABASE_URL" -f migrations/001_init.sql   (hoặc: npm run migrate)
-- Nguyên tắc: mọi bảng có tenant_id; ràng buộc UNIQUE là lớp chống trùng cuối cùng (idempotent kể cả khi code có lỗi).

CREATE SCHEMA IF NOT EXISTS finity;
SET search_path = finity, public;

-- ---------- tenant & kỳ khóa sổ (tối thiểu cho job; tầng 3 đầy đủ làm sau)
CREATE TABLE IF NOT EXISTS tenant (
  id          text PRIMARY KEY,               -- mã DN trong FINITY
  name        text NOT NULL,
  tax_id      text,                           -- MST, dùng để tự nhận hóa đơn mua / bán
  main_bank   text,                           -- mã TK ngân hàng mặc định khi file không ghi
  locked_to   date,                           -- khóa sổ đến hết ngày này: job không ghi dữ liệu có ngày ≤ locked_to
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------- HÀNG ĐỢI JOB
CREATE TABLE IF NOT EXISTS job (
  id            bigserial PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES tenant(id),
  kind          text NOT NULL,                -- 'ingest' | 'recon' | …
  payload       jsonb NOT NULL DEFAULT '{}',
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','dead','cancelled')),
  run_at        timestamptz NOT NULL DEFAULT now(),
  attempts      int NOT NULL DEFAULT 0,
  max_attempts  int NOT NULL DEFAULT 4,       -- 1 lần đầu + 3 lần thử lại (1 → 5 → 30 phút) [GIẢ ĐỊNH, §7A cần chốt]
  dedupe_key    text,                         -- cùng khóa đang chờ/chạy → không tạo job thứ 2
  triggered_by  text NOT NULL DEFAULT 'schedule', -- 'schedule' | 'event:<job id>' | 'user:<id>'
  locked_by     text,
  locked_until  timestamptz,
  last_error    text,
  error_kind    text,                         -- 'temporary' | 'permanent'
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS job_due_idx ON job (run_at) WHERE status = 'queued';
-- chống tạo trùng job đang chờ / đang chạy cùng khóa
CREATE UNIQUE INDEX IF NOT EXISTS job_dedupe_uq ON job (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued','running');
-- KHÓA (tenant, loại job): cùng DN, cùng loại chỉ 1 job 'running' tại một thời điểm
CREATE UNIQUE INDEX IF NOT EXISTS job_one_running_uq ON job (tenant_id, kind) WHERE status = 'running';

-- lịch sử chạy (quy tắc 6)
CREATE TABLE IF NOT EXISTS job_run (
  id           bigserial PRIMARY KEY,
  job_id       bigint NOT NULL REFERENCES job(id),
  tenant_id    text NOT NULL,
  kind         text NOT NULL,
  attempt      int NOT NULL,
  worker       text NOT NULL,
  triggered_by text NOT NULL,
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz,
  outcome      text CHECK (outcome IN ('ok','retry','dead','skipped')),
  records      int NOT NULL DEFAULT 0,
  summary      jsonb,
  error        text
);
CREATE INDEX IF NOT EXISTS job_run_tenant_idx ON job_run (tenant_id, started_at DESC);

-- lịch chạy định kỳ theo DN
CREATE TABLE IF NOT EXISTS schedule (
  tenant_id  text NOT NULL REFERENCES tenant(id),
  kind       text NOT NULL,
  every_min  int NOT NULL CHECK (every_min >= 1),
  enabled    boolean NOT NULL DEFAULT true,
  next_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind)
);

-- ---------- AUDIT LOG (tầng 6) – chuỗi hash: hash = sha256(prev_hash || nội dung chuẩn hóa)
CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial PRIMARY KEY,
  tenant_id  text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  actor      text NOT NULL,                   -- 'job:<id>' | 'user:<id>'
  action     text NOT NULL,
  entity     text,
  entity_id  text,
  detail     jsonb,
  prev_hash  text,
  hash       text NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_tenant_idx ON audit_log (tenant_id, id);

-- ---------- HỘP NHẬN FILE (tầng 4): file CSV chuẩn / XML HĐĐT / JSON API đẩy lên qua API hoặc adapter kéo về
CREATE TABLE IF NOT EXISTS inbox_file (
  id          bigserial PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES tenant(id),
  source      text NOT NULL,                  -- 'upload' | 'bank-api:<mã>' | 'hddt' | …
  name        text NOT NULL,
  sha256      text NOT NULL,
  content     text NOT NULL,
  status      text NOT NULL DEFAULT 'new' CHECK (status IN ('new','done','error')),
  result      jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (tenant_id, sha256)                  -- cùng nội dung nhận 2 lần → 1 bản
);

-- ---------- DỮ LIỆU NẠP (bản ghi chuẩn – cùng định dạng core/finity-core.js)
CREATE TABLE IF NOT EXISTS stmt_line (
  id         bigserial PRIMARY KEY,
  tenant_id  text NOT NULL REFERENCES tenant(id),
  bank       text NOT NULL,
  ext_id     text,                            -- mã GD ngân hàng
  date       date NOT NULL,
  amt        bigint NOT NULL,                 -- đồng, + vào / − ra
  descr      text NOT NULL DEFAULT '',
  ref        text NOT NULL DEFAULT '',
  feed_key   text NOT NULL,                   -- FinityCore.feedKey
  dup_of     bigint REFERENCES stmt_line(id), -- "giữ cả hai"
  match      jsonb,                           -- liên kết chứng từ (do app / người dùng khớp)
  src        text,
  inbox_id   bigint REFERENCES inbox_file(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS stmt_feed_uq ON stmt_line (tenant_id, feed_key) WHERE dup_of IS NULL;

CREATE TABLE IF NOT EXISTS vat_invoice (
  id         bigserial PRIMARY KEY,
  tenant_id  text NOT NULL REFERENCES tenant(id),
  kind       text NOT NULL CHECK (kind IN ('mua','ban')),
  serial     text NOT NULL DEFAULT '',
  no         text NOT NULL,
  date       date NOT NULL,
  mst        text NOT NULL DEFAULT '',
  name       text NOT NULL DEFAULT '',
  net        bigint NOT NULL DEFAULT 0,
  vat        bigint NOT NULL DEFAULT 0,
  total      bigint NOT NULL,
  lookup     text NOT NULL DEFAULT '',
  feed_key   text NOT NULL,
  dup_of     bigint REFERENCES vat_invoice(id),
  match      jsonb,
  src        text,
  inbox_id   bigint REFERENCES inbox_file(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS vat_feed_uq ON vat_invoice (tenant_id, feed_key) WHERE dup_of IS NULL;

-- xung đột chờ người xử lý (cùng khóa, khác số tiền) + bản người dùng đã loại
CREATE TABLE IF NOT EXISTS feed_conflict (
  id         bigserial PRIMARY KEY,
  tenant_id  text NOT NULL REFERENCES tenant(id),
  kind       text NOT NULL CHECK (kind IN ('stmt','vat')),
  feed_key   text NOT NULL,
  money      bigint NOT NULL,
  rec        jsonb NOT NULL,
  old_id     bigint NOT NULL,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  choice     text, note text, resolved_by text, resolved_at timestamptz,
  inbox_id   bigint REFERENCES inbox_file(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS conflict_open_uq ON feed_conflict (tenant_id, kind, feed_key, money) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS feed_rejected (
  tenant_id text NOT NULL, kind text NOT NULL, feed_key text NOT NULL, money bigint NOT NULL,
  PRIMARY KEY (tenant_id, kind, feed_key, money)
);

-- chứng từ nội bộ (đơn bán / bill mua) đồng bộ từ app – đầu vào của khớp 3 nguồn
CREATE TABLE IF NOT EXISTS doc (
  tenant_id  text NOT NULL REFERENCES tenant(id),
  t          text NOT NULL CHECK (t IN ('order','bill')),
  id         text NOT NULL,
  no         text NOT NULL DEFAULT '',
  partner    text NOT NULL DEFAULT '',
  date       date,
  total      bigint NOT NULL,
  no_invoice boolean NOT NULL DEFAULT false,
  pays       jsonb NOT NULL DEFAULT '[]',     -- [{amount, method, linked, refund?}] – cùng định dạng reconcile3
  PRIMARY KEY (tenant_id, t, id)
);

-- ảnh chụp kết quả khớp 3 nguồn (để so "xấu đi")
CREATE TABLE IF NOT EXISTS recon_snapshot (
  id        bigserial PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenant(id),
  job_id    bigint REFERENCES job(id),
  at        timestamptz NOT NULL DEFAULT now(),
  sum       jsonb NOT NULL,
  delta     jsonb NOT NULL,
  rows      jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS recon_tenant_idx ON recon_snapshot (tenant_id, id DESC);

-- việc cần xử lý / cảnh báo cho DN (§7A giám sát)
CREATE TABLE IF NOT EXISTS alert (
  id        bigserial PRIMARY KEY,
  tenant_id text NOT NULL,
  at        timestamptz NOT NULL DEFAULT now(),
  level     text NOT NULL CHECK (level IN ('info','warn','error')),
  topic     text NOT NULL,
  message   text NOT NULL,
  job_id    bigint,
  seen      boolean NOT NULL DEFAULT false
);
