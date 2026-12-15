"use strict";
/* Nạp nguyên văn lõi dùng chung với app: core/finity-core.js (gán globalThis.FinityCore). Server và app tính cùng một code. */
const path = require("path");
require(path.join(__dirname, "..", "..", "core", "finity-core.js"));
const C = globalThis.FinityCore;
if (!C || !C.mergeFeed || !C.reconcile3) throw new Error("Không nạp được core/finity-core.js (cần ≥ v0.7.0)");
module.exports = C;
