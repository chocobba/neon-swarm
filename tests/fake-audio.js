'use strict';
/*
 * 오디오 생명주기 테스트용 가짜 Web Audio. 실제 Safari 가 아니라 "Safari 가 보고하는 것으로 알려진 상태"
 * ('interrupted', 거부되는/끝나지 않는 resume(), 'closed')를 흉내 낸 논리 검증용입니다.
 * 소리를 실제로 합성하지 않으므로 신호 검증에는 쓸 수 없습니다 (신호는 tests/e2e-audio-lifecycle.mjs 가 실제 Chrome 의 AnalyserNode 로 확인).
 */

function makeParam() {
  const p = { value: 0 };
  for (const m of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime', 'setTargetAtTime', 'cancelScheduledValues']) p[m] = () => p;
  return p;
}

/**
 * resumeMode: 'ok'(즉시 running) | 'later'(잠시 뒤 running) | 'reject'(거부) | 'pending'(끝나지 않음) | 'stay'(이행되지만 상태는 그대로)
 */
function makeFakeCtx(opts = {}) {
  const ctx = {
    currentTime: 0,
    state: opts.state || 'suspended',
    resumeMode: opts.resumeMode || 'ok',
    sampleRate: 8000,
    destination: { connect() {}, disconnect() {} },
    onstatechange: null,
    created: { osc: 0, src: 0 },
    live: new Set(),
    resumeCalls: 0,
    suspendCalls: 0,
    setState(s) {
      if (ctx.state === s) return;
      ctx.state = s;
      if (typeof ctx.onstatechange === 'function') ctx.onstatechange({ type: 'statechange' });
    },
    createGain: () => ({ gain: makeParam(), connect() {}, disconnect() {} }),
    createDynamicsCompressor: () => ({ connect() {}, disconnect() {} }),
    createBiquadFilter: () => ({ type: '', frequency: makeParam(), connect() {}, disconnect() {} }),
    createBuffer(_c, len) {
      const data = new Float32Array(len);
      return { getChannelData: () => data };
    },
    createPeriodicWave: () => ({}),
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
        stopAt: Infinity,
        onended: null,
        connect() {},
        disconnect() {},
        start() {
          ctx.live.add(node);
        },
        stop(t) {
          node.stopAt = Math.min(node.stopAt, t === undefined ? ctx.currentTime : t);
        },
      });
      return node;
    },
    resume() {
      ctx.resumeCalls++;
      switch (ctx.resumeMode) {
        case 'reject':
          return Promise.reject(new Error('NotAllowedError'));
        case 'pending':
          return new Promise(() => {});
        case 'stay':
          return Promise.resolve();
        case 'later':
          // 실제 브라우저처럼 비동기로 running 이 됨 (제스처 직후 바로 되지 않음)
          return new Promise((res) =>
            setTimeout(() => {
              ctx.setState('running');
              res();
            }, 10)
          );
        default:
          ctx.setState('running');
          return Promise.resolve();
      }
    },
    suspend() {
      ctx.suspendCalls++;
      ctx.setState('suspended');
      return Promise.resolve();
    },
    close() {
      ctx.setState('closed');
      return Promise.resolve();
    },
    advance(dt) {
      // 실제 오디오 시계처럼 running 일 때만 시간이 흐른다
      if (ctx.state !== 'running') return;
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

/** 가짜 타이머: 만들어진 개수·살아 있는 개수를 센다 */
function makeFakeTimers() {
  const t = { active: new Map(), next: 1, created: 0 };
  t.setInterval = (fn) => {
    const id = t.next++;
    t.active.set(id, fn);
    t.created++;
    return id;
  };
  t.clearInterval = (id) => {
    t.active.delete(id);
  };
  t.fire = () => Array.from(t.active.values()).forEach((fn) => fn());
  return t;
}

/** 전역 AudioContext 를 가짜로 바꿔 fn 을 실행하고 되돌린다. 만들어진 컨텍스트 목록을 돌려준다 */
function withFakeAudioContext(factoryOpts, fn) {
  const saved = globalThis.AudioContext;
  const savedSet = globalThis.setInterval;
  const savedClear = globalThis.clearInterval;
  const ctxs = [];
  const timers = makeFakeTimers();
  globalThis.AudioContext = function Fake() {
    const opts = typeof factoryOpts === 'function' ? factoryOpts(ctxs.length) : factoryOpts;
    const c = makeFakeCtx(opts);
    ctxs.push(c);
    return c;
  };
  globalThis.setInterval = timers.setInterval;
  globalThis.clearInterval = timers.clearInterval;
  try {
    return fn({ ctxs, timers });
  } finally {
    if (saved === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = saved;
    globalThis.setInterval = savedSet;
    globalThis.clearInterval = savedClear;
  }
}

/** withFakeAudioContext 의 async 판: fn 이 끝날 때까지(await) 전역을 가짜로 유지한다 */
async function withFakeAudioContextAsync(factoryOpts, fn) {
  const saved = globalThis.AudioContext;
  const savedSet = globalThis.setInterval;
  const savedClear = globalThis.clearInterval;
  const ctxs = [];
  const timers = makeFakeTimers();
  globalThis.AudioContext = function Fake() {
    const opts = typeof factoryOpts === 'function' ? factoryOpts(ctxs.length) : factoryOpts;
    const c = makeFakeCtx(opts);
    ctxs.push(c);
    return c;
  };
  globalThis.setInterval = timers.setInterval;
  globalThis.clearInterval = timers.clearInterval;
  try {
    return await fn({ ctxs, timers });
  } finally {
    if (saved === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = saved;
    globalThis.setInterval = savedSet;
    globalThis.clearInterval = savedClear;
  }
}

module.exports = { makeFakeCtx, makeFakeTimers, withFakeAudioContext, withFakeAudioContextAsync };
