/*
 * NEON SWARM — 선택 활동 '음악 신호 해독' 순수 로직 (DOM·오디오 비의존, Node 에서 테스트)
 *
 * 입문용 듣기 두 가지만 다룹니다. 절대음(도레미 이름 맞히기)·박자·리듬은 다루지 않습니다.
 *   1) compare — 두 소리: 두 번째 소리가 첫 번째보다 높은지/낮은지/같은지
 *   2) contour — 세 음 멜로디: 올라가는지/내려가는지/같은지 (단조로운 윤곽만)
 * 문제의 정답과 설명 문구는 실제 주파수 배열(question.freqs)에서 계산합니다. 만들 때 의도한 값이 아니라
 * answerKeyOf(freqs) 의 결과를 정답으로 쓰므로, 소리와 정답이 서로 어긋나는 문제는 만들어질 수 없습니다.
 * 이것은 게임 점수와 무관한 가벼운 듣기 체험이며 학습 효과나 평가를 주장하지 않습니다.
 */
(function (root, factory) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;
  const api = factory();
  if (isNode) module.exports = api;
  else root.NeonMusicLearning = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 도-레-미-파-솔-라-시-도 (C4~C5, 평균율). 이름은 화면에 쓰지 않습니다(절대음 맞히기가 아니므로).
  const SCALE = [261.63, 293.66, 329.63, 349.23, 392.0, 440.0, 493.88, 523.25];
  const MIN_FREQ = 250;
  const MAX_FREQ = 540;
  const SAME_EPS = 1e-6; // 상대 오차: 이보다 가까우면 같은 소리
  const ANSWERS = ['up', 'down', 'same'];
  const KINDS = ['compare', 'contour'];
  const NOTE_SECONDS = 0.6;
  const NOTE_GAP = 0.45;

  function makeRng(seed) {
    let s = seed >>> 0;
    return function rng() {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function relation(a, b) {
    if (Math.abs(b - a) <= SAME_EPS * Math.max(a, b)) return 'same';
    return b > a ? 'up' : 'down';
  }

  /** 주파수 배열이 정답을 결정한다. 윤곽이 단조롭지 않거나 범위 밖이면 null */
  function answerKeyOf(kind, freqs) {
    if (!Array.isArray(freqs) || !freqs.every((f) => Number.isFinite(f) && f >= MIN_FREQ && f <= MAX_FREQ)) return null;
    if (kind === 'compare') return freqs.length === 2 ? relation(freqs[0], freqs[1]) : null;
    if (kind === 'contour') {
      if (freqs.length !== 3) return null;
      const r1 = relation(freqs[0], freqs[1]);
      const r2 = relation(freqs[1], freqs[2]);
      return r1 === r2 ? r1 : null;
    }
    return null;
  }

  /** 난이도: 낮은 스테이지에서는 음 사이를 크게 벌린다 */
  function tierOf(level) {
    return Number(level) <= 6 ? 'easy' : 'normal';
  }

  const OPTION_DEFS = {
    compare: {
      up: { label: '더 높아요', icon: '↑', sr: '두 번째 소리가 더 높아요' },
      down: { label: '더 낮아요', icon: '↓', sr: '두 번째 소리가 더 낮아요' },
      same: { label: '같아요', icon: '＝', sr: '두 소리가 같아요' },
    },
    contour: {
      up: { label: '올라가요', icon: '↗', sr: '멜로디가 올라가요' },
      down: { label: '내려가요', icon: '↘', sr: '멜로디가 내려가요' },
      same: { label: '그대로예요', icon: '→', sr: '멜로디가 같은 높이로 계속돼요' },
    },
  };

  const SEQUENCE_LABELS = {
    compare: ['첫 번째 소리', '두 번째 소리'],
    contour: ['첫 번째 음', '두 번째 음', '세 번째 음'],
  };

  const PROMPTS = {
    compare: '소리가 두 번 나와요. 두 번째 소리는 첫 번째 소리보다 어떤가요?',
    contour: '짧은 멜로디(음 세 개)가 나와요. 멜로디는 어떻게 움직이나요?',
  };

  function optionsFor(kind) {
    return ANSWERS.map((id) => Object.assign({ id }, OPTION_DEFS[kind][id]));
  }

  /** 정답 설명 — 반드시 주파수에서 다시 계산한 정답으로 만든다 */
  function explain(kind, freqs) {
    const key = answerKeyOf(kind, freqs);
    if (!key) return '';
    if (kind === 'compare') {
      return { up: '두 번째 소리가 첫 번째 소리보다 높아요.', down: '두 번째 소리가 첫 번째 소리보다 낮아요.', same: '두 소리가 똑같아요.' }[key];
    }
    return { up: '멜로디가 점점 높아졌어요.', down: '멜로디가 점점 낮아졌어요.', same: '세 음이 모두 똑같았어요.' }[key];
  }

  /** 힌트 1단계: 정답을 알려 주지 않고 듣는 방법만 안내 */
  function hintText(kind) {
    return kind === 'compare'
      ? '힌트: 첫 번째 소리를 기억해 두고, 두 번째 소리가 위로 올라갔는지 아래로 내려갔는지 들어 보세요. 다시 듣기를 눌러도 괜찮아요.'
      : '힌트: 세 음을 차례로 따라가며, 점점 위로 가는지 아래로 가는지 들어 보세요. 다시 듣기를 눌러도 괜찮아요.';
  }

  /** 그림 안내(힌트 2단계·눈으로 연습): 높이 0(낮음)~1(높음), 한 옥타브(C4~C5) 기준 로그 눈금 */
  function pitchHeights(freqs) {
    const lo = SCALE[0];
    return freqs.map((f) => Math.min(1, Math.max(0, Math.log2(f / lo))));
  }

  function emptyMemory() {
    return { asked: 0, lastKind: null, lastAnswer: null, optOut: false };
  }

  function pickOther(rng, list, avoid) {
    const pool = list.filter((x) => x !== avoid);
    return pool[Math.floor(rng() * pool.length) % pool.length];
  }

  function randInt(rng, lo, hi) {
    return lo + Math.floor(rng() * (hi - lo + 1));
  }

  /** 단조 윤곽의 음 높이 인덱스(SCALE 위치) */
  function pickDegrees(rng, kind, answer, tier) {
    const top = SCALE.length - 1;
    if (kind === 'compare') {
      if (answer === 'same') {
        const d = randInt(rng, 0, top);
        return [d, d];
      }
      const minGap = tier === 'easy' ? 3 : 2;
      const gap = randInt(rng, minGap, Math.min(top, minGap + 2));
      const start = randInt(rng, 0, top - gap);
      return answer === 'up' ? [start, start + gap] : [start + gap, start];
    }
    if (answer === 'same') {
      const d = randInt(rng, 0, top);
      return [d, d, d];
    }
    const minStep = tier === 'easy' ? 2 : 1;
    const s1 = randInt(rng, minStep, minStep + 1);
    const s2 = randInt(rng, minStep, minStep + 1);
    const start = randInt(rng, 0, top - s1 - s2);
    const up = [start, start + s1, start + s1 + s2];
    return answer === 'up' ? up : up.slice().reverse();
  }

  /**
   * 제한된 무작위 문제 생성 (rng 를 주면 결정적).
   * 제약: 직전 문제와 같은 정답을 연달아 내지 않고, 종류는 되도록 번갈아 낸다.
   * @param {{rng?:()=>number, seed?:number, level?:number, memory?:object}} [opts]
   */
  function generateQuestion(opts) {
    const o = opts || {};
    const rng = o.rng || makeRng(o.seed === undefined ? 1 : o.seed);
    const memory = o.memory || emptyMemory();
    const tier = tierOf(o.level || 1);
    let kind;
    if (!memory.lastKind) kind = KINDS[Math.floor(rng() * KINDS.length) % KINDS.length];
    else kind = rng() < 0.75 ? pickOther(rng, KINDS, memory.lastKind) : memory.lastKind;
    const intended = memory.lastAnswer ? pickOther(rng, ANSWERS, memory.lastAnswer) : ANSWERS[Math.floor(rng() * ANSWERS.length) % ANSWERS.length];
    const freqs = pickDegrees(rng, kind, intended, tier).map((d) => SCALE[d]);
    const answer = answerKeyOf(kind, freqs);
    if (!answer) throw new Error('invalid learning question generated');
    return {
      kind,
      tier,
      freqs,
      answer,
      prompt: PROMPTS[kind],
      sequenceLabels: SEQUENCE_LABELS[kind].slice(),
      options: optionsFor(kind),
      explain: explain(kind, freqs),
      hint: hintText(kind),
      heights: pitchHeights(freqs),
      noteSeconds: NOTE_SECONDS,
      noteGap: NOTE_GAP,
    };
  }

  /** 문제 내부 일관성 검사: 정답·설명·선택지·소리 범위가 주파수와 일치하는지 */
  function validateQuestion(q) {
    const problems = [];
    if (!q || !KINDS.includes(q.kind)) return ['kind'];
    const key = answerKeyOf(q.kind, q.freqs);
    if (!key) problems.push('freqs');
    if (key !== q.answer) problems.push('answer');
    if (q.explain !== explain(q.kind, q.freqs)) problems.push('explain');
    if (!Array.isArray(q.options) || q.options.length !== 3 || q.options.filter((x) => x.id === q.answer).length !== 1) problems.push('options');
    if (q.sequenceLabels.length !== q.freqs.length) problems.push('labels');
    return problems;
  }

  function nextMemory(memory, q) {
    return Object.assign({}, memory || emptyMemory(), { asked: ((memory && memory.asked) || 0) + 1, lastKind: q.kind, lastAnswer: q.answer });
  }

  // ───────────────────────── 소리 사용 가능 여부 ─────────────────────────

  /**
   * 활동이 실제로 소리를 낼 수 있는 상태인지 정직하게 판정한다.
   * @param {{supported:boolean, ctxState:?string, muted:boolean, sfxVolume:number}} s
   * @returns {{code:string, canPlay:boolean, canOverride:boolean, text:string}}
   */
  function evaluateAudio(s) {
    const r = (code, canPlay, canOverride, text) => ({ code, canPlay, canOverride, text });
    if (!s.supported) return r('unsupported', false, false, '이 브라우저에서는 소리를 낼 수 없어요. 눈으로 연습하거나 건너뛰어 주세요.');
    if (s.muted) return r('muted', false, true, '전체 음소거가 켜져 있어 소리가 나지 않아요.');
    if (!(s.sfxVolume > 0)) return r('volume0', false, true, '효과음 볼륨이 0%라 소리가 나지 않아요.');
    if (s.ctxState !== 'running') return r('needs-gesture', true, false, "소리 듣기 버튼을 누르면 소리를 켜 볼게요. 기기 볼륨과 무음 모드도 확인해 주세요.");
    return r('ready', true, false, '소리 준비 완료. 기기 볼륨과 무음 모드는 이 화면에서 알 수 없어요.');
  }

  const PLAY_FAIL_TEXT = {
    muted: '전체 음소거가 켜져 있어 소리를 내지 않았어요.',
    volume0: '효과음 볼륨이 0%라 소리를 내지 않았어요.',
    unsupported: '이 브라우저에서는 소리를 낼 수 없어요.',
    blocked: '브라우저가 소리 재생을 허락하지 않았어요. 기기 무음 모드·볼륨을 확인하고 다시 눌러 보세요.',
    cancelled: '',
    error: '소리를 재생하지 못했어요. 눈으로 연습하거나 건너뛰어도 괜찮아요.',
  };

  // ───────────────────────── 한 번의 활동 진행(세션) ─────────────────────────

  const FEEDBACK = {
    correct: '정답이에요! ',
    wrong: '아쉬워요, 괜찮아요! 다시 듣고 다른 답을 골라 보세요. (틀려도 게임에는 아무 영향이 없어요)',
    visualCorrect: '그림과 맞아요. (눈으로 연습한 결과예요. 소리를 듣고 맞힌 것은 아니에요)',
    visualWrong: '그림과 달라요. 점의 높낮이를 다시 살펴보세요.',
    notHeard: '들리지 않았군요. 기기 볼륨·무음 모드를 확인하거나, 눈으로 연습하거나, 그냥 건너뛰어도 괜찮아요.',
  };

  /**
   * 소리를 듣고 답하는 한 번의 활동. DOM 없이 전환 규칙만 가진다.
   * mode 'listen': 실제로 소리가 재생(예약)된 뒤에만 답할 수 있다. mode 'visual': 그림을 보고 답하는 연습(듣기 아님).
   */
  function createSession(question) {
    const s = {
      question,
      mode: 'listen',
      played: 0, // 실제로 소리가 예약된 횟수 (성공한 재생만)
      heard: false,
      attempts: 0,
      wrongIds: [],
      solved: false,
      hintLevel: 0,
      feedback: null,
      canAnswer() {
        if (s.solved) return false;
        return s.mode === 'visual' || s.heard;
      },
      markPlayed() {
        s.played++;
        s.heard = true;
        s.feedback = null;
      },
      /** 사용자가 '안 들려요'라고 알림: 들은 것으로 치지 않는다 */
      reportNotHeard() {
        s.heard = false;
        s.feedback = { type: 'notHeard', text: FEEDBACK.notHeard };
        return s.feedback;
      },
      setMode(mode) {
        s.mode = mode === 'visual' ? 'visual' : 'listen';
        s.feedback = null;
        if (s.mode === 'visual') s.hintLevel = Math.max(s.hintLevel, 2);
      },
      answer(id) {
        if (!s.canAnswer() || !ANSWERS.includes(id)) return null;
        s.attempts++;
        const correct = id === answerKeyOf(question.kind, question.freqs);
        const visual = s.mode === 'visual';
        if (correct) {
          s.solved = true;
          s.feedback = { type: visual ? 'visualCorrect' : 'correct', correct: true, text: visual ? FEEDBACK.visualCorrect : FEEDBACK.correct + question.explain };
        } else {
          if (!s.wrongIds.includes(id)) s.wrongIds.push(id);
          s.hintLevel = Math.max(s.hintLevel, 1);
          s.feedback = { type: visual ? 'visualWrong' : 'wrong', correct: false, text: visual ? FEEDBACK.visualWrong : FEEDBACK.wrong };
        }
        return s.feedback;
      },
      /** 힌트 단계 올리기 (1: 듣는 방법, 2: 높낮이 그림). 최대 2 */
      hint() {
        s.hintLevel = Math.min(2, s.hintLevel + 1);
        return s.hintLevel;
      },
    };
    return s;
  }

  return {
    SCALE,
    MIN_FREQ,
    MAX_FREQ,
    ANSWERS,
    KINDS,
    NOTE_SECONDS,
    NOTE_GAP,
    PLAY_FAIL_TEXT,
    FEEDBACK,
    makeRng,
    relation,
    answerKeyOf,
    tierOf,
    optionsFor,
    explain,
    hintText,
    pitchHeights,
    emptyMemory,
    generateQuestion,
    validateQuestion,
    nextMemory,
    evaluateAudio,
    createSession,
  };
});
