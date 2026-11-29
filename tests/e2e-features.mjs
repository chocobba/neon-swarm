#!/usr/bin/env node
/*
 * 신규 기능(BGM·웹 캐리어/포획/구출·듀얼·보스 5/10/15) 실제 Chrome E2E.
 *
 *   node tests/e2e-features.mjs
 *   CHROME_PATH=/path/to/chrome node tests/e2e-features.mjs
 *
 * 주소에 ?e2e=1 을 붙이면 window.__neonSwarmTest(startAt/advance)가 열립니다. 이 API 는 실제 엔진 갱신 루프를
 * 돌릴 뿐, 포획·구출·보스 격파를 직접 선언하지 않습니다 (플레이어 위치 지정과 사격 입력만 외부에서 줍니다).
 * 결과: test-results/ 의 스크린샷(PNG)과 verification.json.
 * Chrome 이 없으면 실패(종료 코드 2)합니다. (E2E_ALLOW_SKIP=1 이면 건너뜀)
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { launch, pageUrl, sleep, root } from './chrome-harness.mjs';

const shotDir = process.env.SCREENSHOT_DIR || join(root, 'test-results');
mkdirSync(shotDir, { recursive: true });

const c = await launch({ shotDir });
if (!c) {
  console.log('Chrome/Chromium 을 찾지 못했습니다. (CHROME_PATH 지정 가능)');
  process.exit(process.env.E2E_ALLOW_SKIP === '1' ? 0 : 2);
}

let failures = 0;
const results = [];
const check = (cond, msg) => {
  results.push({ ok: !!cond, msg });
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failures++;
    console.log(`  ✗ ${msg}`);
  }
};
const ev = (e) => c.evaluate(e);
const G = 'window.__neonSwarm.game';
const T = 'window.__neonSwarmTest';
const shots = {};
const shot = async (name) => {
  shots[name] = (await c.screenshot(name)).replace(root + '/', '');
};

/** 페이지 안에서 실행되는 시나리오 도우미 (실제 엔진 루프 + 위치/사격 입력만 제공) */
const PAGE_HELPERS = `
window.__h = {
  STEP: 1 / 120,
  clear() { const g = ${G}; g.enemyBullets = g.enemyBullets.filter((b) => b.boss); g.diveTimer = 99; },
  // pred 가 참이 될 때까지 진행 (최대 sec 초). 성공 true
  until(pred, sec, each) {
    const n = Math.round(sec / this.STEP);
    for (let i = 0; i < n; i++) {
      if (pred()) return true;
      if (each) each();
      ${T}.advance(this.STEP);
    }
    return pred();
  },
  settle() { return this.until(() => !${G}.activeEnemiesEntering(), 25, () => this.clear()); },
  capture() {
    const g = ${G};
    return this.until(() => !!g.capture.captive, 80, () => {
      this.clear(); g.input.fire = false;
      const b = g.capture.beam;
      if (b && b.phase !== 'telegraph') g.player.x = b.x;
      else if (b) g.player.x = Math.max(30, Math.min(450, b.x < 240 ? b.x + 200 : b.x - 200));
    });
  },
  rescue() {
    const g = ${G};
    const ok = this.until(() => !g.capture.captive || g.capture.captive.phase === 'freed', 80, () => {
      this.clear(); g.player.invuln = Math.max(g.player.invuln, 0.5);
      const h = g.enemies.find((e) => e.holding && e.rescue && (e.state === 'diving' || e.state === 'returning'));
      if (h) { g.player.x = Math.max(30, Math.min(450, h.x)); g.input.fire = true; } else g.input.fire = false;
    });
    g.input.fire = false;
    return ok;
  },
  dock() { const g = ${G}; return this.until(() => !g.capture.captive, 15, () => this.clear()); },
  bossBot(g) {
    const b = g.bosses.boss; if (!b) return;
    let tx = b.x;
    if (b.type === 'ironMantis') { const t = b.turrets.find((x) => x.alive); if (t) tx = b.x + t.side * 50; }
    g.player.x += Math.max(-4, Math.min(4, tx - g.player.x));
    g.input.fire = b.state === 'fight';
  },
};
true`;

async function startAt(level, lives) {
  await ev(`${T}.startAt(${level}); ${G}.player.invuln = 0; ${lives ? `${G}.lives = ${lives};` : ''} true`);
}

async function gameInfo() {
  return ev(`(() => { const g = ${G}; return { state: g.state, level: g.level, lives: g.lives, dual: g.dual,
    captive: g.capture.captive && g.capture.captive.phase, beam: g.capture.beam && g.capture.beam.phase,
    boss: g.bosses.boss && { type: g.bosses.boss.type, state: g.bosses.boss.state, hp: g.bosses.totalHp(g.bosses.boss), max: g.bosses.boss.maxHp },
    score: g.score, enemies: g.enemies.length, captors: g.enemies.filter((e) => e.type === 'captor').length }; })()`);
}

const LAYOUT_AUDIT = `(() => {
  const issues = [];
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
  const ov = [...document.querySelectorAll('.overlay')].find((o) => !o.hidden);
  if (ov) {
    if (ov.scrollHeight > ov.clientHeight + 2) issues.push(ov.id + ' overflows (' + ov.scrollHeight + '>' + ov.clientHeight + ')');
    const box = ov.getBoundingClientRect();
    for (const el of ov.querySelectorAll('button, input, output, label, h2, span.setting-label')) {
      if (!vis(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.left < box.left - 1 || r.right > box.right + 1) issues.push(ov.id + ' horizontal clip: ' + (el.id || el.className));
      if (['BUTTON', 'INPUT'].includes(el.tagName) && (r.height < 43.5 || r.width < 43.5)) issues.push(ov.id + ' target < 44px: ' + (el.id || el.className) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    }
    // 겹침: 같은 설정 행 안의 컨트롤끼리
    const els = [...ov.querySelectorAll('button, input, output, .setting-label')].filter(vis);
    for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
      if (els[i].contains(els[j]) || els[j].contains(els[i])) continue;
      if (hit(els[i].getBoundingClientRect(), els[j].getBoundingClientRect())) issues.push(ov.id + ' overlap: ' + (els[i].id || els[i].className) + ' / ' + (els[j].id || els[j].className));
    }
  }
  return issues;
})()`;
const audit = async (label) => {
  const issues = await ev(LAYOUT_AUDIT);
  check(issues.length === 0, `레이아웃: ${label}` + (issues.length ? ' → ' + issues.join('; ') : ''));
};

const VIEWPORTS = [
  { name: 'desktop', w: 1000, h: 900, mobile: false, dpr: 1 },
  { name: 'mobile390x844', w: 390, h: 844, mobile: true, dpr: 2 },
  { name: 'landscape844x390', w: 844, h: 390, mobile: true, dpr: 2 },
  { name: 'small667x375', w: 667, h: 375, mobile: true, dpr: 2 },
];

const report = { generatedAt: new Date().toISOString(), browser: c.chromePath, viewports: {}, checks: [], screenshots: shots };

try {
  // ───────────── 1. 소리: 설정 UI · BGM 동작 · 독립 토글 · 스케줄러 중복 없음 ─────────────
  console.log('▶ 데스크톱: 소리 설정과 BGM');
  await c.setViewport(1000, 900, false, 1);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);
  await ev(`localStorage.clear(); true`);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);
  check((await ev(`${G}.state`)) === 'title', '타이틀로 시작');
  let ms = await ev('window.__neonSwarm.music.snapshot()');
  check(!ms.running && ms.timers === 0 && ms.stats.notes === 0, '타이틀에서는 사용자 입력 전 자동 재생 없음 (스케줄러 0개)');
  check((await ev('window.__neonSwarm.audio.ctx')) === null, '첫 제스처 전에는 AudioContext 도 만들지 않음');

  await c.clickSelector('#btn-settings-title');
  await sleep(150);
  check(await ev('!document.getElementById("overlay-settings").hidden && document.getElementById("overlay-title").hidden'), '소리 설정 열림(타이틀 가림)');
  check((await ev('document.activeElement.id')) === 'btn-bgm', '설정을 열면 첫 컨트롤에 포커스');
  check((await ev('document.getElementById("rng-bgm").value')) === '20', 'BGM 기본 볼륨 20% (슬라이더와 저장값 일치)');
  check((await ev('document.getElementById("btn-bgm").getAttribute("aria-checked")')) === 'true', 'BGM 기본 켜짐');
  await audit('데스크톱 소리 설정');
  await shot('settings-desktop');
  // 키보드로 슬라이더 조절 (화살표가 가로채이지 않음)
  await ev('document.getElementById("rng-bgm").focus(); true');
  await c.key('rawKeyDown', 'ArrowRight');
  await c.key('keyUp', 'ArrowRight');
  check((await ev('document.getElementById("rng-bgm").value')) === '25', '키보드(→)로 음악 볼륨 조절 20→25 (슬라이더가 키를 가로채지 않음)');
  check((await ev('window.__neonSwarm.settings.get().bgmVolume')) === 0.25, '볼륨이 설정 저장소에 반영');
  check((await ev('JSON.parse(localStorage.getItem("neonSwarm.audio")).bgmVolume')) === 0.25, '볼륨이 localStorage 에 저장');
  await ev('(() => { const r = document.getElementById("rng-sfx"); r.value = 60; r.dispatchEvent(new Event("input", { bubbles: true })); })()');
  check((await ev('window.__neonSwarm.audio.sfxVolume')) === 0.6, '효과음 볼륨은 BGM 과 별개로 변경');
  check((await ev('window.__neonSwarm.music.volume')) === 0.25, 'BGM 볼륨은 효과음 볼륨 변경에 영향 없음');
  await c.tap('Escape');
  await sleep(100);
  check(await ev('document.getElementById("overlay-settings").hidden && !document.getElementById("overlay-title").hidden'), 'Esc 로 설정 닫고 타이틀 복귀');
  check((await ev('document.activeElement.id')) === 'btn-settings-title', '닫으면 연 버튼으로 포커스 복귀');

  await c.clickSelector('#btn-start');
  await sleep(2500);
  check((await ev(`${G}.state`)) === 'playing', '시작 버튼(사용자 제스처)으로 플레이 시작');
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check(ms.running && ms.timers === 1 && ms.mode === 'battle' && ms.stats.notes > 10, `BGM 실제 재생 중 (모드 ${ms.mode}, 예약 음표 ${ms.stats.notes}, 스케줄러 ${ms.timers}개)`);
  check((await ev('window.__neonSwarm.audio.ctx.state')) === 'running', 'AudioContext 실행 중');
  // 실제 출력 신호 측정: BGM 게인에 분석기를 붙여 RMS 확인
  const sig = await ev(`(async () => { const a = window.__neonSwarm.audio, m = window.__neonSwarm.music;
    const an = a.ctx.createAnalyser(); an.fftSize = 2048; m.gain.connect(an);
    const buf = new Float32Array(an.fftSize); let peak = 0, sum = 0, n = 0;
    for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 60)); an.getFloatTimeDomainData(buf);
      for (const v of buf) { peak = Math.max(peak, Math.abs(v)); sum += v * v; n++; } }
    m.gain.disconnect(an); return { peak, rms: Math.sqrt(sum / n) }; })()`);
  check(sig.peak > 0.001 && sig.peak < 0.9, `BGM 게인 출력에 실제 신호 (peak ${sig.peak.toFixed(4)}, rms ${sig.rms.toFixed(4)})`);
  report.liveBgmSignal = sig;

  // 독립 토글: B(BGM) / M(전체 음소거)
  await c.tap('KeyB');
  await sleep(200);
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check(!ms.enabled && !ms.running && ms.timers === 0, 'B 키: BGM 끄면 스케줄러 정지');
  check((await ev('JSON.parse(localStorage.getItem("neonSwarm.audio")).bgmOn')) === false, 'BGM 꺼짐 설정 저장');
  check((await ev('localStorage.getItem("neonSwarm.muted")')) !== '1', '전체 음소거 설정과 독립');
  await c.tap('KeyB');
  await sleep(300);
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check(ms.enabled && ms.running && ms.timers === 1, 'B 키: 다시 켜면 스케줄러 1개로 재개 (중복 없음)');
  await c.tap('KeyM');
  await sleep(200);
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check(ms.globalMuted && !ms.running && ms.enabled, 'M 키: 전체 음소거 시 BGM 설정은 유지되며 스케줄러만 멈춤');
  await c.tap('KeyM');
  await sleep(300);
  check((await ev('window.__neonSwarm.music.snapshot()')).timers === 1, 'M 해제 후 스케줄러 1개');

  // 일시정지 / 숨김 / 블러
  await c.tap('KeyP');
  await sleep(250);
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check((await ev(`${G}.state`)) === 'paused' && ms.timers === 0 && ms.activeVoices <= 12, '일시정지: 스케줄러 정지·예약 음표 정리');
  await sleep(400);
  check((await ev('window.__neonSwarm.music.snapshot()')).activeVoices === 0, '일시정지 후 남는 보이스 0');
  // 일시정지 → 설정 → 토글 → 닫기 → 계속하기
  await c.clickSelector('#btn-settings-pause');
  await sleep(150);
  check(await ev('!document.getElementById("overlay-settings").hidden'), '일시정지 메뉴에서 소리 설정 열림');
  await c.clickSelector('#btn-bgm');
  await c.clickSelector('#btn-bgm');
  await c.clickSelector('#btn-settings-close');
  await sleep(150);
  check((await ev('document.activeElement.id')) === 'btn-settings-pause', '설정 닫기 → 연 버튼으로 포커스');
  await c.clickSelector('#btn-resume');
  await sleep(400);
  check((await ev(`${G}.state`)) === 'playing' && (await ev('document.activeElement.id')) === 'game', '계속하기 → 캔버스 포커스');
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check(ms.running && ms.timers === 1, '재개 후 스케줄러 정확히 1개');
  // 설정을 클릭한 뒤에도 Space 사격이 동작 (포커스된 컨트롤이 게임 입력을 가로채지 않음)
  const shots0 = await ev(`${G}.stats.shots`);
  await c.key('rawKeyDown', 'Space');
  await sleep(700);
  await c.key('keyUp', 'Space');
  check((await ev(`${G}.stats.shots`)) > shots0, '설정 조작 후 Space 로 사격 (포커스된 버튼이 가로채지 않음)');
  check((await ev(`${G}.state`)) === 'playing', 'Space 로 일시정지/메뉴 버튼이 눌리지 않음');
  // 상단 음소거 버튼을 마우스로 누른 뒤에도 Space 사격
  await c.clickSelector('#btn-mute');
  await sleep(100);
  const shots1 = await ev(`${G}.stats.shots`);
  await c.key('rawKeyDown', 'Space');
  await sleep(600);
  await c.key('keyUp', 'Space');
  check((await ev(`${G}.stats.shots`)) > shots1, '상단 음소거 버튼 클릭 후에도 Space 사격');
  await c.clickSelector('#btn-mute');
  await sleep(100);
  // 숨김 탭 시뮬레이션 (visibilitychange)
  await ev(`Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); true`);
  await sleep(300);
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check((await ev(`${G}.state`)) === 'paused' && ms.timers === 0 && ms.hidden, '탭 숨김: 자동 일시정지 + 스케줄러/오디오 시계 정지');
  await ev(`Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); true`);
  await c.clickSelector('#btn-resume');
  await sleep(500);
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check((await ev(`${G}.state`)) === 'playing' && ms.running && ms.timers === 1 && !ms.hidden, '복귀 후 재개: 스케줄러 1개');
  // 재시작/타이틀 반복 시 스케줄러 누적 없음
  for (let i = 0; i < 4; i++) {
    await ev(`${G}.quitToTitle(); true`);
    await sleep(80);
    check((await ev('window.__neonSwarm.music.snapshot()')).timers === 0, `타이틀 복귀 ${i + 1}: 스케줄러 0`);
    await ev(`document.getElementById('btn-start').click(); true`);
    await sleep(250);
  }
  ms = await ev('window.__neonSwarm.music.snapshot()');
  check(ms.timers === 1 && ms.activeVoices <= 72, `반복 재시작 후에도 스케줄러 1개·보이스 상한 이내 (${ms.activeVoices})`);
  // 게임 오버에서 정지
  await ev(`(() => { const g = ${G}; g.lives = 1; g.player.invuln = 0; g.killPlayer(); })()`);
  await sleep(3300);
  check((await ev(`${G}.state`)) === 'gameover' && (await ev('window.__neonSwarm.music.snapshot()')).timers === 0, '게임 오버: BGM 정지');
  // 설정 영속: 새로고침 후에도 유지
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);
  check((await ev('window.__neonSwarm.settings.get().bgmVolume')) === 0.25 && (await ev('window.__neonSwarm.audio.sfxVolume')) === 0.6, '새로고침 후 볼륨 설정 유지');
  // 저장소 실패: setItem 이 예외를 던져도 동작
  await ev(`Storage.prototype.setItem = function () { throw new Error('quota'); }; true`);
  await c.clickSelector('#btn-settings-title');
  await c.clickSelector('#btn-bgm');
  check((await ev('window.__neonSwarm.music.enabled')) === false, '저장소 쓰기 실패 상황에서도 BGM 설정 변경 동작');
  await c.tap('Escape');
  await c.navigate(pageUrl('e2e=1'));
  await sleep(300);
  await ev(`localStorage.clear(); true`);

  // ───────────── 2. 뷰포트별: 일반/포획/듀얼/보스 장면 ─────────────
  for (const vp of VIEWPORTS) {
    console.log(`▶ ${vp.name} (${vp.w}×${vp.h}): 게임 흐름`);
    const rec = (report.viewports[vp.name] = {});
    await c.setViewport(vp.w, vp.h, vp.mobile, vp.dpr);
    await c.navigate(pageUrl('e2e=1'));
    await sleep(500);
    await ev(PAGE_HELPERS);
    await audit(`${vp.name} 타이틀`);
    if (vp.name === 'desktop' || vp.name === 'mobile390x844') await shot(`title-${vp.name}`);
    await c.clickSelector('#btn-settings-title');
    await sleep(150);
    await audit(`${vp.name} 소리 설정`);
    if (vp.name !== 'desktop') await shot(`settings-${vp.name}`);
    await c.tap('Escape');
    await sleep(100);

    // 일반 스테이지 → 포획 → 재투입 → 구출 → 듀얼
    await startAt(1, 3);
    await ev('window.__h.settle()');
    const normal = await gameInfo();
    check(normal.captors === 1 && normal.level === 1, `${vp.name}: 1스테이지 웹 캐리어 정확히 1기`);
    if (vp.name === 'desktop' || vp.name === 'mobile390x844') await shot(`normal-${vp.name}`);
    // 빔 경고 → 열림 화면 (실제 빔 로직)
    await ev(`window.__h.until(() => ${G}.capture.beam && ${G}.capture.beam.phase === 'telegraph', 40, () => { window.__h.clear(); ${G}.player.x = 40; })`);
    await ev(`window.__h.until(() => ${G}.capture.beam && ${G}.capture.beam.phase === 'telegraph' && ${G}.capture.beam.t > 1, 5, () => window.__h.clear())`);
    await sleep(120);
    if (vp.name === 'desktop' || vp.name === 'mobile390x844') await shot(`capture-telegraph-${vp.name}`);
    await ev(`window.__h.until(() => ${G}.capture.beam && ${G}.capture.beam.phase === 'hold', 10, () => { window.__h.clear(); ${G}.player.x = 40; })`);
    await sleep(120);
    const bm = await ev(`(() => { const b = ${G}.capture.beam; return b && { phase: b.phase, active: ${G}.enemies.filter((e) => e.state === 'capturing' && e.cap && (e.cap.phase === 'telegraph' || e.cap.phase === 'beam')).length }; })()`);
    check(bm && bm.phase === 'hold' && bm.active <= 1, `${vp.name}: 네온 웹 빔 펼침 (활성 빔 ${bm && bm.active}개)`);
    if (vp.name === 'desktop' || vp.name === 'mobile390x844') await shot(`capture-beam-${vp.name}`);
    const livesBefore = (await gameInfo()).lives;
    check(await ev('window.__h.capture()'), `${vp.name}: 빔 노출로 포획 발생`);
    const afterCap = await gameInfo();
    check(afterCap.lives === livesBefore - 1 && afterCap.captive, `${vp.name}: 예비 기체 정확히 1기 소모 (${livesBefore}→${afterCap.lives}), 잡힌 기체 표시`);
    await ev(`window.__h.until(() => ${G}.player.alive, 6, () => window.__h.clear())`);
    const respawn = await ev(`({ alive: ${G}.player.alive, invuln: ${G}.player.invuln, lives: ${G}.lives })`);
    check(respawn.alive && respawn.invuln > 1 && respawn.lives === afterCap.lives, `${vp.name}: 새 기체가 무적 상태로 재투입 (생명 추가 소모 없음)`);
    await ev(`window.__h.until(() => ${G}.capture.captive && ${G}.capture.captive.phase === 'held' && ${G}.enemies.some((e) => e.holding && e.rescue), 40, () => { window.__h.clear(); ${G}.player.x = 440; })`);
    await sleep(100);
    if (vp.name === 'desktop' || vp.name === 'mobile390x844') await shot(`rescue-chance-${vp.name}`);
    check(await ev('window.__h.rescue()'), `${vp.name}: 구출 급강하 중 캐리어 격추(실제 사격)`);
    check(await ev('window.__h.dock()'), `${vp.name}: 풀려난 기체가 합류(부드러운 재회)`);
    const dual = await gameInfo();
    check(dual.dual === true && dual.lives === afterCap.lives, `${vp.name}: 듀얼 전투기 (생명 불변 ${dual.lives})`);
    await ev(`window.__h.until(() => false, 1, () => { window.__h.clear(); ${G}.player.x = 240; ${G}.input.fire = true; })`);
    if (vp.name === 'desktop' || vp.name === 'mobile390x844') await shot(`dual-${vp.name}`);
    await ev(`${G}.input.fire = false; true`);
    const widthInfo = await ev(`({ range: window.NeonLogic.playerXRange(true), bullets: ${G}.playerBullets.map((b) => b.x) })`);
    check(widthInfo.range.min > 20, `${vp.name}: 듀얼 이동 범위 축소 ${widthInfo.range.min}~${widthInfo.range.max}`);
    // 듀얼 한쪽 피격 → 싱글 (실제 충돌 처리)
    await ev(`(() => { const g = ${G}; g.player.invuln = 0; g.player.x = 240; const xs = window.NeonLogic.playerPartsX(240, true);
      g.enemyBullets = [{ x: xs[1], y: window.NeonLogic.PLAYER_Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 }]; g.handleCollisions(); })()`);
    const single = await gameInfo();
    check(single.dual === false && single.lives === dual.lives, `${vp.name}: 한쪽 피격 → 싱글 복귀, 예비 기체 소모 없음`);
    rec.capture = { livesBefore, afterCapture: afterCap.lives, dualLives: dual.lives, singleLives: single.lives };

    // 보스 5/10/15: 등장 → 전투 → 격파 → 다음 스테이지
    for (const [lv, type] of [[5, 'webQueen'], [10, 'ironMantis'], [15, 'neonHive']]) {
      await startAt(lv, 3);
      const intro = await gameInfo();
      check(intro.boss && intro.boss.type === type && intro.enemies === 0, `${vp.name}: 스테이지 ${lv} ${type} 보스 전용 (일반 편대 0)`);
      await ev(`window.__h.until(() => ${G}.bosses.boss.state === 'fight', 6, () => { ${G}.player.invuln = 1; })`);
      await ev(`window.__h.until(() => false, ${type === 'webQueen' ? 12 : 8}, () => { ${G}.player.invuln = 1; window.__h.bossBot(${G}); })`);
      if (vp.name === 'desktop' || vp.name === 'mobile390x844') await shot(`boss-${lv}-${type}-${vp.name}`);
      const levelBefore = lv;
      const clears0 = await ev('window.__neonSwarm.game.score');
      const done = await ev(`window.__h.until(() => ${G}.level !== ${levelBefore}, 150, () => { ${G}.player.invuln = Math.max(${G}.player.invuln, 1); window.__h.bossBot(${G}); })`);
      const next = await gameInfo();
      check(done && next.level === lv + 1 && !next.boss, `${vp.name}: ${type} 격파 → 다음 스테이지 ${next.level} (정확히 +1)`);
      check(next.score > clears0 + 1000, `${vp.name}: 격파 점수 반영 (+${next.score - clears0})`);
      rec['boss' + lv] = { type, nextLevel: next.level };
    }
    await ev(`${G}.input.fire = false; true`);
    await ev(`${G}.quitToTitle(); true`);
    await sleep(100);
  }

  // ───────────── 3. 키보드·멀티터치 실제 입력 (모바일 세로) ─────────────
  console.log('▶ 모바일 세로: 멀티터치 + 듀얼 이동');
  await c.setViewport(390, 844, true, 2);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(400);
  await ev(PAGE_HELPERS);
  await ev(`document.getElementById('btn-start').click(); true`);
  await sleep(300);
  await ev(`${G}.dual = true; ${G}.player.invuln = 999; true`);
  const fireBtn = await ev(`(() => { const r = document.querySelector('.touch-btn.fire').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const rightBtn = await ev(`(() => { const r = document.querySelector('.touch-btn[data-action=right]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rightBtn.x, y: rightBtn.y, id: 1 }, { x: fireBtn.x, y: fireBtn.y, id: 2 }] });
  await sleep(2500);
  const touchInfo = await ev(`({ x: ${G}.player.x, shots: ${G}.stats.shots, range: window.NeonLogic.playerXRange(true) })`);
  await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  check(touchInfo.shots > 0 && Math.abs(touchInfo.x - touchInfo.range.max) < 1, `멀티터치(이동+발사)로 듀얼이 넓어진 폭 기준 오른쪽 한계(${touchInfo.range.max})까지 이동·사격`);
  await audit('모바일 세로 듀얼 플레이');

  check(c.errors.length === 0, '콘솔 오류/예외 없음' + (c.errors.length ? ': ' + c.errors.join(' | ') : ''));
} catch (e) {
  failures++;
  console.error('E2E 실행 오류:', e);
  results.push({ ok: false, msg: 'exception: ' + (e && e.message) });
} finally {
  report.checks = results;
  report.passed = results.filter((r) => r.ok).length;
  report.failed = results.filter((r) => !r.ok).length;
  report.consoleErrors = c.errors;
  writeFileSync(join(shotDir, 'verification.json'), JSON.stringify(report, null, 2));
  await c.close();
}

console.log(failures ? `\n기능 E2E 실패: ${failures}건` : `\n기능 E2E 통과 (${results.length}개 확인)`);
console.log('결과 폴더:', shotDir);
process.exit(failures ? 1 : 0);
