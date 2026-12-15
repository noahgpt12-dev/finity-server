-- v0.9.0: server tự khớp sao kê ↔ chứng từ và HĐ VAT ↔ chứng từ bằng FinityCore.matchStmt / matchVat (cùng thuật toán với app)
SET search_path TO finity;
ALTER TABLE doc
  ADD COLUMN IF NOT EXISTS status      text NOT NULL DEFAULT '',   -- 'Nháp' = không khớp
  ADD COLUMN IF NOT EXISTS partner_tax text NOT NULL DEFAULT '',   -- MST đối tác (khớp HĐ VAT)
  ADD COLUMN IF NOT EXISTS inv_no      text NOT NULL DEFAULT '',   -- số HĐ VAT ghi trên đơn bán
  ADD COLUMN IF NOT EXISTS dlv_date    date,
  -- phiếu thu (đơn) / phiếu chi (bill) kiểu app: [{date, amount, bank, ref, stmt, fromStmt, rDate, rBank, rstmt, rFromStmt}]
  -- có entries → pays tính bằng FinityCore.paysOf; null → dùng cột pays cũ
  ADD COLUMN IF NOT EXISTS entries     jsonb;
ALTER TABLE stmt_line ADD COLUMN IF NOT EXISTS ignore boolean NOT NULL DEFAULT false;
ALTER TABLE vat_invoice ADD COLUMN IF NOT EXISTS ignore boolean NOT NULL DEFAULT false;
