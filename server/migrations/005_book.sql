-- v0.11.9: lưu CẢ SỔ của DN trên máy chủ (phòng khám, BHYT, hồ sơ ngành, công trình, vận tải, lưu trú, nghiệp vụ nhập tay, danh mục…)
-- để nhiều người / nhiều máy cùng dùng 1 DN. Chống ghi đè: mỗi lần lưu phải nêu phiên bản đang sửa (baseVersion); lệch → 409.
SET search_path = finity, public;
CREATE TABLE IF NOT EXISTS book (
  tenant_id  text PRIMARY KEY REFERENCES tenant(id) ON DELETE CASCADE,
  version    integer NOT NULL,
  data       jsonb NOT NULL,
  bytes      integer NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- 20 bản gần nhất mỗi DN – lấy lại khi lỡ ghi đè
CREATE TABLE IF NOT EXISTS book_history (
  id         bigserial PRIMARY KEY,
  tenant_id  text NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  version    integer NOT NULL,
  data       jsonb NOT NULL,
  updated_by text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS book_history_t ON book_history (tenant_id, version DESC);
