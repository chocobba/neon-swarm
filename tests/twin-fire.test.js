'use strict';
/*
 * 트윈 샷 캡슐 발사 규칙 — 실제 Game 엔진(발사·갱신·충돌·포획/구출 전환)을 헤드리스로 구동하는 시험.
 *
 *   싱글 1발 · 싱글+캡슐 2발 · 듀얼 2발(기체당 1발) · 듀얼+캡슐 4발(기체당 2발)
 *   캡슐은 12초, 다시 먹으면 12초로 리셋(중첩 없음), 연사 간격은 항상 기본값,
 *   듀얼로 합체하는 순간 먼저 먹은 캡슐은 사라지고, 듀얼 한쪽이 파괴되면 남은 시간 동안 싱글 2발.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { L, STEP, makeEnv, run, runUntil, settle, getCaptured, shootRescue, dockCaptive, clearEnemyShots } = require('./sim-helpers.js');
const { TWIN_DURATION, FIRE_COOLDOWN, MAX_VOLLEYS, TWIN_SPREAD, DUAL_HIT_INVULN, START_LIVES } = require('../js/game.js');

const Y = L.PLAYER_Y;

function singleEnv(seed) {
  const env = makeEnv({ seed });
  env.game.start();
  env.game.player.invuln = 0;
  return env;
}

function capturedEnv(seed) {
  const env = makeEnv({ seed });
  env.game.startAtLevel(1);
  env.game.player.invuln = 0;
  settle(env);
  env.game.player.invuln = 0;
  getCaptured(env);
  return env;
}

/** 포획 → 재투입 → 구출 → 합류를 실제 흐름으로 거쳐 듀얼이 된 환경 */
function dualEnv(seed) {
  const env = capturedEnv(seed);
  assert.ok(shootRescue(env) >= 0, 'rescue happened');
  assert.ok(dockCaptive(env) >= 0, 'docked');
  assert.equal(env.game.dual, true);
  env.game.capsule = null;
  return env;
}

/** 실제 캡슐 낙하 → 기체 상자와의 겹침 → updateCapsule 의 획득 경로 */
function pickCapsule(game, dx = 0) {
  game.capsule = { x: game.player.x + dx, y: Y, vy: 0, t: 0 };
  game.updateCapsule(STEP);
  assert.equal(game.capsule, null, 'capsule collected');
}

/** 한 번 사격해서 나온 탄 */
function volley(game) {
  game.playerBullets = [];
  game.player.cooldown = 0;
  game.firePlayer();
  return game.playerBullets.slice();
}

/** 시험 대상(발사)만 분리: 적 탄·급강하·우연히 떨어지는 캡슐을 제거하고 무적 유지 */
function quiet(g) {
  clearEnemyShots(g);
  g.capsule = null;
  g.player.invuln = 1;
}

const xsOf = (bs) => bs.map((b) => b.x).sort((a, b) => a - b);

test('일제 사격 탄 수: 싱글 1 · 싱글+캡슐 2 · 듀얼 2 · 듀얼+캡슐 4', () => {
  const s = singleEnv(1).game;
  assert.equal(volley(s).length, 1);
  assert.equal(s.stats.shots, 1);
  pickCapsule(s);
  assert.equal(volley(s).length, 2);
  assert.equal(s.stats.shots, 3);

  const d = dualEnv(2).game;
  d.twinTimer = 0;
  assert.equal(volley(d).length, 2);
  pickCapsule(d);
  assert.equal(volley(d).length, 4);
  assert.equal(d.shotsPerVolley(), 4);
});

test('총구 위치: 싱글 ±7, 듀얼은 기체 중심에서 계산한 서로 떨어진 4개이며 소유 기체가 구분된다', () => {
  const s = singleEnv(3).game;
  s.player.x = 240;
  pickCapsule(s);
  assert.deepEqual(xsOf(volley(s)), [240 - TWIN_SPREAD, 240 + TWIN_SPREAD]);

  const d = dualEnv(4).game;
  d.player.x = 240;
  pickCapsule(d);
  const bs = volley(d);
  const [left, right] = L.playerPartsX(240, true);
  const mine = (side) => xsOf(bs.filter((b) => b.side === side));
  assert.deepEqual(mine(0), [left - TWIN_SPREAD, left + TWIN_SPREAD]);
  assert.deepEqual(mine(1), [right - TWIN_SPREAD, right + TWIN_SPREAD]);
  const xs = xsOf(bs);
  assert.equal(new Set(xs).size, 4);
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= 2 * 4, `gap ${xs[i] - xs[i - 1]} ≥ two bullet widths`);
  // 듀얼 2발(캡슐 없음)은 각 기체 중심 한 발씩
  d.twinTimer = 0;
  const base = volley(d);
  assert.deepEqual(xsOf(base), [left, right]);
  assert.deepEqual(base.map((b) => b.side).sort(), [0, 1]);
});

test('이동 범위 양 끝에서도 모든 탄이 넓어진 기체 폭 안, 화면 안에서 나온다', () => {
  const d = dualEnv(5).game;
  pickCapsule(d);
  const r = L.playerXRange(true);
  for (const x of [r.min, r.max, L.WIDTH / 2, r.min + 1, r.max - 1]) {
    d.player.x = x;
    const bs = volley(d);
    assert.equal(bs.length, 4);
    for (const b of bs) {
      assert.ok(b.x >= x - L.DUAL_HALF_W && b.x <= x + L.DUAL_HALF_W, `bullet ${b.x} inside ship at x=${x}`);
      assert.ok(b.x - 2 >= 0 && b.x + 2 <= L.WIDTH, `bullet ${b.x} on screen`);
    }
    // 가운데 틈(두 기체 사이)에는 탄이 없음: 두 기체 중심 사이 구간에 총구가 없다
    const [l, rr] = L.playerPartsX(x, true);
    assert.ok(bs.every((b) => Math.abs(b.x - (l + rr) / 2) > 1), 'nothing spawns from the centre gap');
  }
  // 싱글 캡슐도 가장자리에서 화면 안
  const s = singleEnv(6).game;
  pickCapsule(s);
  for (const x of [L.playerXRange(false).min, L.playerXRange(false).max]) {
    s.player.x = x;
    for (const b of volley(s)) assert.ok(b.x - 2 >= 0 && b.x + 2 <= L.WIDTH);
  }
});

test('캡슐을 다시 먹으면 12초로 리셋될 뿐 발수는 늘지 않는다 (싱글 2 · 듀얼 4 상한)', () => {
  assert.equal(TWIN_DURATION, 12);
  const sEnv = singleEnv(7);
  const s = sEnv.game;
  pickCapsule(s);
  assert.equal(s.twinTimer, 12);
  run(sEnv, 5, quiet);
  assert.ok(s.twinTimer < 8 && s.twinTimer > 6.9);
  pickCapsule(s);
  assert.equal(s.twinTimer, 12, 'refreshed to 12, not 19');
  pickCapsule(s);
  assert.equal(volley(s).length, 2, 'never 4 for a single');

  const d = dualEnv(8).game;
  pickCapsule(d);
  pickCapsule(d);
  pickCapsule(d);
  assert.equal(d.twinTimer, 12);
  assert.equal(volley(d).length, 4, 'never 6 or 8');
});

test('연사 간격은 기본값 그대로: 싱글·싱글+캡슐·듀얼·듀얼+캡슐의 일제 사격 횟수가 같다', () => {
  /** 3초간 발사 키를 누른 채 일제 사격 횟수를 셈. 탄은 매 스텝 지워 상한이 아니라 순수 쿨다운만 측정 */
  function countVolleys(env, twin) {
    const g = env.game;
    g.input.fire = true;
    const per = (twin ? 2 : 1) * (g.dual ? 2 : 1);
    const before = g.stats.shots;
    run(env, 3, (gg) => {
      quiet(gg);
      if (twin) gg.twinTimer = 5;
      else gg.twinTimer = 0;
      gg.playerBullets = [];
    });
    return { per, n: (g.stats.shots - before) / per };
  }
  const a = countVolleys(singleEnv(9), false);
  const b = countVolleys(singleEnv(9), true);
  const c = countVolleys(dualEnv(9), false);
  const d = countVolleys(dualEnv(9), true);
  assert.deepEqual([a.per, b.per, c.per, d.per], [1, 2, 2, 4]);
  assert.ok(a.n >= 3 / FIRE_COOLDOWN - 2, `fires at the base rate (${a.n} volleys in 3s)`);
  assert.equal(b.n, a.n);
  assert.equal(c.n, a.n);
  assert.equal(d.n, a.n);
  // 한 번 쏘면 쿨다운은 항상 FIRE_COOLDOWN
  const g = dualEnv(10).game;
  pickCapsule(g);
  volley(g);
  assert.equal(g.player.cooldown, FIRE_COOLDOWN);
});

test('탄 상한(일제 2회 × 일제당 발수)은 유지되고 부분 발사 없이 통째로만 나간다', () => {
  assert.equal(MAX_VOLLEYS, 2);
  for (const cfg of ['single1', 'single2', 'dual2', 'dual4']) {
    const env = cfg.startsWith('dual') ? dualEnv(11) : singleEnv(11);
    const g = env.game;
    if (cfg.endsWith('4') || cfg === 'single2') pickCapsule(g);
    else g.twinTimer = 0;
    const per = g.shotsPerVolley();
    const cap = MAX_VOLLEYS * per;
    // 자리가 per-1 칸만 남으면 아무것도 안 나감 (부분 발사 없음)
    g.playerBullets = Array.from({ length: cap - per + 1 }, (_, i) => ({ x: 100 + i * 10, y: 300, w: 4, h: 14, vy: -560, side: null }));
    g.player.cooldown = 0;
    const len = g.playerBullets.length;
    g.firePlayer();
    if (per === 1) assert.equal(g.playerBullets.length, cap, `${cfg}: one free slot is enough`);
    else {
      assert.equal(g.playerBullets.length, len, `${cfg}: ${len} bullets + ${per} > ${cap} → no partial volley`);
      assert.equal(g.player.cooldown, 0, 'failed volley does not consume cooldown');
    }
    // 연사: 매 발사마다 탄 수는 항상 per 만큼 증가, 상한 초과 없음
    g.playerBullets = [];
    g.input.fire = true;
    let maxLen = 0;
    let lastLen = 0;
    let fired = 0;
    run(env, 4, (gg) => {
      quiet(gg);
      if (gg.twinTimer > 0) gg.twinTimer = 5;
      const grew = gg.playerBullets.length - lastLen;
      lastLen = gg.playerBullets.length;
      if (grew > 0) {
        assert.equal(grew % per, 0, `${cfg}: only whole volleys (+${grew})`);
        fired++;
      }
      maxLen = Math.max(maxLen, gg.playerBullets.length);
    });
    assert.ok(maxLen <= cap, `${cfg}: cap ${maxLen} ≤ ${cap}`);
    assert.ok(maxLen >= cap - per + 1 && fired >= 3, `${cfg}: sustained fire reaches ${maxLen}`);
  }
});

test('캡슐은 12초 뒤 끝난다: 듀얼 4→2발, 싱글 2→1발', () => {
  const s = singleEnv(12);
  pickCapsule(s.game);
  run(s, 11.5, quiet);
  assert.ok(s.game.twinTimer > 0);
  assert.equal(volley(s.game).length, 2);
  run(s, 0.6, quiet);
  assert.equal(s.game.twinTimer, 0);
  assert.equal(volley(s.game).length, 1);

  const d = dualEnv(12);
  pickCapsule(d.game);
  assert.equal(volley(d.game).length, 4);
  run(d, 12.1, quiet);
  assert.equal(d.game.dual, true);
  assert.equal(d.game.twinTimer, 0);
  assert.equal(volley(d.game).length, 2);
});

test('싱글에서 캡슐을 먼저 먹고 실제 구출·합류하면 효과가 사라져 듀얼 2발이다 (4발이 합체를 통과하지 않음)', () => {
  const env = capturedEnv(13);
  const g = env.game;
  // 포획 장면 중에는 플레이어가 아직 없다: 재투입 뒤 캡슐 획득
  assert.ok(runUntil(env, (x) => x.player.alive, 8, clearEnemyShots) >= 0);
  assert.ok(g.capture.captive);
  g.player.invuln = 999;
  pickCapsule(g);
  assert.equal(g.twinTimer, 12);
  assert.equal(volley(g).length, 2, 'single twin while captive is held');
  assert.equal(g.dual, false);
  // 실제 구출 급강하 격추 → 풀려남 → 합류
  assert.ok(shootRescue(env) >= 0);
  assert.ok(dockCaptive(env) >= 0);
  assert.equal(g.dual, true);
  assert.equal(g.twinTimer, 0, 'twin effect cleared at the real join');
  assert.equal(volley(g).length, 2, 'dual 2 shots, one per fighter');
  assert.equal(g.playerBullets.length, 2);
});

test('구출된 기체가 날아와 합류하는 도중(freed)에 먹은 캡슐도 합류 순간 사라진다', () => {
  const env = capturedEnv(14);
  const g = env.game;
  assert.ok(runUntil(env, (x) => x.player.alive, 8, clearEnemyShots) >= 0);
  g.player.invuln = 999;
  assert.ok(shootRescue(env) >= 0);
  assert.equal(g.dual, false, 'still docking');
  assert.ok(g.capture.captive && g.capture.captive.phase === 'freed');
  pickCapsule(g);
  assert.equal(g.twinTimer, 12);
  assert.equal(volley(g).length, 2);
  assert.ok(dockCaptive(env) >= 0);
  assert.equal(g.dual, true);
  assert.equal(g.twinTimer, 0);
  assert.equal(volley(g).length, 2);
});

test('합체한 뒤에 캡슐을 먹으면 듀얼 4발이다 (먹는 순서에 따른 차이)', () => {
  const d = dualEnv(15).game;
  assert.equal(volley(d).length, 2);
  pickCapsule(d);
  assert.equal(volley(d).length, 4);
});

test('이미 듀얼일 때 관련 없는 joinDual 호출은 캡슐 효과를 지우지 않는다', () => {
  const env = dualEnv(16);
  const d = env.game;
  pickCapsule(d);
  const left = d.twinTimer;
  d.joinDual(1);
  d.joinDual(-1);
  assert.equal(d.twinTimer, left);
  assert.equal(volley(d).length, 4);
  // 프레임마다 지워지지 않는다
  run(env, 1, quiet);
  assert.ok(d.twinTimer > 10 && d.twinTimer < left);
});

test('듀얼 4발 중 어느 쪽이든 실제 피격으로 한쪽이 파괴되면 남은 시간 동안 싱글 2발이고 생명·캡슐은 그대로다', () => {
  for (const side of [0, 1]) {
    const env = dualEnv(17 + side);
    const g = env.game;
    pickCapsule(g);
    g.player.x = 240;
    g.player.invuln = 0;
    g.enemyBullets = [];
    g.diveTimer = 99;
    run(env, 2, (gg) => {
      gg.player.invuln = 0;
      gg.enemyBullets = [];
    });
    const remaining = g.twinTimer;
    assert.ok(remaining > 9 && remaining < 11);
    g.player.invuln = 0;
    const px = g.player.x;
    const xs = L.playerPartsX(px, true);
    const lives = g.lives;
    // 실제 충돌 경로: 맞은 기체 위치에 적 탄
    g.enemyBullets = [{ x: xs[side], y: Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 }];
    g.handleCollisions();
    assert.equal(g.dual, false, `side ${side} destroyed`);
    assert.equal(g.lives, lives, 'no reserve life consumed');
    assert.equal(g.player.alive, true);
    assert.equal(g.twinTimer, remaining, 'timer untouched by the damage');
    assert.equal(g.player.x, xs[1 - side], 'survivor stays where it was (not the destroyed side)');
    const bs = volley(g);
    assert.equal(bs.length, 2, 'survivor is a single twin');
    assert.deepEqual(xsOf(bs), [xs[1 - side] - TWIN_SPREAD, xs[1 - side] + TWIN_SPREAD]);
    assert.ok(bs.every((b) => b.side === null));
    // 남은 시간이 끝나면 1발
    g.player.invuln = 1;
    run(env, remaining + 0.2, (gg) => {
      quiet(gg);
    });
    assert.equal(g.twinTimer, 0);
    assert.equal(volley(g).length, 1);
    assert.ok(DUAL_HIT_INVULN > 0);
  }
});

test('일반 사망·포획·새 게임·타이틀 복귀는 캡슐 효과를 정리한다', () => {
  // 싱글 사망
  let g = singleEnv(21).game;
  pickCapsule(g);
  g.killPlayer();
  assert.equal(g.twinTimer, 0);
  // 듀얼+캡슐 상태에서 (듀얼 해제 없이) 일반 사망 경로
  g = dualEnv(22).game;
  pickCapsule(g);
  g.killPlayer();
  assert.equal(g.twinTimer, 0);
  assert.equal(g.dual, false);
  // 포획으로 기체를 잃을 때
  g = singleEnv(23).game;
  pickCapsule(g);
  assert.equal(g.consumeFighterForCapture(), true);
  assert.equal(g.twinTimer, 0);
  // 새 게임 / 타이틀 복귀
  g = dualEnv(24).game;
  pickCapsule(g);
  g.quitToTitle();
  assert.equal(g.twinTimer, 0);
  g.start();
  assert.equal(g.twinTimer, 0);
  assert.equal(g.lives, START_LIVES);
  assert.equal(volley(g).length, 1);
  g.twinTimer = 7;
  g.start();
  assert.equal(g.twinTimer, 0);
});

test('4발 탄도 정확도·충돌은 그대로: 각 탄이 자기 위치의 적을 맞히고 맞은 탄만 소모된다', () => {
  const env = dualEnv(25);
  const g = env.game;
  pickCapsule(g);
  g.player.x = 240;
  g.enemyBullets = [];
  const drones = g.enemies.filter((e) => e.type === 'drone');
  assert.ok(drones.length >= 4);
  const bs = volley(g);
  assert.equal(bs.length, 4);
  // 실제 편대의 드론 4기를 각각 네 탄 경로 바로 앞으로 옮김 (나머지 적은 화면 밖 편대에 둔 채 충돌 판정만 실행)
  g.enemies = drones.slice(0, 4);
  g.enemies.forEach((e, i) => {
    e.state = 'formation';
    e.x = bs[i].x;
    e.y = bs[i].y - 4;
  });
  const kills = g.stats.kills;
  const score = g.score;
  g.handleCollisions();
  assert.equal(g.stats.kills, kills + 4, 'each of the four bullets killed its own drone');
  assert.equal(g.score, score + 4 * L.ENEMY_TYPES.drone.score * 1, 'score counted once per kill');
  assert.equal(g.playerBullets.length, 0, 'all four consumed exactly once');
  // 빗나간 탄은 소모되지 않음
  g.enemies = [];
  volley(g);
  g.handleCollisions();
  assert.equal(g.playerBullets.length, 4);
});

test('HUD가 싱글 캡슐(×2) · 듀얼(2발) · 듀얼+캡슐(4발)을 구별해 표시하고 카드 좌표는 유한하다', () => {
  const { makeStubContext } = require('./helpers.js');
  function hudTexts(game) {
    const log = { calls: {}, badArgs: [] };
    const texts = [];
    const base = makeStubContext(log);
    const ctx = new Proxy(base, {
      get: (t, p) => (p === 'fillText' ? (s) => texts.push(String(s)) : t[p]),
      set: (t, p, v) => ((t[p] = v), true),
    });
    game.render(ctx);
    assert.deepEqual(log.badArgs, []);
    return texts;
  }
  const s = singleEnv(31).game;
  assert.ok(!hudTexts(s).some((t) => /트윈|듀얼/.test(t)), 'plain single: no card');
  pickCapsule(s);
  const single2 = hudTexts(s);
  assert.ok(single2.includes('트윈 샷 ×2') && !single2.some((t) => t.startsWith('듀얼')), 'single twin → ×2 only');

  const d = dualEnv(32).game;
  const dual2 = hudTexts(d);
  assert.ok(dual2.includes('듀얼 2발') && !dual2.some((t) => t.startsWith('트윈')), 'dual → 2 shots, no twin card');
  pickCapsule(d);
  const dual4 = hudTexts(d);
  assert.ok(dual4.includes('듀얼 4발') && dual4.includes('트윈 샷 ×4'), 'dual + capsule → 4 shots');
  for (const k of [1, 1.3]) {
    d.hudScale = k;
    hudTexts(d);
  }
});
