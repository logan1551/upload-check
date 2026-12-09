// 이 파일이 하는 일: 첫 화면 소개를 슬라이드처럼 한 장씩 넘긴다 (한 장에 한 가지 말만).
// 3.5초마다 저절로 넘어가고 마지막 장에서 멈춘다. 손대면(스와이프·점·화살표·키보드) 자동 넘김을 멈춘다.
// 검사가 시작되면 style.css가 소개를 숨긴다. 검사 기능(app.js)과는 상관없다.
'use strict';
(function () {
  const intro = document.getElementById('intro'), track = document.getElementById('slides');
  if (!intro || !track) return;
  const slides = [...track.children], dots = document.getElementById('dots');
  let i = 0, timer = null;
  slides.forEach((_, k) => {
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('aria-label', (k + 1) + '번째 장');
    b.append(document.createElement('i'));
    b.onclick = () => { stop(); go(k); };
    dots.append(b);
  });
  function go(k) {
    i = Math.max(0, Math.min(slides.length - 1, k));
    track.style.transform = 'translateX(' + (-100 * i) + '%)';
    slides.forEach((s, n) => { s.classList.toggle('on', n === i); s.setAttribute('aria-hidden', n === i ? 'false' : 'true'); });
    [...dots.children].forEach((d, n) => { d.className = n < i ? 'done' : n === i ? 'now' : ''; });
  }
  function stop() { clearInterval(timer); timer = null; intro.classList.add('paused'); }
  const visible = () => intro.offsetParent !== null;
  document.getElementById('prev').onclick = () => { stop(); go(i - 1); };
  document.getElementById('next').onclick = () => { stop(); go(i + 1); };
  addEventListener('keydown', e => {
    if (!visible() || /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if (e.key === 'ArrowRight') { stop(); go(i + 1); }
    if (e.key === 'ArrowLeft') { stop(); go(i - 1); }
  });
  let x0 = null;
  intro.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
  intro.addEventListener('touchend', e => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 40) { stop(); go(i + (dx < 0 ? 1 : -1)); }
    x0 = null;
  });
  go(0);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    timer = setInterval(() => { if (i >= slides.length - 1 || !visible()) return stop(); go(i + 1); }, 3500);
  } else stop();
})();
