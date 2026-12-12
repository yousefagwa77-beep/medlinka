// استيراد منتجات وصور Medical Zone من متجرها على Daftra إلى الموقع
// التشغيل:  node import-medicalzone.js        (أو: npm run import:mz)
// بيعمل نسخة احتياطية من data/companies.json قبل أي تعديل.
const fs = require("fs");
const path = require("path");

const BASE = process.env.MZ_BASE || "https://medicalzone.daftra.com";
const COMPANY_ID = "mz";
const DEFAULT_STOCK = 50; // المتجر بيكتب "متوفر" من غير رقم، فبنحط كمية مبدئية (الشركة تعدّلها من لوحتها)
const DATA = path.join(process.env.MZ_DIR || __dirname, "data", "companies.json");
const IMG_DIR = path.join(process.env.MZ_DIR || __dirname, "public", "img", "mz");

// أول رقمين من كود المنتج (#050052 -> 05) بيحدد القسم
const CATS = { "01": "PRP", "02": "Botulinum Toxin", "03": "Dermal Filler", "04": "Skin Booster", "05": "Mesotherapy",
  "06": "Threads", "07": "Peeling", "08": "Micro Needling", "09": "Medical Devices", "10": "Consumables" };

const decode = (s) => s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const lines = (html) => decode(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, "\n"))
  .split("\n").map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);

// بيطلّع المنتجات من صفحة قائمة (اسم#كود، وصف، سعر، توفر)
function parseList(html) {
  const re = /<a\b[^>]*href="[^"]*product_view\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi, hits = [];
  let m;
  while ((m = re.exec(html))) {
    const text = lines(m[2]).join(" "), c = /^(.*?)\s*#(\d{6})$/.exec(text);
    if (c) hits.push({ id: m[1], name: c[1].trim(), sku: c[2], start: re.lastIndex });
  }
  return hits.map((h, i) => {
    const ls = lines(html.slice(h.start, i + 1 < hits.length ? html.lastIndexOf("<a", hits[i + 1].start) : undefined));
    const iP = ls.findIndex((l) => /^[\d.,]+\s*(ج\.م|EGP)/.test(l)), iA = ls.findIndex((l) => /متوفر|متبقية|نفد/.test(l));
    const first = Math.min(...[iP, iA].filter((i) => i >= 0), ls.length), last = Math.max(iP, iA);
    // الوصف = اللي قبل السعر/التوفر، ولو فاضي ناخد اللي بينهم (حسب ترتيب الصفحة)
    let spec = ls.slice(0, first); if (!spec.length && last > first) spec = ls.slice(first + 1, last);
    spec = spec.filter((l) => !/^Add to Cart$/i.test(l)).join(" ");
    const availLine = iA >= 0 ? ls[iA] : "", left = /(\d+)\s*قطعة/.exec(availLine);
    return { daftraId: h.id, name: h.name, sku: h.sku, spec: spec.slice(0, 200),
      price: iP >= 0 ? Number(/^[\d.,]+/.exec(ls[iP])[0].replace(/,/g, "")) : 0,
      stock: left ? Number(left[1]) : /غير متوفر|نفد/.test(availLine) ? 0 : DEFAULT_STOCK };
  });
}
const findImage = (html) => {
  const m = /https?:\/\/[^"'\s<>)]+\/product\/[^"'\s<>)?]+\.(?:jpe?g|png|webp)[^"'\s<>)]*/i.exec(html);
  return m ? decode(m[0]) : null;
};

async function get(url, bin) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (catalog import)" } });
  if (!r.ok) throw new Error(r.status + " " + url);
  return bin ? Buffer.from(await r.arrayBuffer()) : r.text();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("1/3 قراءة قائمة المنتجات...");
  const all = new Map();
  for (let page = 1; page <= 60; page++) {
    const items = parseList(await get(`${BASE}/contents/products_list/page:${page}?`));
    const fresh = items.filter((p) => !all.has(p.daftraId));
    fresh.forEach((p) => all.set(p.daftraId, p));
    console.log(`  صفحة ${page}: ${items.length} منتج (${fresh.length} جديد)`);
    if (!fresh.length) break;
    await sleep(300);
  }
  if (!all.size) throw new Error("ماتلقيتش منتجات. ابعت لي رسالة الخطأ أو شكل الصفحة وأظبط القراءة.");

  console.log(`2/3 تحميل صور ${all.size} منتج...`);
  fs.mkdirSync(IMG_DIR, { recursive: true });
  const list = [...all.values()];
  let done = 0, noImg = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { // 4 طلبات في نفس الوقت
    while (list.length) {
      const p = list.shift();
      try {
        const url = findImage(await get(`${BASE}/contents/product_view/${p.daftraId}`));
        if (url) {
          const ext = (/\.(jpe?g|png|webp)(?:\?|$)/i.exec(url.split("?")[0] + "?") || [, "jpg"])[1].toLowerCase();
          fs.writeFileSync(path.join(IMG_DIR, `${p.daftraId}.${ext}`), await get(url, true));
          p.img = `img/mz/${p.daftraId}.${ext}`;
        } else noImg++;
      } catch (e) { console.log("  تعذر تحميل صورة", p.name, "-", e.message); noImg++; }
      if (++done % 10 === 0) console.log(`  ${done}/${all.size}`);
      await sleep(150);
    }
  }));

  console.log("3/3 تحديث data/companies.json...");
  const companies = JSON.parse(fs.readFileSync(DATA, "utf8")), c = companies.find((x) => x.id === COMPANY_ID);
  if (!c) throw new Error(`مفيش شركة id=${COMPANY_ID} في companies.json`);
  fs.copyFileSync(DATA, DATA.replace(".json", `.backup-${Date.now()}.json`));
  const old = new Map(c.products.map((p) => [p.id, p]));
  const imported = [...all.values()].map((p) => {
    const id = "mz" + p.daftraId, prev = old.get(id);
    return { id, name: p.name, sku: p.sku, cat: CATS[p.sku.slice(0, 2)] || "Other", price: p.price, spec: p.spec || "منتج للعيادات والأطباء",
      stock: prev ? prev.stock : p.stock, ...((p.img || prev?.img) && { img: p.img || prev.img }) };
  });
  // بنشيل منتجات الاستيراد القديمة/التجريبية (mz001, mz54...) ونسيب أي منتج الشركة ضافته بإيدها
  const manual = c.products.filter((p) => !/^mz\d+$/.test(p.id));
  c.products = [...imported, ...manual];
  delete c.pricing_note;
  fs.writeFileSync(DATA, JSON.stringify(companies, null, 2));
  console.log(`تم ✅  ${imported.length} منتج (${imported.length - noImg} بصورة، ${noImg} بدون صورة)`);
}

if (require.main === module) main().catch((e) => { console.error("خطأ:", e.message); process.exit(1); });
module.exports = { parseList, findImage };
