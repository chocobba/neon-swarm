/*
 * NEON SWARM — 브라우저 연결부
 * 캔버스 크기 조정, 키보드/터치 입력, 메뉴 오버레이, 포커스 관리, 게임 루프를 담당합니다.
 */
(function () {
  'use strict';

  const L = window.NeonLogic;
  const { Game } = window.NeonGame;
  const { SoundFX } = window.NeonAudio;
  const M = window.NeonMusic;
  const { buildSprites } = window.NeonSprites;

  const $ = (id) => document.getElementById(id);
  const canvas = $('game');
  const ctx = canvas.getContext('2d');
  const stage = $('stage');
  const screenEl = $('screen');
  const announcer = $('announcer');
  const btnPause = $('btn-pause');
  const btnMute = $('btn-mute');
  const overlays = {
    title: $('overlay-title'),
    paused: $('overlay-pause'),
    gameover: $('overlay-gameover'),
    interlude: $('overlay-learning'),
  };
  const overlaySettings = $('overlay-settings');
  const bgmSwitch = $('btn-bgm');
  const muteSwitch = $('btn-mute-setting');
  const bgmRange = $('rng-bgm');
  const sfxRange = $('rng-sfx');
  const bgmStatusEl = $('bgm-status');
  const audioHintEl = $('audio-hint');

  const MUTE_KEY = 'neonSwarm.muted';
  const START_GUARD_MS = 700; // 게임 오버 직후 연사 키로 바로 재시작되는 것을 방지

  // ── 저장소 (사생활 보호 모드 등에서 localStorage 접근 자체가 실패할 수 있음) ──
  const storage = (() => {
    try {
      const s = window.localStorage;
      const probe = '__neonSwarm_probe__';
      s.setItem(probe, '1');
      s.removeItem(probe);
      return s;
    } catch (e) {
      return null;
    }
  })();

  const reducedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  // 소리 설정(배경음악 켜기/볼륨, 효과음 볼륨)은 음소거 설정과 별개 키에 저장 — 저장소가 없어도 정상 동작
  const audioSettings = L.createAudioSettingsStore(storage);
  const audio = new SoundFX(audioSettings.get());
  const music = audio.music;
  const sprites = buildSprites((w, h) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  });

  const game = new Game({
    sprites,
    audio,
    storage,
    reducedMotion: !!(reducedMotionQuery && reducedMotionQuery.matches),
    interlude: true, // 일반 스테이지 클리어 뒤 선택 활동('음악 신호 해독') 제안 — 브라우저에서만 켬
    onEvent: handleGameEvent,
  });

  if (reducedMotionQuery) {
    const onChange = (e) => {
      game.reducedMotion = e.matches;
    };
    if (reducedMotionQuery.addEventListener) reducedMotionQuery.addEventListener('change', onChange);
    else if (reducedMotionQuery.addListener) reducedMotionQuery.addListener(onChange);
  }

  // ── 화면 크기 ──
  let view = { sx: 1, sy: 1 };

  function resize() {
    const rect = stage.getBoundingClientRect();
    const avail = { w: Math.max(100, rect.width - 16), h: Math.max(100, rect.height - 8) };
    const scale = Math.min(avail.w / L.WIDTH, avail.h / L.HEIGHT);
    const cssW = Math.floor(L.WIDTH * scale);
    const cssH = Math.floor(L.HEIGHT * scale);
    screenEl.style.width = cssW + 'px';
    screenEl.style.height = cssH + 'px';
    screenEl.style.setProperty('--scale', scale.toFixed(3));
    // 상단 바·터치 버튼 폭을 게임 화면 폭에 맞추기 위한 값
    document.documentElement.style.setProperty('--screen-w', cssW + 'px');
    // 작은 화면에서는 캔버스 HUD를 키워 한글 라벨 가독성 유지 (game.js에서 1~1.3으로 제한)
    game.hudScale = 0.9 / scale;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));
    view = { sx: canvas.width / L.WIDTH, sy: canvas.height / L.HEIGHT };
  }

  if (window.ResizeObserver) new ResizeObserver(resize).observe(stage);
  window.addEventListener('resize', resize);
  resize();

  // ── 알림(스크린 리더) ──
  let announceTimer = 0;
  function announce(text) {
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announceTimer = setTimeout(() => {
      announcer.textContent = text;
    }, 60);
  }

  // ── 입력 ──
  const KEY_ACTIONS = {
    ArrowLeft: 'left',
    KeyA: 'left',
    ArrowRight: 'right',
    KeyD: 'right',
    Space: 'fire',
  };
  const heldKeys = new Set();
  const touchHeld = { left: false, right: false, fire: false };

  function syncInput() {
    const kb = { left: false, right: false, fire: false };
    heldKeys.forEach((code) => {
      const a = KEY_ACTIONS[code];
      if (a) kb[a] = true;
    });
    game.input.left = kb.left || touchHeld.left;
    game.input.right = kb.right || touchHeld.right;
    game.input.fire = kb.fire || touchHeld.fire;
  }

  /** keepKeys: 물리적으로 눌려 있는 키 기록은 남긴다(포커스 이동을 키를 뗄 때까지 미루기 위해). 게임 입력과 터치는 모두 놓음 */
  function releaseAllInput(keepKeys) {
    if (!keepKeys) heldKeys.clear();
    touchHeld.left = touchHeld.right = touchHeld.fire = false;
    game.input.pointerX = null;
    dragPointerId = null;
    document.querySelectorAll('.touch-btn').forEach((b) => {
      b.classList.remove('active');
      b.dispatchEvent(new Event('releaseinput'));
    });
    syncInput();
    if (keepKeys) game.input.left = game.input.right = game.input.fire = false;
  }

  let stateChangedAt = 0;

  function isButton(el) {
    return !!(el && el.closest && el.closest('button, a, input, select, textarea'));
  }

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    audio.unlock();
    const code = e.code;
    const state = game.state;
    const onButton = isButton(e.target);

    if (KEY_ACTIONS[code] || code === 'Enter') heldKeys.add(code);

    if (KEY_ACTIONS[code]) {
      if (state === 'playing') {
        e.preventDefault();
        syncInput();
        return;
      }
      // 메뉴에서는 화살표가 페이지를 스크롤하지 않도록 (버튼 위 Space는 기본 동작 = 버튼 누르기).
      // 단, 볼륨 슬라이더는 화살표로 조절할 수 있어야 하므로 기본 동작을 유지
      const onSlider = !!(e.target && e.target.matches && e.target.matches('input[type="range"]'));
      if (!onSlider && (code !== 'Space' || !onButton)) e.preventDefault();
    }

    if (e.repeat) return;

    if (settingsOpen && (code === 'Escape' || code === 'KeyP')) {
      e.preventDefault();
      closeSettings();
      return;
    }

    switch (code) {
      case 'KeyB':
        e.preventDefault();
        setBgmOn(!music.enabled);
        break;
      case 'KeyP':
      case 'Escape':
        if (state === 'playing' || state === 'paused' || state === 'interlude') {
          e.preventDefault();
          game.togglePause();
        }
        break;
      case 'KeyM':
        e.preventDefault();
        setMuted(!audio.muted);
        break;
      case 'Enter':
      case 'Space':
        if (onButton) break; // 포커스된 버튼의 기본 동작에 맡김
        if (settingsOpen) break;
        if ((state === 'title' || state === 'gameover') && performance.now() - stateChangedAt > START_GUARD_MS) {
          e.preventDefault();
          startGame();
        } else if (state === 'paused' && code === 'Enter') {
          e.preventDefault();
          game.resume();
        }
        break;
      default:
        break;
    }
  });

  window.addEventListener('keyup', (e) => {
    // 플레이 중 Space를 떼는 순간 상단 버튼이 눌리지 않도록
    if (game.state === 'playing' && KEY_ACTIONS[e.code] && isButton(e.target)) e.preventDefault();
    heldKeys.delete(e.code);
    syncInput();
  });

  window.addEventListener('blur', () => {
    releaseAllInput();
    game.pause();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      releaseAllInput();
      game.pause();
      audio.suspend(); // 숨겨진 탭에서는 음악 스케줄러와 오디오 시계를 멈춤 (돌아와서 입력하면 재개)
    }
    renderAudioStatus();
  });
  // 뒤로가기 캐시(bfcache)에서 복원되면 오디오가 멈춘 채일 수 있으므로 상태 표시만 갱신 (재개는 다음 제스처에서)
  window.addEventListener('pageshow', () => renderAudioStatus());

  // 터치 버튼: 누르고 있는 동안 동작 (멀티 터치 지원)
  function enableTouchMode(e) {
    if (e.pointerType === 'touch' || e.pointerType === 'pen') document.body.classList.add('touch-mode');
  }

  document.querySelectorAll('.touch-btn').forEach((btn) => {
    const action = btn.dataset.action;
    // 이 버튼을 누르고 있는 포인터들 (한 버튼을 두 손가락이 눌러도 마지막 손가락을 뗄 때까지 유지)
    const downPointers = new Set();
    const press = (e) => {
      e.preventDefault();
      enableTouchMode(e);
      audio.unlock();
      if (btn.setPointerCapture) {
        try {
          btn.setPointerCapture(e.pointerId);
        } catch (err) {
          /* 무시 */
        }
      }
      downPointers.add(e.pointerId);
      touchHeld[action] = true;
      btn.classList.add('active');
      syncInput();
      if (game.state === 'title' || game.state === 'gameover') {
        if (action === 'fire' && performance.now() - stateChangedAt > START_GUARD_MS) startGame();
      }
    };
    const release = (e) => {
      downPointers.delete(e.pointerId);
      if (downPointers.size > 0) return;
      touchHeld[action] = false;
      btn.classList.remove('active');
      syncInput();
    };
    btn.addEventListener('pointerdown', press);
    btn.addEventListener('pointerup', release);
    btn.addEventListener('pointercancel', release);
    btn.addEventListener('lostpointercapture', release);
    btn.addEventListener('releaseinput', () => downPointers.clear());
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    // iOS Safari: pointerdown 의 preventDefault 는 롱프레스 콜아웃/선택 루페/더블탭 확대 같은 터치 기본 동작을 막지 못하므로,
    // 조작 버튼에서만 레거시 touchstart 를 취소한다 (touchend 는 그대로 전달되어 오디오 unlock 등 사용자 활성화 유지).
    btn.addEventListener('touchstart', (e) => {
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
    btn.addEventListener('touchend', () => audio.unlock(), { passive: true });
    btn.addEventListener('selectstart', (e) => e.preventDefault());
    btn.addEventListener('dragstart', (e) => e.preventDefault());
    // 키보드/스크린리더의 click 은 무시 (누르고 있기 동작이므로)
    btn.addEventListener('click', (e) => e.preventDefault());
  });

  // 캔버스 드래그: 손가락 위치를 따라 이동하며 자동 발사
  let dragPointerId = null;

  function toLogicalX(clientX) {
    const r = canvas.getBoundingClientRect();
    return ((clientX - r.left) / r.width) * L.WIDTH;
  }

  canvas.addEventListener('pointerdown', (e) => {
    enableTouchMode(e);
    audio.unlock();
    if (game.state !== 'playing') return;
    e.preventDefault();
    dragPointerId = e.pointerId;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (err) {
      /* 무시 */
    }
    game.input.pointerX = toLogicalX(e.clientX);
  });

  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerId !== dragPointerId) return;
    game.input.pointerX = toLogicalX(e.clientX);
  });

  const endDrag = (e) => {
    if (e.pointerId !== dragPointerId) return;
    dragPointerId = null;
    game.input.pointerX = null;
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('lostpointercapture', endDrag);

  document.addEventListener('pointerdown', () => audio.unlock(), { passive: true });
  // iOS Safari 는 pointerdown 이 아니라 touchend/click 을 오디오 재개를 허용하는 사용자 제스처로 본다.
  // 어느 화면에서든(계속하기·캔버스 탭 등) 이 제스처로 한 번씩 재개를 시도한다 (타이머 재시도 없음).
  document.addEventListener('touchend', () => audio.unlock(), { passive: true, capture: true });
  document.addEventListener('click', () => audio.unlock(), { capture: true });

  // ── 버튼 ──
  function startGame() {
    audio.unlock();
    audio.play('select');
    game.start();
  }

  /** 전체 음소거 표시를 실제 오디오 상태에 맞춘다 (선택 활동이 '이번만 소리 켜기'로 임시로 바꾼 경우에도 정직하게 표시) */
  function renderMuteState() {
    const muted = audio.muted;
    btnMute.setAttribute('aria-pressed', String(muted));
    btnMute.title = muted ? '소리 꺼짐 (M)' : '소리 켜짐 (M)';
    muteSwitch.setAttribute('aria-checked', String(muted));
    muteSwitch.firstElementChild.textContent = muted ? '켜짐' : '꺼짐';
  }

  function setMuted(muted) {
    audio.setMuted(muted);
    renderMuteState();
    try {
      if (storage) storage.setItem(MUTE_KEY, muted ? '1' : '0');
    } catch (e) {
      /* 무시 */
    }
    renderAudioStatus();
    announce(muted ? '소리를 껐습니다' : '소리를 켰습니다');
  }

  // ── 소리 설정 (배경음악 켜기/볼륨, 효과음 볼륨) ──
  let settingsOpen = false;
  let settingsOpener = null;

  function renderSettings() {
    const st = audioSettings.get();
    bgmSwitch.setAttribute('aria-checked', String(st.bgmOn));
    bgmSwitch.firstElementChild.textContent = st.bgmOn ? '켜짐' : '꺼짐';
    bgmRange.value = String(Math.round(st.bgmVolume * 100));
    sfxRange.value = String(Math.round(st.sfxVolume * 100));
    $('out-bgm').textContent = bgmRange.value + '%';
    $('out-sfx').textContent = sfxRange.value + '%';
    muteSwitch.setAttribute('aria-checked', String(audio.muted));
    muteSwitch.firstElementChild.textContent = audio.muted ? '켜짐' : '꺼짐';
    renderAudioStatus();
  }

  /** 켜짐 스위치와 실제 재생 가능 여부를 구별해 보여준다 ('재생 중'은 컨텍스트 running + 스케줄러 동작일 때만) */
  function currentBgmStatus(gameState) {
    const a = audio.status();
    return M.bgmStatus({
      enabled: music.enabled,
      volume: music.volume,
      globalMuted: audio.muted,
      gameState: gameState || game.state,
      ctxState: a.ctxState,
      running: a.musicRunning,
      supported: a.supported,
    });
  }

  function renderAudioStatus() {
    renderMuteState();
    learning.refreshAudio();
    bgmStatusEl.textContent = currentBgmStatus().text;
    // 일시정지 화면: 플레이 중이었다면 소리가 막혀 있을 상태인지 알려 준다 (계속하기 버튼이 제스처가 됨)
    audioHintEl.hidden = !(game.state === 'paused' && currentBgmStatus('playing').blocked);
  }

  audio.onchange = renderAudioStatus;

  function setBgmOn(on) {
    audioSettings.set({ bgmOn: !!on });
    music.setEnabled(!!on);
    audio.unlock();
    renderSettings();
    const st = currentBgmStatus();
    const why = on && st.code !== 'playing' && st.code !== 'starting' ? ' — ' + st.text : '';
    announce((on ? '배경음악을 켰습니다' : '배경음악을 껐습니다') + why);
    if (game.state === 'playing') canvas.focus({ preventScroll: true });
  }

  function openSettings(opener) {
    settingsOpen = true;
    settingsOpener = opener || null;
    renderSettings();
    updateOverlays();
    focusWhenReady(bgmSwitch, 0);
  }

  function closeSettings() {
    if (!settingsOpen) return;
    settingsOpen = false;
    updateOverlays();
    const back = settingsOpener && !settingsOpener.closest('[hidden]') ? settingsOpener : null;
    if (back) focusWhenReady(back, 0);
  }

  function updateOverlays() {
    const state = game.state;
    overlays.title.hidden = state !== 'title' || settingsOpen;
    overlays.paused.hidden = state !== 'paused' || settingsOpen;
    overlays.gameover.hidden = state !== 'gameover';
    overlays.interlude.hidden = state !== 'interlude' || settingsOpen;
    overlaySettings.hidden = !settingsOpen;
  }

  bgmSwitch.addEventListener('click', () => setBgmOn(!music.enabled));
  muteSwitch.addEventListener('click', () => {
    audio.unlock();
    setMuted(!audio.muted);
  });
  bgmRange.addEventListener('input', () => {
    const v = Number(bgmRange.value) / 100;
    audioSettings.set({ bgmVolume: v });
    music.setVolume(v);
    renderAudioStatus();
    $('out-bgm').textContent = bgmRange.value + '%';
  });
  sfxRange.addEventListener('input', () => {
    const v = Number(sfxRange.value) / 100;
    audioSettings.set({ sfxVolume: v });
    audio.setSfxVolume(v);
    $('out-sfx').textContent = sfxRange.value + '%';
  });
  // 슬라이더를 놓으면 효과음으로 현재 음량을 들려줌
  sfxRange.addEventListener('change', () => {
    audio.unlock();
    audio.play('powerup');
  });
  $('btn-settings-title').addEventListener('click', (e) => openSettings(e.currentTarget));
  $('btn-settings-pause').addEventListener('click', (e) => openSettings(e.currentTarget));
  $('btn-settings-close').addEventListener('click', closeSettings);

  $('btn-start').addEventListener('click', startGame);
  $('btn-retry').addEventListener('click', startGame);
  $('btn-resume').addEventListener('click', () => game.resume());
  $('btn-quit').addEventListener('click', () => game.quitToTitle());
  $('btn-title').addEventListener('click', () => game.quitToTitle());

  btnPause.addEventListener('click', () => {
    audio.unlock();
    game.togglePause();
  });

  btnMute.addEventListener('click', () => {
    audio.unlock();
    setMuted(!audio.muted);
    // 플레이 중이면 포커스를 게임으로 돌려 Space가 버튼을 다시 누르지 않게 함
    if (game.state === 'playing') canvas.focus({ preventScroll: true });
  });

  // ── 상태별 UI ──
  let focusToken = 0;
  const learning = window.NeonLearningUI.create({ game, audio, announce, focusWhenReady, onAudioChanged: () => renderAudioStatus() });

  /** 게임 키를 모두 놓고 최소 시간이 지난 뒤 포커스를 이동 (누르고 있던 Space가 버튼을 누르는 사고 방지) */
  function focusWhenReady(el, minDelay) {
    const token = ++focusToken;
    const t0 = performance.now();
    const attempt = () => {
      if (token !== focusToken || el.closest('[hidden]')) return;
      if (performance.now() - t0 < (minDelay || 0) || heldKeys.size > 0) {
        setTimeout(attempt, 50);
        return;
      }
      el.focus({ preventScroll: true });
    };
    attempt();
  }

  function showState(info) {
    const state = info.state;
    stateChangedAt = performance.now();
    document.body.dataset.state = state;
    settingsOpen = false;
    updateOverlays();
    // 배경음악은 '플레이 중'에만: 타이틀(자동 재생 없음)·일시정지·게임 오버에서는 스케줄러를 멈춤.
    if (state === 'title' || state === 'gameover') music.reset();
    music.setGamePaused(state !== 'playing');
    renderAudioStatus();

    const pausable = state === 'playing' || state === 'paused' || state === 'interlude';
    btnPause.disabled = !pausable;
    btnPause.setAttribute('aria-pressed', String(state === 'paused'));

    switch (state) {
      case 'title':
        $('title-high').textContent = L.formatScore(game.highScore);
        focusWhenReady($('btn-start'), 0);
        announce('타이틀 화면. 게임 시작 버튼을 누르세요.');
        break;
      case 'playing':
        focusToken++;
        canvas.focus({ preventScroll: true });
        break;
      case 'interlude':
        // 선택 활동: 누르고 있던 이동·발사 키/터치를 모두 놓는다 (남은 입력이 답을 누르거나 다음 판에서 발사되지 않도록)
        releaseAllInput(true); // Space 를 누른 채여도 뗄 때까지 버튼으로 포커스를 옮기지 않음 (heldKeys 유지)
        break;
      case 'paused':
        releaseAllInput();
        focusWhenReady($('btn-resume'), 0);
        announce('일시정지됨');
        break;
      case 'gameover': {
        $('go-score').textContent = info.score.toLocaleString('ko-KR');
        $('go-high').textContent = info.highScore.toLocaleString('ko-KR');
        $('go-level').textContent = String(info.level);
        $('go-kills').textContent = String(info.kills);
        $('go-accuracy').textContent = info.accuracy + '%';
        $('new-record').hidden = !info.isNewRecord;
        focusWhenReady($('btn-retry'), START_GUARD_MS);
        announce(
          `게임 오버. 점수 ${info.score}점, 스테이지 ${info.level}.` + (info.isNewRecord ? ' 신기록입니다!' : '')
        );
        break;
      }
      default:
        break;
    }
    learning.onState(info);
  }

  function handleGameEvent(type, data) {
    if (type === 'state') showState(data);
    else if (type === 'announce') announce(data);
    else if (type === 'music') music.setMode(data.mode);
    else if (type === 'cue') music.cue(data);
  }

  // ── 초기화 ──
  let initialMuted = false;
  try {
    initialMuted = !!storage && storage.getItem(MUTE_KEY) === '1';
  } catch (e) {
    initialMuted = false;
  }
  audio.setMuted(initialMuted);
  btnMute.setAttribute('aria-pressed', String(initialMuted));
  btnMute.title = initialMuted ? '소리 꺼짐 (M)' : '소리 켜짐 (M)';
  renderSettings();
  showState({ state: 'title' });

  // ── 게임 루프 (고정 시간 간격) ──
  const STEP = 1 / 120;
  let last = performance.now();
  let acc = 0;

  function frame(now) {
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    acc += dt;
    let steps = 0;
    while (acc >= STEP && steps < 24) {
      game.update(STEP);
      acc -= STEP;
      steps++;
    }
    if (steps >= 24) acc = 0;
    ctx.setTransform(view.sx, 0, 0, view.sy, 0, 0);
    ctx.imageSmoothingEnabled = true;
    game.render(ctx);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // 자동화 테스트·디버깅용 핸들
  window.__neonSwarm = { game, audio, music, settings: audioSettings, learning };

  // E2E 전용 결정적 진행 API: 주소에 ?e2e=1 이 있을 때만 노출됩니다. 실제 엔진 갱신 루프(game.update)를
  // 그대로 돌릴 뿐 승패·상태를 직접 선언하지 않습니다.
  let e2e = false;
  try {
    e2e = new URLSearchParams(window.location.search).has('e2e');
  } catch (err) {
    e2e = false;
  }
  if (e2e) {
    window.__neonSwarmTest = {
      /** n 스테이지부터 새 판 시작 (실제 beginLevel 경로) */
      startAt(n) {
        audio.unlock();
        game.startAtLevel(n);
      },
      /** 게임 시간을 seconds 만큼 실제 갱신 루프로 진행 (타이머 정지 중에도 재현 가능) */
      advance(seconds) {
        const steps = Math.round(seconds / STEP);
        for (let i = 0; i < steps; i++) game.update(STEP);
      },
    };
  }
})();
