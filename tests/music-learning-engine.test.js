'use strict';
/* 선택 활동 엔진 훅: 일반 클리어 뒤에만 'interlude', 진행은 정확히 한 번, 보스 흐름·점수·아이템 규칙은 그대로 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { L, makeEnv, run } = require('./sim-helpers.js');
const { LEVEL_CLEAR_DELAY } = require('../js/game.js');

function setup(opts) {
  const env = makeEnv(Object.assign({ interlude: true, seed: 77 }, opts));
  env.game.start();
  return env;
}

/** 클리어 직전 상태를 만든다 (남은 적 없음) — 이후는 실제 갱신 루프 */
function clearStage(env) {
  env.game.enemies = [];
  env.game.capture.captive = null;
  run(env, LEVEL_CLEAR_DELAY + 0.5);
}

const states = (env) => env.events.filter((e) => e.type === 'state').map((e) => e.data.state);

test('기본(헤드리스) 엔진은 선택 활동 없이 곧바로 다음 스테이지로 간다', () => {
  const env = makeEnv({ seed: 5 });
  env.game.start();
  clearStage(env);
  assert.equal(env.game.level, 2);
  assert.equal(env.game.state, 'playing');
  assert.equal(env.game.interludeEnabled, false);
  assert.ok(!states(env).includes('interlude'));
});

test('일반 스테이지 클리어: 보너스는 한 번, 그 뒤 interlude 로 멈추고 스스로 넘어가지 않는다', () => {
  const env = setup();
  const g = env.game;
  const before = g.score;
  clearStage(env);
  assert.equal(g.state, 'interlude');
  assert.equal(g.level, 1, '스테이지 번호는 그대로');
  assert.equal(g.score - before, L.levelClearBonus(1), '클리어 보너스는 그대로 한 번');
  assert.equal(g.interlude.nextLevel, 2);
  const snap = { score: g.score, lives: g.lives, level: g.level, time: null, enemies: g.enemies.length, twin: g.twinTimer };
  run(env, 60);
  assert.equal(g.state, 'interlude', '60초가 지나도 스스로 진행하지 않는다');
  assert.equal(g.level, snap.level);
  assert.equal(g.score, snap.score);
  assert.equal(g.lives, snap.lives);
  assert.equal(g.enemies.length, 0);
  assert.equal(g.enemyBullets.length, 0);
  const ev = env.events.filter((e) => e.type === 'state' && e.data.state === 'interlude');
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].data.level, ev[0].data.nextLevel, ev[0].data.nextIsBoss], [1, 2, false]);
});

test('continueFromInterlude: 보류 중인 진행을 정확히 한 번만 처리한다 (중복 호출·재진입 무시)', () => {
  const env = setup();
  const g = env.game;
  clearStage(env);
  assert.equal(g.continueFromInterlude(), true);
  assert.equal(g.level, 2);
  assert.equal(g.state, 'playing');
  assert.equal(g.interlude, null);
  assert.equal(g.continueFromInterlude(), false);
  assert.equal(g.continueFromInterlude(), false);
  assert.equal(g.level, 2, '두 번 눌러도 스테이지가 건너뛰어지지 않는다');
  assert.equal(env.events.filter((e) => e.type === 'music').length, 2, "시작 시 battle 1회 + 다음 스테이지 battle 1회");
  assert.equal(g.enemies.length > 0, true);
  assert.equal(g.levelClearing, false);
  // 활동 화면이 없을 때(playing)는 어떤 호출도 효과 없음
  run(env, 5);
  assert.equal(g.continueFromInterlude(), false);
});

test('보스 직전(4→5, 9→10): 일반 클리어라 제안이 열리고, 계속하면 보스 등장 연출(무적·공격 없음)이 정상으로 시작된다', () => {
  for (const [from, to] of [[4, 5], [9, 10]]) {
    const env = makeEnv({ interlude: true, seed: 11 + from });
    env.game.startAtLevel(from);
    clearStage(env);
    const g = env.game;
    assert.equal(g.state, 'interlude', `${from} 클리어 뒤 제안`);
    assert.equal(g.interlude.nextIsBoss, true);
    assert.equal(g.level, from);
    assert.equal(g.isBossStage, false);
    assert.equal(g.continueFromInterlude(), true);
    assert.equal(g.level, to);
    assert.equal(g.isBossStage, true);
    assert.ok(g.bosses.boss && g.bosses.boss.state !== 'fight', '보스는 등장 연출부터');
    assert.equal(g.banner && g.banner.text.startsWith('경고!'), true);
    assert.equal(env.events.filter((e) => e.type === 'music').pop().data.mode, 'boss', '보스 곡으로 복귀');
    assert.equal(g.state, 'playing');
  }
});

test('보스 스테이지를 클리어한 뒤에는 질문 없이 곧바로 다음 스테이지 (5→6, 10→11)', () => {
  for (const level of [5, 10]) {
    const env = makeEnv({ interlude: true, seed: 3 + level });
    env.game.startAtLevel(level);
    const g = env.game;
    assert.equal(g.isBossStage, true);
    g.bossCleared = true; // 보스 격파 처리 완료 상태 (격파 자체는 boss.test.js 가 검증)
    g.enemies = [];
    run(env, LEVEL_CLEAR_DELAY + 0.5);
    assert.equal(g.level, level + 1);
    assert.equal(g.state, 'playing');
    assert.ok(!states(env).includes('interlude'), `${level} 뒤에는 interlude 없음`);
  }
});

test('2→3 처럼 연속 일반 클리어마다 한 번씩만 제안한다 (한 클리어에 한 번)', () => {
  const env = setup();
  const g = env.game;
  for (let lv = 1; lv <= 3; lv++) {
    clearStage(env);
    assert.equal(g.state, 'interlude');
    assert.equal(g.interlude.fromLevel, lv);
    assert.equal(g.continueFromInterlude(), true);
    assert.equal(g.level, lv + 1);
  }
  assert.equal(states(env).filter((s) => s === 'interlude').length, 3);
});

test('활동 중 일시정지: 얼어 있고, 계속하면 같은 활동 화면으로 돌아오며, 일시정지 중에는 진행되지 않는다', () => {
  const env = setup();
  const g = env.game;
  clearStage(env);
  const id = g.interlude.id;
  assert.equal(g.pause(), true);
  assert.equal(g.state, 'paused');
  assert.equal(g.continueFromInterlude(), false, '일시정지 중에는 진행 불가');
  run(env, 30);
  assert.equal(g.state, 'paused');
  assert.equal(g.level, 1);
  assert.equal(g.resume(), true);
  assert.equal(g.state, 'interlude');
  const last = env.events.filter((e) => e.type === 'state').pop();
  assert.deepEqual([last.data.state, last.data.id, last.data.resumed], ['interlude', id, true]);
  assert.equal(g.continueFromInterlude(), true);
  assert.equal(g.level, 2);
  // 일반 플레이의 일시정지는 playing 으로 돌아간다
  assert.equal(g.pause(), true);
  assert.equal(g.resume(), true);
  assert.equal(g.state, 'playing');
});

test('활동 중 타이틀로 나가면 정리되고, 새 판은 깨끗하게 시작한다', () => {
  const env = setup();
  const g = env.game;
  clearStage(env);
  g.optOutOfInterludes();
  g.pause();
  g.quitToTitle();
  assert.equal(g.state, 'title');
  assert.equal(g.interlude, null);
  assert.equal(g.resumeState, 'playing');
  assert.equal(g.learningMemory.optOut, false);
  assert.equal(g.learningMemory.asked, 0);
  g.start();
  assert.equal(g.state, 'playing');
  clearStage(env);
  assert.equal(g.state, 'interlude', '새 판에서는 다시 제안한다');
  // 활동 중 재시작(리셋)도 정리
  g.startAtLevel(1);
  assert.equal(g.interlude, null);
  assert.equal(g.state, 'playing');
});

test('이번 판에서 더 묻지 않기: 이후 일반 클리어는 곧바로 다음 스테이지로', () => {
  const env = setup();
  const g = env.game;
  clearStage(env);
  g.optOutOfInterludes();
  assert.equal(g.continueFromInterlude(), true);
  clearStage(env);
  assert.equal(g.level, 3);
  assert.equal(g.state, 'playing');
});

test('입력은 활동이 열릴 때 놓이고, 누르고 있던 발사가 다음 스테이지로 새어 나가지 않는다', () => {
  const env = setup();
  const g = env.game;
  g.input.fire = true;
  g.input.left = true;
  clearStage(env);
  assert.deepEqual([g.input.fire, g.input.left, g.input.right, g.input.pointerX], [false, false, false, null]);
  const shots = g.stats.shots;
  run(env, 3); // 활동 중 시간이 흘러도 발사 없음
  assert.equal(g.stats.shots, shots);
  assert.equal(g.playerBullets.length, 0);
});

test('정답 연출은 화력·생명·캡슐·듀얼·점수에 영향을 주지 않고 활동 중에만 동작한다', () => {
  const env = setup();
  const g = env.game;
  g.dual = true;
  g.twinTimer = 7;
  g.lives = 4;
  g.capsule = null;
  assert.equal(g.learningCelebrate(), false, '활동 밖에서는 무시');
  clearStage(env);
  const snap = () => ({ score: g.score, lives: g.lives, dual: g.dual, twin: g.twinTimer, volley: g.shotsPerVolley(), bullets: g.playerBullets.length, capsule: g.capsule, level: g.level });
  const before = snap();
  assert.equal(g.learningCelebrate(), true);
  assert.ok(g.learnGlow > 0);
  run(env, 0.5);
  assert.deepEqual(snap(), before);
  run(env, 3);
  assert.equal(g.learnGlow, 0, '연출은 잠깐 뒤 끝난다');
  assert.deepEqual(snap(), before);
  g.continueFromInterlude();
  assert.equal(g.dual, true, '듀얼 유지');
  assert.equal(g.learnGlow, 0);
});

test('렌더링은 활동 상태·정답 연출 중에도 예외 없이 유한한 값만 그린다', () => {
  const env = setup();
  clearStage(env);
  env.game.learningCelebrate();
  for (let i = 0; i < 20; i++) {
    env.game.update(1 / 60);
    env.game.render(env.ctx);
  }
  assert.deepEqual(env.log.badArgs, []);
  env.game.reducedMotion = true;
  env.game.learningCelebrate();
  env.game.render(env.ctx);
  assert.deepEqual(env.log.badArgs, []);
});

test('활동 때문에 최고 점수·저장소가 바뀌지 않는다 (일시정지 제출 외 기존 동작 그대로)', () => {
  const env = setup();
  const g = env.game;
  clearStage(env);
  const keys = Array.from(env.storage.map.keys());
  g.learningCelebrate();
  g.optOutOfInterludes();
  assert.deepEqual(Array.from(env.storage.map.keys()), keys);
  for (const [k, v] of env.storage.map) assert.doesNotMatch(k + v, /learn|music|answer|quiz/i);
});
