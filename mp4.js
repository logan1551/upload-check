// 이 파일이 하는 일: mp4/mov 파일을 브라우저 안에서 "뜯어서" 영상·소리 조각이 파일 어디에 있는지 찾는다.
// 파일 전체를 메모리에 올리지 않고 필요한 부분만 조금씩 읽는다 (2~3GB 영상도 됨). 서버로 아무것도 안 보낸다.
// 그다음 브라우저에 들어 있는 해독기(WebCodecs)로 화면·소리를 풀어 check.js에 넘긴다. 조각난 fMP4는 아직 못 읽는다.
'use strict';

const MP4 = (() => {
  const u32 = (u, p) => ((u[p] << 24) >>> 0) + (u[p + 1] << 16) + (u[p + 2] << 8) + u[p + 3];
  const u16 = (u, p) => (u[p] << 8) | u[p + 1];
  const u64 = (u, p) => u32(u, p) * 4294967296 + u32(u, p + 4);
  const i32 = (u, p) => (u[p] << 24) | (u[p + 1] << 16) | (u[p + 2] << 8) | u[p + 3];
  const cc = (u, p) => String.fromCharCode(u[p], u[p + 1], u[p + 2], u[p + 3]);
  const hex2 = n => n.toString(16).padStart(2, '0');

  async function readBytes(file, a, b) {
    return new Uint8Array(await file.slice(a, b).arrayBuffer());
  }

  // 상자(box) 목록: mp4는 [크기 4바이트][이름 4글자][내용] 상자가 겹겹이 들어 있는 구조다.
  function* boxes(u, start, end) {
    let p = start;
    while (p + 8 <= end) {
      let size = u32(u, p), hdr = 8;
      const type = cc(u, p + 4);
      if (size === 1) { size = u64(u, p + 8); hdr = 16; } else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) return;
      yield { type, body: p + hdr, end: p + size };
      p += size;
    }
  }
  const child = (u, box, type) => { for (const b of boxes(u, box.body, box.end)) if (b.type === type) return b; return null; };
  const children = (u, box, type) => [...boxes(u, box.body, box.end)].filter(b => b.type === type);
  const walk = (u, box, path) => { let b = box; for (const t of path) { b = b && child(u, b, t); } return b; };
  // stsd 안에서 특정 이름 상자를 바이트로 찾는다 (QuickTime 'wave' 같은 겹친 구조도 한 번에 처리).
  function findBox(u, start, end, name) {
    for (let p = start; p + 8 <= end; p++) {
      if (u[p + 4] === name.charCodeAt(0) && cc(u, p + 4) === name) {
        const size = u32(u, p);
        if (size >= 8 && p + size <= end) return { body: p + 8, end: p + size };
      }
    }
    return null;
  }

  function sampleTable(u, stbl) {
    const stsz = child(u, stbl, 'stsz');
    const fixed = u32(u, stsz.body + 4), n = u32(u, stsz.body + 8);
    const size = new Uint32Array(n);
    for (let i = 0; i < n; i++) size[i] = fixed || u32(u, stsz.body + 12 + 4 * i);

    let stco = child(u, stbl, 'stco'), big = false;
    if (!stco) { stco = child(u, stbl, 'co64'); big = true; }
    const nc = u32(u, stco.body + 4), chunk = new Float64Array(nc);
    for (let i = 0; i < nc; i++) chunk[i] = big ? u64(u, stco.body + 8 + 8 * i) : u32(u, stco.body + 8 + 4 * i);

    const stsc = child(u, stbl, 'stsc'), ne = u32(u, stsc.body + 4), offset = new Float64Array(n);
    let s = 0;
    for (let e = 0; e < ne; e++) {
      const q = stsc.body + 8 + 12 * e, first = u32(u, q) - 1, per = u32(u, q + 4);
      const last = e + 1 < ne ? u32(u, q + 12) - 1 : nc;
      for (let c = first; c < last && s < n; c++) {
        let o = chunk[c];
        for (let k = 0; k < per && s < n; k++) { offset[s] = o; o += size[s]; s++; }
      }
    }

    const stts = child(u, stbl, 'stts'), dts = new Float64Array(n);
    let t = 0; s = 0;
    for (let e = 0, m = u32(u, stts.body + 4); e < m; e++) {
      const q = stts.body + 8 + 8 * e, cnt = u32(u, q), d = u32(u, q + 4);
      for (let k = 0; k < cnt && s < n; k++) { dts[s++] = t; t += d; }
    }
    const cts = Float64Array.from(dts), ctts = child(u, stbl, 'ctts');
    if (ctts) {
      s = 0;
      for (let e = 0, m = u32(u, ctts.body + 4); e < m; e++) {
        const q = ctts.body + 8 + 8 * e, cnt = u32(u, q), off = i32(u, q + 4);
        for (let k = 0; k < cnt && s < n; k++) cts[s++] += off;
      }
    }
    const key = new Uint8Array(n), stss = child(u, stbl, 'stss');
    if (stss) for (let e = 0, m = u32(u, stss.body + 4); e < m; e++) key[u32(u, stss.body + 8 + 4 * e) - 1] = 1;
    else key.fill(1);
    return { n, offset, size, cts, key };
  }

  // 편집 목록(elst): 앞쪽을 잘라 쓰거나 늦게 시작하는 정보. 시각을 영상 플레이어와 맞추는 데 쓴다.
  function editShift(u, trak, ts, movieTs) {
    const elst = walk(u, trak, ['edts', 'elst']);
    if (!elst) return { mediaTime: 0, delay: 0 };
    const v = u[elst.body], m = u32(u, elst.body + 4);
    let p = elst.body + 8, delay = 0;
    for (let e = 0; e < m; e++) {
      const dur = v === 1 ? u64(u, p) : u32(u, p);
      const mt = v === 1 ? i32(u, p + 8) * 4294967296 + u32(u, p + 12) : i32(u, p + 4);
      p += v === 1 ? 20 : 12;
      if (mt === -1) { delay += dur / movieTs; continue; }
      return { mediaTime: mt, delay };
    }
    return { mediaTime: 0, delay };
  }

  function videoCodec(u, entry, type) {
    if (type === 'avc1' || type === 'avc3') {
      const b = findBox(u, entry.body + 78, entry.end, 'avcC');
      if (!b) return null;
      return { codec: 'avc1.' + hex2(u[b.body + 1]) + hex2(u[b.body + 2]) + hex2(u[b.body + 3]), description: u.slice(b.body, b.end) };
    }
    if (type === 'hvc1' || type === 'hev1') {
      const b = findBox(u, entry.body + 78, entry.end, 'hvcC');
      if (!b) return null;
      const q = b.body, space = u[q + 1] >> 6, tier = (u[q + 1] >> 5) & 1, prof = u[q + 1] & 31;
      let compat = u32(u, q + 2), rev = 0;
      for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
      const cons = []; for (let i = 0; i < 6; i++) cons.push(u[q + 6 + i]);
      while (cons.length && cons[cons.length - 1] === 0) cons.pop();
      const codec = [type, ['', 'A', 'B', 'C'][space] + prof, (rev >>> 0).toString(16), (tier ? 'H' : 'L') + u[q + 12]]
        .concat(cons.map(x => x.toString(16).toUpperCase())).join('.');
      return { codec, description: u.slice(b.body, b.end) };
    }
    if (type === 'vp09' || type === 'av01') return { codec: type === 'vp09' ? 'vp09.00.10.08' : 'av01.0.08M.08', description: undefined };
    return null;
  }

  function audioCodec(u, entry, type) {
    if (type !== 'mp4a') return null;
    const esds = findBox(u, entry.body + 28, entry.end, 'esds');
    if (!esds) return null;
    let p = esds.body + 4, oti = 0, asc = null;
    const readLen = () => { let n = 0, b; do { b = u[p++]; n = (n << 7) | (b & 127); } while (b & 128); return n; };
    while (p < esds.end) {
      const tag = u[p++], len = readLen();
      if (tag === 3) { const fl = u[p + 2]; p += 3; if (fl & 128) p += 2; if (fl & 64) p += 1 + u[p]; if (fl & 32) p += 2; }
      else if (tag === 4) { oti = u[p]; p += 13; }
      else if (tag === 5) { asc = u.slice(p, p + len); break; }
      else p += len;
    }
    if (oti === 0x6B || oti === 0x69) return { codec: 'mp3', description: undefined };
    if (!asc) return null;
    let aot = asc[0] >> 3;
    if (aot === 31) aot = 32 + (((asc[0] & 7) << 3) | (asc[1] >> 5));
    return { codec: 'mp4a.40.' + aot, description: asc };
  }

  // 파일을 열어 트랙 정보와 조각 위치표를 돌려준다.
  async function open(file) {
    let p = 0, moov = null, frag = false;
    while (p + 8 <= file.size) {
      const h = await readBytes(file, p, Math.min(p + 16, file.size));
      let size = u32(h, 0);
      const type = cc(h, 4);
      if (size === 1) size = u64(h, 8); else if (size === 0) size = file.size - p;
      if (size < 8) break;
      if (type === 'moov') moov = await readBytes(file, p, p + size);
      if (type === 'moof') { frag = true; if (moov) break; }
      p += size;
    }
    if (!moov) throw new Error('영상을 읽지 못했습니다. 영상 파일이 맞는지, 내보내기가 끝났는지 확인해 주세요');
    const root = { body: 8, end: moov.length };
    const mvhd = child(moov, root, 'mvhd'), mv = moov[mvhd.body];
    const movieTs = u32(moov, mvhd.body + (mv === 1 ? 20 : 12));
    const movieDur = (mv === 1 ? u64(moov, mvhd.body + 24) : u32(moov, mvhd.body + 16)) / movieTs;
    const out = { duration: movieDur, video: null, audio: null, fragmented: frag };

    for (const trak of children(moov, root, 'trak')) {
      const mdia = child(moov, trak, 'mdia'), mdhd = child(moov, mdia, 'mdhd'), hdlr = child(moov, mdia, 'hdlr');
      const kind = cc(moov, hdlr.body + 8), ts = u32(moov, mdhd.body + (moov[mdhd.body] === 1 ? 20 : 12));
      const stbl = walk(moov, mdia, ['minf', 'stbl']), stsd = child(moov, stbl, 'stsd');
      const first = boxes(moov, stsd.body + 8, stsd.end).next().value;
      if (!first) continue;
      const shift = editShift(moov, trak, ts, movieTs);
      const base = { timescale: ts, type: first.type, ...shift };
      if (kind === 'vide' && !out.video) {
        const e = first.body;   // 화면 샘플 항목: 앞 24바이트 뒤에 가로·세로
        out.video = { ...base, width: u16(moov, e + 24), height: u16(moov, e + 26), cfg: videoCodec(moov, first, first.type), table: sampleTable(moov, stbl) };
      } else if (kind === 'soun' && !out.audio) {
        const e = first.body;
        out.audio = { ...base, channels: u16(moov, e + 16), sampleRate: u16(moov, e + 24), cfg: audioCodec(moov, first, first.type), table: sampleTable(moov, stbl) };
      }
    }
    if (frag && (!out.video || out.video.table.n === 0)) throw new Error('조각난 mp4(fMP4)는 아직 못 읽습니다. 캡컷 등 편집기에서 내보낸 파일을 넣어 주세요');
    return out;
  }

  // 조각 i..j를 한 번에 읽을 수 있게 묶는다 (파일에서 붙어 있고 합쳐서 maxBytes 이하).
  function* groups(t, maxBytes) {
    let i = 0;
    while (i < t.n) {
      let j = i + 1;
      while (j < t.n && t.offset[j] === t.offset[j - 1] + t.size[j - 1] && t.offset[j] + t.size[j] - t.offset[i] <= maxBytes) j++;
      yield [i, j];
      i = j;
    }
  }
  const timeUs = (trk, i) => Math.round(((trk.table.cts[i] - trk.mediaTime) / trk.timescale + trk.delay) * 1e6);

  async function waitQueue(dec, limit) {
    while (dec.decodeQueueSize > limit) await new Promise(r => dec.addEventListener('dequeue', r, { once: true }));
  }

  // 화면 해독: 모든 프레임을 순서대로 풀되, onFrame에는 프레임 객체를 잠깐 빌려준다 (돌려받은 뒤 닫음).
  async function decodeVideo(file, trk, onFrame, onProgress, isCancelled) {
    const cfg = { codec: trk.cfg.codec, description: trk.cfg.description, codedWidth: trk.width, codedHeight: trk.height, optimizeForLatency: false };
    if (!(await VideoDecoder.isConfigSupported(cfg)).supported) throw new Error('이 브라우저가 이 영상 형식(' + trk.cfg.codec + ')을 못 풉니다');
    let err = null;
    const dec = new VideoDecoder({ output: f => { try { onFrame(f.timestamp / 1e6, f); } finally { f.close(); } }, error: e => { err = e; } });
    dec.configure(cfg);
    const t = trk.table;
    for (const [i, j] of groups(t, 16 * 1024 * 1024)) {
      if (err) throw err;
      if (isCancelled()) { dec.close(); throw new Error('취소함'); }
      const buf = await readBytes(file, t.offset[i], t.offset[j - 1] + t.size[j - 1]);
      for (let k = i; k < j; k++) {
        const a = t.offset[k] - t.offset[i];
        dec.decode(new EncodedVideoChunk({ type: t.key[k] ? 'key' : 'delta', timestamp: timeUs(trk, k), data: buf.subarray(a, a + t.size[k]) }));
        await waitQueue(dec, 40);
      }
      onProgress(j / t.n);
    }
    await dec.flush();
    if (err) throw err;
    dec.close();
  }

  // 소리 해독: 조각을 풀어서 채널별 Float32Array 묶음으로 onData에 넘긴다.
  async function decodeAudio(file, trk, onData, onProgress, isCancelled) {
    const cfg = { codec: trk.cfg.codec, sampleRate: trk.sampleRate, numberOfChannels: trk.channels, description: trk.cfg.description };
    if (!(await AudioDecoder.isConfigSupported(cfg)).supported) throw new Error('이 브라우저가 이 소리 형식(' + trk.cfg.codec + ')을 못 풉니다');
    let err = null;
    const dec = new AudioDecoder({
      output: d => {
        try {
          const chans = [];
          for (let c = 0; c < d.numberOfChannels; c++) {
            const a = new Float32Array(d.numberOfFrames);
            d.copyTo(a, { planeIndex: c, format: 'f32-planar' });
            chans.push(a);
          }
          onData(chans, d.sampleRate);
        } finally { d.close(); }
      },
      error: e => { err = e; },
    });
    dec.configure(cfg);
    const t = trk.table;
    for (const [i, j] of groups(t, 4 * 1024 * 1024)) {
      if (err) throw err;
      if (isCancelled()) { dec.close(); throw new Error('취소함'); }
      const buf = await readBytes(file, t.offset[i], t.offset[j - 1] + t.size[j - 1]);
      for (let k = i; k < j; k++) {
        const a = t.offset[k] - t.offset[i];
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: timeUs(trk, k), data: buf.subarray(a, a + t.size[k]) }));
      }
      await waitQueue(dec, 200);
      onProgress(j / t.n);
    }
    await dec.flush();
    if (err) throw err;
    dec.close();
  }

  return { open, decodeVideo, decodeAudio };
})();
