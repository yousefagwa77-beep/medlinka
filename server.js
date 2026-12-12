const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// true  = مفتاح الشركة بيظهر نصاً في companies.json (سهل في التطوير)
// false = مفتاح الشركة بيتخزن مشفّر (غيّره لـ false قبل ما تنشر الموقع على النت)
const PLAIN_KEYS = true;

const app = express();
const PORT = process.env.PORT || 3000;
const D = (f) => path.join(__dirname, "data", f);
const ORDERS = D("orders.json"), RETURNS = D("returns.json"), COMPANIES = D("companies.json"), USERS = D("users.json");
for (const f of [USERS, RETURNS]) if (!fs.existsSync(f)) fs.writeFileSync(f, "[]");
const ADMIN_FILE = D("admin.json"); // كلمة سر المدير (بتتولّد عشوائي أول مرة، وتقدر تغيّرها من الملف)
if (!fs.existsSync(ADMIN_FILE)) {
  const pw = crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(ADMIN_FILE, JSON.stringify({ password: pw }, null, 2));
  console.log("كلمة سر المدير:", pw);
}

app.use(express.json({ limit: "6mb" }));
app.use(express.static(path.join(__dirname, "public"), { etag: false, lastModified: false, setHeaders: (res) => res.setHeader("Cache-Control", "no-store") }));

const day = (iso) => new Date(iso).toLocaleDateString("en-CA"); // YYYY-MM-DD بتوقيت الجهاز
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const write = (f, d) => fs.writeFileSync(f, JSON.stringify(d, null, 2));

// أي منتج قديم من غير مخزون ياخد 50 مبدئياً
{ const cs = read(COMPANIES); let ch = false;
  cs.forEach((c) => c.products.forEach((p) => { if (p.stock === undefined) { p.stock = 50; ch = true; } }));
  if (ch) write(COMPANIES, cs); }

// ===== الجلسات (في الذاكرة: بتتمسح لما السيرفر يتعمله restart) =====
const sessions = new Map(); // token -> { role: "doctor"|"company", id }
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");
function login(role, id) {
  const t = crypto.randomBytes(24).toString("hex");
  sessions.set(t, { role, id, exp: Date.now() + 12 * 3600 * 1000 });
  return t;
}
const getS = (req) => { // جلسة سارية فقط
  const t = req.get("x-token"), v = sessions.get(t);
  if (v && v.exp < Date.now()) { sessions.delete(t); return null; }
  return v;
};
const need = (role) => (req, res, next) => {
  const s = getS(req);
  if (!s || s.role !== role) return res.status(401).json({ error: "سجّل الدخول من جديد" });
  req.s = s;
  next();
};

// معالجة مفاتيح الشركات عند تشغيل السيرفر
{ const cs = read(COMPANIES); let ch = false;
  cs.forEach((c) => {
    if (PLAIN_KEYS) {
      if (c.key && c.hash) { delete c.hash; delete c.salt; ch = true; } // المفتاح النصي هو الأساس
      if (!c.key) console.log(`تنبيه: الشركة "${c.name}" مفتاحها مشفّر، ضيف سطر "key" ليها في companies.json`);
    } else if (c.key) { // وضع التشفير: نحوّل النص لهاش ونمسحه
      c.salt = crypto.randomBytes(16).toString("hex"); c.hash = hashPw(c.key, c.salt); delete c.key; ch = true;
    }
  });
  if (ch) write(COMPANIES, cs); }
const keyOk = (c, k) => c.key !== undefined ? c.key === k : c.hash === hashPw(k || "", c.salt);

const attempts = new Map();
const limit = (idf) => (req, res, next) => {
  const k = req.ip + "|" + (idf(req) || ""), a = attempts.get(k);
  if (a && a.n >= 5 && Date.now() < a.until) return res.status(429).json({ error: "محاولات كتير غلط، جرّب بعد 10 دقايق" });
  res.on("finish", () => {
    if (res.statusCode === 400) attempts.set(k, { n: (attempts.get(k)?.n || 0) + 1, until: Date.now() + 600000 });
    else if (res.statusCode === 200) attempts.delete(k);
  });
  next();
};

// أي طبيب مسجّل قبل نظام التفعيل بيتحسب مفعّل
{ const us = read(USERS); let ch = false;
  us.forEach((u) => { if (!u.status) { u.status = "approved"; ch = true; } });
  if (ch) write(USERS, us); }

// ===== حسابات الدكاترة =====
app.post("/api/doctor/register", (req, res) => {
  const { name, phone, clinic, address, password, license } = req.body;
  if (!name || !phone || !password || password.length < 6)
    return res.status(400).json({ error: "املأ الاسم والموبايل وكلمة سر 6 أحرف على الأقل" });
  if (!license?.trim()) return res.status(400).json({ error: "اكتب رقم القيد بالنقابة / الترخيص" });
  const users = read(USERS);
  if (users.some((u) => u.phone === phone)) return res.status(400).json({ error: "الرقم مسجّل قبل كده" });
  const salt = crypto.randomBytes(16).toString("hex");
  const u = { id: "d" + Date.now(), name, phone, clinic: clinic || "", address: address || "", license: license.trim(), status: "pending", createdAt: new Date().toISOString(), salt, hash: hashPw(password, salt) };
  users.push(u);
  write(USERS, users);
  res.json({ token: login("doctor", u.id) });
});
app.post("/api/doctor/login", limit((r) => r.body.phone), (req, res) => {
  const { phone, password } = req.body;
  const u = read(USERS).find((x) => x.phone === phone);
  if (!u || u.hash !== hashPw(password || "", u.salt)) return res.status(400).json({ error: "الموبايل أو كلمة السر غلط" });
  res.json({ token: login("doctor", u.id) });
});

// ===== دخول الشركات =====
app.get("/api/company-names", (req, res) =>
  res.json(read(COMPANIES).map(({ id, name }) => ({ id, name }))));
app.post("/api/company/login", limit((r) => r.body.companyId), (req, res) => {
  const c = read(COMPANIES).find((x) => x.id === req.body.companyId);
  if (!c || !keyOk(c, req.body.key)) return res.status(400).json({ error: "الشركة أو المفتاح غلط" });
  res.json({ token: login("company", c.id) });
});

// ===== من أنا؟ =====
app.get("/api/me", (req, res) => {
  const s = getS(req);
  if (!s) return res.status(401).json({ error: "غير مسجّل" });
  if (s.role === "admin") return res.json({ role: "admin", name: "المدير" });
  if (s.role === "company") {
    const c = read(COMPANIES).find((x) => x.id === s.id);
    return res.json({ role: "company", name: c.name });
  }
  const { name, phone, clinic, address, license, status } = read(USERS).find((x) => x.id === s.id);
  res.json({ role: "doctor", name, phone, clinic, address, license, status });
});
app.post("/api/logout", (req, res) => { sessions.delete(req.get("x-token")); res.json({ ok: true }); });

// ===== صفحة الدكتور =====
app.get("/api/public/companies", (req, res) => {
  const publicCompanies = read(COMPANIES).map(({ key, salt, hash, ...pub }) => ({
    ...pub,
    products: (pub.products || []).map(({ price, ...p }) => p)
  }));
  res.json(publicCompanies);
});

app.get("/api/companies", need("doctor"), (req, res) =>
  res.json(read(COMPANIES).map(({ key, salt, hash, ...pub }) => pub)));

app.post("/api/orders", need("doctor"), (req, res) => {
  const me0 = read(USERS).find((x) => x.id === req.s.id);
  if (me0?.status !== "approved")
    return res.status(403).json({ error: me0?.status === "rejected" ? "تم رفض تفعيل حسابك، تواصل مع الإدارة" : "حسابك قيد المراجعة، هيتفعّل الطلب بعد موافقة الإدارة" });
  const { companyId, address, items } = req.body;
  const all = read(COMPANIES), company = all.find((c) => c.id === companyId);
  if (!company || !address || !Array.isArray(items) || !items.length)
    return res.status(400).json({ error: "بيانات ناقصة" });
  const lines = [];
  for (const it of items) { // الأسعار والمخزون بيتراجعوا من السيرفر
    const p = company.products.find((x) => x.id === it.id), qty = parseInt(it.qty, 10);
    if (!p || !(qty > 0)) return res.status(400).json({ error: "منتج غير صحيح" });
    if (qty > p.stock) return res.status(400).json({ error: `المتاح من "${p.name}" ${p.stock} فقط` });
    lines.push({ id: p.id, name: p.name, price: p.price, qty });
  }
  lines.forEach((l) => { company.products.find((x) => x.id === l.id).stock -= l.qty; });
  write(COMPANIES, all);
  const u = read(USERS).find((x) => x.id === req.s.id);
  const orders = read(ORDERS);
  orders.push({
    id: "o" + Date.now(), companyId, doctorId: u.id, doctor: u.name, phone: u.phone, clinic: u.clinic,
    address, items: lines, total: lines.reduce((s, l) => s + l.price * l.qty, 0),
    status: "جديد", createdAt: new Date().toISOString(),
  });
  write(ORDERS, orders);
  res.json({ ok: true });
});
app.get("/api/orders/mine", need("doctor"), (req, res) =>
  res.json(read(ORDERS).filter((o) => o.doctorId === req.s.id).reverse()));

// ===== صفحة الشركة: المنتجات والمخزون =====
function cleanProduct(b) {
  const price = Number(b.price), stock = parseInt(b.stock, 10);
  if (!b.name?.trim() || !(price >= 0) || !(stock >= 0)) return null;
  return { name: b.name.trim(), cat: (b.cat || "").trim(), price, stock, spec: (b.spec || "").trim() };
}
function saveImage(productId, dataUrl) { // الصورة بتتحفظ في public/img/uploads
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(dataUrl || "");
  if (!m) return null;
  const dir = path.join(__dirname, "public", "img", "uploads");
  fs.mkdirSync(dir, { recursive: true });
  const ext = m[1] === "jpeg" ? "jpg" : m[1];
  fs.writeFileSync(path.join(dir, productId + "." + ext), Buffer.from(m[2], "base64"));
  return `img/uploads/${productId}.${ext}?v=${Date.now()}`;
}
const myCompany = (all, id) => all.find((c) => c.id === id);

app.get("/api/company/products", need("company"), (req, res) =>
  res.json(myCompany(read(COMPANIES), req.s.id).products));
app.post("/api/company/products", need("company"), (req, res) => {
  const all = read(COMPANIES), c = myCompany(all, req.s.id), p = cleanProduct(req.body);
  if (!p) return res.status(400).json({ error: "املأ الاسم والسعر والمخزون بشكل صحيح" });
  p.id = "p" + Date.now();
  const img = saveImage(p.id, req.body.image); if (img) p.img = img;
  c.products.push(p); write(COMPANIES, all); res.json(p);
});
app.put("/api/company/products/:id", need("company"), (req, res) => {
  const all = read(COMPANIES), c = myCompany(all, req.s.id), i = c.products.findIndex((x) => x.id === req.params.id);
  const p = cleanProduct(req.body);
  if (i < 0 || !p) return res.status(400).json({ error: "بيانات غير صحيحة" });
  const old = c.products[i]; p.id = old.id; p.img = old.img;
  const img = saveImage(p.id, req.body.image); if (img) p.img = img;
  c.products[i] = p; write(COMPANIES, all); res.json(p);
});
app.delete("/api/company/products/:id", need("company"), (req, res) => {
  const all = read(COMPANIES), c = myCompany(all, req.s.id);
  c.products = c.products.filter((x) => x.id !== req.params.id);
  write(COMPANIES, all); res.json({ ok: true });
});

// ===== صفحة الشركة: الطلبات والمبيعات =====
app.get("/api/company/orders", need("company"), (req, res) =>
  res.json(read(ORDERS).filter((o) => o.companyId === req.s.id).reverse()));
app.patch("/api/company/orders/:id", need("company"), (req, res) => {
  const { status } = req.body;
  if (!["تم التأكيد", "تم التسليم", "ملغي"].includes(status)) return res.status(400).json({ error: "حالة غير صحيحة" });
  const orders = read(ORDERS), o = orders.find((x) => x.id === req.params.id && x.companyId === req.s.id);
  if (!o) return res.status(404).json({ error: "غير موجود" });
  if (o.status === "ملغي" || o.status === "تم التسليم") return res.status(400).json({ error: "الطلب منتهي ولا يمكن تغييره" });
  if (status === "ملغي") { // نرجّع الكمية للمخزون
    const all = read(COMPANIES), c = myCompany(all, req.s.id);
    o.items.forEach((l) => { const p = c.products.find((x) => x.id === l.id); if (p) p.stock += l.qty; });
    write(COMPANIES, all);
  }
  if (status === "تم التسليم") o.deliveredAt = new Date().toISOString();
  o.status = status; write(ORDERS, orders); res.json({ ok: true });
});
app.get("/api/company/sales", need("company"), (req, res) => {
  const date = req.query.date || day(new Date());
  const mine = read(ORDERS).filter((o) => o.companyId === req.s.id);
  const delivered = mine.filter((o) => o.deliveredAt && day(o.deliveredAt) === date);
  const by = {};
  delivered.forEach((o) => o.items.forEach((i) => {
    by[i.name] = by[i.name] || { qty: 0, amount: 0 }; by[i.name].qty += i.qty; by[i.name].amount += i.qty * i.price;
  }));
  const rets = read(RETURNS).filter((r) => r.companyId === req.s.id && r.status === "مقبول" && day(r.resolvedAt) === date);
  res.json({
    returns: rets.length, returnsAmount: rets.reduce((s, r) => s + r.items.reduce((t, i) => t + i.price * i.qty, 0), 0),
    date, received: mine.filter((o) => day(o.createdAt) === date).length,
    delivered: delivered.length, revenue: delivered.reduce((s, o) => s + o.total, 0),
    pending: mine.filter((o) => o.status === "جديد" || o.status === "تم التأكيد").length,
    products: Object.entries(by).map(([name, v]) => ({ name, ...v })),
  });
});

// ===== الدكتور يلغي طلبه (قبل ما المورد يأكده) =====
app.post("/api/orders/:id/cancel", need("doctor"), (req, res) => {
  const orders = read(ORDERS), o = orders.find((x) => x.id === req.params.id && x.doctorId === req.s.id);
  if (!o || o.status !== "جديد") return res.status(400).json({ error: "الإلغاء متاح للطلبات الجديدة فقط" });
  const all = read(COMPANIES), c = all.find((x) => x.id === o.companyId);
  if (c) o.items.forEach((l) => { const p = c.products.find((x) => x.id === l.id); if (p) p.stock += l.qty; });
  write(COMPANIES, all);
  o.status = "ملغي"; o.cancelledBy = "doctor"; write(ORDERS, orders); res.json({ ok: true });
});

// ===== تغيير كلمة سر الشركة =====
app.post("/api/company/password", need("company"), (req, res) => {
  const { current, next } = req.body, all = read(COMPANIES), c = myCompany(all, req.s.id);
  if (!keyOk(c, current)) return res.status(400).json({ error: "كلمة السر الحالية غلط" });
  if (!next || next.length < 6) return res.status(400).json({ error: "كلمة السر الجديدة 6 أحرف على الأقل" });
  if (PLAIN_KEYS) { c.key = next; delete c.hash; delete c.salt; }
  else { c.salt = crypto.randomBytes(16).toString("hex"); c.hash = hashPw(next, c.salt); delete c.key; }
  write(COMPANIES, all);
  const mine = req.get("x-token"); // نخرّج أي جلسات تانية للشركة دي
  for (const [t, v] of sessions) if (v.role === "company" && v.id === req.s.id && t !== mine) sessions.delete(t);
  res.json({ ok: true });
});

// ===== المرتجعات =====
const returnedQty = (orderId, itemId) => read(RETURNS)
  .filter((r) => r.orderId === orderId && r.status !== "مرفوض")
  .reduce((s, r) => s + (r.items.find((i) => i.id === itemId)?.qty || 0), 0);

app.post("/api/returns", need("doctor"), (req, res) => { // الدكتور يطلب مرتجع لطلب اتسلّم
  const { orderId, items, reason } = req.body;
  const o = read(ORDERS).find((x) => x.id === orderId && x.doctorId === req.s.id);
  if (!o || o.status !== "تم التسليم") return res.status(400).json({ error: "المرتجع متاح للطلبات المسلّمة فقط" });
  if (!reason?.trim()) return res.status(400).json({ error: "اكتب سبب الإرجاع" });
  const lines = [];
  for (const it of items || []) {
    const l = o.items.find((x) => x.id === it.id), qty = parseInt(it.qty, 10);
    if (!l || !(qty > 0)) continue;
    const left = l.qty - returnedQty(o.id, l.id);
    if (qty > left) return res.status(400).json({ error: `المتاح للإرجاع من "${l.name}" ${left} فقط` });
    lines.push({ id: l.id, name: l.name, price: l.price, qty });
  }
  if (!lines.length) return res.status(400).json({ error: "حدد كمية للإرجاع" });
  const all = read(RETURNS);
  all.push({ id: "r" + Date.now(), orderId, companyId: o.companyId, doctorId: o.doctorId, doctor: o.doctor, phone: o.phone,
    items: lines, reason: reason.trim(), status: "قيد المراجعة", createdAt: new Date().toISOString() });
  write(RETURNS, all); res.json({ ok: true });
});
app.get("/api/returns/mine", need("doctor"), (req, res) =>
  res.json(read(RETURNS).filter((r) => r.doctorId === req.s.id).reverse()));
app.get("/api/company/returns", need("company"), (req, res) =>
  res.json(read(RETURNS).filter((r) => r.companyId === req.s.id).reverse()));
app.patch("/api/company/returns/:id", need("company"), (req, res) => { // قبول أو رفض
  const { status, restock, note } = req.body, all = read(RETURNS);
  const r = all.find((x) => x.id === req.params.id && x.companyId === req.s.id);
  if (!["مقبول", "مرفوض"].includes(status) || !r || r.status !== "قيد المراجعة")
    return res.status(400).json({ error: "طلب غير صالح أو اتحسم قبل كده" });
  if (status === "مقبول" && restock) {
    const cs = read(COMPANIES), c = myCompany(cs, req.s.id);
    r.items.forEach((l) => { const p = c.products.find((x) => x.id === l.id); if (p) p.stock += l.qty; });
    write(COMPANIES, cs);
  }
  Object.assign(r, { status, restock: status === "مقبول" && !!restock, note: (note || "").trim(), resolvedAt: new Date().toISOString() });
  write(RETURNS, all); res.json({ ok: true });
});

// ===== المدير =====
const setKey = (c, k) => {
  if (PLAIN_KEYS) { c.key = k; delete c.hash; delete c.salt; }
  else { c.salt = crypto.randomBytes(16).toString("hex"); c.hash = hashPw(k, c.salt); delete c.key; }
};
const dropSessions = (role, id) => { for (const [t, v] of sessions) if (v.role === role && v.id === id) sessions.delete(t); };

app.post("/api/admin/login", limit(() => "admin"), (req, res) => {
  if (!req.body.password || req.body.password !== read(ADMIN_FILE).password) return res.status(400).json({ error: "كلمة السر غلط" });
  res.json({ token: login("admin", "admin") });
});
app.get("/api/admin/companies", need("admin"), (req, res) => {
  const orders = read(ORDERS);
  res.json(read(COMPANIES).map((c) => ({ id: c.id, name: c.name, desc: c.desc, key: c.key ?? null,
    products: c.products.length, orders: orders.filter((o) => o.companyId === c.id).length })));
});
app.post("/api/admin/companies", need("admin"), (req, res) => {
  const { name, desc, key } = req.body;
  if (!name?.trim() || !key || key.length < 6) return res.status(400).json({ error: "اكتب الاسم ومفتاح 6 أحرف على الأقل" });
  const all = read(COMPANIES), c = { id: "c" + Date.now(), name: name.trim(), desc: (desc || "").trim(), products: [] };
  setKey(c, key); all.push(c); write(COMPANIES, all); res.json({ ok: true });
});
app.put("/api/admin/companies/:id/key", need("admin"), (req, res) => {
  const all = read(COMPANIES), c = all.find((x) => x.id === req.params.id);
  if (!c || !req.body.key || req.body.key.length < 6) return res.status(400).json({ error: "المفتاح 6 أحرف على الأقل" });
  setKey(c, req.body.key); write(COMPANIES, all); dropSessions("company", c.id); res.json({ ok: true });
});
app.get("/api/admin/doctors", need("admin"), (req, res) => {
  const orders = read(ORDERS);
  res.json(read(USERS).map(({ id, name, phone, clinic, address, license, status }) => ({ id, name, phone, clinic, address, license, status, orders: orders.filter((o) => o.doctorId === id).length })));
});
app.post("/api/admin/doctors/:id/password", need("admin"), (req, res) => { // تصفير باسورد دكتور (مش عرضه)
  const users = read(USERS), u = users.find((x) => x.id === req.params.id);
  if (!u || !req.body.password || req.body.password.length < 6) return res.status(400).json({ error: "الباسورد 6 أحرف على الأقل" });
  u.salt = crypto.randomBytes(16).toString("hex"); u.hash = hashPw(req.body.password, u.salt);
  write(USERS, users); dropSessions("doctor", u.id); res.json({ ok: true });
});

// ----- لوحة تحكم المدير: نظرة شاملة على كل الشركات -----
const sumBy = (arr, f) => arr.reduce((t, x) => t + f(x), 0);
const isActive = (o) => o.status === "جديد" || o.status === "تم التأكيد";
app.post("/api/admin/doctors/:id/status", need("admin"), (req, res) => {
  const users = read(USERS), u = users.find((x) => x.id === req.params.id);
  if (!u || !["approved", "rejected"].includes(req.body.status)) return res.status(400).json({ error: "طلب غير صالح" });
  u.status = req.body.status; write(USERS, users); res.json({ ok: true });
});
app.get("/api/admin/overview", need("admin"), (req, res) => {
  const from = req.query.from || "0000-00-00", to = req.query.to || "9999-99-99";
  const inR = (iso) => { const d = day(iso); return d >= from && d <= to; };
  const orders = read(ORDERS), rets = read(RETURNS);
  const rows = read(COMPANIES).map((c) => {
    const mine = orders.filter((o) => o.companyId === c.id), rr = rets.filter((r) => r.companyId === c.id);
    const del = mine.filter((o) => o.deliveredAt && inR(o.deliveredAt));
    const acc = rr.filter((r) => r.status === "مقبول" && inR(r.resolvedAt));
    const revenue = sumBy(del, (o) => o.total), returnsAmount = sumBy(acc, (r) => sumBy(r.items, (i) => i.price * i.qty));
    return { id: c.id, name: c.name, received: mine.filter((o) => inR(o.createdAt)).length, delivered: del.length, revenue,
      returns: acc.length, returnsAmount, net: revenue - returnsAmount, pending: mine.filter(isActive).length,
      pendingReturns: rr.filter((r) => r.status === "قيد المراجعة").length, products: c.products.length,
      lowStock: c.products.filter((p) => p.stock <= 5).length };
  });
  const totals = {};
  ["received", "delivered", "revenue", "returns", "returnsAmount", "net", "pending", "pendingReturns"].forEach((k) => (totals[k] = sumBy(rows, (r) => r[k])));
  res.json({ rows, totals, doctors: read(USERS).length, pendingDoctors: read(USERS).filter((u) => u.status === "pending").length });
});
const nameOf = () => Object.fromEntries(read(COMPANIES).map((c) => [c.id, c.name]));
app.get("/api/admin/orders", need("admin"), (req, res) => {
  const n = nameOf(); res.json(read(ORDERS).map((o) => ({ ...o, companyName: n[o.companyId] || "" })).reverse());
});
app.get("/api/admin/returns", need("admin"), (req, res) => {
  const n = nameOf(); res.json(read(RETURNS).map((r) => ({ ...r, companyName: n[r.companyId] || "" })).reverse());
});

app.listen(PORT, () => {
  console.log("الموقع شغال على http://localhost:" + PORT);
  Object.values(require("os").networkInterfaces()).flat().filter((i) => i.family === "IPv4" && !i.internal)
    .forEach((i) => console.log("من الموبايل (نفس الواي فاي): http://" + i.address + ":" + PORT));
});
