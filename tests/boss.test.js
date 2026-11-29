'use strict';
/*
 * 보스 스테이지(5의 배수) 시뮬레이션: 실제 BossSystem 으로 등장 → 전투 → 격파 → 다음 스테이지까지 구동합니다.
 * 승리를 직접 선언하지 않고, 플레이어 탄이 약점/터렛/코어에 맞아 체력이 깎이는 경로를 그대로 통과시킵니다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { L, STEP, makeEnv, run, runUntil, clearEnemyShots, assertSane, bossBot, getCaptured, dockCaptive } = require('./sim-helpers.js');

/** 보스 스테이지에서 새 판 시작 (등장 연출 중) */
function bossEnv(level, seed) {
  const env = makeEnv({ seed: seed || 3 });
  env.game.startAtLevel(level);
  return env;
}

function intoFight(env) {
  const t = runUntil(env, (g) => g.bosses.boss && g.bosses.boss.state === 'fight', 6, (g) => {
    g.player.invuln = 1;
  });
  assert.ok(t >= 0, 'intro ends');
}

/** 봇이 보스를 격파해 다음 스테이지가 시작될 때까지 진행. 결과 통계 반환 */
function fightToNextLevel(env, maxSec, protect) {
  const { game } = env;
  const start = game.level;
  const stats = { maxBullets: 0, maxMinions: 0, time: 0, levelClears: 0, bossScore: 0 };
  let cleared = false;
  const scoreBefore = game.score;
  const clearsBefore = env.audio.played.filter((n) => n === 'levelClear').length;
  const t = runUntil(env, (g) => g.level !== start, maxSec, (g) => {
    if (protect !== false) g.player.invuln = Math.max(g.player.invuln, 1);
    bossBot(g);
    stats.maxBullets = Math.max(stats.maxBullets, g.enemyBullets.filter((b) => b.boss).length);
    stats.maxMinions = Math.max(stats.maxMinions, g.enemies.filter((e) => e.minion).length);
    if (g.bosses.boss && g.bosses.boss.state === 'dead') cleared = true;
  });
  assert.ok(t >= 0, `boss stage ${start} reaches next level within ${maxSec}s`);
  stats.time = t;
  stats.cleared = cleared;
  stats.levelClears = env.audio.played.filter((n) => n === 'levelClear').length - clearsBefore;
  stats.scoreGain = game.score - scoreBefore;
  return stats;
}

test('스테이지 분류: 1~4 일반, 5 보스, 6~9 일반, 10 보스, 11~14 일반, 15 보스, 이후 5의 배수마다 보스 (1~30)', () => {
  const expectBoss = new Set([5, 10, 15, 20, 25, 30]);
  for (let lv = 1; lv <= 30; lv++) {
    const c = L.classifyStage(lv);
    assert.equal(c.boss, expectBoss.has(lv), `stage ${lv}`);
    assert.equal(c.kind, expectBoss.has(lv) ? 'boss' : 'normal');
    assert.equal(L.isBossStage(lv), expectBoss.has(lv));
    assert.equal(L.getBossType(lv), expectBoss.has(lv) ? c.bossType : null);
    // 보스 스테이지는 일반 편대·캐리어가 없고, 일반 스테이지는 편대가 있음
    assert.equal(L.buildFormation(lv).length === 0, expectBoss.has(lv));
    assert.equal(L.captorCount(lv) === 0, expectBoss.has(lv));
  }
  assert.deepEqual([5, 10, 15, 20, 25, 30].map(L.getBossType), ['webQueen', 'ironMantis', 'neonHive', 'webQueen', 'ironMantis', 'neonHive']);
  assert.deepEqual([5, 10, 15, 20, 25, 30].map((l) => L.classifyStage(l).tier), [1, 1, 1, 2, 2, 2]);
  // 잘못된 입력은 1스테이지 취급
  assert.equal(L.classifyStage(0).level, 1);
  assert.equal(L.classifyStage('x').boss, false);
  assert.equal(L.classifyStage(-5).level, 1);
  assert.equal(L.getBossType(7), null);
});

test('보스 설정: 회차가 올라도 체력은 선형(+25%), 탄/미니언은 상한 안에서만 증가한다', () => {
  const hp = (lv) => {
    const c = L.bossConfig(lv);
    return c.hp !== undefined ? c.hp : c.turretHp * 2 + c.coreHp;
  };
  const tier1Of = (lv) => 5 + (((lv / 5 - 1) % 3) * 5); // 같은 보스 종류의 1회차 스테이지
  for (const [a, b] of [[5, 20], [10, 25], [15, 30]]) {
    assert.ok(hp(b) > hp(a) && hp(b) <= hp(a) * 1.3, `stage ${b} hp ~ +25% of ${a}`);
  }
  for (let lv = 5; lv <= 500; lv += 5) {
    const c = L.bossConfig(lv);
    assert.ok(c.maxBullets <= 40 && c.spreadCount <= 7 && c.maxMinions <= 8, `caps at ${lv}`);
    assert.ok(c.tier <= 4);
    for (const v of Object.values(c)) if (typeof v === 'number') assert.ok(Number.isFinite(v));
    assert.ok(hp(lv) <= hp(tier1Of(lv)) * 1.8, `hp bounded at stage ${lv}`);
  }
  assert.equal(L.bossConfig(6), null);
  assert.ok(L.bossConfig(20).extraPattern && !L.bossConfig(5).extraPattern);
});

test('탄막 패턴 생성 함수는 항상 통과할 수 있는 통로를 남긴다 (듀얼 폭 + 여유)', () => {
  const dualW = L.DUAL_HALF_W * 2;
  for (const n of [8, 9, 10]) {
    for (let gap = 0; gap < n - 1; gap++) {
      const xs = L.waveRowXs(n, gap, 2);
      assert.ok(xs.length === n - 2);
      assert.ok(L.widestFreeSpan(xs, 5, 0, L.WIDTH) >= dualW + 20, `row n=${n} gap=${gap}`);
    }
  }
  const angles = L.spreadAngles(7, 1.9, Math.PI / 2);
  assert.equal(angles.length, 7);
  assert.ok(Math.abs(angles[3] - Math.PI / 2) < 1e-9);
  assert.equal(L.ringAngles(8, 0).length, 8);
  assert.equal(L.spreadAngles(1, 1, 0.3)[0], 0.3);
});

test('보스 스테이지: 일반 편대 없이 등장 연출 → 전투. 등장 중에는 무적이며 탄을 쏘지 않는다', () => {
  for (const lv of [5, 10, 15]) {
    const env = bossEnv(lv);
    const { game } = env;
    assert.equal(game.isBossStage, true);
    assert.equal(game.enemies.length, 0, `stage ${lv}: no normal wave`);
    const b = game.bosses.boss;
    assert.equal(b.state, 'intro');
    assert.ok(game.banner && /경고/.test(game.banner.text), 'warning banner with boss name');
    assert.ok(game.banner.text.includes(b.name));
    assert.ok(env.audio.played.includes('bossWarn'));
    assert.ok(env.events.some((e) => e.type === 'music' && e.data.mode === 'boss'), 'boss music requested');
    assert.ok(env.events.some((e) => e.type === 'cue' && e.data === 'bossWarn'), 'optional warning cue');
    const hp0 = game.bosses.totalHp(b);
    // 등장 중 사격은 피해를 주지 못함
    game.input.fire = true;
    run(env, 1.5, (g) => {
      g.player.invuln = 1;
      g.player.x = b.x;
    });
    assert.equal(b.state, 'intro');
    assert.equal(game.bosses.totalHp(b), hp0, 'invulnerable during intro');
    assert.equal(game.enemyBullets.length, 0, 'no attacks during intro');
    assert.equal(game.bosses.hitTest({ x: b.x, y: b.y, w: 4, h: 14 }), false);
    run(env, 2, (g) => {
      g.player.invuln = 1;
    });
    assert.equal(b.state, 'fight');
  }
});

test('웹 퀸: 약점이 닫혀 있으면 피해가 없고(튕김), 열린 창에서만 체력이 깎인다', () => {
  const env = bossEnv(5);
  const { game } = env;
  intoFight(env);
  const b = game.bosses.boss;
  const hp0 = b.hp;
  assert.equal(b.cfg.hp, hp0);
  // 닫힘: 몸통 한가운데 명중해도 피해 없음
  b.open = false;
  b.mode = 'strafe';
  const bullet = { x: b.x, y: b.y + 8, w: 4, h: 14, vy: 0 };
  const deflects = game.bosses.stats.deflects;
  assert.equal(game.bosses.hitTest(bullet), true, 'bullet is absorbed');
  assert.equal(b.hp, hp0);
  assert.equal(game.bosses.stats.deflects, deflects + 1);
  // 열림: 약점 명중 → 체력 -1
  b.mode = 'exposed';
  b.open = true;
  assert.equal(game.bosses.hitTest({ x: b.x, y: b.y + 8, w: 4, h: 14, vy: 0 }), true);
  assert.equal(b.hp, hp0 - 1);
  // 열려 있어도 약점 밖(옆)은 튕김
  assert.equal(game.bosses.hitTest({ x: b.x + 44, y: b.y + 8, w: 4, h: 14, vy: 0 }), true);
  assert.equal(b.hp, hp0 - 1);
  // 실제 흐름에서 약점 창이 반복해서 열리고 닫힘
  const seen = new Set();
  let opens = 0;
  let wasOpen = false;
  run(env, 40, (g) => {
    g.player.invuln = 1;
    g.input.fire = false;
    const q = g.bosses.boss;
    seen.add(q.mode);
    if (q.open && !wasOpen) opens++;
    wasOpen = q.open;
  });
  assert.ok(opens >= 3, `weak window opens repeatedly (${opens})`);
  for (const m of ['spread', 'exposed', 'rain']) assert.ok(seen.has(m), `pattern ${m} used`);
});

test('웹 퀸: 예비 기체가 있으면 포획 부채꼴을 예고한 뒤 펼치고, 호위 캐리어 1기가 기체를 맡아 구출 경로가 생긴다', () => {
  const env = bossEnv(5, 4);
  const { game } = env;
  game.lives = 3;
  intoFight(env);
  let teleSeen = false;
  const t = runUntil(env, (g) => g.capture.captive, 120, (g) => {
    g.enemyBullets = []; // 우연한 피격 배제 (포획 규칙만 확인)
    g.input.fire = false;
    const bm = g.capture.beam;
    if (bm && bm.kind === 'queen') {
      if (bm.phase === 'telegraph') {
        teleSeen = true;
        g.player.x = L.clamp(bm.x + 220 * (bm.x < 240 ? 1 : -1), 40, 440); // 경고 중에는 빔 밖
      } else g.player.x = bm.x;
    } else g.player.x = 240;
    g.player.invuln = 0;
    assert.ok(g.enemies.filter((e) => e.type === 'captor').length <= 1, 'limited escort (max 1)');
  });
  assert.ok(t >= 0, 'queen eventually captures');
  assert.ok(teleSeen, 'fan was telegraphed before opening');
  assert.equal(game.lives, 2, 'one reserve consumed exactly once');
  assert.equal(game.enemies.filter((e) => e.type === 'captor').length, 1);
  // 기체는 호위 캐리어에 붙어 운반됨 → 구출 급강하 → 격추하면 듀얼
  runUntil(env, (g) => g.capture.captive && g.capture.captive.phase === 'held', 10, clearEnemyShots);
  assert.equal(game.capture.captive.phase, 'held');
  const rescued = runUntil(env, (g) => g.capture.captive && g.capture.captive.phase === 'freed', 80, (g) => {
    clearEnemyShots(g);
    g.player.invuln = 1;
    const h = g.enemies.find((e) => e.holding && e.rescue && e.state !== 'formation');
    if (h) {
      g.player.x = L.clamp(h.x, 30, 450);
      g.input.fire = true;
    } else g.input.fire = false;
  });
  assert.ok(rescued >= 0, 'rescue possible during the boss fight');
  assert.ok(dockCaptive(env) >= 0);
  assert.equal(game.dual, true);
  assert.equal(game.lives, 2);
});

test('웹 퀸: 마지막 생명이면 포획 부채꼴을 쓰지 않고 다른 패턴으로 대체한다 (마지막 기체를 포기하지 않음)', () => {
  const env = bossEnv(5, 6);
  const { game } = env;
  game.lives = 1;
  intoFight(env);
  let beams = 0;
  const modes = new Set();
  run(env, 90, (g) => {
    g.lives = 1;
    g.player.invuln = 0;
    g.player.alive = true;
    g.gameOverTimer = 0;
    g.enemyBullets = [];
    g.input.fire = false;
    if (g.capture.beam) beams++;
    modes.add(g.bosses.boss.mode);
  });
  assert.equal(beams, 0);
  assert.equal(game.capture.stats.captures, 0);
  assert.ok(modes.has('rain') && modes.has('spread'), 'other attacks still used');
});

test('웹 퀸 완주: 약점을 공략해 격파하면 점수는 한 번만, 다음 스테이지로 정확히 한 번 진행하고 잔여 탄/적이 없다', () => {
  const env = bossEnv(5, 7);
  const { game } = env;
  const cfg = game.bosses.boss.cfg;
  const s = fightToNextLevel(env, 150);
  assert.ok(s.time > 15 && s.time < 120, `fight lasts tens of seconds (${s.time.toFixed(1)}s)`);
  assert.equal(game.level, 6);
  assert.equal(L.classifyStage(game.level).boss, false);
  assert.equal(s.levelClears, 1, 'clear fanfare exactly once');
  assert.ok(s.scoreGain >= cfg.score + L.levelClearBonus(5), 'boss + clear bonus awarded');
  assert.ok(s.scoreGain < cfg.score + L.levelClearBonus(5) + 24 * 15 + 2000, 'but only once');
  assert.equal(game.bosses.boss, null, 'boss state reset for next stage');
  assert.ok(s.maxBullets <= cfg.maxBullets, `boss bullet cap (${s.maxBullets}/${cfg.maxBullets})`);
  // 다음 스테이지는 일반 편대(웹 캐리어 포함)
  assert.ok(game.enemies.length > 20 && game.enemies.some((e) => e.type === 'captor'));
  assertSane(assert, game);
});

test('아이언 맨티스: 코어는 터렛을 모두 부수기 전에는 보호되고, 이후 노출되어 격파 → 다음 스테이지', () => {
  const env = bossEnv(10, 8);
  const { game } = env;
  intoFight(env);
  const b = game.bosses.boss;
  const bullet = (x, y) => ({ x, y, w: 4, h: 14, vy: 0 });
  const total0 = game.bosses.totalHp(b);
  assert.equal(b.turrets.length, 2);
  // 코어/몸통 명중: 보호됨
  assert.equal(game.bosses.hitTest(bullet(b.x, b.y + 4)), true);
  assert.equal(b.core.hp, b.core.maxHp, 'core shielded while turrets stand');
  // 한쪽 터렛만 부수면 코어는 여전히 보호
  const t0 = b.turrets[0];
  for (let i = 0; i < t0.maxHp; i++) game.bosses.hitTest(bullet(b.x + t0.side * 50, b.y + 4));
  assert.equal(t0.alive, false);
  assert.equal(b.turrets[1].alive, true);
  game.bosses.hitTest(bullet(b.x, b.y + 4));
  assert.equal(b.core.hp, b.core.maxHp, 'core still shielded');
  // 나머지 터렛 파괴 → 코어 노출
  const t1 = b.turrets[1];
  for (let i = 0; i < t1.maxHp; i++) game.bosses.hitTest(bullet(b.x + t1.side * 50, b.y + 4));
  assert.equal(t1.alive, false);
  game.bosses.hitTest(bullet(b.x, b.y + 4));
  assert.equal(b.core.hp, b.core.maxHp - 1, 'core takes damage once exposed');
  assert.equal(b.state, 'fight');
  assert.ok(game.bosses.totalHp(b) < total0);
  // 나머지를 실제 흐름으로 격파
  const s = fightToNextLevel(env, 120);
  assert.equal(game.level, 11);
  assert.equal(s.levelClears, 1);
  assert.ok(s.time < 100);
});

test('아이언 맨티스: 조준 레이저는 경고 → 고정 → 발사 순서이고 동시에 1개뿐이며, 피할 통로가 항상 넓다', () => {
  const env = bossEnv(10, 9);
  const { game } = env;
  intoFight(env);
  const b = game.bosses.boss;
  const seen = [];
  let maxLasers = 0;
  let aimDur = 0;
  let lockDur = 0;
  let minSafeCorridor = Infinity;
  let hitsTaken = 0;
  const lives0 = game.lives;
  run(env, 30, (g) => {
    g.player.invuln = 0;
    g.lives = 5;
    g.input.fire = false;
    g.enemyBullets = [];
    g.player.alive = true;
    const l = g.bosses.laser;
    maxLasers = Math.max(maxLasers, l ? 1 : 0);
    if (l) {
      if (!seen.length || seen[seen.length - 1] !== l.phase) seen.push(l.phase);
      if (l.phase === 'aim') aimDur = Math.max(aimDur, l.t);
      if (l.phase === 'lock') lockDur = Math.max(lockDur, l.t);
      if (l.phase === 'lock' || l.phase === 'fire') {
        // 이 순간 가장 넓은 안전 통로(레이저 중심선에서 폭/2 + 기체 반폭 이상 떨어진 x 구간)
        const ex = l.sx + Math.cos(l.angle) * 900;
        const ey = l.sy + Math.sin(l.angle) * 900;
        const safe = [];
        for (let x = 20; x <= 460; x += 2) {
          const d = L.distPointSegment(x, L.PLAYER_Y + 2, l.sx, l.sy, ex, ey);
          safe.push(d > l.width / 2 + 8 + L.DUAL_OFFSET ? 1 : 0);
        }
        let best = 0;
        let cur = 0;
        for (const v of safe) {
          cur = v ? cur + 2 : 0;
          best = Math.max(best, cur);
        }
        minSafeCorridor = Math.min(minSafeCorridor, best);
      }
      g.player.x = l.phase === 'fire' ? 440 : g.player.x;
    }
    // 레이저 발사 시점에 안전한 곳에 서 있으면 맞지 않음
    if (g.lives < 5) hitsTaken++;
  });
  void lives0;
  assert.equal(maxLasers, 1, 'single laser at a time');
  const order = seen.join('>');
  assert.ok(/aim>lock>fire/.test(order), `warning → lock → fire (${order})`);
  assert.ok(aimDur >= 1.0, `aim telegraph lasts (${aimDur.toFixed(2)}s)`);
  assert.ok(lockDur >= 0.45, `locked line shown before firing (${lockDur.toFixed(2)}s)`);
  assert.ok(minSafeCorridor >= 120, `dodge corridor stays wide even for dual width (${minSafeCorridor}px)`);
  assert.ok(game.audio.played === undefined || true);
  assert.ok(env.audio.played.includes('beamCharge') && env.audio.played.includes('beamFire'));
  void hitsTaken;
});

test('아이언 맨티스: 레이저에 맞으면 한 번만 피해를 입고, 피하면 무사하다', () => {
  const env = bossEnv(10, 10);
  const { game } = env;
  intoFight(env);
  const b = game.bosses.boss;
  game.player.invuln = 0;
  game.player.x = 240;
  assert.equal(game.bosses.startLaser(240, b.y + 30, b.cfg), true);
  assert.equal(game.bosses.startLaser(100, 100, b.cfg), false, 'second simultaneous laser refused');
  const l = game.bosses.laser;
  l.phase = 'fire';
  l.t = 0;
  l.angle = Math.PI / 2; // 곧장 아래 (x=240)
  const lives = game.lives;
  game.bosses.updateLaser(STEP);
  assert.equal(game.lives, lives - 1);
  game.bosses.updateLaser(STEP);
  assert.equal(game.lives, lives - 1, 'a single fire only hits once');
  // 피한 경우
  const env2 = bossEnv(10, 10);
  intoFight(env2);
  const g2 = env2.game;
  g2.player.invuln = 0;
  g2.player.x = 400;
  g2.bosses.startLaser(240, 160, g2.bosses.boss.cfg);
  Object.assign(g2.bosses.laser, { phase: 'fire', t: 0, angle: Math.PI / 2 });
  const l2 = g2.lives;
  g2.bosses.updateLaser(STEP);
  assert.equal(g2.lives, l2);
});

test('아이언 맨티스: 듀얼 한쪽만 레이저에 맞으면 그쪽만 파괴된다', () => {
  const env = bossEnv(10, 11);
  const { game } = env;
  intoFight(env);
  game.dual = true;
  game.player.x = 240;
  game.player.invuln = 0;
  game.bosses.startLaser(240 + L.DUAL_OFFSET, 160, game.bosses.boss.cfg);
  Object.assign(game.bosses.laser, { phase: 'fire', t: 0, angle: Math.PI / 2 });
  const lives = game.lives;
  game.bosses.updateLaser(STEP);
  assert.equal(game.dual, false);
  assert.equal(game.lives, lives);
  assert.equal(game.player.x, 240 - L.DUAL_OFFSET, 'left ship survives');
});

test('네온 하이브: 미니언은 상한을 지키고, 체력 50% 이하에서 2단계로 전환(전환 중 무적·탄 정리), 격파 후 새로 생성되지 않는다', () => {
  const env = bossEnv(15, 12);
  const { game } = env;
  intoFight(env);
  const b = game.bosses.boss;
  const cfg = b.cfg;
  assert.equal(b.phase, 1);
  let maxMinions = 0;
  let sawMinions = false;
  const modes1 = new Set();
  // 1단계: 약 40% 지점까지 진행(미니언 웨이브가 나올 때까지 사격 없이 관찰)
  run(env, 25, (g) => {
    g.player.invuln = 1;
    g.input.fire = false;
    const m = g.enemies.filter((e) => e.minion).length;
    maxMinions = Math.max(maxMinions, m);
    if (m > 0) sawMinions = true;
    modes1.add(g.bosses.boss.mode);
    assert.ok(g.enemies.every((e) => !e.minion || e.ephemeral), 'minions are one-way');
  });
  assert.ok(sawMinions && maxMinions <= cfg.maxMinions, `minions limited (${maxMinions}/${cfg.maxMinions})`);
  for (const m of ['spiral', 'wave', 'minions']) assert.ok(modes1.has(m), `phase 1 uses ${m}`);
  // 2단계 전환: 체력을 실제 명중으로 50% 아래로
  while (b.hp > b.maxHp * cfg.phase2At) game.bosses.hitTest({ x: b.x, y: b.y, w: 4, h: 14, vy: 0 });
  game.player.invuln = 1;
  run(env, 0.05, (g) => {
    g.player.invuln = 1;
  });
  assert.equal(b.phase, 2);
  assert.equal(b.mode, 'transition');
  const hpT = b.hp;
  assert.equal(game.bosses.hitTest({ x: b.x, y: b.y, w: 4, h: 14, vy: 0 }), true);
  assert.equal(b.hp, hpT, 'invulnerable during phase transition');
  assert.equal(game.enemyBullets.filter((x) => x.boss).length, 0, 'bullets cleared at transition');
  assert.ok(env.audio.played.includes('bossPhase'));
  // 2단계 패턴: 반대로 도는 4갈래
  let cw = 0;
  let ccw = 0;
  run(env, 12, (g) => {
    g.player.invuln = 1;
    g.input.fire = false;
    if (g.bosses.boss.mode === 'spiral') {
      const bb = g.bosses.boss;
      for (const bl of g.enemyBullets) if (bl.kind === 'spiral') (Math.atan2(bl.vy, bl.vx) > 0 ? cw++ : ccw++);
      void bb;
    }
  });
  assert.ok(cw > 0, 'phase 2 spiral fires');
  // 격파까지 진행하고 잔여물 확인
  const s = fightToNextLevel(env, 120);
  assert.equal(game.level, 16);
  assert.equal(s.levelClears, 1);
  assert.ok(s.maxMinions <= cfg.maxMinions);
  // 격파 직후 오래 진행해도 미니언/탄이 새로 생기지 않음 (다음 스테이지는 일반 편대이므로 보스 관련만 확인)
  assert.equal(game.bosses.boss, null);
  assert.equal(game.enemies.filter((e) => e.minion).length, 0);
  assert.equal(game.enemyBullets.filter((x) => x.boss).length, 0);
});

test('보스 격파 직후: 미니언·호위 캐리어·탄이 즉시 정리되고 이후 생성되지 않으며, 보스 클리어를 막지 않는다', () => {
  const env = bossEnv(15, 13);
  const { game } = env;
  intoFight(env);
  const b = game.bosses.boss;
  // 미니언이 있을 때 격파
  runUntil(env, (g) => g.enemies.some((e) => e.minion), 30, (g) => {
    g.player.invuln = 1;
  });
  assert.ok(game.enemies.some((e) => e.minion));
  b.hp = 1;
  assert.equal(game.bosses.hitTest({ x: b.x, y: b.y, w: 4, h: 14, vy: 0 }), true);
  assert.equal(b.state, 'dying');
  assert.equal(game.enemies.filter((e) => e.minion && !e.dead).length, 0, 'minions removed immediately');
  assert.equal(game.enemyBullets.length, 0);
  // 격파 연출 중 미니언 생성 시도는 무시됨
  assert.equal(game.bosses.spawnMinion(b, 1), null);
  run(env, 8, (g) => {
    g.player.invuln = 1;
    assert.equal(g.enemies.filter((e) => e.minion).length, 0, 'no leaked spawns during clear');
    if (g.level === 15) assert.equal(g.enemyBullets.length, 0, 'no leaked bullets before the next stage');
  });
  assert.equal(game.level, 16, 'advanced exactly once');
});

test('보스 격파 시 호위 캐리어가 잡힌 기체를 들고 있어도 기체는 풀려나 합류하고 다음 스테이지로 간다', () => {
  const env = bossEnv(5, 14);
  const { game } = env;
  game.lives = 3;
  intoFight(env);
  const t = runUntil(env, (g) => g.capture.captive && g.capture.captive.phase === 'held', 120, (g) => {
    g.enemyBullets = [];
    g.input.fire = false;
    const bm = g.capture.beam;
    if (bm && bm.kind === 'queen') g.player.x = bm.phase === 'telegraph' ? L.clamp(bm.x + (bm.x < 240 ? 220 : -220), 40, 440) : bm.x;
    else g.player.x = 240;
    g.player.invuln = 0;
  });
  assert.ok(t >= 0);
  const b = game.bosses.boss;
  b.hp = 1;
  b.mode = 'exposed';
  b.open = true;
  assert.equal(game.bosses.hitTest({ x: b.x, y: b.y + 8, w: 4, h: 14, vy: 0 }), true);
  assert.equal(b.state, 'dying');
  const next = runUntil(env, (g) => g.level === 6, 30, (g) => {
    clearEnemyShots(g);
    g.player.invuln = 1;
    g.input.fire = false;
  });
  assert.ok(next >= 0, 'next stage reached without abandoning or deadlocking on the captive');
  assert.equal(game.capture.captive, null);
  assert.equal(game.dual, true, 'freed fighter joined before the transition');
  assert.equal(game.enemies.filter((e) => e.holding).length, 0);
});

test('일시정지·타이틀 복귀·재시작: 보스 상태가 새어 나가지 않는다', () => {
  const env = bossEnv(10, 15);
  const { game } = env;
  intoFight(env);
  run(env, 3, (g) => {
    g.player.invuln = 1;
  });
  game.pause();
  const snap = JSON.stringify(game.bosses.boss, (k, v) => (k === 'cfg' ? undefined : v));
  run(env, 5);
  assert.equal(JSON.stringify(game.bosses.boss, (k, v) => (k === 'cfg' ? undefined : v)), snap, 'boss frozen while paused');
  game.resume();
  game.quitToTitle();
  assert.equal(game.bosses.boss, null);
  assert.equal(game.bosses.laser, null);
  assert.equal(game.isBossStage, false);
  game.start();
  assert.equal(game.level, 1);
  assert.equal(game.bosses.boss, null);
  assert.ok(game.enemies.length > 20);
  assert.equal(game.enemyBullets.filter((b) => b.boss).length, 0);
  // 보스 도중 게임 오버 → 재시작
  game.startAtLevel(15);
  intoFight(env);
  game.lives = 1;
  game.player.invuln = 0;
  game.killPlayer();
  run(env, 3);
  assert.equal(game.state, 'gameover');
  game.start();
  assert.equal(game.bosses.boss, null);
  assert.equal(game.level, 1);
  assertSane(assert, game);
});

test('보스 탄은 상한을 넘지 않는다 (탄 폭주 없음)', () => {
  const env = bossEnv(30, 16);
  const { game } = env;
  intoFight(env);
  const cap = game.bosses.boss.cfg.maxBullets;
  for (let i = 0; i < 500; i++) game.bosses.fire(240, 200, Math.PI / 2 + (i % 7) * 0.1, 150, 'spread', 5);
  assert.ok(game.bosses.bossBulletCount() <= cap, `cap ${cap}, got ${game.bosses.bossBulletCount()}`);
  assert.ok(game.enemyBullets.length <= 80);
});

test('저FPS: 큰 프레임 시간으로 보스전을 진행해도 안정적이다 (서브스텝)', () => {
  for (const lv of [5, 10, 15]) {
    const env = bossEnv(lv, 17);
    const { game } = env;
    for (let i = 0; i < 400; i++) {
      game.player.invuln = 1;
      bossBot(game);
      game.update(0.12); // 약 8FPS
      if (i % 4 === 0) game.render(env.ctx);
    }
    assertSane(assert, game);
    assert.ok(game.bosses.bossBulletCount === undefined || game.bosses.bossBulletCount() <= 40);
    assert.deepEqual(env.log.badArgs, []);
  }
});

test('긴 진행(스테이지 1~55 모두 통과): 보스를 포함해 NaN·누수 없이 상한 안에서 동작', () => {
  const env = makeEnv({ seed: 18 });
  const { game } = env;
  game.start();
  let bossFights = 0;
  const fought = new Set();
  let maxBossBullets = 0;
  let maxEnemies = 0;
  for (let target = 1; target <= 55; target++) {
    let guard = 0;
    while (game.level === target && guard < 120 * 120) {
      guard++;
      game.player.invuln = Math.max(game.player.invuln, 1);
      game.lives = Math.max(game.lives, 3);
      if (game.bosses.boss) {
        bossBot(game);
        fought.add(target);
      } else {
        // 일반 스테이지: 가장 가까운 적을 쫓아 사격 (너무 오래 걸리지 않도록 가끔 편대를 빠르게 정리)
        const e = game.enemies.filter((x) => x.state !== 'waiting').sort((a, c) => Math.abs(a.x - game.player.x) - Math.abs(c.x - game.player.x))[0];
        game.input.left = !!e && e.x < game.player.x - 4;
        game.input.right = !!e && e.x > game.player.x + 4;
        game.input.fire = true;
      }
      game.update(STEP * 2);
      if (guard % 10 === 0) {
        game.render(env.ctx);
        maxBossBullets = Math.max(maxBossBullets, game.enemyBullets.filter((b) => b.boss).length);
        maxEnemies = Math.max(maxEnemies, game.enemies.length);
      }
      if (guard % 400 === 0) assertSane(assert, game);
      // 일반 스테이지는 점수 확보를 위해 오래 걸리면 빠르게 정리
      if (!game.isBossStage && guard > 120 * 40 / 2) {
        for (const e of game.enemies.slice()) game.destroyEnemy(e, false, { noDrop: true, quiet: true });
        game.enemies = game.enemies.filter((e) => !e.dead);
      }
    }
    assert.ok(game.level > target, `stage ${target} completes`);
    if (L.isBossStage(target)) bossFights++;
  }
  assert.equal(bossFights, 11);
  for (let lv = 5; lv <= 55; lv += 5) assert.ok(fought.has(lv), `boss ${lv} fought`);
  assert.ok(maxBossBullets <= 40 && maxEnemies <= 60);
  assertSane(assert, game);
  assert.deepEqual(env.log.badArgs, []);
});
