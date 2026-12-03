// 공유 문제팩 암호화: res-index.json + pack-*.json 을 암호화해서 shared/ 에 넣는다.
//   node tools/encrypt_packs.mjs <문제팩 폴더> [비밀번호]
//   (비밀번호를 생략하면 환경변수 RES_PACK_PASSWORD 를 쓴다)
// - 각 파일은 gzip 압축 후 AES-256-GCM 으로 암호화: [IV 12바이트][암호문+태그]
// - 키 = PBKDF2-SHA256(비밀번호, shared/meta.json 의 salt, iter)
// - 같은 비밀번호로 다시 돌리면 salt 를 그대로 써서, 이미 입력해 둔 기기들이 계속 쓸 수 있다.
//   비밀번호를 바꾸면 새 salt 가 만들어지고, 각 기기에서 새 비밀번호를 한 번 다시 입력해야 한다.
// - 팩 파일 이름은 내용 버전에서 만든 해시라서 저장소에서 회차를 알아볼 수 없다. 바뀐 팩만 새 파일이 생기고, 안 쓰는 .bin 은 지운다.
import { webcrypto as crypto } from 'node:crypto';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [src, pwArg] = process.argv.slice(2);
const password = pwArg || process.env.RES_PACK_PASSWORD;
if (!src || !password) {
  console.error('사용법: node tools/encrypt_packs.mjs <문제팩 폴더> <비밀번호>');
  process.exit(1);
}
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared');
const ITER = 310000;
fs.mkdirSync(OUT, { recursive: true });

const b64 = buf => Buffer.from(buf).toString('base64');
const enc = new TextEncoder();
async function deriveKey(salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, gzipSync(Buffer.from(JSON.stringify(obj)), { level: 9 }));
  return Buffer.concat([Buffer.from(iv), Buffer.from(ct)]);
}
async function canOpen(key, file) {
  try {
    const b = fs.readFileSync(file);
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, key, b.subarray(12));
    return true;
  } catch { return false; }
}

// salt: 기존 것을 같은 비밀번호로 열 수 있으면 유지, 아니면 새로 만든다
const metaFile = path.join(OUT, 'meta.json');
let salt = null, key = null;
if (fs.existsSync(metaFile)) {
  const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const s = Buffer.from(m.salt, 'base64');
  const k = await deriveKey(s);
  if (await canOpen(k, path.join(OUT, 'i.bin'))) { salt = s; key = k; }
  else console.log('비밀번호가 바뀌었습니다 → 새 salt 로 전부 다시 암호화합니다 (각 기기에서 새 비밀번호를 한 번 입력해야 함)');
}
if (!salt) { salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16))); key = await deriveKey(salt); }
const fresh = !fs.existsSync(metaFile) || JSON.parse(fs.readFileSync(metaFile, 'utf8')).salt !== b64(salt);

const idx = JSON.parse(fs.readFileSync(path.join(src, 'res-index.json'), 'utf8'));
const keep = new Set(['meta.json', 'i.bin']);
let made = 0;
for (const ex of idx.exams) {
  const pack = JSON.parse(fs.readFileSync(path.join(src, ex.pack), 'utf8'));
  if (pack.version !== ex.version) throw new Error(`${ex.pack}: 목록의 버전(${ex.version})과 팩 버전(${pack.version})이 다릅니다`);
  const name = createHash('sha256').update(b64(salt) + '|' + ex.id + '|' + ex.version).digest('hex').slice(0, 20) + '.bin';
  ex.file = name;
  keep.add(name);
  const out = path.join(OUT, name);
  if (!fresh && fs.existsSync(out)) continue;
  fs.writeFileSync(out, await seal(key, pack));
  made++;
  console.log(`암호화 ${ex.pack} → shared/${name}`);
}
fs.writeFileSync(path.join(OUT, 'i.bin'), await seal(key, idx));
fs.writeFileSync(metaFile, JSON.stringify({ v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt: b64(salt), cipher: 'AES-256-GCM+gzip' }, null, 1) + '\n');
let removed = 0;
for (const f of fs.readdirSync(OUT)) if (!keep.has(f) && f.endsWith('.bin')) { fs.unlinkSync(path.join(OUT, f)); removed++; }
console.log(`완료: 회차 ${idx.exams.length}개 · 새로 암호화 ${made}개 · 지운 파일 ${removed}개`);
