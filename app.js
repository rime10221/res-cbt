(() => {
'use strict';

const SUBJECTS = ['내과', '외과', '산부인과', '소아청소년과'];
const STORE_KEY = 'res-cbt-v1';
// 로컬 모드: data/*.js 가 있으면 그대로 사용(file:// 로 열기). 없으면 Google Drive 모드(문제 팩을 내 드라이브에서 받음)
const LOCAL = Array.isArray(window.QUESTIONS);
const QMAP = Object.fromEntries((window.QUESTIONS || []).map(q => [q.id, q]));
let EXAMS = window.EXAMS || [];
const root = document.getElementById('root');
const modalRoot = document.getElementById('modal-root');

// ---------------- 저장소 ----------------
function load() {
  try { return Object.assign({ sessions: {}, attempts: [], wrongNote: {}, profile: {} }, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); }
  catch { return { sessions: {}, attempts: [], wrongNote: {}, profile: {} }; }
}
let db = load();
function save() {
  db.updatedAt = Date.now();
  try { localStorage.setItem(STORE_KEY, JSON.stringify(db)); }
  catch (e) { console.error('저장 실패', e); toast('저장 공간이 부족합니다. 밑줄(필기) 기록이 많으면 일부 삭제해 주세요.'); }
  Sync.schedulePush();
}

// ---------------- 폴더 동기화 (Google Drive·OneDrive 등 동기화 폴더) ----------------
// 동기화 폴더 안의 cbt-progress.json 을 읽고 쓴다. 클라우드 업로드는 Drive/OneDrive 데스크톱 앱이 담당.
// 병합: 더 최근에 저장된 쪽을 기준으로 하고, 응시 기록(attempts)은 양쪽을 합친다.
const FolderSync = (() => {
  const FILE = 'cbt-progress.json';
  const supported = 'showDirectoryPicker' in window;
  let dir = null, status = supported ? '미연결' : '이 브라우저는 폴더 동기화를 지원하지 않음(Chrome/Edge 사용)', timer = null;
  const idb = (mode, fn) => new Promise((res, rej) => {
    const r = indexedDB.open('res-cbt-sync', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => { const tx = r.result.transaction('kv', mode); const q = fn(tx.objectStore('kv')); tx.oncomplete = () => res(q && q.result); tx.onerror = () => rej(tx.error); };
    r.onerror = () => rej(r.error);
  });
  function merge(local, remote) {
    const base = (remote.updatedAt || 0) > (local.updatedAt || 0) ? remote : local;
    const other = base === remote ? local : remote;
    const out = Object.assign({ sessions: {}, attempts: [], wrongNote: {}, profile: {} }, JSON.parse(JSON.stringify(base)));
    const seen = new Set(out.attempts.map(a => a.at));
    (other.attempts || []).forEach(a => {
      if (!seen.has(a.at)) { out.attempts.push(a); seen.add(a.at); return; }
      // 같은 응시인데 한쪽에만 시험 중 메모가 있으면 합친다(이전 버전은 메모를 저장하지 않았음)
      const mine = out.attempts.find(x => x.at === a.at);
      if (a.memos && Object.keys(a.memos).length) mine.memos = Object.assign({}, a.memos, mine.memos || {});
    });
    out.attempts.sort((x, y) => x.at - y.at);
    return out;
  }
  async function readRemote() {
    try { const f = await (await dir.getFileHandle(FILE)).getFile(); return JSON.parse(await f.text()); }
    catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
  }
  async function push() {
    if (!dir) return;
    try {
      const w = await (await dir.getFileHandle(FILE, { create: true })).createWritable();
      await w.write(JSON.stringify(db)); await w.close();
      status = '동기화됨 ' + new Date().toLocaleTimeString();
    } catch (e) { console.error(e); status = '쓰기 실패: ' + e.message; }
    renderBadge();
  }
  async function pull() {
    if (!dir) return false;
    try {
      const remote = await readRemote();
      if (!remote) { await push(); return false; }
      const merged = merge(db, remote);
      const changed = JSON.stringify(merged) !== JSON.stringify(db);
      db = merged;
      try { localStorage.setItem(STORE_KEY, JSON.stringify(db)); } catch {}
      if (JSON.stringify(merged) !== JSON.stringify(remote)) await push();
      status = '동기화됨 ' + new Date().toLocaleTimeString();
      renderBadge();
      return changed;
    } catch (e) { console.error(e); status = '읽기 실패: ' + e.message; renderBadge(); return false; }
  }
  function schedulePush() { if (!dir) return; clearTimeout(timer); timer = setTimeout(push, 1500); }
  async function connect() {
    dir = await window.showDirectoryPicker({ id: 'res-cbt', mode: 'readwrite' });
    await idb('readwrite', s => s.put(dir, 'dir'));
    await pull();
  }
  async function resume(interactive) {
    if (!supported) return false;
    const h = await idb('readonly', s => s.get('dir')).catch(() => null);
    if (!h) return false;
    let p = await h.queryPermission({ mode: 'readwrite' });
    if (p !== 'granted' && interactive) p = await h.requestPermission({ mode: 'readwrite' });
    if (p !== 'granted') { status = '다시 연결 필요'; renderBadge(); return false; }
    dir = h; return pull();
  }
  async function disconnect() { dir = null; status = '미연결'; await idb('readwrite', s => s.delete('dir')).catch(() => {}); renderBadge(); }
  function renderBadge() { const el = document.getElementById('sync-status'); if (el) el.textContent = (dir ? `연결됨 (${dir.name}) · ` : '') + status; }
  const hasHandle = () => idb('readonly', s => s.get('dir')).then(Boolean).catch(() => false);
  return { supported, connect, resume, disconnect, pull, push, schedulePush, renderBadge, hasHandle, merge, get connected() { return !!dir; } };
})();

// ---------------- Google Drive 모드: 문제 팩 캐시 ----------------
const cache = {
  db: null,
  open() { return this.db || (this.db = new Promise((res, rej) => { const r = indexedDB.open('res-cbt-cache', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); })); },
  async get(k) { const d = await this.open(); return new Promise((res, rej) => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); },
  async set(k, v) { const d = await this.open(); return new Promise((res, rej) => { const tx = d.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); }); },
};
// ---------------- 공유 문제팩: 저장소 shared/ 폴더의 암호화된 팩 (tools/encrypt_packs.mjs 로 만듦) ----------------
// 비밀번호는 기기에서 한 번만 입력 → 만든 키를 이 기기에 저장. 켜 두면 Google 로그인 없이도 문제를 받는다.
const Shared = (() => {
  const KEY = 'res-cbt-shared';
  let st; try { st = Object.assign({ on: false, key: '' }, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { st = { on: false, key: '' }; }
  const save = () => localStorage.setItem(KEY, JSON.stringify(st));
  let aesKey = null;
  const b64d = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const b64e = buf => { let s = ''; new Uint8Array(buf).forEach(c => { s += String.fromCharCode(c); }); return btoa(s); };
  const wrongPw = () => Object.assign(new Error('공유 문제팩 비밀번호가 바뀌었습니다. 홈에서 비밀번호를 다시 입력해 주세요.'), { needPassword: true });
  async function fetchBin(name) {
    const r = await fetch('shared/' + name, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`공유 문제팩 shared/${name} 를 받지 못했습니다 (${r.status})`);
    return r.arrayBuffer();
  }
  async function open(buf, key) {
    const b = new Uint8Array(buf);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) }, key, b.subarray(12));
    return JSON.parse(await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
  }
  async function read(name) {
    if (!st.key) throw wrongPw();
    aesKey = aesKey || await crypto.subtle.importKey('raw', b64d(st.key), 'AES-GCM', false, ['decrypt']);
    const buf = await fetchBin(name);
    try { return await open(buf, aesKey); }
    catch (e) { if (e.name === 'OperationError') { st.key = ''; aesKey = null; save(); throw wrongPw(); } throw e; }
  }
  // 비밀번호 확인(목록 파일을 열어 봄) 후 키 저장. 열린 목록을 돌려준다
  async function unlock(password) {
    const r = await fetch('shared/meta.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('저장소에 공유 문제팩이 없습니다');
    const m = await r.json();
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b64d(m.salt), iterations: m.iter }, base, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
    let idx;
    try { idx = await open(await fetchBin('i.bin'), key); }
    catch (e) { throw e.name === 'OperationError' ? new Error('비밀번호가 맞지 않습니다') : e; }
    st.key = b64e(await crypto.subtle.exportKey('raw', key)); st.on = true; aesKey = null; save();
    return idx;
  }
  return {
    get on() { return !LOCAL && st.on; }, get unlocked() { return !!st.key; },
    read, unlock, setOn(v) { st.on = !!v; save(); },
  };
})();

const Content = {
  loaded: new Set(),
  has(ids) { return LOCAL || ids.every(id => this.loaded.has(id)); },
  // 모의고사 목록(res-index.json). remote=true 면 드라이브에서 새로 받음
  async loadIndex(remote) {
    // 공유 문제팩과 내 드라이브 문제팩은 목록을 따로 저장(스위치를 바꿔도 서로 섞이지 않게)
    const ck = Shared.on ? 'index:shared' : 'index';
    let idx = await cache.get(ck).catch(() => null);
    if (remote) { const r = Shared.on ? await Shared.read('i.bin') : await GDrive.readJson('res-index.json'); if (r) { idx = r; await cache.set(ck, r); } }
    if (idx) EXAMS = idx.exams;
    return !!idx;
  },
  // 회차별 문제 팩: 기기 캐시(IndexedDB)에 있으면 그대로, 버전이 다르거나 없으면 드라이브에서 받음
  async ensure(ids) {
    for (const id of ids) {
      if (LOCAL || this.loaded.has(id)) continue;
      const ex = examById(id); if (!ex) continue;
      let pack = await cache.get('pack:' + id).catch(() => null);
      if (!pack || pack.version !== ex.version) {
        pack = Shared.on ? await Shared.read(ex.file) : await GDrive.readJson(ex.pack);
        if (!pack) throw new Error(`드라이브에 ${ex.pack} 파일이 없습니다`);
        await cache.set('pack:' + id, pack);
      }
      pack.questions.forEach(q => { QMAP[q.id] = q; });
      this.loaded.add(id);
    }
  },
};

// ---------------- Google Drive 모드: 학습 기록 동기화 (ResCBT/progress.json) ----------------
const DriveSync = (() => {
  const FILE = 'progress.json';
  let status = '', timer = null, busy = false;
  const on = () => !LOCAL && GDrive.enabled && !GDrive.needLogin;
  const msg = e => String(e && e.message).includes('login_required') ? '로그인이 만료되었습니다. 다시 로그인해 주세요.' : (navigator.onLine ? '동기화 실패: ' + e.message : '오프라인 — 연결되면 다시 동기화합니다.');
  const stamp = () => { status = '동기화됨 ' + new Date().toLocaleTimeString(); };
  async function push() {
    if (!on()) return;
    try { await GDrive.write(FILE, JSON.stringify(db)); stamp(); } catch (e) { console.warn(e); status = msg(e); }
    renderBadge();
  }
  async function pull() {
    if (!on() || busy) return false;
    busy = true;
    try {
      const remote = await GDrive.readJson(FILE);
      let changed = false;
      if (remote) {
        const merged = FolderSync.merge(db, remote);
        changed = JSON.stringify(merged) !== JSON.stringify(db);
        db = merged;
        try { localStorage.setItem(STORE_KEY, JSON.stringify(db)); } catch {}
        if (JSON.stringify(merged) !== JSON.stringify(remote)) await GDrive.write(FILE, JSON.stringify(db));
      } else await GDrive.write(FILE, JSON.stringify(db));
      stamp();
      return changed;
    } catch (e) { console.warn(e); status = msg(e); return false; }
    finally { busy = false; renderBadge(); }
  }
  function schedulePush() { if (!on()) return; clearTimeout(timer); timer = setTimeout(push, 2500); }
  function note(e) { status = msg(e); renderBadge(); }
  function renderBadge() { const el = document.getElementById('sync-status'); if (el) el.textContent = status; }
  return { pull, push, schedulePush, renderBadge, note, merge: FolderSync.merge, get connected() { return on(); } };
})();
const Sync = LOCAL ? FolderSync : DriveSync;


// ---------------- 유틸 ----------------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 문제 본문: q.html 이면 빌드 단계(tools/build_exams.py)에서 허용 태그만 남긴 HTML이므로 그대로, 아니면 텍스트로
const qh = (q, s) => q.html ? String(s ?? '') : esc(s);
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content; };
const fmt = s => { s = Math.max(0, Math.floor(s)); const p = n => String(n).padStart(2, '0'); return `${Math.floor(s / 3600)}:${p(Math.floor(s % 3600 / 60))}:${p(s % 60)}`; };
const examById = id => EXAMS.find(e => e.id === id);
const qsOf = exam => exam.questionIds.map(id => QMAP[id]).filter(Boolean);
const examOfQ = id => { const e = EXAMS.find(x => (x.questionIds || []).includes(id)); return e ? e.id : undefined; };
function toast(msg) {
  const el = h(`<div style="position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:#333;color:#fff;padding:10px 16px;border-radius:6px;z-index:99;font-size:14px">${esc(msg)}</div>`).firstChild;
  document.body.appendChild(el); setTimeout(() => el.remove(), 2200);
}
function modal(html, onMount) {
  modalRoot.innerHTML = '';
  const bg = h(`<div class="modal-bg"><div class="modal">${html}</div></div>`).firstChild;
  modalRoot.appendChild(bg);
  const close = () => { modalRoot.innerHTML = ''; };
  onMount && onMount(bg.querySelector('.modal'), close);
  return close;
}
function confirmBox(msg, okLabel, onOk) {
  modal(`<h3>알림</h3><div style="white-space:pre-wrap;line-height:1.6">${esc(msg)}</div><div class="acts"><button class="btn" data-a="no">아니오</button><button class="btn primary" data-a="yes">${esc(okLabel || '예')}</button></div>`,
    (m, close) => {
      m.querySelector('[data-a=no]').onclick = close;
      m.querySelector('[data-a=yes]').onclick = () => { close(); onOk(); };
    });
}

// ---------------- 타이머 ----------------
let timerId = null;
function stopTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }

// ---------------- 라우팅 ----------------
let curView = null, navSeq = 0;
// 화면에 필요한 회차의 문제 팩
function examsNeeded(view, p) {
  if (p.examId) return [p.examId];
  if (p.attemptAt) { const a = db.attempts.find(x => x.at === p.attemptAt); return a ? [a.examId] : []; }
  if (view === 'wrongNote' || p.from === 'wrongNote') return [...new Set(Object.values(db.wrongNote).map(w => w.examId).filter(Boolean))];
  if (view === 'retry') return db.retry ? db.retry.exams || [] : [];
  if (view === 'retryResult' || p.from === 'retry') return db.retryLast ? db.retryLast.exams || [] : [];
  return [];
}
async function go(view, params = {}) {
  curView = view;
  const seq = ++navSeq;
  stopTimer();
  modalRoot.innerHTML = '';
  window.scrollTo(0, 0);
  const need = examsNeeded(view, params);
  if (!Content.has(need)) {
    root.innerHTML = '<div class="page"><h2>문제를 불러오는 중…</h2><div class="muted">처음 여는 회차는 Google Drive에서 받아 이 기기에 저장합니다.</div></div>';
    try { await Content.ensure(need); }
    catch (e) { if (seq === navSeq) { toast('불러오기 실패: ' + e.message); go('home'); } return; }
    if (seq !== navSeq) return;
  }
  VIEWS[view](params);
}

// =====================================================
// 홈
// =====================================================
function viewHome() {
  const row = ex => {
    const n = LOCAL ? qsOf(ex).length : (ex.count || ex.questionIds.length);
    const s = db.sessions[ex.id];
    const atts = db.attempts.filter(a => a.examId === ex.id);
    const last = atts[atts.length - 1];
    const missing = LOCAL ? ex.questionIds.length - n : 0;
    return `<tr>
      <td>${esc(ex.title)}${s ? `<span class="badge warn">${s.paused ? '일시정지' : '진행 중'}</span>${s.paused && !s.timeUnlimited ? `<span class="muted" style="margin-left:6px">남은 ${fmt(s.remainingSec)}</span>` : ''}` : ''}${missing ? `<span class="badge warn">문항 누락 ${missing}</span>` : ''}</td>
      <td>${n}</td><td>${ex.durationMin}</td>
      <td>${last ? `${last.correct}/${last.total} (${Math.round(last.correct / last.total * 100)}점)` : '-'}<div class="muted">${atts.length ? `응시 ${atts.length}회` : ''}</div></td>
      <td class="row">
        <button class="btn primary" data-start="${esc(ex.id)}">${s ? '이어 풀기' : '응시'}</button>
        ${last ? `<button class="btn" data-result="${esc(ex.id)}">결과</button>` : ''}
        ${s ? `<button class="btn danger" data-reset="${esc(ex.id)}">진행 취소</button>` : ''}
      </td></tr>`;
  };
  // 폴더(group)별로 접어서 보여 준다. 펼침 상태는 기기에 기억, 진행 중인 시험이 있는 폴더는 항상 펼침
  const groups = [];
  EXAMS.forEach(ex => { const g = ex.group || '실전 모의고사'; let o = groups.find(x => x.g === g); if (!o) groups.push(o = { g, list: [] }); o.list.push(ex); });
  let openSet; try { openSet = new Set(JSON.parse(localStorage.getItem('res-cbt-open-folders') || '[]')); } catch { openSet = new Set(); }
  const folders = groups.map(({ g, list }) => {
    const done = list.filter(ex => db.attempts.some(a => a.examId === ex.id)).length;
    const live = list.filter(ex => db.sessions[ex.id]).length;
    const open = openSet.has(g) || live > 0 || groups.length === 1;
    return `<details class="folder" data-g="${esc(g)}" ${open ? 'open' : ''}>
      <summary><span class="f-name">📁 ${esc(g)}</span><span class="muted">${list.length}회 · 응시 ${done}/${list.length}${live ? ` · <span class="badge warn">진행 중 ${live}</span>` : ''}</span></summary>
      <table class="list"><thead><tr><th>제목</th><th>문항</th><th>시간(분)</th><th>최근 점수</th><th></th></tr></thead><tbody>${list.map(row).join('')}</tbody></table>
    </details>`;
  }).join('');
  const wn = Object.keys(db.wrongNote).length;
  root.innerHTML = `<div class="page">
    <h1>RES 실전 모의고사 (CBT)</h1>
    <div class="muted">개인 학습용</div>
    <h2>시험 목록</h2>
    ${folders || '<p class="muted">등록된 시험이 없습니다.</p>'}
    <h2>복습</h2>
    <div class="row"><button class="btn" id="wn">오답노트 (${wn})</button><button class="btn" id="hist">응시 기록 (${db.attempts.length})</button></div>
    ${installPanel()}
    ${LOCAL ? '' : sharedPanel()}
    ${LOCAL ? localSyncPanel() : driveSyncPanel()}
    <div class="muted" id="sync-status" style="margin-top:6px"></div>
  </div>`;
  Sync.renderBadge();
  const $ = sel => root.querySelector(sel);
  if (!LOCAL) { bindDrivePanel($); bindSharedPanel($); }
  else if (Sync.supported) {
    $('#sync-connect').onclick = () => Sync.connect().then(() => go('home')).catch(e => { if (e.name !== 'AbortError') toast('연결 실패: ' + e.message); });
    if (!Sync.connected) Sync.hasHandle().then(has => { if (has) $('#sync-resume').style.display = ''; });
    $('#sync-resume').onclick = () => Sync.resume(true).then(() => go('home'));
    $('#sync-now').onclick = () => Sync.pull().then(() => go('home'));
    if ($('#sync-off')) $('#sync-off').onclick = () => Sync.disconnect().then(() => go('home'));
  }
  $('#exp').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(db)], { type: 'application/json' }));
    a.download = `cbt-progress-${new Date().toISOString().slice(0, 10)}.json`; a.click();
  };
  $('#imp').onclick = () => $('#impf').click();
  $('#impf').onchange = async e => {
    try { const r = JSON.parse(await e.target.files[0].text()); db = Sync.merge(db, r); save(); toast('기록을 합쳤습니다'); go('home'); }
    catch (err) { toast('파일을 읽을 수 없습니다'); }
  };
  root.querySelectorAll('details.folder').forEach(d => d.ontoggle = () => {
    d.open ? openSet.add(d.dataset.g) : openSet.delete(d.dataset.g);
    try { localStorage.setItem('res-cbt-open-folders', JSON.stringify([...openSet])); } catch {}
  });
  root.querySelectorAll('[data-start]').forEach(b => b.onclick = () => {
    const id = b.dataset.start;
    db.sessions[id] ? go('exam', { examId: id }) : go('intro', { examId: id });
  });
  root.querySelectorAll('[data-result]').forEach(b => b.onclick = () => {
    const atts = db.attempts.filter(a => a.examId === b.dataset.result);
    go('result', { attemptAt: atts[atts.length - 1].at });
  });
  root.querySelectorAll('[data-reset]').forEach(b => b.onclick = () => confirmBox('진행 중인 응시 기록(답안·메모·필기)을 삭제할까요?', '삭제', () => { delete db.sessions[b.dataset.reset]; save(); go('home'); }));
  root.querySelector('#wn').onclick = () => go('wrongNote');
  const ib = root.querySelector('#installBtn'); if (ib) ib.onclick = installApp;
  root.querySelector('#hist').onclick = () => go('history');
}


function localSyncPanel() {
  return `    <h2>다른 컴퓨터와 동기화</h2>
    <div class="muted" style="line-height:1.6">Google Drive(또는 OneDrive) 동기화 폴더 안에 있는 이 앱 폴더를 선택하면, 응시 기록·오답노트·진행 중 시험이 <b>cbt-progress.json</b>에 저장되어 다른 컴퓨터와 이어집니다. Chrome/Edge에서 사용하세요.</div>
    <div class="row" style="margin-top:8px">
      ${Sync.supported ? `<button class="btn primary" id="sync-connect">${Sync.connected ? '다른 폴더로 변경' : '동기화 폴더 연결'}</button>
      <button class="btn" id="sync-resume" style="display:none">다시 연결</button>
      <button class="btn" id="sync-now" ${Sync.connected ? '' : 'disabled'}>지금 동기화</button>
      ${Sync.connected ? '<button class="btn" id="sync-off">연결 해제</button>' : ''}` : ''}
      <button class="btn" id="exp">기록 파일로 내보내기</button>
      <button class="btn" id="imp">기록 파일 가져오기</button>
      <input type="file" id="impf" accept=".json" style="display:none">
    </div>
`;
}
function sharedPanel() {
  const need = Shared.on && !Shared.unlocked;
  return `<h2>문제팩</h2>
    <div class="row"><label style="font-size:15px"><input type="checkbox" id="sh-on" ${Shared.on ? 'checked' : ''}> <b>공유 문제팩 사용</b></label>
    ${need ? '<button class="btn primary" id="sh-pw">비밀번호 다시 입력</button>' : ''}</div>
    <div class="muted" style="margin-top:4px;line-height:1.6">${Shared.on ? '모두가 같이 쓰는 공유 문제팩으로 풉니다(Google 로그인 없이도 문제를 받을 수 있음). 끄면 내 Google Drive에 올린 문제팩을 씁니다.' : '지금은 내 Google Drive에 올린 문제팩을 씁니다. 켜면 공유 문제팩을 씁니다(처음 한 번 비밀번호 입력).'}</div>`;
}
function bindSharedPanel($) {
  const cb = $('#sh-on');
  if (cb) cb.onchange = () => {
    if (!cb.checked) { Shared.setOn(false); location.reload(); return; }
    cb.checked = false;
    if (Shared.unlocked) { Shared.setOn(true); location.reload(); } else askSharedPassword();
  };
  const pw = $('#sh-pw'); if (pw) pw.onclick = askSharedPassword;
}
function askSharedPassword() {
  modal(`<h3>공유 문제팩 비밀번호</h3><div class="muted">이 기기에서 한 번만 입력하면 됩니다.</div>
    <input id="sh-pass" type="password" autocomplete="current-password" style="width:100%;padding:9px;margin-top:10px;font-size:15px">
    <div id="sh-err" style="color:#c62828;font-size:13px;margin-top:6px;min-height:18px"></div>
    <div class="acts"><button class="btn" data-a="c">취소</button><button class="btn primary" data-a="ok">확인</button></div>`, (m, close) => {
    const inp = m.querySelector('#sh-pass'), err = m.querySelector('#sh-err'), btn = m.querySelector('[data-a=ok]');
    inp.focus();
    const ok = async () => {
      if (!inp.value.trim()) return;
      btn.disabled = true; err.style.color = '#777'; err.textContent = '확인하는 중…';
      try { const idx = await Shared.unlock(inp.value.trim()); await cache.set('index:shared', idx); close(); location.reload(); }
      catch (e) { err.style.color = '#c62828'; err.textContent = e.message; btn.disabled = false; }
    };
    btn.onclick = ok;
    inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
    m.querySelector('[data-a=c]').onclick = close;
  });
}
function driveSyncPanel() {
  const io = `<div class="row" style="margin-top:8px"><button class="btn" id="exp">기록 파일로 내보내기</button><button class="btn" id="imp">기록 파일 가져오기</button><input type="file" id="impf" accept=".json" style="display:none"></div>`;
  const adv = `<details style="margin-top:8px"><summary class="muted">고급: OAuth 클라이언트</summary><div class="muted" style="line-height:1.6">리디렉션 URI: <code>${esc(GDrive.redirectUri())}</code></div>
    <div class="row"><input id="g-cid" style="flex:1;min-width:280px" value="${esc(GDrive.clientId)}"><button class="btn" id="g-cid-save">저장</button></div></details>`;
  let body;
  if (!GDrive.usable()) body = '<div class="muted">이 주소에서는 Google 로그인을 쓸 수 없습니다(https 주소로 열어 주세요).</div>';
  else if (!GDrive.enabled || GDrive.needLogin) body = `<div class="muted" style="line-height:1.6">로그인하면 내 드라이브의 <b>ResCBT</b> 폴더에서 문제를 받고, 응시 기록·오답노트·진행 중 시험을 기기끼리 이어서 씁니다.</div>
    <div class="row" style="margin-top:8px"><button class="btn primary" id="g-login">${GDrive.needLogin ? '다시 로그인' : 'Google로 로그인'}</button></div>`;
  else body = `<div class="muted">${esc(GDrive.email)} · 내 드라이브/ResCBT</div>
    <div class="row" style="margin-top:8px"><button class="btn" id="sync-now">지금 동기화</button><button class="btn" id="g-up">문제 팩 올리기</button>
    <button class="btn" id="g-out">로그아웃</button>
    <input type="file" id="g-upf" accept=".json" multiple style="display:none"></div>
    ${EXAMS.length || Shared.on ? '' : '<div class="muted" style="margin-top:6px">드라이브에 문제 팩이 없습니다. 위의 「공유 문제팩 사용」을 켜거나, 문제 팩 파일(res-index.json, pack-*.json)이 있는 컴퓨터에서 「문제 팩 올리기」로 한 번 올려 주세요.</div>'}`;
  return `<h2>Google Drive 연결</h2>${body}${io}${adv}`;
}
function bindDrivePanel($) {
  const on = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
  on('#g-login', () => GDrive.login());
  on('#g-out', () => confirmBox('로그아웃할까요? (이 기기의 기록은 남아 있습니다)', '로그아웃', () => { GDrive.logout(); go('home'); }));
  on('#sync-now', async () => { try { await Content.loadIndex(true); } catch (e) { Shared.on ? toast(e.message) : DriveSync.note(e); } await DriveSync.pull(); go('home'); });
  on('#g-cid-save', () => { GDrive.setClientId($('#g-cid').value); toast('저장했습니다. 다시 로그인해 주세요.'); go('home'); });
  on('#g-up', () => $('#g-upf').click());
  const up = $('#g-upf');
  if (up) up.onchange = async e => {
    const files = [...e.target.files];
    // 목록 파일은 팩을 다 올린 뒤 마지막에(다른 기기가 중간 상태를 보지 않도록)
    files.sort((a, b) => (a.name === 'res-index.json') - (b.name === 'res-index.json'));
    const st = document.getElementById('sync-status');
    try {
      for (let k = 0; k < files.length; k++) {
        if (st) st.textContent = `올리는 중 ${k + 1}/${files.length}: ${files[k].name}`;
        await GDrive.write(files[k].name, files[k]);
      }
      await Content.loadIndex(true);
      toast(`${files.length}개 파일을 올렸습니다`);
    } catch (err) { toast('올리기 실패: ' + err.message); }
    go('home');
  };
}

// =====================================================
// 응시자 안내문
// =====================================================
function viewIntro({ examId }) {
  const ex = examById(examId);
  const p = db.profile;
  root.innerHTML = `<div class="page">
    <div style="text-align:center;font-weight:700">${esc(ex.title)}</div>
    <h1 style="text-align:center;margin-top:8px">응시자 안내문</h1>
    <div class="notice">
      <b>■ 단일정답형 문항</b><br>
      묻는 내용에 따라 제시된 다섯 개의 답가지 중 <u><b>가장 옳은 답 하나(최선의 답)</b></u>를 고르는 형태입니다.
      <div class="ex">[문항줄기] 임진왜란이 일어난 해는?<br>① 1592년 ② 1680년 ③ 1749년 ④ 1801년 ⑤ 1918년<br><span class="muted">※ 예시문항입니다.</span></div>
    </div>
    <div class="notice">
      · 문항 수 ${qsOf(ex).length}문항 / 시험시간 ${ex.durationMin}분<br>
      · 시험시간이 끝나면 풀던 문제까지 답안이 자동 제출됩니다.<br>
      · 답안 제출 후에도 시간 안에는 다시 풀 수 있으며, 수정한 경우 반드시 다시 제출해야 반영됩니다.<br>
      · 오답체크·체크표시·밑줄·메모장·계산기 기능을 사용할 수 있습니다. (종이·필기구 사용 불가 상황을 가정)
    </div>
    <div class="row" style="margin:16px 0">
      <label>수험번호 <input id="no" value="${esc(p.no || '')}" style="width:120px"></label>
      <label>성명 <input id="nm" value="${esc(p.name || '')}" style="width:120px"></label>
      <label><input type="checkbox" id="unl"> 시간 무제한 (연습용)</label>
    </div>
    <div class="row"><button class="btn" id="back">이전</button><button class="btn primary" id="go">시험 시작</button></div>
  </div>`;
  root.querySelector('#back').onclick = () => go('home');
  root.querySelector('#go').onclick = () => {
    db.profile = { no: root.querySelector('#no').value.trim(), name: root.querySelector('#nm').value.trim() };
    db.sessions[examId] = {
      startedAt: Date.now(), remainingSec: ex.durationMin * 60, timeUnlimited: root.querySelector('#unl').checked,
      answers: {}, strikes: {}, checks: {}, memos: {}, drawings: {}, cur: 0, submittedOnce: false
    };
    save();
    go('exam', { examId });
  };
}

// =====================================================
// 시험 화면
// =====================================================
function viewExam({ examId, index }) {
  const ex = examById(examId);
  const qs = qsOf(ex);
  const S = db.sessions[examId];
  if (!S) return go('home');
  if (typeof index === 'number') S.cur = index;
  S.cur = Math.min(Math.max(0, S.cur || 0), qs.length - 1);
  S.navMode = S.navMode || 'all'; // all | unanswered | checked
  let penOn = false;

  const unansweredCount = () => qs.filter(q => !S.answers[q.id]).length;

  function header() {
    return `<div class="exam-head">
      <div class="t">${esc(ex.title)}</div>
      <div class="stat">
        <span class="box">전체문제<span class="num" style="color:#222">${qs.length}</span></span>
        <span class="box">남은문제<span class="num" id="remQ">${unansweredCount()}</span></span>
        <span class="timer" id="timer">${S.timeUnlimited ? '∞' : fmt(S.remainingSec)}</span>
        <button class="pause-btn" id="pauseBtn" title="일시정지 (시간이 멈추고 문제가 가려집니다)">⏸ 일시정지</button>
      </div></div>`;
  }

  function navList() {
    if (S.navMode === 'unanswered') return qs.map((q, i) => i).filter(i => !S.answers[qs[i].id] || i === S.cur);
    if (S.navMode === 'checked') return qs.map((q, i) => i).filter(i => S.checks[qs[i].id] || i === S.cur);
    return qs.map((q, i) => i);
  }

  function render() {
    const q = qs[S.cur];
    const strikes = S.strikes[q.id] || [];
    const ans = S.answers[q.id];
    const imgs = (q.images || []).map(src => `<img class="q-img" src="${esc(src)}" alt="">`).join('');
    const choices = q.choices.map((c, i) => {
      const n = i + 1;
      return `<div class="choice ${ans === n ? 'sel' : ''} ${strikes.includes(n) ? 'struck' : ''}" data-n="${n}">
        <span class="circ">${n}</span><span class="txt">${qh(q, c)}</span>
        <button class="xbtn" data-x="${n}">오답<br>체크</button></div>`;
    }).join('');
    const modeLabel = { all: ['이전문제', '다음문제'], unanswered: ['이전안푼문제', '다음안푼문제'], checked: ['이전체크문제', '다음체크문제'] }[S.navMode];
    root.innerHTML = `${header()}
      <div class="q-wrap" id="qwrap">
        <div class="q-stem">${S.checks[q.id] ? '<span class="checkmark">✓</span>' : ''}<span class="qno">${S.cur + 1}.</span> <div class="stem-body">${qh(q, q.stem)}</div></div>
        ${imgs}
        <div id="choices">${choices}</div>
        <div class="muted" style="text-align:center;margin-top:14px">${esc(q.subject)} · ${S.cur + 1} / ${qs.length}</div>
        <canvas class="draw-layer" id="draw"></canvas>
      </div>
      <div class="toolbar">
        <button class="nav prev" id="prev">${modeLabel[0]}</button>
        <div class="tools">
          <button class="tool" id="tAll"><span class="ic">▦</span>전체문제</button>
          <button class="tool ${S.navMode === 'unanswered' ? 'on' : ''}" id="tUn"><span class="ic">☐</span>안푼문제</button>
          <button class="tool ${S.checks[q.id] ? 'on' : ''}" id="tChk"><span class="ic">✓</span>체크표시</button>
          <button class="tool" id="tPen"><span class="ic">✎</span>밑줄</button>
          <button class="tool ${S.memos[q.id] ? 'on' : ''}" id="tMemo"><span class="ic">▤</span>메모장</button>
          <button class="tool" id="tCalc"><span class="ic">▣</span>계산기</button>
        </div>
        <button class="nav next" id="next">${modeLabel[1]}</button>
      </div>`;

    // 답 선택
    root.querySelectorAll('.choice .txt, .choice .circ').forEach(el => el.onclick = () => {
      const n = +el.parentElement.dataset.n;
      S.answers[q.id] = S.answers[q.id] === n ? undefined : n;
      if (!S.answers[q.id]) delete S.answers[q.id];
      save(); render();
    });
    // 오답체크
    root.querySelectorAll('[data-x]').forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      const n = +b.dataset.x; const arr = S.strikes[q.id] || [];
      S.strikes[q.id] = arr.includes(n) ? arr.filter(x => x !== n) : [...arr, n];
      save(); render();
    });
    const list = navList();
    const pos = list.indexOf(S.cur);
    root.querySelector('#prev').disabled = pos <= 0;
    root.querySelector('#next').disabled = pos >= list.length - 1;
    root.querySelector('#prev').onclick = () => { if (pos > 0) { S.cur = list[pos - 1]; save(); render(); window.scrollTo(0, 0); } };
    root.querySelector('#next').onclick = () => { if (pos < list.length - 1) { S.cur = list[pos + 1]; save(); render(); window.scrollTo(0, 0); } };
    root.querySelector('#tAll').onclick = () => { S.navMode = 'all'; save(); go('grid', { examId }); };
    root.querySelector('#tUn').onclick = () => {
      if (S.navMode === 'unanswered') { S.navMode = 'all'; }
      else {
        S.navMode = 'unanswered';
        if (S.answers[q.id]) { const first = qs.findIndex(x => !S.answers[x.id]); if (first >= 0) S.cur = first; else { S.navMode = 'all'; toast('안 푼 문제가 없습니다.'); } }
      }
      save(); render();
    };
    root.querySelector('#tChk').onclick = () => { S.checks[q.id] ? delete S.checks[q.id] : (S.checks[q.id] = true); save(); render(); };
    root.querySelector('#tMemo').onclick = () => openMemo(q);
    root.querySelector('#tCalc').onclick = openCalc;
    root.querySelector('#pauseBtn').onclick = pauseExam;
    setupDraw(q);
  }

  // ---- 일시정지: 시간을 멈추고 문제를 가린 뒤 바로 저장(동기화)해서 다른 기기에서도 이어 풀 수 있게 ----
  function pauseExam() {
    stopTimer();
    if (!S.paused) { S.paused = true; S.pausedAt = Date.now(); save(); try { Sync.push && Sync.push(); } catch (e) {} }
    showPaused();
  }
  function showPaused() {
    modalRoot.innerHTML = '';
    const solved = qs.filter(x => S.answers[x.id]).length;
    const where = !LOCAL && GDrive.enabled && !GDrive.needLogin ? 'Google Drive에 저장했습니다. 다른 컴퓨터·태블릿에서 이 회차를 열면 여기서부터 이어서 풉니다.'
      : '이 기기에 저장했습니다. 나중에 홈에서 「이어 풀기」를 누르면 여기서부터 이어서 풉니다.';
    const ov = h(`<div class="pause-screen"><div class="box">
      <div class="pz-ic">⏸</div><h2>일시정지</h2>
      <div class="pz-stat"><span>남은 시간 <b>${S.timeUnlimited ? '무제한' : fmt(S.remainingSec)}</b></span><span>푼 문제 <b>${solved} / ${qs.length}</b></span><span>${S.cur + 1}번에서 멈춤</span></div>
      <div class="muted" style="line-height:1.6">${where}</div>
      <div class="row" style="justify-content:center;margin-top:18px"><button class="btn" id="pzHome">홈으로 나가기</button><button class="btn primary" id="pzGo">이어서 풀기</button></div>
    </div></div>`).firstChild;
    modalRoot.appendChild(ov);
    ov.querySelector('#pzGo').onclick = () => { ov.remove(); S.paused = false; delete S.pausedAt; save(); startTick(); };
    ov.querySelector('#pzHome').onclick = () => go('home');
  }

  // ---- 밑줄(필기) ----
  function setupDraw(q) {
    const cv = root.querySelector('#draw');
    const wrap = root.querySelector('#qwrap');
    const btn = root.querySelector('#tPen');
    const dpr = window.devicePixelRatio || 1;
    const size = () => { cv.width = wrap.clientWidth * dpr; cv.height = wrap.clientHeight * dpr; cv.style.width = wrap.clientWidth + 'px'; cv.style.height = wrap.clientHeight + 'px'; };
    size();
    const ctx = cv.getContext('2d');
    const restore = () => { const d = S.drawings[q.id]; if (d) { const img = new Image(); img.onload = () => ctx.drawImage(img, 0, 0, cv.width, cv.height); img.src = d; } };
    restore();
    let drawing = false, erase = false, bar = null;
    const setPen = on => {
      penOn = on; cv.classList.toggle('on', on); btn.classList.toggle('on', on);
      if (bar) { bar.remove(); bar = null; }
      if (on) {
        bar = h(`<div class="pen-bar"><button class="btn" data-p="pen">펜</button><button class="btn" data-p="er">지우개</button><button class="btn" data-p="clr">전체 지움</button><button class="btn primary" data-p="end">완료</button></div>`).firstChild;
        root.appendChild(bar);
        bar.querySelector('[data-p=pen]').onclick = () => { erase = false; };
        bar.querySelector('[data-p=er]').onclick = () => { erase = true; };
        bar.querySelector('[data-p=clr]').onclick = () => { ctx.clearRect(0, 0, cv.width, cv.height); delete S.drawings[q.id]; save(); };
        bar.querySelector('[data-p=end]').onclick = () => setPen(false);
      }
    };
    setPen(penOn);
    btn.onclick = () => setPen(!penOn);
    const pt = e => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr]; };
    cv.onpointerdown = e => { if (!penOn) return; drawing = true; cv.setPointerCapture(e.pointerId); const [x, y] = pt(e); ctx.beginPath(); ctx.moveTo(x, y); };
    cv.onpointermove = e => {
      if (!drawing) return; const [x, y] = pt(e);
      ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
      ctx.strokeStyle = 'rgba(229,57,53,.85)'; ctx.lineWidth = (erase ? 18 : 2.5) * dpr; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.lineTo(x, y); ctx.stroke();
    };
    cv.onpointerup = cv.onpointercancel = () => { if (!drawing) return; drawing = false; S.drawings[q.id] = cv.toDataURL('image/png'); save(); };
  }

  function openMemo(q) {
    modal(`<h3>메모장 · ${S.cur + 1}번</h3><textarea id="memo">${esc(S.memos[q.id] || '')}</textarea><div class="acts"><button class="btn" data-a="c">닫기</button><button class="btn primary" data-a="s">저장</button></div>`, (m, close) => {
      const ta = m.querySelector('#memo'); ta.focus();
      m.querySelector('[data-a=c]').onclick = close;
      m.querySelector('[data-a=s]').onclick = () => { const v = ta.value.trim(); v ? (S.memos[q.id] = v) : delete S.memos[q.id]; save(); close(); render(); };
    });
  }

  // ---- 타이머 ----
  function startTick() {
    stopTimer();
    if (S.timeUnlimited) return;
    timerId = setInterval(() => {
      S.remainingSec -= 1;
      const t = document.getElementById('timer');
      if (t) { t.textContent = fmt(S.remainingSec); t.classList.toggle('low', S.remainingSec <= 600); }
      if (S.remainingSec % 5 === 0) save();
      if (S.remainingSec <= 0) { stopTimer(); save(); finalize(examId, true); }
    }, 1000);
  }
  render();
  if (S.paused) showPaused(); else startTick();
}

// =====================================================
// 전체문제 화면
// =====================================================
function viewGrid({ examId, filter = 'all' }) {
  const ex = examById(examId);
  const qs = qsOf(ex);
  const S = db.sessions[examId];
  if (!S) return go('home');
  const done = qs.filter(q => S.answers[q.id]).length;
  const checked = qs.filter(q => S.checks[q.id]).length;
  const pass = q => filter === 'all' || (filter === 'done' && S.answers[q.id]) || (filter === 'un' && !S.answers[q.id]) || (filter === 'chk' && S.checks[q.id]);
  const sections = SUBJECTS.map(sub => {
    const cells = qs.map((q, i) => ({ q, i })).filter(o => o.q.subject === sub && pass(o.q))
      .map(o => `<button class="cell ${S.answers[o.q.id] ? 'done' : ''} ${S.checks[o.q.id] ? 'chk' : ''}" data-i="${o.i}">${o.i + 1}</button>`).join('');
    if (!qs.some(q => q.subject === sub)) return '';
    return `<div class="subj"><div class="subj-h">${sub}<button class="pv" data-pv="${sub}">시험문제 미리보기</button></div><div class="cells">${cells || '<span class="muted">해당 문제 없음</span>'}</div></div>`;
  }).join('');
  root.innerHTML = `<div class="exam-head"><div class="t">${esc(ex.title)}</div>
      <div class="stat"><span class="box">전체문제<span class="num" style="color:#222">${qs.length}</span></span><span class="box">남은문제<span class="num">${qs.length - done}</span></span><span class="timer" id="timer">${S.timeUnlimited ? '∞' : fmt(S.remainingSec)}</span></div></div>
    <div class="grid-page">
      <div class="muted" style="text-align:center">아래의 각 버튼을 터치하면 해당 문제가 검색됩니다.</div>
      <div class="grid-tabs">
        <button data-f="all" class="${filter === 'all' ? 'on' : ''}">전체문제<b>${qs.length}</b></button>
        <button data-f="done" class="${filter === 'done' ? 'on' : ''}">푼문제<b>${done}</b></button>
        <button data-f="un" class="${filter === 'un' ? 'on' : ''}">안푼문제<b>${qs.length - done}</b></button>
        <button data-f="chk" class="${filter === 'chk' ? 'on' : ''}">체크한문제<b>${checked}</b></button>
      </div>
      <div class="muted" style="text-align:center;margin-bottom:8px">아래의 문제버튼을 선택하여 시험문제를 풀어주세요.</div>
      ${sections}
    </div>
    <div class="grid-foot"><button class="back" id="back">풀던문제</button><button class="submit" id="submit">답안제출</button></div>`;
  root.querySelectorAll('[data-f]').forEach(b => b.onclick = () => { stopTimer(); viewGrid({ examId, filter: b.dataset.f }); });
  root.querySelectorAll('[data-i]').forEach(b => b.onclick = () => {
    S.navMode = filter === 'chk' ? 'checked' : filter === 'un' ? 'unanswered' : 'all'; save();
    go('exam', { examId, index: +b.dataset.i });
  });
  root.querySelectorAll('[data-pv]').forEach(b => b.onclick = () => go('preview', { examId, subject: b.dataset.pv }));
  root.querySelector('#back').onclick = () => go('exam', { examId });
  root.querySelector('#submit').onclick = () => {
    const un = qs.length - done;
    confirmBox(`${un ? `안 푼 문제가 ${un}문항 있습니다.\n` : ''}답안을 제출하시겠습니까?`, '제출', () => submit(examId));
  };
  function startGridTimer() {
    if (S.timeUnlimited) return;
    timerId = setInterval(() => {
      S.remainingSec -= 1;
      const t = document.getElementById('timer'); if (t) t.textContent = fmt(S.remainingSec);
      if (S.remainingSec % 5 === 0) save();
      if (S.remainingSec <= 0) { stopTimer(); save(); finalize(examId, true); }
    }, 1000);
  }
  startGridTimer();
}

// ---- 미리보기 (답 체크 불가) ----
function viewPreview({ examId, subject }) {
  const ex = examById(examId);
  const qs = qsOf(ex);
  const S = db.sessions[examId];
  const items = qs.map((q, i) => ({ q, i })).filter(o => o.q.subject === subject).map(o => `
    <div style="border-bottom:1px solid #e3e6ea;padding:14px 0">
      <div class="q-stem" style="margin-bottom:8px"><b>${o.i + 1}.</b> <div class="stem-body">${qh(o.q, o.q.stem)}</div></div>
      ${(o.q.images || []).map(s => `<img class="q-img" src="${esc(s)}" alt="">`).join('')}
      <div style="font-size:14px;line-height:1.7">${o.q.choices.map((c, k) => `${k + 1}) ${qh(o.q, c)}`).join('<br>')}</div>
      <button class="btn" style="margin-top:8px" data-i="${o.i}">문제보기</button>
    </div>`).join('');
  root.innerHTML = `<div class="exam-head"><div class="t">${esc(ex.title)} · ${esc(subject)} 미리보기</div><div class="stat"><span class="timer">${S.timeUnlimited ? '∞' : fmt(S.remainingSec)}</span></div></div>
    <div class="page"><div class="muted">미리보기에서는 답안을 체크할 수 없습니다.</div>${items}</div>
    <div class="grid-foot"><button class="back" id="back">전체문제로</button></div>`;
  root.querySelectorAll('[data-i]').forEach(b => b.onclick = () => { S.navMode = 'all'; save(); go('exam', { examId, index: +b.dataset.i }); });
  root.querySelector('#back').onclick = () => go('grid', { examId });
  if (!S.timeUnlimited) {
    timerId = setInterval(() => { S.remainingSec -= 1; if (S.remainingSec % 5 === 0) save(); if (S.remainingSec <= 0) { stopTimer(); save(); finalize(examId, true); } }, 1000);
  }
}

// =====================================================
// 제출 / 채점
// =====================================================
function buildAttempt(examId) {
  const ex = examById(examId); const qs = qsOf(ex); const S = db.sessions[examId];
  const answers = {}; let correct = 0;
  qs.forEach(q => { answers[q.id] = S.answers[q.id] || 0; if (answers[q.id] === q.answer) correct++; });
  const used = S.timeUnlimited ? null : ex.durationMin * 60 - S.remainingSec;
  return { examId, at: S.startedAt, finishedAt: Date.now(), answers, checks: { ...S.checks }, memos: { ...S.memos }, correct, total: qs.length, usedSec: used };
}
function storeAttempt(examId) {
  const a = buildAttempt(examId);
  const i = db.attempts.findIndex(x => x.examId === examId && x.at === a.at);
  if (i >= 0) db.attempts[i] = a; else db.attempts.push(a);
  return a;
}
function submit(examId) {
  const S = db.sessions[examId];
  S.submittedOnce = true;
  storeAttempt(examId); save();
  go('submitted', { examId });
}
function finalize(examId, timeout) {
  const a = storeAttempt(examId);
  delete db.sessions[examId];
  save();
  if (timeout) {
    go('result', { attemptAt: a.at });
    modal(`<h3>시험 종료</h3><div>시험시간이 종료되어 답안이 자동 제출되었습니다.</div><div class="acts"><button class="btn primary">확인</button></div>`, (m, close) => m.querySelector('button').onclick = close);
  } else go('result', { attemptAt: a.at });
}
function viewSubmitted({ examId }) {
  const S = db.sessions[examId];
  root.innerHTML = `<div class="done-box">
      <div class="msg">답안이 성공적으로 제출되었습니다.</div>
      <div class="muted" style="margin-bottom:24px">${S && !S.timeUnlimited ? `남은 시간 ${fmt(S.remainingSec)} · ` : ''}시간 안에는 다시 풀고 재제출할 수 있습니다.</div>
      <div class="row" style="justify-content:center">
        <button class="btn" id="again">시험문제 다시풀기</button>
        <button class="btn primary" id="end">시험 종료 · 채점 결과 보기</button>
      </div></div>`;
  root.querySelector('#again').onclick = () => go('grid', { examId });
  root.querySelector('#end').onclick = () => confirmBox('시험을 종료하고 채점할까요?\n종료 후에는 이 회차를 다시 이어 풀 수 없습니다(새로 응시는 가능).', '종료', () => finalize(examId, false));
  if (S && !S.timeUnlimited) {
    timerId = setInterval(() => { S.remainingSec -= 1; if (S.remainingSec % 5 === 0) save(); if (S.remainingSec <= 0) { stopTimer(); save(); finalize(examId, true); } }, 1000);
  }
}

// =====================================================
// 결과
// =====================================================
function viewResult({ attemptAt }) {
  const a = db.attempts.find(x => x.at === attemptAt);
  const ex = examById(a.examId);
  const qs = qsOf(ex);
  const stat = (filterFn) => { const sub = qs.filter(filterFn); const c = sub.filter(q => a.answers[q.id] === q.answer).length; return { c, n: sub.length }; };
  const bar = (c, n) => `<div class="bar"><i style="width:${n ? c / n * 100 : 0}%"></i></div>`;
  const subjRows = SUBJECTS.map(s => { const r = stat(q => q.subject === s); return r.n ? `<tr><td>${s}</td><td>${r.c}/${r.n}</td><td>${Math.round(r.c / r.n * 100)}%</td><td>${bar(r.c, r.n)}</td></tr>` : ''; }).join('');
  const chapters = [...new Set(qs.map(q => q.subject + '|' + (q.chapter || '기타')))];
  const chapRows = chapters.map(k => { const [s, ch] = k.split('|'); const r = stat(q => q.subject === s && (q.chapter || '기타') === ch); return `<tr><td>${s}</td><td>${esc(ch)}</td><td>${r.c}/${r.n}</td><td>${bar(r.c, r.n)}</td></tr>`; }).join('');
  const qRows = qs.map((q, i) => {
    const my = a.answers[q.id]; const ok = my === q.answer;
    return `<tr data-i="${i}" style="cursor:pointer"><td>${i + 1}</td><td>${q.subject}</td><td>${esc(q.chapter || '')}</td><td>${my || '-'}</td><td>${q.answer}</td><td>${ok ? '<span class="mark-o">O</span>' : '<span class="mark-x">X</span>'}${a.checks && a.checks[q.id] ? ' ✓' : ''}${db.wrongNote[q.id] ? ' <span class="badge">오답노트</span>' : ''}</td></tr>`;
  }).join('');
  root.innerHTML = `<div class="page">
    <div class="row" style="justify-content:space-between"><h1 style="margin:0">${esc(ex.title)} 결과</h1><button class="btn" id="home">홈</button></div>
    <div class="muted">${new Date(a.at).toLocaleString('ko-KR')}${a.usedSec != null ? ` · 소요 ${fmt(a.usedSec)}` : ' · 시간 무제한'}</div>
    <div style="margin:16px 0"><span class="score-big">${a.correct}</span> / ${a.total} <span class="muted">(${Math.round(a.correct / a.total * 100)}%)</span></div>
    <div class="row"><button class="btn primary" id="reviewAll">처음부터 해설 보기</button><button class="btn" id="reviewWrong">틀린 문제만 해설 보기</button><button class="btn" id="wrongAll">틀린 문제 모두 오답노트에 추가</button></div>
    <h2>과목별</h2><table class="list"><thead><tr><th>과목</th><th>정답</th><th>정답률</th><th></th></tr></thead><tbody>${subjRows}</tbody></table>
    <h2>단원별</h2><table class="list"><thead><tr><th>과목</th><th>단원</th><th>정답</th><th></th></tr></thead><tbody>${chapRows}</tbody></table>
    <h2>문항별 (누르면 해설)</h2><table class="list"><thead><tr><th>#</th><th>과목</th><th>단원</th><th>내 답</th><th>정답</th><th></th></tr></thead><tbody>${qRows}</tbody></table>
  </div>`;
  root.querySelector('#home').onclick = () => go('home');
  root.querySelectorAll('[data-i]').forEach(r => r.onclick = () => go('review', { attemptAt, list: qs.map(q => q.id), index: +r.dataset.i }));
  const wrongIds = qs.filter(q => a.answers[q.id] !== q.answer).map(q => q.id);
  root.querySelector('#wrongAll').onclick = () => { wrongIds.forEach(id => db.wrongNote[id] = db.wrongNote[id] || { addedAt: Date.now(), examId: a.examId }); save(); toast(`${wrongIds.length}문항 추가`); viewResult({ attemptAt }); };
  root.querySelector('#reviewAll').onclick = () => go('review', { attemptAt, list: qs.map(q => q.id), index: 0 });
  root.querySelector('#reviewWrong').onclick = () => wrongIds.length ? go('review', { attemptAt, list: wrongIds, index: 0 }) : toast('틀린 문제가 없습니다.');
}

// ---- 해설 보기 ----
function viewReview({ attemptAt, list, index, from }) {
  const a = attemptAt ? db.attempts.find(x => x.at === attemptAt) : null;
  // 오답노트 다시 풀기 결과에서 들어오면 그때 고른 답을 보여 준다
  const r = from === 'retry' && db.retryLast ? db.retryLast : null;
  const q = QMAP[list[index]];
  const my = r ? r.answers[q.id] || 0 : a ? a.answers[q.id] : 0;
  const choices = q.choices.map((c, i) => {
    const n = i + 1;
    const cls = n === q.answer ? 'correct' : (n === my ? 'wrong' : '');
    return `<div class="choice ${cls}"><span class="circ">${n}</span><span class="txt">${qh(q, c)}</span>${n === q.answer ? '<span class="mark-o">정답</span>' : n === my ? '<span class="mark-x">내 답</span>' : ''}</div>`;
  }).join('');
  const inNote = !!db.wrongNote[q.id];
  const memo = db.wrongNote[q.id] && db.wrongNote[q.id].memo || '';
  // 시험 중 메모장: 이 응시의 메모, 오답노트에서 볼 때는 가장 최근 응시의 메모
  const examMemo = a ? (a.memos || {})[q.id] : ((db.attempts.slice().reverse().find(x => x.memos && x.memos[q.id]) || {}).memos || {})[q.id];
  root.innerHTML = `<div class="page" style="padding-bottom:90px">
    <div class="row" style="justify-content:space-between"><b>${index + 1} / ${list.length}</b><button class="btn" id="back">목록으로</button></div>
    <div class="meta">${esc(q.subject)} · ${esc(q.chapter || '')} · 출처: ${esc(q.source || '-')}</div>
    <div class="q-stem"><div class="stem-body">${qh(q, q.stem)}</div></div>
    ${(q.images || []).map(s => `<img class="q-img" src="${esc(s)}" alt="">`).join('')}
    ${choices}
    ${a || r ? `<div style="margin-top:8px">${my === q.answer ? '<span class="mark-o">정답입니다</span>' : `<span class="mark-x">오답</span> (내 답: ${my || '미응답'})`}</div>` : ''}
    ${examMemo ? `<div class="expl memo"><h4>시험 중 내 메모</h4>${esc(examMemo)}</div>` : ''}
    ${q.revision ? `<div class="expl revised"><h4>${q.revised === 'revise' ? '수정 문항 (현행 지침·오류 반영)' : '개정 안내'}</h4>${esc(q.revision)}</div>` : ''}
    <div class="expl"><h4>해설</h4>${q.explanation ? qh(q, q.explanation) : '해설 없음'}</div>
    ${q.addedNote ? `<div class="expl added"><h4>보충 (Claude 추가)</h4>${esc(q.addedNote)}</div>` : ''}
    <div style="margin-top:16px"><button class="btn ${inNote ? 'danger' : 'primary'}" id="note">${inNote ? '오답노트에서 빼기' : '오답노트에 추가'}</button></div>
    ${inNote ? `<div style="margin-top:10px"><textarea id="nmemo" placeholder="내 메모 (왜 틀렸는지, 외울 포인트)" style="width:100%;height:90px;font-family:inherit;font-size:14px;padding:8px">${esc(memo)}</textarea></div>` : ''}
  </div>
  <div class="toolbar"><button class="nav prev" id="prev">이전</button><div class="tools"></div><button class="nav next" id="next">다음</button></div>`;
  const re = (i) => viewReview({ attemptAt, list, index: i, from });
  root.querySelector('#prev').disabled = index <= 0;
  root.querySelector('#next').disabled = index >= list.length - 1;
  root.querySelector('#prev').onclick = () => { re(index - 1); window.scrollTo(0, 0); };
  root.querySelector('#next').onclick = () => { re(index + 1); window.scrollTo(0, 0); };
  root.querySelector('#back').onclick = () => from === 'wrongNote' ? go('wrongNote') : from === 'retry' ? go('retryResult') : go('result', { attemptAt });
  root.querySelector('#note').onclick = () => { inNote ? delete db.wrongNote[q.id] : (db.wrongNote[q.id] = { addedAt: Date.now(), examId: a ? a.examId : examOfQ(q.id) }); save(); re(index); };
  const nm = root.querySelector('#nmemo');
  if (nm) nm.onchange = () => { db.wrongNote[q.id].memo = nm.value; save(); };
}

// ---- 오답노트 ----
function viewWrongNote() {
  const ids = Object.keys(db.wrongNote).filter(id => QMAP[id]);
  const bySubj = SUBJECTS.map(s => ({ s, ids: ids.filter(id => QMAP[id].subject === s) })).filter(o => o.ids.length);
  const plain = s => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const tries = id => { const w = db.wrongNote[id]; return w.tries ? `<span class="badge ${w.lastOk ? '' : 'warn'}">다시 풀기 ${w.oks || 0}/${w.tries}</span>` : ''; };
  const R = db.retry && db.retry.ids.some(id => QMAP[id]) ? db.retry : null;
  root.innerHTML = `<div class="page">
    <div class="row" style="justify-content:space-between"><h1 style="margin:0">오답노트 (${ids.length})</h1><button class="btn" id="home">홈</button></div>
    ${R ? `<div class="notice row" style="justify-content:space-between"><span>다시 풀던 문제가 있습니다 (${Object.keys(R.answers).length}/${R.ids.length} 풀이)</span><span class="row"><button class="btn primary" id="rcont">이어 풀기</button><button class="btn danger" id="rdrop">그만두기</button></span></div>` : ''}
    ${ids.length ? `<div class="row" style="margin:14px 0"><button class="btn primary" id="retryAll">전체 다시 풀기</button><button class="btn" id="all">전체 해설 보며 복습</button>
      <label class="muted"><input type="checkbox" id="rshuf"> 순서 섞기</label>
      ${db.retryLast ? '<button class="btn" id="rlast">지난 다시 풀기 결과</button>' : ''}</div>
      <div class="muted">다시 풀기: 해설·정답을 가린 채 시험처럼 풀고, 마지막에 한꺼번에 채점합니다.</div>` : '<p class="muted">아직 추가된 문제가 없습니다. 결과 화면에서 추가할 수 있습니다.</p>'}
    ${bySubj.map(o => `<div class="row" style="justify-content:space-between;margin-top:24px"><h2 style="margin:0">${o.s} (${o.ids.length})</h2><button class="btn" data-rs="${esc(o.s)}">${o.s} 다시 풀기</button></div>
      <table class="list" style="margin-top:8px"><tbody>${o.ids.map(id => `<tr data-id="${esc(id)}" style="cursor:pointer"><td style="width:120px">${esc(QMAP[id].chapter || '')}</td><td>${esc(plain(QMAP[id].stem).slice(0, 70))}…${tries(id)}</td></tr>`).join('')}</tbody></table>`).join('')}
  </div>`;
  const ordered = bySubj.flatMap(o => o.ids);
  const $ = sel => root.querySelector(sel);
  $('#home').onclick = () => go('home');
  if ($('#all')) $('#all').onclick = () => go('review', { list: ordered, index: 0, from: 'wrongNote' });
  if ($('#retryAll')) $('#retryAll').onclick = () => startRetry(ordered, $('#rshuf').checked);
  if ($('#rlast')) $('#rlast').onclick = () => go('retryResult');
  if ($('#rcont')) $('#rcont').onclick = () => go('retry');
  if ($('#rdrop')) $('#rdrop').onclick = () => confirmBox('다시 풀던 기록을 지울까요?', '지우기', () => { delete db.retry; save(); go('wrongNote'); });
  root.querySelectorAll('[data-rs]').forEach(b => b.onclick = () => startRetry(bySubj.find(o => o.s === b.dataset.rs).ids, $('#rshuf').checked));
  root.querySelectorAll('[data-id]').forEach(r => r.onclick = () => go('review', { list: ordered, index: ordered.indexOf(r.dataset.id), from: 'wrongNote' }));
}

// ---- 오답노트 다시 풀기 ----
function startRetry(ids, shuffle) {
  ids = ids.filter(id => QMAP[id]);
  if (!ids.length) return toast('풀 문제가 없습니다.');
  const begin = () => {
    const list = ids.slice();
    if (shuffle) for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    const exams = [...new Set(list.map(id => (db.wrongNote[id] && db.wrongNote[id].examId) || examOfQ(id)).filter(Boolean))];
    db.retry = { ids: list, exams, answers: {}, strikes: {}, cur: 0, startedAt: Date.now() };
    save(); go('retry');
  };
  if (db.retry && Object.keys(db.retry.answers).length) confirmBox('다시 풀던 기록이 있습니다. 지우고 새로 시작할까요?', '새로 시작', begin);
  else begin();
}
function viewRetry() {
  const R = db.retry;
  const qs = R ? R.ids.map(id => QMAP[id]).filter(Boolean) : [];
  if (!qs.length) { if (R) { delete db.retry; save(); } return go('wrongNote'); }
  R.cur = Math.min(Math.max(0, R.cur || 0), qs.length - 1);
  const unanswered = () => qs.filter(q => !R.answers[q.id]).length;
  function render() {
    const q = qs[R.cur];
    const strikes = R.strikes[q.id] || [];
    const ans = R.answers[q.id];
    const choices = q.choices.map((c, i) => {
      const n = i + 1;
      return `<div class="choice ${ans === n ? 'sel' : ''} ${strikes.includes(n) ? 'struck' : ''}" data-n="${n}">
        <span class="circ">${n}</span><span class="txt">${qh(q, c)}</span>
        <button class="xbtn" data-x="${n}">오답<br>체크</button></div>`;
    }).join('');
    root.innerHTML = `<div class="exam-head"><div class="t">오답노트 다시 풀기</div>
        <div class="stat"><span class="box">전체문제<span class="num" style="color:#222">${qs.length}</span></span><span class="box">남은문제<span class="num">${unanswered()}</span></span></div></div>
      <div class="q-wrap">
        <div class="q-stem"><span class="qno">${R.cur + 1}.</span> <div class="stem-body">${qh(q, q.stem)}</div></div>
        ${(q.images || []).map(src => `<img class="q-img" src="${esc(src)}" alt="">`).join('')}
        <div id="choices">${choices}</div>
        <div class="muted" style="text-align:center;margin-top:14px">${esc(q.subject)} · ${esc(q.chapter || '')} · ${R.cur + 1} / ${qs.length}</div>
      </div>
      <div class="toolbar">
        <button class="nav prev" id="prev">이전문제</button>
        <div class="tools">
          <button class="tool" id="rList"><span class="ic">▦</span>문항 목록</button>
          <button class="tool" id="rOut"><span class="ic">⏏</span>나가기</button>
          <button class="tool" id="rGrade"><span class="ic">✓</span>채점하기</button>
        </div>
        <button class="nav next" id="next">다음문제</button>
      </div>`;
    root.querySelectorAll('.choice .txt, .choice .circ').forEach(el => el.onclick = () => {
      const n = +el.parentElement.dataset.n;
      if (R.answers[q.id] === n) delete R.answers[q.id]; else R.answers[q.id] = n;
      save(); render();
    });
    root.querySelectorAll('[data-x]').forEach(b => b.onclick = e => {
      e.stopPropagation();
      const n = +b.dataset.x; const arr = R.strikes[q.id] || [];
      R.strikes[q.id] = arr.includes(n) ? arr.filter(x => x !== n) : [...arr, n];
      save(); render();
    });
    const move = i => { R.cur = i; save(); render(); window.scrollTo(0, 0); };
    root.querySelector('#prev').disabled = R.cur <= 0;
    root.querySelector('#next').disabled = R.cur >= qs.length - 1;
    root.querySelector('#prev').onclick = () => R.cur > 0 && move(R.cur - 1);
    root.querySelector('#next').onclick = () => R.cur < qs.length - 1 && move(R.cur + 1);
    root.querySelector('#rOut').onclick = () => { toast('풀던 곳까지 저장했습니다. 오답노트에서 이어 풀 수 있습니다.'); go('wrongNote'); };
    root.querySelector('#rList').onclick = () => modal(`<h3>문항 목록</h3><div class="cells" style="grid-template-columns:repeat(8,1fr);padding:0">${qs.map((x, i) => `<button class="cell ${R.answers[x.id] ? 'done' : ''}" data-i="${i}">${i + 1}</button>`).join('')}</div>
      <div class="acts"><button class="btn" data-a="c">닫기</button></div>`, (m, close) => {
      m.querySelector('[data-a=c]').onclick = close;
      m.querySelectorAll('[data-i]').forEach(b => b.onclick = () => { close(); move(+b.dataset.i); });
    });
    root.querySelector('#rGrade').onclick = () => {
      const un = unanswered();
      confirmBox(`${un ? `안 푼 문제가 ${un}문항 있습니다.\n` : ''}채점하시겠습니까?`, '채점', () => gradeRetry(qs));
    };
  }
  render();
}
function gradeRetry(qs) {
  const R = db.retry, at = Date.now();
  const answers = {}; let correct = 0;
  qs.forEach(q => {
    const my = R.answers[q.id] || 0, ok = my === q.answer;
    answers[q.id] = my; if (ok) correct++;
    const w = db.wrongNote[q.id];
    if (w) { w.tries = (w.tries || 0) + 1; w.oks = (w.oks || 0) + (ok ? 1 : 0); w.lastOk = ok; w.lastTryAt = at; }
  });
  db.retryLast = { at, ids: qs.map(q => q.id), exams: R.exams, answers, correct, total: qs.length };
  delete db.retry;
  save();
  go('retryResult');
}
function viewRetryResult() {
  const L = db.retryLast;
  const qs = L ? L.ids.map(id => QMAP[id]).filter(Boolean) : [];
  if (!qs.length) return go('wrongNote');
  const okIds = qs.filter(q => L.answers[q.id] === q.answer).map(q => q.id);
  const wrongIds = qs.filter(q => L.answers[q.id] !== q.answer).map(q => q.id);
  const okInNote = okIds.filter(id => db.wrongNote[id]);
  const rows = qs.map((q, i) => {
    const my = L.answers[q.id], ok = my === q.answer;
    return `<tr data-i="${i}" style="cursor:pointer"><td>${i + 1}</td><td>${esc(q.subject)}</td><td>${esc(q.chapter || '')}</td><td>${my || '-'}</td><td>${q.answer}</td><td>${ok ? '<span class="mark-o">O</span>' : '<span class="mark-x">X</span>'}${db.wrongNote[q.id] ? '' : ' <span class="badge">노트에서 뺌</span>'}</td></tr>`;
  }).join('');
  root.innerHTML = `<div class="page">
    <div class="row" style="justify-content:space-between"><h1 style="margin:0">다시 풀기 결과</h1><span class="row"><button class="btn" id="wn">오답노트</button><button class="btn" id="home">홈</button></span></div>
    <div class="muted">${new Date(L.at).toLocaleString('ko-KR')}</div>
    <div style="margin:16px 0"><span class="score-big">${L.correct}</span> / ${L.total} <span class="muted">(${Math.round(L.correct / L.total * 100)}%)</span></div>
    <div class="row">
      <button class="btn primary" id="rv">처음부터 해설 보기</button>
      <button class="btn" id="rvw">틀린 문제만 해설 보기</button>
      <button class="btn" id="again">틀린 문제만 다시 풀기</button>
      <button class="btn" id="drop" ${okInNote.length ? '' : 'disabled'}>맞힌 문제 오답노트에서 빼기 (${okInNote.length})</button>
    </div>
    <h2>문항별 (누르면 해설)</h2>
    <table class="list"><thead><tr><th>#</th><th>과목</th><th>단원</th><th>내 답</th><th>정답</th><th></th></tr></thead><tbody>${rows}</tbody></table>
  </div>`;
  const $ = sel => root.querySelector(sel);
  const list = qs.map(q => q.id);
  $('#home').onclick = () => go('home');
  $('#wn').onclick = () => go('wrongNote');
  $('#rv').onclick = () => go('review', { list, index: 0, from: 'retry' });
  $('#rvw').onclick = () => wrongIds.length ? go('review', { list: wrongIds, index: 0, from: 'retry' }) : toast('틀린 문제가 없습니다.');
  $('#again').onclick = () => wrongIds.length ? startRetry(wrongIds, false) : toast('틀린 문제가 없습니다.');
  $('#drop').onclick = () => confirmBox(`이번에 맞힌 ${okInNote.length}문항을 오답노트에서 뺄까요?`, '빼기', () => { okInNote.forEach(id => delete db.wrongNote[id]); save(); viewRetryResult(); });
  root.querySelectorAll('[data-i]').forEach(r => r.onclick = () => go('review', { list, index: +r.dataset.i, from: 'retry' }));
}

// ---- 응시 기록 ----
function viewHistory() {
  const rows = db.attempts.slice().reverse().map(a => {
    const ex = examById(a.examId);
    return `<tr data-at="${a.at}" style="cursor:pointer"><td>${new Date(a.at).toLocaleString('ko-KR')}</td><td>${esc(ex ? ex.title : a.examId)}</td><td>${a.correct}/${a.total}</td><td>${a.usedSec != null ? fmt(a.usedSec) : '무제한'}</td></tr>`;
  }).join('');
  root.innerHTML = `<div class="page"><div class="row" style="justify-content:space-between"><h1 style="margin:0">응시 기록</h1><button class="btn" id="home">홈</button></div>
    <table class="list" style="margin-top:14px"><thead><tr><th>일시</th><th>모의고사</th><th>점수</th><th>소요</th></tr></thead><tbody>${rows || '<tr><td colspan="4">기록 없음</td></tr>'}</tbody></table></div>`;
  root.querySelector('#home').onclick = () => go('home');
  root.querySelectorAll('[data-at]').forEach(r => r.onclick = () => { const at = +r.dataset.at; if (examById(db.attempts.find(x => x.at === at).examId)) go('result', { attemptAt: at }); });
}

// ---- 계산기 ----
function openCalc() {
  modal(`<h3>계산기</h3><input class="calc-disp" id="cd" readonly value="0">
    <div class="calc-keys">${['7','8','9','/','4','5','6','*','1','2','3','-','0','.','(',')','C','⌫','=','+'].map(k => `<button data-k="${k}">${k}</button>`).join('')}</div>
    <div class="acts"><button class="btn" data-a="c">닫기</button></div>`, (m, close) => {
    const d = m.querySelector('#cd'); let expr = '';
    m.querySelector('[data-a=c]').onclick = close;
    m.querySelectorAll('[data-k]').forEach(b => b.onclick = () => {
      const k = b.dataset.k;
      if (k === 'C') expr = '';
      else if (k === '⌫') expr = expr.slice(0, -1);
      else if (k === '=') {
        if (!/^[0-9+\-*/(). ]+$/.test(expr)) { d.value = '오류'; expr = ''; return; }
        try { const r = Function(`"use strict";return (${expr})`)(); expr = Number.isFinite(r) ? String(+r.toFixed(10)) : ''; d.value = expr || '오류'; return; }
        catch { d.value = '오류'; expr = ''; return; }
      } else expr += k;
      d.value = expr || '0';
    });
  });
}

// =====================================================
// 앱으로 설치 (PWA) — 갈래와 같은 방식: 설치 바 + 홈의 설치 패널 + 안드로이드/삼성 인터넷 안내
// =====================================================
let installEvt = null;
const MOBILE = /android/i.test(navigator.userAgent);
const INSTALL_HIDE = 'res-cbt-install-hidden';
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const canInstall = () => !LOCAL && location.protocol === 'https:';
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; showInstallBar(); if (curView === 'home') go('home'); });
window.addEventListener('appinstalled', () => { installEvt = null; document.getElementById('installBar')?.remove(); toast('앱으로 설치했습니다. 홈 화면(앱 목록)에서 열어 보세요'); if (curView === 'home') go('home'); });

function installPanel() {
  if (!canInstall() || installed()) return '';
  return `<div class="install-panel"><img src="icons/icon-192.png" alt=""><div><b>앱으로 설치</b><span class="muted">홈 화면·바탕화면에 앱으로 추가 (갤럭시 탭·폰, PC Chrome/Edge)</span></div><button class="btn primary" id="installBtn">설치</button></div>`;
}
function showInstallBar() {
  if (!canInstall() || installed() || document.getElementById('installBar') || localStorage.getItem(INSTALL_HIDE)) return;
  if (!MOBILE && !installEvt) return;
  if (curView === 'exam') return; // 시험 중에는 띄우지 않음
  const bar = h(`<div id="installBar" class="install-bar"><img src="icons/icon-192.png" alt=""><div><b>RES 모의고사를 앱으로 설치</b><small>홈 화면에서 바로 열고, 받아 둔 회차는 오프라인에서도 풀어요</small></div>
    <button class="btn primary" data-act="install">설치</button><button class="x" data-act="install-x" aria-label="닫기">✕</button></div>`).firstChild;
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'install') installApp();
    else { localStorage.setItem(INSTALL_HIDE, '1'); bar.remove(); }
  });
  document.body.append(bar);
}
async function installApp() {
  if (installed()) return toast('이미 앱으로 실행 중입니다');
  if (installEvt) {
    installEvt.prompt();
    const r = await installEvt.userChoice.catch(() => null);
    if (r && r.outcome === 'accepted') document.getElementById('installBar')?.remove();
    installEvt = null;
    return;
  }
  const samsung = /SamsungBrowser/i.test(navigator.userAgent);
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const steps = samsung
    ? `<li>주소창 오른쪽의 <b>⬇ 설치 아이콘</b>을 누르거나</li><li>아래 <b>≡ 메뉴 → 현재 페이지 추가 → 홈 화면</b></li><li><b>추가</b>를 누르면 홈 화면에 RES 모의고사 아이콘이 생겨요</li>`
    : ios
    ? `<li>Safari 아래(또는 위)의 <b>공유 버튼 ⬆</b>을 누르세요</li><li><b>홈 화면에 추가</b>를 누르세요</li><li>홈 화면에 RES 모의고사 아이콘이 생겨요</li>`
    : MOBILE
    ? `<li>Chrome 오른쪽 위 <b>⋮ 메뉴</b>를 누르세요</li><li><b>앱 설치</b> (또는 <b>홈 화면에 추가 → 설치</b>)를 누르세요</li><li>홈 화면·앱 서랍에 RES 모의고사 아이콘이 생겨요</li>`
    : `<li>Chrome/Edge 주소창 오른쪽의 <b>설치 아이콘(⊕ 또는 모니터 모양)</b>을 누르거나</li><li><b>⋮ 메뉴 → 전송, 저장, 공유 → 페이지를 앱으로 설치</b>(Edge: <b>… → 앱 → 이 사이트를 앱으로 설치</b>)</li><li>바탕화면·시작 메뉴에 RES 모의고사 앱이 생겨요</li>`;
  modal(`<h3>앱으로 설치</h3><ol class="install-steps">${steps}</ol>
    <div class="muted" style="line-height:1.6">설치하면 주소창 없이 시험 화면 전체를 쓰고, 한 번 연 회차는 인터넷이 없어도 풀 수 있어요. 기록은 Google 로그인으로 다른 기기와 동기화돼요.</div>
    <div class="acts"><button class="btn primary" data-a="ok">확인</button></div>`, (m, close) => { m.querySelector('[data-a=ok]').onclick = close; });
}
if (canInstall() && 'serviceWorker' in navigator) {
  // 새 버전이 화면을 넘겨받으면 한 번 새로고침(처음 설치 때와 시험 중에는 제외)
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || curView === 'exam' || curView === 'retry') return;
    reloaded = true; location.reload();
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}
setTimeout(showInstallBar, 1500);

const VIEWS = { home: viewHome, intro: viewIntro, exam: viewExam, grid: viewGrid, preview: viewPreview, submitted: viewSubmitted, result: viewResult, review: viewReview, wrongNote: viewWrongNote, retry: viewRetry, retryResult: viewRetryResult, history: viewHistory };
if (LOCAL) {
  go('home');
  // 시작 시 이전에 연결한 동기화 폴더가 있으면 자동으로 불러오기(권한이 유지된 경우)
  FolderSync.resume(false).then(changed => { if (changed && curView === 'home') go('home'); else FolderSync.renderBadge(); });
  // 다른 컴퓨터에서 공부한 뒤 이 창으로 돌아오면 홈 화면에서만 다시 불러옴(시험 중에는 덮어쓰지 않음)
  window.addEventListener('focus', () => { if (FolderSync.connected && curView === 'home') FolderSync.pull().then(c => c && go('home')); });
} else {
  if (GDrive.handleAuthReturn()) return; // 토큰 무음 갱신용 iframe 안
  if (GDrive.error) setTimeout(() => toast(GDrive.error), 300);
  Content.loadIndex(false).catch(() => {}).then(() => go('home'));
  const refresh = async () => {
    if (Shared.on) { try { await Content.loadIndex(true); } catch (e) { toast(e.message); } }
    if (!GDrive.enabled) { if (Shared.on && curView === 'home') go('home'); return; }
    try { await GDrive.ensureEmail(); if (!Shared.on) await Content.loadIndex(true); } catch (e) { DriveSync.note(e); }
    await DriveSync.pull();
    if (curView === 'home') go('home');
  };
  refresh();
  // 다른 기기에서 공부한 뒤 돌아오면 홈 화면에서만 다시 불러옴(시험 중에는 덮어쓰지 않음)
  let last = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && curView === 'home' && Date.now() - last > 30e3) { last = Date.now(); refresh(); }
  });
  window.addEventListener('online', () => DriveSync.push());
}
})();
