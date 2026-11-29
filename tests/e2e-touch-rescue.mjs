#!/usr/bin/env node
/*
 * 구출 직후 방향 버튼(터치) 입력 회귀 E2E — 실제 Chrome/Chromium + DevTools 터치 이벤트.
 *
 *   node tests/e2e-touch-rescue.mjs
 *
 * 배경: "스파이더 광선에 포획된 전투기를 구출한 뒤 방향 버튼으로 좌우 이동할 때 다른 버튼이 자꾸 노출된다"는 제보
 * (기기: 아이폰 Safari, 화면 방향 버튼). 이 테스트는 포획 → 재투입 → 구출 → 듀얼을 실제 엔진 루프로 거친 뒤
 * (듀얼을 직접 지정하지 않음) 실제 터치 시퀀스를 입력하고, 화면에 보이는 버튼·오버레이·포커스·스크롤·선택 상태가
 * 구출 전과 같은지, 터치 컨트롤의 히트 대상이 항상 버튼 자신인지, 롱프레스/선택/드래그/컨텍스트 메뉴 기본 동작이
 * 컨트롤에서 취소되는지 확인합니다.
 *
 * 한계: 이것은 Chromium 입니다. iOS Safari 의 네이티브 롱프레스 메뉴(콜아웃/선택 루페)와 더블탭 확대는 재현할 수 없고,
 * 여기서는 그 원인이 될 수 있는 웹 쪽 조건(히트 대상, touch-action, user-select, 취소 가능한 touchstart 처리)만 검증합니다.
 * 결과: test-results/rescue-input-touch-e2e.json (Chrome 이 없으면 종료 코드 2, E2E_ALLOW_SKIP=1 이면 건너뜀)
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
const check = (cond, msg, detail) => {
  results.push({ ok: !!cond, msg, ...(cond ? {} : { detail }) });
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failures++;
    console.log(`  ✗ ${msg}${detail !== undefined ? ' → ' + JSON.stringify(detail) : ''}`);
  }
};
const ev = (e) => c.evaluate(e);
const G = 'window.__neonSwarm.game';
const T = 'window.__neonSwarmTest';
const touch = (type, pts) => c.send('Input.dispatchTouchEvent', { type, touchPoints: pts });

/** 실제 엔진 루프를 돌리고 위치/사격 입력만 주는 도우미 (e2e-features.mjs 와 같은 방식) */
const PAGE_HELPERS = `
window.__h = {
  STEP: 1 / 120,
  clear() { const g = ${G}; g.enemyBullets = g.enemyBullets.filter((b) => b.boss); g.diveTimer = 99; },
  until(pred, sec, each) {
    const n = Math.round(sec / this.STEP);
    for (let i = 0; i < n; i++) { if (pred()) return true; if (each) each(); ${T}.advance(this.STEP); }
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
};
window.__log = [];
for (const t of ['contextmenu', 'selectstart', 'dragstart', 'focusin', 'scroll'])
  document.addEventListener(t, (e) => window.__log.push(t + ':' + (e.target.id || e.target.nodeName)), true);
window.__snap = () => {
  const vis = (el) => {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' &&
      r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
  };
  const sel = getSelection();
  return {
    state: ${G}.state, dual: ${G}.dual,
    buttons: [...document.querySelectorAll('button')].filter(vis).map((b) => b.id || b.dataset.action).join('|'),
    overlays: [...document.querySelectorAll('.overlay')].filter((o) => !o.hidden && vis(o)).map((o) => o.id).join('|'),
    active: document.activeElement.id || document.activeElement.nodeName,
    scroll: [scrollX, scrollY, ...[...document.querySelectorAll('.overlay, #screen, #stage')].map((o) => o.scrollTop)].join(','),
    selection: sel.toString() + '/' + sel.rangeCount,
    hidden: document.hidden,
  };
};
true`;

const VIEWPORTS = [
  { name: 'mobile390x844', w: 390, h: 844, touch: true, dpr: 2 },
  { name: 'landscape844x390', w: 844, h: 390, touch: true, dpr: 2 },
  { name: 'small667x375', w: 667, h: 375, touch: true, dpr: 2 },
];

const rect = (sel) =>
  ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
const inputPart = async () => {
  const i = await ev(`({ l: ${G}.input.left, r: ${G}.input.right, f: ${G}.input.fire })`);
  return `${i.l ? 'L' : '-'}${i.r ? 'R' : '-'}${i.f ? 'F' : '-'}`;
};

// 캔버스(게임 화면)로 포커스가 돌아오는 것은 정상. 그 밖의 포커스 이동·스크롤·선택·컨텍스트 메뉴·드래그는 모두 이상 신호
const abnormal = (log) => log.filter((e) => e !== 'focusin:game');

/** 포획 → 재투입 → 구출 → 합류까지 실제 엔진 전환으로 진행 */
async function playToDual(label) {
  await ev(`${T}.startAt(1); ${G}.player.invuln = 0; ${G}.lives = 3; true`);
  await ev('window.__h.settle()');
  const before = await ev('window.__snap()');
  check(await ev('window.__h.capture()'), `${label}: 빔 노출로 실제 포획 발생`);
  await ev(`window.__h.until(() => ${G}.player.alive, 6, () => window.__h.clear())`);
  await ev(`window.__h.until(() => ${G}.capture.captive && ${G}.capture.captive.phase === 'held' && ${G}.enemies.some((e) => e.holding && e.rescue), 40, () => { window.__h.clear(); ${G}.player.x = 440; })`);
  check(await ev('window.__h.rescue()'), `${label}: 구출 급강하 중 캐리어를 실제 사격으로 격추`);
  check(await ev('window.__h.dock()'), `${label}: 풀려난 기체가 합류`);
  check((await ev(`${G}.dual`)) === true, `${label}: 듀얼 전투기 상태 (엔진 전환으로 도달)`);
  await ev(`${G}.player.invuln = 999; ${G}.diveTimer = 99; true`);
  await ev('window.__log.length = 0; true');
  return before;
}

const record = { viewports: {} };

for (const vp of VIEWPORTS) {
  console.log(`\n── ${vp.name} ──`);
  const rec = (record.viewports[vp.name] = {});
  await c.setViewport(vp.w, vp.h, true, vp.dpr);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);
  await ev(PAGE_HELPERS);
  await ev(`document.getElementById('btn-start').click(); true`);
  await sleep(300);

  const before = await playToDual(vp.name);
  const afterRescue = await ev('window.__snap()');
  rec.before = before;
  rec.afterRescue = afterRescue;
  check(
    afterRescue.buttons === before.buttons && afterRescue.overlays === before.overlays && afterRescue.state === 'playing',
    `${vp.name}: 구출 직후 보이는 버튼/오버레이가 포획 전과 동일 [${afterRescue.buttons}]`,
    { before: before.buttons, after: afterRescue.buttons }
  );

  const L = await rect('.touch-btn[data-action=left]');
  const R = await rect('.touch-btn[data-action=right]');
  const F = await rect('.touch-btn[data-action=fire]');
  check([L, R, F].every((b) => b.w >= 44 && b.h >= 44), `${vp.name}: 터치 버튼 44px 이상 (${Math.round(L.w)}x${Math.round(L.h)})`);

  // 1) 히트 대상: 버튼 안 어디를 눌러도 이벤트 대상이 SVG/글자 자식이 아니라 버튼 자신이어야 한다
  const hits = await ev(`(() => {
    const bad = [];
    for (const b of document.querySelectorAll('.touch-btn')) {
      const r = b.getBoundingClientRect();
      for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.5], [0.7, 0.5], [0.5, 0.3], [0.5, 0.7], [0.15, 0.15], [0.85, 0.85]]) {
        const e = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy);
        if (e !== b) bad.push(b.dataset.action + '@' + fx + ',' + fy + '→' + e.nodeName);
      }
    }
    return bad;
  })()`);
  rec.hitTargetsNotButton = hits;
  check(hits.length === 0, `${vp.name}: 방향/발사 버튼의 히트 대상은 항상 버튼 자신 (SVG·글자 자식 아님)`, hits);

  // 2) 컨트롤에서 선택/드래그/컨텍스트 메뉴/레거시 터치 기본 동작이 취소되는가 (자식 대상으로 취소 가능 이벤트 발송)
  const cancels = await ev(`(() => {
    const out = {};
    for (const b of document.querySelectorAll('.touch-btn')) {
      const child = b.firstElementChild;
      for (const type of ['contextmenu', 'selectstart', 'dragstart', 'touchstart']) {
        const e = new Event(type, { bubbles: true, cancelable: true });
        child.dispatchEvent(e);
        out[b.dataset.action + ':' + type] = e.defaultPrevented;
      }
    }
    return out;
  })()`);
  rec.cancellation = cancels;
  const notCancelled = Object.entries(cancels).filter(([, v]) => !v).map(([k]) => k);
  check(notCancelled.length === 0, `${vp.name}: 컨트롤 자식 대상 contextmenu/selectstart/dragstart/touchstart 기본 동작 취소`, notCancelled);

  // 3) 컨트롤 주변(버튼 사이 틈·아래 여백·가로 모드 버튼 옆)이 플레이 중 네이티브 확대/선택/콜아웃을 일으키지 않는가
  const surround = await ev(`(() => {
    const q = (s) => document.querySelector(s).getBoundingClientRect();
    const l = q('.touch-btn[data-action=left]'), r = q('.touch-btn[data-action=right]'), f = q('.touch-btn[data-action=fire]');
    const pts = {
      gapLR: [(l.right + r.left) / 2, l.top + l.height / 2],
      gapRF: [(r.right + f.left) / 2, l.top + l.height / 2],
      belowLeft: [l.left + l.width / 2, Math.min(innerHeight - 1, l.bottom + 2)],
      leftOfLeft: [Math.max(1, l.left - 4), l.top + l.height / 2],
    };
    const res = {};
    for (const [k, [x, y]] of Object.entries(pts)) {
      const e = document.elementFromPoint(x, y);
      let touchNone = false;
      // touch-action 은 터치 대상부터 조상까지의 교집합: 하나라도 none 이면 브라우저 기본 제스처(확대·스크롤)가 꺼진다
      for (let n = e; n; n = n.parentElement) if (getComputedStyle(n).touchAction === 'none') touchNone = true;
      const cs = getComputedStyle(e);
      res[k] = { el: e.nodeName + (e.id ? '#' + e.id : ''), touchNone, userSelect: cs.webkitUserSelect || cs.userSelect };
    }
    return res;
  })()`);
  rec.surround = surround;
  const exposed = Object.entries(surround).filter(([, v]) => !v.touchNone || v.userSelect !== 'none').map(([k, v]) => `${k}:${v.el}`);
  check(exposed.length === 0, `${vp.name}: 버튼 주변 빈 영역도 플레이 중 touch-action:none·user-select:none`, exposed);

  // 4) 실제 터치 시퀀스 (구출 후)
  await ev('window.__log.length = 0; true');
  const base = await ev('window.__snap()');
  const seq = (rec.sequences = {});
  const verify = async (label, expectInput) => {
    const s = await ev('window.__snap()');
    const same = s.buttons === base.buttons && s.overlays === base.overlays && s.active === base.active &&
      s.scroll === base.scroll && s.selection === base.selection && !s.hidden && s.state === 'playing';
    const inp = await inputPart();
    seq[label] = { input: inp, snap: s };
    check(same, `${vp.name}: ${label} — 버튼/오버레이/포커스/스크롤/선택 변화 없음`, s);
    if (expectInput !== undefined) check(inp === expectInput, `${vp.name}: ${label} — 입력 ${expectInput}`, inp);
  };

  // 4a) 길게 누르기 2.2초
  await touch('touchStart', [{ x: L.cx, y: L.cy, id: 1 }]);
  await sleep(2200);
  await verify('왼쪽 2.2초 롱프레스', 'L--');
  await touch('touchEnd', []);
  await sleep(120);
  await verify('롱프레스 해제', '---');
  await touch('touchStart', [{ x: R.cx, y: R.cy, id: 1 }]);
  await sleep(2200);
  await verify('오른쪽 2.2초 롱프레스', '-R-');
  await touch('touchEnd', []);
  await sleep(120);

  // 4b) 좌우 번갈아 탭 40회
  let alternateOk = true;
  for (let i = 0; i < 40; i++) {
    const b = i % 2 ? R : L;
    await touch('touchStart', [{ x: b.cx, y: b.cy, id: 7 }]);
    await sleep(35);
    if ((await inputPart()) !== (i % 2 ? '-R-' : 'L--')) alternateOk = false;
    await touch('touchEnd', []);
    await sleep(25);
  }
  check(alternateOk && (await inputPart()) === '---', `${vp.name}: 좌우 번갈아 40회 탭 — 매번 해당 방향만 입력, 끝나면 해제`);
  await verify('번갈아 탭 40회 후');

  // 4c) 멀티터치: 발사 유지 + 좌우, 한쪽씩 떼기
  await touch('touchStart', [{ x: F.cx, y: F.cy, id: 1 }]);
  await sleep(60);
  await touch('touchStart', [{ x: F.cx, y: F.cy, id: 1 }, { x: L.cx, y: L.cy, id: 2 }]);
  await sleep(60);
  check((await inputPart()) === 'L-F', `${vp.name}: 멀티터치 발사+왼쪽 동시 입력`, await inputPart());
  await touch('touchStart', [{ x: F.cx, y: F.cy, id: 1 }, { x: L.cx, y: L.cy, id: 2 }, { x: R.cx, y: R.cy, id: 3 }]);
  await sleep(60);
  check((await inputPart()) === 'LRF', `${vp.name}: 세 손가락 동시 입력`, await inputPart());
  // CDP 의 touchEnd 는 목록에 적은 점을 뗀다
  await touch('touchEnd', [{ x: L.cx, y: L.cy, id: 2 }]);
  await sleep(80);
  check((await inputPart()) === '-RF', `${vp.name}: 왼쪽만 떼면 오른쪽+발사 유지`, await inputPart());
  await touch('touchEnd', [{ x: F.cx, y: F.cy, id: 1 }]);
  await sleep(80);
  check((await inputPart()) === '-R-', `${vp.name}: 발사 손가락을 떼면 오른쪽만 유지`, await inputPart());
  await touch('touchEnd', []);
  await sleep(80);
  await verify('멀티터치 시퀀스 후', '---');

  // 4d) 같은 버튼을 두 손가락이 누르고 한 손가락만 뗌 → 남은 손가락이 누르고 있으므로 입력 유지
  await touch('touchStart', [{ x: L.cx - 6, y: L.cy, id: 1 }]);
  await sleep(60);
  await touch('touchStart', [{ x: L.cx - 6, y: L.cy, id: 1 }, { x: L.cx + 6, y: L.cy, id: 2 }]);
  await sleep(60);
  await touch('touchEnd', [{ x: L.cx - 6, y: L.cy, id: 1 }]);
  await sleep(80);
  check((await inputPart()) === 'L--', `${vp.name}: 같은 버튼 두 손가락 중 하나만 떼도 입력 유지`, await inputPart());
  await touch('touchEnd', []);
  await sleep(80);
  check((await inputPart()) === '---', `${vp.name}: 마지막 손가락을 떼면 해제`, await inputPart());

  // 4e) 누른 채 다른 버튼/상단 버튼/캔버스 위로 끌기
  const P = await rect('#btn-pause');
  const M = await rect('#btn-mute');
  const Cv = await rect('#game');
  await touch('touchStart', [{ x: L.cx, y: L.cy, id: 1 }]);
  for (const t of [R, F, P, M, Cv, L]) {
    await touch('touchMove', [{ x: t.cx, y: t.cy, id: 1 }]);
    await sleep(120);
  }
  await verify('누른 채 다른 버튼·상단 버튼·캔버스 위로 끌기', 'L--');
  await touch('touchEnd', []);
  await sleep(100);
  await verify('끌기 해제', '---');

  // 4f) 터치 취소(시스템 제스처가 가로챔) → 입력 해제
  await touch('touchStart', [{ x: R.cx, y: R.cy, id: 1 }]);
  await sleep(80);
  await touch('touchCancel', []);
  await sleep(100);
  check((await inputPart()) === '---', `${vp.name}: 터치 취소 시 입력 해제 (눌림 고착 없음)`, await inputPart());
  check((await ev(`document.querySelectorAll('.touch-btn.active').length`)) === 0, `${vp.name}: 취소 후 active 표시 없음`);

  // 4g) 시퀀스 동안 컨텍스트 메뉴/선택 시작/드래그 시작/포커스 이동/스크롤이 없었다
  const log = await ev('window.__log.slice()');
  rec.nativeEventLog = log;
  check(abnormal(log).length === 0, `${vp.name}: 구출 후 터치 시퀀스 중 contextmenu/selectstart/dragstart/포커스 이동/scroll 없음`, log);

  // 5) 일시정지 메뉴의 정당한 스크롤·조작은 그대로 (플레이 중 보호가 메뉴를 막지 않음)
  await ev(`document.getElementById('btn-pause').click(); true`);
  await sleep(250);
  const pausedChain = await ev(`(() => {
    const el = document.querySelector('#overlay-pause .btn');
    for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).touchAction === 'none') return n.nodeName + '.' + n.className;
    return null;
  })()`);
  check(pausedChain === null, `${vp.name}: 일시정지 메뉴 위는 touch-action:none 아님 (메뉴 스크롤 보존)`, pausedChain);
  const pausedSnap = await ev('window.__snap()');
  check(pausedSnap.state === 'paused' && pausedSnap.overlays === 'overlay-pause', `${vp.name}: 일시정지 시 일시정지 오버레이만 표시`, pausedSnap);
  await ev(`document.getElementById('btn-resume').click(); true`);
  await sleep(200);
  check((await ev(`${G}.state`)) === 'playing', `${vp.name}: 계속하기로 복귀`);
}

// 6) 데스크톱 키보드: 구출 후 좌우 키 반복·교대·길게 누르기에서도 보이는 버튼이 변하지 않음
{
  console.log('\n── desktop keyboard ──');
  await c.setViewport(1000, 900, false, 1);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);
  await ev(PAGE_HELPERS);
  await ev(`document.getElementById('btn-start').click(); true`);
  await sleep(300);
  const before = await playToDual('desktop');
  for (let i = 0; i < 20; i++) await c.tap(i % 2 ? 'ArrowRight' : 'ArrowLeft');
  await c.key('keyDown', 'ArrowLeft');
  await sleep(1200);
  await c.key('keyDown', 'ArrowRight');
  await sleep(300);
  await c.key('keyUp', 'ArrowLeft');
  await sleep(300);
  await c.key('keyUp', 'ArrowRight');
  const after = await ev('window.__snap()');
  check(
    after.buttons === before.buttons && after.overlays === before.overlays && after.active === before.active && after.scroll === before.scroll,
    'desktop: 구출 후 좌우 키 반복/교대/롱홀드에서 버튼·오버레이·포커스·스크롤 불변',
    { before, after }
  );
  const keyLog = await ev('window.__log.slice()');
  check(abnormal(keyLog).length === 0, 'desktop: 키 입력 중 포커스 이동/스크롤/선택 이벤트 없음', keyLog);
}

check(c.errors.length === 0, '콘솔/예외 오류 없음', c.errors);
writeFileSync(join(shotDir, 'rescue-input-touch-e2e.json'), JSON.stringify({ failures, results, record }, null, 1));
console.log(`\n${results.length - failures}/${results.length} 통과, 실패 ${failures}`);
await c.close();
process.exit(failures ? 1 : 0);
