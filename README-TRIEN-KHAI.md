# Đưa máy chủ FINITY lên Railway

Thư mục này là bản sạch để đưa lên: chỉ có `server/src`, `server/migrations`, `core/finity-core.js`.
Không có `.env`, mật khẩu, `node_modules`. Tạo lại bằng cách chạy lại lệnh dựng thư mục (mục 35 trong THAY-DOI-CAN-CHEP-VE-NGUON.md).

Khi chạy: tạo bảng (migrate) → chạy worker và API trong cùng 1 dịch vụ. API nghe cổng `PORT` do Railway cấp.

Biến môi trường cần đặt trên Railway cho dịch vụ này:
- `DATABASE_URL` = `${{Postgres.DATABASE_URL}}` (tham chiếu tới dịch vụ Postgres trong cùng dự án)
- `CORS_ORIGINS` = `null` (app mở bằng file `index.html` trên máy người dùng)
