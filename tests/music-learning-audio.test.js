'use strict';
/*
 * 선택 활동의 소리 계층 (SoundFX.playLearningTones 등): 같은 컨텍스트 재사용, 막힌 소리는 재생·채점하지 않음,
 * 오래된 요청 취소, 노드 상한, 설정 복구. 가짜 AudioContext 로 논리만 검증 — 실제 신호는 E2E(AnalyserNode)가 확인한다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { SoundFX } = require('../js/audio.js');
const ML = require('../js/music-learning.js');
const { withFakeAudioContextAsync } = require('./fake-audio.js');

/** 만들어지는 오실레이터의 주파수·게인 최대값을 기록 */
function spy(ctx) {
  const rec = { freqs: [], peaks: [] };
  const mkOsc = ctx.createOscillator.bind(ctx);
  ctx.createOscillator = () => {
    const o = mkOsc();
    const f = o.frequency.setValueAtTime;
    o.frequency.setValueAtTime = (v, t) => {
      rec.freqs.push(v);
      return f(v, t);
    };
    return o;
  };
  const mkGain = ctx.createGain.bind(ctx);
  ctx.createGain = () => {
    const g = mkGain();
    const r = g.gain.linearRampToValueAtTime;
    g.gain.linearRampToValueAtTime = (v, t) => {
      rec.peaks.push(v);
      return r(v, t);
    };
    return g;
  };
  return rec;
}

const FREQS = [ML.SCALE[0], ML.SCALE[4]];

test('컨텍스트가 running 이면 같은 컨텍스트로 요청한 주파수를 그대로, 작은 음량의 부드러운 음으로 낸다', async () => {
  await withFakeAudioContextAsync({ state: 'running' }, async (env) => {
    const fx = new SoundFX({ bgmOn: true, bgmVolume: 0.2, sfxVolume: 1 });
    fx.unlock();
    const ctx = env.ctxs[0];
    const rec = spy(ctx);
    const res = await fx.playLearningTones(FREQS, { noteSeconds: 0.6, gap: 0.4 });
    assert.equal(res.ok, true);
    assert.deepEqual(rec.freqs, FREQS, '요청한 주파수 그대로');
    assert.equal(env.ctxs.length, 1, '컨텍스트는 하나');
    assert.equal(fx.learningVoiceCount, 2);
    assert.deepEqual(res.offsets.map((x) => +x.toFixed(2)), [0.06, 1.06]);
    assert.ok(rec.peaks.every((p) => p > 0 && p <= 0.25), '귀를 해치지 않는 작은 음량: ' + rec.peaks);
    ctx.advance(3);
    assert.equal(fx.learningVoiceCount, 0, '끝난 음은 정리된다');
  });
});

test('전체 음소거·효과음 0%·AudioContext 없음이면 노드를 만들지 않고 이유를 돌려준다 (들은 것으로 치지 않음)', async () => {
  await withFakeAudioContextAsync({ state: 'running' }, async (env) => {
    const fx = new SoundFX({ sfxVolume: 1 });
    fx.unlock();
    const ctx = env.ctxs[0];
    fx.setMuted(true);
    let res = await fx.playLearningTones(FREQS);
    assert.deepEqual([res.ok, res.reason], [false, 'muted']);
    fx.setMuted(false);
    fx.setSfxVolume(0);
    res = await fx.playLearningTones(FREQS);
    assert.deepEqual([res.ok, res.reason], [false, 'volume0']);
    assert.equal(ctx.created.osc, 0);
    assert.equal(fx.learningVoiceCount, 0);
  });
  const saved = globalThis.AudioContext;
  delete globalThis.AudioContext;
  try {
    const fx = new SoundFX({});
    const res = await fx.playLearningTones(FREQS);
    assert.deepEqual([res.ok, res.reason], [false, 'unsupported']);
    assert.equal(fx.learningAudioState().supported, false);
  } finally {
    if (saved !== undefined) globalThis.AudioContext = saved;
  }
});

test('잘못된 주파수(범위 밖·NaN·너무 많은 음)는 거부한다', async () => {
  await withFakeAudioContextAsync({ state: 'running' }, async (env) => {
    const fx = new SoundFX({});
    fx.unlock();
    for (const bad of [[], [100], [5000], [NaN], [300, 'x'], [300, 300, 300, 300, 300]]) {
      const res = await fx.playLearningTones(bad);
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'error');
    }
    assert.equal(env.ctxs[0].created.osc, 0);
  });
});

test('멈춰 있던 컨텍스트: 제스처 안의 재생 요청이 resume 해서 소리를 내고, 거부·무반응이면 blocked 로 정직하게 실패한다', async () => {
  await withFakeAudioContextAsync({ state: 'suspended', resumeMode: 'ok' }, async (env) => {
    const fx = new SoundFX({});
    const res = await fx.playLearningTones(FREQS);
    assert.equal(res.ok, true);
    assert.equal(env.ctxs[0].state, 'running');
    assert.ok(env.ctxs[0].resumeCalls >= 1);
  });
  await withFakeAudioContextAsync({ state: 'suspended', resumeMode: 'later' }, async (env) => {
    const fx = new SoundFX({});
    const res = await fx.playLearningTones(FREQS);
    assert.equal(res.ok, true, '비동기로 running 이 되어도 기다렸다가 소리를 낸다');
    assert.equal(fx.learningVoiceCount, 2);
  });
  for (const mode of ['reject', 'stay', 'pending']) {
    await withFakeAudioContextAsync({ state: 'suspended', resumeMode: mode }, async (env) => {
      const fx = new SoundFX({});
      const res = await fx.playLearningTones(FREQS, { resumeTimeoutMs: 30 });
      assert.deepEqual([res.ok, res.reason], [false, 'blocked'], mode);
      assert.equal(env.ctxs[0].created.osc, 0, '막힌 소리를 예약하지 않는다: ' + mode);
      if (mode === 'reject') assert.ok(fx.resumeFailures >= 1);
    });
  }
  // Safari 가 보고한다고 알려진 interrupted 상태도 같은 경로로 복구
  await withFakeAudioContextAsync({ state: 'interrupted', resumeMode: 'ok' }, async (env) => {
    const fx = new SoundFX({});
    const res = await fx.playLearningTones(FREQS);
    assert.equal(res.ok, true);
  });
});

test('기다리는 사이 요청이 오래되면(다시 듣기·건너뛰기·일시정지) 소리를 내지 않는다', async () => {
  await withFakeAudioContextAsync({ state: 'suspended', resumeMode: 'later' }, async (env) => {
    const fx = new SoundFX({});
    let current = true;
    const pending = fx.playLearningTones(FREQS, { isCurrent: () => current });
    current = false; // resume 이 끝나기 전에 취소
    const res = await pending;
    assert.deepEqual([res.ok, res.reason], [false, 'cancelled']);
    assert.equal(env.ctxs[0].created.osc, 0, '뒤늦은 오래된 소리 없음');
  });
  // resume 하는 사이 음소거되면 재생하지 않음
  await withFakeAudioContextAsync({ state: 'suspended', resumeMode: 'later' }, async (env) => {
    const fx = new SoundFX({});
    const pending = fx.playLearningTones(FREQS);
    fx.setMuted(true);
    const res = await pending;
    assert.deepEqual([res.ok, res.reason], [false, 'muted']);
    assert.equal(env.ctxs[0].created.osc, 0);
  });
});

test('다시 듣기·취소: 이전 소리는 즉시 끊기고 노드는 늘어나지 않는다', async () => {
  await withFakeAudioContextAsync({ state: 'running' }, async (env) => {
    const fx = new SoundFX({});
    fx.unlock();
    for (let i = 0; i < 25; i++) {
      const res = await fx.playLearningTones([ML.SCALE[0], ML.SCALE[2], ML.SCALE[4]]);
      assert.equal(res.ok, true);
      assert.ok(fx.learningVoiceCount <= 3, '동시에 살아 있는 음은 최대 3개');
    }
    fx.cancelLearningTones();
    assert.equal(fx.learningVoiceCount, 0);
    const ctx = env.ctxs[0];
    ctx.advance(0.001);
    // 취소된 노드는 곧 정지 시간이 지나면 사라진다
    ctx.advance(5);
    assert.equal(ctx.live.size, 0, '살아 있는 소스 노드 없음');
  });
});

test('활동 중에는 게임 효과음이 멈추고, 끝나면 돌아온다 (같은 컨텍스트)', async () => {
  await withFakeAudioContextAsync({ state: 'running' }, async (env) => {
    const fx = new SoundFX({});
    fx.unlock();
    const ctx = env.ctxs[0];
    fx.play('powerup');
    const base = ctx.created.osc;
    assert.ok(base > 0);
    ctx.advance(1);
    fx.beginLearning();
    fx.play('powerup');
    fx.play('explode');
    assert.equal(ctx.created.osc, base, '활동 중 게임 효과음 없음');
    const res = await fx.playLearningTones(FREQS);
    assert.equal(res.ok, true, '활동 소리는 낸다');
    fx.endLearning();
    assert.equal(fx.learningVoiceCount, 0, '종료 시 남은 소리 정리');
    ctx.advance(1);
    const n = ctx.created.osc;
    fx.play('powerup');
    assert.ok(ctx.created.osc > n, '종료 후 효과음 복귀');
    assert.equal(env.ctxs.length, 1);
  });
});

test('"이번 활동만 소리 켜기": 음소거·볼륨 0 을 임시로 풀었다가 끝나면 원래대로 되돌리고, 배경음악 설정은 건드리지 않는다', async () => {
  await withFakeAudioContextAsync({ state: 'running' }, async () => {
    const fx = new SoundFX({ bgmOn: false, bgmVolume: 0.35, sfxVolume: 0 });
    fx.unlock();
    fx.setMuted(true);
    fx.beginLearning();
    assert.equal(ML.evaluateAudio(fx.learningAudioState()).code, 'muted');
    fx.enableLearningOutput();
    assert.equal(fx.muted, false);
    assert.equal(fx.sfxVolume, 0.8);
    assert.equal(ML.evaluateAudio(fx.learningAudioState()).code, 'ready');
    const res = await fx.playLearningTones(FREQS);
    assert.equal(res.ok, true);
    fx.endLearning();
    assert.equal(fx.muted, true, '전체 음소거 원복');
    assert.equal(fx.sfxVolume, 0);
    assert.equal(fx.music.enabled, false, 'BGM 꺼짐 유지');
    assert.equal(fx.music.volume, 0.35, 'BGM 볼륨 유지');
    assert.equal(fx.music.globalMuted, true);
    assert.equal(fx.learning.override, null);
  });
});

test('활동 중 사용자가 직접 다시 바꾼 소리 설정은 종료 때 덮어쓰지 않는다', async () => {
  await withFakeAudioContextAsync({ state: 'running' }, async () => {
    const fx = new SoundFX({ sfxVolume: 0.2 });
    fx.unlock();
    fx.setMuted(true);
    fx.beginLearning();
    fx.enableLearningOutput();
    fx.setMuted(true); // 사용자가 M 으로 다시 음소거
    fx.setSfxVolume(0.5); // 슬라이더를 직접 조절
    fx.endLearning();
    assert.equal(fx.muted, true, '사용자의 선택 유지');
    assert.equal(fx.sfxVolume, 0.5, '사용자의 선택 유지');
  });
  // override 가 없으면 아무것도 바꾸지 않음
  await withFakeAudioContextAsync({ state: 'running' }, async () => {
    const fx = new SoundFX({ sfxVolume: 0.6 });
    fx.unlock();
    fx.beginLearning();
    fx.endLearning();
    assert.equal(fx.sfxVolume, 0.6);
    assert.equal(fx.muted, false);
  });
});

test('learningAudioState 는 실제 값(컨텍스트 상태·음소거·볼륨)을 그대로 보여 준다', async () => {
  await withFakeAudioContextAsync({ state: 'suspended', resumeMode: 'stay' }, async () => {
    const fx = new SoundFX({ sfxVolume: 0.7 });
    assert.deepEqual(fx.learningAudioState().ctxState, null);
    fx.unlock();
    const st = fx.learningAudioState();
    assert.deepEqual([st.supported, st.ctxState, st.muted, st.sfxVolume], [true, 'suspended', false, 0.7]);
    assert.equal(ML.evaluateAudio(st).code, 'needs-gesture');
  });
});
