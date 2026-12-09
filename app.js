// 이 파일이 하는 일: 화면과 검사를 잇는다. 파일을 받으면 소리 → 화면 순서로 풀어서 검사기에 넣고 진행 막대를 움직인다.
// 결과는 고장 시각 목록으로 그리고, 시각을 누르면 영상이 그 시각(1초 앞)으로 이동한다. "무시"는 이 기기에만 저장한다.
// 브라우저가 WebCodecs(빠른 해독)를 못 쓰면 느린 방식(영상을 0.5초씩 넘기며 보기)으로 대신한다.
'use strict';

const $ = id => document.getElementById(id);
let runId = 0, cancelled = false, last = null, notesExtra = '';

// 무시는 똑같은 파일(이름 + 바이트 크기 + 길이)에만 기억한다. 다음 주에 같은 이름으로 내보낸 다른 영상에는 안 따라간다.
function okKey(info) { return 'gumsu-ok2:' + info.name + ':' + info.size + ':' + Math.round(info.duration * 10); }
function loadOk(info) { try { return JSON.parse(localStorage.getItem(okKey(info)) || '[]'); } catch { return []; } }
function saveOk(info, ok) { try { localStorage.setItem(okKey(info), JSON.stringify(ok)); } catch { /* 저장 못 해도 검사는 됨 */ } }
// "앞으로 이 종류 안 보기": 고장 종류 단위로 모든 영상에 적용 (지금은 화면 멈춤만. 강의·PPT·lofi처럼 원래 멈춰 있는 장르용)
const MUTE_KEY = 'gumsu-mute';
function loadMute() { try { return JSON.parse(localStorage.getItem(MUTE_KEY) || '[]'); } catch { return []; } }
function saveMute(list) { try { localStorage.setItem(MUTE_KEY, JSON.stringify(list)); } catch { /* 저장 못 해도 검사는 됨 */ } }
const TYPE_WORD = { freeze: '화면 멈춤' };

// 진행 표시: 전체 기준 % 하나 + 지금까지 속도로 계산한 "남은 시간" (줄어드는 숫자)
let progStart = 0;
function setProgress(frac, text) {
  frac = Math.min(1, Math.max(0, frac));
  $('barfill').style.width = Math.round(frac * 100) + '%';
  const spent = (performance.now() - progStart) / 1000;
  let left = '';
  if (frac > 0.05 && spent > 2) { const r = Math.round(spent / frac - spent); left = ' · 남은 시간 약 ' + (r >= 60 ? Math.floor(r / 60) + '분 ' + (r % 60) + '초' : r + '초'); }
  if (text) setProgress.text = text;
  $('ptext').textContent = (setProgress.text || '') + '… ' + Math.round(frac * 100) + '%' + left;
}

// 0.2초마다 한 장씩 작은 그림으로 줄여 밝기를 읽는다.
function makeSampler(w, h, vs) {
  const W = w >= h ? 160 : 90, H = w >= h ? Math.max(1, Math.round(160 * h / w)) : 160;
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H) : Object.assign(document.createElement('canvas'), { width: W, height: H });
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  let next = 0;
  return (t, img) => {
    if (t + 1e-3 < next) return;
    ctx.drawImage(img, 0, 0, W, H);
    vs.feed(t, ctx.getImageData(0, 0, W, H).data);
    next = (Math.floor(t / RULES.STEP + 1e-6) + 1) * RULES.STEP;
  };
}

// 느린 대신 방식: 숨은 영상 플레이어를 0.5초씩 넘기며 본다.
async function seekScan(url, dur, w, h, vs, onProgress) {
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = url;
  await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error('영상을 못 엽니다')); });
  const step = 0.5, sample = makeSampler(w, h, vs);
  for (let t = 0; t < dur; t += step) {
    if (cancelled) throw new Error('취소함');
    v.currentTime = t;
    await new Promise(r => v.addEventListener('seeked', r, { once: true }));
    sample(v.currentTime, v);
    onProgress(t / dur);
  }
  v.removeAttribute('src'); v.load();
}

// 느린 대신 방식(소리): 파일 전체를 한 번에 풀기. 너무 큰 파일은 메모리가 터져서 건너뛴다.
async function wholeAudio(file, as) {
  if (file.size > 4e8) return false;   // 400MB 넘으면 폰·오래된 브라우저 메모리가 모자랄 수 있음
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  try {
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    const ch = []; for (let c = 0; c < buf.numberOfChannels; c++) ch.push(buf.getChannelData(c));
    as.feed(ch, buf.sampleRate);
    return true;
  } finally { ctx.close(); }
}

async function check(file) {
  // 영상이 아닌 파일은 바로 돌려보낸다 (사진·문서·캡컷 프로젝트 파일 등)
  const okExt = /\.(mp4|mov|m4v|webm|mkv)$/i.test(file.name), okType = file.type.startsWith('video/');
  if (!file.size) { showError('빈 파일입니다. 내보내기가 끝났는지 확인하고 다시 넣어 주세요.'); return; }
  if (!okExt && !okType) { showError('영상 파일이 아닙니다 (' + file.name + '). 캡컷 등에서 내보낸 mp4를 넣어 주세요.'); return; }
  const switched = !$('progress').hidden;   // 검사 중에 다른 파일을 넣음
  const my = ++runId; cancelled = false;
  $('drop').hidden = true;   // 검사 중에는 고르기 상자를 숨긴다 (지금 상태가 헷갈리지 않게)
  $('barfill').style.transition = 'none'; $('barfill').style.width = '0'; void $('barfill').offsetWidth; $('barfill').style.transition = '';
  const url = URL.createObjectURL(file);
  $('result').hidden = true; $('progress').hidden = false;
  notesExtra = '';
  const mb = file.size / 1e6, est = Math.max(5, Math.round(mb / 15));   // PC에서 1GB ≈ 1분 (시험한 PC 기준)
  $('pfile').textContent = file.name + ' (' + (mb >= 1000 ? (mb / 1000).toFixed(1) + 'GB' : Math.round(mb) + 'MB') + ') · 검사에 ' + (est >= 60 ? '약 ' + Math.round(est / 60) + '분' : '약 ' + est + '초') + ' 걸려요' + (matchMedia('(pointer: coarse)').matches ? ' (폰은 더 걸릴 수 있음)' : '');
  progStart = performance.now();
  if (switched) $('pfile').textContent = '하던 검사를 멈추고 새 영상을 검사합니다 · ' + $('pfile').textContent;
  setProgress(0, '파일 구조 읽는 중');
  const t0 = performance.now(), notes = [], timing = {};
  const video = $('video');
  if (video.src) URL.revokeObjectURL(video.src);
  video.src = url;

  let meta = null;
  let metaErr = '';
  try { meta = await MP4.open(file); } catch (e) { metaErr = e.message; }
  // 길이·크기: mp4 구조에서 읽고, 못 읽으면 플레이어에게 묻는다.
  if (!meta || !meta.video) {
    await new Promise(r => { if (video.readyState >= 1) r(); else video.addEventListener('loadedmetadata', r, { once: true }); video.addEventListener('error', r, { once: true }); setTimeout(r, 10000); });
    if (!video.videoWidth) { showError(metaErr || '이 브라우저에서 열 수 없는 영상입니다. 편집 프로그램에서 mp4(H.264)로 내보내서 넣어 주세요.'); return; }
  }
  const info = {
    name: file.name, size: file.size,
    duration: meta ? meta.duration : video.duration,
    width: meta && meta.video ? meta.video.width : video.videoWidth,
    height: meta && meta.video ? meta.video.height : video.videoHeight,
    hasAudio: meta ? !!meta.audio : true,
  };

  const vs = new VideoScan(), as = info.hasAudio ? new AudioScan() : null;
  const live = () => my === runId && !cancelled;

  // 1) 소리 (전체의 약 15%). 못 보면 audioMissed에 이유를 남긴다 (결과에서 "못 봄"으로 밝힘)
  let audioMissed = '';
  if (as) {
    const ta = performance.now();
    try {
      if (meta && meta.audio && meta.audio.cfg && typeof AudioDecoder === 'function') {
        await MP4.decodeAudio(file, meta.audio, (ch, r) => as.feed(ch, r), f => setProgress(f * 0.15, '소리 듣는 중'), () => !live());
      } else if (!(await wholeAudio(file, as))) { audioMissed = '이 소리 형식은 400MB 넘는 파일에서 못 엽니다. 소리는 직접 한 번 들어 보세요'; as.failed = true; }
      as.finish(info.duration);
    } catch (e) {
      if (!live()) return;
      audioMissed = '이 파일의 소리를 풀지 못했습니다. 소리는 직접 한 번 들어 보세요';
      as.lufs = null; as.silence = []; as.failed = true;
    }
    timing.audio = (performance.now() - ta) / 1000;
  }
  if (!live()) return;

  // 2) 화면 (나머지 85%)
  const tv = performance.now();
  const sample = makeSampler(info.width, info.height, vs);
  let fast = !!(meta && meta.video && meta.video.cfg && typeof VideoDecoder === 'function');
  if (fast) {
    try {
      await MP4.decodeVideo(file, meta.video, (t, f) => sample(t, f),
        f => setProgress(0.15 + f * 0.85, '화면 보는 중'), () => !live());
    } catch (e) {
      if (!live()) return;
      notes.push('빠른 방식 실패(' + e.message + '), 느린 방식으로 다시 봤습니다');
      fast = false; vs.black = []; vs.freeze = []; vs.prev = null; vs.bStart = vs.fStart = null;
    }
  }
  if (!fast) {
    notes.push('이 파일 형식은 0.5초 간격으로 훑어봤습니다 (0.5초보다 짧은 검은 화면은 놓칠 수 있음). 결과는 믿으셔도 되고, 더 꼼꼼히 보려면 mp4로 내보내서 다시 넣어 주세요');
    try {
      await seekScan(url, info.duration, info.width, info.height, vs, f => setProgress(0.15 + f * 0.85, '화면 보는 중(느린 방식)'));
    } catch (e) { if (!live()) return; showError('화면 검사 실패: ' + e.message); return; }
  }
  if (!live()) return;
  vs.finish(info.duration);
  timing.video = (performance.now() - tv) / 1000;
  timing.total = (performance.now() - t0) / 1000;
  if (as && !as.failed && as.lufs === null) notes.push('전체 소리 크기를 못 쟀습니다');

  const seen = History.load().find(x => x.id === info.name + ':' + info.size + ':' + Math.round(info.duration * 10));
  last = { again: seen ? seen.first : null, info, vs, as: as && !as.failed ? as : null, audioMissed, notes, timing, fast };
  render();
}

function render() {
  const { info, vs, as, notes, timing, audioMissed } = last;
  // 다시 내보낸 영상이면 앞선 내보내기에서 "의도"라고 한 시각을 한 번 이어받는다 (이후엔 이 파일 것으로 되돌리기 가능)
  if (localStorage.getItem(okKey(info)) === null) {
    const inh = [...new Set(History.chainIds(info, info.height > info.width ? '쇼츠' : '롱폼').flatMap(id => { try { return JSON.parse(localStorage.getItem('gumsu-ok2:' + id) || '[]'); } catch { return []; } }))];
    if (inh.length) { saveOk(info, inh); notesExtra = '앞선 내보내기에서 "의도"라고 하신 ' + inh.length + '개를 이어받았습니다 (무시한 것에서 되돌릴 수 있음)'; }
  }
  const ok = loadOk(info);
  const mute = loadMute();
  const r = judge(info, vs, as, ok, mute, audioMissed);
  renderCompare(History.record(info, r, as));
  $('progress').hidden = true; $('result').hidden = false; $('result').classList.remove('error'); $('drop').hidden = false;

  const sum = $('summary');
  if (r.probs.length) { sum.textContent = '⚠️ 올리기 전에 볼 곳 ' + r.probs.length + '개'; sum.className = 'bad'; }
  else { sum.textContent = audioMissed ? '✅ 화면은 올려도 됩니다 · 소리는 못 봄' : '✅ 올려도 됩니다'; sum.className = 'good'; }
  if (r.probs.length && audioMissed) sum.textContent += ' · 소리는 못 봄';
  $('drop').classList.add('small-mode');
  $('passed').replaceChildren(...r.passed.map(t => Object.assign(document.createElement('li'), { textContent: '✓ ' + t })),
    ...r.unseen.map(t => Object.assign(document.createElement('li'), { className: 'miss', textContent: t })));
  // 사람 말 요약 (숫자는 "자세한 숫자"에 접어 둠)
  const q = Math.min(info.width, info.height);
  const loud = !info.hasAudio ? null : audioMissed ? '소리 못 봄' : '소리 크기 ' + loudWord(as && as.lufs);
  $('info').textContent = [info.name, (r.kind === '쇼츠' ? '세로(쇼츠)' : '가로 영상'), mmss(info.duration), '화질 ' + q + 'p', loud].filter(Boolean).join(' · ');
  $('numsText').textContent = info.width + 'x' + info.height + ' · ' + (info.size / 1e6).toFixed(0) + 'MB'
    + (as && as.lufs != null ? ' · 소리 크기 ' + as.lufs.toFixed(1) + ' LUFS = "' + loudWord(as.lufs) + '". (구간: -30 아래 아주 작음 / -30~-23 작음 / -23~-16 조금 작은 편 / -16~-9 좋음 / -9 위 매우 큼)'
      + (as.lufs < -16 ? ' 보통 유튜브 영상(약 ' + RULES.YT_LUFS + ')보다 ' + Math.round(RULES.YT_LUFS - as.lufs) + ' 작습니다.' + (as.lufs < RULES.QUIET_LUFS ? ' 할 일은 위 카드에 적힌 것만 하시면 됩니다.' : ' 이 정도면 그대로 올려도 괜찮습니다.') : '') : '') + ' · 검사 ' + Math.round(timing.total) + '초';
  $('result').classList.toggle('has-times', r.probs.some(p => p.s !== undefined));
  $('result').classList.toggle('tall', info.height > info.width);   // 세로 영상은 폰 화면 위에 붙이지 않는다 (카드를 덮으니까)
  $('track').hidden = true; $('spanText').textContent = ''; stopAt = null;
  // 플레이어가 검은 네모로 보이지 않게 첫 장면(0.5초)을 미리 띄운다
  const v = $('video'); if (v.currentTime === 0) { const show = () => { v.currentTime = Math.min(0.5, info.duration / 2); }; v.readyState >= 1 ? show() : v.addEventListener('loadedmetadata', show, { once: true }); }

  const item = (p, ignoredList) => {
    const li = document.createElement('li');
    if (p.s !== undefined) {
      const b = document.createElement('button');
      b.className = 'time'; b.type = 'button'; b.textContent = mmss(p.s);
      b.title = '이 시각으로 이동';
      b.onclick = () => { const v = $('video'); v.currentTime = Math.max(0, p.s - 1); stopAt = (p.e ?? p.s) + 1; showSpan(p, info.duration); v.play().catch(() => {}); document.querySelectorAll('.list li.on').forEach(x => x.classList.remove('on')); li.classList.add('on'); if (v.getBoundingClientRect().top < 0 || v.getBoundingClientRect().bottom > innerHeight) v.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); };
      li.append(b);
    }
    const tx = document.createElement('span');
    tx.className = 'text'; tx.textContent = p.text;
    if (p.fix && !ignoredList) { const h = document.createElement('span'); h.className = 'hint'; h.textContent = '→ ' + p.fix; tx.append(h); }
    li.append(tx);
    const g = document.createElement('button');
    g.className = 'ghost'; g.type = 'button';
    g.textContent = ignoredList ? '되돌리기' : '의도한 거면 무시';
    g.onclick = () => {
      let list = loadOk(info);
      const key = p.id || p.s;
      list = ignoredList ? list.filter(t => (p.id ? t !== p.id : !(typeof t === 'number' && p.s - 1 <= t && t <= (p.e ?? p.s) + 1))) : list.concat([key]);
      saveOk(info, list);
      render();
    };
    li.append(g);
    if (!ignoredList && TYPE_WORD[p.type]) {   // 장르 탓에 계속 뜨는 경보는 종류째 끌 수 있게
      const m = document.createElement('button');
      m.className = 'ghost'; m.type = 'button';
      m.textContent = '원래 화면이 멈춰 있는 영상(강의·음악)은 앞으로 ' + TYPE_WORD[p.type] + ' 경보 안 보기';
      m.title = '화면이 절반 넘게 멈춰 있는 영상에서만 숨깁니다. 평소 움직이는 영상의 멈춤은 계속 알려 드립니다. 무시한 것에서 다시 켤 수 있습니다.';
      m.onclick = () => { saveMute([...new Set(loadMute().concat([p.type]))]); render(); };
      li.append(m);
    }
    return li;
  };
  // 종류째 꺼 둔 경보: 무시한 것 안에 한 줄로 보이고 "다시 켜기"로 되돌린다
  const mutedItem = m => {
    const li = document.createElement('li');
    const tx = document.createElement('span');
    tx.className = 'text'; tx.textContent = '화면이 대부분 멈춰 있는 영상이라 ' + TYPE_WORD[m.type] + ' 경보를 숨겼습니다 (' + m.n + '곳: ' + m.times + '). 평소 움직이는 영상의 멈춤은 계속 알려 드립니다';
    const g = document.createElement('button');
    g.className = 'ghost'; g.type = 'button'; g.textContent = '다시 켜기';
    g.onclick = () => { saveMute(loadMute().filter(t => t !== m.type)); render(); };
    li.append(tx, g);
    return li;
  };

  $('list').replaceChildren(...r.probs.map(p => item(p, false)));
  const nIgn = r.ignored.length + r.muted.reduce((a, m) => a + m.n, 0);
  $('ign').hidden = !nIgn;
  $('ignSum').textContent = '무시한 것 ' + nIgn + '개 (눌러서 보기·되돌리기)';
  if (nIgn) sum.textContent += ' (무시 ' + nIgn + '개 숨김)';
  $('ignList').replaceChildren(...r.muted.map(mutedItem), ...r.ignored.map(p => item(p, true)));
  const nn = notesExtra && r.ignored.length ? notes.concat([notesExtra]) : notes;   // 이어받은 "의도"가 이번 파일에 실제로 쓰였을 때만 알림
  $('notes').textContent = nn.length ? '참고: ' + nn.join(' / ') : '';
}

// 재생바 아래 빨간 띠: 지금 고른 고장 구간. 구간이 끝나고 1초 뒤 자동으로 멈춘다.
let stopAt = null;
function showSpan(p, dur) {
  const e = p.e ?? p.s, band = $('span');
  band.style.left = (p.s / dur * 100) + '%';
  band.style.width = Math.max(0.6, (e - p.s) / dur * 100) + '%';
  $('spanText').textContent = mmss(p.s) + '~' + mmss(e) + ' 구간 (빨간 띠). 끝나면 자동으로 멈춥니다.';
  $('track').hidden = false;
}
$('video').addEventListener('timeupdate', () => { const v = $('video'); if (stopAt !== null && v.currentTime >= stopAt) { v.pause(); stopAt = null; } });

// 지난 영상과 비교 + 내 검사 기록
function day(t) { const d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate(); }
function renderCompare(rec) {
  const c = History.compare(rec);
  const again = last && last.again;
  // 고친 뒤에 옛 파일을 다시 넣음: 나중에 내보낸 같은 영상이 있으면 맨 먼저 알린다 (옛 파일을 잘못 올리거나 보내지 않게)
  const newer = again && History.load().filter(x => x.id !== rec.id && History.chain(x) === History.chain(rec) && x.first > rec.first).pop();
  if (newer) {
    $('cmpHead').textContent = '⚠️ 옛 버전입니다: 나중에 내보낸 "' + newer.name + '" (' + day(newer.first) + ')가 있습니다';
    $('cmpList').replaceChildren();
    $('cmpNote').textContent = '이 파일을 올리거나 보내려던 거라면 고친 새 파일이 맞는지 확인하세요. (이 파일은 ' + day(again) + '에 검사했습니다)';
  } else if (c.first && again) {
    $('cmpHead').textContent = '이미 검사한 파일입니다 (' + day(again) + ')';
    $('cmpList').replaceChildren();
    $('cmpNote').textContent = '같은 파일을 다시 넣으셨어요. 고쳐서 다시 내보낸 파일을 넣으면 "고쳐짐/아직 남음"을 비교해 드립니다.';
  } else if (c.first) {
    $('cmpHead').textContent = '첫 기록입니다';
    $('cmpList').replaceChildren();
    $('cmpNote').textContent = '고쳐서 다시 내보내면 "고쳐짐/아직 남음"을, 다음 영상을 넣으면 "평소 내 영상과 다른 점"을 알려 드립니다. 기록은 이 기기에만 남습니다.';
  } else {
    $('cmpHead').textContent = c.head;
    $('cmpList').replaceChildren(...c.items.map(x => Object.assign(document.createElement('li'), { className: x.tone, textContent: x.text })));
    $('cmpNote').textContent = (again ? '(이미 ' + day(again) + '에 검사한 파일입니다) ' : '') + c.note;
  }
  const all = History.load().filter(x => x.kind === rec.kind), groups = new Map();
  for (const x of all) { const k = History.chain(x); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
  $('histSum').textContent = '내 ' + rec.kind + ' 검사 기록 ' + groups.size + '편';
  $('histList').replaceChildren(...[...groups.values()].reverse().map(g => {
    const x = g[g.length - 1];
    return Object.assign(document.createElement('li'), {
      className: g.some(y => y.id === rec.id) ? 'me' : '',
      textContent: day(x.first) + ' · ' + x.name + ' · ' + History.rowText(x) + (g.length > 1 ? ' · 내보내기 ' + g.length + '번 (고칠 곳 ' + g.map(y => y.n).join('→') + ')' : '') });
  }));
}
$('histOpen').addEventListener('click', () => { $('hist').open = true; $('hist').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
$('histClear').addEventListener('click', () => {
  if (!confirm('이 기기에 쌓인 검사 기록을 모두 지울까요? (영상 파일은 그대로입니다)')) return;
  History.clear(); if (last) render();
});

function showError(msg) {
  $('progress').hidden = true; $('result').hidden = false; $('result').classList.add('error'); $('drop').hidden = false;   // 지난 결과(영상·비교 칸)는 숨김
  $('summary').textContent = msg; $('summary').className = 'bad';
  $('info').textContent = ''; $('list').replaceChildren(); $('passed').replaceChildren(); $('ign').hidden = true; $('notes').textContent = '';
}

const drop = $('drop');
$('file').addEventListener('change', e => { const f = e.target.files[0]; if (f) check(f); e.target.value = ''; });
['dragenter', 'dragover'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
document.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) check(f); });
$('cancel').addEventListener('click', () => {
  cancelled = true; runId++;
  showError('검사를 멈췄습니다. 다른 영상을 넣으면 다시 검사합니다.');
  $('drop').classList.remove('small-mode');
});
window.gumsuReady = true;   // index.html의 "오래된 브라우저" 안내가 이걸 보고 안 뜬다
