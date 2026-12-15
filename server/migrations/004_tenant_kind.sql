-- v0.11.5: ngành của doanh nghiệp – app dùng để bật đúng các mục (phòng khám, bếp, kho, giá thành...)
ALTER TABLE tenant ADD COLUMN IF NOT EXISTS kind text;
SET search_path = finity, public;
