/*
 * NEON SWARM — 포획 시스템 (웹 캐리어 · 네온 웹 · 포획된 기체 · 구출)
 *
 * 게임 엔진(game.js)이 소유하고 매 프레임 호출하는 하위 시스템입니다. 포획과 관련된 모든 상태를 여기에 모아 둡니다.
 *
 * ── 규칙 요약 ──────────────────────────────────────────────────────────
 *  · 활성 네온 웹 빔은 동시에 최대 1개 (this.beam 은 단일 슬롯).
 *  · 빔 순서: 경고(telegraph, 윤곽만 표시) → 펼침(open) → 유지(hold) → 닫힘(close).
 *    빔 안에 '연속으로' exposure 초 이상 머물러야 포획됩니다 (벗어나면 2배 속도로 감소).
 *  · 포획 조건: 예비 기체가 남아 있음(lives ≥ 2) · 듀얼 아님 · 이미 잡힌 기체 없음 · 플레이어 생존·비무적.
 *    조건이 안 되면 웹 캐리어는 포획 시도 없이 일반 급강하로 공격합니다 (마지막 생명은 절대 포획하지 않음).
 *  · 포획되면 예비 기체 1기를 정확히 한 번 소모하고(생명 -1) 새 기체가 무적 상태로 재투입됩니다.
 *  · 잡힌 기체(captive)는 웹 캐리어에 붙어 편대로 운반되며, 플레이어 탄으로는 파괴되지 않습니다.
 *  · 구출 급강하: 일정 시간마다 캐리어가 잡힌 기체와 함께 급강하합니다(표시·알림). 이때 캐리어를 격추하면
 *    잡힌 기체가 풀려나 플레이어에게 합류해 '듀얼'이 됩니다(+1000점). 놓치면 편대로 돌아가 다시 시도합니다.
 *  · 편대/포획 중/운반 중 등 '급강하가 아닐 때' 캐리어가 격추되어도 기체는 파괴되지 않고 탈출해 같은 방식으로
 *    합류합니다(보너스 점수만 없음). 기체가 영구히 갇히거나 보이지 않게 되는 상태는 없습니다.
 *  · 잡힌 기체가 있으면 스테이지가 끝나지 않습니다. 캐리어를 처치해야만 일반 스테이지가 클리어됩니다.
 */
(function (root, factory) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;
  const api = factory(isNode ? require('./logic.js') : root.NeonLogic);
  if (isNode) module.exports = api;
  else root.NeonCapture = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (L) {
  'use strict';

  const W = L.WIDTH;
  const H = L.HEIGHT;
  const PLAYER_Y = L.PLAYER_Y;

  const HOVER_Y = 262; // 캐리어가 빔을 펼치는 높이
  const RESCUE_FIRST_DELAY = 3.2; // 운반 후 첫 구출 급강하까지(초)
  const RESCUE_RETRY_DELAY = 4.2; // 놓친 뒤 재시도까지(초)
  const RESCUE_BONUS = 1000;
  const FREED_TIMEOUT = 7; // 풀려난 기체가 합류하지 못하고 떠도는 최대 시간(안전장치)
  const BEAM_COLOR = '#b44cff';
  const WARN_COLOR = '#ffd23c';

  function easeInOut(t) {
    return t * t * (3 - 2 * t);
  }

  class CaptureSystem {
    constructor(game) {
      this.g = game;
      this.stats = { beams: 0, captures: 0, rescues: 0, escapes: 0, docked: 0 };
      this.reset();
    }

    reset() {
      this.beam = null; // 활성 빔은 항상 최대 1개
      this.captive = null; // { phase:'pulled'|'held'|'freed', x, y, holderId, ... }
      this.exposure = 0;
      this.timer = 0; // 다음 포획 시도까지
      this.armed = true;
    }

    /** 스테이지 시작 시: 첫 시도까지의 대기 시간 설정 (빔이 남아 있으면 정리) */
    onLevelBegin(level) {
      this.beam = null;
      this.exposure = 0;
      const t = L.captureTiming(level);
      this.timing = t;
      this.timer = t.firstDelay;
      // 안전장치: 이전 스테이지에서 풀려나던 기체가 남아 있으면 계속 합류 처리 (사라지지 않음)
      if (this.captive && this.captive.phase !== 'freed') this.freeCaptive(null, false);
    }

    get timingNow() {
      return this.timing || L.captureTiming(this.g.level);
    }

    // ───────────────────────── 포획 가능 여부 ─────────────────────────

    /** 지금 새 포획 시도를 시작해도 되는가 (활성 빔·잡힌 기체·듀얼·마지막 생명 등을 모두 확인) */
    eligible() {
      const g = this.g;
      const p = g.player;
      return (
        g.state === 'playing' &&
        !g.levelClearing &&
        g.gameOverTimer <= 0 &&
        p.alive &&
        p.invuln <= 0 &&
        !g.dual &&
        !this.captive &&
        !this.beam &&
        g.lives >= 2 &&
        !(g.bosses && g.bosses.blocksCapture())
      );
    }

    // ───────────────────────── 매 프레임 ─────────────────────────

    update(dt) {
      this.updateTimer(dt);
      this.updateBeam(dt);
      this.updateCaptive(dt);
      this.updateRescueDives(dt);
    }

    updateTimer(dt) {
      const g = this.g;
      if (g.isBossStage || g.levelClearing || g.gameOverTimer > 0) return;
      if (g.activeEnemiesEntering()) return;
      if (this.beam || this.captive) return;
      this.timer -= dt;
      if (this.timer > 0) return;
      this.timer = 0.8; // 조건이 안 맞으면 곧 다시 확인
      if (!this.eligible()) return;
      const pool = g.enemies.filter((e) => e.type === 'captor' && e.state === 'formation' && !e.holding && !e.dead);
      if (!pool.length) return;
      this.beginCapture(g.pick(pool));
      this.timer = this.timingNow.cooldown;
    }

    // ───────────────────────── 캐리어 동작 ─────────────────────────

    beginCapture(e) {
      const g = this.g;
      const tm = this.timingNow;
      const hx = L.clamp(g.player.x + (g.rng() - 0.5) * 150, 100, W - 100);
      const p0 = { x: e.x, y: e.y };
      const dir = e.x < W / 2 ? 1 : -1;
      e.state = 'capturing';
      e.segs = null;
      e.shots = null;
      e.cap = {
        phase: 'approach',
        t: 0,
        dur: tm.approach,
        p0,
        p1: { x: p0.x + dir * 60, y: p0.y - 30 },
        p2: { x: hx, y: HOVER_Y - 90 },
        p3: { x: hx, y: HOVER_Y },
        drift: tm.drift * (g.rng() < 0.5 ? -1 : 1),
      };
    }

    /** 'capturing' 상태 캐리어의 위치/단계 갱신 (game.updateEnemies 가 호출) */
    updateCaptor(e, dt) {
      const g = this.g;
      const c = e.cap;
      if (!c) {
        this.depart(e);
        return;
      }
      const tm = this.timingNow;
      e.anim += dt * 2.4;
      if (e.flash > 0) e.flash -= dt;
      // 플레이어가 사라졌거나(격추·게임 오버) 스테이지가 끝나가면 빔을 접고 복귀
      const abort = !g.player.alive || g.levelClearing || g.gameOverTimer > 0 || g.state === 'gameover';
      if (abort && (c.phase === 'telegraph' || c.phase === 'beam' || c.phase === 'approach')) {
        if (this.beam && this.beam.ownerId === e.id) this.beam = null;
        this.depart(e);
        return;
      }
      switch (c.phase) {
        case 'approach': {
          c.t += dt / c.dur;
          const t = Math.min(1, c.t);
          const pos = L.bezier(c.p0, c.p1, c.p2, c.p3, easeInOut(t));
          e.angle += (0 - e.angle) * Math.min(1, dt * 8);
          e.x = pos.x;
          e.y = pos.y;
          if (c.t >= 1) {
            c.phase = 'telegraph';
            c.t = 0;
            this.startBeam({ ownerId: e.id, kind: 'captor', x: e.x, y: e.y + 10, spread: L.BEAM_SPREAD, timing: tm });
          }
          break;
        }
        case 'telegraph':
        case 'beam': {
          // 빔 중심은 캐리어를 따라다님 (캐리어는 높은 스테이지에서 천천히 좌우로 이동)
          if (c.drift) {
            e.x += c.drift * dt;
            if (e.x < 90 || e.x > W - 90) c.drift = -c.drift;
            e.x = L.clamp(e.x, 90, W - 90);
          }
          e.y = HOVER_Y + Math.sin(g.time * 3) * (g.reducedMotion ? 0 : 3);
          e.angle += (0 - e.angle) * Math.min(1, dt * 8);
          const b = this.beam;
          if (!b || b.ownerId !== e.id) {
            // 빔이 끝남(놓침) 또는 취소됨 → 편대로 복귀
            this.depart(e);
          } else {
            b.x = e.x;
            b.y = e.y + 10;
            c.phase = b.phase === 'telegraph' ? 'telegraph' : 'beam';
          }
          break;
        }
        case 'lift': {
          c.t += dt;
          e.y = HOVER_Y;
          if (c.t >= tm.lift) {
            const cap = this.captive;
            if (cap && cap.holderId === e.id) cap.phase = 'held';
            e.cap = null;
            e.holding = true;
            e.rescue = false;
            e.rescueTimer = RESCUE_FIRST_DELAY;
            this.startReturn(e);
          }
          break;
        }
        default:
          this.depart(e);
      }
    }

    /** 빔을 접고 위로 빠져나가 편대 자리로 돌아감 */
    depart(e) {
      e.cap = null;
      this.startReturn(e);
    }

    startReturn(e) {
      const g = this.g;
      const x = L.clamp(e.x, 30, W - 30);
      e.state = 'returning';
      g.startPath(e, [
        { p0: { x: e.x, y: e.y }, p1: { x: e.x, y: e.y - 90 }, p2: { x, y: -10 }, p3: { x, y: -30 }, dur: 1.1 },
        { p0: { x, y: -30 }, p1: { x, y: 60 }, toSlot: true, slotCtrlDy: -70, dur: 1.4, returning: true },
      ]);
      e.state = 'returning';
    }

    // ───────────────────────── 네온 웹 빔 ─────────────────────────

    /**
     * 빔 시작 (단일 슬롯: 이미 빔이 있으면 거부). 웹 캐리어와 웹 퀸이 같은 규칙을 씁니다.
     * @param {{ownerId:number, kind:string, x:number, y:number, spread:number, timing:object}} o
     */
    startBeam(o) {
      if (this.beam) return false;
      const g = this.g;
      const tm = o.timing || this.timingNow;
      this.beam = {
        ownerId: o.ownerId,
        kind: o.kind,
        x: o.x,
        y: o.y,
        spread: o.spread,
        open: 0,
        phase: 'telegraph',
        t: 0,
        tm,
      };
      this.exposure = 0;
      this.stats.beams++;
      g.audio.play('captureWarn');
      g.emit('announce', '네온 웹 경고! 보라색 빔 아래에서 벗어나세요.');
      return true;
    }

    cancelBeam(ownerId) {
      if (this.beam && (ownerId === undefined || this.beam.ownerId === ownerId)) {
        this.beam = null;
        this.exposure = 0;
      }
    }

    /** 플레이어가 지금 빔 안에 있는가 (자기 폭의 중심 기준, 가장자리 6px 안쪽에서만 인정) */
    playerInBeam() {
      const b = this.beam;
      if (!b) return false;
      return L.beamContains(b, this.g.player.x, PLAYER_Y, 6);
    }

    /** 이 x 위치에 지금 펼쳐진(또는 곧 펼쳐질) 빔이 걸쳐 있는가 — 재투입 위치 확인용 */
    beamCovers(x) {
      const b = this.beam;
      if (!b) return false;
      const d = PLAYER_Y - b.y;
      return Math.abs(x - b.x) <= L.beamHalfWidth(d, 1, b.spread) + 24;
    }

    updateBeam(dt) {
      const b = this.beam;
      if (!b) {
        this.exposure = Math.max(0, this.exposure - dt * 2);
        return;
      }
      const g = this.g;
      const tm = b.tm;
      b.t += dt;
      // 소유자(캐리어/보스)가 사라지면 빔도 사라짐 — 빔이 주인 없이 남지 않음
      if (b.kind === 'captor' && !g.enemies.some((e) => e.id === b.ownerId && !e.dead)) {
        this.beam = null;
        this.exposure = 0;
        return;
      }
      switch (b.phase) {
        case 'telegraph':
          b.open = 0;
          if (b.t >= (b.telegraph !== undefined ? b.telegraph : tm.telegraph)) {
            b.phase = 'open';
            b.t = 0;
            g.audio.play('beamOpen');
            g.cue('capture');
          }
          break;
        case 'open':
          b.open = Math.min(1, b.t / tm.open);
          if (b.t >= tm.open) {
            b.phase = 'hold';
            b.t = 0;
          }
          break;
        case 'hold':
          b.open = 1;
          if (b.t >= (b.hold !== undefined ? b.hold : tm.hold)) {
            b.phase = 'close';
            b.t = 0;
          }
          break;
        case 'close':
          b.open = Math.max(0, 1 - b.t / tm.close);
          if (b.t >= tm.close) {
            this.beam = null;
            this.exposure = 0;
            return;
          }
          break;
        default:
          this.beam = null;
          return;
      }
      // 노출 시간 누적: 열린 빔(펼침 60% 이상) 안에 연속으로 머무를 때만
      const p = g.player;
      const live = (b.phase === 'open' && b.open >= 0.6) || b.phase === 'hold';
      if (live && p.alive && p.invuln <= 0 && !g.dual && this.playerInBeam() && g.lives >= 2 && !this.captive) {
        this.exposure += dt;
        if (this.exposure >= tm.exposure) this.capturePlayer(b);
      } else {
        this.exposure = Math.max(0, this.exposure - dt * 2);
      }
    }

    /** 포획 확정. 정확히 한 번만 예비 기체를 소모합니다 (이미 잡힌 기체가 있거나 조건이 안 되면 무시). */
    capturePlayer(beam) {
      const g = this.g;
      const p = g.player;
      if (this.captive || !p.alive || g.dual || g.lives < 2) return false;
      let holder = g.enemies.find((e) => e.id === beam.ownerId && !e.dead);
      if (!holder && beam.kind !== 'captor' && g.bosses) holder = g.bosses.spawnEscortCaptor(beam);
      if (!holder) return false;
      const fromX = p.x;
      if (!g.consumeFighterForCapture()) return false;
      this.captive = { phase: 'pulled', x: fromX, y: PLAYER_Y, fromX, fromY: PLAYER_Y, holderId: holder.id, t: 0, angle: 0, signaled: false };
      this.exposure = 0;
      this.stats.captures++;
      if (this.beam) {
        this.beam.phase = 'close';
        this.beam.t = 0;
      }
      holder.cap = Object.assign(holder.cap || {}, { phase: 'lift', t: 0 });
      holder.state = 'capturing';
      holder.segs = null;
      g.audio.play('captured');
      g.addShake(6);
      g.explode(fromX, PLAYER_Y, '#b44cff', 18);
      g.emit('announce', '기체가 포획되었습니다! 웹 캐리어가 급강하할 때 격추하면 되찾아 듀얼이 됩니다.');
      return true;
    }

    // ───────────────────────── 잡힌 기체 ─────────────────────────

    holder() {
      const c = this.captive;
      if (!c) return null;
      return this.g.enemies.find((e) => e.id === c.holderId && !e.dead) || null;
    }

    updateCaptive(dt) {
      const c = this.captive;
      if (!c) return;
      const g = this.g;
      c.t += dt;
      c.angle += dt * (g.reducedMotion ? 0 : 6);
      if (c.phase === 'pulled' || c.phase === 'held') {
        const h = this.holder();
        if (!h) {
          // 주인이 사라짐(어떤 이유로든) → 기체는 파괴되지 않고 탈출
          this.freeCaptive(null, false);
          return;
        }
        if (c.phase === 'pulled') {
          const k = easeInOut(Math.min(1, c.t / this.timingNow.lift));
          c.x = c.fromX + (h.x - c.fromX) * k;
          c.y = c.fromY + (h.y - 26 - c.fromY) * k;
        } else {
          c.x = h.x;
          c.y = h.y - 25;
        }
        return;
      }
      if (c.phase === 'freed') this.updateFreed(c, dt);
    }

    /**
     * 캐리어가 격추됨(또는 사라짐). signaled=true 면 구출 급강하 중 격추 → 보너스.
     * 어느 경우든 기체는 살아서 플레이어에게 합류합니다.
     */
    freeCaptive(holderEnemy, signaled) {
      const c = this.captive;
      if (!c || c.phase === 'freed') return;
      const g = this.g;
      if (holderEnemy) {
        c.x = holderEnemy.x;
        c.y = holderEnemy.y - 25;
      }
      c.phase = 'freed';
      c.holderId = null;
      c.t = 0;
      c.signaled = !!signaled;
      c.vx = 0;
      c.vy = 0;
      c.side = 0;
      if (signaled) {
        this.stats.rescues++;
        g.addScore(RESCUE_BONUS);
        g.addFloater(c.x, c.y - 10, '구출! +' + RESCUE_BONUS, '#ffd23c');
        g.emit('announce', '구출 성공! 기체가 합류합니다. +' + RESCUE_BONUS + '점');
      } else {
        this.stats.escapes++;
        g.addFloater(c.x, c.y - 10, '탈출!', '#3cf0ff');
        g.emit('announce', '잡혀 있던 기체가 탈출해 합류합니다.');
      }
      g.audio.play('rescue');
      g.cue('rescue');
      g.explode(c.x, c.y, '#3cf0ff', 14);
    }

    updateFreed(c, dt) {
      const g = this.g;
      const p = g.player;
      if (!p.alive) {
        if (g.lives <= 0 || g.gameOverTimer > 0 || g.state === 'gameover') {
          this.captive = null; // 게임이 끝났다면 정리
          return;
        }
        // 재투입을 기다리며 화면 아래 중앙에서 맴돎
        this.moveToward(c, W / 2, PLAYER_Y - 40, dt, 140);
        return;
      }
      // 합류 쪽: 가운데 기준으로 공간이 있는 쪽 (듀얼 폭이 화면 밖으로 나가지 않게)
      const r = L.playerXRange(true);
      if (!c.side || p.x + c.side * L.DUAL_OFFSET < r.min || p.x + c.side * L.DUAL_OFFSET > r.max) {
        c.side = p.x < W / 2 ? 1 : -1;
        if (p.x + c.side * L.DUAL_OFFSET < r.min) c.side = 1;
        else if (p.x + c.side * L.DUAL_OFFSET > r.max) c.side = -1;
      }
      const tx = p.x + c.side * L.DUAL_OFFSET * 2;
      const ty = PLAYER_Y;
      const d = this.moveToward(c, tx, ty, dt, 190 + c.t * 120);
      if ((d < 3 && c.t > 0.45) || c.t > FREED_TIMEOUT) {
        this.dock(c);
      }
    }

    /** 부드럽게(지수 감속 + 최소 속도) 목표로 이동. 남은 거리 반환 */
    moveToward(c, tx, ty, dt, minSpeed) {
      const dx = tx - c.x;
      const dy = ty - c.y;
      const d = Math.hypot(dx, dy);
      if (d < 0.001) return 0;
      const step = Math.min(d, Math.max(d * Math.min(1, dt * 4.5), minSpeed * dt));
      c.x += (dx / d) * step;
      c.y += (dy / d) * step;
      return d - step;
    }

    dock(c) {
      const g = this.g;
      this.captive = null;
      this.stats.docked++;
      g.joinDual(c.side || 1);
    }

    // ───────────────────────── 구출 급강하 ─────────────────────────

    updateRescueDives(dt) {
      const g = this.g;
      for (const e of g.enemies) {
        if (e.dead || !e.holding) continue;
        if (e.state === 'formation') {
          if (e.rescue) {
            // 급강하를 마치고 돌아옴 → 놓침. 잠시 후 다시 시도
            e.rescue = false;
            e.rescueTimer = RESCUE_RETRY_DELAY;
          }
          if (g.levelClearing || g.gameOverTimer > 0 || !g.player.alive) continue;
          if (g.bosses && g.bosses.blocksRescueDive()) continue;
          e.rescueTimer -= dt;
          if (e.rescueTimer <= 0) this.launchRescueDive(e);
        }
      }
    }

    launchRescueDive(e) {
      const g = this.g;
      e.rescue = true;
      e.rescueTimer = RESCUE_RETRY_DELAY;
      g.launchDive(e, false);
      g.audio.play('rescueAlert');
      g.emit('announce', '구출 기회! 급강하하는 웹 캐리어를 격추하세요.');
    }

    /** 캐리어 격추 시 호출 (game.destroyEnemy). 잡힌 기체 처리와 빔 해제를 담당 */
    onEnemyDestroyed(e) {
      if (e.type !== 'captor') return;
      if (this.beam && this.beam.ownerId === e.id) {
        this.beam = null;
        this.exposure = 0;
      }
      const c = this.captive;
      if (c && c.holderId === e.id) {
        // 급강하 중(또는 복귀 중)이며 구출 표시가 켜져 있던 경우만 '구출'
        const signaled = !!e.rescue && (e.state === 'diving' || e.state === 'returning');
        this.freeCaptive(e, signaled);
      }
    }

    // ───────────────────────── 그리기 ─────────────────────────

    drawBeam(ctx) {
      const b = this.beam;
      if (!b) return;
      const g = this.g;
      const reduced = g.reducedMotion;
      const len = PLAYER_Y + 26 - b.y;
      if (len <= 0) return;
      const full = L.beamHalfWidth(len, 1, b.spread);
      const m = L.BEAM_MIN_HALF;
      ctx.save();
      if (b.phase === 'telegraph') {
        // 경고: 최종 부채꼴의 윤곽을 점선으로. 깜박임 대신(모션 감소) 일정한 굵기·밝기를 유지
        const pulse = reduced ? 0.8 : 0.55 + 0.35 * Math.sin(b.t * 9);
        const prog = Math.min(1, b.t / (b.telegraph !== undefined ? b.telegraph : b.tm.telegraph));
        ctx.globalAlpha = 0.07 + 0.1 * prog;
        ctx.fillStyle = WARN_COLOR;
        ctx.beginPath();
        ctx.moveTo(b.x - m, b.y);
        ctx.lineTo(b.x + m, b.y);
        ctx.lineTo(b.x + full, b.y + len);
        ctx.lineTo(b.x - full, b.y + len);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = pulse;
        ctx.strokeStyle = WARN_COLOR;
        ctx.lineWidth = 2;
        ctx.setLineDash([10, 8]);
        ctx.beginPath();
        ctx.moveTo(b.x - m, b.y);
        ctx.lineTo(b.x - full, b.y + len);
        ctx.moveTo(b.x + m, b.y);
        ctx.lineTo(b.x + full, b.y + len);
        ctx.stroke();
        ctx.setLineDash([]);
        // 바닥 쪽 경고 막대 + 문구 (색에만 의존하지 않도록 글자도 표시)
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = WARN_COLOR;
        ctx.fillRect(b.x - full, b.y + len - 3, full * 2, 3);
        ctx.font = '800 12px system-ui, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = '#fff2c2';
        ctx.fillText('⚠ 네온 웹 — 벗어나세요', L.clamp(b.x, 90, W - 90), b.y + len - 8);
        ctx.restore();
        return;
      }
      // 열린 빔: 퍼지는 보라색 부채꼴 + 거미줄 무늬
      const o = b.open;
      const half = L.beamHalfWidth(len, o, b.spread);
      const top = m * o;
      ctx.globalCompositeOperation = 'lighter';
      const grad = ctx.createLinearGradient(0, b.y, 0, b.y + len);
      grad.addColorStop(0, 'rgba(210,150,255,0.65)');
      grad.addColorStop(1, 'rgba(180,76,255,0.2)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(b.x - top, b.y);
      ctx.lineTo(b.x + top, b.y);
      ctx.lineTo(b.x + half, b.y + len);
      ctx.lineTo(b.x - half, b.y + len);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(240,215,255,0.9)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(b.x - top, b.y);
      ctx.lineTo(b.x - half, b.y + len);
      ctx.moveTo(b.x + top, b.y);
      ctx.lineTo(b.x + half, b.y + len);
      ctx.stroke();
      // 방사선
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(230,194,255,0.5)';
      ctx.beginPath();
      for (let i = -2; i <= 2; i++) {
        ctx.moveTo(b.x + (i * top) / 2.5, b.y);
        ctx.lineTo(b.x + (i * half) / 2.5, b.y + len);
      }
      ctx.stroke();
      // 가로 거미줄 호 (모션 감소 시 고정)
      const scroll = reduced ? 0.5 : (g.time * 0.9) % 1;
      ctx.beginPath();
      for (let i = 0; i < 7; i++) {
        const k = (i + scroll) / 7;
        const y = b.y + len * k;
        const hw = L.beamHalfWidth(y - b.y, o, b.spread);
        ctx.moveTo(b.x - hw, y);
        ctx.quadraticCurveTo(b.x, y + 7 + k * 6, b.x + hw, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    drawExposure(ctx) {
      const g = this.g;
      if (this.exposure <= 0.02 || !this.beam || !g.player.alive) return;
      const need = this.beam.tm.exposure;
      const k = L.clamp(this.exposure / need, 0, 1);
      ctx.save();
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(180,76,255,0.25)';
      ctx.beginPath();
      ctx.arc(g.player.x, PLAYER_Y, 26, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = k > 0.66 ? '#ff3cac' : '#e6c2ff';
      ctx.beginPath();
      ctx.arc(g.player.x, PLAYER_Y, 26, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k);
      ctx.stroke();
      ctx.restore();
    }

    drawCaptive(ctx) {
      const c = this.captive;
      if (!c) return;
      const g = this.g;
      const spr = g.sprites && g.sprites.captive;
      ctx.save();
      if (c.phase === 'freed') {
        // 풀려난 기체: 청록 잔광을 끌며 합류
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.35;
        ctx.fillStyle = '#3cf0ff';
        ctx.fillRect(c.x - 2, c.y + 10, 4, 14);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        g.drawSprite(ctx, g.sprites && g.sprites.player, c.x, c.y, 0);
        ctx.restore();
        return;
      }
      const spin = c.phase === 'pulled' && !g.reducedMotion ? c.angle : 0;
      const scale = c.phase === 'held' ? 0.82 : 1;
      ctx.translate(c.x, c.y);
      ctx.scale(scale, scale);
      if (spin) ctx.rotate(spin);
      if (spr && spr.canvas) ctx.drawImage(spr.canvas, -spr.w / 2, -spr.h / 2, spr.w, spr.h);
      else {
        ctx.fillStyle = '#ff5a6e';
        ctx.fillRect(-8, -8, 16, 16);
      }
      ctx.restore();
      // 거미줄 고리 (갇혀 있음을 표시, 총알로는 파괴되지 않음)
      ctx.save();
      ctx.strokeStyle = 'rgba(230,194,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(c.x, c.y, 17, 15, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(c.x - 17, c.y);
      ctx.lineTo(c.x + 17, c.y);
      ctx.moveTo(c.x, c.y - 15);
      ctx.lineTo(c.x, c.y + 15);
      ctx.stroke();
      ctx.restore();
    }

    /** 구출 급강하 중인 캐리어 표시: 노란 고리 + 문구 */
    drawRescueSignals(ctx) {
      const g = this.g;
      for (const e of g.enemies) {
        if (e.dead || !e.holding || !e.rescue) continue;
        if (e.state !== 'diving' && e.state !== 'returning') continue;
        const pulse = g.reducedMotion ? 1 : 0.6 + 0.4 * Math.sin(g.time * 10);
        ctx.save();
        ctx.globalAlpha = 0.9 * pulse;
        ctx.strokeStyle = WARN_COLOR;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(e.x, e.y, 24, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.font = '800 12px system-ui, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = WARN_COLOR;
        const ty = e.y < 80 ? e.y + 38 : e.y - 40;
        ctx.fillText('구출 기회!', L.clamp(e.x, 40, W - 40), ty);
        ctx.restore();
      }
    }

    /** HUD 한 줄 안내 (잡힌 기체가 있을 때) — 하단 중앙 */
    drawHud(ctx, k) {
      const c = this.captive;
      if (!c) return;
      const g = this.g;
      let text;
      if (c.phase === 'freed') text = '기체 합류 중…';
      else if (this.holder() && this.holder().rescue) text = '지금 캐리어를 격추하세요!';
      else text = '기체 포획됨 · 웹 캐리어를 격추해 되찾으세요';
      ctx.save();
      ctx.font = `700 ${12 * k}px system-ui, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const w = ctx.measureText(text).width + 22;
      const h = 22 * k;
      const x = W / 2 - w / 2;
      const y = H - 12 - h - 30;
      ctx.fillStyle = 'rgba(8, 12, 34, 0.72)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(180,76,255,0.7)';
      ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = '#e6c2ff';
      ctx.fillText(text, W / 2, y + h / 2);
      ctx.restore();
    }
  }

  return { CaptureSystem, HOVER_Y, RESCUE_BONUS, RESCUE_FIRST_DELAY, RESCUE_RETRY_DELAY, FREED_TIMEOUT };
});
