#!/usr/bin/env node
/*
 * 트윈 샷 캡슐 발사 규칙 실제 Chrome E2E — 데스크톱(키보드) + 휴대폰 390×844(터치 발사 버튼, 기기 에뮬레이션).
 *
 *   node tests/e2e-twin-fire.mjs
 *
 * 순서 A(듀얼 먼저): 실제 포획 → 재투입 → 구출 → 합류로 듀얼이 된 뒤, 낙하하는 캡슐을 실제 충돌로 먹고 발사 입력을 누른 채
 *   실제 일제 사격 4발(기체당 2발, 서로 떨어진 4줄) 확인·스크린샷 → 12초 뒤 듀얼 2발 → 다시 먹어 12초 리셋(6·8발 아님)
 *   → 실제 피격으로 한쪽 파괴 → 남은 시간 동안 싱글 2발 → 만료 후 1발.
 * 순서 B(캡슐 먼저): 포획된 기체가 구출 급강하를 시작한 시점에 싱글로 캡슐을 먹고(싱글 2발) 실제 사격으로 캐리어를 격추 →
 *   합류 순간 캡슐 효과가 사라져 듀얼 2발.
 * 듀얼·포획·구출·피격·만료는 모두 엔진 갱신 루프가 일으킵니다. 외부에서는 위치·캡슐 낙하 위치·적 탄 위치·발사 입력만 줍니다.
 * 발사 장면 기록은 실제 firePlayer/joinDual 호출을 감싸 읽을 뿐 결과를 바꾸지 않습니다.
 *
 * 한계: Chromium 입니다. 실제 iPhone/Android 기기나 Safari 에서 검증한 것이 아닙니다.
 * 결과: test-results/twin-fire-e2e.json, test-results/twin-fire-4shot-*.png (Chrome 이 없으면 종료 코드 2, E2E_ALLOW_SKIP=1 이면 건너뜀)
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

const PAGE_HELPERS = `
window.__vol = [];
window.__joins = [];
(() => {
  const g = ${G};
  const fire = g.firePlayer.bind(g);
  g.firePlayer = function () {
    const before = this.playerBullets.length;
    fire();
    const made = this.playerBullets.slice(before);
    if (made.length) window.__vol.push({ t: +this.time.toFixed(3), n: made.length, xs: made.map((b) => +b.x.toFixed(2)), sides: made.map((b) => b.side),
      px: +this.player.x.toFixed(2), dual: this.dual, twin: +this.twinTimer.toFixed(3), inFlight: this.playerBullets.length });
  };
  const join = g.joinDual.bind(g);
  g.joinDual = function (side) {
    const rec = { twinBefore: +this.twinTimer.toFixed(3), dualBefore: this.dual };
    join(side);
    rec.twinAfter = this.twinTimer; rec.dualAfter = this.dual;
    window.__joins.push(rec);
  };
})();
window.__h = {
  STEP: 1 / 120,
  clear() { const g = ${G}; g.enemyBullets = g.enemyBullets.filter((b) => b.boss); g.diveTimer = 99; g.capsule = g.__mine || null; },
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
  respawn() { return this.until(() => ${G}.player.alive, 8, () => this.clear()); },
  rescueDiveStarted() {
    const g = ${G};
    return this.until(() => g.capture.captive && g.capture.captive.phase === 'held' && g.enemies.some((e) => e.holding && e.rescue && e.state === 'diving'), 60,
      () => { this.clear(); g.player.x = 440; g.input.fire = false; });
  },
  rescue(keepFire) {
    const g = ${G};
    const ok = this.until(() => !g.capture.captive || g.capture.captive.phase === 'freed', 40, () => {
      this.clear(); g.player.invuln = Math.max(g.player.invuln, 0.5);
      const h = g.enemies.find((e) => e.holding && e.rescue && (e.state === 'diving' || e.state === 'returning'));
      if (h) { g.player.x = Math.max(30, Math.min(450, h.x)); g.input.fire = true; } else g.input.fire = false;
    });
    if (!keepFire) g.input.fire = false;
    return ok;
  },
  dock() { const g = ${G}; return this.until(() => !g.capture.captive, 15, () => this.clear()); },
  /** 캡슐을 플레이어 위쪽에서 떨어뜨려 실제 낙하·충돌로 먹게 한다 */
  catchCapsule(dx) {
    const g = ${G};
    g.capsule = g.__mine = { x: g.player.x + (dx || 0), y: 470, vy: 85, t: 0 }; // 기체(y≈570) 위에서 실제로 낙하해 겹침 판정으로 획득
    const got = this.until(() => g.capsule === null || g.capsule !== g.__mine, 6, () => { g.diveTimer = 99; g.enemyBullets = g.enemyBullets.filter((b) => b.boss); });
    g.__mine = null;
    return got;
  },
  /** sec 초 진행하며 일제 사격 기록을 반환 (캡슐이 떨어지거나 적 탄이 있으면 치움) */
  sample(sec, each) {
    window.__vol.length = 0;
    this.until(() => false, sec, () => { this.clear(); if (each) each(); });
    return window.__vol.slice();
  },
  state() {
    const g = ${G};
    return { dual: g.dual, twin: +g.twinTimer.toFixed(3), lives: g.lives, alive: g.player.alive, px: +g.player.x.toFixed(2), invuln: +g.player.invuln.toFixed(3), state: g.state, level: g.level };
  },
};
true`;

const groups = (vol) => {
  const out = {};
  for (const v of vol) {
    const k = `${v.dual ? 'dual' : 'single'}:${v.n}`;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
};
const only = (vol, n) => vol.length > 0 && vol.every((v) => v.n === n);
const gapsOk = (v) => {
  const xs = [...v.xs].sort((a, b) => a - b);
  return xs.every((x, i) => i === 0 || x - xs[i - 1] >= 8);
};

const record = { note: 'Chromium 에뮬레이션 (실제 Safari/iPhone 아님)', viewports: {} };

const VIEWPORTS = [
  { name: 'desktop', w: 1000, h: 900, mobile: false, dpr: 1, hitSide: 0 },
  { name: 'mobile390x844', w: 390, h: 844, mobile: true, dpr: 2, hitSide: 1 },
];

async function freshGame(vp) {
  await c.setViewport(vp.w, vp.h, vp.mobile, vp.dpr);
  await c.navigate(pageUrl('e2e=1'));
  await sleep(500);
  await ev(PAGE_HELPERS);
  await ev(`document.getElementById('btn-start').click(); true`);
  await sleep(300);
  await ev(`${T}.startAt(1); ${G}.player.invuln = 0; ${G}.lives = 3; true`);
  await ev('window.__h.settle()');
}

/** 실제 입력으로 발사 버튼/키를 누름 (데스크톱 Space, 휴대폰 발사 버튼 터치) */
async function pressFire(vp) {
  if (vp.mobile) {
    const r = await ev(`(() => { const b = document.querySelector('.touch-btn[data-action=fire]').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    await touch('touchStart', [{ x: r.x, y: r.y, id: 1 }]);
    vp._fire = r;
  } else await c.key('keyDown', 'Space');
  await sleep(80);
}
async function releaseFire(vp) {
  if (vp.mobile) await touch('touchEnd', []);
  else await c.key('keyUp', 'Space');
  await sleep(80);
}

for (const vp of VIEWPORTS) {
  const rec = (record.viewports[vp.name] = {});
  console.log(`\n── ${vp.name} · 순서 A: 듀얼 → 캡슐 ──`);
  await freshGame(vp);
  check(await ev('window.__h.capture()'), `${vp.name}: 빔 노출로 실제 포획`);
  check(await ev('window.__h.respawn()'), `${vp.name}: 새 기체 재투입`);
  check(await ev('window.__h.rescueDiveStarted()'), `${vp.name}: 캐리어가 구출 급강하 시작`);
  check(await ev('window.__h.rescue()'), `${vp.name}: 급강하 중 캐리어를 실제 사격으로 격추`);
  check(await ev('window.__h.dock()'), `${vp.name}: 풀려난 기체가 합류`);
  let st = await ev('window.__h.state()');
  check(st.dual === true && st.twin === 0, `${vp.name}: 듀얼 전투기 (엔진 전환), 캡슐 효과 없음`, st);
  await ev(`window.__h.until(() => ${G}.player.invuln <= 0, 3, () => window.__h.clear())`);
  const baseLives = (await ev('window.__h.state()')).lives;

  // 듀얼 2발 (캡슐 없음)
  await pressFire(vp);
  const inputF = await ev(`${G}.input.fire`);
  check(inputF === true, `${vp.name}: 실제 ${vp.mobile ? '발사 버튼 터치' : 'Space 키'} 입력으로 발사 유지`);
  let vol = await ev('window.__h.sample(1.2)');
  const meanGap = (v) => (v[v.length - 1].t - v[0].t) / (v.length - 1);
  rec.dual2 = { groups: groups(vol), first: vol[0], meanGap: meanGap(vol) };
  check(only(vol, 2) && vol.every((v) => v.dual && Math.abs(v.xs[1] - v.xs[0]) > 20), `${vp.name}: 듀얼 단독은 매 일제 사격 2발 (기체당 1발)`, groups(vol));

  // 캡슐 획득 → 듀얼 4발
  check(await ev('window.__h.catchCapsule(0)'), `${vp.name}: 낙하하는 캡슐을 실제 충돌로 획득`);
  st = await ev('window.__h.state()');
  check(st.twin > 11 && st.twin <= 12 && st.dual, `${vp.name}: 캡슐 타이머 12초`, st);
  const t0 = await ev(`${G}.time`);
  vol = await ev('window.__h.sample(1.5)');
  rec.dual4 = { groups: groups(vol), samples: vol.slice(0, 3) };
  check(only(vol, 4), `${vp.name}: 듀얼+캡슐은 매 일제 사격 4발`, groups(vol));
  check(vol.every((v) => new Set(v.xs).size === 4 && gapsOk(v)), `${vp.name}: 4발이 서로 떨어진 네 줄 (최소 간격 ≥ 8px)`, vol[0]);
  check(vol.every((v) => v.sides.filter((s) => s === 0).length === 2 && v.sides.filter((s) => s === 1).length === 2), `${vp.name}: 기체마다 정확히 2발 (소유 기체 0/1 각 2발)`, vol[0]);
  check(vol.every((v) => v.inFlight <= 8), `${vp.name}: 화면 위 탄 수 ≤ 8`, Math.max(...vol.map((v) => v.inFlight)));
  const gaps = vol.slice(1).map((v, i) => +(v.t - vol[i].t).toFixed(3));
  rec.dual4.cadence = { min: Math.min(...gaps), max: Math.max(...gaps), mean: meanGap(vol) };
  check(Math.min(...gaps) >= 0.17 - 0.01, `${vp.name}: 연사 간격은 기본(0.17초) 이상, 빨라지지 않음 (최소 ${Math.min(...gaps)}) — 지속 연사는 탄 수명×일제 상한으로 정해지며 듀얼 4발이 더 느려지지 않음은 단위 시험에서 쿨다운으로 검증`, gaps);
  // 스크린샷: 실제 루프가 발사를 계속하는 중
  await ev(`window.__h.clear(); ${G}.player.invuln = 0; true`);
  await sleep(450);
  const snap = await ev(`({ twin: ${G}.twinTimer, dual: ${G}.dual, bullets: ${G}.playerBullets.length, pb: ${G}.playerBullets.map((b) => ({ x: +b.x.toFixed(1), y: +b.y.toFixed(1), side: b.side })) })`);
  rec.screenshotState = snap;
  const shotFile = await c.screenshot(`twin-fire-4shot-${vp.name}`);
  rec.screenshot = shotFile.replace(root + '/', '');
  check(snap.dual && snap.bullets >= 4 && snap.twin > 0, `${vp.name}: 4발 스크린샷 장면 (탄 ${snap.bullets}발 비행 중)`, snap);

  // 재획득: 12초로 리셋, 발수 증가 없음
  await ev('window.__h.sample(2.5)');
  st = await ev('window.__h.state()');
  const before = st.twin;
  check(await ev('window.__h.catchCapsule(0)'), `${vp.name}: 캡슐 재획득`);
  st = await ev('window.__h.state()');
  check(st.twin > before + 1 && st.twin <= 12, `${vp.name}: 12초로 리셋 (${before.toFixed(2)} → ${st.twin})`, { before, st });
  vol = await ev('window.__h.sample(1.2)');
  check(only(vol, 4), `${vp.name}: 재획득해도 여전히 4발 (6·8발 아님)`, groups(vol));

  // 만료: 듀얼 4 → 2
  const expiry = await ev(`(() => {
    window.__vol.length = 0;
    const g = ${G};
    const start = g.time;
    const ok = window.__h.until(() => g.twinTimer <= 0, 14, () => window.__h.clear());
    const t = g.time - start;
    const after = window.__h.sample(2.5); // 만료 전에 떠 있던 탄이 빠져나갈 시간을 줌
    return { ok, t, after, dual: g.dual };
  })()`);
  rec.dual4Expiry = { remainingBeforeExpiry: expiry.t, after: groups(expiry.after) };
  check(expiry.ok && expiry.dual, `${vp.name}: 캡슐 만료 후에도 듀얼 유지`, expiry);
  check(only(expiry.after, 2), `${vp.name}: 만료 후 듀얼은 2발로 복귀`, groups(expiry.after));

  // 다시 먹고 실제 피격: 듀얼 4 → 한쪽 파괴 → 싱글 2
  check(await ev('window.__h.catchCapsule(0)'), `${vp.name}: 캡슐 다시 획득 (듀얼 4발 복귀)`);
  vol = await ev('window.__h.sample(1)');
  check(only(vol, 4), `${vp.name}: 다시 4발`, groups(vol));
  await ev(`window.__h.until(() => ${G}.player.invuln <= 0, 3, () => window.__h.clear())`);
  const prep = await ev(`(() => {
    const g = ${G};
    g.player.x = 240; // 위치 지정만
    const s = ${vp.hitSide};
    const xs = [g.player.x - 14, g.player.x + 14];
    const lives = g.lives;
    const twin = g.twinTimer;
    // 맞은 쪽 기체 위치에 적 탄 한 발을 둠 — 파괴/싱글 전환은 엔진 충돌 처리가 한다
    g.enemyBullets.push({ x: xs[s], y: 570, vx: 0, vy: 0, w: 5, h: 10, t: 0 });
    return { s, xs, lives, twin };
  })()`);
  await ev(`window.__vol.length = 0; (() => { const g = ${G}; for (let i = 0; i < 40 && g.dual; i++) ${T}.advance(1 / 120); return true; })()`);
  st = await ev('window.__h.state()');
  rec.sideHit = { prep, after: st };
  check(st.dual === false && st.alive, `${vp.name}: 실제 충돌로 ${vp.hitSide === 0 ? '왼쪽' : '오른쪽'} 기체 파괴 → 싱글`, st);
  check(st.lives === prep.lives, `${vp.name}: 예비 기체 소모 없음 (생명 ${prep.lives} → ${st.lives})`);
  check(Math.abs(st.px - prep.xs[1 - prep.s]) <= 2, `${vp.name}: 살아남은 기체 위치 (${st.px}) = 반대쪽 기체 위치 (${prep.xs[1 - prep.s]})`, st);
  check(st.twin > 0 && st.twin <= prep.twin, `${vp.name}: 캡슐 남은 시간 유지 (${st.twin}초)`, { st, prep });
  const stay = Math.abs(st.px - prep.xs[1 - prep.s]) <= 2 ? st.px : prep.xs[1 - prep.s];
  await ev(`${G}.player.x = ${stay}; true`);
  vol = await ev('window.__h.sample(2.5)'); // 4발 때 떠 있던 탄이 빠져나갈 시간을 줌 (탄 상한은 새 일제 크기 기준)
  rec.single2 = { groups: groups(vol), samples: vol.slice(0, 2) };
  check(only(vol, 2) && vol.every((v) => !v.dual), `${vp.name}: 남은 시간 동안 싱글 2발`, groups(vol));
  check(vol.every((v) => Math.abs(v.xs[0] - (v.px - 7)) < 0.5 && Math.abs(v.xs[1] - (v.px + 7)) < 0.5), `${vp.name}: 싱글 2발은 생존 기체 중심 ±7`, vol[0]);
  await ev('window.__h.clear(); true');
  await sleep(300);
  rec.single2.screenshot = (await c.screenshot(`twin-fire-single2-${vp.name}`)).replace(root + '/', '');
  const exp2 = await ev(`(() => {
    const g = ${G};
    const ok = window.__h.until(() => g.twinTimer <= 0, 14, () => { window.__h.clear(); g.player.invuln = Math.max(g.player.invuln, 1); });
    return { ok, after: window.__h.sample(2.5) };
  })()`);
  check(exp2.ok && only(exp2.after, 1), `${vp.name}: 싱글 캡슐 만료 후 1발`, groups(exp2.after));
  await releaseFire(vp);

  // ── 순서 B ──
  console.log(`\n── ${vp.name} · 순서 B: 싱글 캡슐 → 구출 → 듀얼 ──`);
  await freshGame(vp);
  check(await ev('window.__h.capture()'), `${vp.name}/B: 실제 포획`);
  check(await ev('window.__h.respawn()'), `${vp.name}/B: 재투입`);
  check(await ev('window.__h.rescueDiveStarted()'), `${vp.name}/B: 구출 급강하 시작`);
  await ev(`${G}.player.invuln = Math.max(${G}.player.invuln, 5); window.__joins.length = 0; true`);
  check(await ev('window.__h.catchCapsule(0)'), `${vp.name}/B: 싱글 상태에서 캡슐 실제 획득 (포획 장면 중)`);
  st = await ev('window.__h.state()');
  check(st.twin > 0 && st.dual === false, `${vp.name}/B: 싱글 + 캡슐`, st);
  await ev(`${G}.input.fire = true; true`);
  vol = await ev('window.__h.sample(0.6)');
  check(only(vol, 2) && vol.every((v) => !v.dual), `${vp.name}/B: 싱글 캡슐은 2발`, groups(vol));
  check(await ev('window.__h.rescue(true)'), `${vp.name}/B: 급강하 중 캐리어를 실제 사격으로 격추`);
  const twinFreed = await ev(`${G}.twinTimer`);
  check(await ev('window.__h.dock()'), `${vp.name}/B: 합류 완료`);
  const joins = await ev('window.__joins.slice()');
  st = await ev('window.__h.state()');
  rec.orderB = { twinBeforeJoin: joins[0] && joins[0].twinBefore, joins, after: st };
  check(joins.length === 1 && joins[0].dualBefore === false && joins[0].dualAfter === true, `${vp.name}/B: 실제 합체 전환이 정확히 한 번 일어남`, joins);
  check(joins[0] && joins[0].twinBefore > 0 && joins[0].twinAfter === 0, `${vp.name}/B: 합체 직전 캡슐 효과 ${joins[0] && joins[0].twinBefore}초 → 합체 직후 0`, joins);
  check(st.dual && st.twin === 0, `${vp.name}/B: 듀얼, 캡슐 효과 없음`, st);
  await ev(`${G}.input.fire = true; true`);
  vol = await ev('window.__h.sample(1)');
  check(only(vol, 2) && vol.every((v) => v.dual), `${vp.name}/B: 합체 뒤 듀얼 2발 (4발 아님)`, groups(vol));
  await ev(`${G}.input.fire = false; true`);
}

check(c.errors.length === 0, '콘솔/예외 오류 없음', c.errors);
writeFileSync(join(shotDir, 'twin-fire-e2e.json'), JSON.stringify({ failures, total: results.length, results, record }, null, 1));
console.log(`\n${results.length - failures}/${results.length} 통과, 실패 ${failures}`);
await c.close();
process.exit(failures ? 1 : 0);
