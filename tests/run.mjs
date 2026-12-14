// Перевіряє, що алгоритм у index.html дає рівно ті самі результати, що й еталони v1,
// і що CSP містить правильні хеші inline-скриптів (інакше браузер їх не виконає).
// Запуск: node tests/run.mjs            — перевірка (потрібен Node 20+)
//         node tests/run.mjs --fix-csp  — переписати хеші скриптів у CSP після правки index.html
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import vm from "node:vm";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("..", import.meta.url));
const htmlPath = root + "index.html";
let html = readFileSync(htmlPath, "utf8");

// ---------- CSP ----------
const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const hashes = scripts.map(s => `'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`);
const cspRe = /script-src [^;"]*/;
const wanted = "script-src " + hashes.join(" ");
if (process.argv.includes("--fix-csp")) {
  html = html.replace(cspRe, wanted);
  writeFileSync(htmlPath, html);
  console.log("CSP оновлено:", wanted);
}
assert.equal(html.match(cspRe)?.[0], wanted, "CSP script-src не збігається з хешами скриптів — запусти node tests/run.mjs --fix-csp");

// ---------- Ядро ----------
const m = html.match(/<script id="core">([\s\S]*?)<\/script>/);
assert.ok(m, "не знайдено <script id=\"core\"> в index.html");
const sandbox = { crypto: globalThis.crypto, TextEncoder, Uint8Array, Promise, JSON, String, Math, Error };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(m[1], sandbox);
const core = sandbox.KeyCore;
const data = JSON.parse(readFileSync(root + "tests/vectors.json", "utf8"));
let n = 0;

for (const t of data.masks) {
  const r = core.sanitize(t.raw, core.FIELDS[t.field]);
  assert.equal(r.value, t.value, `маска поля #${t.field + 1}: ${JSON.stringify(t.raw)}`);
  assert.deepEqual([...r.rejected], t.rejected || [], `відкинуті символи поля #${t.field + 1}: ${JSON.stringify(t.raw)}`);
  n++;
}

for (const t of data.validation) {
  const err = core.validate(t.value, core.FIELDS[t.field]);
  assert.equal(err === null, t.ok, `валідація поля #${t.field + 1}: ${JSON.stringify(t.value)} → ${err}`);
  n++;
}

for (const v of data.vectors) {
  for (const k of ["email", "password", "code"]) assert.ok(v[k], `у векторі немає поля ${k}`);
  const r = await core.deriveFromRaw(v.raw);
  assert.deepEqual([...r.canonical], v.canonical, "канонічна форма");
  assert.equal(r.email, v.email, "email");
  assert.equal(r.password, v.password, "пароль");
  assert.equal(r.code, v.code, "код перевірки");
  n++;
}

await assert.rejects(core.deriveFromRaw(["5", "ольга іванівна", "садова", "петренко1", "бондар", "samsung", "травень", "київ", "водій", "kpi"]),
  /відкинуті/, "генерація має відмовляти, якщо є відкинуті символи");

const st = core.SELFTEST;
const v0 = data.vectors[0];
assert.deepEqual([...st.raw], v0.raw, "SELFTEST у сторінці має збігатися з vectors[0]");
assert.equal(st.email, v0.email);
assert.equal(st.password, v0.password);
assert.equal(st.code, v0.code);

console.log(`OK: ${n} перевірок, CSP-хеші збігаються, алгоритм ${core.VERSION} не змінився`);
