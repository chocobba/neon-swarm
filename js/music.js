/*
 * NEON SWARM — 배경음악(BGM): 악보 · 신스 · 매니저
 *
 * 이 파일의 곡은 모두 이 프로젝트를 위해 새로 작곡한 것입니다. 고전 슈팅 게임의 분위기(밝은 단조,
 * 또렷한 펄스파 멜로디, 걷는 베이스, 절제된 리듬)에서 영감을 받았을 뿐, 기존 곡의 선율·음원은 쓰지 않았습니다.
 * 오디오 파일 없이 Web Audio 오실레이터/노이즈로 실시간 합성합니다.
 *
 * 구성 (서로 독립적으로 테스트할 수 있도록 분리)
 *   1) 악보   — TRACKS / STINGERS 데이터와 compileTrack(): 순수 함수, DOM·오디오 불필요
 *   2) 신스   — Synth: AudioContext 또는 OfflineAudioContext 에 음표를 예약(노드 수 상한, 일괄 취소 가능)
 *   3) 매니저 — MusicManager: 루프 스케줄러(타이머 1개), 모드/큐/일시정지/볼륨, 중복 루프 방지
 *   4) renderPreview — OfflineAudioContext 로 실제 악보를 미리 듣기용으로 렌더링
 */
(function (root, factory) {
  'use strict';
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NeonMusic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  // ───────────────────────── 1) 악보 ─────────────────────────

  const NOTE_INDEX = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

  function noteToMidi(name) {
    const m = /^([A-G])([#b]?)(-?\d)$/.exec(name);
    if (!m) throw new Error('bad note: ' + name);
    let n = NOTE_INDEX[m[1]] + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0);
    return n + (Number(m[3]) + 1) * 12;
  }

  function midiToHz(m) {
    return 440 * Math.pow(2, (m - 69) / 12);
  }

  /**
   * 한 마디(8분음표 8칸)를 문자열로 적는 약식 표기. 'E5:2 A5:2 C6 B5 A5:2' — 음이름[:길이(8분음표 수)], 쉼표는 '-'.
   * 길이의 합이 8이 아니면 예외를 던집니다(악보 오타를 즉시 발견).
   */
  function parseBar(str) {
    const out = [];
    let pos = 0;
    for (const tok of str.trim().split(/\s+/)) {
      const [name, lenStr] = tok.split(':');
      const len = lenStr ? Number(lenStr) : 1;
      if (!(len > 0)) throw new Error('bad length in ' + tok);
      if (name !== '-') out.push({ midi: noteToMidi(name), start: pos, len });
      pos += len;
    }
    if (pos !== 8) throw new Error('bar must total 8 eighths, got ' + pos + ': ' + str);
    return out;
  }

  /** 보이스(음색) 정의: 파형, 엔벨로프, 믹스 음량(1.0 = 슬라이더 100%에서의 상대 크기) */
  const VOICES = {
    lead: { wave: 'pulse', duty: 0.25, attack: 0.006, decay: 0.08, sustain: 0.72, release: 0.07, vol: 0.2 },
    lead2: { wave: 'pulse', duty: 0.5, attack: 0.004, decay: 0.07, sustain: 0.65, release: 0.05, vol: 0.19 },
    arp: { wave: 'pulse', duty: 0.125, attack: 0.004, decay: 0.05, sustain: 0.5, release: 0.04, vol: 0.07 },
    pad: { wave: 'triangle', attack: 0.05, decay: 0.2, sustain: 0.8, release: 0.25, vol: 0.1 },
    bass: { wave: 'triangle', attack: 0.004, decay: 0.07, sustain: 0.75, release: 0.04, vol: 0.3 },
    stab: { wave: 'sawtooth', attack: 0.003, decay: 0.09, sustain: 0.25, release: 0.05, vol: 0.06 },
    bell: { wave: 'triangle', attack: 0.004, decay: 0.15, sustain: 0.55, release: 0.25, vol: 0.2 },
    alarm: { wave: 'pulse', duty: 0.5, attack: 0.004, decay: 0.03, sustain: 0.8, release: 0.04, vol: 0.18 },
    rumble: { wave: 'sawtooth', attack: 0.01, decay: 0.1, sustain: 0.6, release: 0.12, vol: 0.12 },
  };

  const DRUM_VOL = { kick: 0.32, snare: 0.12, hat: 0.045 };

  function bassBar(root, style) {
    const o = 12;
    const f = root + 7;
    const s = style === 'drive' ? [root, root, root + o, root, root, root, root + o, f] : [root, null, root + o, root, null, root, f, root + o];
    return s;
  }

  /** 마디 단위 데이터를 이벤트 목록으로 만드는 보조 함수들 */
  function melodyEvents(voice, bars, vel) {
    const ev = [];
    bars.map(parseBar).forEach((notes, bar) => {
      for (const n of notes) ev.push({ t: bar * 4 + n.start / 2, dur: (n.len / 2) * 0.96, voice, midi: n.midi, vel: vel || 1 });
    });
    return ev;
  }

  function bassEvents(roots, style, vel) {
    const ev = [];
    roots.forEach((r, bar) => {
      bassBar(r, style).forEach((m, i) => {
        if (m !== null) ev.push({ t: bar * 4 + i / 2, dur: 0.42, voice: 'bass', midi: m, vel: vel || 1 });
      });
    });
    return ev;
  }

  function padEvents(chords, voice, vel, only) {
    const ev = [];
    chords.forEach((ch, bar) => {
      if (only && !only(bar)) return;
      for (const m of ch) ev.push({ t: bar * 4, dur: 3.9, voice, midi: m, vel: vel || 1 });
    });
    return ev;
  }

  /** 마디의 1박·3박에 짧게 끊어 치는 화음 (보스 곡의 추진력) */
  function stabEvents(chords, vel) {
    const ev = [];
    chords.forEach((ch, bar) => {
      for (const beat of [0, 2]) for (const m of ch) ev.push({ t: bar * 4 + beat, dur: 0.3, voice: 'stab', midi: m, vel: vel || 1 });
    });
    return ev;
  }

  function arpEvents(chords, bars, vel) {
    const ev = [];
    const pat = [0, 1, 2, 1, 0, 1, 2, 1];
    chords.forEach((ch, bar) => {
      if (!bars(bar)) return;
      pat.forEach((k, i) => ev.push({ t: bar * 4 + i / 2, dur: 0.4, voice: 'arp', midi: ch[k] + 12, vel: vel || 1 }));
    });
    return ev;
  }

  function drumEvents(nBars, plan) {
    const ev = [];
    for (let bar = 0; bar < nBars; bar++) {
      const p = plan(bar);
      for (const [drum, idx, v] of p) ev.push({ t: bar * 4 + idx / 2, dur: 0.1, drum, vel: v === undefined ? 1 : v });
    }
    return ev;
  }

  // ── 전투 곡: 가단조(A minor), 124 BPM, 16마디 ≈ 31초, 마지막 마디에서 으뜸음 A로 종지 ──
  //  마디:  1 Am | 2 F | 3 C | 4 G | 5 Am | 6 F | 7 Dm | 8 E  ||  9 F | 10 G | 11 Am | 12 Em | 13 F | 14 Dm | 15 E | 16 Am
  const BATTLE_LEAD = [
    'E5:2 A5:2 C6 B5 A5:2',
    'A5:2 G5 F5 A5:2 C6:2',
    'G5:2 E5 G5 C6:2 B5 G5',
    'D5:2 G5:2 B5:2 A5 G5',
    'E5:2 A5:2 C6 B5 A5:2',
    'A5:2 G5 F5 C6:2 A5:2',
    'D6:2 C6 A5 F5:2 A5:2',
    'E5 G#5 B5:2 - B5 G#5 E5',
    'C6:2 A5 C6 E6:2 D6:2',
    'B5:2 D6:2 G6:2 E6 D6',
    'C6:2 E6:2 A6:2 G6 E6',
    'B5:2 G5 B5 E6:2 D6:2',
    'C6:2 A5:2 F5:2 A5 C6',
    'D6:2 F6:2 E6 D6 C6:2',
    'B5:2 G#5:2 E5:2 G#5 B5',
    'A5:6 -:2',
  ];
  const BATTLE_BASS_ROOTS = [45, 41, 48, 43, 45, 41, 50, 40, 41, 43, 45, 40, 41, 38, 40, 45];
  const BATTLE_CHORDS = [
    [57, 60, 64], [53, 57, 60], [55, 60, 64], [55, 59, 62],
    [57, 60, 64], [53, 57, 60], [53, 57, 62], [52, 56, 59],
    [53, 57, 60], [55, 59, 62], [57, 60, 64], [52, 55, 59],
    [53, 57, 60], [53, 57, 62], [52, 56, 59], [57, 60, 64],
  ];

  // ── 보스 곡: 마단조(E minor), 148 BPM, 16마디 ≈ 26초. 더 빠르고 베이스가 달리며 스네어가 또렷함 ──
  const BOSS_LEAD = [
    'E5 - E5 G5 - B5 A5 G5',
    'E5 - E5 G5 - B5 D6:2',
    'C6 - C6 B5 - G5 E5:2',
    'D5 - D5 F#5 - A5 F#5:2',
    'E5 - E5 G5 - B5 A5 G5',
    'E5 - G5 B5 - E6 D6:2',
    'E6:2 D6 C6 B5:2 G5:2',
    'F#5 A5 B5:2 D#6:2 B5:2',
    'A5:2 C6 E6 A6:2 G6:2',
    'D6:2 F#6 A6 F#6:2 D6:2',
    'B5:2 D6 G6 D6:2 B5:2',
    'C6:2 E6 G6 E6:2 C6:2',
    'A5:2 C6 E6 A6:2 G6:2',
    'F#5:2 A5 B5 D#6:2 F#6:2',
    'B5 - B5 D#6 - F#6 A6:2',
    'E6:6 -:2',
  ];
  const BOSS_BASS_ROOTS = [40, 40, 48, 50, 40, 40, 48, 47, 45, 50, 43, 48, 45, 47, 47, 40];
  const BOSS_CHORDS = [
    [52, 55, 59], [52, 55, 59], [48, 52, 55], [50, 54, 57],
    [52, 55, 59], [52, 55, 59], [48, 52, 55], [47, 51, 54],
    [57, 60, 64], [50, 54, 57], [55, 59, 62], [48, 52, 55],
    [57, 60, 64], [47, 51, 54], [47, 51, 54], [52, 55, 59],
  ];

  function buildBattle() {
    const ev = [];
    ev.push(...melodyEvents('lead', BATTLE_LEAD, 1));
    ev.push(...bassEvents(BATTLE_BASS_ROOTS, 'walk', 1));
    ev.push(...padEvents(BATTLE_CHORDS, 'pad', 1));
    ev.push(...arpEvents(BATTLE_CHORDS, (b) => b >= 8 && b <= 14, 1));
    ev.push(
      ...drumEvents(16, (bar) => {
        if (bar === 15) return [['kick', 0]];
        const d = [['kick', 0], ['kick', 4], ['hat', 1], ['hat', 3], ['hat', 5], ['hat', 7]];
        if (bar >= 4) d.push(['snare', 2, 0.8], ['snare', 6, 0.8]);
        return d;
      })
    );
    return { bpm: 124, bars: 16, events: ev };
  }

  function buildBoss() {
    const ev = [];
    ev.push(...melodyEvents('lead2', BOSS_LEAD, 1));
    ev.push(...bassEvents(BOSS_BASS_ROOTS, 'drive', 1));
    ev.push(...stabEvents(BOSS_CHORDS, 0.8));
    ev.push(
      ...drumEvents(16, (bar) => {
        if (bar === 15) return [['kick', 0], ['snare', 4, 0.9]];
        const d = [['kick', 0], ['kick', 3, 0.7], ['kick', 4], ['snare', 2], ['snare', 6]];
        for (let i = 0; i < 8; i++) d.push(['hat', i, i % 2 ? 0.7 : 1]);
        return d;
      })
    );
    return { bpm: 148, bars: 16, events: ev };
  }

  // ── 큐(짧은 연주): 루프 위에 한 번만 울리는 스팅어 ──
  function seq(voice, list, vel) {
    // list: [beat, 'NOTE', durBeats]
    return list.map(([t, n, d]) => ({ t, dur: d, voice, midi: noteToMidi(n), vel: vel || 1 }));
  }

  const STINGER_DEFS = {
    // 포획 긴장: 낮은 반음 떨림 + 불안하게 내려오는 종소리. 해결하지 않고 끝납니다(약 3.4초)
    capture: {
      bpm: 110,
      duck: 0.4,
      events: [
        ...Array.from({ length: 12 }, (_, i) => ({ t: i * 0.5, dur: 0.42, voice: 'rumble', midi: i % 2 ? 41 : 40, vel: 0.9 })),
        ...seq('bell', [[0, 'B5', 1.5], [1.5, 'A5', 1], [2.5, 'F5', 1], [3.5, 'E5', 2.4]], 0.9),
        ...seq('bell', [[1, 'F4', 5], [2, 'B4', 4]], 0.35),
      ],
    },
    // 구출: 밝은 상행 아르페지오 + 으뜸화음 (약 2.3초)
    rescue: {
      bpm: 132,
      duck: 0.5,
      events: [
        ...seq('lead', [[0, 'C5', 0.5], [0.5, 'E5', 0.5], [1, 'G5', 0.5], [1.5, 'C6', 0.5], [2, 'E6', 0.5], [2.5, 'G6', 1.8]], 1),
        ...seq('pad', [[2.5, 'C4', 2.6], [2.5, 'E4', 2.6], [2.5, 'G4', 2.6]], 0.9),
        ...seq('bass', [[0, 'C3', 1], [1, 'G2', 1], [2, 'C3', 3]], 1),
      ],
    },
    // 승리: 짧은 팡파르 (약 3.4초)
    victory: {
      bpm: 126,
      duck: 0.4,
      events: [
        ...seq('lead', [[0, 'G5', 0.5], [0.5, 'G5', 0.5], [1, 'G5', 0.5], [1.5, 'C6', 1.5], [3, 'A5', 0.5], [3.5, 'C6', 0.5], [4, 'E6', 3]], 1),
        ...seq('lead2', [[1.5, 'E5', 1.5], [4, 'G5', 3]], 0.55),
        ...seq('pad', [[4, 'C4', 3.2], [4, 'E4', 3.2], [4, 'G4', 3.2]], 0.9),
        ...seq('bass', [[0, 'C3', 1.5], [1.5, 'E3', 1.5], [3, 'F3', 1], [4, 'C3', 3]], 1),
      ],
    },
    // 보스 경고: 반복되는 경보음(삼전음) 뒤 낮은 울림 (약 2.2초)
    bossWarn: {
      bpm: 140,
      duck: 0.35,
      events: [
        ...seq('alarm', [[0, 'B4', 0.4], [0.5, 'F5', 0.4], [1, 'B4', 0.4], [1.5, 'F5', 0.4], [2, 'B4', 0.4], [2.5, 'F5', 0.4]], 1),
        ...seq('rumble', [[0, 'E2', 3.4]], 1.1),
      ],
    },
  };

  const TRACK_BUILDERS = { battle: buildBattle, boss: buildBoss };

  function finishTrack(name, def, loop) {
    const spb = 60 / def.bpm;
    const events = def.events.slice().sort((a, b) => a.t - b.t);
    const beats = def.bars ? def.bars * 4 : Math.max(...events.map((e) => e.t + e.dur));
    return {
      name,
      bpm: def.bpm,
      spb,
      bars: def.bars || null,
      loop,
      duck: def.duck || 1,
      events,
      beats,
      seconds: beats * spb,
    };
  }

  const _compiled = {};

  /** 이름으로 곡/큐를 컴파일(캐시). 반환: { events:[{t(박), dur(박), voice, midi|drum, vel}], beats, seconds, spb, ... } */
  function compileTrack(name) {
    if (_compiled[name]) return _compiled[name];
    let t;
    if (TRACK_BUILDERS[name]) t = finishTrack(name, TRACK_BUILDERS[name](), true);
    else if (STINGER_DEFS[name]) t = finishTrack(name, STINGER_DEFS[name], false);
    else throw new Error('unknown track: ' + name);
    _compiled[name] = t;
    return t;
  }

  const LOOP_NAMES = Object.keys(TRACK_BUILDERS);
  const CUE_NAMES = Object.keys(STINGER_DEFS);

  /** 미리듣기 구성: 전투 4마디 → 포획 긴장 → 구출 → 보스 4마디 (약 20초) */
  const PREVIEW_PLAN = [
    { track: 'battle', bars: 4 },
    { track: 'capture' },
    { track: 'rescue' },
    { track: 'boss', bars: 4 },
  ];

  /** 펄스파 푸리에 계수 (PeriodicWave 용). duty: 0~1 */
  function pulseCoefficients(duty, n) {
    const N = n || 48;
    const real = new Float32Array(N + 1);
    const imag = new Float32Array(N + 1);
    for (let k = 1; k <= N; k++) {
      real[k] = Math.sin(2 * Math.PI * k * duty) / (Math.PI * k);
      imag[k] = (1 - Math.cos(2 * Math.PI * k * duty)) / (Math.PI * k);
    }
    return { real, imag };
  }

  // ───────────────────────── 2) 신스 ─────────────────────────

  const MAX_VOICES = 72; // 동시에 살아 있는 음표 노드 묶음 상한

  class Synth {
    /**
     * @param {BaseAudioContext} ctx  AudioContext 또는 OfflineAudioContext
     * @param {AudioNode} destination
     * @param {{seed?:number}} [opts]
     */
    constructor(ctx, destination, opts) {
      this.ctx = ctx;
      this.dest = destination;
      this.active = new Set();
      this.waves = {};
      this.noise = null;
      this.seed = (opts && opts.seed) || 1;
      this.maxVoices = (opts && opts.maxVoices) || MAX_VOICES;
      this.scheduled = 0; // 지금까지 예약한 음표 수(진단용)
      this.dropped = 0;
    }

    get activeCount() {
      return this.active.size;
    }

    pulseWave(duty) {
      const key = String(duty);
      if (this.waves[key] !== undefined) return this.waves[key];
      let w = null;
      if (typeof this.ctx.createPeriodicWave === 'function') {
        try {
          const c = pulseCoefficients(duty);
          w = this.ctx.createPeriodicWave(c.real, c.imag);
        } catch (e) {
          w = null;
        }
      }
      this.waves[key] = w;
      return w;
    }

    noiseBuffer() {
      if (this.noise) return this.noise;
      const len = Math.floor(this.ctx.sampleRate * 0.5);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      let s = this.seed >>> 0; // 결정적 난수 → 미리듣기가 매번 같음
      for (let i = 0; i < len; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        data[i] = (s / 2147483648) - 1;
      }
      this.noise = buf;
      return buf;
    }

    track(rec) {
      this.active.add(rec);
      const done = () => {
        this.active.delete(rec);
        try {
          for (const n of rec.nodes) n.disconnect();
        } catch (e) {
          /* 이미 분리됨 */
        }
      };
      rec.src.onended = done;
      return rec;
    }

    /** 이벤트 하나를 시각 when(컨텍스트 시간)에 예약. level: 전체 상대 음량 */
    schedule(ev, when, spb, level) {
      if (this.active.size >= this.maxVoices) {
        this.dropped++;
        return false;
      }
      const lv = level === undefined ? 1 : level;
      if (ev.drum) this.scheduleDrum(ev, when, lv);
      else this.scheduleNote(ev, when, spb, lv);
      this.scheduled++;
      return true;
    }

    scheduleNote(ev, when, spb, lv) {
      const c = this.ctx;
      const v = VOICES[ev.voice];
      const osc = c.createOscillator();
      const gain = c.createGain();
      if (v.wave === 'pulse') {
        const w = this.pulseWave(v.duty);
        if (w) osc.setPeriodicWave(w);
        else osc.type = 'square';
      } else {
        osc.type = v.wave;
      }
      osc.frequency.setValueAtTime(midiToHz(ev.midi), when);
      const peak = Math.max(0.0001, v.vol * (ev.vel === undefined ? 1 : ev.vel) * lv);
      const hold = Math.max(0.03, ev.dur * spb);
      const end = when + hold;
      const g = gain.gain;
      g.setValueAtTime(0.0001, when);
      g.linearRampToValueAtTime(peak, when + v.attack);
      g.linearRampToValueAtTime(peak * v.sustain, when + v.attack + Math.min(v.decay, hold));
      g.setValueAtTime(peak * v.sustain, end);
      g.linearRampToValueAtTime(0.0001, end + v.release);
      osc.connect(gain);
      gain.connect(this.dest);
      osc.start(when);
      osc.stop(end + v.release + 0.03);
      this.track({ src: osc, gain, nodes: [osc, gain], start: when, end: end + v.release });
    }

    scheduleDrum(ev, when, lv) {
      const c = this.ctx;
      const gain = c.createGain();
      const vol = DRUM_VOL[ev.drum] * (ev.vel === undefined ? 1 : ev.vel) * lv;
      if (ev.drum === 'kick') {
        const osc = c.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(150, when);
        osc.frequency.exponentialRampToValueAtTime(48, when + 0.11);
        gain.gain.setValueAtTime(Math.max(0.0001, vol), when);
        gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.16);
        osc.connect(gain);
        gain.connect(this.dest);
        osc.start(when);
        osc.stop(when + 0.19);
        this.track({ src: osc, gain, nodes: [osc, gain], start: when, end: when + 0.19 });
        return;
      }
      const src = c.createBufferSource();
      src.buffer = this.noiseBuffer();
      const filter = c.createBiquadFilter();
      const snare = ev.drum === 'snare';
      filter.type = snare ? 'bandpass' : 'highpass';
      filter.frequency.setValueAtTime(snare ? 1800 : 7000, when);
      const dur = snare ? 0.13 : 0.04;
      gain.gain.setValueAtTime(Math.max(0.0001, vol), when);
      gain.gain.exponentialRampToValueAtTime(0.0001, when + dur);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(this.dest);
      src.start(when);
      src.stop(when + dur + 0.02);
      this.track({ src, gain, nodes: [src, filter, gain], start: when, end: when + dur + 0.02 });
    }

    /** 예약된/재생 중인 모든 음표를 짧게 페이드 아웃하며 중단 */
    cancelAll(now) {
      for (const rec of Array.from(this.active)) {
        try {
          rec.gain.gain.cancelScheduledValues(now);
          rec.gain.gain.setTargetAtTime(0, now, 0.012);
          rec.src.stop(now + 0.06);
        } catch (e) {
          /* 이미 끝난 노드 */
        }
      }
    }
  }

  // ───────────────────────── 3) 매니저 ─────────────────────────

  // 효과음이 항상 배경음악보다 두드러지도록 곡 전체 믹스에 거는 고정 감쇠(슬라이더와 별개).
  // 게임의 마스터 컴프레서(-24dB 부근부터 압축) 위에서 측정한 값 — tests/render-bgm-preview.mjs 가 효과음 기준 레벨과 비교합니다.
  const BGM_TRIM = 0.25;

  const LOOKAHEAD = 0.3; // 이만큼 앞의 음표까지 미리 예약(초)
  const TICK_MS = 80;
  const START_LEAD = 0.06;
  const MAX_EVENTS_PER_TICK = 400;

  class MusicManager {
    /**
     * @param {{setInterval?:Function, clearInterval?:Function, volume?:number, enabled?:boolean}} [opts]
     */
    constructor(opts) {
      const o = opts || {};
      this.timers = {
        setInterval: o.setInterval || ((fn, ms) => root.setInterval(fn, ms)),
        clearInterval: o.clearInterval || ((id) => root.clearInterval(id)),
      };
      this.enabled = o.enabled !== false;
      this.volume = typeof o.volume === 'number' ? o.volume : 0.2;
      this.mode = null; // 'battle' | 'boss' | null
      this.gamePaused = true; // 게임이 플레이 중이 아니면 true (타이틀·일시정지·게임 오버)
      this.hidden = false;
      this.globalMuted = false; // 전체 음소거(M) 중에는 스케줄러를 돌리지 않음
      this.ctx = null;
      this.gain = null;
      this.synth = null;
      this.timerId = null;
      this.cur = null; // { track, startTime, index }
      this.resumeBeat = 0;
      this.duckLevel = 1;
      this.lastCue = Object.create(null);
      this.stats = { ticks: 0, notes: 0, loops: 0, starts: 0, cues: 0, timersCreated: 0 };
    }

    /** 공유 AudioContext 에 연결 (한 번만). destination 은 보통 SoundFX 의 마스터 게인 */
    attach(ctx, destination) {
      if (this.ctx === ctx) return;
      this.ctx = ctx;
      this.gain = ctx.createGain();
      this.gain.gain.value = this.targetGain();
      this.gain.connect(destination);
      this.synth = new Synth(ctx, this.gain);
      this.sync();
    }

    /** 연결된 컨텍스트를 버린다 (컨텍스트가 closed 가 되어 새로 만들 때): 타이머·예약·옛 노드 참조를 정리 */
    detach() {
      this.halt(true);
      this.ctx = null;
      this.gain = null;
      this.synth = null;
    }

    get running() {
      return this.timerId !== null;
    }

    get activeVoices() {
      return this.synth ? this.synth.activeCount : 0;
    }

    targetGain() {
      return this.enabled ? this.volume * this.duckLevel * BGM_TRIM : 0;
    }

    applyGain(tc) {
      if (!this.gain) return;
      const now = this.ctx.currentTime;
      try {
        this.gain.gain.cancelScheduledValues(now);
        this.gain.gain.setTargetAtTime(this.targetGain(), now, tc === undefined ? 0.03 : tc);
      } catch (e) {
        /* 무시 */
      }
    }

    shouldRun() {
      return !!(this.ctx && this.enabled && this.mode && !this.gamePaused && !this.hidden && !this.globalMuted && this.volume > 0);
    }

    setEnabled(on) {
      this.enabled = !!on;
      this.applyGain();
      this.sync();
    }

    setVolume(v) {
      const n = Number(v);
      this.volume = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : this.volume;
      this.applyGain();
      this.sync();
    }

    /** 게임 상태에 따른 재생 가능 여부 (playing 이 아니면 true) */
    setGamePaused(paused) {
      this.gamePaused = !!paused;
      this.sync();
    }

    setGlobalMuted(muted) {
      this.globalMuted = !!muted;
      this.sync();
    }

    setHidden(hidden) {
      this.hidden = !!hidden;
      this.sync();
    }

    /** 원하는 루프 곡 선택: 'battle' | 'boss' | null. 같은 곡이면 아무 일도 하지 않음(중복 루프 없음) */
    setMode(mode) {
      const m = mode && TRACK_BUILDERS[mode] ? mode : null;
      if (m === this.mode) return;
      if (this.running) this.halt(true);
      this.mode = m;
      this.resumeBeat = 0;
      this.sync();
    }

    /** 타이틀로 돌아가거나 새 게임을 시작할 때: 위치 초기화 */
    reset() {
      this.halt(true);
      this.mode = null;
      this.resumeBeat = 0;
      this.duckLevel = 1;
      this.applyGain();
    }

    /** 상태가 바뀔 때마다 호출: 돌려야 하면 시작, 아니면 정지 (타이머는 항상 최대 1개) */
    sync() {
      if (this.shouldRun()) {
        if (!this.running) this.begin();
      } else if (this.running) {
        this.halt(false);
      }
    }

    begin() {
      const track = compileTrack(this.mode);
      const now = this.ctx.currentTime;
      const startBeat = this.resumeBeat % track.beats;
      let index = 0;
      while (index < track.events.length && track.events[index].t < startBeat - 1e-9) index++;
      this.cur = { track, startTime: now + START_LEAD - startBeat * track.spb, index };
      this.stats.starts++;
      this.clearTimer();
      this.timerId = this.timers.setInterval(() => this.tick(), TICK_MS);
      this.stats.timersCreated++;
      this.tick();
    }

    clearTimer() {
      if (this.timerId !== null) {
        this.timers.clearInterval(this.timerId);
        this.timerId = null;
      }
    }

    /** 스케줄러 정지. keepPosition=false 면 마디 시작 위치를 기억해 두었다가 재개 시 거기서 이어감 */
    halt(resetPosition) {
      if (this.cur && this.ctx) {
        const now = this.ctx.currentTime;
        const tr = this.cur.track;
        const beat = ((now - this.cur.startTime) / tr.spb) % tr.beats;
        this.resumeBeat = resetPosition || !(beat > 0) ? 0 : Math.floor(beat / 4) * 4;
        if (this.synth) this.synth.cancelAll(now);
      }
      this.clearTimer();
      this.cur = null;
    }

    tick() {
      if (!this.cur || !this.ctx) return;
      this.stats.ticks++;
      if (this.ctx.state && this.ctx.state !== 'running') return; // 사용자 제스처 전·일시중지된 컨텍스트에서는 예약하지 않음
      const c = this.cur;
      const tr = c.track;
      const now = this.ctx.currentTime;
      const horizon = now + LOOKAHEAD;
      // 오래 멈췄다 돌아온 경우: 이미 지난 구간은 건너뜀
      if (c.startTime + tr.seconds < now - 0.2) {
        const skip = Math.floor((now - c.startTime) / tr.seconds);
        c.startTime += skip * tr.seconds;
        c.index = 0;
      }
      let guard = 0;
      while (guard++ < MAX_EVENTS_PER_TICK) {
        const ev = tr.events[c.index];
        if (!ev) {
          c.startTime += tr.seconds;
          c.index = 0;
          this.stats.loops++;
          continue;
        }
        const when = c.startTime + ev.t * tr.spb;
        if (when > horizon) break;
        c.index++;
        if (when < now - 0.05) continue;
        if (this.synth.schedule(ev, Math.max(when, now), tr.spb, 1)) this.stats.notes++;
      }
    }

    /** 한 번만 울리는 짧은 연주(스팅어). 배경음악이 꺼져 있거나 멈춘 상태면 무시 */
    cue(name) {
      if (!CUE_NAMES.includes(name)) return false;
      if (!this.ctx || !this.enabled || this.volume <= 0 || this.gamePaused || this.hidden || this.globalMuted) return false;
      if (this.ctx.state && this.ctx.state !== 'running') return false;
      const now = this.ctx.currentTime;
      if (this.lastCue[name] !== undefined && now - this.lastCue[name] < 1) return false;
      this.lastCue[name] = now;
      const tr = compileTrack(name);
      for (const ev of tr.events) this.synth.schedule(ev, now + 0.04 + ev.t * tr.spb, tr.spb, 1);
      this.stats.cues++;
      // 루프는 잠시 작게 (효과음·스팅어가 묻히지 않도록)
      this.duckLevel = tr.duck;
      this.applyGain(0.04);
      this.duckLevel = 1;
      try {
        const t0 = now + tr.seconds + 0.2;
        this.gain.gain.setTargetAtTime(this.targetGain(), t0, 0.35);
      } catch (e) {
        /* 무시 */
      }
      return true;
    }

    /** 진단/테스트용 상태 요약 */
    snapshot() {
      return {
        enabled: this.enabled,
        volume: this.volume,
        mode: this.mode,
        gamePaused: this.gamePaused,
        hidden: this.hidden,
        globalMuted: this.globalMuted,
        running: this.running,
        timers: this.running ? 1 : 0,
        activeVoices: this.activeVoices,
        stats: Object.assign({}, this.stats),
        track: this.cur ? this.cur.track.name : null,
      };
    }
  }

  // ───────────────────────── 상태 문구 ─────────────────────────

  /**
   * 설정 화면용 '배경음악 상태' 한 줄. 켜짐 스위치만 보고 "재생 중"이라 말하지 않도록, 설정 때문에 안 들리는 경우
   * (꺼짐·전체 음소거·볼륨 0·재생 중이 아닌 화면)와 소리 장치 문제(제스처 전·중단됨)를 구별합니다.
   * '재생 중'은 컨텍스트가 running 이고 스케줄러가 실제로 돌 때만 반환합니다.
   * @param {{enabled:boolean, volume:number, globalMuted:boolean, gameState:string, ctxState:?string, running:boolean, supported:boolean}} s
   * @returns {{code:string, text:string, blocked:boolean}}
   */
  function bgmStatus(s) {
    const r = (code, text, blocked) => ({ code, text, blocked: !!blocked });
    if (!s.enabled) return r('off', '배경음악이 꺼져 있습니다.');
    if (s.globalMuted) return r('muted', '전체 음소거 중이라 배경음악과 효과음이 들리지 않습니다.');
    if (!(s.volume > 0)) return r('volume0', '음악 볼륨이 0%라 배경음악이 들리지 않습니다.');
    if (s.gameState !== 'playing') return r('idle', '배경음악은 게임을 플레이하는 동안 재생됩니다. (타이틀·일시정지·게임 오버에서는 쉽니다)');
    if (!s.supported) return r('unsupported', '이 브라우저는 소리 재생(Web Audio)을 지원하지 않습니다.', true);
    if (!s.ctxState) return r('locked', '아직 소리가 켜지지 않았습니다. 화면을 한 번 누르면 재생을 시도합니다.', true);
    if (s.ctxState !== 'running') {
      return r('blocked', `브라우저가 소리 출력을 멈춘 상태입니다(${s.ctxState}). 배경음악과 효과음이 함께 멈추며, 화면을 한 번 누르면 다시 시도합니다.`, true);
    }
    if (!s.running) return r('starting', '배경음악을 준비하고 있습니다…');
    return r('playing', '배경음악 재생 중');
  }

  // ───────────────────────── 4) 미리듣기 렌더링 ─────────────────────────

  /**
   * OfflineAudioContext 에 실제 악보(PREVIEW_PLAN)를 같은 신스로 렌더링합니다. 파일/네트워크 불필요.
   * 마스터 체인은 게임과 같습니다: 신스 → BGM 게인 → 마스터(0.5) → 컴프레서.
   * @returns {Promise<{samples:Float32Array, sampleRate:number, seconds:number, notes:number}>}
   */
  async function renderPreview(opts) {
    const o = opts || {};
    const sampleRate = o.sampleRate || 32000;
    const plan = o.plan || PREVIEW_PLAN;
    const OAC = o.OfflineAudioContext || root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if (!OAC) throw new Error('OfflineAudioContext not available');
    let total = 0;
    const segs = plan.map((p) => {
      const tr = compileTrack(p.track);
      const secs = p.bars ? p.bars * 4 * tr.spb : tr.seconds;
      const seg = { tr, bars: p.bars, start: total, secs };
      total += secs + (p.gap || 0.15);
      return seg;
    });
    const seconds = Math.ceil(total + 0.8);
    const ctx = new OAC(1, Math.ceil(seconds * sampleRate), sampleRate);
    const bgm = ctx.createGain();
    bgm.gain.value = (typeof o.volume === 'number' ? o.volume : 1) * BGM_TRIM;
    const master = ctx.createGain();
    master.gain.value = 0.5;
    const comp = ctx.createDynamicsCompressor();
    bgm.connect(master);
    master.connect(comp);
    comp.connect(ctx.destination);
    // 렌더 전체를 한꺼번에 예약하므로 동시 보이스 상한은 적용하지 않음
    const synth = new Synth(ctx, bgm, { seed: 7, maxVoices: Infinity });
    for (const s of segs) {
      const limit = s.bars ? s.bars * 4 : Infinity;
      for (const ev of s.tr.events) {
        if (ev.t >= limit) continue;
        const when = 0.05 + s.start + ev.t * s.tr.spb;
        synth.schedule(ev, when, s.tr.spb, 1);
      }
    }
    const buf = await ctx.startRendering();
    return { samples: buf.getChannelData(0).slice(), sampleRate, seconds: buf.length / sampleRate, notes: synth.scheduled };
  }

  /** PCM 분석: 유한성·피크·RMS·클리핑 여부 */
  function analyzeSamples(samples) {
    let peak = 0;
    let sum = 0;
    let finite = true;
    let clipped = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      if (!Number.isFinite(v)) {
        finite = false;
        continue;
      }
      const a = Math.abs(v);
      if (a > peak) peak = a;
      if (a >= 0.999) clipped++;
      sum += v * v;
    }
    // 무음이 아닌 구간(|x|>0.002)만의 RMS — 짧은 효과음을 긴 무음 속에서 재도 희석되지 않도록
    let first = 0;
    while (first < samples.length && !(Math.abs(samples[first]) > 0.002)) first++;
    let end = samples.length - 1;
    while (end > first && !(Math.abs(samples[end]) > 0.002)) end--;
    let asum = 0;
    for (let i = first; i <= end; i++) asum += samples[i] * samples[i];
    const activeRms = end >= first ? Math.sqrt(asum / (end - first + 1)) : 0;
    return { finite, peak, rms: Math.sqrt(sum / Math.max(1, samples.length)), activeRms, clipped, length: samples.length };
  }

  return {
    noteToMidi,
    midiToHz,
    parseBar,
    VOICES,
    LOOP_NAMES,
    CUE_NAMES,
    PREVIEW_PLAN,
    compileTrack,
    pulseCoefficients,
    Synth,
    MusicManager,
    bgmStatus,
    MAX_VOICES,
    BGM_TRIM,
    LOOKAHEAD,
    TICK_MS,
    renderPreview,
    analyzeSamples,
  };
});
