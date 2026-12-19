/* おもいで付箋ボード — bgm.js  v1.13.0
 * BGM（バックミュージック）
 *   ・YouTube／YouTube Music（曲・プレイリスト）、音声ファイルのURL、この端末の音声ファイルを登録して流す
 *   ・v1.13.0：Googleドライブのフォルダを指定して、中の音声ファイルを順に流す（GAS v1.13.0 以上）
 *             受け取った曲はこの端末にしばらく保存し、2回目からはすぐ流れる
 *   ・曲の一覧はアカウントに保存（GAS v1.10.0 以上）。古いGASの時はこの端末に保存
 *   ・画面右下のプレーヤーは、走馬灯などのビューワーの上にも表示される
 *   ・走馬灯のナレーション中はBGMを小さくする／走馬灯の再生と一緒に流す（設定で切替）
 */
(() => {
  'use strict';
  const A = window.OmoideApp;
  if (!A) return;

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = A.esc;
  const toast = (m, t) => A.toast(m, t);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  const K = {
    vol: 'omoide.bgm.vol', mode: 'omoide.bgm.mode', last: 'omoide.bgm.last', playing: 'omoide.bgm.playing',
    open: 'omoide.bgm.open', order: 'omoide.bgm.order', localList: 'omoide.bgm.localList',
    resume: 'omoide.bgm.resume', cinema: 'omoide.bgm.cinema', duck: 'omoide.bgm.duck',
  };
  const MODES = [
    { v: 'order', icon: '🔁', label: '順番にくり返す' },
    { v: 'shuffle', icon: '🔀', label: 'シャッフル' },
    { v: 'one', icon: '🔂', label: '1曲をくり返す' },
  ];
  const DUCK = 0.25;            // ナレーション中の音量（元の音量に対する割合）
  const opt = (k, d) => { const v = localStorage.getItem(K[k]); return v === null ? d : v === '1'; };
  const setOpt = (k, on) => localStorage.setItem(K[k], on ? '1' : '0');

  const B = {
    server: [], files: [], items: [],
    idx: -1, curId: localStorage.getItem(K.last) || '',
    playing: false, loaded: false, loading: null, serverOk: true,
    mode: MODES.some(m => m.v === localStorage.getItem(K.mode)) ? localStorage.getItem(K.mode) : 'order',
    vol: clamp(Number(localStorage.getItem(K.vol) ?? 40) || 0, 0, 100),
    ducked: false, errors: 0,
    yt: null, ytReady: false, ytPromise: null, ytApi: null, ytTitle: '',
    // v1.13.0 ドライブのフォルダ
    dtracks: new Map(),   // musicId → 曲の一覧
    dFor: '', dorder: [], dpos: 0, dTrack: null, dLoad: null, dseq: 0, dUrl: '',
  };
  if (localStorage.getItem(K.vol) === null) B.vol = 40;

  const audio = new Audio();
  audio.preload = 'auto';

  const dock = $('#bgm-dock');
  const dlg = $('#dlg-bgm');

  /* ============================================================
   * この端末の音声ファイル（IndexedDB）
   * ============================================================ */
  const FDB = (() => {
    let p = null;
    const open = () => p || (p = new Promise((res, rej) => {
      const r = indexedDB.open('omoide-bgm', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('dcache')) d.createObjectStore('dcache', { keyPath: 'id' });   // v1.13.0 ドライブの曲
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => { p = null; rej(r.error); };
    }));
    const tx = async (mode, fn, store = 'files') => {
      const d = await open();
      return new Promise((res, rej) => {
        const t = d.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.oncomplete = () => res(req ? req.result : undefined);
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('保存できませんでした。'));
      });
    };
    return {
      all: () => tx('readonly', st => st.getAll()),
      put: rec => tx('readwrite', st => st.put(rec)),
      del: id => tx('readwrite', st => st.delete(id)),
      // ドライブの曲のキャッシュ
      dget: id => tx('readonly', st => st.get(id), 'dcache'),
      dput: rec => tx('readwrite', st => st.put(rec), 'dcache'),
      dall: () => tx('readonly', st => st.getAll(), 'dcache'),
      ddel: id => tx('readwrite', st => st.delete(id), 'dcache'),
    };
  })();
  const DCACHE_MAX_BYTES = 400 * 1024 * 1024;   // ドライブの曲をこの端末に保存する上限（合計）
  const DCACHE_MAX_COUNT = 80;
  async function pruneDriveCache() {
    try {
      const all = (await FDB.dall()) || [];
      all.sort((a, b) => (b.at || 0) - (a.at || 0));
      let total = 0;
      for (let i = 0; i < all.length; i++) {
        total += all[i].size || 0;
        if (i >= DCACHE_MAX_COUNT || total > DCACHE_MAX_BYTES) await FDB.ddel(all[i].id);
      }
    } catch (_) { /* noop */ }
  }
  const fileItem = rec => ({ musicId: 'f:' + rec.id, fileId: rec.id, kind: 'file', title: rec.title, blob: rec.blob, createdAt: rec.createdAt });

  /* 古いGASのときは、曲の一覧をこの端末（localStorage）に保存する */
  const readLocalList = () => { try { const a = JSON.parse(localStorage.getItem(K.localList) || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; } };
  const writeLocalList = a => localStorage.setItem(K.localList, JSON.stringify(a));

  /* ============================================================
   * URL の読み取り
   * ============================================================ */
  function parseYouTube(url) {
    const s = String(url || '').trim();
    if (!/^https?:\/\/([\w-]+\.)?(youtube\.com|youtu\.be)\//i.test(s)) return null;
    let u; try { u = new URL(s); } catch (_) { return null; }
    const idOk = v => /^[A-Za-z0-9_-]{11}$/.test(v || '');
    let videoId = '';
    const m = s.match(/youtu\.be\/([A-Za-z0-9_-]{11})/) || s.match(/youtube\.com\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
    if (m) videoId = m[1];
    if (!videoId && idOk(u.searchParams.get('v'))) videoId = u.searchParams.get('v');
    const list = u.searchParams.get('list') || '';
    const listId = /^[A-Za-z0-9_-]{10,}$/.test(list) ? list : '';
    return { videoId, listId, music: /music\.youtube\.com/i.test(u.hostname) };
  }
  /** Googleドライブの共有リンクを、直接読める形に直す */
  function audioUrl(url) {
    const s = String(url || '');
    const m = s.match(/drive\.google\.com\/file\/d\/([\w-]{20,})/) || s.match(/drive\.google\.com\/(?:open|uc)\?(?:.*&)?id=([\w-]{20,})/);
    return m ? `https://drive.google.com/uc?export=download&id=${m[1]}` : s;
  }
  async function fetchYouTubeTitle(url) {
    try {
      const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(url));
      if (!r.ok) return '';
      const j = await r.json();
      return String((j && j.title) || '');
    } catch (_) { return ''; }
  }
  /** Googleドライブのフォルダ／ファイルのリンクか */
  function parseDrive(url) {
    const s = String(url || '').trim();
    const m = s.match(/drive\.google\.com\/[^?#]*folders\/([\w-]{10,})/);
    if (m) return { type: 'folder', id: m[1] };
    const f = s.match(/drive\.google\.com\/file\/d\/([\w-]{10,})/) || s.match(/drive\.google\.com\/(?:open|uc)\?(?:.*&)?id=([\w-]{10,})/);
    if (f) return { type: 'any', id: f[1] };
    if (/^[\w-]{20,}$/.test(s)) return { type: 'any', id: s };
    return null;
  }
  function badge(it) {
    if (it.kind === 'file') return 'この端末の音声ファイル';
    if (it.kind === 'drive') {
      const tr = B.dtracks.get(it.musicId);
      if (it.driveType === 'file') return 'Googleドライブの音声ファイル';
      return 'Googleドライブのフォルダ' + (tr ? `・${tr.length}曲` : '');
    }
    if (it.kind === 'url') return '音声ファイルのURL';
    const name = /music\.youtube\.com/i.test(it.url || '') ? 'YouTube Music' : 'YouTube';
    return it.listId && !it.videoId ? `${name}・プレイリスト` : name;
  }

  /* ============================================================
   * 曲の一覧
   * ============================================================ */
  function rebuild() {
    const all = [...B.server, ...B.files];
    let order = [];
    try { order = JSON.parse(localStorage.getItem(K.order) || '[]'); } catch (_) { /* noop */ }
    const pos = id => { const i = order.indexOf(id); return i < 0 ? 1e6 : i; };
    B.items = all.map((it, i) => ({ it, i })).sort((a, b) => (pos(a.it.musicId) - pos(b.it.musicId)) || (a.i - b.i)).map(x => x.it);
    B.idx = B.items.findIndex(x => x.musicId === B.curId);
  }
  const cur = () => B.items[B.idx] || null;
  function saveOrder() {
    localStorage.setItem(K.order, JSON.stringify(B.items.map(x => x.musicId)));
    if (B.serverOk) {
      const ids = B.items.filter(x => x.kind !== 'file').map(x => x.musicId);
      A.api('reorderMusic', { ids }).then(r => { B.server = r.music || B.server; }).catch(e => toast(e.message, 'error'));
    } else {
      writeLocalList(B.items.filter(x => x.kind !== 'file').map(stripLocal));
    }
  }
  const stripLocal = x => ({ musicId: x.musicId, kind: x.kind, title: x.title, url: x.url, videoId: x.videoId || '', listId: x.listId || '' });

  async function load(force) {
    if (!A.loggedIn()) return;
    if (B.loading) return B.loading;
    if (B.loaded && !force) return;
    B.loading = (async () => {
      try {
        const r = await A.api('listMusic');
        B.server = r.music || [];
        B.serverOk = true;
        // 古いGASの時にこの端末へ保存していた曲があれば、アカウントへ移す
        const old = readLocalList();
        if (old.length) {
          for (const x of old) {
            try { const s = await A.api('saveMusic', { item: { kind: x.kind, url: x.url, title: x.title, songOnly: !x.listId, listOnly: !x.videoId } }); B.server = s.music || B.server; } catch (_) { /* noop */ }
          }
          localStorage.removeItem(K.localList);
        }
      } catch (e) {
        if (/不明な操作|listMusic/.test(e.message || '')) { B.serverOk = false; B.server = readLocalList(); }
        else { console.warn('BGM の一覧を読み込めませんでした', e); B.server = B.server || []; }
      }
      try { B.files = (await FDB.all() || []).map(fileItem); } catch (_) { B.files = []; }
      B.loaded = true;
      rebuild();
      dock.hidden = false;
      dock.dataset.state = localStorage.getItem(K.open) === '1' ? 'open' : 'closed';
      renderAll();
      if (B.items.some(x => x.kind === 'youtube')) ensureYT().catch(() => {});
    })();
    try { await B.loading; } finally { B.loading = null; }
  }

  /* ============================================================
   * YouTube プレーヤー
   * ============================================================ */
  function loadYTApi() {
    if (B.ytApi) return B.ytApi;
    B.ytApi = new Promise((res, rej) => {
      if (window.YT && window.YT.Player) return res();
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { try { if (prev) prev(); } catch (_) { /* noop */ } res(); };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.async = true;
      s.onerror = () => { B.ytApi = null; rej(new Error('YouTube の再生部品を読み込めませんでした。通信状態を確認してください。')); };
      document.head.appendChild(s);
    });
    return B.ytApi;
  }
  function ensureYT() {
    if (B.ytPromise) return B.ytPromise;
    B.ytPromise = loadYTApi().then(() => new Promise(res => {
      B.yt = new window.YT.Player('bgm-yt', {
        width: 212, height: 119,
        playerVars: { playsinline: 1, rel: 0, modestbranding: 1, controls: 1, origin: location.origin },
        events: {
          onReady: () => { B.ytReady = true; applyVolume(false); res(B.yt); },
          onStateChange: onYTState,
          onError: onYTError,
        },
      });
    }));
    B.ytPromise.catch(() => { B.ytPromise = null; });
    return B.ytPromise;
  }
  function ytCall(fn) { if (B.ytReady && B.yt) { try { return fn(B.yt); } catch (_) { /* noop */ } } return undefined; }

  function onYTState(e) {
    const it = cur();
    if (!it || it.kind !== 'youtube') return;
    const YTS = window.YT.PlayerState;
    if (e.data === YTS.PLAYING) {
      B.errors = 0;
      const d = ytCall(p => p.getVideoData()) || {};
      B.ytTitle = d.title || '';
      setPlaying(true);
    } else if (e.data === YTS.PAUSED) {
      if (B.playing && !B.switching) setPlaying(false);   // YouTube の画面で一時停止した時
    } else if (e.data === YTS.ENDED) {
      if (it.listId && !it.videoId) {
        const pl = ytCall(p => p.getPlaylist()) || [];
        const i = ytCall(p => p.getPlaylistIndex());
        if (B.mode === 'one') return;                    // setLoop(true) で最初に戻る
        if (typeof i === 'number' && i < pl.length - 1) return;   // プレイリストの次の曲へ自動で進む
        next(true);
      } else if (B.mode === 'one') {
        ytCall(p => { p.seekTo(0, true); p.playVideo(); });
      } else {
        next(true);
      }
    }
  }
  function onYTError(e) {
    const it = cur();
    if (!it || it.kind !== 'youtube') return;
    const msg = { 2: 'リンクの形が正しくありません', 5: 'このブラウザでは再生できません', 100: '曲が見つかりません（削除・非公開の可能性）', 101: '持ち主がほかのサイトでの再生を許可していません', 150: '持ち主がほかのサイトでの再生を許可していません' }[e.data] || '再生できませんでした';
    trackError(`「${it.title}」：${msg}`);
  }

  /* ============================================================
   * 再生
   * ============================================================ */
  function play(i) {
    const n = B.items.length;
    if (!n) { openDialog(); toast('先に曲を登録してください。'); return; }
    i = ((i % n) + n) % n;
    const it = B.items[i];
    B.idx = i; B.curId = it.musicId; B.ytTitle = '';
    localStorage.setItem(K.last, it.musicId);
    if (it.kind !== 'drive') { B.dTrack = null; B.dLoad = null; B.dseq++; }
    setPlaying(true);
    if (it.kind === 'youtube') playYT(it);
    else if (it.kind === 'drive') playDrive(it, 0, true);
    else playAudio(it);
  }
  function playAudio(it) {
    B.switching = true;
    ytCall(p => p.stopVideo());
    B.switching = false;
    let src;
    if (it.kind === 'file') src = it._url || (it._url = URL.createObjectURL(it.blob));
    else src = audioUrl(it.url);
    if (audio.src !== src) audio.src = src;
    audio.currentTime = 0;
    audio.loop = B.mode === 'one';
    applyVolume(false);
    const p = audio.play();
    if (p) p.catch(err => {
      if (err && err.name === 'NotAllowedError') { setPlaying(false); toast('ブラウザの制限で自動では始められませんでした。▶を押してください。', 'warn'); }
      else if (err && err.name !== 'AbortError') trackError(`「${it.title}」を再生できませんでした`);
    });
    mediaSession(it);
  }
  function playYT(it) {
    audio.pause();
    const go = () => {
      B.switching = true;
      ytCall(p => {
        if (it.listId && !it.videoId) p.loadPlaylist({ list: it.listId, listType: 'playlist', index: 0 });
        else p.loadVideoById(it.videoId);
        p.setLoop(B.mode === 'one' && !!it.listId && !it.videoId);
      });
      B.switching = false;
      applyVolume(false);
    };
    if (B.ytReady) go();
    else ensureYT().then(() => { if (cur() === it && B.playing) go(); }).catch(e => { setPlaying(false); toast(e.message, 'error'); });
    mediaSession(it);
  }
  /* ============================================================
   * Googleドライブのフォルダ（v1.13.0）
   * ============================================================ */
  async function driveTracks(it, refresh) {
    if (!refresh && B.dtracks.has(it.musicId)) return B.dtracks.get(it.musicId);
    const r = await A.api('listDriveTracks', { musicId: it.musicId, refresh: !!refresh }, { timeoutMs: 90000 });
    const tr = r.tracks || [];
    B.dtracks.set(it.musicId, tr);
    return tr;
  }
  const blobType = t => {
    const m = String(t.mimeType || '');
    if (/^audio\//i.test(m) && !/x-m4a/i.test(m)) return m;
    const ext = (String(t.title || '') + String(t.mimeType || '')).toLowerCase();
    return /m4a|mp4|aac/.test(ext) ? 'audio/mp4' : (m || 'audio/mpeg');
  };
  const inflight = new Map();
  /** 曲の中身を受け取る（この端末に保存済みならそれを使う） */
  function driveBlob(it, t, onProgress) {
    const key = `${t.fileId}:${t.updated || 0}`;
    if (inflight.has(key)) {
      const p = inflight.get(key);
      if (onProgress) p.listeners.push(onProgress);
      return p;
    }
    const listeners = onProgress ? [onProgress] : [];
    const p = (async () => {
      try {
        const rec = await FDB.dget(key);
        if (rec && rec.blob) { FDB.dput(Object.assign(rec, { at: Date.now() })).catch(() => {}); return rec.blob; }
      } catch (_) { /* noop */ }
      const parts = [];
      let offset = 0, size = t.size || 0, done = false, guard = 0;
      while (!done && guard++ < 200) {
        const r = await A.api('getDriveAudio', { musicId: it.musicId, fileId: t.fileId, offset }, { timeoutMs: 120000 });
        size = r.size || size;
        if (r.data) {
          const bin = atob(r.data);
          const u8 = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
          parts.push(u8);
          offset += u8.length;
        }
        done = !!r.done || !r.data;
        const pct = size ? Math.min(100, Math.round(offset * 100 / size)) : null;
        listeners.forEach(fn => { try { fn(pct); } catch (_) { /* noop */ } });
      }
      const blob = new Blob(parts, { type: blobType(t) });
      try { await FDB.dput({ id: key, fileId: t.fileId, blob, size: blob.size, at: Date.now() }); pruneDriveCache(); } catch (_) { /* 保存できなくても流す */ }
      return blob;
    })();
    p.listeners = listeners;
    inflight.set(key, p);
    p.then(() => inflight.delete(key), () => inflight.delete(key));
    return p;
  }
  function shuffled(n) {
    const a = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  /** フォルダの pos 番目の曲を流す（fresh=true：フォルダの最初から。シャッフルなら並びを作り直す） */
  async function playDrive(it, pos, fresh) {
    const seq = ++B.dseq;
    audio.pause();
    B.switching = true;
    ytCall(p => p.stopVideo());
    B.switching = false;
    B.dLoad = 0;
    renderPlayer();
    let tracks;
    try { tracks = await driveTracks(it); }
    catch (e) {
      if (seq !== B.dseq) return;
      B.dLoad = null;
      if (/不明な操作/.test(e.message || '')) { setPlaying(false); toast('Googleドライブの曲を流すには、GAS を v1.13.0 で再デプロイしてください。', 'error'); return; }
      return trackError(`「${it.title}」：${e.message}`);
    }
    if (seq !== B.dseq) return;
    if (!tracks.length) { B.dLoad = null; return trackError(`「${it.title}」に音声ファイルがありません`); }
    if (fresh || B.dFor !== it.musicId || B.dorder.length !== tracks.length) {
      B.dorder = B.mode === 'shuffle' ? shuffled(tracks.length) : tracks.map((_, i) => i);
      B.dFor = it.musicId;
    }
    pos = clamp(pos, 0, B.dorder.length - 1);
    B.dpos = pos;
    const t = tracks[B.dorder[pos]];
    B.dTrack = t;
    renderPlayer();
    if (dlg.open) renderList();
    let blob;
    try {
      blob = await driveBlob(it, t, pct => { if (seq === B.dseq) { B.dLoad = pct; renderPlayer(); } });
    } catch (e) {
      if (seq !== B.dseq) return;
      B.dLoad = null;
      return trackError(`「${t.title}」：${e.message || '読み込めませんでした'}`);
    }
    if (seq !== B.dseq) return;
    B.dLoad = null;
    const oldUrl = B.dUrl;
    B.dUrl = URL.createObjectURL(blob);
    audio.src = B.dUrl;
    if (oldUrl) setTimeout(() => URL.revokeObjectURL(oldUrl), 1000);
    audio.currentTime = 0;
    audio.loop = B.mode === 'one';
    applyVolume(false);
    mediaSession(it, t.title);
    renderPlayer();
    if (!B.playing) return;            // 読み込み中に一時停止された
    const pr = audio.play();
    if (pr) pr.catch(err => {
      if (err && err.name === 'NotAllowedError') { setPlaying(false); toast('ブラウザの制限で自動では始められませんでした。▶を押してください。', 'warn'); }
      else if (err && err.name !== 'AbortError') trackError(`「${t.title}」を再生できませんでした`);
    });
    // 次の曲を先に受け取っておく（つなぎ目を短くする）
    const nx = B.dorder[pos + 1];
    if (nx !== undefined) setTimeout(() => { if (seq === B.dseq) driveBlob(it, tracks[nx]).catch(() => {}); }, 4000);
  }
  const driveHasNext = it => it && it.kind === 'drive' && B.dFor === it.musicId && B.dpos < B.dorder.length - 1;

  function pause() {
    audio.pause();
    B.switching = true;
    ytCall(p => p.pauseVideo());
    B.switching = false;
    setPlaying(false);
  }
  function resume() {
    const it = cur();
    if (!it) { const last = B.items.findIndex(x => x.musicId === B.curId); return play(last < 0 ? 0 : last); }
    if (it.kind === 'drive') {
      if (B.dLoad !== null && B.dFor === it.musicId) { setPlaying(true); return; }   // 読み込み中：終われば流れる
      if (B.dFor === it.musicId && B.dTrack && audio.src && !audio.ended) {
        applyVolume(false);
        audio.play().then(() => setPlaying(true)).catch(() => playDrive(it, B.dpos, false));
        setPlaying(true);
        return;
      }
      setPlaying(true);
      return playDrive(it, B.dFor === it.musicId ? B.dpos : 0, B.dFor !== it.musicId);
    }
    if (it.kind === 'youtube') {
      const st = ytCall(p => p.getPlayerState());
      if (st === 2 || st === 1 || st === 3) { ytCall(p => p.playVideo()); setPlaying(true); applyVolume(false); return; }
      return play(B.idx);
    }
    if (audio.src && !audio.ended && audio.currentTime > 0) {
      audio.play().then(() => setPlaying(true)).catch(() => play(B.idx));
      setPlaying(true);
      return;
    }
    play(B.idx);
  }
  const toggle = () => (B.playing ? pause() : resume());
  function pickNext() {
    const n = B.items.length;
    if (B.mode === 'shuffle' && n > 1) {
      let j; do { j = Math.floor(Math.random() * n); } while (j === B.idx);
      return j;
    }
    return B.idx + 1;
  }
  function next(auto) {
    if (!B.items.length) return;
    const it = cur();
    if (driveHasNext(it)) { setPlaying(true); playDrive(it, B.dpos + 1, false); return; }
    if (!auto && it && it.kind === 'youtube' && it.listId && !it.videoId) {
      const pl = ytCall(p => p.getPlaylist()) || [];
      const i = ytCall(p => p.getPlaylistIndex());
      if (typeof i === 'number' && i < pl.length - 1) { ytCall(p => p.nextVideo()); return; }
    }
    play(pickNext());
  }
  function prev() {
    if (!B.items.length) return;
    const it = cur();
    if (it && it.kind === 'youtube') {
      if (it.listId && !it.videoId) {
        const i = ytCall(p => p.getPlaylistIndex());
        if (typeof i === 'number' && i > 0) { ytCall(p => p.previousVideo()); return; }
      }
      if ((ytCall(p => p.getCurrentTime()) || 0) > 4) { ytCall(p => p.seekTo(0, true)); return; }
    } else if (it && audio.currentTime > 4) { audio.currentTime = 0; return; }
    if (it && it.kind === 'drive' && B.dFor === it.musicId && B.dpos > 0) { setPlaying(true); playDrive(it, B.dpos - 1, false); return; }
    play(B.idx - 1);
  }
  function stopAll() {
    B.dseq++; B.dLoad = null;
    audio.pause();
    B.switching = true;
    ytCall(p => p.stopVideo());
    B.switching = false;
    B.playing = false;
    renderPlayer();
  }
  function trackError(msg) {
    B.errors++;
    const dn = (cur() && cur().kind === 'drive') ? B.dorder.length : 0;
    if (B.errors >= Math.max(1, B.items.length + dn)) {
      B.errors = 0;
      stopAll();
      toast(`${msg}。再生できる曲がなかったため止めました。`, 'error');
      return;
    }
    toast(`${msg}。次の曲へ進みます。`, 'warn');
    setTimeout(() => { if (B.playing) next(true); }, 900);
  }
  audio.addEventListener('ended', () => { if (B.mode !== 'one') next(true); });
  audio.addEventListener('error', () => {
    const it = cur();
    if (B.playing && it && it.kind !== 'youtube' && audio.getAttribute('src') && B.dLoad === null) {
      trackError(`「${it.kind === 'drive' && B.dTrack ? B.dTrack.title : it.title}」を読み込めませんでした`);
    }
  });
  audio.addEventListener('playing', () => { B.errors = 0; });

  function setPlaying(on, persist = true) {
    B.playing = on;
    if (persist) localStorage.setItem(K.playing, on ? '1' : '0');
    renderPlayer();
    if (dlg.open) renderList();
  }

  /* 音量（ナレーション中は小さくする） */
  let factor = 1, rampTimer = null;
  function applyVolume(animate) {
    const target = (B.ducked && opt('duck', true)) ? DUCK : 1;
    const set = f => {
      factor = f;
      const v = B.vol * f;
      audio.volume = clamp(v / 100, 0, 1);
      ytCall(p => p.setVolume(Math.round(v)));
    };
    clearInterval(rampTimer);
    if (!animate) { set(target); return; }
    const from = factor, steps = 12;
    let k = 0;
    rampTimer = setInterval(() => { k++; set(from + (target - from) * k / steps); if (k >= steps) clearInterval(rampTimer); }, 50);
  }

  /* ロック画面などの操作（対応ブラウザのみ） */
  function mediaSession(it, trackTitle) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({ title: trackTitle || it.title, artist: 'おもいで付箋ボード', album: trackTitle ? it.title : 'BGM' });
      navigator.mediaSession.setActionHandler('play', () => resume());
      navigator.mediaSession.setActionHandler('pause', () => pause());
      navigator.mediaSession.setActionHandler('nexttrack', () => next(false));
      navigator.mediaSession.setActionHandler('previoustrack', () => prev());
    } catch (_) { /* noop */ }
  }

  /* ============================================================
   * プレーヤーの表示
   * ============================================================ */
  function renderPlayer() {
    const it = cur();
    dock.classList.toggle('playing', B.playing);
    dock.dataset.kind = it ? it.kind : '';
    let title = it ? (B.ytTitle && it.listId && !it.videoId ? `${B.ytTitle}（${it.title}）` : it.title) : (B.items.length ? '曲を選んで再生' : 'BGM（曲が未登録）');
    if (it && it.kind === 'drive' && B.dFor === it.musicId && B.dTrack) {
      const n = B.dorder.length;
      title = n > 1 ? `${B.dTrack.title}（${it.title} ${B.dpos + 1}/${n}）` : B.dTrack.title;
    }
    if (it && it.kind === 'drive' && B.dLoad !== null) {
      title = `読み込み中${typeof B.dLoad === 'number' && B.dLoad > 0 ? ` ${B.dLoad}%` : '…'}：${B.dTrack && B.dFor === it.musicId ? B.dTrack.title : it.title}`;
    }
    $('#bgm-now').textContent = title;
    $('#bgm-now').title = title;
    const pb = $('#bgm-play');
    pb.textContent = B.playing ? '⏸' : '▶';
    pb.setAttribute('aria-label', B.playing ? '一時停止' : '再生');
    const m = MODES.find(x => x.v === B.mode);
    const mb = $('#bgm-mode');
    mb.textContent = m.icon;
    mb.title = `流し方：${m.label}`;
    mb.setAttribute('aria-label', `流し方：${m.label}`);
    $('#bgm-vol').value = String(B.vol);
    $('#bgm-fab').title = B.playing ? `BGM 再生中：${title}` : 'BGM（バックミュージック）';
    $('#bgm-prev').disabled = $('#bgm-next').disabled = B.items.length < 1;
  }
  function renderAll() { renderPlayer(); renderSettings(); if (dlg.open) renderList(); }

  function setDock(open) {
    dock.dataset.state = open ? 'open' : 'closed';
    $('#bgm-fab').setAttribute('aria-expanded', String(open));
    localStorage.setItem(K.open, open ? '1' : '0');
  }
  $('#bgm-fab').addEventListener('click', () => { setDock(true); if (B.items.some(x => x.kind === 'youtube')) ensureYT().catch(() => {}); });
  $('#bgm-min').addEventListener('click', () => setDock(false));
  $('#bgm-play').addEventListener('click', toggle);
  $('#bgm-next').addEventListener('click', () => next(false));
  $('#bgm-prev').addEventListener('click', prev);
  $('#bgm-mode').addEventListener('click', () => {
    const i = MODES.findIndex(x => x.v === B.mode);
    B.mode = MODES[(i + 1) % MODES.length].v;
    localStorage.setItem(K.mode, B.mode);
    audio.loop = B.mode === 'one';
    const it = cur();
    if (it && it.kind === 'youtube' && it.listId && !it.videoId) ytCall(p => p.setLoop(B.mode === 'one'));
    // ドライブのフォルダを流している時は、残りの曲の並びを流し方に合わせて作り直す
    if (it && it.kind === 'drive' && B.dFor === it.musicId && B.dorder.length > 1) {
      const curIdx = B.dorder[B.dpos];
      const n = B.dorder.length;
      if (B.mode === 'shuffle') { B.dorder = [curIdx, ...shuffled(n).filter(x => x !== curIdx)]; B.dpos = 0; }
      else if (B.mode === 'order') { B.dorder = Array.from({ length: n }, (_, i) => i); B.dpos = curIdx; }
    }
    renderPlayer();
    toast(`流し方：${MODES.find(x => x.v === B.mode).label}`);
  });
  $('#bgm-vol').addEventListener('input', e => {
    B.vol = clamp(Number(e.target.value) || 0, 0, 100);
    localStorage.setItem(K.vol, String(B.vol));
    applyVolume(false);
  });
  $('#bgm-open').addEventListener('click', openDialog);

  /* ============================================================
   * 曲の一覧・登録画面
   * ============================================================ */
  async function openDialog() {
    if (!dlg.open) dlg.showModal();
    renderList();
    if (!B.loaded) { await load(); renderList(); }
  }
  function renderList() {
    const ol = $('#bgm-list');
    $('#bgm-storage-note').textContent = B.serverOk
      ? '登録した曲はアカウントに保存され、ほかの端末でも流せます（「この端末の音声ファイル」を除く）。'
      : 'サーバー（GAS）が古いため、曲はこの端末にだけ保存されます。GAS を v1.10.0 で再デプロイすると、アカウントに保存されほかの端末でも流せます。';
    $('#bgm-empty').hidden = B.items.length > 0;
    ol.hidden = !B.items.length;
    ol.innerHTML = B.items.map((it, i) => {
      const isCur = i === B.idx;
      const on = isCur && B.playing;
      return `<li data-id="${esc(it.musicId)}" class="${isCur ? 'cur' : ''}${on ? ' on' : ''}">
        <button type="button" class="bgm-li-play" data-act="play" aria-label="${on ? '一時停止' : '再生'}">${on ? '⏸' : '▶'}</button>
        <span class="bgm-li-main"><span class="bgm-li-title">${esc(it.title)}</span><span class="bgm-badge">${esc(badge(it))}${on ? '・再生中' : ''}</span></span>
        <span class="bgm-li-acts">
          <button type="button" data-act="up" aria-label="上へ" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" data-act="down" aria-label="下へ" ${i === B.items.length - 1 ? 'disabled' : ''}>↓</button>
          ${it.kind === 'drive' && it.driveType !== 'file' ? '<button type="button" data-act="refresh" title="フォルダに曲を足した・消した時に押します">更新</button>' : ''}
          <button type="button" data-act="rename">名前</button>
          <button type="button" data-act="del" class="danger">削除</button>
        </span></li>`;
    }).join('');
  }
  $('#bgm-list').addEventListener('click', async e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const li = b.closest('li');
    const i = B.items.findIndex(x => x.musicId === li.dataset.id);
    const it = B.items[i];
    if (!it) return;
    const act = b.dataset.act;
    if (act === 'play') {
      if (i === B.idx) toggle(); else play(i);
    } else if (act === 'up' || act === 'down') {
      const j = act === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= B.items.length) return;
      [B.items[i], B.items[j]] = [B.items[j], B.items[i]];
      B.idx = B.items.findIndex(x => x.musicId === B.curId);
      saveOrder();
      renderList();
    } else if (act === 'rename') {
      startRename(li, it);
    } else if (act === 'refresh') {
      try {
        A.busy('フォルダの中の曲を調べています…');
        const tr = await driveTracks(it, true);
        if (B.dFor === it.musicId) B.dFor = '';   // 次の曲から新しい一覧で流す
        renderList();
        toast(`「${it.title}」：${tr.length}曲`);
      } catch (e) { toast(e.message, 'error'); } finally { A.busy(false); }
    } else if (act === 'del') {
      if (!confirm(`「${it.title}」をBGMの一覧から削除しますか？`)) return;
      await removeItem(it);
    }
  });
  function startRename(li, it) {
    const main = $('.bgm-li-main', li);
    main.innerHTML = `<span class="bgm-li-edit"><input maxlength="120" value="${esc(it.title)}" aria-label="曲の名前"><button type="button" class="btn small primary" data-save>保存</button><button type="button" class="btn small" data-cancel>やめる</button></span>`;
    const inp = $('input', main);
    inp.focus(); inp.select();
    const done = async ok => {
      const t = inp.value.trim();
      if (ok && t && t !== it.title) await renameItem(it, t);
      renderList();
    };
    $('[data-save]', main).addEventListener('click', e => { e.stopPropagation(); done(true); });
    $('[data-cancel]', main).addEventListener('click', e => { e.stopPropagation(); done(false); });
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
    });
  }
  async function renameItem(it, title) {
    try {
      if (it.kind === 'file') {
        it.title = title;
        await FDB.put({ id: it.fileId, title, blob: it.blob, createdAt: it.createdAt });
      } else if (B.serverOk) {
        const r = await A.api('saveMusic', { item: { musicId: it.musicId, kind: it.kind, url: it.kind === 'drive' ? (it.driveId || it.url) : it.url, title, songOnly: !it.listId, listOnly: !it.videoId } });
        B.server = r.music || B.server;
      } else {
        it.title = title;
        writeLocalList(B.server.map(stripLocal));
      }
      rebuild(); renderAll();
    } catch (e) { toast(e.message, 'error'); }
  }
  async function removeItem(it) {
    try {
      if (B.curId === it.musicId) { stopAll(); B.curId = ''; B.dFor = ''; B.dTrack = null; localStorage.removeItem(K.last); }
      B.dtracks.delete(it.musicId);
      if (it.kind === 'file') {
        await FDB.del(it.fileId);
        if (it._url) URL.revokeObjectURL(it._url);
        B.files = B.files.filter(x => x.musicId !== it.musicId);
      } else if (B.serverOk) {
        A.busy('削除しています…');
        const r = await A.api('deleteMusic', { musicId: it.musicId });
        B.server = r.music || [];
      } else {
        B.server = B.server.filter(x => x.musicId !== it.musicId);
        writeLocalList(B.server.map(stripLocal));
      }
      rebuild(); renderAll();
      toast('削除しました。');
    } catch (e) { toast(e.message, 'error'); } finally { A.busy(false); }
  }

  /* ---------- 登録 ---------- */
  const src = () => ($('input[name="bgmSrc"]:checked', dlg) || {}).value || 'youtube';
  function showSrc() {
    const s = src();
    $$('[data-src]', dlg).forEach(el => { el.hidden = el.dataset.src !== s; });
    $('#bgm-title-wrap > span').textContent = s === 'local' ? '曲の名前（空ならファイル名。複数選んだ時はファイル名になります）'
      : s === 'drive' ? '名前（空ならフォルダ名）' : '曲の名前（空なら自動で付けます）';
  }
  $$('input[name="bgmSrc"]', dlg).forEach(r => r.addEventListener('change', showSrc));

  let ytParsed = null, ytAutoTitle = '', previewTimer = null, previewSeq = 0;
  function updatePreview() {
    const url = $('#bgm-yt-url').value.trim();
    const box = $('#bgm-yt-preview');
    const which = $('#bgm-yt-which');
    ytParsed = url ? parseYouTube(url) : null;
    ytAutoTitle = '';
    $('#bgm-title').placeholder = '例：思い出のメロディ';
    if (!url) { box.hidden = true; which.hidden = true; return; }
    box.hidden = false;
    if (!ytParsed || (!ytParsed.videoId && !ytParsed.listId)) {
      box.className = 'bgm-preview bad';
      box.textContent = /music\.youtube\.com\/browse/i.test(url)
        ? 'アルバムのページのリンクは使えません。曲を再生して「共有」→「リンクをコピー」で取得したリンクを貼ってください。'
        : 'YouTube・YouTube Music の曲（動画）またはプレイリストのリンクではないようです。';
      which.hidden = true;
      return;
    }
    which.hidden = !(ytParsed.videoId && ytParsed.listId);
    box.className = 'bgm-preview';
    const thumb = ytParsed.videoId ? `<img src="https://i.ytimg.com/vi/${ytParsed.videoId}/mqdefault.jpg" alt="">` : '<span class="bgm-pl-icon" aria-hidden="true">≡♪</span>';
    box.innerHTML = `${thumb}<span><strong>${ytParsed.music ? 'YouTube Music' : 'YouTube'}</strong>　${ytParsed.videoId ? '曲' : 'プレイリスト'}<br><span class="bgm-pv-title muted small">名前を調べています…</span></span>`;
    const seq = ++previewSeq;
    const probe = ytParsed.videoId ? `https://www.youtube.com/watch?v=${ytParsed.videoId}` : `https://www.youtube.com/playlist?list=${ytParsed.listId}`;
    fetchYouTubeTitle(probe).then(t => {
      if (seq !== previewSeq) return;
      ytAutoTitle = t;
      const el = $('.bgm-pv-title', box);
      if (el) el.textContent = t || '（名前は登録時に自動で付けます）';
      if (t) $('#bgm-title').placeholder = `自動：${t}`;
    });
  }
  $('#bgm-yt-url').addEventListener('input', () => { clearTimeout(previewTimer); previewTimer = setTimeout(updatePreview, 350); });
  $('#bgm-paste').addEventListener('click', async () => {
    try {
      const t = await navigator.clipboard.readText();
      const m = String(t || '').match(/https?:\/\/[^\s]+/);
      $('#bgm-yt-url').value = m ? m[0] : String(t || '').trim();
      updatePreview();
      if (!m) toast('コピーした内容にリンクが見つかりませんでした。', 'warn');
    } catch (_) {
      toast('貼り付けを読み取れませんでした。入力欄を長押しして「ペースト」してください。', 'warn');
      $('#bgm-yt-url').focus();
    }
  });
  $$('[data-find]', dlg).forEach(b => b.addEventListener('click', () => {
    const q = $('#bgm-find-q').value.trim();
    const url = b.dataset.find === 'ytm'
      ? (q ? `https://music.youtube.com/search?q=${encodeURIComponent(q)}` : 'https://music.youtube.com/')
      : (q ? `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}` : 'https://www.youtube.com/');
    window.open(url, '_blank', 'noopener');
  }));
  $('#bgm-find-q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('[data-find="yt"]', dlg).click(); } });
  $('#bgm-local-file').addEventListener('change', e => {
    const fs = Array.from(e.target.files || []);
    $('#bgm-local-name').textContent = fs.length
      ? `選んだファイル：${fs.map(f => f.name).join('、')}`
      : '選んだファイルはこの端末（このブラウザ）の中にだけ保存され、ほかの端末では流れません。';
  });

  /* ---------- Googleドライブのフォルダ（v1.13.0） ---------- */
  function updateDrivePreview() {
    const url = $('#bgm-drive-url').value.trim();
    const box = $('#bgm-drive-preview');
    if (!url) { box.hidden = true; return; }
    box.hidden = false;
    const d = parseDrive(url);
    if (!d) {
      box.className = 'bgm-preview bad';
      box.textContent = 'Googleドライブのフォルダのリンクではないようです。ドライブでフォルダの「︙」→「共有」→「リンクをコピー」で取得したリンクを貼ってください。';
      return;
    }
    box.className = 'bgm-preview';
    box.innerHTML = `<span class="bgm-pl-icon" aria-hidden="true">📁♪</span><span><strong>Googleドライブ</strong>　${d.type === 'folder' ? 'フォルダ' : 'フォルダまたは音声ファイル'}<br><span class="muted small">「登録する」を押すと、中の音声ファイル（mp3・m4a・wav など）を調べます。</span></span>`;
  }
  $('#bgm-drive-url').addEventListener('input', () => { clearTimeout(previewTimer); previewTimer = setTimeout(updateDrivePreview, 300); });
  $('#bgm-drive-paste').addEventListener('click', async () => {
    try {
      const t = await navigator.clipboard.readText();
      const m = String(t || '').match(/https?:\/\/[^\s]+/);
      $('#bgm-drive-url').value = m ? m[0] : String(t || '').trim();
      updateDrivePreview();
      if (!m) toast('コピーした内容にリンクが見つかりませんでした。', 'warn');
    } catch (_) {
      toast('貼り付けを読み取れませんでした。入力欄を長押しして「ペースト」してください。', 'warn');
      $('#bgm-drive-url').focus();
    }
  });
  $('#bgm-drive-open').addEventListener('click', () => window.open('https://drive.google.com/drive/my-drive', '_blank', 'noopener'));

  async function addFromForm() {
    const s = src();
    const title = $('#bgm-title').value.trim();
    let added = 0;
    try {
      if (s === 'local') {
        const fs = Array.from($('#bgm-local-file').files || []);
        if (!fs.length) return toast('音声ファイルを選んでください。', 'warn');
        A.busy('この端末に保存しています…');
        try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (_) { /* noop */ }
        for (let i = 0; i < fs.length; i++) {
          const f = fs[i];
          const rec = { id: Date.now().toString(36) + i, title: (fs.length === 1 && title) || f.name.replace(/\.[^.]+$/, ''), blob: f, createdAt: new Date().toISOString() };
          await FDB.put(rec);
          B.files.push(fileItem(rec));
          added++;
        }
        $('#bgm-local-file').value = '';
        $('#bgm-local-name').textContent = '選んだファイルはこの端末（このブラウザ）の中にだけ保存され、ほかの端末では流れません。';
      } else {
        let item;
        if (s === 'drive') {
          if (!B.serverOk) return toast('Googleドライブのフォルダを使うには、GAS を v1.13.0 で再デプロイしてください。', 'error');
          const url = $('#bgm-drive-url').value.trim();
          if (!parseDrive(url)) return toast('Googleドライブのフォルダのリンクを入力してください。', 'warn');
          item = { kind: 'drive', url, title };
        } else if (s === 'youtube') {
          const url = $('#bgm-yt-url').value.trim();
          const y = parseYouTube(url);
          if (!y || (!y.videoId && !y.listId)) return toast('YouTube・YouTube Music の曲またはプレイリストのリンクを入力してください。', 'warn');
          const both = y.videoId && y.listId;
          const which = ($('input[name="bgmWhich"]:checked', dlg) || {}).value || 'song';
          item = { kind: 'youtube', url, title, songOnly: both && which === 'song', listOnly: both && which === 'list' };
          // 自動の名前：プレイリストだけの時はプレイリスト名、曲の時は曲名（曲＋プレイリストで「プレイリストごと」の時はサーバーが調べる）
          if (!title && ytAutoTitle) { if (!y.videoId) item.title = `［プレイリスト］${ytAutoTitle}`; else if (!item.listOnly) item.title = ytAutoTitle; }
          item._y = y;
        } else {
          const url = $('#bgm-file-url').value.trim();
          if (!/^https?:\/\//i.test(url)) return toast('https:// から始まる音声ファイルのURLを入力してください。', 'warn');
          item = { kind: 'url', url, title };
        }
        A.busy(item.kind === 'drive' ? 'フォルダの中の曲を調べています…' : '登録しています…');
        if (B.serverOk) {
          const send = Object.assign({}, item); delete send._y;
          let r;
          try { r = await A.api('saveMusic', { item: send }, item.kind === 'drive' ? { timeoutMs: 120000 } : {}); }
          catch (e) {
            if (item.kind === 'drive' && /https:\/\/ から始まる|YouTube または YouTube Music/.test(e.message || '')) throw new Error('Googleドライブのフォルダを使うには、GAS を v1.13.0 で再デプロイしてください。');
            throw e;
          }
          B.server = r.music || B.server;
        } else {
          const y = item._y || {};
          const videoId = item.listOnly ? '' : (y.videoId || '');
          const listId = item.songOnly ? '' : (y.listId || '');
          B.server.push({
            musicId: 'l' + Date.now().toString(36), kind: item.kind, url: item.url,
            title: item.title || (item.kind === 'url' ? decodeURIComponent(item.url.split('?')[0].split('/').pop() || '音声ファイル') : (videoId ? 'YouTube の曲' : 'YouTube のプレイリスト')),
            videoId, listId,
          });
          writeLocalList(B.server.map(stripLocal));
        }
        added = 1;
        $('#bgm-yt-url').value = ''; $('#bgm-file-url').value = ''; $('#bgm-drive-url').value = '';
        updatePreview(); updateDrivePreview();
        if (item.kind === 'youtube') ensureYT().catch(() => {});
      }
      $('#bgm-title').value = '';
      rebuild(); renderAll();
      const ol = $('#bgm-list');
      ol.scrollTop = ol.scrollHeight;
      toast(added > 1 ? `${added}曲を登録しました。▶で再生できます。` : '登録しました。▶で再生できます。');
    } catch (e) {
      toast(e.message || '登録できませんでした。', 'error');
    } finally { A.busy(false); }
  }
  $('#bgm-add-btn').addEventListener('click', addFromForm);
  [$('#bgm-yt-url'), $('#bgm-file-url'), $('#bgm-drive-url'), $('#bgm-title')].forEach(el => el.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); addFromForm(); }
  }));
  dlg.querySelector('form').addEventListener('submit', e => e.preventDefault());

  /* YouTube / YouTube Music から「共有」で受け取ったリンク */
  function handleShared() {
    const raw = sessionStorage.getItem('omoide.bgmShare');
    if (!raw) return;
    sessionStorage.removeItem('omoide.bgmShare');
    let o; try { o = JSON.parse(raw); } catch (_) { return; }
    openDialog();
    $('#bgm-add').open = true;
    $('input[name="bgmSrc"][value="youtube"]', dlg).checked = true;
    showSrc();
    $('#bgm-yt-url').value = o.url || '';
    updatePreview();
    toast('YouTube から曲のリンクを受け取りました。「登録する」を押すとBGMに追加されます。');
  }

  /* ============================================================
   * 設定画面
   * ============================================================ */
  function renderSettings() {
    $('#bgm-opt-resume').checked = opt('resume', true);
    $('#bgm-opt-cinema').checked = opt('cinema', true);
    $('#bgm-opt-duck').checked = opt('duck', true);
    $('#bgm-set-summary').textContent = B.loaded
      ? `登録している曲：${B.items.length}件。YouTube・YouTube Music・Googleドライブのフォルダ・音声ファイルを登録して、ボードを見ながら流せます。`
      : 'YouTube・YouTube Music・Googleドライブのフォルダ・音声ファイルを登録して、ボードを見ながら流せます。';
  }
  $('#bgm-opt-resume').addEventListener('change', e => setOpt('resume', e.target.checked));
  $('#bgm-opt-cinema').addEventListener('change', e => setOpt('cinema', e.target.checked));
  $('#bgm-opt-duck').addEventListener('change', e => { setOpt('duck', e.target.checked); applyVolume(true); });
  $('#bgm-open-from-settings').addEventListener('click', () => {
    const sd = $('#dlg-settings');
    if (sd && sd.open) sd.close();
    openDialog();
  });

  /* ============================================================
   * アプリ本体（app.js）との連携
   * ============================================================ */
  // 走馬灯のナレーション中は小さく
  document.addEventListener('omoide:narration', e => {
    B.ducked = !!(e.detail && e.detail.on);
    applyVolume(true);
  });
  // 走馬灯の「再生する」と一緒に流す（クリックの中で呼ばれるので自動再生の制限にかからない）
  document.addEventListener('omoide:cinema-start', () => {
    if (!opt('cinema', true) || B.playing || !B.items.length) return;
    resume();
  });
  // 前回の続き：ブラウザは操作なしの再生を止めるので、最初に画面に触れた時に始める
  let resumeArmed = false;
  function armResume() {
    if (resumeArmed || !opt('resume', true) || localStorage.getItem(K.playing) !== '1' || !B.items.length || B.playing) return;
    resumeArmed = true;
    const go = e => {
      if (e.target && e.target.closest && e.target.closest('#bgm-dock, #dlg-bgm')) { cleanup(); return; }
      cleanup();
      if (!B.playing && A.loggedIn() && B.items.length) resume();
    };
    const cleanup = () => {
      resumeArmed = false;
      document.removeEventListener('pointerdown', go, true);
      document.removeEventListener('keydown', go, true);
    };
    document.addEventListener('pointerdown', go, true);
    document.addEventListener('keydown', go, true);
  }

  async function onLogin() {
    await load();
    armResume();
    handleShared();
  }
  document.addEventListener('omoide:login', onLogin);
  document.addEventListener('omoide:logout', () => {
    stopAll();
    B.server = []; B.items = []; B.loaded = false; B.idx = -1;
    B.dtracks.clear(); B.dFor = ''; B.dTrack = null; B.dorder = [];
    if (B.dUrl) { URL.revokeObjectURL(B.dUrl); B.dUrl = ''; }
    B.files.forEach(x => { if (x._url) URL.revokeObjectURL(x._url); });
    B.files = [];
    if (dlg.open) dlg.close();
    dock.hidden = true;
  });

  showSrc();
  renderPlayer();
  renderSettings();
  // app.js がすでにログイン済みで起動していれば読み込む（omoide:login より後にこのファイルが読まれた場合）
  if (A.loggedIn() && !document.getElementById('app').hidden) onLogin();
})();
