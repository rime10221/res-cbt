// Google Drive 연결 (갈래 js/sync.js 방식: OAuth 토큰 흐름 + drive.file 권한)
// 내 드라이브/ResCBT/ 폴더에 문제 팩(res-index.json, pack-*.json)과 학습 기록(progress.json)을 둔다.
// drive.file 권한이라 이 앱이 만든 파일만 보이고, 폴더는 비공개 그대로다.
window.GDrive = (() => {
  'use strict';
  // 갈래와 같은 OAuth 클라이언트(설정에서 바꿀 수 있음)
  const DEFAULT_CLIENT_ID = '83549191023-4v8ggp4pbt9q8oen511nk0cvv2jo9c4a.apps.googleusercontent.com';
  const SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email';
  const AUTH_EP = 'https://accounts.google.com/o/oauth2/v2/auth';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const FOLDER = 'ResCBT';
  const KEY = 'res-cbt-gdrive';
  const now = () => Date.now();

  const st = Object.assign({ enabled: false, clientId: '', email: '', token: '', exp: 0, folderId: '', files: {}, needLogin: false },
    JSON.parse(localStorage.getItem(KEY) || '{}'));
  const save = () => localStorage.setItem(KEY, JSON.stringify(st));

  const clientId = () => st.clientId || DEFAULT_CLIENT_ID;
  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
  const usable = () => /^https?:$/.test(location.protocol);

  function authUrl(silent) {
    const p = new URLSearchParams({
      client_id: clientId(), redirect_uri: redirectUri(), response_type: 'token',
      scope: SCOPES, include_granted_scopes: 'true', state: silent ? 'silent' : 'interactive',
    });
    if (silent) p.set('prompt', 'none');
    if (st.email) p.set('login_hint', st.email);
    return `${AUTH_EP}?${p}`;
  }
  function storeToken(p) {
    st.token = p.get('access_token');
    st.exp = now() + Math.max(60, Number(p.get('expires_in') || 3600) - 90) * 1000;
    st.needLogin = false;
    save();
  }

  // 앱 시작 시 가장 먼저 호출. 무음 갱신 iframe 안이면 true(앱을 띄우지 않음)
  let error = '';
  function handleAuthReturn() {
    const h = location.hash;
    if (!/access_token=|error=/.test(h)) return false;
    const p = new URLSearchParams(h.slice(1));
    if (window.parent !== window) {
      window.parent.postMessage({ resCbtAuth: Object.fromEntries(p) }, location.origin);
      return true;
    }
    if (p.get('access_token')) { storeToken(p); st.enabled = true; save(); }
    else error = '로그인이 취소되었거나 실패했습니다: ' + (p.get('error') || '');
    history.replaceState(null, '', location.pathname + location.search);
    return false;
  }

  function silentIframe() {
    return new Promise((resolve, reject) => {
      const f = document.createElement('iframe');
      f.style.display = 'none';
      f.src = authUrl(true);
      const done = (fn, v) => { clearTimeout(to); window.removeEventListener('message', onMsg); f.remove(); fn(v); };
      const onMsg = e => {
        if (e.origin !== location.origin || !e.data || !e.data.resCbtAuth) return;
        const p = new URLSearchParams(e.data.resCbtAuth);
        if (p.get('access_token')) { storeToken(p); done(resolve, st.token); } else done(reject, new Error('login_required'));
      };
      const to = setTimeout(() => done(reject, new Error('login_required')), 8000);
      window.addEventListener('message', onMsg);
      document.body.append(f);
    });
  }

  function login() { location.href = authUrl(false); }
  function logout() {
    if (st.token) fetch(`https://oauth2.googleapis.com/revoke?token=${st.token}`, { method: 'POST' }).catch(() => {});
    Object.assign(st, { enabled: false, token: '', exp: 0, email: '', folderId: '', files: {}, needLogin: false });
    save();
  }

  async function getToken() {
    if (st.token && st.exp > now()) return st.token;
    try { return await silentIframe(); }
    catch { st.needLogin = true; save(); throw new Error('login_required'); }
  }
  async function gfetch(url, opt = {}) {
    const token = await getToken();
    const r = await fetch(url, Object.assign({}, opt, { headers: Object.assign({}, opt.headers || {}, { Authorization: `Bearer ${token}` }) }));
    if (r.status === 401) { st.token = ''; st.exp = 0; save(); }
    return r;
  }
  async function gjson(url, opt) {
    const r = await gfetch(url, opt);
    if (!r.ok) throw new Error(`Drive ${r.status}: ${(await r.text()).slice(0, 160)}`);
    return r.json();
  }

  async function ensureEmail() {
    if (st.email) return;
    try { st.email = (await gjson('https://www.googleapis.com/oauth2/v3/userinfo')).email || ''; save(); } catch {}
  }
  async function folderId() {
    if (st.folderId) return st.folderId;
    const q = encodeURIComponent(`name='${FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const r = await gjson(`${API}/files?q=${q}&fields=files(id)&spaces=drive`);
    if (r.files && r.files.length) st.folderId = r.files[0].id;
    else st.folderId = (await gjson(`${API}/files?fields=id`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
    })).id;
    save();
    return st.folderId;
  }
  // 폴더 안 파일 목록 {name: {id, size, modifiedTime}} — 이름 → id 캐시도 갱신
  async function list() {
    const fid = await folderId();
    const out = {};
    let token = '';
    do {
      const q = encodeURIComponent(`'${fid}' in parents and trashed=false`);
      const r = await gjson(`${API}/files?q=${q}&fields=nextPageToken,files(id,name,size,modifiedTime)&pageSize=1000&spaces=drive${token ? '&pageToken=' + token : ''}`);
      (r.files || []).forEach(f => { if (!out[f.name] || f.modifiedTime > out[f.name].modifiedTime) out[f.name] = f; });
      token = r.nextPageToken || '';
    } while (token);
    st.files = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.id]));
    save();
    return out;
  }
  async function idOf(name) {
    if (st.files[name]) return st.files[name];
    await list();
    return st.files[name] || '';
  }
  // 파일 받기(JSON). 없으면 null
  async function readJson(name) {
    let id = await idOf(name);
    if (!id) return null;
    let r = await gfetch(`${API}/files/${id}?alt=media`);
    if (r.status === 404) { delete st.files[name]; save(); id = await idOf(name); if (!id) return null; r = await gfetch(`${API}/files/${id}?alt=media`); }
    if (!r.ok) throw new Error(`Drive ${r.status}`);
    return r.json();
  }
  // 파일 쓰기(같은 이름이 있으면 덮어씀). body: 문자열 또는 Blob
  async function write(name, body, type = 'application/json') {
    const fid = await folderId();
    const id = await idOf(name);
    if (id) {
      const r = await gfetch(`${UPLOAD}/files/${id}?uploadType=media&fields=id`, { method: 'PATCH', headers: { 'Content-Type': type }, body });
      if (r.ok) return;
      if (r.status !== 404) throw new Error(`Drive 업로드 ${r.status}`);
      delete st.files[name];
    }
    // 새 파일: 메타데이터 생성 후 내용 업로드(큰 파일도 안전)
    const meta = await gjson(`${API}/files?fields=id`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parents: [fid], mimeType: type }),
    });
    const r = await gfetch(`${UPLOAD}/files/${meta.id}?uploadType=media&fields=id`, { method: 'PATCH', headers: { 'Content-Type': type }, body });
    if (!r.ok) throw new Error(`Drive 업로드 ${r.status}`);
    st.files[name] = meta.id;
    save();
  }

  return {
    usable, handleAuthReturn, login, logout, getToken, ensureEmail, list, readJson, write, redirectUri,
    get enabled() { return st.enabled; }, get email() { return st.email; }, get needLogin() { return st.needLogin; },
    get error() { return error; }, get clientId() { return clientId(); },
    setClientId(v) { st.clientId = v.trim(); st.token = ''; st.exp = 0; save(); },
  };
})();
