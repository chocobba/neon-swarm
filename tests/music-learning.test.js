'use strict';
/* 음악 신호 해독 순수 로직: 실제 주파수에서 계산한 정답·설명, 제한된 무작위, 소리 가용성 판정, 세션 규칙 */
const test = require('node:test');
const assert = require('node:assert/strict');
const ML = require('../js/music-learning.js');

const degreeOf = (f) => ML.SCALE.findIndex((x) => x === f);

function sequence(count, level, seed) {
  const rng = ML.makeRng(seed);
  let memory = ML.emptyMemory();
  const out = [];
  for (let i = 0; i < count; i++) {
    const q = ML.generateQuestion({ rng, level, memory });
    memory = ML.nextMemory(memory, q);
    out.push(q);
  }
  return out;
}

test('음 높이는 C4~C5 근처의 편안한 범위의 평균율이고 모두 허용 범위 안이다', () => {
  assert.equal(ML.SCALE.length, 8);
  assert.ok(Math.abs(ML.SCALE[0] - 261.63) < 0.01 && Math.abs(ML.SCALE[7] - 523.25) < 0.01);
  for (let i = 1; i < ML.SCALE.length; i++) assert.ok(ML.SCALE[i] > ML.SCALE[i - 1]);
  for (const f of ML.SCALE) assert.ok(f >= ML.MIN_FREQ && f <= ML.MAX_FREQ && f < 600);
});

test('answerKeyOf: 정답은 주파수 배열에서만 계산된다 (두 소리·세 음 윤곽)', () => {
  assert.equal(ML.answerKeyOf('compare', [261.63, 392]), 'up');
  assert.equal(ML.answerKeyOf('compare', [392, 261.63]), 'down');
  assert.equal(ML.answerKeyOf('compare', [440, 440]), 'same');
  assert.equal(ML.answerKeyOf('contour', [261.63, 329.63, 392]), 'up');
  assert.equal(ML.answerKeyOf('contour', [523.25, 440, 349.23]), 'down');
  assert.equal(ML.answerKeyOf('contour', [330, 330, 330]), 'same');
  // 단조롭지 않은 멜로디·길이가 틀린 입력·범위 밖·유한하지 않은 값은 문제로 쓸 수 없다
  assert.equal(ML.answerKeyOf('contour', [261.63, 392, 329.63]), null);
  assert.equal(ML.answerKeyOf('contour', [261.63, 261.63, 392]), null);
  assert.equal(ML.answerKeyOf('compare', [261.63, 392, 440]), null);
  assert.equal(ML.answerKeyOf('compare', [100, 400]), null);
  assert.equal(ML.answerKeyOf('compare', [NaN, 400]), null);
  assert.equal(ML.answerKeyOf('unknown', [300, 400]), null);
});

test('수백 개의 시드·난이도에서 모든 문제가 실제 주파수·정답·설명·선택지와 일치한다', () => {
  for (const level of [1, 3, 6, 7, 12, 40]) {
    for (let seed = 1; seed <= 120; seed++) {
      for (const q of sequence(6, level, seed)) {
        assert.deepEqual(ML.validateQuestion(q), [], `seed ${seed} level ${level}`);
        assert.equal(q.answer, ML.answerKeyOf(q.kind, q.freqs));
        assert.ok(q.freqs.every((f) => ML.SCALE.includes(f)), '모든 음은 C4~C5 음계 위');
        assert.equal(q.options.length, 3);
        assert.deepEqual(q.options.map((o) => o.id).sort(), ['down', 'same', 'up']);
        assert.equal(q.freqs.length, q.kind === 'compare' ? 2 : 3);
        assert.equal(q.sequenceLabels.length, q.freqs.length);
        // 설명 문구는 정답 방향과 모순되지 않는다
        const words = { up: /높|올라/, down: /낮|내려/, same: /같|똑같/ };
        assert.match(q.explain, words[q.answer]);
        for (const other of ML.ANSWERS.filter((a) => a !== q.answer)) assert.doesNotMatch(q.explain, words[other] === words.same ? /없는말/ : words[other]);
      }
    }
  }
});

test('쉬운 단계는 음 사이를 크게 벌린다 (두 소리 3음 이상, 멜로디 한 걸음 2음 이상)', () => {
  for (let seed = 1; seed <= 200; seed++) {
    for (const q of sequence(5, 2, seed)) {
      assert.equal(q.tier, 'easy');
      const d = q.freqs.map(degreeOf);
      if (q.answer === 'same') continue;
      for (let i = 1; i < d.length; i++) assert.ok(Math.abs(d[i] - d[i - 1]) >= (q.kind === 'compare' ? 3 : 2), `${q.kind} ${d}`);
    }
  }
  for (const q of sequence(40, 10, 5)) assert.equal(q.tier, 'normal');
});

test('같은 시드는 같은 문제, 다른 시드는 다른 문제를 만든다', () => {
  assert.deepEqual(ML.generateQuestion({ seed: 42, level: 3 }), ML.generateQuestion({ seed: 42, level: 3 }));
  const seen = new Set();
  for (let seed = 1; seed <= 60; seed++) seen.add(JSON.stringify(ML.generateQuestion({ seed, level: 3 }).freqs));
  assert.ok(seen.size > 15, '문제가 한 가지로 고정되지 않음');
});

test('제한된 무작위: 같은 정답이 연달아 나오지 않고 세 정답·두 종류가 모두 나온다', () => {
  for (let seed = 1; seed <= 80; seed++) {
    const qs = sequence(30, 4, seed);
    for (let i = 1; i < qs.length; i++) assert.notEqual(qs[i].answer, qs[i - 1].answer, `seed ${seed} #${i}`);
    assert.deepEqual(new Set(qs.map((q) => q.answer)), new Set(['up', 'down', 'same']));
    assert.deepEqual(new Set(qs.map((q) => q.kind)), new Set(['compare', 'contour']));
    // 정답 위치가 한쪽으로 쏠리지 않음: 가장 많은 정답이 전체의 절반을 넘지 않음
    const counts = { up: 0, down: 0, same: 0 };
    qs.forEach((q) => counts[q.answer]++);
    assert.ok(Math.max(...Object.values(counts)) <= 15, JSON.stringify(counts));
  }
});

test('validateQuestion 은 정답을 바꾼 문제·설명이 어긋난 문제를 잡아낸다', () => {
  const q = ML.generateQuestion({ seed: 9, level: 1 });
  assert.deepEqual(ML.validateQuestion(q), []);
  const wrongAnswer = Object.assign({}, q, { answer: ML.ANSWERS.find((a) => a !== q.answer) });
  assert.ok(ML.validateQuestion(wrongAnswer).includes('answer'));
  const reversed = Object.assign({}, q, { freqs: q.freqs.slice().reverse() });
  if (q.answer !== 'same') assert.ok(ML.validateQuestion(reversed).length > 0, '소리를 뒤집으면 정답·설명이 맞지 않음');
  assert.ok(ML.validateQuestion(Object.assign({}, q, { explain: '아무 말' })).includes('explain'));
});

test('높이 그림 좌표는 0~1 이고 높은 소리일수록 크다', () => {
  const h = ML.pitchHeights([ML.SCALE[0], ML.SCALE[3], ML.SCALE[7]]);
  assert.ok(h[0] === 0 && h[2] > 0.999 && h[2] <= 1 && h[0] < h[1] && h[1] < h[2]);
});

test('evaluateAudio: 소리가 막힌 이유를 구별하고, 준비됨은 컨텍스트가 running 일 때만', () => {
  const ok = { supported: true, ctxState: 'running', muted: false, sfxVolume: 1 };
  assert.equal(ML.evaluateAudio(ok).code, 'ready');
  assert.equal(ML.evaluateAudio(ok).canPlay, true);
  for (const state of [null, 'suspended', 'interrupted']) {
    const r = ML.evaluateAudio(Object.assign({}, ok, { ctxState: state }));
    assert.equal(r.code, 'needs-gesture');
    assert.ok(r.canPlay && !r.canOverride);
  }
  const muted = ML.evaluateAudio(Object.assign({}, ok, { muted: true }));
  assert.deepEqual([muted.code, muted.canPlay, muted.canOverride], ['muted', false, true]);
  const vol0 = ML.evaluateAudio(Object.assign({}, ok, { sfxVolume: 0 }));
  assert.deepEqual([vol0.code, vol0.canPlay, vol0.canOverride], ['volume0', false, true]);
  const none = ML.evaluateAudio({ supported: false, ctxState: null, muted: false, sfxVolume: 1 });
  assert.deepEqual([none.code, none.canPlay, none.canOverride], ['unsupported', false, false]);
  // 음소거가 우선: 지원되는데 음소거이면서 컨텍스트가 멈춘 경우에도 음소거라고 말한다
  assert.equal(ML.evaluateAudio({ supported: true, ctxState: 'suspended', muted: true, sfxVolume: 1 }).code, 'muted');
});

test('세션: 소리를 실제로 들은 뒤에만 답할 수 있고, 틀려도 다시 시도할 수 있다', () => {
  const q = ML.generateQuestion({ seed: 3, level: 1 });
  const s = ML.createSession(q);
  assert.equal(s.canAnswer(), false, '재생 전에는 답할 수 없다');
  assert.equal(s.answer(q.answer), null, '재생 전 답은 채점하지 않는다');
  assert.equal(s.attempts, 0);
  s.markPlayed();
  assert.equal(s.canAnswer(), true);
  const wrongId = ML.ANSWERS.find((a) => a !== q.answer);
  const wrong = s.answer(wrongId);
  assert.equal(wrong.correct, false);
  assert.equal(s.solved, false);
  assert.equal(s.canAnswer(), true, '틀려도 다시 고를 수 있다');
  assert.equal(s.hintLevel, 1, '틀리면 듣는 방법 힌트가 열린다');
  assert.equal(s.hint(), 2);
  assert.equal(s.hint(), 2, '힌트는 2단계까지');
  const right = s.answer(q.answer);
  assert.equal(right.correct, true);
  assert.match(right.text, /정답/);
  assert.ok(right.text.includes(q.explain));
  assert.equal(s.canAnswer(), false, '맞힌 뒤에는 더 채점하지 않는다');
  assert.equal(s.answer('bogus'), null);
});

test('세션: 안 들렸다고 알리면 들은 것으로 치지 않고, 눈으로 연습은 듣기 결과라고 말하지 않는다', () => {
  const q = ML.generateQuestion({ seed: 4, level: 1 });
  const s = ML.createSession(q);
  s.markPlayed();
  s.reportNotHeard();
  assert.equal(s.heard, false);
  assert.equal(s.canAnswer(), false);
  assert.match(s.feedback.text, /들리지 않/);
  s.setMode('visual');
  assert.equal(s.canAnswer(), true);
  assert.equal(s.hintLevel, 2, '그림이 곧 안내이므로 그림이 열린다');
  const fb = s.answer(q.answer);
  assert.equal(fb.type, 'visualCorrect');
  assert.match(fb.text, /소리를 듣고 맞힌 것은 아니에요/);
  const t = ML.createSession(q);
  t.setMode('visual');
  const wrong = t.answer(ML.ANSWERS.find((a) => a !== q.answer));
  assert.equal(wrong.type, 'visualWrong');
});

test('문구는 학습 효과·평가·점수를 주장하지 않는다', () => {
  const texts = [];
  for (let seed = 1; seed <= 30; seed++) {
    const q = ML.generateQuestion({ seed, level: 1 });
    texts.push(q.prompt, q.explain, q.hint, ...q.options.map((o) => o.label + o.sr));
  }
  texts.push(...Object.values(ML.FEEDBACK), ...Object.values(ML.PLAY_FAIL_TEXT), ML.evaluateAudio({ supported: true, ctxState: 'running', muted: false, sfxVolume: 1 }).text);
  for (const t of texts) assert.doesNotMatch(t, /실력|향상|진단|측정|평가|레벨 업|점수 \+|효과가 있/, t);
});
