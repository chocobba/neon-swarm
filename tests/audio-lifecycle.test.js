'use strict';
/*
 * 오디오 생명주기(제스처 → resume → 중단/재개) 논리 회귀 테스트.
 *
 * 배경: 아이폰 Safari 제보 — "배경음악만 안 들리다가 나중에는 효과음도 안 나온다".
 * 효과음(SoundFX.play)과 배경음악(MusicManager.tick)은 같은 AudioContext 가 'running' 일 때만 소리를 내므로,
 * 컨텍스트가 한 번 running 이 아니게 되었는데 되살리지 못하면 둘이 함께 멎는다. Safari 는 표준에 없는
 * 'interrupted' 상태를 보고할 수 있다(원인이 이것이라는 것은 실기기에서 확인되지 않은 가설).
 *
 * 한계: 아래는 가짜 AudioContext 로 상태 기계만 검증합니다. 실제 Safari/iOS 동작의 증거가 아닙니다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../js/music.js');
const { SoundFX } = require('../js/audio.js');
const { withFakeAudioContext } = require('./fake-audio.js');

function startPlaying(fx) {
  fx.music.setMode('battle');
  fx.music.setGamePaused(false);
}

function tickFor(env, ctx, seconds, dt = 0.05) {
  for (let t = 0; t < seconds; t += dt) {
    ctx.advance(dt);
    env.timers.fire();
  }
}

test('interrupted 상태에서 제스처(unlock)가 오면 resume 을 호출해 효과음과 배경음악이 함께 되살아난다', () => {
  withFakeAudioContext({ state: 'running' }, (env) => {
    const fx = new SoundFX({ bgmOn: true, bgmVolume: 0.2, sfxVolume: 1 });
    fx.unlock();
    const ctx = env.ctxs[0];
    startPlaying(fx);
    tickFor(env, ctx, 1);
    assert.ok(fx.music.stats.notes > 0, 'BGM plays while running');
    // 전화·알림·화면 잠금 등으로 시스템이 컨텍스트를 중단했다고 가정
    ctx.setState('interrupted');
    const notes = fx.music.stats.notes;
    const oscs = ctx.created.osc;
    tickFor(env, ctx, 1);
    assert.equal(fx.music.stats.notes, notes, 'BGM schedules nothing while interrupted');
    fx.play('explode');
    fx.play('powerup');
    assert.equal(ctx.created.osc, oscs, 'SFX is silent too while interrupted (shared context)');
    // 제스처 없이는 resume 을 시도하지 않는다
    assert.equal(ctx.resumeCalls, 0);
    // 사용자 제스처
    fx.unlock();
    assert.equal(ctx.resumeCalls, 1, 'unlock() resumes an interrupted context');
    assert.equal(ctx.state, 'running');
    fx.play('powerup');
    assert.ok(ctx.created.osc > oscs, 'SFX audible again');
    tickFor(env, ctx, 1);
    assert.ok(fx.music.stats.notes > notes, 'BGM resumes scheduling');
    assert.equal(env.ctxs.length, 1, 'still one shared AudioContext');
    assert.equal(env.timers.active.size, 1, 'exactly one scheduler timer');
    fx.music.reset();
  });
});

test('거부되는 resume 은 처리되지 않은 rejection 을 만들지 않고, 다음 제스처에서만 다시 시도한다 (타이머 재시도 없음)', async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    await withFakeAudioContext({ state: 'interrupted', resumeMode: 'reject' }, async (env) => {
      const fx = new SoundFX();
      fx.unlock();
      startPlaying(fx);
      const ctx = env.ctxs[0];
      const timersBefore = env.timers.created;
      assert.equal(ctx.resumeCalls, 1);
      tickFor(env, ctx, 3);
      await new Promise((r) => setImmediate(r));
      assert.equal(ctx.resumeCalls, 1, 'no automatic retry without a gesture');
      assert.equal(env.timers.created, timersBefore, 'SoundFX created no retry timers');
      assert.equal(fx.music.stats.notes, 0);
      fx.unlock();
      assert.equal(ctx.resumeCalls, 2, 'one attempt per gesture');
      ctx.resumeMode = 'ok';
      fx.unlock();
      assert.equal(ctx.state, 'running');
      tickFor(env, ctx, 1);
      assert.ok(fx.music.stats.notes > 0);
      fx.music.reset();
    });
    await new Promise((r) => setImmediate(r));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test('끝나지 않는 resume()·상태가 그대로인 resume() 이어도 제스처마다 한 번씩만 시도하고 스케줄러는 1개를 유지한다', () => {
  for (const mode of ['pending', 'stay']) {
    withFakeAudioContext({ state: 'interrupted', resumeMode: mode }, (env) => {
      const fx = new SoundFX();
      fx.unlock();
      startPlaying(fx);
      const ctx = env.ctxs[0];
      for (let i = 0; i < 5; i++) fx.unlock();
      assert.equal(ctx.resumeCalls, 6, `${mode}: unlock 6번 → resume 6번, 그 이상 없음`);
      assert.ok(env.timers.active.size <= 1, `${mode}: at most one timer`);
      assert.equal(fx.music.stats.notes, 0, `${mode}: nothing scheduled while not running`);
      assert.equal(fx.status().ctxState, 'interrupted');
      fx.music.reset();
    });
  }
});

test('탭 숨김(suspend) → 복귀 제스처(unlock) 후에도 스케줄러는 하나뿐이고 음악이 이어진다', () => {
  withFakeAudioContext({ state: 'running' }, (env) => {
    const fx = new SoundFX();
    fx.unlock();
    startPlaying(fx);
    const ctx = env.ctxs[0];
    tickFor(env, ctx, 1);
    for (let i = 0; i < 3; i++) {
      fx.suspend();
      assert.equal(ctx.state, 'suspended');
      assert.equal(fx.music.running, false);
      fx.unlock();
      assert.equal(ctx.state, 'running');
      assert.equal(fx.music.running, true);
      tickFor(env, ctx, 0.6);
    }
    assert.equal(env.timers.active.size, 1);
    assert.equal(env.ctxs.length, 1);
    fx.music.reset();
  });
});

test('suspend() 직후 resume 이 이전 중단 상태(interrupted)에서도 동작한다', () => {
  withFakeAudioContext({ state: 'running' }, (env) => {
    const fx = new SoundFX();
    fx.unlock();
    startPlaying(fx);
    const ctx = env.ctxs[0];
    fx.suspend(); // running → suspended
    ctx.setState('interrupted'); // 시스템이 이어서 중단 상태로 바꿈
    fx.unlock();
    assert.equal(ctx.state, 'running');
    fx.music.reset();
  });
});

test('컨텍스트가 closed 가 되어 못 쓰게 되면 새로 만들어 연결하고, 옛 스케줄러는 정리된다', () => {
  withFakeAudioContext({ state: 'running' }, (env) => {
    const fx = new SoundFX({ bgmOn: true, bgmVolume: 0.2, sfxVolume: 0.7 });
    fx.unlock();
    startPlaying(fx);
    const old = env.ctxs[0];
    tickFor(env, old, 1);
    old.setState('closed');
    fx.unlock();
    assert.equal(env.ctxs.length, 2, 'replacement context created only after closed');
    const neu = env.ctxs[1];
    assert.equal(fx.ctx, neu);
    assert.equal(fx.sfxBus.gain.value, 0.7, 'sfx volume carried over');
    assert.equal(neu.state, 'running');
    tickFor(env, neu, 1);
    assert.ok(fx.music.stats.notes > 0);
    assert.equal(fx.music.ctx, neu, 'music follows the new context');
    assert.equal(env.timers.active.size, 1, 'old timer cleared, exactly one remains');
    const oscs = neu.created.osc;
    fx.play('shoot');
    assert.ok(neu.created.osc > oscs, 'SFX works on the new context');
    fx.unlock();
    assert.equal(env.ctxs.length, 2, 'running context is reused');
    fx.music.reset();
  });
});

test('statechange 와 resume 완료가 onchange 콜백으로 전달된다 (상태 표시 갱신용)', async () => {
  await withFakeAudioContext({ state: 'running' }, async (env) => {
    const fx = new SoundFX();
    let calls = 0;
    fx.onchange = () => calls++;
    fx.unlock();
    const ctx = env.ctxs[0];
    const before = calls;
    ctx.setState('interrupted');
    assert.ok(calls > before, 'statechange notifies');
    assert.equal(fx.status().ctxState, 'interrupted');
    fx.onchange = () => {
      throw new Error('listener bug');
    };
    assert.doesNotThrow(() => ctx.setState('running'));
    assert.doesNotThrow(() => fx.unlock());
    fx.music.reset();
  });
});

test('AudioContext 가 없으면 예외 없이 locked 로 보고하고, 상태 표시는 정직하게 안내한다', () => {
  const saved = globalThis.AudioContext;
  const savedW = globalThis.webkitAudioContext;
  delete globalThis.AudioContext;
  delete globalThis.webkitAudioContext;
  try {
    const fx = new SoundFX();
    assert.doesNotThrow(() => fx.unlock());
    assert.equal(fx.status().ctxState, null);
    assert.equal(fx.status().supported, false);
  } finally {
    if (saved !== undefined) globalThis.AudioContext = saved;
    if (savedW !== undefined) globalThis.webkitAudioContext = savedW;
  }
});

// ── 상태 문구: 설정 때문에 안 들리는 것과 소리 장치 문제를 구별하고, 실제로 돌기 전에는 '재생 중'이라고 하지 않는다 ──

const base = { enabled: true, volume: 0.2, globalMuted: false, gameState: 'playing', ctxState: 'running', running: true, supported: true };

test('bgmStatus: 설정/게임 상태/장치 상태를 정해진 우선순위로 정직하게 구분한다', () => {
  const s = (o) => M.bgmStatus(Object.assign({}, base, o));
  assert.equal(s({}).code, 'playing');
  assert.equal(s({ enabled: false }).code, 'off');
  assert.equal(s({ globalMuted: true }).code, 'muted');
  assert.equal(s({ volume: 0 }).code, 'volume0');
  assert.equal(s({ gameState: 'title', running: false }).code, 'idle');
  assert.equal(s({ gameState: 'paused', running: false }).code, 'idle');
  assert.equal(s({ gameState: 'gameover', running: false }).code, 'idle');
  assert.equal(s({ ctxState: null, running: false }).code, 'locked');
  assert.equal(s({ supported: false, ctxState: null, running: false }).code, 'unsupported');
  for (const st of ['suspended', 'interrupted']) assert.equal(s({ ctxState: st, running: false }).code, 'blocked', st);
  assert.equal(s({ ctxState: 'closed', running: false }).code, 'blocked');
  // 컨텍스트는 running 이지만 스케줄러가 아직 안 돌면 '재생 중'이 아니라 '준비 중'
  assert.equal(s({ running: false }).code, 'starting');
  // 우선순위: 설정 때문에 안 들리는 경우가 장치 문제보다 먼저 설명된다
  assert.equal(s({ globalMuted: true, ctxState: 'interrupted', running: false }).code, 'muted');
  assert.equal(s({ enabled: false, globalMuted: true }).code, 'off');
  for (const code of ['playing', 'off', 'muted', 'volume0', 'idle', 'locked', 'blocked', 'starting']) {
    const o = { playing: {}, off: { enabled: false }, muted: { globalMuted: true }, volume0: { volume: 0 }, idle: { gameState: 'title' }, locked: { ctxState: null }, blocked: { ctxState: 'interrupted' }, starting: { running: false } }[code];
    assert.match(s(o).text, /[가-힣]/, code + ' has Korean text');
  }
});

test('bgmStatus: 막힌 장치 상태에서는 화면을 누르라고 안내하고, 효과음도 같은 장치를 쓴다고 알린다', () => {
  const b = M.bgmStatus(Object.assign({}, base, { ctxState: 'interrupted', running: false }));
  assert.match(b.text, /누르/);
  assert.match(b.text, /효과음/);
  assert.equal(b.blocked, true);
  assert.equal(M.bgmStatus(base).blocked, false);
});
