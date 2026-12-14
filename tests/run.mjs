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

// ---------- CSP (для кожної сторінки) ----------
function checkCsp(page) {
  const path = root + page;
  let text = readFileSync(path, "utf8");
  const scripts = [...text.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const hashes = scripts.map(s => `'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`);
  const cspRe = /script-src [^;"]*/;
  const wanted = "script-src " + hashes.join(" ");
  if (process.argv.includes("--fix-csp")) {
    text = text.replace(cspRe, wanted);
    writeFileSync(path, text);
    console.log(`CSP ${page} оновлено:`, wanted);
  }
  assert.equal(text.match(cspRe)?.[0], wanted, `CSP script-src у ${page} не збігається з хешами скриптів — запусти node tests/run.mjs --fix-csp`);
  return text;
}
const html = checkCsp("index.html");
const filesHtml = checkCsp("files.html");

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

// ---------- Файли ↔ JSON (files.html) ----------
const fm = filesHtml.match(/<script id="files-core">([\s\S]*?)<\/script>/);
assert.ok(fm, "не знайдено <script id=\"files-core\"> в files.html");
const fsb = {
  crypto: globalThis.crypto, TextEncoder, TextDecoder, Uint8Array, Promise, JSON, String, Number, Math, Error, Array, Map,
  Blob, Response, CompressionStream, DecompressionStream, btoa, atob
};
fsb.globalThis = fsb;
vm.createContext(fsb);
vm.runInContext(fm[1], fsb);
const FC = fsb.FileCore;
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
let fn = 0;

// Еталон формату: шматки рівно по 7000 символів, і жодна нотатка не перевищить ліміт 10 000 після шифрування.
assert.equal(FC.CHUNK_CHARS, 7000);
// Довжина EncString типу 2 (AES-CBC+HMAC) + запас на тип 7 (COSE, ключі V2): виміряно офіційним
// @bitwarden/sdk-internal, тип 7 довший на 102 символи. Сервер: [EncryptedStringLength(10000)] для Notes, 1000 для Name.
const COSE_EXTRA = 120;
const encLen = s => { const n = Buffer.byteLength(s, "utf8"); return Math.ceil((Math.floor(n / 16) + 1) * 16 / 3) * 4 + 2 + 24 + 1 + 1 + 44 + COSE_EXTRA; };

const random = new Uint8Array(200_000); for (let i = 0; i < random.length; i += 65536) globalThis.crypto.getRandomValues(random.subarray(i, i + 65536));
const textual = new TextEncoder().encode("Паспорт серія АА 123456, виданий… ".repeat(3000));
const tiny = new Uint8Array([1, 2, 3]);
const empty = new Uint8Array(0);
const sources = [
  { name: "архів.7z", mime: "application/x-7z-compressed", bytes: random },
  { name: "нотатки.txt", mime: "text/plain", bytes: textual },
  { name: "tiny.bin", mime: "", bytes: tiny },
  { name: "empty.bin", mime: "", bytes: empty }
];
const { json, packed, noteCount } = await FC.buildImport(sources);
const imp = JSON.parse(json);
assert.equal(imp.encrypted, false);
assert.equal(imp.folders.length, 1);
assert.equal(imp.items.length, noteCount);
for (const it of imp.items) {
  assert.equal(it.type, 2); assert.deepEqual({ ...it.secureNote }, { type: 0 }); assert.equal(it.folderId, imp.folders[0].id);
  assert.ok(encLen(it.notes) < 10000, `нотатка «${it.name}» перевищить ліміт після шифрування: ${encLen(it.notes)}`);
  assert.ok(encLen(it.name) < 1000, "назва нотатки задовга");
}
assert.equal(packed[0].manifest.gzip, false, "випадкові дані не стискаються");
assert.equal(packed[1].manifest.gzip, true, "текст має стискатися");
fn++;

// Туди й назад.
let res = await FC.unpackExport(json);
assert.equal(res.length, 4);
for (const s of sources) {
  const r = res.find(x => x.name === s.name);
  assert.ok(r && r.ok, `не зібрався ${s.name}: ${r && r.error}`);
  assert.ok(eq([...r.bytes], [...s.bytes]), `байти ${s.name} не збігаються`);
}
fn++;

// Експорт з Windows-переносами рядків і в іншому порядку нотаток.
const crlf = JSON.parse(json); crlf.items = crlf.items.reverse().map(it => ({ ...it, notes: it.notes.replace(/\n/g, "\r\n") }));
res = await FC.unpackExport(JSON.stringify(crlf));
assert.ok(res.every(r => r.ok), "CRLF/порядок ламає збирання");
fn++;

// Пропущений шматок.
const miss = JSON.parse(json); const victim = packed[0].manifest.id;
miss.items = miss.items.filter(it => !it.notes.startsWith(`CF1 ${victim} 2/`));
res = await FC.unpackExport(JSON.stringify(miss));
assert.match(res.find(r => r.id === victim).error, /бракує шматків: 2/);
fn++;

// Пошкоджений шматок.
const bad = JSON.parse(json);
const bi = bad.items.findIndex(it => it.notes.startsWith(`CF1 ${victim} 3/`));
bad.items[bi].notes = bad.items[bi].notes.replace(/\n(.)(.)/, (m0, a, b) => "\n" + b + a);
res = await FC.unpackExport(JSON.stringify(bad));
assert.match(res.find(r => r.id === victim).error, /контрольна сума/);
fn++;

// Зашифрований експорт і чужі записи.
await assert.rejects(FC.unpackExport(JSON.stringify({ encrypted: true, data: "x" })), /зашифрований/);
res = await FC.unpackExport(JSON.stringify({ encrypted: false, items: [{ type: 1, name: "bank", login: {} }, { type: 2, notes: "просто нотатка" }] }));
assert.equal(res.length, 0);
fn++;

console.log(`OK: ${n} перевірок, CSP-хеші збігаються, алгоритм ${core.VERSION} не змінився`);
console.log(`OK: файли ↔ JSON — ${fn} сценаріїв (${noteCount} нотаток, усі в межах ліміту)`);
