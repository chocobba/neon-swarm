/*
 * NEON SWARM — Web Audio 합성 효과음 + 배경음악 연결
 * 오디오 파일 없이 오실레이터와 노이즈로 모든 소리를 만듭니다.
 * 브라우저 정책상 첫 사용자 입력(unlock) 이후에만 소리가 납니다.
 *
 * 그래프:  효과음 ─▶ sfxBus(효과음 볼륨) ─┐
 *          BGM(js/music.js) ─▶ bgm 게인 ──┴▶ master(전체 음소거) ─▶ 컴프레서 ─▶ 출력
 * 전체 음소거(M)는 둘 다 끄고, BGM 켜기/볼륨은 효과음과 별개입니다. AudioContext 는 하나만 만들어 재사용합니다.
 */
(function (root, factory) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;
  const api = factory(root, isNode ? require('./music.js') : root.NeonMusic);
  if (isNode) module.exports = api;
  else root.NeonAudio = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root, Music) {
  'use strict';

  const MASTER_VOLUME = 0.5;

  // 같은 효과음이 너무 촘촘히 겹치지 않도록 최소 간격(초)
  const MIN_GAP = { shoot: 0.05, hit: 0.03, explode: 0.03, enemyShoot: 0.06, dive: 0.15 };

  const SOUNDS = {
    shoot(s) {
      s.tone({ type: 'square', f0: 1250, f1: 420, dur: 0.09, vol: 0.07 });
    },
    hit(s) {
      s.tone({ type: 'square', f0: 520, f1: 260, dur: 0.07, vol: 0.09 });
      s.noise({ dur: 0.05, vol: 0.12, freq: 4000, freqEnd: 1500 });
    },
    explode(s) {
      s.noise({ dur: 0.3, vol: 0.3, freq: 2600, freqEnd: 200 });
      s.tone({ type: 'triangle', f0: 170, f1: 50, dur: 0.25, vol: 0.18 });
    },
    bigExplode(s) {
      s.noise({ dur: 0.55, vol: 0.4, freq: 3000, freqEnd: 120 });
      s.tone({ type: 'sawtooth', f0: 220, f1: 40, dur: 0.45, vol: 0.12 });
    },
    playerDie(s) {
      s.noise({ dur: 1.0, vol: 0.5, freq: 3200, freqEnd: 80 });
      s.tone({ type: 'sawtooth', f0: 440, f1: 30, dur: 0.95, vol: 0.14 });
    },
    dive(s) {
      s.tone({ type: 'sine', f0: 1400, f1: 340, dur: 0.55, vol: 0.05 });
    },
    enemyShoot(s) {
      s.tone({ type: 'triangle', f0: 620, f1: 240, dur: 0.12, vol: 0.06 });
    },
    powerup(s) {
      s.melody([523, 659, 784, 1047], 0.06, 'square', 0.07);
    },
    extraLife(s) {
      s.melody([784, 988, 1175, 1568, 1175, 1568], 0.08, 'triangle', 0.14);
    },
    levelStart(s) {
      s.melody([392, 523, 659, 784, 659, 988], 0.1, 'square', 0.06);
    },
    levelClear(s) {
      s.melody([523, 659, 784, 1047, 784, 1047, 1319], 0.08, 'triangle', 0.13);
    },
    gameOver(s) {
      s.melody([392, 349, 311, 262, 196], 0.22, 'triangle', 0.15);
    },
    select(s) {
      s.tone({ type: 'square', f0: 660, f1: 990, dur: 0.07, vol: 0.06 });
    },
    // ── 포획 / 구출 / 듀얼 ──
    captureWarn(s) {
      // 네온 웹 경고: 낮게 깜박이는 두 음
      s.tone({ type: 'square', f0: 330, f1: 330, dur: 0.14, vol: 0.07 });
      s.tone({ type: 'square', f0: 262, f1: 262, dur: 0.14, vol: 0.07, delay: 0.2 });
    },
    beamOpen(s) {
      s.tone({ type: 'sawtooth', f0: 180, f1: 760, dur: 0.5, vol: 0.07 });
      s.noise({ dur: 0.5, vol: 0.08, freq: 1500, freqEnd: 5000 });
    },
    captured(s) {
      s.tone({ type: 'triangle', f0: 880, f1: 120, dur: 0.9, vol: 0.14 });
      s.noise({ dur: 0.6, vol: 0.1, freq: 3500, freqEnd: 300 });
    },
    rescueAlert(s) {
      s.melody([784, 988, 1175], 0.07, 'square', 0.07);
    },
    rescue(s) {
      s.melody([523, 659, 784, 1047, 1319], 0.07, 'triangle', 0.14);
    },
    dualJoin(s) {
      s.tone({ type: 'square', f0: 392, f1: 784, dur: 0.18, vol: 0.09 });
      s.tone({ type: 'triangle', f0: 784, f1: 1568, dur: 0.3, vol: 0.12, delay: 0.14 });
    },
    dualBreak(s) {
      s.noise({ dur: 0.35, vol: 0.3, freq: 3000, freqEnd: 200 });
      s.tone({ type: 'sawtooth', f0: 330, f1: 70, dur: 0.3, vol: 0.12 });
    },
    // ── 보스 ──
    bossWarn(s) {
      s.tone({ type: 'sawtooth', f0: 110, f1: 82, dur: 0.7, vol: 0.12 });
      s.tone({ type: 'square', f0: 466, f1: 466, dur: 0.12, vol: 0.06, delay: 0.1 });
      s.tone({ type: 'square', f0: 466, f1: 466, dur: 0.12, vol: 0.06, delay: 0.4 });
    },
    bossHit(s) {
      s.tone({ type: 'square', f0: 300, f1: 180, dur: 0.08, vol: 0.09 });
      s.noise({ dur: 0.06, vol: 0.14, freq: 3200, freqEnd: 900 });
    },
    deflect(s) {
      s.tone({ type: 'triangle', f0: 2200, f1: 1600, dur: 0.05, vol: 0.05 });
    },
    bossPhase(s) {
      s.tone({ type: 'sawtooth', f0: 90, f1: 400, dur: 0.6, vol: 0.12 });
      s.noise({ dur: 0.5, vol: 0.2, freq: 2000, freqEnd: 300 });
    },
    bossDown(s) {
      s.noise({ dur: 1.2, vol: 0.5, freq: 3400, freqEnd: 90 });
      s.tone({ type: 'sawtooth', f0: 330, f1: 30, dur: 1.1, vol: 0.16 });
    },
    beamCharge(s) {
      s.tone({ type: 'sine', f0: 300, f1: 1200, dur: 0.8, vol: 0.06 });
    },
    beamFire(s) {
      s.tone({ type: 'sawtooth', f0: 1100, f1: 220, dur: 0.45, vol: 0.1 });
      s.noise({ dur: 0.4, vol: 0.14, freq: 4500, freqEnd: 800 });
    },
  };

  class SoundFX {
    /**
     * @param {{bgmOn?:boolean, bgmVolume?:number, sfxVolume?:number}} [settings]
     */
    constructor(settings) {
      const st = settings || {};
      this.ctx = null;
      this.master = null;
      this.sfxBus = null;
      this.noiseBuffer = null;
      this.muted = false;
      this.sfxVolume = typeof st.sfxVolume === 'number' ? st.sfxVolume : 1;
      this.lastPlayed = Object.create(null);
      this.onchange = null;
      this.resumeAttempts = 0;
      this.resumeFailures = 0;
      // 선택 활동 '음악 신호 해독': 활동 중에는 게임 효과음을 멈추고(hold), 같은 컨텍스트·같은 효과음 버스로 짧은 확인 소리만 낸다
      this.learning = { hold: false, voices: [], override: null };
      this.music = new Music.MusicManager({
        enabled: st.bgmOn !== false,
        volume: typeof st.bgmVolume === 'number' ? st.bgmVolume : 0.2,
      });
    }

    /**
     * 사용자 제스처에서 호출: AudioContext 생성/재개.
     * 효과음과 배경음악은 같은 컨텍스트가 'running' 일 때만 소리가 나므로, running 이 아닌 모든 상태
     * ('suspended' 뿐 아니라 Safari 의 'interrupted')에서 제스처마다 한 번 resume() 을 시도한다.
     * 타이머로 몰래 재시도하지 않는다 (iOS 는 제스처 밖의 resume 을 허용하지 않을 수 있음).
     * closed 가 된 컨텍스트는 더 쓸 수 없으므로 새로 만들어 같은 설정으로 다시 연결한다.
     */
    unlock() {
      if (this.ctx && this.ctx.state === 'closed') this.dropContext();
      if (!this.ctx && !this.createContext()) return;
      if (this.ctx.state !== 'running') this.tryResume();
      this.music.setHidden(false);
    }

    createContext() {
      const AC = root.AudioContext || root.webkitAudioContext;
      if (!AC) return false;
      let ctx;
      try {
        ctx = new AC();
      } catch (e) {
        return false;
      }
      this.ctx = ctx;
      this.master = ctx.createGain();
      this.master.gain.value = this.muted ? 0 : MASTER_VOLUME;
      const comp = ctx.createDynamicsCompressor();
      this.master.connect(comp);
      comp.connect(ctx.destination);
      this.sfxBus = ctx.createGain();
      this.sfxBus.gain.value = this.sfxVolume;
      this.sfxBus.connect(this.master);
      this.noiseBuffer = this.makeNoiseBuffer();
      this.lastPlayed = Object.create(null);
      try {
        ctx.onstatechange = () => this.notify();
      } catch (e) {
        /* 상태 알림은 표시용일 뿐 */
      }
      try {
        this.music.attach(ctx, this.master);
      } catch (e) {
        /* 배경음악 연결에 실패해도 효과음은 계속 동작 */
      }
      this.notify();
      return true;
    }

    /** 쓸 수 없게 된(closed) 컨텍스트와 그 위에 만든 노드 참조를 버린다 */
    dropContext() {
      this.learning.voices = [];
      try {
        this.music.detach();
      } catch (e) {
        /* 무시 */
      }
      this.ctx = null;
      this.master = null;
      this.sfxBus = null;
      this.noiseBuffer = null;
    }

    tryResume() {
      this.resumeAttempts++;
      let p;
      try {
        p = this.ctx.resume();
      } catch (e) {
        this.resumeFailures++;
        return;
      }
      if (p && typeof p.then === 'function') {
        p.then(
          () => this.notify(),
          () => {
            this.resumeFailures++; // 거부되어도 조용히: 다음 사용자 제스처에서 다시 시도
            this.notify();
          }
        );
      }
    }

    notify() {
      if (typeof this.onchange !== 'function') return;
      try {
        this.onchange(this.status());
      } catch (e) {
        /* 표시 갱신 실패가 오디오를 멈추지 않음 */
      }
    }

    /** 진단/상태 표시용 요약 */
    status() {
      return {
        supported: !!(this.ctx || root.AudioContext || root.webkitAudioContext),
        ctxState: this.ctx ? this.ctx.state : null,
        musicRunning: this.music.running,
        resumeAttempts: this.resumeAttempts,
        resumeFailures: this.resumeFailures,
      };
    }

    setMuted(muted) {
      this.muted = !!muted;
      this.music.setGlobalMuted(this.muted);
      if (this.master && this.ctx) {
        this.master.gain.setTargetAtTime(this.muted ? 0 : MASTER_VOLUME, this.ctx.currentTime, 0.02);
      }
    }

    /** 효과음 볼륨 (0~1) — BGM·전체 음소거와 별개 */
    setSfxVolume(v) {
      const n = Number(v);
      this.sfxVolume = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : this.sfxVolume;
      if (this.sfxBus && this.ctx) this.sfxBus.gain.setTargetAtTime(this.sfxVolume, this.ctx.currentTime, 0.02);
    }

    /** 탭이 숨겨질 때: 오디오 시계를 멈춰 스케줄러가 아무것도 예약하지 않게 함 (다시 unlock()하면 재개) */
    suspend() {
      this.music.setHidden(true);
      if (this.ctx && this.ctx.state === 'running' && this.ctx.suspend) {
        const p = this.ctx.suspend();
        if (p && p.catch) p.catch(() => {});
      }
    }

    play(name) {
      if (this.learning.hold) return;
      if (this.muted || this.sfxVolume <= 0 || !this.ctx || this.ctx.state !== 'running') return;
      const fn = SOUNDS[name];
      if (!fn) return;
      const now = this.ctx.currentTime;
      const gap = MIN_GAP[name] || 0.02;
      if (this.lastPlayed[name] !== undefined && now - this.lastPlayed[name] < gap) return;
      this.lastPlayed[name] = now;
      try {
        fn(this);
      } catch (e) {
        /* 오디오 오류가 게임을 멈추게 하지 않음 */
      }
    }

    // ───────────────────────── 선택 활동: 음악 신호 해독 ─────────────────────────

    /** 활동 시작: 게임 효과음을 멈춘다 (배경음악은 게임 상태(main.js)가 멈춘다). 설정은 건드리지 않는다 */
    beginLearning() {
      this.learning.hold = true;
    }

    /** 활동 종료: 남은 소리를 끊고, 활동 중 '이번만 소리 켜기'로 바꾼 값을 되돌린다. 저장된 설정은 바뀐 적이 없다 */
    endLearning() {
      this.cancelLearningTones();
      this.restoreLearningOutput();
      this.learning.hold = false;
    }

    /** 활동이 소리를 낼 수 있는지 판정하는 데 쓰는 실제 값 */
    learningAudioState() {
      return {
        supported: !!(this.ctx || root.AudioContext || root.webkitAudioContext),
        ctxState: this.ctx ? this.ctx.state : null,
        muted: this.muted,
        sfxVolume: this.sfxVolume,
      };
    }

    /** 사용자가 직접 고른 '이번 활동만 소리 켜기': 음소거·효과음 0% 를 임시로 풀고 endLearning() 에서 되돌린다 (저장하지 않음) */
    enableLearningOutput() {
      const l = this.learning;
      if (!l.override) l.override = { prevMuted: this.muted, prevSfx: this.sfxVolume, setMuted: false, setSfx: null };
      if (this.muted) {
        this.setMuted(false);
        l.override.setMuted = true;
      }
      if (this.sfxVolume < 0.5) {
        this.setSfxVolume(0.8);
        l.override.setSfx = 0.8;
      }
    }

    restoreLearningOutput() {
      const o = this.learning.override;
      if (!o) return;
      this.learning.override = null;
      // 활동 중 사용자가 직접 다시 바꾼 값은 존중한다: 우리가 바꾼 값 그대로일 때만 되돌림
      if (o.setMuted && !this.muted) this.setMuted(o.prevMuted);
      if (o.setSfx !== null && this.sfxVolume === o.setSfx) this.setSfxVolume(o.prevSfx);
    }

    /** 예약해 둔 확인 소리를 모두 즉시 끊는다 (다시 듣기·건너뛰기·일시정지·화면 전환) */
    cancelLearningTones() {
      const voices = this.learning.voices;
      this.learning.voices = [];
      for (const v of voices) {
        try {
          v.osc.onended = null;
          v.gain.disconnect();
          v.osc.stop();
        } catch (e) {
          /* 이미 끝난 노드 */
        }
      }
    }

    get learningVoiceCount() {
      return this.learning.voices.length;
    }

    /** 사용자 제스처 안에서 호출: 컨텍스트가 running 이 될 때까지(또는 시간 초과/거부) 기다린다 */
    waitRunning(ms) {
      const ctx = this.ctx;
      return new Promise((resolve) => {
        let done = false;
        let timer = 0;
        const finish = (v) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(v);
        };
        timer = setTimeout(() => finish(ctx.state === 'running'), ms);
        this.resumeAttempts++;
        let p;
        try {
          p = ctx.resume();
        } catch (e) {
          this.resumeFailures++;
          finish(false);
          return;
        }
        if (p && typeof p.then === 'function') {
          p.then(
            () => finish(ctx.state === 'running'),
            () => {
              this.resumeFailures++;
              finish(false);
            }
          );
        } else {
          finish(ctx.state === 'running');
        }
      });
    }

    /**
     * 확인 소리 재생: freqs 를 차례로 부드러운 삼각파로 낸다. 호출은 클릭 같은 사용자 제스처 안에서 동기적으로 시작해야 한다.
     * 결과: { ok, reason, offsets(각 음 시작, 초), noteSeconds }. 소리를 내지 못하면 ok:false 와 이유
     * (muted · volume0 · unsupported · blocked · cancelled · error) — 그 경우 아무 노드도 만들지 않는다.
     * @param {number[]} freqs
     * @param {{isCurrent?:()=>boolean, noteSeconds?:number, gap?:number, resumeTimeoutMs?:number, vol?:number}} [opts]
     */
    async playLearningTones(freqs, opts) {
      const o = opts || {};
      const isCurrent = o.isCurrent || (() => true);
      const fail = (reason) => ({ ok: false, reason });
      this.cancelLearningTones();
      if (!Array.isArray(freqs) || freqs.length < 1 || freqs.length > 4 || !freqs.every((f) => Number.isFinite(f) && f >= 200 && f <= 1000)) {
        return fail('error');
      }
      if (!this.ctx && !(root.AudioContext || root.webkitAudioContext)) return fail('unsupported');
      if (this.muted) return fail('muted');
      if (this.sfxVolume <= 0) return fail('volume0');
      this.unlock();
      if (!this.ctx) return fail('unsupported');
      if (this.ctx.state !== 'running') {
        const ok = await this.waitRunning(typeof o.resumeTimeoutMs === 'number' ? o.resumeTimeoutMs : 1500);
        if (!isCurrent()) return fail('cancelled');
        if (!ok) return fail('blocked');
      }
      // 기다리는 사이 상태가 바뀌었을 수 있으므로 다시 확인 (오래된 요청이 뒤늦게 소리를 내지 않도록)
      if (!isCurrent()) return fail('cancelled');
      if (this.muted) return fail('muted');
      if (this.sfxVolume <= 0) return fail('volume0');
      if (!this.ctx || this.ctx.state !== 'running' || !this.sfxBus) return fail('blocked');
      try {
        const c = this.ctx;
        const dur = o.noteSeconds || 0.6;
        const step = dur + (typeof o.gap === 'number' ? o.gap : 0.45);
        const lead = 0.06;
        const peak = typeof o.vol === 'number' ? o.vol : 0.2;
        const offsets = [];
        freqs.forEach((f, i) => {
          const start = c.currentTime + lead + i * step;
          const osc = c.createOscillator();
          const gain = c.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(f, start);
          const g = gain.gain;
          g.setValueAtTime(0.0001, start);
          g.linearRampToValueAtTime(peak, start + 0.04);
          g.setValueAtTime(peak, start + dur - 0.1);
          g.linearRampToValueAtTime(0.0001, start + dur);
          osc.connect(gain);
          gain.connect(this.sfxBus);
          const voice = { osc, gain };
          osc.onended = () => {
            const k = this.learning.voices.indexOf(voice);
            if (k >= 0) this.learning.voices.splice(k, 1);
            try {
              gain.disconnect();
            } catch (e) {
              /* 무시 */
            }
          };
          osc.start(start);
          osc.stop(start + dur + 0.03);
          this.learning.voices.push(voice);
          offsets.push(lead + i * step);
        });
        return { ok: true, reason: 'ok', offsets, noteSeconds: dur };
      } catch (e) {
        this.cancelLearningTones();
        return fail('error');
      }
    }

    makeNoiseBuffer() {
      const len = Math.floor(this.ctx.sampleRate * 1.0);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      return buf;
    }

    envelope(gainNode, start, vol, dur, attack) {
      const g = gainNode.gain;
      g.setValueAtTime(0.0001, start);
      g.exponentialRampToValueAtTime(Math.max(0.0002, vol), start + attack);
      g.exponentialRampToValueAtTime(0.0001, start + dur);
    }

    tone({ type = 'square', f0, f1 = f0, dur, vol = 0.1, delay = 0, attack = 0.005 }) {
      const c = this.ctx;
      const start = c.currentTime + delay;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(f0, start);
      if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), start + dur);
      this.envelope(gain, start, vol, dur, attack);
      osc.connect(gain);
      gain.connect(this.sfxBus);
      osc.start(start);
      osc.stop(start + dur + 0.03);
    }

    noise({ dur, vol = 0.2, freq = 2000, freqEnd = freq, delay = 0 }) {
      const c = this.ctx;
      const start = c.currentTime + delay;
      const src = c.createBufferSource();
      src.buffer = this.noiseBuffer;
      const filter = c.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(freq, start);
      if (freqEnd !== freq) filter.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), start + dur);
      const gain = c.createGain();
      this.envelope(gain, start, vol, dur, 0.004);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(this.sfxBus);
      src.start(start);
      src.stop(start + dur + 0.03);
    }

    melody(freqs, step, type, vol) {
      freqs.forEach((f, i) => {
        this.tone({ type, f0: f, dur: step * 1.6, vol, delay: i * step, attack: 0.008 });
      });
    }
  }

  return { SoundFX, SOUND_NAMES: Object.keys(SOUNDS), SOUND_DEFS: SOUNDS };
});
