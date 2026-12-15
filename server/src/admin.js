"use strict";
/* Lệnh quản trị chạy trên máy server (không qua API) – dùng khi khởi tạo lần đầu hoặc mất quyền quản trị.
 *   node src/admin.js tao-admin <ten-dang-nhap> "<Họ tên>"      tạo quản trị hệ thống, in mật khẩu tạm 1 lần
 *   node src/admin.js tao-dn <MA_DN> "<Tên DN>" [MST] [mã TK NH chính]
 *   node src/admin.js cap-lai <ten-dang-nhap>                    cấp lại mật khẩu tạm + hủy mọi phiên + mở khóa
 * Mật khẩu tạm chỉ in ra màn hình, không ghi file. Người dùng phải đổi ở lần đăng nhập đầu. */
const A = require("./auth");
const { pool, tx } = require("./db");

(async () => {
  const [cmd, a, b, c, d] = process.argv.slice(2);
  try {
    if (cmd === "tao-admin" && a && b) {
      const r = await A.createUser(null, { username: a, name: b, isAdmin: true }, "cli", "cli");
      console.log(`Đã tạo quản trị "${r.username}". Mật khẩu tạm (chỉ hiện lần này): ${r.tempPassword}`);
    } else if (cmd === "tao-dn" && a && b) {
      await pool.query(`INSERT INTO tenant (id, name, tax_id, main_bank) VALUES ($1,$2,$3,$4)`, [a, b, c || null, d || null]);
      await pool.query(`INSERT INTO schedule (tenant_id, kind, every_min) VALUES ($1,'ingest',15),($1,'recon',60) ON CONFLICT DO NOTHING`, [a]).catch(() => {});
      console.log(`Đã tạo DN ${a}. Gán vai trò: POST /v1/users/<ten>/roles {"tenant":"${a}","role":"ke-toan"}`);
    } else if (cmd === "cap-lai" && a) {
      const pw = A.tempPw(), ph = await A.hashPw(pw);
      const n = await tx(async cl => {
        const u = (await cl.query(`UPDATE app_user SET pw_hash = $2, must_change = true, failed = 0, locked_until = NULL, active = true WHERE username = $1 RETURNING id`, [a.toLowerCase(), ph])).rows[0];
        if (!u) return 0;
        await cl.query(`UPDATE session SET revoked = true WHERE user_id = $1`, [u.id]);
        await cl.query(`INSERT INTO auth_event (username, user_id, event, actor) VALUES ($1,$2,'user.reset','cli')`, [a.toLowerCase(), u.id]);
        return 1;
      });
      console.log(n ? `Mật khẩu tạm mới của "${a}" (chỉ hiện lần này): ${pw}` : `Không có người dùng "${a}"`);
    } else {
      console.log('Cách dùng: node src/admin.js tao-admin <ten> "<Họ tên>" | tao-dn <MA_DN> "<Tên DN>" [MST] [TK NH] | cap-lai <ten>');
      process.exitCode = 1;
    }
  } catch (e) { console.error("Lỗi:", e.message); process.exitCode = 1; }
  await pool.end();
})();
