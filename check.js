// 이 파일이 하는 일: 풀린 화면·소리를 받아서 "올리고 나면 못 고치는 고장"을 찾는 검사 규칙 모음이다.
// 기준 숫자는 실제 게임 유튜브 영상(13분 롱폼)으로 맞췄다. 숫자를 바꾸려면 아래 RULES만 고치면 된다.
// 잡는 것: 검은 화면, 소리 없음, 화면 멈춤, 전체 소리 작음, 화면 비율, 쇼츠 길이. 취향(자막·컷·BGM)과 점수는 없다.
'use strict';

const RULES = {
  STEP: 0.2,              // 화면을 0.2초마다 하나씩 본다 (로컬 도구의 fps=5와 같음)
  BLACK_MIN: 0.3,         // 검은 화면 0.3초 이상
  BLACK_LUMA: 26,         // 밝기 0~255 중 26 미만 = 검은 점 (ffmpeg blackdetect pix_th=0.10과 같은 선)
  BLACK_RATIO: 0.98,      // 화면의 98% 이상이 검은 점이면 검은 화면
  FREEZE_MIN: 3.0,        // 화면이 3초 넘게 그대로면 멈춤
  FREEZE_DIFF: 0.255,     // 직전 화면과 평균 차이가 이보다 작으면 같은 화면 (-60dB)
  SILENCE_MIN: 2.0,       // 2초 넘게 소리 없음
  SILENCE_AMP: Math.pow(10, -50 / 20),   // -50dB 아래 = 소리 없음
  QUIET_LUFS: -23,        // 전체 소리가 -23 LUFS보다 작으면 "작음"
  YT_LUFS: -14,           // 유튜브 기준 (제3자 자료, 대략)
  HEAD_OK: 0.5,           // 맨 앞 0.5초 이하 검은 화면은 정상 (페이드 인)
  TAIL_OK: 3.0,           // 끝 3초 안에서 시작하는 무음·멈춤은 정상 (엔딩)
  END_BLACK_ZONE: 12,     // 긴 영상은 끝 12초 안에서 시작하는 검은 화면 = 엔딩 암전
  SHORTS_MAX: 180,        // 쇼츠는 3분까지
  MAXSHOW: 3,            // 화면 멈춤이 이보다 많으면 한 장으로 묶는다 (강의·PPT·고정캠처럼 원래 멈춰 있는 영상)
};

// 소리 크기 한 단어 (화면 어디서나 같은 말을 쓰도록 한 곳에서만 정한다)
function loudWord(l) { return l == null ? '못 잼' : l < -30 ? '아주 작음' : l < RULES.QUIET_LUFS ? '작음' : l < -16 ? '조금 작은 편 (이대로 올려도 괜찮음)' : l > -9 ? '매우 큼' : '좋음'; }

// "3600초" 대신 "1시간", "200초" 대신 "3분 20초"
function howLong(t) {
  t = Math.round(t);
  if (t < 60) return t + '초';
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return ((h ? h + '시간 ' : '') + (m ? m + '분 ' : '') + (s && !h ? s + '초' : '')).trim();
}

function mmss(t) {
  t = Math.max(0, Math.round(t));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// 화면 검사기: 0.2초마다 작은 그림(160px)의 밝기만 보고 검은 화면·멈춤 구간을 모은다.
class VideoScan {
  constructor() { this.black = []; this.freeze = []; this.bStart = null; this.fStart = null; this.prev = null; this.prevT = 0; this.samples = 0; }
  feed(t, rgba) {
    const n = rgba.length / 4, luma = new Uint8Array(n);
    let dark = 0;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const y = (77 * rgba[p] + 150 * rgba[p + 1] + 29 * rgba[p + 2]) >> 8;
      luma[i] = y;
      if (y < RULES.BLACK_LUMA) dark++;
    }
    const isBlack = dark / n >= RULES.BLACK_RATIO;
    if (isBlack && this.bStart === null) this.bStart = t;
    if (!isBlack && this.bStart !== null) { this.black.push([this.bStart, t]); this.bStart = null; }
    if (this.prev && this.prev.length === n) {
      let d = 0;
      for (let i = 0; i < n; i++) d += Math.abs(luma[i] - this.prev[i]);
      const same = d / n < RULES.FREEZE_DIFF;
      if (same && this.fStart === null) this.fStart = this.prevT;
      if (!same && this.fStart !== null) { if (t - this.fStart >= RULES.FREEZE_MIN) this.freeze.push([this.fStart, t]); this.fStart = null; }
    }
    this.prev = luma; this.prevT = t; this.samples++;
  }
  finish(dur) {
    if (this.bStart !== null) this.black.push([this.bStart, dur]);
    if (this.fStart !== null && dur - this.fStart >= RULES.FREEZE_MIN) this.freeze.push([this.fStart, null]);
    this.black = this.black.filter(([s, e]) => e - s >= RULES.BLACK_MIN - 1e-6);
  }
}

// 소리 검사기: 10ms마다 가장 큰 소리를 봐서 무음 구간을, BS.1770(K-가중) 방식으로 전체 소리 크기(LUFS)를 잰다.
class AudioScan {
  constructor() { this.silence = []; this.sStart = null; this.pos = 0; this.rate = 0; this.win = 0; this.winPeak = 0; this.winLen = 0; this.segE = []; this.segAcc = 0; this.segLen = 0; this.filters = null; }
  setup(rate, nch) {
    this.rate = rate; this.win = Math.round(rate * 0.01); this.seg = Math.round(rate * 0.1);
    const bq = (b0, b1, b2, a0, a1, a2) => ({ b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 });
    // 1단: 높은 소리 살짝 키움 (사람 귀 보정), 2단: 아주 낮은 소리 깎음. 숫자는 BS.1770 표준값.
    let G = 3.99984385397, Q = 0.7071752369554193, fc = 1681.9744509555319;
    let A = Math.pow(10, G / 40), w = 2 * Math.PI * fc / rate, al = Math.sin(w) / (2 * Q), c = Math.cos(w), sA = Math.sqrt(A);
    const shelf = bq(A * ((A + 1) + (A - 1) * c + 2 * sA * al), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - 2 * sA * al),
      (A + 1) - (A - 1) * c + 2 * sA * al, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - 2 * sA * al);
    Q = 0.5003270373253953; fc = 38.13547087613982; w = 2 * Math.PI * fc / rate; al = Math.sin(w) / (2 * Q); c = Math.cos(w);
    const hp = bq((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
    this.filters = [];
    for (let i = 0; i < nch; i++) this.filters.push([{ ...shelf, z1: 0, z2: 0 }, { ...hp, z1: 0, z2: 0 }]);
  }
  feed(chans, rate) {
    if (!this.filters || rate !== this.rate || chans.length !== this.filters.length) this.setup(rate, chans.length);
    const n = chans[0].length, nch = chans.length, thr = RULES.SILENCE_AMP;
    for (let i = 0; i < n; i++) {
      let peak = 0, e = 0;
      for (let c = 0; c < nch; c++) {
        let x = chans[c][i];
        const ax = x < 0 ? -x : x;
        if (ax > peak) peak = ax;
        for (const f of this.filters[c]) {   // 두 단 필터 (직접형 II 전치)
          const y = f.b0 * x + f.z1;
          f.z1 = f.b1 * x - f.a1 * y + f.z2;
          f.z2 = f.b2 * x - f.a2 * y;
          x = y;
        }
        e += x * x;
      }
      if (peak > this.winPeak) this.winPeak = peak;
      this.segAcc += e;
      if (++this.winLen === this.win) {
        const t = this.pos / this.rate, silent = this.winPeak < thr;
        if (silent && this.sStart === null) this.sStart = t - (this.win - 1) / this.rate;
        if (!silent && this.sStart !== null) { if (t - this.win / this.rate - this.sStart >= RULES.SILENCE_MIN) this.silence.push([this.sStart, t - this.win / this.rate]); this.sStart = null; }
        this.winLen = 0; this.winPeak = 0;
      }
      if (++this.segLen === this.seg) { this.segE.push(this.segAcc / this.seg); this.segAcc = 0; this.segLen = 0; }
      this.pos++;
    }
  }
  finish(dur) {
    const end = this.pos / this.rate;
    if (this.sStart !== null && end - this.sStart >= RULES.SILENCE_MIN) this.silence.push([this.sStart, null]);
    // 400ms 블록(100ms씩 이동) → -70 절대 문턱 → 평균보다 10 낮은 상대 문턱 → 통합 소리 크기
    const blocks = [];
    for (let i = 0; i + 4 <= this.segE.length; i++) blocks.push((this.segE[i] + this.segE[i + 1] + this.segE[i + 2] + this.segE[i + 3]) / 4);
    const L = z => -0.691 + 10 * Math.log10(z);
    const abs = blocks.filter(z => z > 0 && L(z) > -70);
    if (!abs.length) { this.lufs = null; return; }
    const rel = L(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
    const g = abs.filter(z => L(z) > rel);
    this.lufs = g.length ? L(g.reduce((a, b) => a + b, 0) / g.length) : null;
  }
}

// 판정. ok = 사용자가 "의도"라고 한 시각(±1초)이나 고장 이름 목록. mute = "앞으로 안 보기"로 끈 고장 종류 (모든 영상에 적용).
// audioMissed = 소리가 있는데 검사를 못 함 (그때는 소리 칸을 "못 봄"으로 밝힌다).
function judge(info, vs, as, ok, mute = [], audioMissed = '') {
  const { duration: dur, width: w, height: h, hasAudio } = info;
  const okd = (s, e) => ok.some(t => s - 1 <= t && t <= e + 1);
  const endZone = Math.min(RULES.END_BLACK_ZONE, Math.max(RULES.TAIL_OK, dur * 0.02));
  const probs = [], ignored = [], muted = [];
  // 시각이 있는 고장은 그 시각으로, 시각 없는 고장(소리 크기·비율 등)은 id로 "무시" 여부를 본다.
  const add = (p) => { p.type = p.type || p.id; (p.id ? ok.includes(p.id) : okd(p.s, p.e)) ? ignored.push(p) : probs.push(p); };
  const vertical = h > w;

  // fix = 캡컷에서 어디를 보면 되는지 한 줄 (사용자가 다음에 할 일).
  if (!hasAudio) add({ sev: 0, id: 'noaudio', text: '소리가 아예 없는 영상', fix: '내보내기 설정에서 오디오가 꺼져 있지 않은지 보세요.' });
  if (vs) {
    for (const [s, e] of vs.black) {
      if (s <= 0.05 && e <= RULES.HEAD_OK) continue;
      if (e >= dur - 0.5 || s >= dur - endZone) continue;
      add({ type: 'black', sev: 1, s, e, text: `${mmss(s)}에 검은 화면 ${(e - s).toFixed(1)}초`, fix: '일부러 넣은 암전이 아니면, 편집 프로그램(캡컷 등)에서 그 시각 클립 사이에 빈 틈이 있는지 보세요.' });
    }
    // 화면 멈춤: 소리가 계속 나는 정지 화면(강의·PPT·lofi)은 흔한 의도라 뒤로 미루고 말투를 낮춘다.
    const fr = vs.freeze.map(([s, e]) => [s, e === null ? dur : e])
      .filter(([s]) => s < dur - RULES.TAIL_OK && !vs.black.some(([bs, be]) => bs - 0.5 <= s && s <= be + 0.5));
    const talky = (s, e) => !!as && !as.silence.some(([a, b]) => a < e && (b === null ? dur : b) > s);   // 그 구간에 소리가 끊긴 데가 없음
    // "앞으로 안 보기"는 화면이 대부분(절반 이상) 멈춰 있는 영상에만 먹는다. 평소엔 움직이는 영상의 멈춤은 계속 알린다 (진짜 고장을 숨기지 않게).
    const still = fr.reduce((a, [s, e]) => a + e - s, 0) >= dur * 0.5;
    if (mute.includes('freeze') && still) { if (fr.length) muted.push({ type: 'freeze', n: fr.length, times: fr.slice(0, 6).map(([s]) => mmss(s)).join(', ') + (fr.length > 6 ? ' …' : '') }); }
    else if (fr.length > RULES.MAXSHOW) {
      const total = fr.reduce((a, [s, e]) => a + e - s, 0);
      add({ type: 'freeze', id: 'freezes', sev: 5, s: fr[0][0], e: fr[0][1],
        text: `화면이 멈춘 곳 ${fr.length}군데 (멈춘 시간을 합치면 ${howLong(total)}): ${fr.slice(0, 6).map(([s]) => mmss(s)).join(', ')}${fr.length > 6 ? ' …' : ''}`,
        fix: '강의·PPT·고정 카메라·음악 영상처럼 원래 화면이 멈춰 있는 영상이면 정상입니다. 아니면 첫 시각부터 그 구간 클립을 보세요.' });
    } else for (const [s, e] of fr) {
      const soft = talky(s, e);
      add({ type: 'freeze', sev: soft ? 5 : 3, s, e, text: `${mmss(s)}~${mmss(e)} 화면이 ${howLong(e - s)} 동안 멈춤${soft ? ' (소리는 계속 나옴)' : ''}`,
        fix: soft ? '설명·음악이 나오는 정지 화면이면 정상입니다. 게임·사람이 움직여야 하는 장면이면 녹화가 끊긴 곳일 수 있으니 그 구간 클립을 보세요.'
          : '소리와 화면이 같이 멈췄습니다. 녹화가 끊겼거나 정지 화면(프리즈)을 넣은 곳일 수 있으니 그 구간 클립을 보세요.' });
    }
  }
  let quiet = false;
  if (as) {
    quiet = as.lufs !== null && as.lufs < RULES.QUIET_LUFS;
    if (quiet) {
      const gap = RULES.YT_LUFS - as.lufs;   // 몇 dB 모자란지 → 사람 말로
      const how = gap < 15 ? '볼륨을 꽤 올리세요' : gap < 25 ? '볼륨을 최대 가까이 올리세요' : '볼륨을 최대로 올려도 모자랄 수 있습니다. 녹음 자체가 너무 작은지(마이크 설정) 보세요';
      add({ sev: 2, id: 'quiet', text: '전체 소리가 작음: 유튜브에서 다른 영상보다 작게 들립니다',
        fix: `편집 프로그램(캡컷 등)에서 소리 클립을 모두 골라 ${how}. 유튜브는 작은 소리를 키워 주지 않습니다. 고친 뒤 다시 내보내서 여기서 한 번 더 검사하세요.` });
    }
    for (let [s, e] of as.silence) {
      e = e === null ? dur : e;
      if (s >= dur - RULES.TAIL_OK) continue;
      if (quiet && e - s >= dur * 0.8) continue;   // 영상 전체가 조용한 건 "소리 작음" 하나로 센다
      add({ type: 'silence', sev: 2, s, e, text: `${mmss(s)}~${mmss(e)} 소리 없음`, fix: '목소리·BGM 클립이 그 구간에서 끊겼거나 음소거됐는지 보세요.' });
    }
  }
  const ratio = vertical ? h / w : w / h;
  const badRatio = Math.abs(ratio - 16 / 9) > 0.03, longVert = vertical && dur > RULES.SHORTS_MAX + 0.5;
  if (badRatio) add({ sev: 1, id: 'ratio', text: `화면 비율이 ${vertical ? '9:16' : '16:9'}이 아님 (${w}x${h})`, fix: '위아래나 옆에 검은 띠가 생길 수 있습니다. 편집 프로그램의 프로젝트(시퀀스) 비율을 확인하세요.' });
  if (Math.min(w, h) < 1080) add({ sev: 4, id: 'res', text: `화질이 ${Math.min(w, h)}p (1080p보다 낮음)`, fix: '유튜브에서 흐려 보일 수 있습니다. 내보내기 해상도를 1080p 이상으로 고르세요.' });
  if (longVert) add({ sev: 1, id: 'shortslen', text: `세로 영상인데 ${mmss(dur)}로 3분이 넘음`, fix: '쇼츠로 안 올라가고 일반 영상이 됩니다. 3분 안으로 줄이세요.' });

  // 통과 표시용: 무엇을 검사했는지
  const all = mmss(dur) + ' 전부 확인';
  // 무시한 것이 있으면 "0곳"이라고 하지 않는다 (숨긴 것도 있다고 밝힌다)
  const zero = (word, type, tail) => {
    const n = ignored.filter(p => p.type === type).length;
    return word + (n ? ' ' + n + '곳 (의도라고 하신 것)' : ' 0곳' + (tail ? ' (' + tail + ')' : ''));
  };
  // 경고를 "무시"한 항목은 통과라고 하지 않고 있는 그대로 적는다
  const said = id => ignored.some(p => p.id === id);
  // 고장이 있어도 "무엇은 검사해서 괜찮았는지"는 보여 준다 (그 종류에 고장 카드가 있으면 뺀다)
  const passed = [
    [zero('검은 화면', 'black', all), !!vs, 'black'], [zero('화면 멈춤', 'freeze'), !!vs, 'freeze'], [zero('소리 끊김', 'silence'), !!as, 'silence'],
    ['소리 크기 ' + (as ? loudWord(as.lufs) : '') + (said('quiet') ? ' (의도라고 하신 것)' : ''), !!(as && as.lufs !== null), 'quiet'],
    [badRatio ? '화면 비율 ' + w + 'x' + h + ' (의도라고 하신 것)' : '화면 비율 ' + (vertical ? '9:16' : '16:9'), true, 'ratio'],
    ['화질 ' + Math.min(w, h) + 'p' + (said('res') ? ' (의도라고 하신 것)' : ''), true, 'res'], ...(vertical ? [[longVert ? '세로 ' + mmss(dur) + ' (3분 넘음, 의도라고 하신 것)' : '쇼츠 길이 3분 안', true, 'shortslen']] : []),
  ].filter(x => x[1] && !muted.some(m => m.type === x[2]) && !probs.some(p => p.type === x[2] || (x[2] === 'silence' && p.type === 'noaudio'))).map(x => x[0]);
  // 못 본 항목: ✓를 붙이지 않고 따로 밝힌다
  const unseen = [];
  if (audioMissed) unseen.push('✗ 소리 끊김·소리 크기: 못 봄 (' + audioMissed + ')');
  for (const m of muted) unseen.push('– 화면 멈춤: 경보 숨김 (멈춘 화면이 기본인 영상이라 확인 안 함)');   // 숨긴 것은 ✓를 붙이지 않는다

  probs.sort((a, b) => a.sev - b.sev || (a.s ?? 0) - (b.s ?? 0));
  return { probs, ignored, muted, passed, unseen, kind: vertical ? '쇼츠' : '롱폼' };
}
