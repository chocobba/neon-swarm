'use strict';
/* 헤드리스 시뮬레이션 공용 도우미: 실제 Game 엔진(+포획/보스 시스템)을 가짜 캔버스·오디오로 구동 */
const L = require('../js/logic.js');
const { Game } = require('../js/game.js');
const { buildSprites } = require('../js/sprites.js');
const { makeStubContext, makeStubCanvasFactory, makeMemoryStorage, makeAudioSpy } = require('./helpers.js');

const STEP = 1 / 120;

function makeEnv(opts = {}) {
  const log = { calls: {}, badArgs: [] };
  const events = [];
  const audio = makeAudioSpy();
  const storage = opts.storage || makeMemoryStorage();
  const game = new Game({
    sprites: buildSprites(makeStubCanvasFactory()),
    audio,
    storage,
    random: L.makeRng(opts.seed || 1234),
    onEvent: (type, data) => events.push({ type, data }),
    reducedMotion: !!opts.reducedMotion,
    interlude: !!opts.interlude,
  });
  const ctx = makeStubContext(log);
  return { game, events, audio, storage, ctx, log };
}

/** seconds 초 동안 갱신(+간헐적 렌더). eachStep(game, i) 은 매 스텝 갱신 직전에 호출 */
function run(env, seconds, eachStep) {
  const steps = Math.round(seconds / STEP);
  for (let i = 0; i < steps; i++) {
    if (eachStep) eachStep(env.game, i);
    env.game.update(STEP);
    if (i % 12 === 0) env.game.render(env.ctx);
  }
}

/** pred(game) 가 참이 될 때까지(최대 maxSec) 진행. 성공하면 걸린 시간(초), 실패하면 -1 */
function runUntil(env, pred, maxSec, eachStep) {
  const steps = Math.round(maxSec / STEP);
  for (let i = 0; i < steps; i++) {
    if (pred(env.game)) return i * STEP;
    if (eachStep) eachStep(env.game, i);
    env.game.update(STEP);
    if (i % 12 === 0) env.game.render(env.ctx);
  }
  return pred(env.game) ? maxSec : -1;
}

/**
 * 시험 대상(포획·구출)만 분리하기 위한 격리: 일반 적 탄을 지우고 일반 급강하 AI를 멈춤.
 * 캐리어의 포획 시도와 구출 급강하는 별도 타이머(capture.js)로 동작하므로 그대로 진행됩니다. 보스 탄은 유지.
 */
function clearEnemyShots(g) {
  if (g.enemyBullets.length) g.enemyBullets = g.enemyBullets.filter((b) => b.boss);
  g.diveTimer = 99;
}

/** 플레이어 위치 위 급강하·탄 위협을 제거한 채 편대가 자리를 잡을 때까지 진행 */
function settle(env) {
  const { game } = env;
  const t = runUntil(env, (g) => !g.activeEnemiesEntering(), 20, clearEnemyShots);
  if (t < 0) throw new Error('편대가 자리를 잡지 못함');
}

/** 실제 빔·노출 로직으로 포획을 일으킴: 빔이 열리면 그 아래에 서 있음 (적 탄만 지워 우연한 피격 배제) */
function getCaptured(env, maxSec = 60) {
  const { game } = env;
  const t = runUntil(env, (g) => !!g.capture.captive, maxSec, (g) => {
    clearEnemyShots(g);
    g.input.fire = false;
    const b = g.capture.beam;
    if (b && b.phase !== 'telegraph') g.player.x = b.x;
    else if (b) g.player.x = L.clamp(b.x < L.WIDTH / 2 ? b.x + 200 : b.x - 200, 30, L.WIDTH - 30);
  });
  if (t < 0) throw new Error('포획이 일어나지 않음');
  return t;
}

/** 구출 급강하 중인 캐리어를 찾아 그 아래서 사격해 격추 (플레이어 탄만 사용) */
function shootRescue(env, maxSec = 60) {
  const { game } = env;
  return runUntil(env, (g) => !g.capture.captive || g.capture.captive.phase === 'freed', maxSec, (g) => {
    clearEnemyShots(g);
    g.player.invuln = Math.max(g.player.invuln, 0.5);
    const h = g.enemies.find((e) => e.holding && e.rescue && (e.state === 'diving' || e.state === 'returning'));
    if (h) {
      g.player.x = L.clamp(h.x, 30, L.WIDTH - 30);
      g.input.fire = true;
    } else g.input.fire = false;
  });
}

function dockCaptive(env, maxSec = 12) {
  return runUntil(env, (g) => !g.capture.captive, maxSec, clearEnemyShots);
}

function assertSane(assert, game) {
  const nums = [game.score, game.lives, game.level, game.player.x, game.time];
  for (const e of game.enemies) nums.push(e.x, e.y, e.angle);
  for (const b of game.playerBullets.concat(game.enemyBullets)) nums.push(b.x, b.y);
  const bo = game.bosses.boss;
  if (bo) nums.push(bo.x, bo.y, bo.hp);
  const cp = game.capture.captive;
  if (cp) nums.push(cp.x, cp.y);
  for (const n of nums) assert.ok(Number.isFinite(n), 'all values finite');
  const r = L.playerXRange(game.dual);
  assert.ok(game.player.x >= r.min - 1e-9 && game.player.x <= r.max + 1e-9, 'player within bounds');
}

/** 보스를 상대하는 간단한 봇: 약점/터렛/코어를 따라가며 사격 (무적 아님 — 호출 측에서 결정) */
function bossBot(g) {
  const b = g.bosses.boss;
  if (!b) return;
  let tx = b.x;
  if (b.type === 'ironMantis') {
    const t = b.turrets.find((x) => x.alive);
    if (t) tx = b.x + t.side * 50;
  }
  g.player.x += Math.max(-4, Math.min(4, tx - g.player.x));
  g.input.fire = b.state === 'fight';
}

module.exports = { L, STEP, makeEnv, run, runUntil, settle, getCaptured, shootRescue, dockCaptive, clearEnemyShots, assertSane, bossBot };
