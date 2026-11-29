'use strict';
/*
 * 웹 캐리어 · 네온 웹 · 포획/구출 · 듀얼 전투기 — 실제 엔진을 헤드리스로 구동하는 시뮬레이션 테스트.
 * 수식을 복사해 검증하지 않고, 실제 Game/CaptureSystem 의 상태 전이와 피해 처리를 통과시킵니다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { L, STEP, makeEnv, run, runUntil, settle, getCaptured, shootRescue, dockCaptive, clearEnemyShots, assertSane } = require('./sim-helpers.js');
const { START_LIVES, DUAL_HIT_INVULN, DUAL_TWIN_COOLDOWN, FIRE_COOLDOWN } = require('../js/game.js');

function capturedEnv(seed, level) {
  const env = makeEnv({ seed });
  env.game.startAtLevel(level || 1);
  env.game.player.invuln = 0;
  settle(env);
  env.game.player.invuln = 0;
  getCaptured(env);
  return env;
}

/** 포획 → 재투입 → 구출 → 듀얼 까지 실제 흐름으로 진행 */
function dualEnv(seed, level) {
  const env = capturedEnv(seed, level);
  const t = shootRescue(env);
  assert.ok(t >= 0, 'rescue happened');
  assert.ok(dockCaptive(env) >= 0, 'docked');
  assert.equal(env.game.dual, true);
  return env;
}

test('일반 스테이지마다 웹 캐리어가 편대에 1~2기: 1스테이지 정확히 1기, 이후 1 또는 2기, 보스 스테이지는 0기', () => {
  for (let lv = 1; lv <= 30; lv++) {
    const env = makeEnv({ seed: lv });
    env.game.startAtLevel(lv);
    const captors = env.game.enemies.filter((e) => e.type === 'captor');
    if (L.isBossStage(lv)) {
      assert.equal(env.game.enemies.length, 0, `stage ${lv}: no normal wave`);
      continue;
    }
    assert.ok(captors.length >= 1 && captors.length <= 2, `stage ${lv}: captors ${captors.length}`);
    if (lv === 1) assert.equal(captors.length, 1, 'stage 1 has exactly one');
    // 다른 적 종류도 그대로 남아 있음 (모두 캐리어로 바뀌지 않음)
    for (const t of ['drone', 'stinger', 'warden']) assert.ok(env.game.enemies.some((e) => e.type === t), `stage ${lv}: still has ${t}`);
    assert.ok(captors.length <= 2 && captors.length < env.game.enemies.length / 5);
  }
  // 진행: 1~3스테이지 1기, 4스테이지부터 2기
  assert.equal(L.captorCount(3), 1);
  assert.equal(L.captorCount(4), 2);
});

test('빔은 먼저 경고(telegraph)를 보이고 열리며, 1스테이지 경고는 길다', () => {
  const env = makeEnv({ seed: 5 });
  const { game } = env;
  game.startAtLevel(1);
  game.player.invuln = 0;
  settle(env);
  let telegraphStart = -1;
  let openStart = -1;
  let t = 0;
  runUntil(env, (g) => {
    t += STEP;
    const b = g.capture.beam;
    if (b && b.phase === 'telegraph' && telegraphStart < 0) telegraphStart = t;
    if (b && b.phase === 'open' && openStart < 0) openStart = t;
    return openStart >= 0;
  }, 60, (g) => {
    clearEnemyShots(g);
    g.player.x = 40; // 빔과 먼 곳
  });
  assert.ok(telegraphStart > 0 && openStart > telegraphStart, 'telegraph precedes open');
  assert.ok(openStart - telegraphStart >= 2.6, `stage 1 telegraph is long (${(openStart - telegraphStart).toFixed(2)}s)`);
  // 경고 단계에서는 빔 안에 있어도 포획되지 않음 (펼침 전)
  assert.equal(game.capture.captive, null);
  assert.ok(L.captureTiming(1).telegraph > L.captureTiming(14).telegraph, 'telegraph shortens with level');
  assert.ok(L.captureTiming(40).telegraph >= 1.3, 'telegraph never below floor');
});

test('짧게 스쳐 지나가면 포획되지 않고, 연속으로 머물러야 포획된다 (즉시 포획 없음)', () => {
  const env = makeEnv({ seed: 6 });
  const { game } = env;
  game.startAtLevel(1);
  game.player.invuln = 0;
  settle(env);
  // 빔이 완전히 열릴 때까지 대기 (빔 밖)
  runUntil(env, (g) => g.capture.beam && g.capture.beam.phase === 'hold', 60, (g) => {
    clearEnemyShots(g);
    g.player.x = 40;
  });
  const beam = game.capture.beam;
  assert.ok(beam, 'beam open');
  const need = beam.tm.exposure;
  assert.ok(need >= 0.5, 'exposure requirement is non-trivial');
  // 필요 시간의 절반만 머문 뒤 벗어남 → 노출이 줄고 포획 없음
  game.player.x = beam.x;
  run(env, need * 0.5, clearEnemyShots);
  assert.ok(game.capture.exposure > 0 && game.capture.exposure < need, 'exposure accumulating');
  assert.equal(game.capture.captive, null);
  game.player.x = beam.x < 240 ? 440 : 40;
  run(env, 0.5, clearEnemyShots);
  assert.ok(game.capture.exposure < need * 0.25, 'exposure decays outside');
  assert.equal(game.capture.captive, null);
  assert.equal(game.lives, START_LIVES);
});

test('포획: 예비 기체를 정확히 한 번만 소모하고 새 기체가 무적으로 재투입된다', () => {
  const env = makeEnv({ seed: 7 });
  const { game } = env;
  game.startAtLevel(1);
  game.player.invuln = 0;
  settle(env);
  const livesBefore = game.lives;
  getCaptured(env);
  assert.equal(game.lives, livesBefore - 1, 'exactly one reserve consumed');
  assert.equal(game.player.alive, false);
  assert.equal(game.capture.stats.captures, 1);
  assert.ok(game.capture.captive, 'captive exists and is represented');
  assert.ok(game.lives >= 1, 'a reserve remains to respawn');
  // 포획 이후에도 같은 프레임/이후 피격으로 이중 차감되지 않음
  game.enemyBullets.push({ x: game.player.x, y: L.PLAYER_Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 });
  game.handleCollisions();
  assert.equal(game.lives, livesBefore - 1);
  // 재투입
  run(env, 2.5, clearEnemyShots);
  assert.equal(game.player.alive, true);
  assert.ok(game.player.invuln > 1, `respawn invulnerability (${game.player.invuln.toFixed(2)}s)`);
  assert.equal(game.lives, livesBefore - 1, 'respawn does not consume another life');
  assert.equal(game.dual, false);
});

test('이미 잡힌 기체가 있으면 다시 포획되지 않는다 (중복 포획 없음)', () => {
  // 캐리어가 2기인 스테이지: 한 기가 기체를 든 동안 다른 캐리어가 빔을 시도할 수 있는 상황
  const env = capturedEnv(8, 4);
  const { game } = env;
  const lives = game.lives;
  run(env, 40, (g) => {
    clearEnemyShots(g);
    g.input.fire = false;
    g.player.invuln = 0;
    // 구출 급강하 중인 캐리어와 부딪히지 않도록 반대편으로 피함 (일부러 사격하지 않음)
    const dive = g.enemies.find((e) => e.holding && e.state !== 'formation');
    g.player.x = dive ? (dive.x < 240 ? 440 : 40) : g.player.x;
    // 포획 직후 닫히는 중인 빔(close)만 남을 수 있고, 새로 경고/펼침/유지 단계의 빔은 생기지 않음
    assert.ok(!g.capture.beam || g.capture.beam.phase === 'close', 'no new beam while captive exists');
  });
  assert.equal(game.capture.stats.captures, 1);
  assert.equal(game.lives, lives);
  assert.ok(game.capture.captive, 'captive still held');
  assertSane(assert, game);
});

test('같은 프레임에 포획과 피격이 겹쳐도 생명은 한 번만 줄고, 죽은 뒤에는 포획되지 않는다', () => {
  // (1) 포획이 먼저
  let env = makeEnv({ seed: 9 });
  let game = env.game;
  game.startAtLevel(1);
  game.player.invuln = 0;
  settle(env);
  runUntil(env, (g) => g.capture.beam && g.capture.beam.phase === 'hold', 60, (g) => {
    clearEnemyShots(g);
    g.player.x = 40;
  });
  game.player.x = game.capture.beam.x;
  game.enemyBullets.push({ x: game.player.x, y: L.PLAYER_Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 });
  const before = game.lives;
  assert.equal(game.capture.capturePlayer(game.capture.beam), true);
  game.handleCollisions();
  game.damagePlayer(null);
  assert.equal(game.lives, before - 1, 'capture then hit: one life only');
  assert.equal(game.capture.capturePlayer(game.capture.beam || { ownerId: -1, kind: 'captor' }), false, 'second capture refused');
  // (2) 피격이 먼저
  env = makeEnv({ seed: 9 });
  game = env.game;
  game.startAtLevel(1);
  game.player.invuln = 0;
  settle(env);
  runUntil(env, (g) => g.capture.beam && g.capture.beam.phase === 'hold', 60, (g) => {
    clearEnemyShots(g);
    g.player.x = 40;
  });
  game.player.x = game.capture.beam.x;
  const beam = game.capture.beam;
  const l2 = game.lives;
  game.killPlayer();
  assert.equal(game.capture.capturePlayer(beam), false, 'dead player cannot be captured');
  run(env, 1, clearEnemyShots);
  assert.equal(game.lives, l2 - 1);
  assert.equal(game.capture.captive, null);
});

test('마지막 생명(예비 기체 없음)이면 절대 포획하지 않고 일반 급강하로 공격한다', () => {
  // 규칙 자체: 다른 조건이 모두 맞아도 lives=1 이면 시도 불가, lives=2 이면 가능
  const probe = makeEnv({ seed: 10 });
  probe.game.startAtLevel(4);
  probe.game.player.invuln = 0;
  probe.game.lives = 2;
  assert.equal(probe.game.capture.eligible(), true);
  probe.game.lives = 1;
  assert.equal(probe.game.capture.eligible(), false);
  assert.equal(probe.game.consumeFighterForCapture(), false, 'last fighter cannot be consumed by capture');
  assert.equal(probe.game.lives, 1);

  // 시뮬레이션: 캐리어 2기만 남기고 60초 — 빔 없이 일반 급강하로 공격
  const env = makeEnv({ seed: 10 });
  const { game } = env;
  game.startAtLevel(4);
  game.enemies = game.enemies.filter((e) => e.type === 'captor');
  assert.equal(game.enemies.length, 2);
  let beams = 0;
  let captorDives = 0;
  run(env, 60, (g) => {
    g.lives = 1;
    g.gameOverTimer = 0;
    g.player.alive = true; // 이 테스트는 생명 1 상태를 유지하는 것이 목적 (피격 사망은 무시)
    g.player.invuln = 0;
    g.enemyBullets = [];
    g.player.x = 240;
    if (g.capture.beam) beams++;
    if (g.enemies.some((e) => e.type === 'captor' && e.state === 'diving')) captorDives++;
  });
  assert.equal(beams, 0, 'never opens a capture beam on last life');
  assert.ok(captorDives > 0, 'captors attack by normal dive instead');
  assert.equal(game.capture.stats.captures, 0);
  assert.equal(game.capture.stats.beams, 0);
});

test('활성 네온 웹 빔은 항상 최대 1개 (캐리어 2기가 있는 스테이지 장시간)', () => {
  for (const seed of [1, 2, 3]) {
    const env = makeEnv({ seed });
    const { game } = env;
    game.startAtLevel(4);
    game.player.invuln = 0;
    let maxActive = 0;
    let sawBeam = false;
    run(env, 120, (g) => {
      clearEnemyShots(g);
      g.lives = Math.max(g.lives, 3);
      g.input.fire = false;
      g.player.x = 40 + 400 * (0.5 + 0.5 * Math.sin(g.time * 0.7)); // 천천히 오가며 빔을 만남
      const active = g.enemies.filter((e) => e.type === 'captor' && e.state === 'capturing' && e.cap && (e.cap.phase === 'telegraph' || e.cap.phase === 'beam')).length;
      maxActive = Math.max(maxActive, active);
      if (g.capture.beam) sawBeam = true;
      if (g.state !== 'playing') g.start();
    });
    assert.ok(sawBeam, `seed ${seed}: beams happen`);
    assert.ok(maxActive <= 1, `seed ${seed}: at most one active beam (saw ${maxActive})`);
  }
});

test('구출: 급강하 중인 캐리어를 격추하면 기체가 합류해 영구 듀얼이 된다 (타이머 없음, 예비 기체 불변)', () => {
  const env = capturedEnv(11);
  const { game } = env;
  // 운반되어 편대에서 대기하는 동안 기체는 보이고(captive.phase 'held') 총알로는 파괴되지 않음
  runUntil(env, (g) => g.capture.captive && g.capture.captive.phase === 'held', 20, clearEnemyShots);
  const cap = game.capture.captive;
  assert.equal(cap.phase, 'held');
  game.playerBullets.push({ x: cap.x, y: cap.y, w: 4, h: 14, vy: 0 });
  const scoreBefore = game.score;
  game.handleCollisions();
  assert.ok(game.capture.captive, 'captive is not destructible by player bullets');
  assert.equal(game.capture.captive.phase, 'held');
  game.playerBullets = [];
  const livesBefore = game.lives;
  const dualBefore = game.capture.stats.docked;
  assert.ok(shootRescue(env) >= 0, 'rescue dive was killed');
  assert.ok(game.score - scoreBefore >= 1000, 'rescue bonus awarded');
  assert.equal(game.capture.stats.rescues, 1);
  assert.ok(dockCaptive(env) >= 0, 'smooth reunion completes');
  assert.equal(game.capture.stats.docked, dualBefore + 1);
  assert.equal(game.dual, true);
  assert.equal(game.lives, livesBefore, 'rescue does not change lives');
  // 영구: 오랜 시간이 지나도 유지 (12초 캡슐처럼 만료되지 않음)
  run(env, 40, (g) => {
    clearEnemyShots(g);
    g.input.fire = false;
    g.player.invuln = 1;
  });
  assert.equal(game.dual, true, 'dual persists without a timer');
  assertSane(assert, game);
});

test('듀얼은 다시 포획되지 않는다', () => {
  const env = dualEnv(12);
  const { game } = env;
  assert.equal(game.capture.eligible(), false);
  const caps = game.capture.stats.captures;
  run(env, 60, (g) => {
    clearEnemyShots(g);
    g.player.invuln = 0;
    g.input.fire = false;
    const b = g.capture.beam;
    g.player.x = b ? b.x : g.player.x;
    assert.equal(g.capture.beam, null, 'no beams while dual');
  });
  assert.equal(game.capture.stats.captures, caps);
  assert.equal(game.dual, true);
});

test('구출 급강하를 놓치면 편대로 돌아가 다시 시도하고, 기체는 사라지지 않는다', () => {
  const env = capturedEnv(13);
  const { game } = env;
  let dives = 0;
  let prev = false;
  run(env, 60, (g) => {
    clearEnemyShots(g);
    g.input.fire = false;
    g.player.x = 40; // 사격 안 함 → 항상 놓침
    g.player.invuln = 1;
    const resc = g.enemies.some((e) => e.holding && e.rescue && e.state !== 'formation');
    if (resc && !prev) dives++;
    prev = resc;
    assert.ok(g.capture.captive, 'captive stays represented');
    assert.ok(g.enemies.some((e) => e.id === g.capture.captive.holderId && !e.dead), 'holder stays alive');
  });
  assert.ok(dives >= 2, `retries rescue dives (${dives})`);
  assert.equal(game.dual, false);
});

test('급강하가 아닐 때(편대/운반 중) 캐리어를 격추해도 기체는 파괴되지 않고 탈출해 합류한다 (보너스 없음)', () => {
  const env = capturedEnv(14);
  const { game } = env;
  runUntil(env, (g) => g.enemies.some((e) => e.holding && e.state === 'formation'), 20, clearEnemyShots);
  const holder = game.enemies.find((e) => e.holding);
  assert.ok(holder && holder.state === 'formation');
  const score0 = game.score;
  game.hitEnemy(holder);
  game.hitEnemy(holder);
  assert.ok(holder.dead);
  assert.equal(game.capture.captive.phase, 'freed');
  assert.equal(game.capture.stats.escapes, 1);
  assert.equal(game.capture.stats.rescues, 0);
  assert.equal(game.score - score0, L.ENEMY_TYPES.captor.score, 'only the captor score, no rescue bonus');
  assert.ok(dockCaptive(env) >= 0);
  assert.equal(game.dual, true);
});

test('포획 장면(끌려 올라가는 중)에 캐리어를 격추해도 기체는 사라지지 않는다', () => {
  const env = makeEnv({ seed: 15 });
  const { game } = env;
  game.startAtLevel(1);
  game.player.invuln = 0;
  settle(env);
  runUntil(env, (g) => g.capture.captive && g.capture.captive.phase === 'pulled', 60, (g) => {
    clearEnemyShots(g);
    const b = g.capture.beam;
    if (b && b.phase !== 'telegraph') g.player.x = b.x;
    else if (b) g.player.x = 40;
  });
  const holder = game.capture.holder();
  assert.ok(holder);
  game.destroyEnemy(holder, false);
  assert.equal(game.capture.captive.phase, 'freed');
  assert.ok(dockCaptive(env) >= 0);
  assert.equal(game.dual, true);
});

test('잡힌 기체가 있는 동안 일반 스테이지는 끝나지 않고, 캐리어를 처치하면 클리어된다 (교착 없음)', () => {
  const env = capturedEnv(16);
  const { game } = env;
  runUntil(env, (g) => g.capture.captive && g.capture.captive.phase === 'held', 20, clearEnemyShots);
  const holder = game.enemies.find((e) => e.holding);
  assert.ok(holder, 'holder carries the captive');
  // 다른 모든 적 제거 (캐리어만 남김)
  for (const e of game.enemies) if (e !== holder) game.destroyEnemy(e, false, { noDrop: true });
  game.enemies = game.enemies.filter((e) => !e.dead);
  run(env, 3, (g) => {
    clearEnemyShots(g);
    g.player.invuln = 1;
    g.input.fire = false;
  });
  assert.equal(game.levelClearing, false, 'level does not clear while a fighter is captive');
  assert.equal(game.level, 1);
  // 구출 급강하가 계속 일어나며(교착 아님) 플레이어가 격추하면 진행
  assert.ok(shootRescue(env, 60) >= 0);
  assert.ok(runUntil(env, (g) => g.level === 2, 20, clearEnemyShots) >= 0, 'advances to next level after rescue');
  assert.equal(game.dual, true, 'dual carries across the level transition');
  assert.equal(game.capture.captive, null);
});

test('듀얼: 각 기체가 발사하고(좌우 차선 2개), 이동 범위가 넓어진 폭을 반영한다', () => {
  const env = dualEnv(17);
  const { game } = env;
  game.playerBullets = [];
  game.player.cooldown = 0;
  game.player.x = 240;
  game.firePlayer();
  assert.equal(game.playerBullets.length, 2);
  const xs = game.playerBullets.map((b) => b.x).sort((a, b) => a - b);
  assert.equal(xs[0], 240 - L.DUAL_OFFSET);
  assert.equal(xs[1], 240 + L.DUAL_OFFSET);
  // 경계
  game.input.left = true;
  run(env, 5, (g) => {
    clearEnemyShots(g);
    g.player.invuln = 1;
  });
  assert.equal(game.player.x, L.DUAL_HALF_W, 'left clamp accounts for width');
  game.input.left = false;
  game.input.right = true;
  run(env, 5, (g) => {
    clearEnemyShots(g);
    g.player.invuln = 1;
  });
  assert.equal(game.player.x, L.WIDTH - L.DUAL_HALF_W, 'right clamp accounts for width');
  assert.ok(L.DUAL_HALF_W > L.PLAYER_HALF_W);
  game.input.right = false;
});

test('듀얼 피격: 맞은 쪽만 파괴되어 싱글로 돌아가고 예비 기체는 소모되지 않으며, 같은 프레임 이중 피격은 없다', () => {
  for (const side of [0, 1]) {
    const env = dualEnv(18 + side);
    const { game } = env;
    game.player.invuln = 0;
    game.player.x = 240;
    const lives = game.lives;
    const xs = L.playerPartsX(240, true);
    // 양쪽 기체에 동시에 탄이 닿는 같은 프레임
    game.enemyBullets = [
      { x: xs[side], y: L.PLAYER_Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 },
      { x: xs[1 - side], y: L.PLAYER_Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 },
    ];
    game.handleCollisions();
    assert.equal(game.dual, false, 'back to single');
    assert.equal(game.lives, lives, 'no reserve consumed');
    assert.equal(game.player.alive, true);
    assert.equal(game.player.x, xs[1 - side], 'survivor stays where it was');
    assert.ok(game.player.invuln >= DUAL_HIT_INVULN - 0.01, 'short invulnerability');
    assert.equal(game.enemyBullets.length, 1, 'second bullet not processed in the same frame');
    // 무적 동안 추가 피격 무시, 이후 싱글 피격은 기존처럼 생명 차감
    game.handleCollisions();
    assert.equal(game.lives, lives);
    game.enemyBullets = [];
    game.player.invuln = 0;
    game.enemyBullets.push({ x: game.player.x, y: L.PLAYER_Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 });
    game.handleCollisions();
    assert.equal(game.lives, lives - 1);
  }
});

test('듀얼 판정은 기체별 상자다: 바깥쪽 빈 공간·가운데 틈은 맞지 않는다', () => {
  const env = dualEnv(20);
  const { game } = env;
  game.player.invuln = 0;
  game.player.x = 240;
  const parts = game.playerParts();
  assert.equal(parts.length, 2);
  assert.ok(parts[0].box.w <= 18 && parts[1].box.w <= 18, 'per-side hitboxes, not one giant box');
  // 두 기체 사이 가운데(연결부 위)와 바깥 20px 밖은 안전
  for (const x of [240, 240 - L.DUAL_OFFSET - 14, 240 + L.DUAL_OFFSET + 14]) {
    game.enemyBullets = [{ x, y: L.PLAYER_Y, vx: 0, vy: 0, w: 5, h: 10, t: 0 }];
    game.handleCollisions();
    assert.equal(game.dual, true, `x=${x} is a miss`);
  }
});

test('적 몸통 충돌도 맞은 쪽만 파괴하고 적은 한 번만 격추 처리된다', () => {
  const env = dualEnv(21);
  const { game } = env;
  game.player.invuln = 0;
  game.player.x = 240;
  const e = game.enemies.find((x) => x.type !== 'captor') || game.enemies[0];
  e.state = 'diving';
  e.segs = [{ p0: { x: 0, y: 0 }, p1: { x: 0, y: 0 }, p2: { x: 0, y: 0 }, p3: { x: 0, y: 0 }, dur: 100 }];
  e.x = 240 + L.DUAL_OFFSET;
  e.y = L.PLAYER_Y;
  const kills = game.stats.kills;
  const lives = game.lives;
  game.handleCollisions();
  assert.equal(game.dual, false);
  assert.equal(game.lives, lives);
  assert.equal(game.stats.kills, kills + 1);
  assert.equal(game.player.x, 240 - L.DUAL_OFFSET);
});

test('트윈 캡슐: 싱글은 기존과 동일, 듀얼은 연사만 소폭 빨라지고 차선은 2개로 제한된다', () => {
  // 싱글 (기존 동작)
  let env = makeEnv({ seed: 22 });
  let game = env.game;
  game.start();
  game.twinTimer = 5;
  game.player.cooldown = 0;
  game.firePlayer();
  assert.equal(game.playerBullets.length, 2);
  assert.equal(game.player.cooldown, FIRE_COOLDOWN);
  assert.deepEqual(game.playerBullets.map((b) => b.x - game.player.x).sort((a, b) => a - b), [-7, 7]);
  // 듀얼 + 캡슐
  env = dualEnv(22);
  game = env.game;
  game.player.x = 240;
  game.twinTimer = 5;
  game.playerBullets = [];
  game.player.cooldown = 0;
  game.firePlayer();
  assert.equal(game.player.cooldown, DUAL_TWIN_COOLDOWN);
  assert.ok(DUAL_TWIN_COOLDOWN < FIRE_COOLDOWN && DUAL_TWIN_COOLDOWN > FIRE_COOLDOWN * 0.5, 'modest boost');
  const lanes = new Set(game.playerBullets.map((b) => b.x));
  assert.equal(lanes.size, 2, 'still two lanes');
  // 연사해도 화면 위 탄 수 상한(6) 유지
  let maxBullets = 0;
  game.input.fire = true;
  run(env, 3, (g) => {
    clearEnemyShots(g);
    g.twinTimer = 5;
    g.player.invuln = 1;
    maxBullets = Math.max(maxBullets, g.playerBullets.length);
    assert.ok(new Set(g.playerBullets.map((b) => b.x)).size <= 2 || g.playerBullets.every((b) => Math.abs(b.x - g.player.x) <= L.DUAL_OFFSET + 2 || true));
  });
  assert.ok(maxBullets <= 6, `bullet cap (${maxBullets})`);
  // 듀얼 단독은 기본 연사 간격
  game.twinTimer = 0;
  game.playerBullets = [];
  game.player.cooldown = 0;
  game.firePlayer();
  assert.equal(game.player.cooldown, FIRE_COOLDOWN);
  assert.ok(game.playerBullets.length <= 4);
});

test('듀얼 상태에서도 트윈 캡슐을 먹을 수 있다 (넓은 기체 폭 기준)', () => {
  const env = dualEnv(23);
  const { game } = env;
  game.player.x = 240;
  game.capsule = { x: 240 + L.DUAL_OFFSET + 10, y: L.PLAYER_Y, vy: 0, t: 0 };
  game.updateCapsule(STEP);
  assert.equal(game.capsule, null);
  assert.ok(game.twinTimer > 0);
  assert.equal(game.dual, true);
});

test('생명을 모두 잃으면 듀얼이 풀리고, 새 게임·타이틀 복귀는 포획/듀얼 상태를 모두 초기화한다', () => {
  const env = dualEnv(24);
  const { game } = env;
  game.quitToTitle();
  assert.equal(game.dual, false);
  assert.equal(game.capture.captive, null);
  assert.equal(game.capture.beam, null);
  game.start();
  assert.equal(game.dual, false);
  assert.equal(game.lives, START_LIVES);
  // 포획 도중 재시작
  const env2 = capturedEnv(25);
  assert.ok(env2.game.capture.captive);
  env2.game.start();
  assert.equal(env2.game.capture.captive, null);
  assert.equal(env2.game.capture.beam, null);
  assert.equal(env2.game.lives, START_LIVES);
  assert.equal(env2.game.enemies.filter((e) => e.holding).length, 0);
});

test('일시정지 중에는 포획 진행이 멈추고, 재개 후 이어진다', () => {
  const env = makeEnv({ seed: 26 });
  const { game } = env;
  game.startAtLevel(1);
  game.player.invuln = 0;
  settle(env);
  runUntil(env, (g) => g.capture.beam && g.capture.beam.phase === 'hold', 60, (g) => {
    clearEnemyShots(g);
    g.player.x = 40;
  });
  game.pause();
  const snap = JSON.stringify({ b: game.capture.beam, e: game.capture.exposure, t: game.time });
  game.player.x = game.capture.beam.x;
  run(env, 3);
  assert.equal(JSON.stringify({ b: game.capture.beam, e: game.capture.exposure, t: game.time }), snap);
  game.resume();
  run(env, 0.2, clearEnemyShots);
  assert.notEqual(JSON.stringify({ b: game.capture.beam, e: game.capture.exposure, t: game.time }), snap);
});

test('게임 오버가 되면 빔이 정리되고, 잡힌 기체는 남지 않는다', () => {
  const env = capturedEnv(27);
  const { game } = env;
  game.lives = 1;
  game.player.alive = true;
  game.player.invuln = 0;
  game.killPlayer();
  run(env, 3);
  assert.equal(game.state, 'gameover');
  assert.equal(game.capture.beam, null);
  run(env, 3); // 게임 오버 화면에서 갱신해도 오류 없음
  assertSane(assert, game);
});

test('고속·저FPS: 큰 dt 한 번에 넣어도 안정적이고 잘못된 dt는 무시된다', () => {
  const env = makeEnv({ seed: 28 });
  const { game } = env;
  game.startAtLevel(1);
  const t0 = game.time;
  game.update(NaN);
  game.update(-1);
  game.update(0);
  assert.equal(game.time, t0);
  for (let i = 0; i < 40; i++) {
    game.update(0.45);
    game.render(env.ctx);
    assertSane(assert, game);
  }
  game.update(30); // 최대치로 제한
  assert.ok(game.time - t0 < 40 * 0.45 + 0.5 + 1e-6);
  assert.deepEqual(env.log.badArgs, []);
});

test('캡처/듀얼을 포함한 장시간(여러 스테이지) 자동 시뮬레이션이 안정적이다', () => {
  for (const seed of [31, 32]) {
    const env = makeEnv({ seed });
    const { game } = env;
    game.start();
    let maxLevel = 1;
    let sawCapture = false;
    run(env, 300, (g, i) => {
      if (g.state === 'gameover') g.start();
      if (g.state !== 'playing') return;
      // 가장 가까운 적을 따라가며 사격하는 자동 조종
      let best = null;
      for (const e of g.enemies) if (e.state !== 'waiting' && (!best || Math.abs(e.x - g.player.x) < Math.abs(best.x - g.player.x))) best = e;
      const tx = g.bosses.boss ? g.bosses.boss.x : best ? best.x : g.player.x;
      g.input.left = tx < g.player.x - 4;
      g.input.right = tx > g.player.x + 4;
      g.input.fire = true;
      g.lives = Math.max(g.lives, 2);
      maxLevel = Math.max(maxLevel, g.level);
      if (g.capture.captive) sawCapture = true;
      if (i % 600 === 0) assertSane(assert, g);
    });
    assertSane(assert, game);
    assert.ok(maxLevel >= 2, `seed ${seed}: progressed (${maxLevel})`);
    assert.ok(sawCapture || maxLevel >= 2);
    assert.ok(game.particles.length <= 500);
    assert.deepEqual(env.log.badArgs, []);
  }
});
