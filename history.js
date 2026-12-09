// 이 파일이 하는 일: 검사 결과 숫자(소리 크기·화질·길이·고장 종류)를 이 기기의 브라우저 저장소에만 쌓아 두고,
// 다음 검사 때 비교한다: 같은 영상을 다시 내보냈으면 "고쳐짐/아직 남음", 다른 영상이면 "평소 내 영상과 다른 점".
// 영상 자체는 저장하지 않는다. 이름·숫자만 저장하고, "기록 지우기"로 언제든 다 지울 수 있다. 서버로 아무것도 안 보낸다.
'use strict';

const History = (() => {
  const KEY = 'gumsu-history-v1', MAX = 60, DAY = 864e5;
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
  const save = list => { try { localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX))); } catch { /* 저장 못 해도 검사는 됨 */ } };
  const chain = x => x.root || x.id;
  // 2분 안 되는 가로 영상(시험 삼아 넣은 짧은 영상 등)은 롱폼과 따로 센다: 롱폼 "평소"를 흐리지 않게
  const bucket = (kind, dur) => kind === '롱폼' && dur < 120 ? '2분 미만 영상' : kind;   // 같은 영상을 여러 번 내보낸 묶음

  // 기록 한 줄. 같은 파일을 다시 검사하면 덮어쓴다 (처음 검사한 날은 유지).
  // 이름 앞부분이 이어지고(한쪽 이름이 다른 쪽의 앞부분), 파일 형식(확장자)이 같고, 길이가 거의 같고(3% 이내, 최소 0.5초·최대 2초), 3일 안에 검사한 같은 종류 영상이 있으면 "다시 내보낸 것"으로 묶는다.
  // (짧은 영상은 길이만으로 헷갈리기 쉬워서 허용 폭을 길이에 맞춰 좁힌다)
  const idOf = info => info.name + ':' + info.size + ':' + Math.round(info.duration * 10);
  const nameOf = id => id.split(':').slice(0, -2).join(':');
  const extOf = id => (nameOf(id).match(/\.[^.]+$/) || [''])[0].toLowerCase();
  // 이름 줄기: 확장자·"(1)"·띄어쓰기·기호를 뺀 것. 다시 내보낸 파일은 보통 앞부분이 같다 ("3화" → "3화-고침", "0612" → "0612(1)")
  const stem = id => nameOf(id).replace(/\.[^.]+$/, '').replace(/\(\d+\)/g, '').toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
  const sameName = (a, b) => { const x = stem(a), y = stem(b), [s, l] = x.length <= y.length ? [x, y] : [y, x]; return s.length >= 1 && l.startsWith(s); };
  function findRoot(list, id, kind, dur) {
    const old = list.find(x => x.id === id);
    if (old) return old.root;
    const tol = Math.min(2, Math.max(0.5, dur * 0.03)), now = Date.now(), ext = extOf(id);
    const cand = list.filter(x => x.id !== id && x.kind === kind && extOf(x.id) === ext && sameName(x.id, id) && Math.abs(x.dur - dur) <= tol && now - x.last < 3 * DAY).pop();
    return cand ? chain(cand) : undefined;
  }
  // 같은 영상의 앞선 내보내기들의 id (최근 것이 끝). "의도" 표시를 이어받는 데 쓴다.
  function chainIds(info, kind) {
    kind = bucket(kind, info.duration);
    const list = load(), id = idOf(info), root = findRoot(list, id, kind, info.duration);
    if (!root) return [];
    return list.filter(x => x.id !== id && chain(x) === root).map(x => x.id);
  }

  function record(info, r, as) {
    const id = idOf(info);
    const types = [...new Set(r.probs.map(p => p.type))];                    // 이번에 남은 고장 종류
    const raw = [...new Set(r.probs.concat(r.ignored).map(p => p.type))];   // "무시"한 것까지 포함
    const list = load(), old = list.find(x => x.id === id), now = Date.now();
    const kind = bucket(r.kind, info.duration);
    const root = findRoot(list, id, kind, info.duration);
    const rec = {
      id, root, name: info.name, first: old ? old.first : now, last: now,
      kind, dur: info.duration, q: Math.min(info.width, info.height),
      lufs: as && as.lufs != null ? Math.round(as.lufs * 10) / 10 : null,
      n: r.probs.length, ig: r.ignored.length, types, raw,   // ig = "의도라 무시"한 개수 (기록에 밝힌다)
    };
    const rest = list.filter(x => x.id !== id);
    rest.push(rec);
    rest.sort((a, b) => a.first - b.first);
    save(rest);
    return rec;
  }

  const TYPE_NAME = { black: '검은 화면', silence: '소리 끊김', freeze: '화면 멈춤', quiet: '전체 소리 작음', res: '낮은 화질', ratio: '화면 비율', noaudio: '소리 없음', shortslen: '쇼츠 3분 넘음' };
  const TIP = { black: '내보내기 전 타임라인에서 클립 사이 빈 틈만 한 번 훑어보세요.',
    silence: '내보내기 전 소리 트랙에서 끊긴 곳만 한 번 훑어보세요.',
    quiet: '내보내기 전에 전체 소리 크기(음량)를 한 번 확인하는 습관을 들이세요.',
    res: '내보내기 해상도 기본값을 1080p 이상으로 바꿔 두세요.',
    freeze: '정지 화면을 쓴다면 무시하셔도 됩니다. 아니면 녹화가 끊기지 않았는지 보세요.' };
  const names = ts => ts.map(t => TYPE_NAME[t] || t).join(', ');
  const lw = l => loudWord(l).replace(' (이대로 올려도 괜찮음)', '');   // check.js와 같은 기준
  const median = a => { const b = a.slice().sort((x, y) => x - y), m = b.length >> 1; return !b.length ? null : b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };

  function compare(rec) {
    const prevs = load().filter(x => x.id !== rec.id && x.kind === rec.kind && x.first < rec.first);
    if (!prevs.length) return { first: true, items: [] };
    const items = [], raw = rec.raw || rec.types;

    // A) 같은 영상을 다시 내보냄 → 고쳐짐 / 아직 남음 / 새로 생김
    const same = prevs.filter(x => chain(x) === chain(rec)).pop();
    if (same) {
      const sraw = same.raw || same.types;
      const fixed = same.types.filter(t => !raw.includes(t));
      const still = same.types.filter(t => rec.types.includes(t));
      const fresh = rec.types.filter(t => !sraw.includes(t));
      const gone = sraw.filter(t => !same.types.includes(t) && !raw.includes(t));   // 지난번에 "의도"라고 한 것이 사라짐
      const half = fixed.includes('quiet') && rec.lufs != null && rec.lufs < -16;      // 소리 작음은 넘었지만 아직 "좋음"은 아님
      if (still.length) items.push({ tone: 'bad', text: '아직 남음: ' + names(still) });
      if (fresh.length) items.push({ tone: 'bad', text: '새로 생김: ' + names(fresh) + ' (다시 내보내면서 생겼을 수 있음)' });
      if (gone.length) items.push({ tone: 'info', text: '사라짐: ' + names(gone) + ' (지난번에 "의도"라고 하신 것. 일부러 넣은 거면 빠지지 않았는지 보세요)' });
      if (fixed.length) items.push({ tone: 'good', text: '고쳐짐: ' + names(fixed) });
      if (half) items.push({ tone: 'info', text: `소리: '${lw(same.lufs)}' → '${lw(rec.lufs)}' (올려도 되는 수준. 더 키우면 다른 영상과 더 비슷해짐)` });
      const all = prevs.filter(x => chain(x) === chain(rec)).concat([rec]);
      const story = '이 영상 고칠 곳: ' + all.map(x => x.n + '개').join(' → ') + ' (내보내기 ' + all.length + '번째)' + (rec.n === 0 ? '. 통과!' : '');
      return { first: false, mode: 're', head: '다시 내보낸 영상이네요. 지난 검사(' + same.name + ')와 비교', items,
        note: story + (items.length ? '' : ' 지난 검사와 같습니다.') };
    }

    // B) 다른 영상 → 평소 내 영상(최근 5편, 다시 내보낸 것은 마지막 것만)과 비교
    const latest = new Map();
    for (const x of prevs) if (chain(x) !== chain(rec)) latest.set(chain(x), x);
    const usual = [...latest.values()].slice(-5), k = usual.length;
    // "평소"에는 고장 난 영상(소리 작음·낮은 화질)을 빼고 잡는다: 실수한 영상이 기준이 되면 안 되니까
    const ls = usual.filter(x => !x.types.includes('quiet')).map(x => x.lufs).filter(v => v != null), ml = median(ls);
    if (rec.lufs != null && ml != null && !(rec.types.includes('quiet') && usual.some(x => x.types.includes('quiet')))) {   // 습관 줄과 겹치면 생략
      const d = rec.lufs - ml;
      if (Math.abs(d) >= 3 && (lw(ml) !== lw(rec.lufs) || Math.abs(d) >= 6)) items.push({ tone: d < 0 ? 'bad' : 'info',
        text: `소리: 평소 '${lw(ml)}' → 이번 '${lw(rec.lufs)}' (평소보다 ${Math.abs(d) >= 6 ? '많이' : '조금'} ${d < 0 ? '작음' : '큼'})` });
    }
    const qs = usual.filter(x => !x.types.includes('res')).map(x => x.q);   // 화질은 가장 자주 쓴 값 (같으면 최근 것)
    const mq = qs.length ? qs.slice().reverse().reduce((best, q) => qs.filter(v => v === q).length > qs.filter(v => v === best).length ? q : best) : null;
    if (mq != null && rec.q !== mq) items.push({ tone: rec.q < mq ? 'bad' : 'info', text: `화질: 평소 ${mq}p → 이번 ${rec.q}p` });
    // 습관: 이번 영상에 남은 고장이 지난 영상의 절반 이상에도 있었으면 보여 준다 ("의도"라고 한 것은 세지 않음. 1편만 겹친 건 "자주"가 아님)
    for (const t of rec.types) {
      const c = usual.filter(x => x.types.includes(t)).length;
      if (c >= Math.max(1, Math.ceil(k / 2))) items.push({ tone: 'bad', habit: true, text: `자주 나는 고장: ${TYPE_NAME[t] || t} (지난 ${k}편 중 ${c}편 + 이번). ${TIP[t] || '편집 습관일 수 있습니다.'}` });
    }
    for (const t of Object.keys(TYPE_NAME)) {
      const c = usual.filter(x => x.types.includes(t)).length;
      if (c >= 2 && !raw.includes(t)) items.push({ tone: 'good', text: `최근 ${k}편 중 ${c}편에 있던 ${TYPE_NAME[t]}이 이번엔 없습니다` });
    }
    const order = { bad: 0, good: 1, info: 2 };
    items.sort((a, b) => order[a.tone] - order[b.tone]);
    const withProb = usual.filter(x => x.n).length;
    const shown = items.filter(x => x.habit).concat(items.filter(x => !x.habit).slice(0, 2));   // 습관 줄은 다 보이고, 나머지는 2줄까지
    shown.sort((a, b) => order[a.tone] - order[b.tone]);
    return { first: false, mode: 'usual', head: '평소 내 ' + rec.kind + (rec.kind === '쇼츠' ? '와' : '과') + ' 비교 (지난 ' + k + '편 기준)', items: shown,
      note: (items.length ? '' : '평소와 비슷합니다. ') + (k >= 2 ? '지난 ' + k + '편 중 ' + withProb + '편에 고칠 곳이 있었습니다.' : '') };
  }

  function rowText(x) {
    return mmss(x.dur) + ' · ' + x.q + 'p · 소리 ' + lw(x.lufs) + ' · 고칠 곳 ' + x.n + '개' + (x.ig ? ' (무시 ' + x.ig + '개 따로)' : '') + (x.types.length ? ' (' + names(x.types) + ')' : ''); 
  }
  function clear() { try { localStorage.removeItem(KEY); } catch { /* 무시 */ } }

  return { record, compare, load, clear, rowText, chainIds, chain };
})();
