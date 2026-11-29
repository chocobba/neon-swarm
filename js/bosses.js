/*
 * NEON SWARM — 보스 시스템
 *
 * 5의 배수 스테이지는 일반 편대 없이 보스 전용입니다. 보스는 일반 적(enemies)이 아니라 이 모듈이 소유하는
 * 별도 개체이며, 종류마다 엔진 동작이 다릅니다.
 *
 *  · 웹 퀸 (5·20·35…)     약점이 열리는 시간(window)에만 피해 · 느린 부채꼴 탄 · 네온 웹 포획 부채꼴(+ 호위 캐리어 1기)
 *  · 아이언 맨티스 (10·25…) 좌우 터렛(각자 체력) 파괴 → 코어 노출 · 조준 레이저(경고 → 고정 → 발사)
 *  · 네온 하이브 (15·30…)  제한된 미니언 편대 · 회전 탄막 / 파도 탄막 · 체력 50% 이하에서 2단계(반대 회전·더 빠른 파도)
 *
 * 공통 규칙: 등장 연출(무적·공격 없음) → 전투 → 격파 연출 → 격파 처리(점수·남은 탄/미니언/호위기 정리)는 정확히 한 번.
 * 회차(tier)가 올라가도 체력은 선형(+25%)·탄 수/미니언 수는 상한 안에서만 늘어납니다 (logic.bossConfig).
 */
(function (root, factory) {
  'use strict';
  const isNode = typeof module === 'object' && module.exports;
  const api = factory(isNode ? require('./logic.js') : root.NeonLogic);
  if (isNode) module.exports = api;
  else root.NeonBosses = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (L) {
  'use strict';

  const W = L.WIDTH;
  const H = L.HEIGHT;
  const PLAYER_Y = L.PLAYER_Y;

  const BASE_Y = 146;
  const INTRO_TIME = 2.6;
  const DYING_TIME = 1.7;
  const HIT_SCORE = 15;
  const MAX_ENEMY_BULLETS_TOTAL = 80;
  const FONT_UI = 'system-ui, -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", "Segoe UI", sans-serif';

  const clamp = L.clamp;

  function box(x, y, w, h) {
    return { x, y, w, h };
  }

  class BossSystem {
    constructor(game) {
      this.g = game;
      this.stats = { spawned: 0, defeated: 0, bullets: 0, minions: 0, deflects: 0 };
      this.reset();
    }

    reset() {
      this.boss = null;
      this.cleared = false; // 이번 스테이지의 보스가 격파 처리까지 끝났는가
      this.laser = null; // 맨티스 레이저 (동시에 최대 1개)
    }

    get active() {
      return !!this.boss && this.boss.state !== 'dead';
    }

    onLevelBegin(level) {
      this.reset();
      const cfg = L.bossConfig(level);
      if (!cfg) return;
      const mk = {
        webQueen: () => this.makeQueen(cfg),
        ironMantis: () => this.makeMantis(cfg),
        neonHive: () => this.makeHive(cfg),
      }[cfg.type];
      this.boss = mk();
      this.stats.spawned++;
    }

    base(cfg, extra) {
      return Object.assign(
        {
          type: cfg.type,
          cfg,
          name: cfg.name,
          state: 'intro',
          t: 0,
          x: W / 2,
          y: -90,
          flash: 0,
          mode: 'strafe',
          modeT: 0,
          step: 0,
          fireT: 0,
          volley: 0,
          capsuleMarks: [0.66, 0.33],
          defeatedHandled: false,
          explodeT: 0,
        },
        extra
      );
    }

    // ───────────────────────── 생성 ─────────────────────────

    makeQueen(cfg) {
      return this.base(cfg, {
        hp: cfg.hp,
        maxHp: cfg.hp,
        open: false,
        plan: cfg.extraPattern
          ? ['spread', 'exposed', 'web', 'exposed', 'rain', 'cross', 'exposed']
          : ['spread', 'exposed', 'web', 'exposed', 'rain', 'exposed'],
        w: cfg.w,
        h: cfg.h,
        beamStarted: false,
        sway: 0,
        rate: 0.6,
      });
    }

    makeMantis(cfg) {
      const th = cfg.turretHp;
      return this.base(cfg, {
        hp: th * 2 + cfg.coreHp,
        maxHp: th * 2 + cfg.coreHp,
        turrets: [
          { side: -1, hp: th, maxHp: th, alive: true, flash: 0, fireT: 1.6 },
          { side: 1, hp: th, maxHp: th, alive: true, flash: 0, fireT: 2.8 },
        ],
        core: { hp: cfg.coreHp, maxHp: cfg.coreHp, flash: 0 },
        laserT: 2.6,
        laserSide: 0,
        ringT: 3.5,
        coreAnnounced: false,
      });
    }

    makeHive(cfg) {
      return this.base(cfg, {
        hp: cfg.hp,
        maxHp: cfg.hp,
        phase: 1,
        transitionT: 0,
        spin: 0,
        plan: ['spiral', 'wave', 'minions', 'spiral', 'wave', 'minions'],
        minionT: 0,
        minionsLeft: 0,
        cells: [0, 1, 2, 3],
        rowT: 0,
        rows: 0,
        gap: 0,
      });
    }

    // ───────────────────────── 질의 ─────────────────────────

    /** 포획 시도(웹 퀸 부채꼴·캐리어)를 막아야 하는 시점인가 — 등장/격파 연출 중 */
    blocksCapture() {
      return !!this.boss && this.boss.state !== 'fight';
    }

    blocksRescueDive() {
      return !!this.boss && (this.boss.state === 'intro' || this.boss.state === 'dying');
    }

    hpFraction() {
      const b = this.boss;
      if (!b) return 0;
      return clamp(this.totalHp(b) / b.maxHp, 0, 1);
    }

    totalHp(b) {
      if (b.type === 'ironMantis') return b.turrets.reduce((s, t) => s + Math.max(0, t.hp), 0) + Math.max(0, b.core.hp);
      return Math.max(0, b.hp);
    }

    // ───────────────────────── 갱신 ─────────────────────────

    update(dt) {
      const b = this.boss;
      if (!b || b.state === 'dead') return;
      const g = this.g;
      b.t += dt;
      b.flash = Math.max(0, b.flash - dt);
      if (b.type === 'ironMantis') {
        for (const t of b.turrets) t.flash = Math.max(0, t.flash - dt);
        b.core.flash = Math.max(0, b.core.flash - dt);
      }
      if (b.state === 'intro') {
        const k = clamp(b.t / INTRO_TIME, 0, 1);
        const e = 1 - Math.pow(1 - k, 3);
        b.y = -90 + (BASE_Y + 90) * e;
        b.x = W / 2;
        if (b.t >= INTRO_TIME) {
          b.state = 'fight';
          b.t = 0;
          b.modeT = 0;
          b.mode = 'strafe';
          g.emit('announce', `${b.name} 전투 시작! 체력 막대가 화면 위쪽에 표시됩니다.`);
        }
        return;
      }
      if (b.state === 'dying') {
        this.updateDying(b, dt);
        return;
      }
      // 전투 중이 아닌데 플레이어가 없는 동안(재투입 대기)에도 보스는 계속 움직이되 새 공격은 이어서 진행
      if (b.type === 'webQueen') this.updateQueen(b, dt);
      else if (b.type === 'ironMantis') this.updateMantis(b, dt);
      else this.updateHive(b, dt);
      if (this.laser) this.updateLaser(dt);
    }

    // ── 공통 도구 ──

    bossBulletCount() {
      let n = 0;
      for (const bl of this.g.enemyBullets) if (bl.boss) n++;
      return n;
    }

    /** 보스 탄 한 발 (보스 탄 상한·전체 탄 상한을 모두 지킴). angle: 라디안(아래쪽 = π/2) */
    fire(x, y, angle, speed, kind, size) {
      const g = this.g;
      if (!g.player.alive && g.gameOverTimer > 0) return false;
      if (this.bossBulletCount() >= this.boss.cfg.maxBullets) return false;
      if (g.enemyBullets.length >= MAX_ENEMY_BULLETS_TOTAL) return false;
      const r = size || 5;
      g.enemyBullets.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        w: r * 2,
        h: r * 2,
        hw: r * 0.8,
        hh: r * 0.8,
        t: 0,
        boss: true,
        kind: kind || 'spread',
      });
      this.stats.bullets++;
      return true;
    }

    aimAngle(x, y) {
      const p = this.g.player;
      return Math.atan2(PLAYER_Y - y, p.x - x);
    }

    nextMode(b, list) {
      b.step = (b.step + 1) % list.length;
      return list[b.step];
    }

    setMode(b, mode) {
      b.mode = mode;
      b.modeT = 0;
      b.volley = 0;
      b.fireT = 0;
    }

    // ── 웹 퀸 ──────────────────────────────────────────────

    updateQueen(b, dt) {
      const g = this.g;
      const cfg = b.cfg;
      b.modeT += dt;
      // 좌우 이동: 약점이 열려 있거나 네온 웹을 펼치는 동안에는 천천히 멈춰 조준할 수 있게 함
      const hold = b.mode === 'exposed' || (b.mode === 'web' && !!g.capture.beam);
      b.rate += ((hold ? 0 : 0.6) - b.rate) * Math.min(1, dt * 4);
      b.sway += b.rate * dt;
      b.x = W / 2 + Math.sin(b.sway) * 125;
      b.y = BASE_Y + (g.reducedMotion ? 0 : Math.sin(b.t * 1.7) * 4);
      b.open = b.mode === 'exposed';
      const fs = cfg.fireScale;
      switch (b.mode) {
        case 'strafe':
          if (b.modeT >= 1.1) this.setMode(b, b.plan[b.step]);
          break;
        case 'spread':
        case 'cross': {
          // 0.7초 예고(입이 빛남) 후 3번의 부채꼴
          if (b.modeT < 0.7) break;
          b.fireT -= dt;
          if (b.fireT <= 0 && b.volley < 3) {
            b.fireT = 0.78 * fs;
            b.volley++;
            const aim = this.aimAngle(b.x, b.y + 20);
            const n = b.mode === 'cross' ? cfg.spreadCount + 2 : cfg.spreadCount;
            const arc = b.mode === 'cross' ? 1.9 : 1.35;
            for (const a of L.spreadAngles(n, arc, aim)) this.fire(b.x, b.y + 24, a, cfg.bulletSpeed * 0.9, 'spread', 5);
            g.audio.play('enemyShoot');
          }
          if (b.volley >= 3 && b.fireT <= 0.2) this.endAttack(b);
          break;
        }
        case 'web': {
          if (!b.beamStarted) {
            // 포획 조건이 안 되면(예비 기체 없음·듀얼·이미 포획 중) 다른 공격으로 대체
            if (!g.capture.eligible()) {
              this.setMode(b, 'rain');
              break;
            }
            b.beamStarted = true;
            const tm = Object.assign({}, L.captureTiming(Math.max(6, g.level)), { telegraph: 2.2 });
            g.capture.startBeam({ ownerId: 0, kind: 'queen', x: b.x, y: b.y + 26, spread: 0.13, timing: tm });
            if (g.capture.beam) g.capture.beam.hold = 2.3;
            break;
          }
          const bm = g.capture.beam;
          if (bm && bm.kind === 'queen') {
            bm.x = b.x;
            bm.y = b.y + 26;
          } else if (b.modeT > 0.3) {
            b.beamStarted = false;
            this.endAttack(b);
          }
          break;
        }
        case 'rain': {
          if (b.modeT < 0.8) break;
          b.fireT -= dt;
          if (b.fireT <= 0 && b.volley < 3) {
            b.fireT = 0.95 * fs;
            const p = g.player;
            // 통로(2칸)는 플레이어 근처에서 시작해 한 칸씩 옆으로 이동 → 항상 통과 가능
            const gap = clamp(Math.round(((p.x - 30) / (W - 60)) * 7) + b.volley - 1, 0, 6);
            for (const x of L.waveRowXs(9, gap, 2)) this.fire(x, b.y + 30 + Math.sin(x) * 6, Math.PI / 2, cfg.bulletSpeed * 0.8, 'wave', 4);
            b.volley++;
            g.audio.play('enemyShoot');
          }
          if (b.volley >= 3 && b.fireT <= 0.1) this.endAttack(b);
          break;
        }
        case 'exposed':
          if (b.modeT >= cfg.weakWindow * (1 - 0.05 * (cfg.tier - 1))) this.endAttack(b);
          break;
        default:
          this.setMode(b, 'strafe');
      }
    }

    endAttack(b) {
      const list = b.plan;
      const m = this.nextMode(b, list);
      // 다음 공격 전에 짧게 움직임 (exposed 이후엔 닫힘)
      this.setMode(b, m === undefined ? 'strafe' : m);
      if (b.mode === 'exposed') this.g.emit('announce', `${b.name}의 약점이 열렸습니다! 지금 공격하세요.`);
    }

    queenBody(b) {
      return box(b.x, b.y + 2, b.cfg.w * 0.88, b.cfg.h * 0.82);
    }

    /** 약점이 열리면 아래쪽 장갑이 벌어져, 약점 창에서 몸통 아랫면까지 이어진 세로 틈이 피격 영역이 됩니다. */
    queenWeak(b) {
      const body = this.queenBody(b);
      const top = b.y + 8 - b.cfg.weakH / 2;
      const bottom = body.y + body.h / 2 + 2;
      return box(b.x, (top + bottom) / 2, b.cfg.weakW, bottom - top);
    }

    // ── 아이언 맨티스 ──────────────────────────────────────

    mantisTurretPos(b, t) {
      return { x: b.x + t.side * 50, y: b.y + 4 };
    }

    updateMantis(b, dt) {
      const g = this.g;
      const cfg = b.cfg;
      const coreOpen = b.turrets.every((t) => !t.alive);
      const amp = coreOpen ? 130 : 85;
      b.x = W / 2 + Math.sin(b.t * (coreOpen ? 0.7 : 0.45)) * amp;
      b.y = BASE_Y;
      const fs = cfg.fireScale * (coreOpen ? 0.82 : 1);
      // 터렛 사격: 조준된 2연발 (살아 있는 터렛만)
      for (const t of b.turrets) {
        if (!t.alive) continue;
        t.fireT -= dt;
        if (t.fireT <= 0) {
          t.fireT = 2.6 * fs + g.rng() * 0.6;
          const pos = this.mantisTurretPos(b, t);
          const a = this.aimAngle(pos.x, pos.y + 14);
          this.fire(pos.x, pos.y + 16, a - 0.09, cfg.bulletSpeed, 'needle', 4);
          this.fire(pos.x, pos.y + 16, a + 0.09, cfg.bulletSpeed, 'needle', 4);
          g.audio.play('enemyShoot');
        }
      }
      // 조준 레이저: 동시에 1개. 터렛이 살아 있으면 번갈아, 모두 부서지면 코어에서
      b.laserT -= dt;
      if (b.laserT <= 0 && !this.laser) {
        const alive = b.turrets.filter((t) => t.alive);
        let src;
        if (alive.length) {
          b.laserSide = (b.laserSide + 1) % alive.length;
          const t = alive[b.laserSide];
          src = this.mantisTurretPos(b, t);
          src.y += 16;
        } else {
          src = { x: b.x, y: b.y + 22 };
        }
        this.startLaser(src.x, src.y, cfg);
        b.laserT = (alive.length ? 3.9 : 3.0) * fs;
      }
      // 코어가 열린 뒤: 느린 원형 탄(링)과 부채꼴
      if (coreOpen) {
        if (!b.coreAnnounced) {
          b.coreAnnounced = true;
          g.emit('announce', '터렛 파괴! 코어가 노출되었습니다. 코어를 공격하세요.');
          g.audio.play('bossPhase');
          g.addFloater(b.x, b.y + 40, '코어 노출!', '#3cf0ff');
        }
        b.ringT -= dt;
        if (b.ringT <= 0) {
          b.ringT = 4.2 * fs;
          const n = Math.min(12, 8 + cfg.tier * 2);
          for (const a of L.ringAngles(n, g.rng() * 0.5)) {
            if (Math.sin(a) < -0.2) continue; // 위쪽으로 가는 탄은 생략 (통로 보장 + 탄 수 절약)
            this.fire(b.x, b.y + 22, a, cfg.bulletSpeed * 0.8, 'ring', 5);
          }
          g.audio.play('enemyShoot');
        }
      }
    }

    startLaser(sx, sy, cfg) {
      if (this.laser) return false;
      const g = this.g;
      this.laser = {
        sx,
        sy,
        angle: this.aimAngle(sx, sy),
        phase: 'aim',
        t: 0,
        width: cfg.tier >= 2 ? 14 : 12,
        hit: false,
        aimT: 1.05,
        lockT: 0.5,
        fireT: 0.42,
      };
      g.audio.play('beamCharge');
      g.emit('announce', '레이저 경고! 붉은 선이 고정되면 옆으로 피하세요.');
      return true;
    }

    updateLaser(dt) {
      const L_ = this.laser;
      const g = this.g;
      L_.t += dt;
      const maxTilt = 0.62; // 수직 기준 ±35° 이내
      if (L_.phase === 'aim') {
        const want = clamp(this.aimAngle(L_.sx, L_.sy), Math.PI / 2 - maxTilt, Math.PI / 2 + maxTilt);
        L_.angle += (want - L_.angle) * Math.min(1, dt * 3.2);
        if (L_.t >= L_.aimT) {
          L_.phase = 'lock';
          L_.t = 0;
        }
      } else if (L_.phase === 'lock') {
        if (L_.t >= L_.lockT) {
          L_.phase = 'fire';
          L_.t = 0;
          g.audio.play('beamFire');
          g.addShake(3);
        }
      } else if (L_.phase === 'fire') {
        if (!L_.hit && g.player.alive && g.player.invuln <= 0) {
          const ex = L_.sx + Math.cos(L_.angle) * 900;
          const ey = L_.sy + Math.sin(L_.angle) * 900;
          for (const part of g.playerParts()) {
            const d = L.distPointSegment(part.x, PLAYER_Y + 2, L_.sx, L_.sy, ex, ey);
            if (d <= L_.width / 2 + 8) {
              L_.hit = true;
              g.damagePlayer(part.side);
              break;
            }
          }
        }
        if (L_.t >= L_.fireT) this.laser = null;
      }
    }

    mantisBodyBox(b) {
      return box(b.x, b.y + 2, b.cfg.w * 0.7, 34);
    }

    mantisCoreBox(b) {
      return box(b.x, b.y + 4, b.cfg.coreW, b.cfg.coreH);
    }

    mantisTurretBox(b, t) {
      const p = this.mantisTurretPos(b, t);
      return box(p.x, p.y, b.cfg.turretW, b.cfg.turretH);
    }

    // ── 네온 하이브 ────────────────────────────────────────

    updateHive(b, dt) {
      const g = this.g;
      const cfg = b.cfg;
      const p2 = b.phase === 2;
      b.spin += dt * (p2 ? 1.9 : 1.2);
      b.x = W / 2 + Math.sin(b.t * (p2 ? 0.75 : 0.5)) * (p2 ? 125 : 105);
      b.y = BASE_Y + (g.reducedMotion ? 0 : Math.sin(b.t * 1.3) * 5);
      // 2단계 진입
      if (!p2 && b.hp <= b.maxHp * cfg.phase2At && b.state === 'fight') {
        b.phase = 2;
        b.transitionT = 1.6;
        b.mode = 'transition';
        b.modeT = 0;
        this.clearBossBullets();
        g.audio.play('bossPhase');
        g.cue('bossWarn');
        g.addShake(8);
        g.explode(b.x, b.y, '#ff3cac', 30);
        g.emit('announce', '네온 하이브 2단계! 탄막이 반대로 회전하고 미니언이 늘어납니다.');
        b.plan = ['spiral', 'wave', 'minions', 'wave', 'spiral', 'minions'];
        b.step = -1;
        return;
      }
      b.modeT += dt;
      if (b.mode === 'transition') {
        b.transitionT -= dt;
        if (b.transitionT <= 0) this.setMode(b, 'strafe');
        return;
      }
      const fs = cfg.fireScale * (p2 ? 0.8 : 1);
      switch (b.mode) {
        case 'strafe':
          if (b.modeT >= (p2 ? 0.7 : 1.2)) {
            this.setMode(b, this.nextMode(b, b.plan));
            if (b.mode === 'minions') {
              b.minionsLeft = Math.min(cfg.maxMinions, (p2 ? 4 : 3) + (cfg.tier >= 3 ? 1 : 0));
              b.minionT = 0.2;
            }
            if (b.mode === 'wave') {
              b.rows = p2 ? 4 : 3;
              b.rowT = 0.5;
              b.gap = g.rng() < 0.5 ? 0 : 5;
            }
          }
          break;
        case 'spiral': {
          // 회전 탄막: 1단계 2갈래, 2단계 4갈래(두 쌍이 반대 방향으로 회전)
          b.fireT -= dt;
          if (b.fireT <= 0) {
            b.fireT = 0.26 * fs;
            const arms = p2 ? 4 : 2;
            for (let i = 0; i < arms; i++) {
              const dir = p2 && i % 2 ? -1 : 1;
              const a = b.spin * dir + (Math.PI * 2 * i) / arms;
              if (Math.sin(a) < -0.35) continue; // 위쪽(화면 밖)으로 가는 탄 생략
              this.fire(b.x, b.y + 6, a, cfg.bulletSpeed * 0.78, 'spiral', 4.5);
            }
          }
          if (b.modeT >= (p2 ? 3.0 : 3.2)) this.setMode(b, 'strafe');
          break;
        }
        case 'wave': {
          b.rowT -= dt;
          if (b.rowT <= 0 && b.rows > 0) {
            b.rowT = 0.85 * fs;
            b.rows--;
            // 파도 통로는 한 줄마다 3칸씩 이동 (좌→우 또는 우→좌)
            const gap = clamp(b.gap, 0, 7);
            const dirn = b.gap < 3 ? 1 : -1;
            b.gap = clamp(b.gap + dirn * 2, 0, 7);
            for (const x of L.waveRowXs(10, gap, 2)) this.fire(x, b.y + 34 + Math.sin(x * 0.05) * 10, Math.PI / 2, cfg.bulletSpeed * 0.82, 'wave', 4);
            g.audio.play('enemyShoot');
          }
          if (b.rows <= 0 && b.rowT <= -0.4) this.setMode(b, 'strafe');
          break;
        }
        case 'minions': {
          b.minionT -= dt;
          if (b.minionT <= 0 && b.minionsLeft > 0) {
            b.minionT = p2 ? 0.45 : 0.6;
            if (this.minionCount() < cfg.maxMinions) {
              this.spawnMinion(b, b.minionsLeft % 2 ? -1 : 1);
              b.minionsLeft--;
            } else {
              b.minionT = 0.4; // 자리가 날 때까지 대기 (상한 유지)
            }
          }
          if (b.minionsLeft <= 0 && b.modeT > 1.2) this.setMode(b, 'strafe');
          break;
        }
        default:
          this.setMode(b, 'strafe');
      }
    }

    minionCount() {
      return this.g.enemies.reduce((n, e) => n + (e.minion && !e.dead ? 1 : 0), 0);
    }

    /** 하이브가 내보내는 미니언: 편대로 돌아가지 않는 일회성 급강하 드론 (경로가 끝나면 사라짐) */
    spawnMinion(b, side) {
      const g = this.g;
      if (b.state !== 'fight') return null; // 격파 후·등장 중에는 절대 생성하지 않음
      const sx = b.x + side * 34;
      const sy = b.y + 16;
      const e = g.makeEnemy({ type: 'drone', row: 0, col: 0, hp: 1, slotX: sx, slotY: sy, group: 0, order: 0 });
      e.minion = true;
      e.ephemeral = true;
      e.delay = 0;
      e.x = sx;
      e.y = sy;
      const tx = clamp(g.player.x + (g.rng() - 0.5) * 140, 40, W - 40);
      const dur = 2.6;
      e.state = 'diving';
      g.startPath(e, [
        {
          p0: { x: sx, y: sy },
          p1: { x: sx + side * 90, y: sy + 120 },
          p2: { x: tx - side * 40, y: H * 0.55 },
          p3: { x: tx, y: PLAYER_Y - 50 },
          dur,
          attack: true,
        },
        { p0: { x: tx, y: PLAYER_Y - 50 }, p1: { x: tx, y: PLAYER_Y + 40 }, p2: { x: tx, y: H + 20 }, p3: { x: tx, y: H + 50 }, dur: 0.7 },
      ]);
      g.enemies.push(e);
      this.stats.minions++;
      return e;
    }

    hiveBox(b) {
      return box(b.x, b.y, b.cfg.w * 0.72, b.cfg.h * 0.82);
    }

    hiveCells(b) {
      const n = b.phase === 2 ? 4 : 3;
      const out = [];
      for (let i = 0; i < n; i++) {
        const a = b.spin * 0.8 + (Math.PI * 2 * i) / n;
        out.push({ x: b.x + Math.cos(a) * 50, y: b.y + Math.sin(a) * 44, w: 14, h: 14 });
      }
      return out;
    }

    // ───────────────────────── 피격 ─────────────────────────

    /**
     * 플레이어 탄 b({x,y,w,h})가 보스에 맞는지 처리. 맞았거나 튕겨 나갔으면(탄이 소모되면) true.
     * 약점 규칙: 웹 퀸=약점 창이 열렸을 때만, 맨티스=터렛 → (모두 파괴 후) 코어, 하이브=항상(2단계 전환 중 제외).
     */
    hitTest(bullet) {
      const b = this.boss;
      if (!b || b.state !== 'fight') return false;
      if (b.type === 'webQueen') {
        if (b.open && L.overlaps(bullet, this.queenWeak(b))) return this.damage(b, 1, bullet);
        if (L.overlaps(bullet, this.queenBody(b))) return this.deflect(b, bullet);
        return false;
      }
      if (b.type === 'ironMantis') {
        for (const t of b.turrets) {
          if (t.alive && L.overlaps(bullet, this.mantisTurretBox(b, t))) return this.damageTurret(b, t, bullet);
        }
        const coreOpen = b.turrets.every((t) => !t.alive);
        if (L.overlaps(bullet, this.mantisCoreBox(b))) return coreOpen ? this.damageCore(b, bullet) : this.deflect(b, bullet);
        if (L.overlaps(bullet, this.mantisBodyBox(b))) return this.deflect(b, bullet);
        return false;
      }
      // 하이브
      for (const c of this.hiveCells(b)) if (L.overlaps(bullet, c)) return this.deflect(b, bullet, c);
      if (L.overlaps(bullet, this.hiveBox(b))) {
        if (b.mode === 'transition') return this.deflect(b, bullet);
        return this.damage(b, 1, bullet);
      }
      return false;
    }

    deflect(b, bullet, at) {
      const g = this.g;
      this.stats.deflects++;
      g.audio.play('deflect');
      g.sparks(at ? at.x : bullet.x, at ? at.y + 8 : bullet.y - 4, '#ffffff', 4);
      return true;
    }

    damage(b, n, bullet) {
      const g = this.g;
      b.hp -= n;
      b.flash = 0.1;
      g.stats.hits++;
      g.addScore(HIT_SCORE);
      g.audio.play('bossHit');
      g.sparks(bullet.x, bullet.y - 4, '#ffd23c', 6);
      this.checkCapsule(b);
      if (b.hp <= 0) this.beginDying(b);
      return true;
    }

    damageTurret(b, t, bullet) {
      const g = this.g;
      t.hp -= 1;
      t.flash = 0.1;
      g.stats.hits++;
      g.addScore(HIT_SCORE);
      g.audio.play('bossHit');
      g.sparks(bullet.x, bullet.y - 4, '#ffd23c', 6);
      if (t.hp <= 0) {
        t.alive = false;
        const p = this.mantisTurretPos(b, t);
        g.explode(p.x, p.y, '#ff7a3c', 26);
        g.audio.play('bigExplode');
        g.addShake(5);
        g.addScore(500);
        if (this.laser && !b.turrets.every((x) => !x.alive)) this.laser = null; // 파괴된 터렛의 레이저는 즉시 소멸
      }
      this.checkCapsule(b);
      return true;
    }

    damageCore(b, bullet) {
      const g = this.g;
      b.core.hp -= 1;
      b.core.flash = 0.1;
      g.stats.hits++;
      g.addScore(HIT_SCORE);
      g.audio.play('bossHit');
      g.sparks(bullet.x, bullet.y - 4, '#3cf0ff', 6);
      this.checkCapsule(b);
      if (b.core.hp <= 0) this.beginDying(b);
      return true;
    }

    /** 체력 66%·33%를 지날 때 ×2 캡슐을 한 번씩 떨어뜨림 (이미 캡슐이 있으면 건너뜀) */
    checkCapsule(b) {
      const g = this.g;
      const f = this.totalHp(b) / b.maxHp;
      while (b.capsuleMarks.length && f <= b.capsuleMarks[0]) {
        b.capsuleMarks.shift();
        if (!g.capsule && b.state === 'fight') g.capsule = { x: clamp(b.x, 40, W - 40), y: b.y + 30, vy: 85, t: 0 };
      }
    }

    clearBossBullets() {
      const g = this.g;
      g.enemyBullets = g.enemyBullets.filter((bl) => !bl.boss);
    }

    // ───────────────────────── 격파 ─────────────────────────

    beginDying(b) {
      if (b.state === 'dying' || b.state === 'dead') return;
      const g = this.g;
      b.state = 'dying';
      b.t = 0;
      b.explodeT = 0;
      b.hp = 0;
      this.laser = null;
      g.capture.cancelBeam();
      this.clearBossBullets();
      // 남은 미니언·호위 캐리어 정리 (이후 새로 생성되지 않음: spawnMinion 은 fight 상태에서만 동작)
      for (const e of g.enemies.slice()) g.destroyEnemy(e, false, { noDrop: true, quiet: true });
      g.enemies = g.enemies.filter((e) => !e.dead);
      g.enemyBullets = [];
      g.audio.play('bossDown');
      g.addShake(12);
      g.emit('announce', `${b.name} 격파!`);
    }

    updateDying(b, dt) {
      const g = this.g;
      b.explodeT -= dt;
      if (b.explodeT <= 0) {
        b.explodeT = 0.14;
        g.explode(b.x + (g.rng() - 0.5) * b.cfg.w, b.y + (g.rng() - 0.5) * b.cfg.h, g.rng() < 0.5 ? '#ffd23c' : '#ff3cac', 12);
        g.addShake(5);
      }
      // 연출 중 새로 들어온 적/탄 방지
      this.clearBossBullets();
      if (b.t >= DYING_TIME) {
        b.state = 'dead';
        g.explode(b.x, b.y, '#ffffff', 50);
        if (!b.defeatedHandled) {
          b.defeatedHandled = true;
          this.cleared = true;
          this.stats.defeated++;
          g.onBossDefeated(b);
        }
      }
    }

    // ───────────────────────── 호위 캐리어 (포획 시 구출 경로) ─────────────────────────

    /** 보스전에서 포획이 일어났을 때 잡힌 기체를 맡을 웹 캐리어 1기 (동시에 최대 1기) */
    spawnEscortCaptor(beam) {
      const g = this.g;
      const existing = g.enemies.find((e) => e.type === 'captor' && !e.dead);
      if (existing) return existing;
      const b = this.boss;
      const left = (b ? b.x : beam.x) > W / 2;
      const spec = {
        type: 'captor',
        row: 0,
        col: 0,
        hp: L.ENEMY_TYPES.captor.hp,
        slotX: left ? 70 : W - 70,
        slotY: 104,
        group: 0,
        order: 0,
      };
      const e = g.makeEnemy(spec);
      e.escort = true;
      e.delay = 0;
      e.x = beam.x;
      e.y = beam.y;
      e.state = 'capturing';
      e.cap = { phase: 'lift', t: 0 };
      g.enemies.push(e);
      return e;
    }

    // ───────────────────────── 그리기 ─────────────────────────

    draw(ctx) {
      const b = this.boss;
      if (!b || b.state === 'dead') return;
      const g = this.g;
      ctx.save();
      if (b.state === 'dying') {
        // 점멸하며 사라짐
        const fade = 1 - clamp((b.t - DYING_TIME * 0.55) / (DYING_TIME * 0.45), 0, 1);
        ctx.globalAlpha = fade;
      }
      if (b.type === 'webQueen') this.drawQueen(ctx, b);
      else if (b.type === 'ironMantis') this.drawMantis(ctx, b);
      else this.drawHive(ctx, b);
      ctx.restore();
      if (this.laser) this.drawLaser(ctx);
      void g;
    }

    spr(b, key, flashKey) {
      const S = this.g.sprites;
      if (!S) return null;
      if (b.flash > 0 && S.bossFlash && flashKey) return S.bossFlash[flashKey];
      return S[key];
    }

    drawQueen(ctx, b) {
      const g = this.g;
      const S = g.sprites;
      const frame = S && b.open ? S.queen[1] : S && S.queen[0];
      g.drawSprite(ctx, b.flash > 0 && S && S.bossFlash ? S.bossFlash.queen : frame, b.x, b.y, 0);
      if (b.mode === 'spread' || b.mode === 'cross' || b.mode === 'rain') {
        if (b.modeT < 0.8) this.drawCharge(ctx, b.x, b.y + 26, b.modeT / 0.8);
      }
      if (b.open) {
        const w = this.queenWeak(b);
        const pulse = g.reducedMotion ? 0.85 : 0.6 + 0.4 * Math.sin(g.time * 9);
        ctx.save();
        ctx.globalAlpha = pulse;
        ctx.strokeStyle = '#ffd23c';
        ctx.lineWidth = 2;
        ctx.strokeRect(w.x - w.w / 2 - 3, w.y - w.h / 2 - 3, w.w + 6, w.h + 6);
        ctx.globalAlpha = 1;
        ctx.font = `800 12px ${FONT_UI}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#ffd23c';
        ctx.fillText('약점!', b.x, b.y + b.cfg.h * 0.62 + 6);
        ctx.restore();
      }
    }

    drawCharge(ctx, x, y, k) {
      const g = this.g;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.35 + 0.5 * k;
      ctx.fillStyle = '#ffd9ef';
      ctx.beginPath();
      ctx.arc(x, y, 3 + 9 * k * (g.reducedMotion ? 0.8 : 1), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    drawMantis(ctx, b) {
      const g = this.g;
      const S = g.sprites;
      const coreOpen = b.turrets.every((t) => !t.alive);
      g.drawSprite(ctx, b.flash > 0 && S && S.bossFlash ? S.bossFlash.mantisBody : S && S.mantisBody, b.x, b.y, 0);
      // 코어 (방어막이 있으면 어둡게)
      const coreSpr = S && S.mantisCore ? (b.core.flash > 0 && S.bossFlash ? S.bossFlash.mantisCore : S.mantisCore[coreOpen ? 1 : 0]) : null;
      g.drawSprite(ctx, coreSpr, b.x, b.y + 4, 0);
      if (!coreOpen) {
        ctx.save();
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = '#8f9ac6';
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.arc(b.x, b.y + 4, 24, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      for (const t of b.turrets) {
        if (!t.alive) continue;
        const p = this.mantisTurretPos(b, t);
        const key = t.side < 0 ? 'mantisTurretL' : 'mantisTurretR';
        g.drawSprite(ctx, t.flash > 0 && S && S.bossFlash ? S.bossFlash[key] : S && S[key], p.x, p.y, 0);
        // 터렛 체력 표시 (작은 막대)
        ctx.save();
        ctx.fillStyle = 'rgba(8,12,34,0.7)';
        ctx.fillRect(p.x - 16, p.y - 24, 32, 4);
        ctx.fillStyle = '#ff7a3c';
        ctx.fillRect(p.x - 16, p.y - 24, 32 * clamp(t.hp / t.maxHp, 0, 1), 4);
        ctx.restore();
      }
      if (coreOpen) {
        const w = this.mantisCoreBox(b);
        const pulse = g.reducedMotion ? 0.85 : 0.6 + 0.4 * Math.sin(g.time * 9);
        ctx.save();
        ctx.globalAlpha = pulse;
        ctx.strokeStyle = '#3cf0ff';
        ctx.lineWidth = 2;
        ctx.strokeRect(w.x - w.w / 2 - 3, w.y - w.h / 2 - 3, w.w + 6, w.h + 6);
        ctx.restore();
      }
    }

    drawLaser(ctx) {
      const l = this.laser;
      const g = this.g;
      const ex = l.sx + Math.cos(l.angle) * 900;
      const ey = l.sy + Math.sin(l.angle) * 900;
      ctx.save();
      if (l.phase === 'aim') {
        ctx.globalAlpha = 0.5;
        ctx.strokeStyle = '#ffb13c';
        ctx.lineWidth = 2;
        ctx.setLineDash([8, 8]);
      } else if (l.phase === 'lock') {
        // 고정: 굵은 붉은 실선 + 경고 (깜박임 없이 일정한 밝기도 가능)
        ctx.globalAlpha = g.reducedMotion ? 0.95 : 0.6 + 0.4 * Math.sin(l.t * 40);
        ctx.strokeStyle = '#ff4d5e';
        ctx.lineWidth = 3;
      } else {
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = 'rgba(255,90,110,0.45)';
        ctx.lineWidth = l.width + 8;
        ctx.beginPath();
        ctx.moveTo(l.sx, l.sy);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.strokeStyle = '#fff1f2';
        ctx.lineWidth = l.width * 0.5;
      }
      ctx.beginPath();
      ctx.moveTo(l.sx, l.sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.restore();
    }

    drawHive(ctx, b) {
      const g = this.g;
      const S = g.sprites;
      const key = b.phase === 2 ? 1 : 0;
      const spr = b.flash > 0 && S && S.bossFlash ? S.bossFlash.hive : S && S.hive[key];
      // 회전하는 외곽 고리 (절차적)
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = b.phase === 2 ? 'rgba(255,60,172,0.5)' : 'rgba(255,210,60,0.45)';
      ctx.lineWidth = 1.5;
      const rot = g.reducedMotion ? 0 : b.spin * 0.5;
      ctx.rotate(rot);
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (Math.PI * 2 * i) / 6;
        const x = Math.cos(a) * 52;
        const y = Math.sin(a) * 46;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
      g.drawSprite(ctx, spr, b.x, b.y, 0);
      for (const c of this.hiveCells(b)) {
        ctx.save();
        ctx.fillStyle = b.phase === 2 ? '#ff7a3c' : '#3cff9a';
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        for (let i = 0; i < 6; i++) {
          const a = (Math.PI * 2 * i) / 6 + Math.PI / 6;
          const x = c.x + Math.cos(a) * 8;
          const y = c.y + Math.sin(a) * 8;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
      }
      if (b.mode === 'transition') {
        ctx.save();
        ctx.globalAlpha = 0.6;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(b.x, b.y, 44 + (g.reducedMotion ? 0 : (b.t % 0.5) * 40), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    /** 체력 막대 + 이름 (HUD 카드 아래). 등장·격파 연출 중에도 표시 */
    drawHud(ctx, k) {
      const b = this.boss;
      if (!b || b.state === 'dead') return;
      const y = 10 + 42 * k + 6;
      const x = 10;
      const w = W - 20;
      const frac = clamp(this.totalHp(b) / b.maxHp, 0, 1);
      ctx.save();
      ctx.textBaseline = 'middle';
      ctx.font = `800 ${11 * k}px ${FONT_UI}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffd86b';
      let label = b.name;
      if (b.type === 'ironMantis') {
        const alive = b.turrets.filter((t) => t.alive).length;
        label += alive ? ` · 터렛 ${alive}/2` : ' · 코어 노출';
      } else if (b.type === 'webQueen') {
        label += b.open ? ' · 약점 열림' : ' · 약점 닫힘';
      } else if (b.phase === 2) {
        label += ' · 2단계';
      }
      ctx.fillText(label, x, y + 6 * k);
      ctx.textAlign = 'right';
      ctx.fillStyle = '#b9c2ea';
      ctx.fillText(`${Math.ceil(frac * 100)}%`, x + w, y + 6 * k);
      const by = y + 14 * k;
      ctx.fillStyle = 'rgba(8,12,34,0.75)';
      ctx.fillRect(x, by, w, 7 * k);
      const color = b.type === 'webQueen' ? '#ff3cac' : b.type === 'ironMantis' ? '#ff7a3c' : b.phase === 2 ? '#ff3cac' : '#ffd23c';
      ctx.fillStyle = color;
      ctx.fillRect(x, by, w * frac, 7 * k);
      if (b.type === 'hive' || b.type === 'neonHive') {
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.fillRect(x + w * b.cfg.phase2At - 1, by - 1, 2, 7 * k + 2);
      }
      ctx.strokeStyle = 'rgba(130,150,255,0.35)';
      ctx.strokeRect(x, by, w, 7 * k);
      ctx.restore();
    }
  }

  return { BossSystem, BASE_Y, INTRO_TIME, DYING_TIME, HIT_SCORE, MAX_ENEMY_BULLETS_TOTAL };
});
