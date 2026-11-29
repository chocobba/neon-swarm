#!/usr/bin/env node
/*
 * 오디오 생명주기 E2E — 실제 Chrome/Chromium + 실제 Web Audio + AnalyserNode 로 "진짜 신호"를 측정합니다.
 *
 *   node tests/e2e-audio-lifecycle.mjs
 *
 * 배경: 아이폰 Safari 제보 "배경음악만 안 들리다가 나중에는 효과음도 안 나온다".
 * 자동 재생 우회 플래그 없이(--autoplay-policy 기본값) 실제 마우스/터치 제스처로만 소리를 켠다.
 * ON/노트 카운터가 아니라 BGM 버스(music.gain)와 마스터(master) 출력에 붙인 AnalyserNode 의 RMS/피크로 판정한다.
 *
 * 한계 (중요): 이것은 Chromium 입니다. Safari 의 'interrupted' 상태는 Chrome 이 보고하지 않으므로, 아래 'SIMULATED' 시나리오는
 * 실제 컨텍스트를 suspend() 한 뒤 state 게터가 'interrupted' 를 돌려주도록 덮어써 "Safari 가 그런 상태를 보고한다면" 앱이
 * 제스처로 복구하는지만 확인합니다. 실제 iPhone Safari 의 동작·정책 증거가 아닙니다.
 * 결과: test-results/audio-lifecycle-e2e.json (Chrome 이 없으면 종료 코드 2, E2E_ALLOW_SKIP=1 이면 건너뜀)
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
const touch = (type, pts) => c.send('Input.dispatchTouchEvent', { type, touchPoints: pts });

const INSTALL = `(() => {
  const a = ${N}.audio;
  if (!a.ctx) return false;
  if (window.__tap && window.__tap.ctx === a.ctx) return true;
  const mk = (node) => { const an = a.ctx.createAnalyser(); an.fftSize = 2048; node.connect(an); return an; };
  window.__tap = { ctx: a.ctx, bgm: mk(a.music.gain), master: mk(a.master) };
  return true;
})()`;
const SAMPLE = `(() => {
  const f = (an) => { const d = new Float32Array(an.fftSize); an.getFloatTimeDomainData(d); let s = 0, p = 0; for (const v of d) { s += v * v; p = Math.max(p, Math.abs(v)); } return [Math.sqrt(s / d.length), p]; };
  const b = f(window.__tap.bgm), m = f(window.__tap.master);
  return { bgmRms: b[0], bgmPeak: b[1], masterRms: m[0], masterPeak: m[1] };
})()`;
/** ms 동안 폴링한 최대 신호. 컨텍스트가 바뀌면 분석 노드를 다시 붙임 */
async function signal(ms = 900) {
  // 멈춘(suspended) 컨텍스트의 AnalyserNode 는 마지막 프레임을 그대로 들고 있으므로, 오디오 시계가 실제로 흐르는 동안의
  // 샘플만 신호로 인정한다 (시계가 멈추면 스피커로 나가는 소리도 없다).
  const out = { bgmRms: 0, bgmPeak: 0, masterRms: 0, masterPeak: 0, clockAdvanced: false };
  const t0 = Date.now();
  let lastT = null;
  while (Date.now() - t0 < ms) {
    if (!(await ev(INSTALL))) break;
    const s = await ev(SAMPLE);
    const now = await ev(`${N}.audio.ctx.currentTime`);
    const ticking = lastT !== null && now > lastT;
    lastT = now;
    if (ticking) {
      out.clockAdvanced = true;
      for (const k of ['bgmRms', 'bgmPeak', 'masterRms', 'masterPeak']) out[k] = Math.max(out[k], s[k]);
    }
    await sleep(40);
  }
  return out;
}
const SOUND = 0.003; // 이 이상이면 신호 있음 (BGM 기준 RMS 는 보통 0.004~0.01)
const SILENT = 0.0002;
const state = () => ev(`(() => { const a = ${N}.audio, m = a.music; return { ctx: a.ctx && a.ctx.state, run: m.running, timers: m.running ? 1 : 0, starts: m.stats.starts, created: m.stats.timersCreated, game: ${N}.game.state, resumes: a.resumeAttempts, fails: a.resumeFailures }; })()`);
const statusText = () => ev(`document.getElementById('bgm-status').textContent`);

/** SIMULATED: 실제 컨텍스트를 중단하고 state 가 'interrupted' 로 보이게 한다. resume() 이 불리면 되돌린다 (mode: ok | reject-until-allowed: 허용 플래그 전까지 거부) */
const simulateInterrupt = (mode = 'ok') =>
  ev(`(async () => {
    const ctx = ${N}.audio.ctx;
    await ctx.suspend();
    Object.defineProperty(ctx, 'state', { configurable: true, get: () => 'interrupted' });
    const realResume = AudioContext.prototype.resume.bind(ctx);
    window.__rejects = 0;
    window.__allow = false;
    ctx.resume = () => {
      if ('${mode}' === 'reject-until-allowed' && !window.__allow) { window.__rejects++; return Promise.reject(new DOMException('not allowed', 'NotAllowedError')); }
      delete ctx.state;
      delete ctx.resume;
      return realResume();
    };
    ctx.dispatchEvent(new Event('statechange'));
    return true;
  })()`);

const pt = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
const tapAt = async (p) => {
  await touch('touchStart', [{ x: p.x, y: p.y, id: 1 }]);
  await sleep(60);
  await touch('touchEnd', []);
};

try {
  await c.setViewport(390, 844, true, 3);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);

  console.log('\n[1] 초기 시작 (실제 제스처 필요)');
  let s = await state();
  check(s.ctx === null, '제스처 전에는 AudioContext 가 없다', s);
  await ev(`${N}.audio.unlock()`); // 스크립트의 직접 호출은 사용자 제스처가 아니다
  await sleep(200);
  s = await state();
  check(s.ctx === 'suspended', '제스처 없이 만든 컨텍스트는 실제 정책대로 suspended (자동 재생 우회 플래그 없음)', s);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);
  await c.clickSelector('#btn-start');
  await sleep(3200);
  await ev(INSTALL);
  s = await state();
  check(s.ctx === 'running' && s.game === 'playing' && s.run, '시작 버튼 클릭 → running + 재생 중', s);
  let sig = await signal();
  check(sig.bgmRms > SOUND && sig.masterRms > SOUND, 'BGM 버스·마스터 출력에 실제 신호가 있다', sig);

  console.log('\n[2] 설정: BGM 끄기/켜기·전체 음소거·볼륨 0 → 신호');
  await c.tap('KeyB');
  await sleep(500);
  sig = await signal(600);
  check(sig.bgmRms < SILENT, 'BGM 끄면 BGM 신호 0', sig);
  await c.tap('KeyB');
  await sleep(400);
  sig = await signal();
  check(sig.bgmRms > SOUND, 'BGM 다시 켜면 신호 복귀', sig);
  await c.tap('KeyM');
  await sleep(400);
  sig = await signal(600);
  check(sig.masterRms < SILENT, '전체 음소거면 출력 0', sig);
  check(!(await state()).run, '전체 음소거 중에는 스케줄러가 멈춰 있다');
  await c.tap('KeyM');
  await sleep(500);
  sig = await signal();
  check(sig.bgmRms > SOUND, '음소거를 풀면 신호 복귀 (BGM 설정은 그대로 켜짐)', sig);
  await ev(`${N}.music.setVolume(0)`);
  await sleep(400);
  sig = await signal(600);
  check(sig.bgmRms < SILENT, '음악 볼륨 0 이면 BGM 신호 0', sig);
  await ev(`${N}.music.setVolume(0.2)`);
  await sleep(500);
  sig = await signal();
  check(sig.bgmRms > SOUND, '볼륨을 다시 올리면 신호 복귀', sig);

  console.log('\n[3] 일시정지 중 BGM 끔→켬 → 계속하기 (재생 중에만 소리)');
  await c.tap('KeyP');
  await sleep(500);
  await c.tap('KeyB');
  await c.tap('KeyB');
  await sleep(300);
  sig = await signal(500);
  check(sig.bgmRms < SILENT, '일시정지 중에는 BGM 이 켜져 있어도 소리가 없다 (설정이 아니라 게임 상태 때문)', sig);
  check(!(await state()).run, '일시정지 중 스케줄러 정지');
  await c.clickSelector('#btn-resume');
  await sleep(700);
  sig = await signal();
  check(sig.bgmRms > SOUND && (await state()).run, '계속하기 → 신호 복귀', sig);
  const before = await state();

  console.log('\n[4] 탭 숨김 → 복귀 (visibilitychange)');
  await ev(`(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); })()`);
  await sleep(500);
  s = await state();
  check(s.ctx === 'suspended' && !s.run && s.game === 'paused', '숨김 → 컨텍스트 suspended, 스케줄러 정지, 게임 일시정지', s);
  await ev(`(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); })()`);
  await sleep(300);
  s = await state();
  check(s.ctx === 'suspended', '복귀만으로는(제스처 없이) 재개하지 않는다 — 몰래 자동 재생하지 않음', s);
  check(await ev(`!document.getElementById('audio-hint').hidden`), '일시정지 화면에 "소리가 멈춘 상태" 안내가 보인다');
  await c.clickSelector('#btn-resume');
  await sleep(800);
  s = await state();
  sig = await signal();
  check(s.ctx === 'running' && s.run && sig.bgmRms > SOUND, '계속하기 클릭(제스처) → 컨텍스트 running + 신호 복귀', { s, sig });
  check(await ev(`document.getElementById('audio-hint').hidden`), '복구 후 안내는 사라진다');
  check(s.created === before.created + 0 || s.created - before.created <= 1, '스케줄러 타이머 누적 없음', { before, s });

  console.log('\n[5] SIMULATED Safari "interrupted": 효과음과 BGM 이 함께 멎고, 제스처로 함께 복구');
  await simulateInterrupt('ok');
  await sleep(500);
  s = await state();
  check(s.ctx === 'interrupted', '[시뮬레이션] state 가 interrupted 로 보인다', s);
  sig = await signal(600);
  check(!sig.clockAdvanced && sig.masterRms < SILENT, '중단 중에는 오디오 시계가 멈추고 BGM·효과음 출력이 0 (실제로 컨텍스트가 suspend 됨)', sig);
  await ev(`${N}.audio.play('explode')`);
  sig = await signal(400);
  check(!sig.clockAdvanced && sig.masterPeak < SILENT, '중단 중에는 효과음을 만들어도 출력이 0', sig);
  const resumesBefore = s.resumes;
  await sleep(1200);
  check((await state()).resumes === resumesBefore, '제스처 없이 시간이 지나도 resume 재시도(스피닝 타이머) 없음');
  // 실제 터치 제스처: 캔버스 탭 (touchend 로 복구)
  const cp = await pt('#game');
  await tapAt(cp);
  await sleep(800);
  s = await state();
  check(s.ctx === 'running' && s.resumes > resumesBefore && s.resumes <= resumesBefore + 3, '캔버스 터치 한 번 → 제스처 이벤트(pointerdown/touchend/click)당 최대 1회 resume() → running', s);
  sig = await signal();
  check(sig.bgmRms > SOUND && sig.clockAdvanced, 'BGM 신호 복귀', sig);
  await ev(`window.__neonSwarm.audio.play('explode')`);
  sig = await signal(500);
  check(sig.masterPeak > 0.05, '효과음(explode)도 다시 들린다 (피크 > BGM 단독 피크)', sig);
  check((await state()).timers === 1 && (await state()).starts <= before.starts + 3, '스케줄러는 하나', await state());

  console.log('\n[6] SIMULATED: resume() 거부 → 조용히 실패, 다음 제스처에서 복구');
  const errCount = c.errors.length;
  const resumesAtReject = (await state()).resumes;
  await simulateInterrupt('reject-until-allowed');
  await sleep(300);
  await c.clickSelector('#btn-pause'); // 클릭 한 번 = pointerdown + click 두 번의 제스처 이벤트 → 여러 번 거부
  await sleep(500);
  s = await state();
  check(s.ctx === 'interrupted' && s.fails >= 2 && s.fails === s.resumes - resumesAtReject, 'resume 거부 → 여전히 interrupted(소리 없음), 실패 카운트만 증가', s);
  check(c.errors.length === errCount, '처리되지 않은 예외/rejection 없음', c.errors.slice(errCount));
  await sleep(1000);
  check((await state()).resumes === s.resumes, '거부 후 타이머 재시도 없음 (제스처 사이에 resume 호출 0)');
  await ev('window.__allow = true');
  await c.clickSelector('#btn-resume');
  await sleep(800);
  s = await state();
  sig = await signal();
  check(s.ctx === 'running' && sig.bgmRms > SOUND, '허용되는 다음 제스처에서 복구 + 신호', { s, sig });

  console.log('\n[7] 터치 컨트롤 경로 (실제 터치 + 실제 정책)');
  await c.navigate(pageUrl('e2e=1'));
  await sleep(1200);
  const fire = await pt('.touch-btn[data-action="fire"]');
  await touch('touchStart', [{ x: fire.x, y: fire.y, id: 1 }]);
  await sleep(80);
  await touch('touchEnd', []);
  await sleep(900);
  s = await state();
  check(s.ctx === 'running', '발사 버튼 터치(touchend)로 컨텍스트가 running (touchstart 는 취소됨)', s);
  if (s.game === 'playing') {
    await sleep(3000);
    sig = await signal();
    check(sig.bgmRms > SOUND, '터치로 시작한 판에서 BGM 신호', sig);
  } else {
    // 시작 가드(START_GUARD_MS) 때문에 한 번 더
    await touch('touchStart', [{ x: fire.x, y: fire.y, id: 1 }]);
    await sleep(80);
    await touch('touchEnd', []);
    await sleep(3500);
    s = await state();
    sig = await signal();
    check(s.game === 'playing' && sig.bgmRms > SOUND, '터치로 시작한 판에서 BGM 신호', { s, sig });
  }

  console.log('\n[8] 설정 화면 상태 문구 (켜짐 스위치 ≠ 재생 중)');
  await c.navigate(pageUrl('e2e=1'));
  await sleep(600);
  await c.clickSelector('#btn-settings-title');
  await sleep(200);
  let txt = await statusText();
  check(/게임을 플레이하는 동안/.test(txt), '타이틀: 켜짐이어도 "플레이하는 동안 재생" 이라고 정직하게 안내', txt);
  check((await ev(`document.getElementById('btn-bgm').getAttribute('aria-checked')`)) === 'true', '스위치는 켜짐 그대로 (설정을 건드리지 않음)');
  await c.clickSelector('#btn-settings-close');
  await c.clickSelector('#btn-start');
  await sleep(3200);
  await c.tap('KeyP');
  await sleep(300);
  await c.clickSelector('#btn-settings-pause');
  await sleep(200);
  await c.tap('KeyM'); // 설정 창이 열린 채로 전체 음소거
  await sleep(200);
  txt = await statusText();
  check(/전체 음소거/.test(txt), '전체 음소거 중이면 그 이유를 말한다', txt);
  await c.tap('KeyM');
  await ev(`${N}.music.setVolume(0); document.getElementById('rng-bgm').value = '0'; document.getElementById('rng-bgm').dispatchEvent(new Event('input'))`);
  txt = await statusText();
  check(/볼륨이 0%/.test(txt), '볼륨 0 이면 그 이유를 말한다', txt);
  await ev(`document.getElementById('rng-bgm').value = '20'; document.getElementById('rng-bgm').dispatchEvent(new Event('input'))`);
  check(!/재생 중/.test(await statusText()), '일시정지 중에는 "재생 중"이라고 하지 않는다', await statusText());
  check(c.errors.length === 0, '콘솔/예외 오류 없음', c.errors);
} catch (e) {
  failures++;
  console.log('  ✗ 예외: ' + (e && e.stack ? e.stack : e));
} finally {
  writeFileSync(
    join(shotDir, 'audio-lifecycle-e2e.json'),
    JSON.stringify({ chrome: c.chromePath, realAutoplayPolicy: true, simulatedSafariStates: 'interrupted/rejected resume simulated on Chromium — not real Safari', checks: results.length, failures, results }, null, 2)
  );
  await c.close();
}
console.log(`\n${results.length - failures}/${results.length} 통과`);
process.exit(failures ? 1 : 0);
