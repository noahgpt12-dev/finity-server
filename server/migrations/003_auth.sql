-- Tầng 3 – đăng nhập & phân quyền theo DN (v0.11.0). Thay token chung API_TOKEN.
SET search_path = finity, public;

-- Người dùng. Mật khẩu chỉ lưu dạng băm scrypt (không lưu bản rõ). is_admin = quản trị hệ thống: tạo / khóa người dùng, gán vai trò;
-- is_admin KHÔNG tự có quyền xem dữ liệu DN – muốn xem phải được gán vai trò như mọi người (tách quyền).
CREATE TABLE IF NOT EXISTS app_user (
  id            bigserial PRIMARY KEY,
  username      text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9._-]{3,40}$'),
  name          text NOT NULL,
  pw_hash       text NOT NULL,
  is_admin      boolean NOT NULL DEFAULT false,
  active        boolean NOT NULL DEFAULT true,
  must_change   boolean NOT NULL DEFAULT true,       -- mật khẩu tạm: phải đổi trước khi dùng
  failed        int NOT NULL DEFAULT 0,               -- số lần sai liên tiếp
  locked_until  timestamptz,                          -- sai 5 lần → khóa 15 phút
  pw_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Vai trò theo từng DN: xem (chỉ đọc) | ke-toan (nạp, đồng bộ, chạy job) | quan-tri (như ke-toan + khóa sổ)
CREATE TABLE IF NOT EXISTS membership (
  user_id   bigint NOT NULL REFERENCES app_user(id),
  tenant_id text NOT NULL REFERENCES tenant(id),
  role      text NOT NULL CHECK (role IN ('xem','ke-toan','quan-tri')),
  granted_by text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tenant_id)
);

-- Phiên đăng nhập. Chỉ lưu SHA-256 của token; token gốc chỉ nằm ở máy người dùng.
CREATE TABLE IF NOT EXISTS session (
  token_hash text PRIMARY KEY,
  user_id    bigint NOT NULL REFERENCES app_user(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen  timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,                    -- hạn tuyệt đối (7 ngày); không dùng quá 8 giờ thì hết hạn sớm
  revoked    boolean NOT NULL DEFAULT false,
  ip         text
);
CREATE INDEX IF NOT EXISTS session_user_idx ON session (user_id) WHERE NOT revoked;

-- Nhật ký đăng nhập (không thuộc DN nào nên không nằm trong audit_log có chuỗi hash theo DN)
CREATE TABLE IF NOT EXISTS auth_event (
  id       bigserial PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  username text,
  user_id  bigint,
  event    text NOT NULL,     -- login.ok | login.fail | login.locked | logout | password.change | user.create | user.reset | user.active | role.set
  ip       text,
  actor    text,
  detail   jsonb
);
CREATE INDEX IF NOT EXISTS auth_event_at_idx ON auth_event (at DESC);
