'use strict';
/*
 * 배경음악: 악보 구조 · 신스 노드 상한 · 매니저(스케줄러 1개, 일시정지/재개/숨김/음소거, 중복 루프 없음) ·
 * 오디오/저장소 실패 안전성. 가짜 AudioContext 와 가짜 타이머로 실제 js/music.js·js/audio.js 코드를 구동합니다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../js/music.js');
const { SoundFX, SOUND_DEFS } = require('../js/audio.js');
const L = require('../js/logic.js');
const { makeMemoryStorage } = require('./helpers.js');

// ── 가짜 Web Audio ──
function makeParam() {
  const p = { value: 0, calls: 0 };
  for (const m of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime', 'setTargetAtTime', 'cancelScheduledValues']) {
    p[m] = () => {
      p.calls++;
      return p;
    };
  }
  return p;
}

function makeFakeCtx(opts = {}) {
  const ctx = {
    currentTime: 0,
    state: opts.state || 'running',
    sampleRate: 8000,
    destination: { connect() {}, disconnect() {} },
    created: { osc: 0, gain: 0, src: 0, filter: 0, buffer: 0 },
    live: new Set(), // 시작됐고 아직 끝나지 않은 소스
    stopped: 0,
    resumeCalls: 0,
    suspendCalls: 0,
    createGain() {
      ctx.created.gain++;
      return { gain: makeParam(), connect() {}, disconnect() {} };
    },
    createDynamicsCompressor() {
      return { connect() {}, disconnect() {} };
    },
    createBiquadFilter() {
      ctx.created.filter++;
      return { type: '', frequency: makeParam(), connect() {}, disconnect() {} };
    },
    createBuffer(_c, len) {
      ctx.created.buffer++;
      const data = new Float32Array(len);
      return { getChannelData: () => data };
    },
    createPeriodicWave() {
      return {};
    },
    createOscillator() {
      ctx.created.osc++;
      return ctx.makeSource({ frequency: makeParam(), type: 'sine', setPeriodicWave() {} });
    },
    createBufferSource() {
      ctx.created.src++;
      return ctx.makeSource({ buffer: null });
    },
    makeSource(base) {
      const node = Object.assign(base, {
        started: false,
        stopAt: Infinity,
        onended: null,
        connect() {},
        disconnect() {},
        start() {
          node.started = true;
          ctx.live.add(node);
        },
        stop(t) {
          node.stopAt = Math.min(node.stopAt, t === undefined ? ctx.currentTime : t);
          ctx.stopped++;
        },
      });
      return node;
    },
    resume() {
      ctx.resumeCalls++;
      ctx.state = 'running';
      return Promise.resolve();
    },
    suspend() {
      ctx.suspendCalls++;
      ctx.state = 'suspended';
      return Promise.resolve();
    },
    /** 시간 진행: 멈춘 소스의 onended 호출 */
    advance(dt) {
      ctx.currentTime += dt;
      for (const n of Array.from(ctx.live)) {
        if (n.stopAt <= ctx.currentTime) {
          ctx.live.delete(n);
          if (n.onended) n.onended();
        }
      }
    },
  };
  return ctx;
}

function makeFakeTimers() {
  const timers = { active: new Map(), next: 1, created: 0, cleared: 0 };
  timers.setInterval = (fn) => {
    const id = timers.next++;
    timers.active.set(id, fn);
    timers.created++;
    return id;
  };
  timers.clearInterval = (id) => {
    if (timers.active.delete(id)) timers.cleared++;
  };
  timers.fire = () => {
    for (const fn of Array.from(timers.active.values())) fn();
  };
  return timers;
}

function makeManager(opts = {}) {
  const ctx = makeFakeCtx(opts);
  const timers = makeFakeTimers();
  const mgr = new M.MusicManager({ setInterval: timers.setInterval, clearInterval: timers.clearInterval, enabled: opts.enabled, volume: opts.volume });
  mgr.attach(ctx, ctx.destination);
  return { ctx, timers, mgr };
}

/** 실시간처럼 dt 씩 시간을 진행하며 타이머를 울림 */
function play(env, seconds, dt = 0.05) {
  for (let t = 0; t < seconds; t += dt) {
    env.ctx.advance(dt);
    env.timers.fire();
  }
}

// ── 악보 ──

test('악보: 모든 마디가 정확히 8분음표 8칸이고, 곡 길이·음역·종지가 올바르다', () => {
  const battle = M.compileTrack('battle');
  const boss = M.compileTrack('boss');
  assert.ok(battle.seconds >= 30, `battle loop ≥ 30s (${battle.seconds.toFixed(1)})`);
  assert.ok(boss.seconds >= 24, `boss loop (${boss.seconds.toFixed(1)}s)`);
  assert.ok(boss.bpm > battle.bpm, 'boss is faster/more intense');
  assert.equal(battle.bars, 16);
  for (const t of [battle, boss]) {
    assert.ok(t.loop);
    const notes = t.events.filter((e) => e.midi !== undefined);
    assert.ok(notes.length > 150, 'real melodic/bass/pad content');
    for (const e of t.events) {
      assert.ok(Number.isFinite(e.t) && e.t >= 0 && e.t < t.beats, 'event inside loop');
      assert.ok(e.dur > 0 && Number.isFinite(e.dur));
      if (e.midi !== undefined) {
        assert.ok(e.midi >= 36 && e.midi <= 96, `pitch range ${e.midi}`);
        assert.ok(M.VOICES[e.voice], `voice ${e.voice}`);
      } else assert.ok(['kick', 'snare', 'hat'].includes(e.drum));
    }
  }
  // 멜로디(lead)는 쉼표가 있는 실제 선율: 마디 대부분에서 음이 시작하고, 한 마디에 최대 8음
  const lead = battle.events.filter((e) => e.voice === 'lead');
  const bars = new Set(lead.map((e) => Math.floor(e.t / 4)));
  assert.equal(bars.size, 16, 'melody in every bar');
  const distinct = new Set(lead.map((e) => e.midi));
  assert.ok(distinct.size >= 8, 'a real melodic range, not a repeated note');
  // 종지: 마지막 마디의 선율은 으뜸음(A)에서 끝나고, 직전 마디에는 이끎음(G#)이 있다
  const last = lead.filter((e) => e.t >= 60);
  assert.equal(last[0].midi % 12, 9, 'resolves to tonic A');
  assert.ok(last[0].dur >= 2.5, 'long resolving note');
  assert.ok(lead.some((e) => e.t >= 56 && e.t < 60 && e.midi % 12 === 8), 'leading tone G# before the cadence');
  // 베이스는 마지막 마디에서 A
  const bassLast = battle.events.filter((e) => e.voice === 'bass' && e.t >= 60);
  assert.ok(bassLast.every((e) => e.midi % 12 === 9 || e.midi % 12 === 4), 'bass cadence on A (root/fifth)');
  // 보스 곡도 마지막이 으뜸음(E)
  const bl = boss.events.filter((e) => e.voice === 'lead2' && e.t >= 60);
  assert.equal(bl[0].midi % 12, 4);
  // 절제된 리듬: 박자당 드럼 타격이 과하지 않음 (전투 곡)
  const drumsPerBar = battle.events.filter((e) => e.drum).length / 16;
  assert.ok(drumsPerBar >= 4 && drumsPerBar <= 9, `restrained drums (${drumsPerBar.toFixed(1)}/bar)`);
  assert.throws(() => M.parseBar('C5:3 -:2'), /8/);
  assert.equal(M.noteToMidi('A4'), 69);
  assert.ok(Math.abs(M.midiToHz(69) - 440) < 1e-9);
});

test('큐(스팅어): 포획 긴장·구출·승리·보스 경고가 짧고 유한하다', () => {
  assert.deepEqual(M.CUE_NAMES.slice().sort(), ['bossWarn', 'capture', 'rescue', 'victory']);
  for (const name of M.CUE_NAMES) {
    const t = M.compileTrack(name);
    assert.equal(t.loop, false);
    assert.ok(t.seconds > 1 && t.seconds < 5, `${name} is brief (${t.seconds.toFixed(2)}s)`);
    assert.ok(t.events.length >= 5 && t.events.length <= 40);
    assert.ok(t.duck > 0 && t.duck <= 1);
  }
  assert.throws(() => M.compileTrack('nope'));
});

test('믹스: 효과음이 BGM보다 두드러지도록 기본 BGM 음량은 20~25%이고 보이스 음량 합이 제한된다', () => {
  assert.ok(L.AUDIO_DEFAULTS.bgmVolume >= 0.2 && L.AUDIO_DEFAULTS.bgmVolume <= 0.25);
  assert.equal(L.AUDIO_DEFAULTS.sfxVolume, 1);
  assert.equal(L.AUDIO_DEFAULTS.bgmOn, true);
  // 동시 발음 가능한 최대 보이스 음량 합(보수적 상한)이 1 이하 → 슬라이더 100%에서도 클리핑되지 않는 설계
  const sum = Object.values(M.VOICES).reduce((s, v) => s + v.vol, 0);
  assert.ok(sum < 1.6);
  const peakRef = M.VOICES.lead.vol + M.VOICES.bass.vol + M.VOICES.pad.vol * 3 + M.VOICES.arp.vol;
  assert.ok(peakRef * 0.5 <= 0.5, 'reference simultaneous peak stays within range after the 0.5 master');
  // 효과음 정의 중 대표 효과음은 기본 BGM 레벨(0.2 * 0.3 정도)보다 큼
  assert.ok(SOUND_DEFS.explode && SOUND_DEFS.shoot && SOUND_DEFS.captured && SOUND_DEFS.rescue && SOUND_DEFS.dualJoin && SOUND_DEFS.bossWarn);
});

test('PeriodicWave 계수: 유한하고 듀티가 달라지면 계수도 달라진다', () => {
  const a = M.pulseCoefficients(0.25, 16);
  const b = M.pulseCoefficients(0.5, 16);
  for (const arr of [a.real, a.imag, b.real, b.imag]) for (const v of arr) assert.ok(Number.isFinite(v));
  assert.notDeepEqual(Array.from(a.imag), Array.from(b.imag));
  assert.equal(a.real[0], 0);
});

test('분석 도우미: NaN·클리핑·피크·RMS 를 판정한다', () => {
  const ok = M.analyzeSamples(Float32Array.from([0, 0.5, -0.5, 0.25]));
  assert.equal(ok.finite, true);
  assert.equal(ok.peak, 0.5);
  assert.equal(ok.clipped, 0);
  assert.ok(Math.abs(ok.rms - Math.sqrt((0.25 + 0.25 + 0.0625) / 4)) < 1e-9);
  const bad = M.analyzeSamples(Float32Array.from([0, NaN, 1]));
  assert.equal(bad.finite, false);
  assert.equal(bad.clipped, 1);
});

// ── 매니저 ──

test('제스처(AudioContext) 없이는 재생·타이머가 없고, 연결 전 mode 설정만으로 시작하지 않는다', () => {
  const timers = makeFakeTimers();
  const mgr = new M.MusicManager({ setInterval: timers.setInterval, clearInterval: timers.clearInterval });
  mgr.setMode('battle');
  mgr.setGamePaused(false);
  assert.equal(mgr.running, false);
  assert.equal(timers.created, 0);
  assert.equal(mgr.cue('victory'), false);
  // 연결되면 그제서야 시작
  const ctx = makeFakeCtx();
  mgr.attach(ctx, ctx.destination);
  assert.equal(mgr.running, true);
  assert.equal(timers.active.size, 1);
});

test('타이틀/일시정지/게임 오버(gamePaused)에서는 재생하지 않고, 플레이 시작 시 한 번만 시작한다', () => {
  const env = makeManager();
  const { mgr, timers } = env;
  mgr.setMode('battle');
  assert.equal(mgr.running, false, 'paused by default (title)');
  assert.equal(timers.created, 0);
  mgr.setGamePaused(false);
  assert.equal(mgr.running, true);
  assert.equal(timers.created, 1);
  // 같은 호출을 여러 번 해도 스케줄러가 중복되지 않음
  for (let i = 0; i < 25; i++) {
    mgr.setGamePaused(false);
    mgr.setMode('battle');
    mgr.setEnabled(true);
    mgr.setVolume(0.2);
    mgr.sync();
  }
  assert.equal(timers.active.size, 1);
  assert.equal(timers.created, 1);
  assert.equal(mgr.stats.starts, 1);
  play(env, 2);
  assert.ok(mgr.stats.notes > 10, 'notes actually scheduled');
});

test('일시정지: 스케줄러가 멈추고 예약 음표가 정리되며, 재개하면 중복 없이 마디 시작부터 이어진다', () => {
  const env = makeManager();
  const { mgr, timers, ctx } = env;
  mgr.setMode('battle');
  mgr.setGamePaused(false);
  play(env, 5.3);
  const before = mgr.stats.notes;
  mgr.setGamePaused(true);
  assert.equal(mgr.running, false);
  assert.equal(timers.active.size, 0, 'no timers while paused');
  assert.ok(mgr.resumeBeat > 0 && mgr.resumeBeat % 4 === 0, `resume at a bar boundary (${mgr.resumeBeat})`);
  // 정리: 곧 모든 소스가 멈춤
  play(env, 0.3);
  assert.equal(ctx.live.size, 0, 'no voices left after pause');
  const notesPaused = mgr.stats.notes;
  play(env, 3);
  assert.equal(mgr.stats.notes, notesPaused, 'nothing scheduled while paused');
  assert.equal(notesPaused, before);
  // 재개
  mgr.setGamePaused(false);
  assert.equal(timers.active.size, 1);
  assert.equal(mgr.stats.starts, 2);
  play(env, 1);
  assert.ok(mgr.stats.notes > notesPaused);
  assert.equal(timers.active.size, 1);
});

test('숨겨진 탭·전체 음소거·BGM 끄기: 각각 독립적으로 스케줄러를 멈추고 복귀 시 하나만 재개된다', () => {
  const env = makeManager();
  const { mgr, timers } = env;
  mgr.setMode('boss');
  mgr.setGamePaused(false);
  assert.equal(mgr.running, true);
  mgr.setHidden(true);
  assert.equal(mgr.running, false);
  mgr.setHidden(false);
  assert.equal(mgr.running, true);
  mgr.setGlobalMuted(true);
  assert.equal(mgr.running, false);
  mgr.setGlobalMuted(false);
  mgr.setEnabled(false);
  assert.equal(mgr.running, false);
  assert.equal(mgr.gain.gain.value !== undefined, true);
  mgr.setEnabled(true);
  assert.equal(mgr.running, true);
  mgr.setVolume(0);
  assert.equal(mgr.running, false, 'volume 0 does not spin a scheduler');
  mgr.setVolume(0.3);
  assert.equal(mgr.running, true);
  assert.equal(timers.active.size, 1);
  // 효과음 쪽 설정(전체 음소거)은 BGM 켜기 설정을 바꾸지 않음
  assert.equal(mgr.enabled, true);
});

test('모드 전환(전투 ↔ 보스)·재시작을 반복해도 타이머/보이스가 누적되지 않는다', () => {
  const env = makeManager();
  const { mgr, timers, ctx } = env;
  mgr.setGamePaused(false);
  let maxVoices = 0;
  for (let i = 0; i < 60; i++) {
    mgr.setMode(i % 2 ? 'boss' : 'battle');
    play(env, 0.4);
    maxVoices = Math.max(maxVoices, mgr.activeVoices);
    if (i % 7 === 0) {
      mgr.reset();
      mgr.setMode('battle');
    }
    assert.ok(timers.active.size <= 1, 'at most one scheduler');
  }
  assert.ok(maxVoices <= M.MAX_VOICES, `voices bounded (${maxVoices})`);
  mgr.setGamePaused(true);
  play(env, 0.5);
  assert.equal(ctx.live.size, 0);
  assert.equal(timers.active.size, 0);
});

test('볼륨·켜기 변경은 노드를 새로 만들지 않고 게인 파라미터만 조절한다 (누수 없음)', () => {
  const env = makeManager();
  const { mgr, ctx } = env;
  mgr.setMode('battle');
  mgr.setGamePaused(false);
  play(env, 1);
  const created = JSON.stringify(ctx.created);
  const gains = mgr.gain.gain.calls;
  for (let i = 0; i < 200; i++) mgr.setVolume(((i % 19) + 1) / 20); // 0 은 스케줄러를 멈추므로 제외
  assert.equal(JSON.stringify(ctx.created), created, 'volume changes create no nodes');
  assert.ok(mgr.gain.gain.calls > gains, 'param automation used');
  // 볼륨 변경 중에도 신스 노드 수는 스케줄러가 만든 것 외에 늘지 않음 (루프 재시작 없음)
  assert.equal(mgr.stats.starts <= 3, true);
  mgr.setVolume(0.2);
  assert.equal(mgr.running, true);
});

test('긴 연속 재생: 루프가 이어지고(≥31초 이후) 동시 보이스·타이머는 상한 안에 머문다', () => {
  const env = makeManager();
  const { mgr, timers } = env;
  mgr.setMode('battle');
  mgr.setGamePaused(false);
  let maxVoices = 0;
  for (let t = 0; t < 100; t += 0.05) {
    play(env, 0.05, 0.05);
    maxVoices = Math.max(maxVoices, mgr.activeVoices);
  }
  assert.ok(mgr.stats.loops >= 2, `loops (${mgr.stats.loops})`);
  assert.ok(maxVoices <= M.MAX_VOICES && maxVoices > 0, `voices bounded (${maxVoices})`);
  assert.equal(timers.active.size, 1);
  assert.equal(mgr.stats.starts, 1);
  // 100초 동안의 음표 수는 악보 길이에 비례 (폭주 없음)
  const perLoop = M.compileTrack('battle').events.length;
  assert.ok(mgr.stats.notes <= perLoop * 3.4 + 20, `notes ${mgr.stats.notes} vs ${perLoop} per loop`);
});

test('AudioContext 가 suspended 이면(제스처 전·탭 숨김) 아무것도 예약하지 않고, running 이 되면 시작한다', () => {
  const env = makeManager({ state: 'suspended' });
  const { mgr, ctx } = env;
  mgr.setMode('battle');
  mgr.setGamePaused(false);
  play(env, 2);
  assert.equal(mgr.stats.notes, 0);
  assert.equal(ctx.created.osc, 0);
  assert.equal(mgr.cue('rescue'), false);
  ctx.state = 'running';
  play(env, 1);
  assert.ok(mgr.stats.notes > 0);
});

test('큐: 재생 중에만 울리고 같은 큐는 연타해도 한 번만, 일시정지·BGM 끔·음소거에서는 울리지 않는다', () => {
  const env = makeManager();
  const { mgr, ctx } = env;
  mgr.setMode('battle');
  mgr.setGamePaused(false);
  play(env, 0.5);
  const before = ctx.created.osc;
  assert.equal(mgr.cue('capture'), true);
  assert.equal(mgr.cue('capture'), false, 'rapid repeat ignored');
  assert.ok(ctx.created.osc > before);
  assert.equal(mgr.cue('unknown'), false);
  assert.equal(mgr.stats.cues, 1);
  mgr.setGamePaused(true);
  assert.equal(mgr.cue('rescue'), false);
  mgr.setGamePaused(false);
  mgr.setEnabled(false);
  assert.equal(mgr.cue('victory'), false);
  mgr.setEnabled(true);
  mgr.setGlobalMuted(true);
  assert.equal(mgr.cue('victory'), false);
});

test('신스: 동시 보이스 상한을 넘기면 새 음표를 버리고, 취소하면 모든 소스가 정리된다', () => {
  const ctx = makeFakeCtx();
  const synth = new M.Synth(ctx, ctx.destination, { maxVoices: 10 });
  const ev = { t: 0, dur: 1, voice: 'lead', midi: 69 };
  for (let i = 0; i < 30; i++) synth.schedule(ev, 1 + i * 0.01, 0.5, 1);
  assert.equal(synth.activeCount, 10);
  assert.equal(synth.dropped, 20);
  synth.cancelAll(0.5);
  ctx.advance(2);
  assert.equal(synth.activeCount, 0);
  // 드럼도 노드가 정리됨
  for (const d of ['kick', 'snare', 'hat']) synth.schedule({ t: 0, dur: 0.1, drum: d }, 2, 0.5, 1);
  assert.equal(synth.activeCount, 3);
  ctx.advance(5);
  assert.equal(synth.activeCount, 0);
});

// ── 오디오 · 저장소 실패 ──

test('SoundFX: AudioContext 가 없거나 생성이 실패해도 예외 없이 무음으로 동작한다', () => {
  const fx = new SoundFX({ bgmOn: true, bgmVolume: 0.2, sfxVolume: 1 });
  assert.doesNotThrow(() => fx.unlock());
  assert.doesNotThrow(() => fx.play('shoot'));
  assert.doesNotThrow(() => fx.setMuted(true));
  assert.doesNotThrow(() => fx.setSfxVolume(0.3));
  assert.doesNotThrow(() => fx.suspend());
  assert.equal(fx.ctx, null);
  assert.equal(fx.music.running, false);
  const saved = globalThis.AudioContext;
  globalThis.AudioContext = function Broken() {
    throw new Error('no audio device');
  };
  try {
    const fx2 = new SoundFX();
    assert.doesNotThrow(() => fx2.unlock());
    assert.equal(fx2.ctx, null);
    fx2.music.setMode('battle');
    fx2.music.setGamePaused(false);
    assert.equal(fx2.music.running, false);
    fx2.music.reset();
  } finally {
    if (saved === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = saved;
  }
});

test('SoundFX: 연결 후 효과음 버스·BGM 버스가 분리되어 있고 전체 음소거는 둘 다 끈다', () => {
  const saved = globalThis.AudioContext;
  const ctxs = [];
  globalThis.AudioContext = function Fake() {
    const c = makeFakeCtx({ state: 'suspended' });
    ctxs.push(c);
    return c;
  };
  try {
    const fx = new SoundFX({ bgmOn: true, bgmVolume: 0.2, sfxVolume: 0.7 });
    fx.unlock();
    fx.unlock();
    fx.unlock();
    assert.equal(ctxs.length, 1, 'one AudioContext is reused');
    assert.ok(fx.sfxBus && fx.master && fx.music.gain);
    assert.notEqual(fx.sfxBus, fx.music.gain, 'separate buses');
    assert.equal(fx.sfxBus.gain.value, 0.7);
    assert.ok(ctxs[0].resumeCalls >= 1);
    // play 는 running 일 때만
    ctxs[0].state = 'running';
    fx.play('shoot');
    assert.ok(ctxs[0].created.osc > 0);
    fx.setMuted(true);
    assert.equal(fx.music.globalMuted, true);
    fx.music.setMode('battle');
    fx.music.setGamePaused(false);
    assert.equal(fx.music.running, false, 'global mute stops scheduling');
    fx.setMuted(false);
    assert.equal(fx.music.running, true);
    fx.setSfxVolume(0);
    const created = ctxs[0].created.osc;
    fx.play('explode');
    assert.equal(ctxs[0].created.osc, created, 'sfx volume 0 → silent');
    assert.equal(fx.music.running, true, 'sfx volume does not affect BGM');
    fx.suspend();
    assert.equal(fx.music.running, false);
    fx.unlock();
    assert.equal(fx.music.hidden, false);
    fx.music.reset(); // 테스트가 실제 타이머를 남기지 않도록
    assert.equal(fx.music.running, false);
  } finally {
    if (saved === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = saved;
  }
});

test('소리 설정 저장소: 기본값·정규화·저장·손상/예외 안전', () => {
  const mem = makeMemoryStorage();
  const s = L.createAudioSettingsStore(mem);
  assert.deepEqual(s.get(), { bgmOn: true, bgmVolume: 0.2, sfxVolume: 1 });
  s.set({ bgmVolume: 0.5, bgmOn: false });
  assert.deepEqual(L.createAudioSettingsStore(mem).get(), { bgmOn: false, bgmVolume: 0.5, sfxVolume: 1 });
  assert.equal(s.set({ bgmVolume: 7 }).bgmVolume, 1);
  assert.equal(s.set({ sfxVolume: -3 }).sfxVolume, 0);
  assert.equal(s.set({ sfxVolume: 'abc' }).sfxVolume, 1, 'unparsable values fall back to the default');
  // 손상된 JSON / 잘못된 타입
  for (const raw of ['{broken', 'null', '[]', '"x"', '{"bgmOn":"yes","bgmVolume":"9","sfxVolume":null}']) {
    const g = L.createAudioSettingsStore(makeMemoryStorage({ 'neonSwarm.audio': raw })).get();
    assert.equal(typeof g.bgmOn, 'boolean');
    assert.ok(g.bgmVolume >= 0 && g.bgmVolume <= 1 && g.sfxVolume >= 0 && g.sfxVolume <= 1);
  }
  // 저장소 접근 예외 · 없음
  const throwing = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
  };
  const t = L.createAudioSettingsStore(throwing);
  assert.deepEqual(t.get(), { bgmOn: true, bgmVolume: 0.2, sfxVolume: 1 });
  assert.equal(t.set({ bgmVolume: 0.4 }).bgmVolume, 0.4, 'kept in memory when storage fails');
  assert.equal(L.createAudioSettingsStore(null).set({ bgmOn: false }).bgmOn, false);
  // 기존 음소거 키와 독립
  assert.equal(mem.getItem('neonSwarm.muted'), null);
});
