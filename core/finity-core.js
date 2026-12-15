/* FINITY CORE – tầng 5 (Engine) – khung: KHUNG-7-TANG-HE-THONG.md
 * Quy tắc của lõi:
 *  - Hàm thuần: chỉ nhận dữ liệu vào, trả kết quả ra.
 *  - Không đọc DOM, localStorage hay biến toàn cục của app (S, D).
 *  - Cùng một file chạy được ở trình duyệt (index.html nhúng nguyên văn), ở máy chủ / job, và ở trang test (test/core-test.html).
 * Phiên bản 0.1.0 (15/12/2026): lát cắt 1 – engine lương (payroll), tách từ payrollMonth của index.html, giữ nguyên công thức.
 * Phiên bản 0.8.0 (15/12/2026): thưởng hiện vật sinh bút toán chi phí / phải trả NLĐ (GIẢ ĐỊNH, chờ ghi xuất hiện vật); reconcile3 tách tiền hoàn NV chi hộ (refund).
 * Phiên bản 0.7.0 (15/12/2026): job nền – jobDue, jobAfter (thử lại lũy thừa, tạm dừng), reconDelta, routeFile.
 * Phiên bản 0.6.0 (15/12/2026): xử lý xung đột nạp – conflictDiff, conflictPlan; mergeFeed nhận danh sách bản đã loại (rejected).
 * Phiên bản 0.5.0 (15/12/2026): tầng 4 – CSV chuẩn FINITY (readStdCsv/toStdCsv), XML hóa đơn điện tử (parseInvoiceXML), JSON API ngân hàng mô phỏng (normBankApi), nạp không trùng (mergeFeed).
 * Phiên bản 0.4.0 (15/12/2026): lát cắt 4–7 – kho BQGQ (computeKho), số dư ngân hàng (bankBalances), mã kiểm tra gói chia sẻ (canonJSON, sha256Hex, shareWithIntegrity, verifyShare), engine khớp 3 nguồn MỚI (reconcile3).
 * Phiên bản 0.3.0 (15/12/2026): lát cắt 3 – tờ trình & thưởng (bonusOf, salaryAt, netFor); payroll / autoTxs nhận thẳng inp.decisions, không cần tiêm payAt.
 * Phiên bản 0.2.0 (15/12/2026): lát cắt 2 – ghi sổ tự động (autoTxs) + khấu hao (depSchedule) + khoản vay (loanCalc), tách y hệt.
 */
(function (root) {
  "use strict";
  const DAY = 864e5;
  // ---- tiện ích ngày & số (bản sao y hệt index.html, để lõi không phụ thuộc app)
  function dn(s) { if (!s) return null; if (typeof s === "number") return s; const [y, m, d] = s.slice(0, 10).split("-").map(Number); return Date.UTC(y, m - 1, d) / DAY; }
  function iso(n) { if (n == null || n === "") return ""; return new Date(n * DAY).toISOString().slice(0, 10); }
  function ymd(n) { const d = new Date(n * DAY); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]; }
  function dim(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); } // m 1..12
  function eom(n) { const [y, m] = ymd(n); return Date.UTC(y, m, 0) / DAY; }
  function r0(x) { const a = Math.abs(x); return Math.sign(x) * Math.round(Number(a.toPrecision(15))); }
  function num(v) { if (v === "" || v == null) return 0; const n = typeof v === "number" ? v : Number(String(v).replace(/[.\s]/g, "").replace(",", ".")); return isFinite(n) ? n : 0; }
  function sum(a, f) { let s = 0; for (const x of a) s += f ? f(x) : x; return s; }

  /* ---- ENGINE LƯƠNG
   * payroll(inp, mo)
   *  inp.pay        tham số lương: trần BH, tỷ lệ BH người lao động / DN, giảm trừ, biểu thuế TNCN (S.pay)
   *  inp.employees  danh sách nhân viên (S.employees)
   *  inp.insTypes   [[tài khoản, khóa tỷ lệ BH DN], …] (D.insTypes)
   *  inp.payAccs    tài khoản chi phí lương dùng để tách BH DN đóng (D.payAccs)
   *  inp.decisions  (tùy chọn) tờ trình – khi có thì lương / thưởng tính bằng salaryAt() trong lõi
   *  inp.payAt      (tùy chọn, ưu tiên hơn decisions) hàm (e, mo, ngàyVào, ngàyNghỉ) → {g, ins, bc, bk, bcQ} | null:
   *                 lương theo lịch sử điều chỉnh và thưởng đã duyệt. Được tiêm từ ngoài vào, lõi không tự đọc tờ trình.
   *  mo             {s, e}: ngày đầu và ngày cuối tháng (số ngày kể từ 1970)
   * Trả về {emp, T, dnc, capXH, capTN}, với:
   *  thực lĩnh T.net = lương + thưởng tiền − BHXH − BHYT − BHTN người lao động đóng − thuế TNCN
   *  thuế TNCN theo biểu lũy tiến: Σ max(0, thu nhập tính thuế − ngưỡng bậc) × chênh lệch thuế suất giữa các bậc
   */
  function payroll(inp, mo) {
    const P = inp.pay, payAt = typeof inp.payAt === "function" ? inp.payAt : Array.isArray(inp.decisions) ? (e, mo, J, Lv) => salaryAt(e, mo, J, Lv, inp.decisions) : null;
    const [y, m] = ymd(mo.s); const capXH = num(P.cap_mult) * (mo.s >= dn(P.lcs_date) ? num(P.lcs_new) : num(P.lcs_old)); const capTN = num(P.cap_tn_mult) * num(P.lttv);
    const lo = P.pitLo.map(num), rate = P.pitRate.map(num), inc = rate.map((r, i) => i ? r - rate[i - 1] : r);
    const emp = inp.employees.filter(e => e.code).map(e => {
      const J = dn(e.join), Lv = e.leave ? dn(e.leave) : null; const days = J ? Math.max(0, Math.min(mo.e, Lv ?? mo.e) - Math.max(mo.s, J) + 1) : 0;
      const pa = payAt ? payAt(e, mo, J, Lv) : null;
      const g = days ? (pa ? pa.g : r0(num(e.gross) * days / dim(y, m))) : 0; const insOn = e.ins === "Y" && days >= num(P.min_days); const ins0 = pa ? pa.ins : num(e.insSalary), bc = pa ? pa.bc : 0, bk = pa ? pa.bk : 0, bcQ = pa ? pa.bcQ : 0;
      const bxh = insOn ? Math.min(ins0, capXH) : 0, btn = insOn ? Math.min(ins0, capTN) : 0; // thưởng (bc tiền, bk hiện vật) chịu thuế TNCN, không tính BH
      const ti = Math.max(0, g + bc + bk - bxh * (num(P.xh_nld) + num(P.yt_nld)) - btn * num(P.tn_nld) - num(P.gtbt) - num(e.dependents) * num(P.gtnpt) - num(e.exempt));
      const pit = g || bc || bk ? r0(sum(lo.map((l, i) => Math.max(0, ti - l) * inc[i]))) : 0;
      return { e, days, g, bc, bk, bcQ, bxh, btn, pit, nldIns: bxh * (num(P.xh_nld) + num(P.yt_nld)) + btn * num(P.tn_nld) };
    });
    const sbxh = sum(emp, x => x.bxh), sbtn = sum(emp, x => x.btn);
    const T = { gross: sum(emp, x => x.g), pit: sum(emp, x => x.pit), xh: r0(sbxh * num(P.xh_nld)), yt: r0(sbxh * num(P.yt_nld)), tn: r0(sbtn * num(P.tn_nld)) };
    T.bonus = sum(emp, x => x.bc || 0); T.net = T.gross + T.bonus - T.xh - T.yt - T.tn - T.pit;
    const dnc = {};
    for (const a of inp.payAccs) { const bx = sum(emp.filter(x => String(x.e.acc) === a), x => x.bxh), bt = sum(emp.filter(x => String(x.e.acc) === a), x => x.btn);
      for (const [tk, key] of inp.insTypes) dnc[a + "|" + tk] = r0((key === "tn_dn" ? bt : bx) * num(P[key])); }
    return { emp, T, dnc, capXH, capTN };
  }

  /* ---- TỜ TRÌNH & THƯỞNG (lát cắt 3 – tách y hệt orgBonusOf / empPayAt / orgNet của script phê duyệt)
   * decisions: danh sách tờ trình {type, status, d:{payMonth "YYYY-MM", form "Tiền"|"Hiện vật", src}, applied:{members[], by{mã NV: số tiền}}}
   * Chỉ tờ trình type "reward", status "Đã duyệt", đúng tháng chi và có tên người trong danh sách mới được tính.
   */
  function bonusOf(code, mo, decisions) { const per = iso(mo.s).slice(0, 7), o = { bc: 0, bk: 0, bcQ: 0 }; if (!Array.isArray(decisions)) return o;
    for (const x of decisions) { if (x.type !== "reward" || x.status !== "Đã duyệt" || x.d.payMonth !== per || !(x.applied && x.applied.members || []).includes(code)) continue;
      const a = num((x.applied.by || {})[code]); if (x.d.form === "Tiền") { o.bc += a; if (/3531/.test(x.d.src)) o.bcQ += a; } else if (x.d.form === "Hiện vật") o.bk += a; }
    return o; }
  // lương tháng theo lịch sử điều chỉnh (salHist: mức cũ có hiệu lực đến ngày "until") + thưởng đã duyệt; không có gì thì trả null (dùng lương hiện tại)
  // g = Σ mức lương của từng đoạn × số ngày của đoạn / số ngày trong tháng; lương đóng BH = mức có hiệu lực ngày đầu tháng
  function salaryAt(e, mo, J, Lv, decisions) { const H = (e.salHist || []).filter(x => x.until).slice().sort((a, b) => a.until < b.until ? -1 : 1), b0 = bonusOf(e.code, mo, decisions);
    if (!H.length && !b0.bc && !b0.bk) return null;
    const [y, m] = ymd(mo.s), Dm = dim(y, m), a = Math.max(mo.s, J || mo.s), b = Math.min(mo.e, Lv ?? mo.e); let g = 0;
    if (J && b >= a) { let s = a; for (const x of H) { const u = dn(x.until); if (u < s) continue; const end = Math.min(u, b); g += num(x.gross) * (end - s + 1) / Dm; s = end + 1; if (s > b) break; }
      if (s <= b) g += num(e.gross) * (b - s + 1) / Dm; }
    const ir = H.find(x => dn(x.until) >= mo.s);
    return { g: r0(g), ins: ir ? num(ir.insSalary) : num(e.insSalary), ...b0 }; }
  // thực nhận 1 tháng đủ công cho mức lương g / lương đóng BH ins tại ngày d – dùng khi xét tăng lương; cùng công thức payroll()
  function netFor(P, insTypes, e, g, ins, d) { const capXH = num(P.cap_mult) * (d >= dn(P.lcs_date) ? num(P.lcs_new) : num(P.lcs_old)), capTN = num(P.cap_tn_mult) * num(P.lttv);
    const lo = P.pitLo.map(num), rate = P.pitRate.map(num), inc = rate.map((r, i) => i ? r - rate[i - 1] : r), on = e.ins === "Y";
    const bxh = on ? Math.min(ins, capXH) : 0, btn = on ? Math.min(ins, capTN) : 0, nld = bxh * (num(P.xh_nld) + num(P.yt_nld)) + btn * num(P.tn_nld);
    const ti = Math.max(0, g - nld - num(P.gtbt) - num(e.dependents) * num(P.gtnpt) - num(e.exempt)), pit = r0(sum(lo.map((l, i) => Math.max(0, ti - l) * inc[i])));
    return { net: g - nld - pit, pit, nld, cost: g + sum(insTypes, ([, key]) => (key === "tn_dn" ? btn : bxh) * num(P[key])) }; }

  /* ---- KỲ KẾ TOÁN, KHẤU HAO, KHOẢN VAY (lát cắt 2 – tách y hệt index.html) */
  function edate(n, k) { const [y, m, d] = ymd(n); const t = m - 1 + k; const ny = y + Math.floor(t / 12), nm = ((t % 12) + 12) % 12 + 1; return Date.UTC(ny, nm - 1, Math.min(d, dim(ny, nm))) / DAY; }
  function mdiff(a, b) { const [ya, ma] = ymd(a), [yb, mb] = ymd(b); return (yb - ya) * 12 + mb - ma; } // tháng của b trừ tháng của a
  function fyMonths(namTC) { const f0 = dn(namTC); return [...Array(12)].map((_, i) => { const s = edate(f0, i); return { m: i + 1, s, e: eom(s) }; }); }
  // khấu hao đường thẳng theo ngày (TT 45): mức tháng = nguyên giá / số tháng × số ngày dùng / số ngày trong tháng; không vượt giá trị còn lại
  function depSchedule(a, months) {
    const out = Array(13).fill(0); const cost = num(a.cost), L = num(a.months), J = dn(a.start); if (!a.code || !J || !L) return out;
    const f0 = months[0].s; const per = cost / L; const Q = J >= f0 ? 0 : num(a.accDep0); const R = cost - Q; let acc = 0; const stop = a.stop ? dn(a.stop) : null;
    for (const { m, s, e } of months) {
      const last = stop ? stop - 1 : e; const days = Math.max(0, Math.min(e, last) - Math.max(s, J) + 1);
      const [y, mo] = ymd(e); const v = r0(Math.max(0, Math.min(R - acc, per * days / dim(y, mo)))); out[m] = v; acc += v;
    }
    out.Q = Q; out.R = R; out.per = per; return out;
  }
  // khoản vay: gốc trả đều hoặc cuối kỳ; lãi kỳ k = dư nợ đầu kỳ × lãi suất năm × số ngày trong kỳ / 365
  function loanCalc(l) {
    const E = num(l.principal), G = num(l.term), d0 = dn(l.date), bullet = l.how === "Cuối kỳ"; const L = bullet || !G ? 0 : r0(E / G);
    const bal = X => { if (!d0 || X < d0) return 0; const [, , dd] = ymd(d0), [, , dx] = ymd(X); const n = Math.max(0, Math.min(G, mdiff(d0, X) - (dx < dd ? 1 : 0))); return n >= G ? 0 : bullet ? E : E - L * n; };
    const at = s => { const k = mdiff(d0, s); if (!d0 || k < 1 || k > G) return null; const pay = edate(d0, k); const bb = bullet ? E : E - L * (k - 1);
      const it = r0(bb * num(l.rate) * (pay - edate(d0, k - 1)) / 365); const pr = bullet ? (k === G ? E : 0) : (k === G ? E - L * (G - 1) : L); return { pay, it, pr, k }; };
    return { E, G, L, d0, bullet, bal, at, tkVay: l.type === "Dài hạn" ? "34112" : "34111" };
  }

  /* ---- ENGINE GHI SỔ TỰ ĐỘNG (lát cắt 2)
   * autoTxs(inp) → danh sách nghiệp vụ tự sinh (khấu hao, giải ngân / trả lãi / trả gốc vay, bảng lương, trả lương, nộp BH, thuế TNCN)
   *  inp.months     kỳ kế toán 12 tháng (fyMonths)
   *  inp.autoDen    chỉ sinh nghiệp vụ có ngày ≤ mốc này (số ngày)
   *  inp.assets, inp.loans, inp.bills (chỉ dùng bill lãi vay 6351 để bỏ lãi dự kiến khi đã có lãi thực tế)
   *  inp.pay, inp.employees, inp.insTypes, inp.payAccs, inp.payAt  – như payroll()
   *  inp.payFrom    (tùy chọn) "YYYY-MM-DD": không ghi bảng lương các tháng kết thúc trước ngày này
   * Mỗi nghiệp vụ: {src, date, doc, code, desc, net, drO?, crO?, partner?, product?, act?, dept?, contract?, id}
   */
  function autoTxs(inp) {
    const months = inp.months, AD = inp.autoDen, out = [];
    const push = t => { if (t.net && dn(t.date) <= AD) out.push(t); };
    for (const a of inp.assets) { if (!a.code) continue; const sc = depSchedule(a, months);
      for (const mo of months) push({ src: "TSCĐ", date: iso(mo.e), doc: `KH${String(ymd(mo.e)[1]).padStart(2, "0")}-${a.code}`, code: "TS04", desc: `Khấu hao ${a.name} – T${ymd(mo.e)[1]}`, net: sc[mo.m], drO: String(a.tkcp), crO: String(a.tkhm), product: a.product, act: a.act, dept: a.dept }); }
    const f0 = months[0].s, f1 = edate(f0, 12);
    for (const l of inp.loans) { if (!l.code) continue; const c = loanCalc(l); if (!c.d0) continue;
      if (c.d0 >= f0 && c.d0 < f1) push({ src: "Khoản vay", date: iso(c.d0), doc: l.code, code: l.type === "Dài hạn" ? "VY02" : "VY01", desc: `Giải ngân ${l.code}`, net: c.E, partner: l.lender, drO: String(l.cashAcc), crO: c.tkVay });
      for (const mo of months) { const r = c.at(mo.s); if (!r) continue;
        // lãi dự kiến: bỏ qua nếu tháng đó đã có bill lãi thực tế gắn với khoản vay này
        if (!inp.bills.some(b => b.cat === "6351" && b.loan === l.code && b.date && b.date.slice(0, 7) === iso(r.pay).slice(0, 7)))
          push({ src: "Khoản vay", date: iso(r.pay), doc: l.code, code: "VY05", desc: `Trả lãi ${l.code} kỳ T${ymd(r.pay)[1]} (dự kiến theo lịch)`, net: r.it, partner: l.lender, crO: String(l.cashAcc) });
        push({ src: "Khoản vay", date: iso(r.pay), doc: l.code, code: l.type === "Dài hạn" ? "VY04" : "VY03", desc: `Trả gốc ${l.code} kỳ T${ymd(r.pay)[1]}`, net: r.pr, partner: l.lender, drO: c.tkVay, crO: String(l.cashAcc) }); } }
    const P = inp.pay;
    for (const mo of months) { if (inp.payFrom && iso(mo.e) < inp.payFrom) continue; const pr = payroll(inp, mo); const m = ymd(mo.e)[1]; const doc = "BL" + String(m).padStart(2, "0"); const de = iso(mo.e);
      for (const x of pr.emp) { push({ src: "Bảng lương", date: de, doc, code: "LG01", desc: `Lương T${m} – ${x.e.name}`, net: x.g, drO: String(x.e.acc), crO: "334", product: x.e.product, act: x.e.act, dept: x.e.dept, contract: x.e.contract });
        if (x.bc - (x.bcQ || 0) > 0) push({ src: "Bảng lương", date: de, doc, code: "LG01", desc: `Thưởng T${m} – ${x.e.name}`, net: x.bc - (x.bcQ || 0), drO: String(x.e.acc), crO: "334", product: x.e.product, act: x.e.act, dept: x.e.dept, contract: x.e.contract });
        if (x.bcQ) push({ src: "Bảng lương", date: de, doc, code: "LG01", desc: `Thưởng T${m} từ quỹ khen thưởng – ${x.e.name}`, net: x.bcQ, drO: "3531", crO: "334" });
        // v0.8.0 – thưởng hiện vật: ghi nhận chi phí + phải trả NLĐ (GIẢ ĐỊNH: vào TK chi phí lương của NV, như thưởng tiền) [Rà TT 99].
        // Bút toán trả bằng hiện vật (Nợ 334 / Có 156, 155… hoặc doanh thu nội bộ + giá vốn) KHÔNG tự sinh – tùy hiện vật, kế toán ghi tay; TK 334 còn dư Có = giá trị hiện vật đến khi ghi.
        if (x.bk) push({ src: "Bảng lương", date: de, doc, code: "LG01", desc: `Thưởng hiện vật T${m} – ${x.e.name} (chờ ghi xuất hiện vật)`, net: x.bk, drO: String(x.e.acc), crO: "334", product: x.e.product, act: x.e.act, dept: x.e.dept, contract: x.e.contract }); }
      for (const a of inp.payAccs) for (const [tk, key, lab] of inp.insTypes) push({ src: "Bảng lương", date: de, doc, code: "LG04", desc: `Trích ${lab} DN – ${a} – T${m}`, net: pr.dnc[a + "|" + tk], drO: a, crO: tk });
      for (const [code, tk, k] of [["LG08", "3383", "xh"], ["LG09", "3384", "yt"], ["LG10", "3386", "tn"], ["LG11", "3335", "pit"]]) push({ src: "Bảng lương", date: de, doc, code, desc: `Khấu trừ lương T${m} – ${tk}`, net: pr.T[k], drO: "334", crO: tk });
      if (P.auto_pay === "Có") { const [y, mm] = ymd(mo.e); const pd = iso(Date.UTC(y, mm, num(P.payday)) / DAY), bd = iso(Date.UTC(y, mm, num(P.bhday)) / DAY);
        const t = tk => sum(inp.payAccs, a => pr.dnc[a + "|" + tk]);
        const p1 = num(P.dot1_pct) > 0 ? r0(pr.T.net * Math.min(1, num(P.dot1_pct))) : 0; // trả lương nhiều đợt (Điều 97 BLLĐ 2019)
        if (p1) { const [y1, m1] = ymd(mo.s); push({ src: "Bảng lương", date: iso(Date.UTC(y1, m1 - 1, Math.min(num(P.dot1_day) || 15, dim(y1, m1))) / DAY), doc, code: "LG12", desc: `Trả lương T${m} – đợt 1`, net: p1 }); }
        push({ src: "Bảng lương", date: pd, doc, code: "LG12", desc: p1 ? `Trả lương T${m} – đợt cuối` : `Trả lương T${m}`, net: pr.T.net - p1 });
        push({ src: "Bảng lương", date: bd, doc, code: "LG13", desc: `Nộp BHXH T${m}`, net: t("3383") + pr.T.xh });
        push({ src: "Bảng lương", date: bd, doc, code: "LG13", desc: `Nộp BHYT T${m}`, net: t("3384") + pr.T.yt, drO: "3384" });
        push({ src: "Bảng lương", date: bd, doc, code: "LG13", desc: `Nộp BHTN T${m}`, net: t("3386") + pr.T.tn, drO: "3386" });
        push({ src: "Bảng lương", date: bd, doc, code: "LG14", desc: `Nộp KPCĐ T${m}`, net: t("3382") });
        push({ src: "Bảng lương", date: bd, doc, code: "TH05", desc: `Nộp thuế TNCN T${m}`, net: pr.T.pit }); } }
    out.forEach((t, i) => t.id = "A" + (i + 1));
    return out;
  }

  /* ---- KHO – GIÁ BÌNH QUÂN GIA QUYỀN CẢ THÁNG (lát cắt 4 – tách y hệt computeKho)
   * computeKho(all, months, products)
   *  all       nghiệp vụ đã chuẩn hóa (prep): {product, hk "N" nhập | "X" xuất có giá | "B" xuất theo giá bình quân, qty, gtk giá trị, d, thang 1..12 | 0}
   *  products  danh mục hàng; chỉ mã managed === "Y" được theo dõi kho
   * Đơn giá BQ tháng m = (giá trị tồn đầu + nhập − xuất có giá) / (SL tồn đầu + nhập − xuất có giá); SL ≤ 0 thì giữ đơn giá tháng trước
   */
  function computeKho(all, months, products) {
    const f0 = months[0].s; const K = {};
    for (const p of products) if (p.managed === "Y") K[p.code] = { q0: 0, v0: 0, qin: Array(13).fill(0), vin: Array(13).fill(0), qx: Array(13).fill(0), vx: Array(13).fill(0), qb: Array(13).fill(0), avg: Array(13).fill(0), vb: Array(13).fill(0), qc: Array(13).fill(0), vc: Array(13).fill(0) };
    for (const t of all) { const k = K[t.product]; if (!k || !t.hk) continue; const q = num(t.qty);
      if (t.d != null && t.d < f0) { if (t.hk === "N") { k.q0 += q; k.v0 += t.gtk; } else if (t.hk === "X") { k.q0 -= q; k.v0 -= t.gtk; } else k.q0 -= q; continue; }
      if (!t.thang) continue; const m = t.thang;
      if (t.hk === "N") { k.qin[m] += q; k.vin[m] += t.gtk; } else if (t.hk === "X") { k.qx[m] += q; k.vx[m] += t.gtk; } else k.qb[m] += q; }
    for (const k of Object.values(K)) { k.qc[0] = k.q0; k.vc[0] = k.v0; k.avg[0] = k.q0 > 0 ? r0(k.v0 / k.q0) : 0;
      for (let m = 1; m <= 12; m++) { const qa = k.qc[m - 1] + k.qin[m] - k.qx[m], va = k.vc[m - 1] + k.vin[m] - k.vx[m];
        k.avg[m] = qa <= 0 ? k.avg[m - 1] : r0(va / qa); k.vb[m] = k.qb[m] * k.avg[m]; k.qc[m] = qa - k.qb[m]; k.vc[m] = va - k.vb[m]; } }
    return K;
  }

  /* ---- SỐ DƯ TỪNG TÀI KHOẢN NGÂN HÀNG (lát cắt 5 – tách y hệt bankBalances)
   * bankBalances({lines, bankAccs, f0, to, main})
   *  lines  dòng sổ {acc, d, dr, cr, bank}; chỉ dùng TK 112*. Dòng không gắn TK ngân hàng → tính vào TK chính (main)
   *  Đầu kỳ TK chính = số dư sổ 112 trước f0 − đầu kỳ các TK khác; cuối kỳ = đầu kỳ + vào − ra
   */
  function bankBalances(inp) {
    const f0 = inp.f0, to = inp.to, main = inp.main; const rows = inp.bankAccs.map(b => ({ b, open: num(b.open), inn: 0, outF: 0 }));
    const by = Object.fromEntries(rows.map(r => [r.b.code, r])); let led0 = 0, ledC = 0;
    for (const l of inp.lines) { if (!l.acc.startsWith("112")) continue; if (l.d < f0) { led0 += l.dr - l.cr; continue; } if (l.d > to) continue; ledC += l.dr - l.cr;
      const r = by[l.bank] || by[main]; if (r) { r.inn += l.dr; r.outF += l.cr; } }
    const otherOpen = sum(rows.filter(r => r.b.code !== main), r => r.open); if (by[main]) by[main].open = led0 - otherOpen;
    for (const r of rows) r.close = r.open + r.inn - r.outF;
    return { rows, led: led0 + ledC };
  }

  /* ---- MÃ KIỂM TRA GÓI CHIA SẺ (lát cắt 6 – tách y hệt; Mạng lưới dùng cùng thuật toán)
   * Chỉ phát hiện file bị sửa tay / hỏng khi truyền – KHÔNG phải chữ ký số.
   */
  function canonJSON(v) { if (Array.isArray(v)) return "[" + v.map(canonJSON).join(",") + "]";
    if (v && typeof v === "object") return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canonJSON(v[k])).join(",") + "}";
    return JSON.stringify(v ?? null); }
  function sha256Hex(str) {
    const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const b = new TextEncoder().encode(str), L = b.length, n = ((L + 9 + 63) >> 6) << 6, m = new Uint8Array(n); m.set(b); m[L] = 0x80;
    const dv = new DataView(m.buffer); dv.setUint32(n - 4, (L * 8) >>> 0); dv.setUint32(n - 8, Math.floor(L / 0x20000000));
    const w = new Uint32Array(64), rr = (x, k) => (x >>> k) | (x << (32 - k));
    for (let i = 0; i < n; i += 64) {
      for (let t = 0; t < 16; t++) w[t] = dv.getUint32(i + t * 4);
      for (let t = 16; t < 64; t++) { const x = w[t - 15], y = w[t - 2]; w[t] = (w[t - 16] + (rr(x, 7) ^ rr(x, 18) ^ (x >>> 3)) + w[t - 7] + (rr(y, 17) ^ rr(y, 19) ^ (y >>> 10))) | 0; }
      let [A, B, C, D, E, F, G, X] = H;
      for (let t = 0; t < 64; t++) { const t1 = (X + (rr(E, 6) ^ rr(E, 11) ^ rr(E, 25)) + ((E & F) ^ (~E & G)) + K[t] + w[t]) | 0, t2 = ((rr(A, 2) ^ rr(A, 13) ^ rr(A, 22)) + ((A & B) ^ (A & C) ^ (B & C))) | 0;
        X = G; G = F; F = E; E = (D + t1) | 0; D = C; C = B; B = A; A = (t1 + t2) | 0; }
      [A, B, C, D, E, F, G, X].forEach((v, j) => { H[j] = (H[j] + v) | 0; });
    }
    return H.map(x => (x >>> 0).toString(16).padStart(8, "0")).join("");
  }
  function shareWithIntegrity(p) { const o = JSON.parse(JSON.stringify(p)); delete o.integrity; o.integrity = { alg: "SHA-256", over: "JSON chuẩn hóa (khóa sắp xếp), bỏ trường integrity", hash: sha256Hex(canonJSON(o)) }; return o; }
  function verifyShare(p) { if (!p || !p.integrity || !p.integrity.hash) return "none"; const o = JSON.parse(JSON.stringify(p)); delete o.integrity; delete o._integrity; return sha256Hex(canonJSON(o)) === p.integrity.hash ? "ok" : "bad"; }

  /* ---- ENGINE KHỚP 3 NGUỒN (lát cắt 7 – MỚI, chỉ đọc, không sửa dữ liệu)
   * Đối chiếu từng chứng từ nội bộ (đơn bán / bill mua) với (2) hóa đơn điện tử và (3) giao dịch ngân hàng,
   * dựa trên các liên kết khớp đã có trong app (khớp hóa đơn VAT, khớp sao kê – tự động hoặc bằng tay).
   * reconcile3({docs, vatInv, stmt, tol})
   *  docs    [{t:"order"|"bill", id, no, partner, date, total (gồm VAT), noInvoice?:true (không cần hóa đơn), pays:[{amount, method:"bank"|"cash"|"nv", linked:bool, refund?:true (hoàn tiền NV chi hộ)}]}]
   *  vatInv  [{id, kind "mua"|"ban", no, total, match:{t,id}|null, ignore}]
   *  stmt    [{id, amt (+ vào / − ra), match|null, ignore}]
   *  tol     sai số tiền cho phép (đồng) – GIẢ ĐỊNH mặc định 1 đồng, cùng mức khớp hóa đơn VAT đang dùng
   * Trả về {rows, orphanInv, orphanStmt, sum}; mỗi row có status:
   *  "Khớp 3 nguồn"            có hóa đơn đúng tiền + đã thanh toán đủ + mọi khoản qua ngân hàng đã có trên sao kê
   *  "Lệch tiền hóa đơn"        |tổng hóa đơn − tổng chứng từ| > tol
   *  "Thiếu hóa đơn"            chưa khớp được hóa đơn điện tử (bỏ qua nếu noInvoice)
   *  "Chưa thanh toán" / "Thanh toán một phần" / "Thanh toán vượt"
   *  "Tiền chưa có trên sao kê"  có khoản thu/chi qua ngân hàng chưa khớp dòng sao kê
   * Một chứng từ có thể có nhiều vấn đề: issues[] liệt kê đủ, status = vấn đề đầu tiên theo thứ tự trên.
   */
  function reconcile3(inp) {
    const tol = inp.tol ?? 1, inv = {}; for (const v of inp.vatInv || []) if (v.match && !v.ignore) (inv[v.match.t + "|" + v.match.id] = inv[v.match.t + "|" + v.match.id] || []).push(v);
    const rows = (inp.docs || []).map(d => {
      const iv = inv[d.t + "|" + d.id] || [], invTotal = sum(iv, v => num(v.total)), pays = d.pays || [];
      const paid = sum(pays.filter(p => !p.refund), p => num(p.amount)), bank /* refund: công ty hoàn tiền cho NV đã chi hộ – không tính thêm vào đã trả, chỉ kiểm có trên sao kê */ = pays.filter(p => p.method === "bank"), unlinked = bank.filter(p => !p.linked);
      const issues = [];
      if (iv.length && Math.abs(invTotal - d.total) > tol) issues.push("Lệch tiền hóa đơn");
      if (!iv.length && !d.noInvoice) issues.push("Thiếu hóa đơn");
      if (paid <= tol && d.total > tol) issues.push("Chưa thanh toán"); else if (paid < d.total - tol) issues.push("Thanh toán một phần"); else if (paid > d.total + tol) issues.push("Thanh toán vượt");
      if (unlinked.length) issues.push("Tiền chưa có trên sao kê");
      return { t: d.t, id: d.id, no: d.no || "", partner: d.partner || "", date: d.date || "", total: d.total, inv: iv.map(v => v.no || v.id), invTotal, paid, paidBank: sum(bank, p => num(p.amount)), unlinkedBank: sum(unlinked, p => num(p.amount)),
        issues, status: issues[0] || "Khớp 3 nguồn" };
    });
    const orphanInv = (inp.vatInv || []).filter(v => !v.match && !v.ignore), orphanStmt = (inp.stmt || []).filter(l => !l.match && !l.ignore && num(l.amt));
    const cnt = {}; for (const r of rows) cnt[r.status] = (cnt[r.status] || 0) + 1;
    return { rows, orphanInv, orphanStmt, sum: { docs: rows.length, ok: cnt["Khớp 3 nguồn"] || 0, byStatus: cnt, orphanInv: orphanInv.length, orphanStmt: orphanStmt.length } };
  }

  /* ====================== TẦNG 4 – TÍCH HỢP / NẠP DỮ LIỆU (v0.5.0) ======================
   * Mọi nguồn → cùng 1 bản ghi chuẩn → cùng 1 bộ nạp chống trùng:
   *   CSV chuẩn FINITY (STD_CSV) · XML hóa đơn điện tử · JSON phản hồi API ngân hàng (mô phỏng)
   * Bản ghi chuẩn:
   *   sao kê  {extId, bank, date "YYYY-MM-DD", amt (+ vào / − ra, số nguyên đồng), desc, ref}
   *   hóa đơn {kind "mua"|"ban", serial, no, date, mst, name, net, vat, total, lookup}
   * Không có hàm nào ở đây gọi mạng hay chuyển tiền.
   */
  const STD_CSV = {
    stmt: { name: "FINITY-SAOKE-v1", cols: ["ma_gd_nh", "tk_ngan_hang", "ngay", "so_tien", "noi_dung", "so_tham_chieu"], need: ["ngay", "so_tien"],
      note: "so_tien: số nguyên đồng, dương = tiền vào, âm = tiền ra, không dấu chấm/phẩy ngăn nghìn. ngay: YYYY-MM-DD. ma_gd_nh: mã giao dịch duy nhất do ngân hàng cấp (nên có để chống trùng)." },
    vat: { name: "FINITY-HOADON-v1", cols: ["loai", "ky_hieu", "so_hd", "ngay_lap", "mst_doi_tac", "ten_doi_tac", "tien_chua_thue", "tien_thue", "tong_thanh_toan", "ma_tra_cuu"], need: ["loai", "so_hd", "ngay_lap", "tong_thanh_toan"],
      note: "loai: mua | ban. Tiền: số nguyên đồng. ngay_lap: YYYY-MM-DD. tong_thanh_toan = tien_chua_thue + tien_thue (lệch quá 1 đồng → lỗi)." },
  };
  function parseCSV(text) {
    const s = String(text || "").replace(/^﻿/, "").replace(/\r\n?/g, "\n"), first = s.split("\n")[0] || "";
    const dl = first.includes("\t") ? "\t" : first.split(";").length > first.split(",").length ? ";" : ",";
    const rows = []; let row = [], cur = "", q = false;
    for (let i = 0; i < s.length; i++) { const ch = s[i];
      if (q) { if (ch === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; continue; }
      if (ch === '"') q = true; else if (ch === dl) { row.push(cur); cur = ""; } else if (ch === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; } else cur += ch; }
    if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(r => r.some(x => String(x).trim() !== "")).map(r => r.map(x => String(x).trim()));
  }
  const isoDate = v => { const t = String(v || "").trim(); let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/); if (!m) { const k = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); if (k) m = [0, k[3], k[2].padStart(2, "0"), k[1].padStart(2, "0")]; }
    if (!m) return ""; const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? `${m[1]}-${m[2]}-${m[3]}` : ""; };
  const intVnd = v => { const t = String(v ?? "").trim(); return /^-?\d+$/.test(t) ? Number(t) : NaN; };
  /* readStdCsv(kind "stmt"|"vat", text, defaults{bank}) → {recs, errors[{line, msg}]}
   * Chặt: dòng tiêu đề phải đúng tên cột (thứ tự tùy ý, thiếu cột bắt buộc → lỗi cả file). Dòng lỗi bị loại, không đoán. */
  function readStdCsv(kind, text, defaults) {
    const spec = STD_CSV[kind], rows = parseCSV(text), errors = [], recs = []; if (!spec) return { recs, errors: [{ line: 0, msg: "Loại file không hỗ trợ" }] };
    if (!rows.length) return { recs, errors: [{ line: 0, msg: "File rỗng" }] };
    const head = rows[0].map(x => x.toLowerCase()), ix = Object.fromEntries(spec.cols.map(c => [c, head.indexOf(c)]));
    const miss = spec.need.filter(c => ix[c] < 0); if (miss.length) return { recs, errors: [{ line: 1, msg: `Thiếu cột bắt buộc: ${miss.join(", ")} (định dạng ${spec.name})` }] };
    const unk = head.filter(h => h && !spec.cols.includes(h)); if (unk.length) errors.push({ line: 1, msg: `Bỏ qua cột lạ: ${unk.join(", ")}` });
    rows.slice(1).forEach((r, i) => { const line = i + 2, g = c => ix[c] >= 0 ? (r[ix[c]] ?? "") : "", bad = m => errors.push({ line, msg: m });
      if (kind === "stmt") { const date = isoDate(g("ngay")), amt = intVnd(g("so_tien")), bank = g("tk_ngan_hang") || (defaults && defaults.bank) || "";
        if (!date) return bad(`ngay "${g("ngay")}" không đúng YYYY-MM-DD`); if (!Number.isFinite(amt) || !amt) return bad(`so_tien "${g("so_tien")}" phải là số nguyên đồng khác 0`); if (!bank) return bad("thiếu tk_ngan_hang");
        recs.push({ extId: g("ma_gd_nh"), bank, date, amt, desc: g("noi_dung"), ref: g("so_tham_chieu") }); }
      else { const kd = g("loai").toLowerCase(), date = isoDate(g("ngay_lap")), net = g("tien_chua_thue") === "" ? 0 : intVnd(g("tien_chua_thue")), vat = g("tien_thue") === "" ? 0 : intVnd(g("tien_thue")), total = intVnd(g("tong_thanh_toan"));
        if (kd !== "mua" && kd !== "ban") return bad(`loai "${g("loai")}" phải là mua hoặc ban`); if (!g("so_hd")) return bad("thiếu so_hd"); if (!date) return bad(`ngay_lap "${g("ngay_lap")}" không đúng YYYY-MM-DD`);
        if (![net, vat, total].every(Number.isFinite)) return bad("tiền phải là số nguyên đồng"); if ((net || vat) && Math.abs(net + vat - total) > 1) return bad(`tong_thanh_toan ${total} ≠ ${net} + ${vat}`);
        recs.push({ kind: kd, serial: g("ky_hieu"), no: g("so_hd"), date, mst: g("mst_doi_tac"), name: g("ten_doi_tac"), net: net || total - vat, vat, total, lookup: g("ma_tra_cuu") }); } });
    return { recs, errors };
  }
  function toStdCsv(kind, recs) { const spec = STD_CSV[kind], q = v => { const t = String(v ?? ""); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
    const map = kind === "stmt" ? r => [r.extId, r.bank, r.date, r.amt, r.desc, r.ref] : r => [r.kind, r.serial, r.no, r.date, r.mst, r.name, r.net, r.vat, r.total, r.lookup];
    return [spec.cols.join(",")].concat(recs.map(r => map(r).map(q).join(","))).join("\n") + "\n"; }
  /* parseInvoiceXML(xml, kind, myMst) – XML hóa đơn điện tử theo cấu trúc HDon/DLHDon (TTChung, NDHDon/NBan, NMua, TToan) [Rà QĐ 1450/QĐ-TCT].
   * kind bỏ trống → tự xác định: MST người bán = myMst → "ban", ngược lại "mua". Đọc bằng tách thẻ (không cần DOM, chạy được ở server). */
  function parseInvoiceXML(xml, kind, myMst) {
    const s = String(xml || ""), tag = (src, t) => { const m = src.match(new RegExp(`<(?:\\w+:)?${t}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${t}>`)); return m ? m[1].trim() : ""; };
    const ent = v => v.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    const dl = tag(s, "DLHDon"); if (!dl) return { rec: null, error: "Không thấy thẻ DLHDon – không phải XML hóa đơn điện tử" };
    const tc = tag(dl, "TTChung"), nd = tag(dl, "NDHDon"), nb = tag(nd, "NBan"), nm = tag(nd, "NMua"), tt = tag(nd, "TToan");
    const n = v => { const x = Number(String(v).replace(/,/g, "")); return Number.isFinite(x) ? Math.round(x) : NaN; };
    const sellerMst = ent(tag(nb, "MST")), buyerMst = ent(tag(nm, "MST")), k = kind || (myMst && sellerMst.replace(/\D/g, "") === String(myMst).replace(/\D/g, "") ? "ban" : "mua");
    const total = n(tag(tt, "TgTTTBSo")), vat = tag(tt, "TgTThue") === "" ? 0 : n(tag(tt, "TgTThue")), net = tag(tt, "TgTCThue") === "" ? total - vat : n(tag(tt, "TgTCThue"));
    const rec = { kind: k, serial: ent(tag(tc, "KHMSHDon") + tag(tc, "KHHDon")), no: ent(tag(tc, "SHDon")), date: isoDate(tag(tc, "NLap")), mst: k === "ban" ? buyerMst : sellerMst, name: ent(tag(k === "ban" ? nm : nb, "Ten")), net, vat, total, lookup: ent(tag(s, "MCCQT")) };
    if (!rec.no || !rec.date || !Number.isFinite(total)) return { rec: null, error: "Thiếu số hóa đơn / ngày lập / tổng thanh toán" };
    return { rec, error: "" };
  }
  /* normBankApi(json, bank) – phản hồi API ngân hàng (MÔ PHỎNG, định dạng FINITY-BANKAPI-v1):
   * {account, transactions:[{transactionId, bookingDate, amount, creditDebitIndicator "CRDT"|"DBIT", description, reference}]}
   * Ngân hàng thật mỗi nơi 1 định dạng → mỗi ngân hàng 1 hàm chuyển đổi về đúng bản ghi chuẩn này. */
  function normBankApi(json, bank) {
    const o = typeof json === "string" ? JSON.parse(json) : json, recs = [], errors = [];
    (o && o.transactions || []).forEach((t, i) => { const date = isoDate(t.bookingDate), a = Math.round(Math.abs(Number(t.amount))), sign = t.creditDebitIndicator === "DBIT" ? -1 : t.creditDebitIndicator === "CRDT" ? 1 : 0;
      if (!date || !a || !sign) { errors.push({ line: i + 1, msg: `giao dịch ${t.transactionId || i + 1}: thiếu ngày / số tiền / chiều nợ-có` }); return; }
      recs.push({ extId: String(t.transactionId || ""), bank: bank || o.account || "", date, amt: sign * a, desc: t.description || "", ref: t.reference || "" }); });
    return { recs, errors, cursor: o && o.nextCursor || "" };
  }
  /* mergeFeed(kind, existing, incoming) – nạp không trùng (idempotent): nạp lại cùng 1 file/lần gọi API → 0 dòng mới.
   * Khóa: sao kê = bank|extId nếu có extId, ngược lại bank|ngày|số tiền|tham chiếu|nội dung; hóa đơn = loại|MST|ký hiệu|số (bỏ số 0 đầu).
   * Cùng khóa mà khác số tiền → conflict (không ghi đè, để người xem). */
  function feedKey(kind, r) { const nz = v => String(v || "").replace(/\D/g, "").replace(/^0+/, "");
    return kind === "stmt" ? (r.extId ? r.bank + "|#" + r.extId : [r.bank, r.date, r.amt, r.ref, r.desc].join("|")) : [r.kind, nz(r.mst), String(r.serial || "").toUpperCase(), nz(r.no)].join("|"); }
  function mergeFeed(kind, existing, incoming, rejected) {
    const have = new Map(), rej = new Set((rejected || []).map(x => x.key + "|" + x.money)); for (const e of existing || []) { have.set(feedKey(kind, e), e); if (kind === "stmt" && e.extId) have.set([e.bank, e.date, num(e.amt), e.ref, e.desc].join("|"), e); }
    const add = [], dup = [], conflict = [], money = r => kind === "stmt" ? num(r.amt) : num(r.total);
    for (const r of incoming || []) { const k = feedKey(kind, r), old = have.get(k) || (kind === "stmt" ? have.get([r.bank, r.date, r.amt, r.ref, r.desc].join("|")) : null);
      if (old) { (money(old) === money(r) || rej.has(k + "|" + money(r)) ? dup : conflict).push({ rec: r, old }); continue; } /* rej: bản đã từng bị người dùng loại ("giữ bản đã có") → coi là trùng, không hỏi lại */ have.set(k, r); add.push(r); }
    return { add, dup, conflict };
  }

  /* XỬ LÝ XUNG ĐỘT NẠP (v0.6.0) – cùng khóa, khác số tiền: người dùng chọn, máy không tự quyết.
   * conflictDiff(kind, old, rec) → [{f, label, old, new, diff}]  (so từng trường chuẩn)
   * conflictPlan(kind, old, rec, choice) → {patch, add, unmatch, note}
   *   "keep"    giữ bản đã có              → không đổi gì
   *   "replace" dùng bản mới              → patch các trường chuẩn của bản cũ; gỡ khớp cũ (số tiền đổi thì khớp cũ không còn đúng)
   *   "both"    giữ cả hai (2 giao dịch thật khác nhau bị trùng mã) → thêm bản mới, đánh dấu dupOf để lần nạp sau không báo lại
   */
  const CF_FIELDS = { stmt: [["date", "Ngày"], ["amt", "Số tiền"], ["desc", "Nội dung"], ["ref", "Tham chiếu"], ["extId", "Mã GD ngân hàng"], ["bank", "Tài khoản"]],
    vat: [["date", "Ngày lập"], ["net", "Tiền chưa thuế"], ["vat", "Tiền thuế"], ["total", "Tổng thanh toán"], ["name", "Tên đối tác"], ["mst", "MST"], ["serial", "Ký hiệu"], ["no", "Số HĐ"], ["lookup", "Mã tra cứu"]] };
  function conflictDiff(kind, old, rec) { const money = new Set(["amt", "net", "vat", "total"]);
    return CF_FIELDS[kind].map(([f, label]) => { const o = money.has(f) ? num(old[f]) : String(old[f] ?? ""), n = money.has(f) ? num(rec[f]) : String(rec[f] ?? "");
      const empty = !money.has(f) && n === "" && o !== ""; // file moi khong co gia tri → khong tinh la khac, khong xoa du lieu dang co
      return { f, label, old: o, new: n, diff: !empty && o !== n, empty }; }); }
  function conflictPlan(kind, old, rec, choice) {
    if (choice === "keep") return { patch: null, add: null, unmatch: false, note: "Giữ bản đã có" };
    if (choice === "replace") { const patch = {}; for (const d of conflictDiff(kind, old, rec)) if (d.diff) patch[d.f] = d.new;
      return { patch, add: null, unmatch: !!old.match, note: "Dùng bản mới: " + Object.keys(patch).join(", ") }; }
    if (choice === "both") return { patch: null, add: { ...rec, dupOf: old.id ?? "" }, unmatch: false, note: "Giữ cả hai (2 giao dịch khác nhau)" };
    throw new Error("Lựa chọn không hợp lệ: " + choice);
  }

  /* ====================== JOB NỀN (v0.7.0) – lịch chạy, thử lại, theo dõi ======================
   * Cùng hợp đồng với §7A (bản server: hàng đợi Postgres). Bản offline chạy trong trình duyệt khi app đang mở.
   * job: {id, name, everyMin, enabled, nextAt (ms), attempts, paused, lastOk, lastErr}
   * Quy tắc: chỉ chạy khi đến hạn; lỗi → thử lại sau 1, 2, 4… phút (không quá chu kỳ); lỗi liên tiếp quá maxRetry → tạm dừng, chờ người bấm chạy lại.
   * Handler phải idempotent (chạy lại không sinh trùng) – nạp dùng mergeFeed, khớp chỉ đọc + matchStmt/matchVat vốn bỏ qua dòng đã khớp.
   */
  const MIN = 60000;
  function jobDue(job, now) { return !!job && job.enabled !== false && !job.paused && (!job.nextAt || now >= job.nextAt); }
  function jobAfter(job, res, now, maxRetry) {
    const mr = maxRetry ?? 3, every = Math.max(1, num(job.everyMin) || 60) * MIN, j = { ...job, lastRun: now };
    if (res && res.ok) return { ...j, attempts: 0, lastOk: now, lastErr: "", nextAt: now + every, paused: false };
    const a = (num(job.attempts) || 0) + 1, err = String(res && res.error || "lỗi không rõ");
    if (a > mr) return { ...j, attempts: a, lastErr: err, paused: true, nextAt: null };
    return { ...j, attempts: a, lastErr: err, nextAt: now + Math.min(every, MIN * 2 ** (a - 1)) };
  }
  /* reconDelta(prev, cur) – so 2 lần chạy khớp 3 nguồn (sum của reconcile3): trạng thái nào TĂNG → cảnh báo */
  function reconDelta(prev, cur) {
    const p = prev || { byStatus: {}, orphanInv: 0, orphanStmt: 0 }, out = [];
    for (const [k, n] of Object.entries(cur.byStatus || {})) if (k !== "Khớp 3 nguồn" && n > ((p.byStatus || {})[k] || 0)) out.push({ what: k, from: (p.byStatus || {})[k] || 0, to: n });
    if (cur.orphanInv > (p.orphanInv || 0)) out.push({ what: "Hóa đơn chưa có chứng từ", from: p.orphanInv || 0, to: cur.orphanInv });
    if (cur.orphanStmt > (p.orphanStmt || 0)) out.push({ what: "Dòng sao kê chưa có chứng từ", from: p.orphanStmt || 0, to: cur.orphanStmt });
    return out;
  }
  /* ---- tự khớp (v0.9.0) – chuyển nguyên văn từ app matchStmt / matchVat; SỬA TRỰC TIẾP các mảng truyền vào như app ----
   * Đơn: {id, no, status, partner, date, dlvDate, invNo, receipts:[{date, amount, bank, ref, stmt, fromStmt}]}
   * Bill: {id, no, partner, date, payments:[{date, amount, bank, ref, stmt, fromStmt, rDate, rBank, rstmt, rFromStmt}]}
   * Tổng tiền lấy qua orderTotal(o) / billTotal(b) (mặc định o.total); còn phải thu/trả = tổng − Σ đã nhận/đã trả (như orderCalc / billCalc). */
  const noAcc = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();
  const normTax = s => String(s || "").replace(/\D/g, ""), normNo = s => String(s || "").replace(/\D/g, "").replace(/^0+/, "");
  const isNV = v => String(v || "").startsWith("NV:");
  function matchStmt({ stmt, orders = [], bills = [], lines = [], mainBank = "", orderTotal = o => num(o.total), billTotal = b => num(b.total) }) {
    const oOut = o => orderTotal(o) - sum(o.receipts || [], r => num(r.amount)), bOut = b => billTotal(b) - sum(b.payments || [], p => num(p.amount));
    const claimed = new Set(stmt.filter(l => l.match && l.match.t === "tx").flatMap(l => String(l.match.id).split("+")));
    const dd = (a, b) => Math.abs(dn(a) - dn(b)); let n = 0;
    for (const l of stmt) { if (l.match || l.ignore) continue; const amt = num(l.amt), A = Math.abs(amt), d = noAcc((l.desc || "") + " " + (l.ref || "")); let hit = null;
      if (amt > 0) {
        for (const o of orders) for (const r of o.receipts || []) if (!hit && !r.stmt && num(r.amount) === A && (r.bank || mainBank) === l.bank && dd(r.date, l.date) <= 5) { r.stmt = l.id; hit = { t: "order", id: o.id }; }
        if (!hit) { const open = orders.filter(o => o.status !== "Nháp" && oOut(o) > 0);
          let c = open.filter(o => o.no && d.includes(noAcc(o.no))); if (c.length !== 1) c = open.filter(o => oOut(o) === A);
          if (c.length === 1) { c[0].receipts = c[0].receipts || []; c[0].receipts.push({ date: l.date, amount: A, bank: l.bank, ref: l.ref || "", stmt: l.id, fromStmt: 1 }); hit = { t: "order", id: c[0].id }; } }
      } else if (amt < 0) {
        for (const b of bills) for (const p of b.payments || []) if (!hit && !p.stmt && !isNV(p.bank) && num(p.amount) === A && (p.bank || mainBank) === l.bank && dd(p.date, l.date) <= 5) { p.stmt = l.id; hit = { t: "bill", id: b.id }; }
        for (const b of bills) for (const p of b.payments || []) if (!hit && isNV(p.bank) && !p.rstmt && num(p.amount) === A && (p.rDate ? (p.rBank || mainBank) === l.bank && dd(p.rDate, l.date) <= 5 : dn(l.date) >= dn(p.date))) {
          if (!p.rDate) { p.rDate = l.date; p.rBank = l.bank; p.rFromStmt = 1; } p.rstmt = l.id; hit = { t: "bill", id: b.id }; }   // hoàn tiền NV chi hộ
        if (!hit) { const open = bills.filter(b => bOut(b) > 0);
          let c = open.filter(b => normNo(b.no) && normNo(b.no).length >= 3 && d.replace(/\D/g, " ").split(/\s+/).map(x => x.replace(/^0+/, "")).includes(normNo(b.no)));
          if (c.length !== 1) c = open.filter(b => bOut(b) === A);
          if (c.length === 1) { c[0].payments = c[0].payments || []; c[0].payments.push({ date: l.date, amount: A, bank: l.bank, ref: l.ref || "", stmt: l.id, fromStmt: 1 }); hit = { t: "bill", id: c[0].id }; } }
      }
      if (!hit && amt) { // giao dịch đã có trong sổ (nhập tay, lương, vay…) – lines: dòng sổ 112 {acc, src, dr, cr, bank, d, txid, doc, desc}
        const c = lines.filter(x => x.acc.startsWith("112") && x.src !== "Đơn hàng" && x.src !== "Bill" && (amt > 0 ? x.dr === A : x.cr === A) && (x.bank || mainBank) === l.bank && Math.abs(x.d - dn(l.date)) <= 5 && !claimed.has(String(x.txid)));
        if (c.length) { c.sort((a, b) => Math.abs(a.d - dn(l.date)) - Math.abs(b.d - dn(l.date))); claimed.add(String(c[0].txid)); hit = { t: "tx", id: c[0].txid, src: c[0].src || "Nhập tay", desc: c[0].desc }; }
        else if (amt < 0) { // ngân hàng trừ gốc + lãi vay trong 1 lệnh
          const g = {}; for (const x of lines) if (x.acc.startsWith("112") && x.src === "Khoản vay" && x.cr && Math.abs(x.d - dn(l.date)) <= 5 && (x.bank || mainBank) === l.bank && !claimed.has(String(x.txid))) { const k = x.doc + "|" + x.d; (g[k] = g[k] || []).push(x); }
          const hitG = Object.values(g).find(xs => sum(xs, x => x.cr) === A);
          if (hitG) { for (const x of hitG) claimed.add(String(x.txid)); hit = { t: "tx", id: hitG.map(x => x.txid).join("+"), src: "Khoản vay", desc: `Trả gốc + lãi ${hitG[0].doc}` }; } } }
      if (hit) { hit.by = "tự động"; l.match = hit; n++; } }
    return n;
  }
  /* partnerTax: {mã đối tác: MST} */
  function matchVat({ vatInv, orders = [], bills = [], partnerTax = {}, orderTotal = o => num(o.total), billTotal = b => num(b.total) }) {
    const tax = c => normTax(partnerTax[c]); const dd = (a, b) => Math.abs(dn(a) - dn(b)); let n = 0;
    const usedB = new Set(vatInv.filter(v => v.match && v.match.t === "bill").map(v => v.match.id)), usedO = new Set(vatInv.filter(v => v.match && v.match.t === "order").map(v => v.match.id));
    for (const v of vatInv) { if (v.match || v.ignore) continue; const mst = normTax(v.mst), tot = num(v.total) || num(v.net) + num(v.vat);
      if (v.kind === "mua") { const c0 = bills.filter(b => !usedB.has(b.id) && mst && tax(b.partner) === mst);
        let c = c0.filter(b => normNo(b.no) && normNo(b.no) === normNo(v.no)); if (c.length !== 1) c = c0.filter(b => Math.abs(billTotal(b) - tot) <= 1 && dd(b.date, v.date) <= 31);
        if (c.length === 1) { v.match = { t: "bill", id: c[0].id }; usedB.add(c[0].id); n++; } }
      else { const c0 = orders.filter(o => !usedO.has(o.id) && o.status !== "Nháp" && mst && tax(o.partner) === mst);
        let c = c0.filter(o => normNo(o.invNo) && normNo(o.invNo) === normNo(v.no)); if (c.length !== 1) c = c0.filter(o => Math.abs(orderTotal(o) - tot) <= 1 && dd(o.dlvDate || o.date, v.date) <= 31);
        if (c.length === 1) { v.match = { t: "order", id: c[0].id }; usedO.add(c[0].id); n++; } } }
    return n;
  }
  /* paysOf(t, entries) – từ phiếu thu / chi kiểu app → pays của reconcile3 (chung cho app r3 và server) */
  function paysOf(t, entries) { const pays = [];
    for (const p of entries || []) {
      if (t === "bill" && isNV(p.bank)) { pays.push({ amount: num(p.amount), method: "nv", linked: true });
        if (p.rDate && p.rBank !== "TM") pays.push({ amount: num(p.amount), method: "bank", linked: !!p.rstmt, refund: true }); continue; }
      pays.push({ amount: num(p.amount), method: p.bank === "TM" ? "cash" : "bank", linked: !!p.stmt }); }
    return pays; }

  /* ---- đồng bộ app ↔ server (v0.10.0) ----
   * syncPayload: gói app gửi lên. Dòng sao kê / HĐ nhận diện bằng feedKey (id nội bộ 2 bên khác nhau);
   * trong phiếu thu / chi, stmt / rstmt (id dòng sao kê của app) đổi thành "k:" + feedKey để server hiểu.
   * Quy tắc: chứng từ – app làm chủ; sao kê / HĐ – hợp 2 bên (mergeFeed); liên kết khớp – app quyết định cho dòng app biết. */
  function syncPayload({ orders = [], bills = [], stmt = [], vatInv = [], orderTotal = o => num(o.total), billTotal = b => num(b.total) }) {
    const sk = new Map(stmt.map(l => [l.id, "k:" + feedKey("stmt", l)]));
    const ent = xs => (xs || []).map(p => { const q = { ...p }; if (q.stmt != null) q.stmt = sk.get(q.stmt) || String(q.stmt); if (q.rstmt != null) q.rstmt = sk.get(q.rstmt) || String(q.rstmt); return q; });
    const docs = [...orders.map(o => ({ t: "order", id: String(o.id), no: o.no || "", partner: o.partner || "", status: o.status || "", invNo: o.invNo || "", date: o.date || null, dlvDate: o.dlvDate || null, total: orderTotal(o), noInvoice: !!o.noInv, entries: ent(o.receipts) })),
                  ...bills.map(b => ({ t: "bill", id: String(b.id), no: b.no || "", partner: b.partner || "", status: "", invNo: "", date: b.date || null, dlvDate: null, total: billTotal(b), noInvoice: !!b.noInv, entries: ent(b.payments) }))];
    const link = m => m ? { ...m, id: String(m.id) } : null;
    return { v: 1, docs,
      stmt: stmt.filter(l => !l.dupOf).map(l => ({ key: feedKey("stmt", l), rec: { bank: l.bank, extId: l.extId || "", date: l.date, amt: num(l.amt), desc: l.desc || "", ref: l.ref || "" }, match: link(l.match), ignore: !!l.ignore })),
      vat: vatInv.filter(v => !v.dupOf).map(v => ({ key: feedKey("vat", v), rec: { kind: v.kind, serial: v.serial || "", no: v.no, date: v.date, mst: v.mst || "", name: v.name || "", net: num(v.net), vat: num(v.vat), total: num(v.total), lookup: v.lookup || "" }, match: link(v.match), ignore: !!v.ignore })) };
  }

  /* routeFile(name, text) – job nạp thư mục: đoán loại file theo đuôi + dòng tiêu đề chuẩn; không đoán được → bỏ, báo lỗi */
  function routeFile(name, text) { const n = String(name).toLowerCase(), t = String(text || "").replace(/^﻿/, "").trimStart(), head = (t.split(/\r?\n/)[0] || "").toLowerCase();
    if (n.endsWith(".xml") || t[0] === "<") return "xml"; if (n.endsWith(".json") || t[0] === "{") return "api";
    if (/\bso_tien\b/.test(head)) return "stmt"; if (/\bso_hd\b/.test(head)) return "vat"; return ""; }

  root.FinityCore = { version: "0.10.0", syncPayload, matchStmt, matchVat, paysOf, jobDue, jobAfter, reconDelta, routeFile, conflictDiff, conflictPlan, STD_CSV, parseCSV, readStdCsv, toStdCsv, parseInvoiceXML, normBankApi, feedKey, mergeFeed, util: { DAY, dn, iso, ymd, dim, eom, edate, mdiff, fyMonths, r0, num, sum, noAcc, normNo, normTax, isNV }, payroll, bonusOf, salaryAt, netFor, depSchedule, loanCalc, autoTxs,
    computeKho, bankBalances, canonJSON, sha256Hex, shareWithIntegrity, verifyShare, reconcile3 };
})(typeof window !== "undefined" ? window : globalThis);
