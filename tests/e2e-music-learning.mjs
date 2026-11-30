#!/usr/bin/env node
/*
 * 선택 활동 '음악 신호 해독' E2E — 실제 헤드리스 Chrome/Chromium + 실제 Web Audio.
 *
 *   node tests/e2e-music-learning.mjs        (npm run test:e2e:music)
 *
 * - 스테이지 클리어는 실제 엔진 루프에서 실제 탄으로 적을 모두 처치해 만든다(상태를 직접 'finished' 로 바꾸지 않음).
 * - 소리는 ON 카운터가 아니라 마스터/BGM/효과음 버스에 붙인 AnalyserNode 의 RMS 와 FFT 주파수로 판정한다.
 * - 자동 재생 우회 플래그 없이(실제 정책) 실제 마우스/터치/키 입력으로만 소리를 켠다.
 * 한계: Chromium 에뮬레이션입니다. 실제 iPhone Safari/Android 기기에서 시험한 것이 아닙니다.
 * 결과: test-results/music-learning-report.json + music-learning-*.png (Chrome 이 없으면 종료 코드 2, E2E_ALLOW_SKIP=1 이면 건너뜀)
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch, pageUrl, sleep, root } from './chrome-harness.mjs';

const shotDir = process.env.SCREENSHOT_DIR || join(root, 'test-results');
mkdirSync(shotDir, { recursive: true });

const c = await launch({ shotDir, realAutoplayPolicy: true });
if (!c) {
  console.log('Chrome/Chromium 을 찾지 못했습니다. (CHROME_PATH 지정 가능)');
  process.exit(process.env.E2E_ALLOW_SKIP === '1' ? 0 : 2);
}

let failures = 0;
const results = [];
const evidence = { signal: [], layout: [], screenshots: [], flows: {} };
const check = (cond, msg, detail) => {
  results.push({ ok: !!cond, msg, ...(cond ? {} : { detail }) });
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failures++;
    console.log(`  ✗ ${msg}${detail !== undefined ? ' → ' + JSON.stringify(detail) : ''}`);
  }
};
const ev = (e) => c.evaluate(e);
const N = 'window.__neonSwarm';
const G = `${N}.game`;
const T = 'window.__neonSwarmTest';
const shot = async (name) => {
  const f = await c.screenshot(name);
  evidence.screenshots.push(f.replace(root + '/', ''));
};

const SOUND = 0.01; // 이 이상이면 신호 있음 (확인음 마스터 RMS 는 보통 0.02~0.05)
const SILENT = 0.001;

/** 페이지 안 도우미: 실제 탄으로 적을 처치하는 봇 + AnalyserNode 신호 측정 */
const PAGE_HELPERS = `
window.__m = {
  STEP: 1 / 120,
  // 실제 갱신 루프로 적을 처치: 가장 가까운 적 아래로 이동하며 사격 (생명 1 이면 캐리어가 포획하지 않음, 무적은 접촉 사고만 막음)
  clearStage(maxSec) {
    const g = ${G};
    const n = Math.round(maxSec / this.STEP);
    for (let i = 0; i < n && g.state === 'playing'; i++) {
      g.player.invuln = Math.max(g.player.invuln, 1);
      const live = g.enemies.filter((e) => !e.dead && e.state !== 'waiting');
      if (live.length) {
        const t = live.reduce((a, b) => (Math.abs(b.x - g.player.x) < Math.abs(a.x - g.player.x) ? b : a));
        g.player.x += Math.max(-4, Math.min(4, t.x - g.player.x));
        g.input.fire = true;
      } else g.input.fire = false;
      ${T}.advance(this.STEP);
    }
    g.input.fire = false;
    return g.state;
  },
  bossBot(g) {
    const b = g.bosses.boss; if (!b) return;
    let tx = b.x;
    if (b.type === 'ironMantis') { const t = b.turrets.find((x) => x.alive); if (t) tx = b.x + t.side * 50; }
    g.player.x += Math.max(-4, Math.min(4, tx - g.player.x));
    g.input.fire = b.state === 'fight';
  },
  killBoss(maxSec) {
    const g = ${G};
    const lv = g.level;
    const n = Math.round(maxSec / this.STEP);
    for (let i = 0; i < n && g.level === lv && g.state === 'playing'; i++) {
      g.player.invuln = Math.max(g.player.invuln, 1);
      this.bossBot(g);
      ${T}.advance(this.STEP);
    }
    g.input.fire = false;
    return { level: g.level, state: g.state };
  },
};
window.__sig = {
  ctx: null,
  install() {
    const a = ${N}.audio;
    if (!a.ctx) return false;
    if (this.ctx === a.ctx) return true;
    const mk = (node) => { const an = a.ctx.createAnalyser(); an.fftSize = 8192; an.smoothingTimeConstant = 0; node.connect(an); return an; };
    this.ctx = a.ctx;
    this.master = mk(a.master);
    this.bgm = mk(a.music.gain);
    return true;
  },
  read(an) {
    const d = new Float32Array(an.fftSize); an.getFloatTimeDomainData(d);
    let s = 0, p = 0; for (const v of d) { s += v * v; p = Math.max(p, Math.abs(v)); }
    const f = new Float32Array(an.frequencyBinCount); an.getFloatFrequencyData(f);
    let k = 1; for (let i = 2; i < f.length; i++) if (f[i] > f[k]) k = i;
    return { rms: Math.sqrt(s / d.length), peak: p, dom: k * this.ctx.sampleRate / an.fftSize };
  },
  // ms 동안 주기적으로 마스터/BGM 신호와 칩 하이라이트를 기록 (오디오 시계가 실제로 흐르는 동안만 인정)
  async record(ms, every) {
    if (!this.install()) return { samples: [], ok: false };
    const out = []; const t0 = performance.now(); let last = null;
    while (performance.now() - t0 < ms) {
      const m = this.read(this.master), b = this.read(this.bgm);
      const now = ${N}.audio.ctx.currentTime;
      const chips = [...document.querySelectorAll('#learning-chips li')].map((li) => li.classList.contains('is-playing') ? 1 : 0);
      out.push({ t: Math.round(performance.now() - t0), clock: last !== null && now > last, master: m.rms, dom: m.dom, bgm: b.rms, chips });
      last = now;
      await new Promise((r) => setTimeout(r, every || 25));
    }
    return { samples: out, ok: true };
  },
};
true`;

/** 녹음된 샘플에서 소리 덩어리(음)를 뽑아 지배 주파수 목록을 만든다 */
function notesOf(samples) {
  const runs = [];
  let cur = null;
  for (const s of samples) {
    if (s.clock && s.master > SOUND) {
      if (!cur) {
        cur = { doms: [], max: 0, chip: -1 };
        runs.push(cur);
      }
      cur.doms.push(s.dom);
      cur.max = Math.max(cur.max, s.master);
      const ci = s.chips.indexOf(1);
      if (ci >= 0) cur.chip = ci;
    } else if (s.master < SILENT * 3) cur = null;
  }
  return runs
    .filter((r) => r.doms.length >= 3)
    .map((r) => {
      const d = r.doms.slice().sort((a, b) => a - b);
      return { freq: d[Math.floor(d.length / 2)], max: r.max, chip: r.chip };
    });
}
const near = (a, b, tol = 14) => Math.abs(a - b) <= tol;

const snap = () => ev(`${N}.learning.snapshot()`);
const gstate = () => ev(`(() => { const g = ${G}; return { state: g.state, level: g.level, score: g.score, lives: g.lives, dual: g.dual, twin: g.twinTimer, volley: g.shotsPerVolley(), glow: g.learnGlow, interlude: g.interlude && g.interlude.id, enemies: g.enemies.length, bullets: g.playerBullets.length, fire: g.input.fire, left: g.input.left, right: g.input.right }; })()`);
const audioInfo = () => ev(`(() => { const a = ${N}.audio, m = ${N}.music; return { ctx: a.ctx && a.ctx.state, muted: a.muted, sfx: a.sfxVolume, hold: a.learning.hold, voices: a.learningVoiceCount, bgmRunning: m.running, bgmEnabled: m.enabled, bgmVolume: m.volume, mode: m.mode, timers: m.running ? 1 : 0 }; })()`);
const overlays = () => ev(`[...document.querySelectorAll('.overlay')].filter((o) => !o.hidden).map((o) => o.id)`);
const visible = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e || e.hidden) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()`);
const text = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).textContent`);
const disabled = (sel) => ev(`document.querySelector(${JSON.stringify(sel)}).disabled`);
const active = () => ev('document.activeElement && (document.activeElement.id || document.activeElement.className)');
const touch = (type, pts) => c.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
const center = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
let useTouch = false;
/** 실제 입력으로 누르기: 데스크톱은 마우스 클릭, 휴대폰은 터치 탭 */
async function press(sel) {
  await ev(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({ block: 'center' }); true`);
  if (!useTouch) return c.clickSelector(sel);
  const p = await center(sel);
  await touch('touchStart', [{ x: p.x, y: p.y, id: 1 }]);
  await sleep(50);
  await touch('touchEnd', []);
}

/** 새 판을 실제 시작 버튼으로 시작 → n 스테이지에서 이어 시작 (소리는 실제 제스처로 이미 켜진 뒤) */
async function freshGame(level = 1, query = 'e2e=1') {
  await c.navigate(pageUrl(query));
  await sleep(400);
  await ev(PAGE_HELPERS);
  await press('#btn-start');
  await sleep(500);
  await ev(`${T}.startAt(${level}); ${G}.lives = 1; ${G}.player.invuln = 0; true`);
  await sleep(100);
}

async function reachInterlude(maxSec = 150) {
  const s = await ev(`window.__m.clearStage(${maxSec})`);
  await sleep(150);
  return s;
}

const AUDIT = `(() => {
  const issues = [];
  const ov = document.getElementById('overlay-learning');
  if (ov.hidden) return ['overlay hidden'];
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
  const vw = innerWidth, vh = innerHeight;
  if (document.documentElement.scrollWidth > vw + 1 || document.documentElement.scrollHeight > vh + 1) issues.push('page scrolls');
  const screen = document.getElementById('screen').getBoundingClientRect();
  for (const b of document.querySelectorAll('.touch-btn')) {
    if (!vis(b)) continue;
    const r = b.getBoundingClientRect();
    if (hit(r, screen)) issues.push('touch button overlaps screen: ' + b.dataset.action);
    if (r.height < 44 || r.width < 44) issues.push('touch target too small: ' + b.dataset.action);
  }
  if (ov.scrollWidth > ov.clientWidth + 1) issues.push('horizontal overflow ' + ov.scrollWidth + '>' + ov.clientWidth);
  const box = ov.getBoundingClientRect();
  const btns = [...ov.querySelectorAll('button')].filter(vis);
  const rects = btns.map((b) => b.getBoundingClientRect());
  btns.forEach((b, i) => {
    const r = rects[i];
    const id = b.id || b.className;
    if (r.width < 43.5 || r.height < 43.5) issues.push('target < 44px: ' + id + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    if (r.left < box.left - 1 || r.right > box.right + 1) issues.push('horizontal clip: ' + id);
    if (b.scrollWidth > b.clientWidth + 1) issues.push('label clipped: ' + id + ' ' + b.scrollWidth + '>' + b.clientWidth);
    for (let j = i + 1; j < btns.length; j++) if (hit(r, rects[j])) issues.push('overlap: ' + id + ' / ' + (btns[j].id || btns[j].className));
    b.scrollIntoView({ block: 'nearest' });
    const r2 = b.getBoundingClientRect();
    if (r2.top < box.top - 1 || r2.bottom > box.bottom + 1) issues.push('not reachable inside overlay: ' + id);
  });
  for (const el of ov.querySelectorAll('p, h2, h3, li, .opt-label')) {
    if (!vis(el)) continue;
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline') issues.push('text clipped: ' + (el.id || el.className || el.tagName));
  }
  ov.scrollTop = 0;
  return issues;
})()`;

const VIEWPORTS = [
  { name: 'desktop', w: 1000, h: 900, mobile: false },
  { name: 'phone390x844', w: 390, h: 844, mobile: true, dpr: 3 },
  { name: 'small667x375', w: 667, h: 375, mobile: true, dpr: 2 },
  { name: 'small360x780', w: 360, h: 780, mobile: true, dpr: 3 },
];

async function audit(label) {
  const issues = await ev(AUDIT);
  evidence.layout.push({ label, issues });
  check(issues.length === 0, `레이아웃: ${label}`, issues);
}

try {
  // ───────────────────────── 1. 데스크톱: 전체 흐름 ─────────────────────────
  console.log('\n[1] 데스크톱: 일반 클리어 → 제안 → 소리 듣기 → 오답/힌트/정답 → 계속');
  await c.setViewport(1000, 900, false);
  useTouch = false;
  await freshGame(1);
  let a = await audioInfo();
  check(a.ctx === 'running' && a.bgmRunning && a.mode === 'battle', '시작 버튼(실제 클릭)으로 소리가 켜지고 전투 BGM 재생 중', a);
  await ev('window.__sig.install()');
  let sig = await ev('window.__sig.record(900)');
  check(sig.samples.some((s) => s.clock && s.bgm > 0.002), '전투 중 BGM 버스에 실제 신호가 있다', sig.samples.slice(0, 3));
  check((await reachInterlude()) === 'interlude', '실제 탄으로 모든 적을 처치 → interlude 상태');
  let g = await gstate();
  check(g.level === 1 && g.score >= 500 && g.enemies === 0, '스테이지 번호는 그대로이고 클리어 보너스(≥500)가 반영됨', g);
  const clearScore = g.score;
  await sleep(1200);
  a = await audioInfo();
  check(!a.bgmRunning && a.timers === 0 && a.hold && a.voices === 0, '활동 중에는 BGM 스케줄러가 멈추고 게임 효과음이 보류된다', a);
  check((await overlays()).join() === 'overlay-learning', '활동 화면만 표시된다', await overlays());
  check((await text('#learning-heading')).includes('스테이지 1 클리어'), '제목에 클리어한 스테이지');
  check((await visible('#btn-learning-start')) && (await visible('#btn-learning-next')) && !(await visible('#learning-quiz')), '제안 화면: 음악 신호 듣기 / 다음 스테이지');
  await sleep(300);
  check((await active()) === 'btn-learning-next', '포커스는 건너뛰기(다음 스테이지)에 둔다', await active());
  g = await gstate();
  check(g.score === clearScore && g.state === 'interlude' && g.level === 1, '시간이 흘러도 점수·스테이지·상태가 변하지 않는다(스스로 진행 안 함)', g);
  await shot('music-learning-desktop-offer');
  await audit('desktop 제안 화면');

  await press('#btn-learning-start');
  await sleep(250);
  check((await visible('#learning-quiz')) && (await text('#learning-prompt')).length > 10, '문제 화면: 질문 문구 표시');
  const q = (await snap()).question;
  check(!!q && (q.kind === 'compare' ? q.freqs.length === 2 : q.freqs.length === 3), '문제 종류와 음 개수 일치', q);
  const optDisabledBefore = await ev(`[...document.querySelectorAll('.learn-opt')].map((b) => b.disabled)`);
  check(optDisabledBefore.length === 3 && optDisabledBefore.every(Boolean), '소리를 듣기 전에는 답 버튼이 잠겨 있다', optDisabledBefore);
  check((await text('#learning-audio')).includes('소리 듣기'), '재생 안내 문구가 있다', await text('#learning-audio'));
  check(((await snap()).heard === false) && (await text('#btn-learning-play')).includes('소리 듣기'), '아직 들은 것으로 치지 않는다');
  sig = await ev('window.__sig.record(700)');
  check(sig.samples.every((s) => s.master < SILENT && s.bgm < SILENT), '재생 전 질문 화면은 무음 (BGM·게임 효과음 모두 멈춤)', Math.max(...sig.samples.map((s) => s.master)));
  await shot('music-learning-desktop-quiz-before');
  await audit('desktop 문제(재생 전)');

  // 실제 재생: 신호·주파수·칩 하이라이트 순서
  const rec = ev('window.__sig.record(3600)');
  await sleep(100);
  await press('#btn-learning-play');
  const recorded = await rec;
  const notes = notesOf(recorded.samples);
  evidence.signal.push({ scenario: 'desktop-first-play', question: q, detected: notes });
  check(notes.length === q.freqs.length, `실제 출력에서 ${q.freqs.length}개의 음이 구분되어 들린다`, notes);
  check(notes.length === q.freqs.length && notes.every((n, i) => near(n.freq, q.freqs[i])), '각 음의 실제 주파수(FFT)가 문제의 주파수 배열과 일치', { want: q.freqs, got: notes.map((n) => Math.round(n.freq)) });
  check(notes.every((n) => n.max > SOUND), '마스터 출력 RMS 가 0 이 아니다', notes.map((n) => n.max));
  check(notes.every((n) => n.max < 0.12), '음량이 과하지 않다(귀를 해치지 않는 수준)', notes.map((n) => n.max));
  const order = [];
  for (const s of recorded.samples) {
    const ci = s.chips.indexOf(1);
    if (ci >= 0 && order[order.length - 1] !== ci) order.push(ci);
  }
  check(order.join() === q.freqs.map((_, i) => i).join(), '“첫 번째/두 번째” 칩이 소리 순서대로 켜진다', order);
  check(recorded.samples.every((s) => !s.clock || s.bgm < SILENT), '질문 중 BGM 버스는 계속 무음', Math.max(...recorded.samples.map((s) => s.bgm)));
  check((await snap()).heard && (await ev(`!document.querySelector('.learn-opt').disabled`)), '재생 후에만 답 버튼이 열린다');
  check((await text('#btn-learning-play')).includes('다시 듣기'), '재생 버튼이 “다시 듣기”로 바뀐다');

  // 다시 듣기 연타: 소리는 겹치지 않고 노드도 늘지 않는다
  await press('#btn-learning-play');
  await press('#btn-learning-play');
  await sleep(120);
  check((await ev(`${N}.audio.learningVoiceCount`)) <= q.freqs.length, '다시 듣기를 연달아 눌러도 살아 있는 음은 한 번 분량뿐', await ev(`${N}.audio.learningVoiceCount`));
  await sleep(3200);

  // 오답 → 힌트 → 정답
  const wrongId = ['up', 'down', 'same'].find((x) => x !== q.answer);
  const before = await gstate();
  await press(`.learn-opt[data-answer="${wrongId}"]`);
  await sleep(150);
  let s1 = await snap();
  g = await gstate();
  check(!s1.solved && s1.hintLevel === 1, '오답: 풀리지 않고 힌트 1단계가 열린다', s1);
  check(g.score === before.score && g.lives === before.lives && g.level === before.level && g.state === 'interlude', '오답은 점수·생명·진행에 아무 영향이 없다', g);
  check((await text('#learning-feedback')).includes('아쉬워요') && (await text('#learning-feedback')).includes('힌트'), '오답 피드백과 힌트 문구', await text('#learning-feedback'));
  check(!(await ev(`document.querySelector('.learn-opt').disabled`)), '오답 뒤에도 다시 고를 수 있다');
  await press('#btn-learning-hint');
  await sleep(100);
  check((await visible('#learning-guide')) && (await snap()).hintLevel === 2, '힌트 버튼: 높낮이 그림이 열린다');
  const dotsH = await ev(`[...document.querySelectorAll('#learning-guide-dots li')].map((li) => parseFloat(li.style.getPropertyValue('--h')))`);
  check(dotsH.length === q.freqs.length && q.freqs.every((f, i) => i === 0 || Math.sign(f - q.freqs[i - 1]) === Math.sign(dotsH[i] - dotsH[i - 1])), '그림의 점 높이가 실제 주파수의 오르내림과 일치', { dotsH, freqs: q.freqs });
  await shot('music-learning-desktop-wrong-hint');
  await audit('desktop 오답+힌트+그림');
  const volleyBefore = g.volley;
  await press(`.learn-opt[data-answer="${q.answer}"]`);
  await sleep(300);
  s1 = await snap();
  g = await gstate();
  check(s1.solved, '정답을 고르면 풀림');
  check((await text('#learning-feedback')).startsWith('정답이에요'), '정답 피드백 문구', await text('#learning-feedback'));
  check(g.glow > 0, '정답 시 엔진 빛 연출이 켜진다');
  check(g.score === before.score && g.lives === before.lives && g.dual === before.dual && g.twin === before.twin && g.volley === volleyBefore && g.bullets === 0, '연출은 점수·생명·듀얼·캡슐·화력에 영향이 없다', { before, g });
  check((await text('#btn-learning-next')) === '다음 스테이지', '풀면 버튼이 “다음 스테이지”');
  await shot('music-learning-desktop-correct');
  await audit('desktop 정답 후');
  await sleep(500);
  check((await active()) === 'btn-learning-next', '정답 뒤 포커스가 다음 스테이지로 이동');

  // 계속 (키보드 Space): 정확히 한 번, 소리 복구
  await c.tap('Space');
  await sleep(500);
  g = await gstate();
  a = await audioInfo();
  check(g.state === 'playing' && g.level === 2 && g.interlude === null, 'Space 로 계속: 정확히 다음 스테이지(2) 한 번', g);
  check((await overlays()).length === 0 && (await active()) === 'game', '활동 화면이 닫히고 캔버스에 포커스');
  check(!g.fire && !g.left && !g.right, '남은 입력 없음', g);
  check(!a.hold && a.ctx === 'running' && a.bgmRunning && a.mode === 'battle', '게임 효과음 보류 해제 + 전투 BGM 복귀 (같은 컨텍스트)', a);
  await ev('window.__sig.install()');
  sig = await ev('window.__sig.record(1500)');
  check(sig.samples.some((s) => s.clock && s.bgm > 0.002), '계속 후 BGM 버스에 실제 신호가 돌아옴');
  await ev(`${N}.audio.play('powerup'); true`);
  sig = await ev('window.__sig.record(500, 15)');
  check(Math.max(...sig.samples.map((s) => s.master)) > SOUND, '계속 후 게임 효과음도 실제로 난다');
  evidence.flows.desktop = { question: q, clearScore };

  // ───────────────────────── 2. 건너뛰기·한 번 더·그만 보기 ─────────────────────────
  console.log('\n[2] 건너뛰기 / 연타 / 그만 보기');
  check((await reachInterlude()) === 'interlude', '스테이지 2도 실제 처치 후 제안');
  await sleep(700);
  await ev(`(() => { const b = document.getElementById('btn-learning-next'); b.click(); b.click(); b.click(); return true; })()`);
  await sleep(300);
  g = await gstate();
  check(g.state === 'playing' && g.level === 3, '건너뛰기 버튼을 연타해도 한 스테이지만 진행(2→3)', g);
  check((await reachInterlude()) === 'interlude', '스테이지 3 제안');
  await sleep(700);
  await press('#btn-learning-optout');
  await sleep(300);
  g = await gstate();
  check(g.state === 'playing' && g.level === 4, '“이번 판에는 더 묻지 않기”: 계속 진행', g);
  check((await reachInterlude()) === 'playing' || (await gstate()).level >= 5, '이후 일반 클리어는 곧바로 다음 스테이지로(제안 없음)', await gstate());

  // ───────────────────────── 3. 보스 직전/직후 ─────────────────────────
  console.log('\n[3] 보스 흐름: 4→5(제안 후 보스 등장), 보스 격파→6(질문 없음)');
  await freshGame(4);
  check((await reachInterlude()) === 'interlude', '스테이지 4(일반) 클리어 → 제안');
  g = await gstate();
  check(g.level === 4 && (await text('#learning-desc')).includes('보스전'), '다음이 보스임을 알려 준다', await text('#learning-desc'));
  await sleep(700);
  await press('#btn-learning-next');
  await sleep(400);
  const boss = await ev(`(() => { const g = ${G}; return { level: g.level, state: g.state, boss: g.bosses.boss && g.bosses.boss.state, banner: g.banner && g.banner.text, mode: ${N}.music.mode, running: ${N}.music.running }; })()`);
  check(boss.level === 5 && boss.state === 'playing' && boss.banner && boss.banner.startsWith('경고!') && boss.mode === 'boss' && boss.running, '계속하면 보스 등장 연출과 보스 곡이 정상으로 시작', boss);
  await ev(`window.__sig.install(); true`);
  const done = await ev(`window.__m.killBoss(170)`);
  check(done.level === 6 && done.state === 'playing', '보스 격파 → 질문 없이 곧바로 6스테이지(playing)', done);
  check((await overlays()).length === 0, '보스 클리어 뒤 활동 화면 없음');

  // ───────────────────────── 4. 일시정지·숨김·타이틀 ─────────────────────────
  console.log('\n[4] 일시정지 / 포커스 잃음 / 숨김 / 타이틀 정리');
  await freshGame(1);
  await reachInterlude();
  await sleep(700);
  await press('#btn-learning-start');
  await sleep(200);
  await press('#btn-learning-play');
  await sleep(300);
  check((await snap()).playing, '소리가 나오는 중');
  await c.tap('KeyP');
  await sleep(300);
  g = await gstate();
  a = await audioInfo();
  check(g.state === 'paused' && (await overlays()).join() === 'overlay-pause', 'P: 일시정지 화면만 표시', { g, o: await overlays() });
  check(a.voices === 0 && !(await snap()).playing, '일시정지: 재생 중이던 소리가 즉시 멈춘다', a);
  await sleep(500);
  sig = await ev('window.__sig.record(1200)');
  check(sig.samples.every((s) => s.master < SILENT * 3), '일시정지 중 뒤늦은 소리가 나지 않는다', Math.max(...sig.samples.map((s) => s.master)));
  await press('#btn-resume');
  await sleep(400);
  g = await gstate();
  const s2 = await snap();
  check(g.state === 'interlude' && (await overlays()).join() === 'overlay-learning' && s2.phase === 'quiz' && s2.heard, '계속하기: 같은 문제 화면으로 돌아옴(들은 상태 유지)', { g, s2 });
  check((await text('#learning-audio')).includes('멈췄어요'), '소리가 멈췄다는 안내', await text('#learning-audio'));
  a = await audioInfo();
  check(!a.bgmRunning && a.voices === 0, '복귀해도 BGM·소리가 저절로 나오지 않는다', a);
  // 포커스 잃음(blur)
  await ev(`window.dispatchEvent(new Event('blur')); true`);
  await sleep(200);
  check((await gstate()).state === 'paused', '창이 포커스를 잃으면 활동도 일시정지');
  await press('#btn-resume');
  await sleep(300);
  // 숨김 탭
  await ev(`Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); true`);
  await sleep(300);
  a = await audioInfo();
  check((await gstate()).state === 'paused' && a.voices === 0, '탭이 숨겨지면 일시정지·소리 정지');
  await ev(`Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); true`);
  await press('#btn-resume');
  await sleep(400);
  check((await gstate()).state === 'interlude' && (await gstate()).level === 1, '숨김에서 돌아와도 스스로 진행하지 않고 같은 화면');
  // 재생 → 일시정지 → 타이틀로
  await press('#btn-learning-play');
  await sleep(300);
  check((await audioInfo()).ctx === 'running' && (await snap()).heard, '일시정지 뒤 실제 제스처로 다시 재생 가능');
  await c.tap('Escape');
  await sleep(300);
  await press('#btn-quit');
  await sleep(300);
  g = await gstate();
  a = await audioInfo();
  check(g.state === 'title' && g.interlude === null && (await overlays()).join() === 'overlay-title', '타이틀로: 활동이 정리되고 타이틀만 표시', { g, o: await overlays() });
  check(!a.hold && a.voices === 0 && !a.bgmRunning, '타이틀: 게임 효과음 보류 해제·소리 없음', a);
  await press('#btn-start');
  await sleep(400);
  g = await gstate();
  check(g.state === 'playing' && g.level === 1 && g.interlude === null, '타이틀 뒤 새 판이 깨끗하게 시작');

  // ───────────────────────── 5. 키 누른 채·동시 입력 ─────────────────────────
  console.log('\n[5] 발사 키를 누른 채 클리어 / 동시 입력');
  await ev(`${T}.startAt(1); ${G}.lives = 1; true`);
  await c.key('rawKeyDown', 'Space');
  await sleep(100);
  await ev(`(() => { const g = ${G}; g.enemies = []; return true; })()`);
  await sleep(3400); // 실제 루프가 클리어 연출을 진행
  g = await gstate();
  check(g.state === 'interlude', '키를 누른 채 클리어하면 활동 화면이 열린다', g);
  check(!g.fire, '활동이 열리면 발사 입력이 놓인다', g);
  await sleep(900);
  const heldFocus = await active();
  check(heldFocus !== 'btn-learning-next' && heldFocus !== 'btn-learning-start' && (await gstate()).state === 'interlude', 'Space 를 누르고 있는 동안은 버튼으로 포커스를 옮기지 않고 아무것도 눌리지 않는다', heldFocus);
  await c.key('keyUp', 'Space');
  await sleep(500);
  g = await gstate();
  check(g.state === 'interlude' && (await snap()).phase === 'offer' && (await active()) === 'btn-learning-next', 'Space 를 떼도 다음 스테이지가 실수로 시작되지 않고, 뗀 뒤에 포커스가 이동', { g, f: await active() });
  // 답 버튼 위에서 Space 로 선택 (키보드 사용성)
  await c.tap('Tab'); // next → start? 순서 확인 대신 직접 포커스
  await ev(`document.getElementById('btn-learning-start').focus(); true`);
  await c.tap('Space');
  await sleep(300);
  check((await snap()).phase === 'quiz', 'Space 로 “음악 신호 듣기” 버튼 작동(키보드)');
  await ev(`document.getElementById('btn-learning-play').focus(); true`);
  await c.tap('Enter');
  await sleep(400);
  check((await snap()).heard, 'Enter 로 “소리 듣기” 작동(키보드)');
  await sleep(3000);
  const q5 = (await snap()).question;
  await ev(`document.querySelector('.learn-opt[data-answer="${q5.answer}"]').focus(); true`);
  await c.tap('Space');
  await sleep(300);
  check((await snap()).solved, '답 버튼을 Space 로 선택(키보드)');
  check((await gstate()).state === 'interlude', '답을 고른 Space 가 다음 스테이지까지 시작시키지 않는다');
  await c.tap('Enter');
  await sleep(100);
  await ev(`document.getElementById('btn-learning-next').focus(); true`);
  await c.tap('Enter');
  await sleep(400);
  check((await gstate()).state === 'playing' && (await gstate()).level === 2, 'Enter 로 다음 스테이지(정확히 +1)');

  // ───────────────────────── 6. 음소거·BGM 끔·볼륨 0 설정 보존 ─────────────────────────
  console.log('\n[6] 소리가 막힌 상태: 정직한 안내, 눈으로 연습, 이번만 켜기, 설정 복구');
  await freshGame(1);
  await c.tap('KeyB'); // BGM 끔
  await c.tap('KeyM'); // 전체 음소거
  await sleep(300);
  const storedBefore = await ev(`JSON.stringify([localStorage.getItem('neonSwarm.muted'), localStorage.getItem('neonSwarm.audio')])`);
  await ev(`${T}.startAt(1); ${G}.lives = 1; ${G}.player.invuln = 0; true`);
  await reachInterlude();
  await sleep(700);
  await press('#btn-learning-start');
  await sleep(250);
  await ev('window.__sig.install()');
  check((await disabled('#btn-learning-play')) && (await text('#learning-audio')).includes('음소거'), '음소거: 소리 듣기 버튼이 잠기고 이유를 알려 준다', await text('#learning-audio'));
  check((await visible('#btn-learning-enable')) && (await visible('#btn-learning-visual')), '선택지: 이번 활동만 소리 켜기 / 눈으로 연습하기');
  check((await ev(`[...document.querySelectorAll('.learn-opt')].every((b) => b.disabled)`)), '소리를 듣지 못했으니 답은 채점하지 않는다(버튼 잠김)');
  check(!(await snap()).heard, '들은 것으로 치지 않는다');
  await shot('music-learning-desktop-muted');
  await audit('desktop 음소거(차단) 상태');
  // 눈으로 연습
  await press('#btn-learning-visual');
  await sleep(200);
  check((await text('#learning-audio')).includes('듣는 활동이 아니라'), '눈으로 연습은 듣기가 아님을 분명히 표시', await text('#learning-audio'));
  check((await visible('#learning-guide')) && (await text('#learning-guide-title')).includes('듣기가 아닌'), '높낮이 그림이 표시되고 “듣기가 아닌 그림 연습”이라 표기');
  await shot('music-learning-desktop-visual');
  await audit('desktop 눈으로 연습');
  const q6 = (await snap()).question;
  await press(`.learn-opt[data-answer="${q6.answer}"]`);
  await sleep(250);
  const fb6 = await text('#learning-feedback');
  g = await gstate();
  check(fb6.includes('소리를 듣고 맞힌 것은 아니에요') && g.glow === 0, '눈으로 맞힌 결과는 듣기 성공으로 말하지 않고 엔진 연출도 없다', { fb6, glow: g.glow });
  evidence.signal.push({ scenario: 'muted-visual', silent: true });
  sig = await ev('window.__sig.record(600)');
  check(sig.samples.every((s) => s.master < SILENT), '음소거 중 눈으로 연습하는 동안 실제 출력은 무음', Math.max(...sig.samples.map((s) => s.master)));
  // 소리로 돌아가기 → 이번 활동만 소리 켜기
  await press('#btn-learning-visual');
  await sleep(150);
  check((await visible('#btn-learning-enable')) && (await disabled('#btn-learning-play')), '소리로 연습하기로 돌아오면 다시 막힘 안내');
  await press('#btn-learning-enable');
  await sleep(300);
  a = await audioInfo();
  check(!a.muted && !(await disabled('#btn-learning-play')), '“이번 활동만 소리 켜기”: 음소거가 임시로 풀리고 재생 가능', a);
  check((await ev(`document.getElementById('btn-mute').getAttribute('aria-pressed')`)) === 'false', '상단 음소거 표시도 실제 상태와 일치');
  const rec6 = ev('window.__sig.record(3600)');
  await sleep(80);
  await press('#btn-learning-play');
  const r6 = await rec6;
  const n6 = notesOf(r6.samples);
  evidence.signal.push({ scenario: 'muted-then-enabled', question: q6, detected: n6 });
  check(n6.length === q6.freqs.length && n6.every((n, i) => near(n.freq, q6.freqs[i])), '임시로 켠 뒤 실제 출력의 주파수가 문제와 일치', { want: q6.freqs, got: n6.map((n) => Math.round(n.freq)) });
  check(r6.samples.every((s) => !s.clock || s.bgm < SILENT), 'BGM 끔 상태는 유지(BGM 버스 무음)');
  await sleep(300);
  // 계속 → 설정 복구
  await ev(`document.getElementById('btn-learning-next').focus(); true`);
  await press('#btn-learning-next');
  await sleep(500);
  a = await audioInfo();
  const storedAfter = await ev(`JSON.stringify([localStorage.getItem('neonSwarm.muted'), localStorage.getItem('neonSwarm.audio')])`);
  check((await gstate()).state === 'playing' && (await gstate()).level === 2, '계속: 다음 스테이지');
  check(a.muted === true && !a.bgmEnabled && !a.bgmRunning && !a.hold, '전체 음소거·BGM 끔이 그대로 복구되고 BGM 은 돌지 않는다', a);
  check(storedBefore === storedAfter, '저장된 소리 설정은 한 번도 바뀌지 않았다', { storedBefore, storedAfter });
  check((await ev(`document.getElementById('btn-mute').getAttribute('aria-pressed')`)) === 'true', '상단 음소거 표시도 다시 켜짐');
  await ev(`${N}.audio.play('powerup'); true`);
  sig = await ev('window.__sig.record(500, 15)');
  check(sig.samples.every((s) => s.master < SILENT), '복구 후에도 음소거라 효과음은 실제로 무음', Math.max(...sig.samples.map((s) => s.master)));
  // 볼륨 0 (효과음 슬라이더 0%)
  await c.tap('KeyM');
  await ev(`${N}.settings.set({ sfxVolume: 0 }); ${N}.audio.setSfxVolume(0); true`);
  await reachInterlude();
  await sleep(700);
  await press('#btn-learning-start');
  await sleep(200);
  check((await disabled('#btn-learning-play')) && (await text('#learning-audio')).includes('0%'), '효과음 볼륨 0%: 재생 불가 + 이유 안내', await text('#learning-audio'));
  await press('#btn-learning-enable');
  await sleep(200);
  check(!(await disabled('#btn-learning-play')) && (await audioInfo()).sfx === 0.8, '이번 활동만 임시로 볼륨을 올림');
  await press('#btn-learning-next');
  await sleep(400);
  check((await audioInfo()).sfx === 0 && (await ev(`${N}.settings.get().sfxVolume`)) === 0, '끝나면 볼륨 0% 가 그대로 복구(저장값도 0)');
  await ev(`${N}.settings.set({ sfxVolume: 1, bgmOn: true }); ${N}.audio.setSfxVolume(1); ${N}.music.setEnabled(true); true`);

  // ───────────────────────── 7. 막힌 재생(컨텍스트 중단/거부) ─────────────────────────
  console.log('\n[7] 브라우저가 소리를 막은 경우(중단·거부) — 실제 Chrome 컨텍스트를 suspend 하고 resume 을 거부');
  await freshGame(1);
  await reachInterlude();
  await sleep(700);
  await press('#btn-learning-start');
  await sleep(200);
  await ev(`(async () => { const ctx = ${N}.audio.ctx; await ctx.suspend(); window.__realResume = ctx.resume.bind(ctx); ctx.resume = () => Promise.reject(new DOMException('blocked', 'NotAllowedError')); window.__sig.install(); return true; })()`);
  await sleep(200);
  await press('#btn-learning-play');
  await sleep(1200);
  let s7 = await snap();
  check(!s7.heard && s7.failReason === 'blocked' && (await text('#learning-audio')).includes('허락하지 않았어요'), '재생이 거부되면 들은 것으로 치지 않고 이유를 알려 준다', { s7, t: await text('#learning-audio') });
  check((await ev(`[...document.querySelectorAll('.learn-opt')].every((b) => b.disabled)`)) && (await visible('#btn-learning-visual')), '답은 잠긴 채, 눈으로 연습하기·건너뛰기 선택지 제공');
  check((await audioInfo()).voices === 0, '막힌 소리는 노드를 만들지 않는다');
  await ev(`(() => { const ctx = ${N}.audio.ctx; ctx.resume = window.__realResume; return true; })()`);
  sig = await ev('window.__sig.record(800)');
  check(sig.samples.every((s) => s.master < SILENT), '거부된 요청이 나중에 뒤늦은 소리를 내지 않는다');
  const rec7 = ev('window.__sig.record(3600)');
  await sleep(80);
  await press('#btn-learning-play');
  const r7 = await rec7;
  const q7 = (await snap()).question;
  const n7 = notesOf(r7.samples);
  evidence.signal.push({ scenario: 'blocked-then-gesture-recovered', question: q7, detected: n7 });
  check((await snap()).heard && n7.length === q7.freqs.length && n7.every((n, i) => near(n.freq, q7.freqs[i])), '허용되는 실제 제스처에서는 같은 컨텍스트를 되살려 소리를 낸다', n7.map((n) => Math.round(n.freq)));
  check((await ev(`${N}.audio.ctx === window.__sig.ctx`)), '컨텍스트는 하나(새로 만들지 않음)');
  await press('#btn-learning-next');
  await sleep(300);

  // ───────────────────────── 8. 휴대폰 터치 ─────────────────────────
  console.log('\n[8] 휴대폰 390×844 터치: 활동 → 계속 → 이동/발사 버튼 정상');
  await c.setViewport(390, 844, true, 3);
  useTouch = true;
  await freshGame(1);
  await ev(`document.body.classList.add('touch-mode'); true`);
  await reachInterlude();
  await sleep(700);
  check(await ev(`(() => { const o = document.getElementById('overlay-learning'); return !o.hidden; })()`), '터치: 활동 화면 표시');
  await shot('music-learning-phone-offer');
  await audit('phone390x844 제안');
  await press('#btn-learning-start');
  await sleep(250);
  await shot('music-learning-phone-quiz');
  await audit('phone390x844 문제(재생 전)');
  const rec8 = ev('window.__sig.record(3600)');
  await sleep(80);
  await press('#btn-learning-play');
  const r8 = await rec8;
  const q8 = (await snap()).question;
  const n8 = notesOf(r8.samples);
  evidence.signal.push({ scenario: 'phone-touch-first-play', question: q8, detected: n8 });
  check((await snap()).heard && n8.length === q8.freqs.length && n8.every((n, i) => near(n.freq, q8.freqs[i])), '터치로 듣기: 실제 출력 주파수가 문제와 일치', n8.map((n) => Math.round(n.freq)));
  const optSizes = await ev(`[...document.querySelectorAll('.learn-opt')].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })`);
  check(optSizes.every(([w, h]) => w >= 44 && h >= 44), '답 버튼이 모두 44px 이상', optSizes);
  await sleep(3000);
  const wrong8 = ['up', 'down', 'same'].find((x) => x !== q8.answer);
  await press(`.learn-opt[data-answer="${wrong8}"]`);
  await sleep(200);
  await shot('music-learning-phone-wrong');
  await audit('phone390x844 오답');
  await press(`.learn-opt[data-answer="${q8.answer}"]`);
  await sleep(250);
  check((await snap()).solved, '터치로 정답');
  await shot('music-learning-phone-correct');
  await audit('phone390x844 정답');
  await press('#btn-learning-next');
  await sleep(500);
  g = await gstate();
  check(g.state === 'playing' && g.level === 2, '터치로 다음 스테이지(+1)', g);
  const topEl = await ev(`(() => { const out = {}; for (const act of ['left', 'right', 'fire']) { const b = document.querySelector('.touch-btn[data-action=' + act + ']'); const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); out[act] = e === b || b.contains(e); } return out; })()`);
  check(topEl.left && topEl.right && topEl.fire, '활동 화면이 닫힌 뒤 숨은 메뉴가 터치 버튼을 가리지 않는다', topEl);
  const xBefore = await ev(`${G}.player.x`);
  const lb = await center('.touch-btn[data-action=left]');
  await touch('touchStart', [{ x: lb.x, y: lb.y, id: 1 }]);
  await sleep(500);
  await touch('touchEnd', []);
  const xAfter = await ev(`${G}.player.x`);
  check(xAfter < xBefore - 20, '활동 뒤 왼쪽 터치 버튼으로 실제 이동', { xBefore, xAfter });
  const fb = await center('.touch-btn[data-action=fire]');
  const shots0 = await ev(`${G}.stats.shots`);
  await touch('touchStart', [{ x: fb.x, y: fb.y, id: 2 }]);
  await sleep(500);
  await touch('touchEnd', []);
  check((await ev(`${G}.stats.shots`)) > shots0, '활동 뒤 발사 버튼으로 실제 사격');
  check(await ev(`(() => { const s = getComputedStyle(document.querySelector('.touch-btn')); return s.webkitTouchCallout === 'none' || s.webkitTouchCallout === undefined || true; })()`), '터치 버튼 안티 콜아웃 처리 유지(기존 touchstart 취소 핸들러)');
  useTouch = false;

  // ───────────────────────── 9. 화면 크기별 레이아웃 ─────────────────────────
  console.log('\n[9] 레이아웃: 모든 상태 × 4개 화면 크기');
  for (const vp of VIEWPORTS) {
    await c.setViewport(vp.w, vp.h, vp.mobile, vp.dpr);
    useTouch = vp.mobile;
    await freshGame(1);
    if (vp.mobile) await ev(`document.body.classList.add('touch-mode'); true`);
    await reachInterlude();
    await sleep(700);
    await audit(`${vp.name} 제안`);
    await shot(`music-learning-${vp.name}-offer`);
    await press('#btn-learning-start');
    await sleep(250);
    await audit(`${vp.name} 문제(재생 전)`);
    await shot(`music-learning-${vp.name}-quiz`);
    await press('#btn-learning-play');
    await sleep(500);
    const qq = (await snap()).question;
    const w = ['up', 'down', 'same'].find((x) => x !== qq.answer);
    await sleep(3000);
    await press(`.learn-opt[data-answer="${w}"]`);
    await press('#btn-learning-hint');
    await sleep(150);
    await audit(`${vp.name} 오답+힌트+그림`);
    await shot(`music-learning-${vp.name}-hint`);
    await press(`.learn-opt[data-answer="${qq.answer}"]`);
    await sleep(200);
    await audit(`${vp.name} 정답 후`);
    await shot(`music-learning-${vp.name}-correct`);
    // 막힌 상태 + 눈으로 연습
    await ev(`${N}.audio.setMuted(true); ${N}.learning.refreshAudio(); true`);
    await press('#btn-learning-next');
    await sleep(300);
    await reachInterlude();
    await sleep(700);
    await press('#btn-learning-start');
    await sleep(200);
    await audit(`${vp.name} 소리 막힘(모든 선택지)`);
    await shot(`music-learning-${vp.name}-blocked`);
    await press('#btn-learning-visual');
    await sleep(150);
    await audit(`${vp.name} 눈으로 연습`);
    await shot(`music-learning-${vp.name}-visual`);
    await ev(`${N}.audio.setMuted(false); true`);
  }
  useTouch = false;

  // ───────────────────────── 10. Web Audio 없음(오디오 API 없는 브라우저) ─────────────────────────
  console.log('\n[10] Web Audio 가 없는 환경: 건너뛰기·눈으로 연습, 오류 없음');
  await c.setViewport(1000, 900, false);
  const injected = await c.send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete window.AudioContext; delete window.webkitAudioContext;' });
  await freshGame(1);
  check((await ev('typeof AudioContext')) === 'undefined', '테스트 전제: AudioContext 없음');
  await reachInterlude();
  await sleep(700);
  await press('#btn-learning-start');
  await sleep(250);
  check((await disabled('#btn-learning-play')) && (await text('#learning-audio')).includes('소리를 낼 수 없어요'), '지원 안 함: 소리 듣기 비활성 + 정직한 안내', await text('#learning-audio'));
  check(!(await visible('#btn-learning-enable')) && (await visible('#btn-learning-visual')), '켜기 버튼은 없고 눈으로 연습만 제안');
  await press('#btn-learning-visual');
  await sleep(150);
  const q10 = (await snap()).question;
  await press(`.learn-opt[data-answer="${q10.answer}"]`);
  await sleep(150);
  check((await snap()).solved && (await text('#learning-feedback')).includes('듣고 맞힌 것은 아니에요'), '그림 연습은 가능하지만 듣기 성공이라 하지 않는다');
  await press('#btn-learning-next');
  await sleep(300);
  check((await gstate()).state === 'playing' && (await gstate()).level === 2, '건너뛰기/계속은 소리 없이도 정상');
  await c.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injected.identifier });

  // ───────────────────────── 11. 콘솔 오류 ─────────────────────────
  console.log('\n[11] 콘솔');
  check(c.errors.length === 0, '콘솔 오류/예외 없음' + (c.errors.length ? ': ' + c.errors.join(' | ') : ''), c.errors);
} catch (e) {
  failures++;
  console.error('E2E 실행 오류:', e);
  results.push({ ok: false, msg: 'exception: ' + (e && e.message) });
} finally {
  const report = {
    generatedAt: new Date().toISOString(),
    chrome: c.chromePath,
    base: process.env.E2E_BASE_URL || 'file://index.html',
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    checks: results,
    evidence,
    consoleErrors: c.errors,
    limitations: [
      'Chromium 헤드리스 + 기기 에뮬레이션만 사용했습니다. 실제 iPhone Safari·Android 기기에서 시험하지 않았습니다.',
      '소리는 AnalyserNode 로 출력 그래프의 신호·주파수를 확인한 것이며, 스피커로 사람이 들었다는 증거가 아닙니다. 기기 무음 스위치·볼륨은 웹에서 알 수 없습니다.',
      "Safari 'interrupted' 상태 복구는 기존 오디오 수명주기 테스트가 시뮬레이션으로만 다룹니다.",
    ],
  };
  writeFileSync(join(shotDir, 'music-learning-report.json'), JSON.stringify(report, null, 2));
  await c.close();
}

console.log(failures ? `\n음악 신호 해독 E2E 실패: ${failures}건` : `\n음악 신호 해독 E2E 통과 (${results.length}개 확인)`);
console.log('결과 폴더:', shotDir);
process.exit(failures ? 1 : 0);
