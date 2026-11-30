/*
 * NEON SWARM — 선택 활동 '음악 신호 해독' 화면 (브라우저 전용 DOM 연결)
 * 일반 스테이지를 클리어한 뒤 게임 엔진이 'interlude' 상태를 열면 이 화면이 나타난다. 전투·타이머·BGM·게임 효과음은 멈춰 있고,
 * 사용자는 '음악 신호 듣기'로 짧은 문제를 풀거나 언제든 '다음 스테이지'로 넘어갈 수 있다. 점수·생명·저장과 무관하다.
 * 소리는 게임과 같은 SoundFX/AudioContext 로만 낸다(audio.playLearningTones). 소리가 막혀 있으면 들은 것으로 치지 않는다.
 */
(function (root, factory) {
  'use strict';
  root.NeonLearningUI = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  const ML = root.NeonMusicLearning;

  /**
   * @param {{game:object, audio:object, announce:(t:string)=>void, focusWhenReady:(el:Element,ms:number)=>void,
   *          onAudioChanged?:()=>void, random?:()=>number}} deps
   */
  function create(deps) {
    const { game, audio, announce, focusWhenReady } = deps;
    const rand = deps.random || Math.random;
    const $ = (id) => document.getElementById(id);
    const el = {
      heading: $('learning-heading'),
      desc: $('learning-desc'),
      eyebrow: document.querySelector('.learning-eyebrow'),
      quiz: $('learning-quiz'),
      prompt: $('learning-prompt'),
      chips: $('learning-chips'),
      play: $('btn-learning-play'),
      audioLine: $('learning-audio'),
      enable: $('btn-learning-enable'),
      nohear: $('btn-learning-nohear'),
      visual: $('btn-learning-visual'),
      options: $('learning-options'),
      guide: $('learning-guide'),
      guideTitle: $('learning-guide-title'),
      guideDots: $('learning-guide-dots'),
      feedback: $('learning-feedback'),
      start: $('btn-learning-start'),
      hint: $('btn-learning-hint'),
      next: $('btn-learning-next'),
      optout: $('btn-learning-optout'),
    };

    let active = false; // 현재 판에서 활동 화면(제안 또는 문제)이 열려 있는지 (일시정지 중에도 true)
    let info = null;
    let phase = 'offer'; // 'offer' | 'quiz'
    let question = null;
    let session = null;
    let playToken = 0; // 다시 듣기·건너뛰기·일시정지·화면 전환 때 올려서 오래된 재생 요청을 무효화
    let playing = false;
    let failReason = null;
    let resumedNote = false;
    let timers = [];

    function clearTimers() {
      timers.forEach((t) => clearTimeout(t));
      timers = [];
      el.chips.querySelectorAll('li').forEach((li) => li.classList.remove('is-playing'));
    }

    function stopSound() {
      playToken++;
      playing = false;
      clearTimers();
      audio.cancelLearningTones();
    }

    // ── 화면 그리기 ──

    function setHidden(node, hidden) {
      node.hidden = !!hidden;
    }

    function renderOffer() {
      phase = 'offer';
      el.heading.textContent = `스테이지 ${info.level} 클리어!`;
      el.desc.textContent =
        "클리어 보너스는 이미 받았어요. 선택 활동 '음악 신호 해독' — 소리를 듣고 높고 낮음을 맞혀 봐요. 점수·생명과 상관없고, 건너뛰어도 괜찮아요." +
        (info.nextIsBoss ? ' 다음 스테이지는 보스전이에요!' : '');
      setHidden(el.eyebrow, false);
      setHidden(el.quiz, true);
      setHidden(el.start, false);
      setHidden(el.hint, true);
      setHidden(el.optout, false);
      el.next.textContent = '다음 스테이지';
    }

    function optionButton(opt) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'learn-opt';
      b.dataset.answer = opt.id;
      b.setAttribute('aria-label', opt.sr);
      b.innerHTML = '<span class="opt-icon" aria-hidden="true"></span><span class="opt-label"></span><span class="opt-mark" aria-hidden="true"></span>';
      b.querySelector('.opt-icon').textContent = opt.icon;
      b.querySelector('.opt-label').textContent = opt.label;
      return b;
    }

    function buildQuestion() {
      el.prompt.textContent = question.prompt;
      el.chips.replaceChildren();
      question.sequenceLabels.forEach((label, i) => {
        const li = document.createElement('li');
        li.className = 'signal-chip';
        li.dataset.index = String(i);
        li.innerHTML = '<span class="chip-num" aria-hidden="true"></span><span class="chip-text"></span>';
        li.querySelector('.chip-num').textContent = String(i + 1);
        li.querySelector('.chip-text').textContent = label;
        el.chips.appendChild(li);
      });
      el.options.replaceChildren(...question.options.map(optionButton));
      // 높낮이 그림 (힌트 2단계·눈으로 연습)
      el.guideDots.replaceChildren();
      question.heights.forEach((h, i) => {
        const li = document.createElement('li');
        li.style.setProperty('--h', h.toFixed(3));
        const degree = ML.SCALE.reduce((best, f, k) => (Math.abs(f - question.freqs[i]) < Math.abs(ML.SCALE[best] - question.freqs[i]) ? k : best), 0) + 1;
        li.setAttribute('aria-label', `${question.sequenceLabels[i]}: 높이 ${degree}단계 (8단계 중, 클수록 높아요)`);
        li.innerHTML = '<span class="dot" aria-hidden="true"></span><span class="gl" aria-hidden="true"></span>';
        li.querySelector('.gl').textContent = String(i + 1);
        el.guideDots.appendChild(li);
      });
    }

    function audioLineText(st) {
      if (session.mode === 'visual') return '눈으로 연습 중이에요. 소리를 듣는 활동이 아니라, 점의 높낮이를 보고 고르는 연습이에요.';
      if (failReason && failReason !== 'cancelled') return ML.PLAY_FAIL_TEXT[failReason] || ML.PLAY_FAIL_TEXT.error;
      if (!st.canPlay) return st.text;
      if (playing) return '소리가 나오고 있어요…';
      if (session.solved) return session.heard ? '소리를 듣고 풀었어요. 다음 스테이지로 가도 좋아요.' : '';
      if (!session.heard) {
        if (session.feedback && session.feedback.type === 'notHeard') return session.feedback.text;
        return st.code === 'ready' ? '먼저 "소리 듣기"를 눌러 소리를 들은 뒤 답을 골라 주세요.' : st.text;
      }
      return resumedNote ? '일시정지 때문에 소리가 멈췄어요. 필요하면 다시 듣기를 눌러 주세요. 답은 그대로 고를 수 있어요.' : '답을 골라 보세요. 다시 들으려면 "다시 듣기"를 눌러요.';
    }

    function renderQuiz() {
      phase = 'quiz';
      const st = ML.evaluateAudio(audio.learningAudioState());
      const visual = session.mode === 'visual';
      el.desc.textContent = '점수·생명과 상관없는 가벼운 듣기 연습이에요. 건너뛰어도 괜찮아요.';
      setHidden(el.eyebrow, true);
      setHidden(el.quiz, false);
      setHidden(el.start, true);
      setHidden(el.optout, true);
      setHidden(el.hint, false);

      // 소리 듣기 / 다시 듣기
      setHidden(el.play, visual);
      el.play.textContent = session.played > 0 ? '↻ 다시 듣기' : '▶ 소리 듣기';
      el.play.disabled = !st.canPlay;
      el.audioLine.textContent = audioLineText(st);
      el.audioLine.classList.toggle('is-warning', !visual && (!st.canPlay || (!!failReason && failReason !== 'cancelled')));

      // 소리 관련 선택지는 정말 필요할 때만
      setHidden(el.enable, visual || !st.canOverride);
      setHidden(el.nohear, visual || !session.heard || session.solved);
      const needVisual = !st.canPlay || (!!failReason && failReason !== 'cancelled') || (session.feedback && session.feedback.type === 'notHeard');
      setHidden(el.visual, !(visual ? st.canPlay || st.canOverride : needVisual));
      el.visual.textContent = visual ? '소리로 연습하기' : '눈으로 연습하기 (듣기 아님)';

      // 답 고르기
      const canAnswer = session.canAnswer();
      el.options.querySelectorAll('.learn-opt').forEach((b) => {
        const id = b.dataset.answer;
        const wrong = session.wrongIds.includes(id);
        const right = session.solved && id === question.answer;
        b.disabled = !canAnswer;
        b.classList.toggle('is-wrong', wrong && !session.solved);
        b.classList.toggle('is-correct', right);
        b.querySelector('.opt-mark').textContent = right ? '✓' : wrong && !session.solved ? '✗' : '';
        const base = question.options.find((o) => o.id === id).sr;
        b.setAttribute('aria-label', right ? base + ' (정답)' : wrong && !session.solved ? base + ' (틀린 답)' : base);
      });
      el.options.classList.toggle('is-locked', !canAnswer);

      // 힌트·그림
      const showGuide = session.hintLevel >= 2 || visual;
      setHidden(el.guide, !showGuide);
      el.guideTitle.textContent = visual
        ? '그림 보기: 점이 위에 있을수록 높은 소리예요. (듣기가 아닌 그림 연습)'
        : '힌트 그림: 점이 위에 있을수록 높은 소리예요.';
      el.hint.textContent = session.hintLevel >= 2 ? '힌트를 모두 봤어요' : session.hintLevel === 1 ? '그림 힌트 보기' : '힌트 보기';
      el.hint.disabled = session.hintLevel >= 2 || session.solved;

      // 피드백
      let fb = session.feedback ? session.feedback.text : '';
      if (session.feedback && session.feedback.type !== 'correct' && session.feedback.type !== 'visualCorrect' && session.hintLevel >= 1 && !session.solved && !visual) {
        fb += ' ' + question.hint;
      }
      el.feedback.textContent = fb;
      el.feedback.classList.toggle('is-correct', !!(session.feedback && session.feedback.correct));
      el.next.textContent = session.solved ? '다음 스테이지' : '건너뛰고 다음 스테이지';
    }

    function render() {
      if (!active) return;
      if (phase === 'quiz' && session) renderQuiz();
      else renderOffer();
    }

    // ── 동작 ──

    function open(next) {
      const fresh = !active || !info || info.id !== next.id;
      info = next;
      if (fresh) {
        active = true;
        session = null;
        question = null;
        failReason = null;
        resumedNote = false;
        phase = 'offer';
        playToken++;
        audio.beginLearning();
        renderOffer();
        announce(`스테이지 ${next.level} 클리어. 선택 활동 음악 신호 해독을 할 수 있어요. 건너뛰려면 다음 스테이지 버튼을 누르세요.`);
        focusWhenReady(el.next, 600);
      } else {
        // 일시정지에서 돌아옴: 같은 화면을 그대로 다시 연다 (소리는 멈춰 있음)
        resumedNote = phase === 'quiz';
        audio.beginLearning();
        render();
        focusWhenReady(phase === 'quiz' ? (el.play.hidden || el.play.disabled ? el.next : el.play) : el.next, 0);
      }
    }

    function suspend() {
      if (!active) return;
      stopSound();
      if (phase === 'quiz') resumedNote = true;
    }

    function end() {
      if (!active) return;
      active = false;
      stopSound();
      audio.endLearning();
      session = null;
      question = null;
      info = null;
      failReason = null;
      resumedNote = false;
      phase = 'offer';
    }

    function startQuiz() {
      if (!active || phase !== 'offer') return;
      audio.unlock(); // 제스처 안에서 컨텍스트 준비
      const seed = Math.floor(rand() * 4294967296) >>> 0;
      question = ML.generateQuestion({ seed, level: info.level, memory: game.learningMemory });
      game.learningMemory = ML.nextMemory(game.learningMemory, question);
      session = ML.createSession(question);
      failReason = null;
      resumedNote = false;
      buildQuestion();
      renderQuiz();
      announce('음악 신호 해독. 먼저 소리 듣기 버튼을 눌러 소리를 들어 보세요.');
      focusWhenReady(el.play.disabled ? el.next : el.play, 0);
    }

    function play() {
      if (!active || phase !== 'quiz' || !session || session.mode === 'visual') return;
      stopSound();
      const token = playToken;
      failReason = null;
      resumedNote = false;
      el.audioLine.textContent = '소리를 준비하는 중이에요…';
      const isCurrent = () => token === playToken && active && game.state === 'interlude';
      const pending = audio.playLearningTones(question.freqs, { isCurrent, noteSeconds: question.noteSeconds, gap: question.noteGap });
      pending.then(
        (res) => {
          if (token !== playToken || !active) return;
          if (!res.ok) {
            if (res.reason !== 'cancelled') failReason = res.reason;
            renderQuiz();
            return;
          }
          session.markPlayed();
          playing = true;
          res.offsets.forEach((off, i) => {
            timers.push(setTimeout(() => token === playToken && setChip(i, true), off * 1000));
            timers.push(setTimeout(() => token === playToken && setChip(i, false), (off + res.noteSeconds) * 1000));
          });
          const total = (res.offsets[res.offsets.length - 1] + res.noteSeconds) * 1000 + 80;
          timers.push(
            setTimeout(() => {
              if (token !== playToken) return;
              playing = false;
              renderQuiz();
            }, total)
          );
          renderQuiz();
        },
        () => {
          if (token !== playToken || !active) return;
          failReason = 'error';
          renderQuiz();
        }
      );
    }

    function setChip(i, on) {
      const li = el.chips.children[i];
      if (li) li.classList.toggle('is-playing', on);
    }

    function answer(id) {
      if (!active || phase !== 'quiz' || !session) return;
      const fb = session.answer(id);
      if (!fb) return;
      if (fb.correct && session.mode === 'listen') game.learningCelebrate();
      stopSound();
      renderQuiz();
      announce(fb.text);
      // 작은 화면에서 안내 문구가 접힌 아래쪽에 숨지 않도록
      if (el.feedback.scrollIntoView) el.feedback.scrollIntoView({ block: 'nearest' });
      if (fb.correct) focusWhenReady(el.next, 0);
    }

    function leave(optOut) {
      if (!active || game.state !== 'interlude') return; // 이미 처리됐거나 일시정지 중이면 무시 (진행은 정확히 한 번)
      const wasInfo = info;
      end(); // 소리 정리 + 게임 효과음 복구를 먼저: 다음 스테이지 시작 효과음이 들리도록
      if (optOut) game.optOutOfInterludes();
      if (!game.continueFromInterlude() && game.state === 'interlude') {
        // 진행이 거부된 경우: 화면을 다시 열어 둔다
        open(wasInfo);
      }
    }

    // ── 이벤트 ──

    el.start.addEventListener('click', startQuiz);
    el.play.addEventListener('click', play);
    el.options.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('.learn-opt');
      if (b && !b.disabled) answer(b.dataset.answer);
    });
    el.hint.addEventListener('click', () => {
      if (!active || !session) return;
      session.hint();
      renderQuiz();
      announce(session.hintLevel >= 2 ? '그림 힌트를 보여 줘요.' : question.hint);
    });
    el.enable.addEventListener('click', () => {
      if (!active || phase !== 'quiz') return;
      audio.enableLearningOutput();
      audio.unlock();
      failReason = null;
      if (deps.onAudioChanged) deps.onAudioChanged();
      renderQuiz();
      announce('이번 활동 동안만 소리를 켰어요. 끝나면 원래 설정으로 돌아가요.');
      focusWhenReady(el.play, 0);
    });
    el.nohear.addEventListener('click', () => {
      if (!active || !session) return;
      stopSound();
      session.reportNotHeard();
      renderQuiz();
      announce(session.feedback.text);
    });
    el.visual.addEventListener('click', () => {
      if (!active || !session) return;
      stopSound();
      session.setMode(session.mode === 'visual' ? 'listen' : 'visual');
      failReason = null;
      renderQuiz();
      announce(session.mode === 'visual' ? '눈으로 연습하기로 바꿨어요. 듣기 연습이 아니에요.' : '소리로 연습하기로 돌아왔어요.');
    });
    el.next.addEventListener('click', () => leave(false));
    el.optout.addEventListener('click', () => {
      announce('이번 판에서는 더 묻지 않을게요.');
      leave(true);
    });

    return {
      /** main.js 의 상태 이벤트마다 호출 */
      onState(data) {
        if (data.state === 'interlude') open(data);
        else if (data.state === 'paused' && game.resumeState === 'interlude') suspend();
        else end();
      },
      /** 음소거·볼륨·컨텍스트 상태가 바뀌었을 때 (main.js renderAudioStatus) */
      refreshAudio() {
        if (!active || phase !== 'quiz' || !session) return;
        const st = ML.evaluateAudio(audio.learningAudioState());
        if (!st.canPlay && playing) stopSound();
        renderQuiz();
      },
      get active() {
        return active;
      },
      /** 진단/테스트용 요약 (E2E 가 화면과 같은 값을 읽음) */
      snapshot() {
        return {
          active,
          phase,
          mode: session ? session.mode : null,
          heard: session ? session.heard : false,
          played: session ? session.played : 0,
          solved: session ? session.solved : false,
          hintLevel: session ? session.hintLevel : 0,
          playing,
          failReason,
          question: question ? { kind: question.kind, freqs: question.freqs.slice(), answer: question.answer } : null,
          voices: audio.learningVoiceCount,
        };
      },
    };
  }

  return { create };
});
