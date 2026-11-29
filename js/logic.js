/*
 * NEON SWARM — 순수 게임 로직 / 데이터
 * DOM에 의존하지 않으므로 브라우저(전역 NeonLogic)와 Node 테스트(require) 모두에서 사용됩니다.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NeonLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // 논리 해상도 (캔버스는 이 좌표계를 화면 크기에 맞게 확대/축소합니다)
  const WIDTH = 480;
  const HEIGHT = 640;
  const PLAYER_Y = HEIGHT - 70;

  const GRID_COLS = 10;
  const SLOT_SPACING_X = 36;
  const SLOT_SPACING_Y = 32;
  const FORMATION_TOP = 96;

  const ENEMY_TYPES = {
    drone: { name: '드론', hp: 1, score: 50, diveScore: 100, w: 22, h: 16 },
    stinger: { name: '스팅어', hp: 1, score: 80, diveScore: 160, w: 22, h: 18 },
    warden: { name: '워든', hp: 2, score: 150, diveScore: 400, w: 26, h: 20 },
    // 웹 캐리어: 편대의 일부로 등장해 '네온 웹' 빔으로 전투기를 포획하는 적
    captor: { name: '웹 캐리어', hp: 2, score: 200, diveScore: 500, w: 26, h: 20 },
  };
  const TYPE_BY_CHAR = { D: 'drone', S: 'stinger', W: 'warden' };

  // 편대 배치 (W=워든, S=스팅어, D=드론, .=빈칸). 모두 이 게임을 위한 독자적인 배치입니다.
  const FORMATIONS = [
    {
      id: 'bulwark',
      name: '방벽',
      rows: [
        '...WWWW...',
        '.SSSSSSSS.',
        '.SSSSSSSS.',
        'DDDDDDDDDD',
        'DDDDDDDDDD',
      ],
    },
    {
      id: 'arrowhead',
      name: '화살촉',
      rows: [
        'WW......WW',
        '.SSS..SSS.',
        '..SSSSSS..',
        'D..DDDD..D',
        'DDD.DD.DDD',
      ],
    },
    {
      id: 'prism',
      name: '프리즘',
      rows: [
        '....WW....',
        '..SSSSSS..',
        '.SSWSSWSS.',
        '.DDDDDDDD.',
        '...DDDD...',
      ],
    },
    {
      id: 'twin',
      name: '쌍둥이 성단',
      rows: [
        '.WW....WW.',
        'SSSS..SSSS',
        'SSSS..SSSS',
        'DDDD..DDDD',
        '.DDD..DDD.',
      ],
    },
  ];

  // 입장 경로 (왼쪽 기준, 홀수 그룹은 좌우 반전)
  const ENTRY_PATTERNS = [
    // 위에서 급강하한 뒤 아래쪽에서 크게 돌아 편대로 복귀
    [{ x: 220, y: -24 }, { x: 150, y: 260 }, { x: 10, y: 430 }, { x: 120, y: 450 }],
    // 측면 하단에서 솟구쳐 오르며 진입
    [{ x: -24, y: 540 }, { x: 170, y: 500 }, { x: 320, y: 320 }, { x: 220, y: 250 }],
  ];

  const ENTRY_GROUP_SIZE = 8;
  const EXTRA_LIFE_FIRST = 10000;
  const EXTRA_LIFE_EVERY = 30000;
  const MAX_SCORE = 99999999;

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function dist(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  /** 3차 베지어 곡선 위의 점 */
  function bezier(p0, p1, p2, p3, t) {
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    return {
      x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
      y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
    };
  }

  /** 중심 좌표 기준 사각형 충돌 판정 ({x, y, w, h}) */
  function overlaps(a, b) {
    return Math.abs(a.x - b.x) * 2 < a.w + b.w && Math.abs(a.y - b.y) * 2 < a.h + b.h;
  }

  /** 시드 기반 난수 생성기 (mulberry32) — 테스트 재현용 */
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

  /** 스테이지별 난이도 설정. 15스테이지에서 대부분의 수치가 최고치에 도달합니다. */
  function levelConfig(level) {
    const lv = Math.max(1, Math.floor(Number(level) || 1));
    const t = Math.min(1, (lv - 1) / 14);
    const cycle = Math.floor((lv - 1) / FORMATIONS.length);
    return {
      level: lv,
      formation: FORMATIONS[(lv - 1) % FORMATIONS.length],
      entrySpeed: 1 + 0.45 * t,
      swaySpeed: 0.9 + 0.7 * t,
      diveInterval: lerp(3.0, 0.85, t),
      maxDivers: Math.min(7, 1 + Math.floor(lv / 2)),
      diveSpeed: lerp(170, 290, t),
      zigzagChance: lv < 3 ? 0 : Math.min(0.6, 0.15 * (lv - 2)),
      shotsPerDive: lv < 3 ? 1 : lv < 7 ? 2 : 3,
      fireChance: lerp(0.35, 0.85, t),
      formationFireInterval: lerp(4.5, 1.1, t),
      enemyBulletSpeed: lerp(180, 310, t),
      maxEnemyBullets: Math.round(lerp(4, 12, t)),
      escortChance: lv < 2 ? 0 : lerp(0.4, 0.9, t),
      // 편대 순환 3바퀴째(9스테이지)부터 스팅어 체력 +1
      bonusHp: cycle >= 2 ? 1 : 0,
    };
  }

  function slotX(col) {
    return WIDTH / 2 + (col - (GRID_COLS - 1) / 2) * SLOT_SPACING_X;
  }

  function slotY(row) {
    return FORMATION_TOP + row * SLOT_SPACING_Y;
  }

  /** 스테이지의 적 배치 목록 생성. 보스 스테이지는 일반 편대 없이 빈 목록입니다. */
  function buildFormation(level) {
    if (classifyStage(level).boss) return [];
    const cfg = levelConfig(level);
    const specs = [];
    cfg.formation.rows.forEach((line, row) => {
      for (let col = 0; col < line.length; col++) {
        const type = TYPE_BY_CHAR[line[col]];
        if (!type) continue;
        let hp = ENEMY_TYPES[type].hp;
        if (type === 'stinger') hp += cfg.bonusHp;
        specs.push({ type, row, col, hp, slotX: slotX(col), slotY: slotY(row) });
      }
    });
    placeCaptors(specs, captorCount(level));
    specs.forEach((s, i) => {
      s.group = Math.floor(i / ENTRY_GROUP_SIZE);
      s.order = i % ENTRY_GROUP_SIZE;
    });
    return specs;
  }

  /**
   * 편대 맨 윗줄 워든 자리 가운데 중앙에 가까운 칸을 웹 캐리어로 바꿉니다(한쪽에 몰리지 않게 좌우 번갈아 선택).
   * 다른 적 종류는 그대로 유지됩니다.
   */
  function placeCaptors(specs, count) {
    if (count <= 0) return;
    const wardens = specs.filter((s) => s.type === 'warden');
    if (!wardens.length) return;
    const topRow = Math.min(...wardens.map((s) => s.row));
    const center = (GRID_COLS - 1) / 2;
    const cand = wardens.filter((s) => s.row === topRow);
    const left = cand.filter((s) => s.col <= center).sort((a, b) => b.col - a.col);
    const right = cand.filter((s) => s.col > center).sort((a, b) => a.col - b.col);
    const order = [];
    for (let i = 0; order.length < cand.length; i++) {
      if (left[i]) order.push(left[i]);
      if (right[i]) order.push(right[i]);
    }
    // 윗줄에 후보가 모자라면 나머지 워든 중에서 채움
    for (const s of wardens) if (!order.includes(s)) order.push(s);
    for (const s of order.slice(0, count)) {
      s.type = 'captor';
      s.hp = ENEMY_TYPES.captor.hp;
    }
  }

  /**
   * 편대 슬롯의 현재 위치. 좌우로 흔들리고(sway), 모두 자리를 잡으면 숨쉬듯 확장(breathe)합니다.
   * breathe는 0~1 사이의 강도입니다.
   */
  function slotPosition(spec, time, cfg, breathe) {
    const sway = Math.sin(time * cfg.swaySpeed) * 26;
    const k = 1 + 0.07 * (breathe || 0) * (0.5 - 0.5 * Math.cos(time * 1.6));
    const cy = FORMATION_TOP - 10;
    return {
      x: WIDTH / 2 + (spec.slotX - WIDTH / 2) * k + sway,
      y: cy + (spec.slotY - cy) * k,
    };
  }

  function mirrorX(p, mirror) {
    return { x: mirror ? WIDTH - p.x : p.x, y: p.y };
  }

  /**
   * 입장 경로 세그먼트. 마지막 세그먼트는 toSlot=true로, 끝점이 매 프레임 슬롯 위치로 계산됩니다.
   */
  function entrySegments(group, cfg) {
    const pattern = ENTRY_PATTERNS[Math.floor(group / 2) % ENTRY_PATTERNS.length];
    const mirror = group % 2 === 1;
    const pts = pattern.map((p) => mirrorX(p, mirror));
    const sp = cfg.entrySpeed;
    return [
      { p0: pts[0], p1: pts[1], p2: pts[2], p3: pts[3], dur: 1.5 / sp },
      {
        p0: pts[3],
        p1: mirrorX({ x: 240, y: pts[3].y + 20 }, mirror),
        toSlot: true,
        slotCtrlDy: 110,
        dur: 1.2 / sp,
      },
    ];
  }

  function entryDelay(group, order, cfg) {
    const sp = cfg.entrySpeed;
    return 0.6 + (group * 1.25) / sp + (order * 0.13) / sp;
  }

  /**
   * 급강하 공격 경로: 바깥쪽으로 고리를 그린 뒤 targetX를 향해 내리꽂고,
   * 화면 아래로 빠져나가면 위에서 다시 나타나 슬롯으로 돌아갑니다.
   */
  function diveSegments(start, targetX, cfg, rand) {
    const rnd = rand || Math.random;
    const dir = start.x < WIDTH / 2 ? -1 : 1;
    const tx = clamp(targetX, 30, WIDTH - 30);
    const speed = cfg.diveSpeed;
    const exitY = HEIGHT + 40;
    const loopEnd = { x: start.x + dir * 36, y: start.y + 70 };
    const segs = [
      {
        p0: { x: start.x, y: start.y },
        p1: { x: start.x + dir * 46, y: start.y - 58 },
        p2: { x: start.x + dir * 96, y: start.y + 12 },
        p3: loopEnd,
        dur: 0.75,
      },
    ];
    if (rnd() < cfg.zigzagChance) {
      const mid = { x: clamp(tx + dir * 90, 20, WIDTH - 20), y: HEIGHT * 0.58 };
      const end = { x: clamp(tx - dir * 70, -20, WIDTH + 20), y: exitY };
      segs.push({
        p0: loopEnd,
        p1: { x: loopEnd.x, y: loopEnd.y + 140 },
        p2: { x: mid.x, y: mid.y - 120 },
        p3: mid,
        dur: (dist(loopEnd, mid) * 1.2) / speed,
        attack: true,
      });
      segs.push({
        p0: mid,
        p1: { x: mid.x, y: mid.y + 80 },
        p2: { x: tx, y: PLAYER_Y - 60 },
        p3: end,
        dur: (dist(mid, end) * 1.15) / speed,
      });
    } else {
      const end = { x: tx - dir * 30, y: exitY };
      segs.push({
        p0: loopEnd,
        p1: { x: loopEnd.x, y: loopEnd.y + 170 },
        p2: { x: tx, y: HEIGHT - 260 },
        p3: end,
        dur: (dist(loopEnd, end) * 1.15) / speed,
        attack: true,
      });
    }
    const reenterX = clamp(segs[segs.length - 1].p3.x, 20, WIDTH - 20);
    segs.push({
      p0: { x: reenterX, y: -30 },
      p1: { x: reenterX, y: 60 },
      toSlot: true,
      slotCtrlDy: -70,
      dur: 1.5,
      returning: true,
    });
    return segs;
  }

  /** 호위기용: 경로의 모든 고정점을 (dx, dy)만큼 평행이동한 복사본 */
  function offsetSegments(segs, dx, dy) {
    const off = (p) => (p ? { x: p.x + dx, y: p.y + dy } : p);
    return segs.map((s) => {
      const copy = Object.assign({}, s, { p0: off(s.p0), p1: off(s.p1) });
      if (!s.toSlot) {
        copy.p2 = off(s.p2);
        copy.p3 = off(s.p3);
      }
      return copy;
    });
  }

  function extraLifeCount(score) {
    if (score < EXTRA_LIFE_FIRST) return 0;
    return 1 + Math.floor((score - EXTRA_LIFE_FIRST) / EXTRA_LIFE_EVERY);
  }

  /** prev → next 점수 변화로 얻는 보너스 생명 수 */
  function extraLivesEarned(prev, next) {
    return Math.max(0, extraLifeCount(next) - extraLifeCount(prev));
  }

  function levelClearBonus(level) {
    return Math.min(5000, 500 + 250 * (Math.max(1, level) - 1));
  }

  function accuracy(shots, hits) {
    if (!shots) return 0;
    return Math.round(clamp(hits / shots, 0, 1) * 100);
  }

  function formatScore(n) {
    return String(Math.max(0, Math.floor(n) || 0)).padStart(6, '0');
  }

  /**
   * localStorage(또는 같은 인터페이스) 기반 최고 점수 저장소.
   * 저장소가 없거나 예외를 던지거나 값이 손상되어도 안전하게 동작합니다.
   */
  function createHighScoreStore(storage, key) {
    const k = key || 'neonSwarm.highScore';
    function read() {
      try {
        if (!storage) return 0;
        const v = parseInt(storage.getItem(k), 10);
        return Number.isFinite(v) && v > 0 ? Math.min(v, MAX_SCORE) : 0;
      } catch (e) {
        return 0;
      }
    }
    let best = read();
    return {
      get() {
        return best;
      },
      /** 새 최고 점수면 저장하고 true 반환 */
      submit(score) {
        const s = Math.min(MAX_SCORE, Math.max(0, Math.floor(Number(score) || 0)));
        if (s <= best) return false;
        best = s;
        try {
          if (storage) storage.setItem(k, String(s));
        } catch (e) {
          /* 저장 실패(사생활 보호 모드 등)는 무시 — 이번 세션 동안은 메모리에 유지 */
        }
        return true;
      },
    };
  }

  // ───────────────────────── 스테이지 규칙 · 보스 ─────────────────────────

  const BOSS_EVERY = 5;
  const BOSS_CYCLE = ['webQueen', 'ironMantis', 'neonHive'];

  function normalizeLevel(level) {
    return Math.max(1, Math.floor(Number(level) || 1));
  }

  /**
   * 스테이지 분류 — 5의 배수 스테이지는 보스 전용, 나머지는 일반.
   * 보스 종류는 5·10·15 → 웹 퀸·아이언 맨티스·네온 하이브가 순환(20·25·30은 더 강한 같은 순서).
   */
  function classifyStage(level) {
    const lv = normalizeLevel(level);
    if (lv % BOSS_EVERY !== 0) {
      return { level: lv, kind: 'normal', boss: false, bossType: null, bossIndex: -1, tier: 0 };
    }
    const idx = lv / BOSS_EVERY - 1;
    return {
      level: lv,
      kind: 'boss',
      boss: true,
      bossType: BOSS_CYCLE[idx % BOSS_CYCLE.length],
      bossIndex: idx,
      tier: Math.floor(idx / BOSS_CYCLE.length) + 1,
    };
  }

  function isBossStage(level) {
    return classifyStage(level).boss;
  }

  function getBossType(level) {
    return classifyStage(level).bossType;
  }

  /** 보스 기본 수치(1회차 기준). 같은 회차 안에서는 모두 '맞춘 횟수' 단위 체력입니다. */
  const BOSS_TYPES = {
    webQueen: {
      name: '웹 퀸',
      hp: 24,
      score: 6000,
      w: 96,
      h: 54,
      weakW: 40,
      weakH: 18,
      weakWindow: 4.2, // 약점이 열려 있는 시간(초)
      closedTime: 5.0, // 약점이 닫혀 있는 시간(초)
    },
    ironMantis: {
      name: '아이언 맨티스',
      turretHp: 8,
      coreHp: 14,
      score: 9000,
      w: 120,
      h: 64,
      turretW: 30,
      turretH: 26,
      coreW: 38,
      coreH: 30,
    },
    neonHive: {
      name: '네온 하이브',
      hp: 34,
      score: 12000,
      w: 84,
      h: 74,
      phase2At: 0.5, // 체력 비율이 이 값 이하가 되면 2단계
    },
  };

  const BOSS_TIER_CAP = 4;

  /**
   * 보스 스테이지 설정. 회차(tier)가 오르면 체력은 선형으로만(+25%/회차, 최대 4회차),
   * 탄 수·패턴 조합은 상한 안에서만 늘어납니다.
   */
  function bossConfig(level) {
    const c = classifyStage(level);
    if (!c.boss) return null;
    const base = BOSS_TYPES[c.bossType];
    const tier = Math.min(c.tier, BOSS_TIER_CAP);
    const scale = 1 + 0.25 * (tier - 1);
    const cfg = Object.assign({}, base, {
      type: c.bossType,
      level: c.level,
      tier,
      rawTier: c.tier,
      hpScale: scale,
      score: base.score + 2000 * (tier - 1),
      maxBullets: Math.min(40, 22 + 6 * tier),
      spreadCount: Math.min(7, 3 + 2 * Math.min(tier, 3)),
      bulletSpeed: lerp(150, 200, Math.min(1, (tier - 1) / 3)),
      fireScale: 1 - 0.1 * (tier - 1), // 낮을수록 빠름
      maxMinions: Math.min(8, 4 + tier),
      extraPattern: tier >= 2, // 2회차부터 추가 패턴 조합 1개
    });
    if (base.hp) cfg.hp = Math.round(base.hp * scale);
    if (base.turretHp) {
      cfg.turretHp = Math.round(base.turretHp * scale);
      cfg.coreHp = Math.round(base.coreHp * scale);
    }
    return cfg;
  }

  // ───────────────────────── 보스 탄막 패턴 (순수 함수) ─────────────────────────

  /** 부채꼴 탄: n발을 aim(라디안, 아래쪽=π/2) 중심으로 arc 폭 안에 고르게 배치 */
  function spreadAngles(n, arc, aim) {
    const cnt = Math.max(1, Math.floor(n));
    if (cnt === 1) return [aim];
    const out = [];
    for (let i = 0; i < cnt; i++) out.push(aim - arc / 2 + (arc * i) / (cnt - 1));
    return out;
  }

  /** 링 탄: n발을 offset 만큼 돌려 원형으로 배치 */
  function ringAngles(n, offset) {
    const cnt = Math.max(1, Math.floor(n));
    const out = [];
    for (let i = 0; i < cnt; i++) out.push((offset || 0) + (Math.PI * 2 * i) / cnt);
    return out;
  }

  /**
   * 파도 탄 한 줄의 x 좌표 목록. 슬롯 n개 중 gapIndex 부터 gapSlots(기본 2)개를 비워 통로를 만듭니다.
   * 통로는 항상 존재하므로 화면 전체를 덮는 피할 수 없는 줄이 되지 않습니다.
   */
  function waveRowXs(n, gapIndex, gapSlots) {
    const cnt = Math.max(4, Math.floor(n));
    const gap = Math.max(1, Math.floor(gapSlots || 2));
    const g0 = clamp(Math.floor(gapIndex) || 0, 0, cnt - gap);
    const xs = [];
    for (let i = 0; i < cnt; i++) {
      if (i >= g0 && i < g0 + gap) continue;
      xs.push(30 + ((WIDTH - 60) * i) / (cnt - 1));
    }
    return xs;
  }

  /** 가로 탄 위치들 사이에서 탄(반폭 halfW)이 없는 가장 넓은 통로의 폭 */
  function widestFreeSpan(xs, halfW, minX, maxX) {
    const lo = minX === undefined ? 0 : minX;
    const hi = maxX === undefined ? WIDTH : maxX;
    const pts = xs.slice().sort((a, b) => a - b);
    let best = 0;
    let prev = lo;
    for (const x of pts) {
      best = Math.max(best, x - halfW - prev);
      prev = x + halfW;
    }
    return Math.max(best, hi - prev);
  }

  /**
   * 선분(레이저 중심선)과 점 사이 거리 — 조준 레이저 판정용.
   */
  function distPointSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  // ───────────────────────── 웹 캐리어 · 네온 웹 ─────────────────────────

  /** 일반 스테이지 편대에 들어가는 웹 캐리어 수: 1스테이지 1기, 4스테이지부터 2기. 보스 스테이지는 0기. */
  function captorCount(level) {
    const c = classifyStage(level);
    if (c.boss) return 0;
    return c.level <= 3 ? 1 : 2;
  }

  /**
   * 포획 빔 타이밍. 1스테이지는 경고(telegraph)를 아주 길게, 이후 점차 짧아지되 하한을 둡니다.
   * 노출 시간(exposure)은 빔 안에 연속으로 머물러야 하는 시간입니다.
   */
  function captureTiming(level) {
    const lv = normalizeLevel(level);
    const t = Math.min(1, (lv - 1) / 13);
    return {
      firstDelay: lv === 1 ? 7 : lerp(5, 3.5, t), // 편대가 자리를 잡은 뒤 첫 시도까지(초)
      cooldown: lerp(9, 6, t), // 시도 후 다음 시도까지(초)
      approach: 1.1,
      telegraph: lv === 1 ? 2.8 : lerp(2.2, 1.4, t),
      open: 0.45, // 빔이 펼쳐지는 시간
      hold: lerp(2.6, 2.2, t), // 빔이 완전히 열려 있는 시간
      close: 0.35,
      exposure: lerp(0.85, 0.55, t),
      drift: lv <= 3 ? 0 : lerp(8, 26, t), // 빔 중심의 느린 좌우 이동 속도(px/s)
      lift: 1.0, // 포획된 기체가 끌려 올라가는 시간
    };
  }

  const BEAM_SPREAD = 0.2;
  const BEAM_MIN_HALF = 8;

  /** 꼭짓점에서 거리 d 만큼 떨어진 곳의 빔 반폭. open(0~1)은 펼쳐진 정도. */
  function beamHalfWidth(d, open, spread) {
    const k = spread === undefined ? BEAM_SPREAD : spread;
    const o = clamp(open === undefined ? 1 : open, 0, 1);
    return (BEAM_MIN_HALF + Math.max(0, d) * k) * o;
  }

  /** 가로 폭 halfW 의 물체 중심이 빔 안에 완전히 겹치는지(작은 여유 pad 만큼 안쪽에서만 인정) */
  function beamContains(beam, x, y, pad) {
    const d = y - beam.y;
    if (d < 0 || beam.open <= 0) return false;
    return Math.abs(x - beam.x) <= beamHalfWidth(d, beam.open, beam.spread) - (pad || 0);
  }

  // ───────────────────────── 듀얼 전투기 ─────────────────────────

  const PLAYER_HALF_W = 20;
  const DUAL_OFFSET = 14; // 중심에서 각 기체까지의 거리
  const DUAL_HALF_W = PLAYER_HALF_W + DUAL_OFFSET;

  /** 이동 가능한 중심 x 범위 — 듀얼이면 폭이 넓어져 범위가 좁아짐 */
  function playerXRange(dual) {
    const m = dual ? DUAL_HALF_W : PLAYER_HALF_W;
    return { min: m, max: WIDTH - m };
  }

  /** 현재 존재하는 기체들의 중심 x 목록 (싱글 1개, 듀얼 2개) */
  function playerPartsX(x, dual) {
    return dual ? [x - DUAL_OFFSET, x + DUAL_OFFSET] : [x];
  }

  // ───────────────────────── 소리 설정 저장 ─────────────────────────

  const AUDIO_DEFAULTS = Object.freeze({ bgmOn: true, bgmVolume: 0.2, sfxVolume: 1 });

  function normalizeAudioSettings(raw) {
    const o = raw && typeof raw === 'object' ? raw : {};
    const vol = (v, d) => {
      const n = typeof v === 'number' ? v : parseFloat(v);
      return Number.isFinite(n) ? clamp(n, 0, 1) : d;
    };
    return {
      bgmOn: typeof o.bgmOn === 'boolean' ? o.bgmOn : AUDIO_DEFAULTS.bgmOn,
      bgmVolume: vol(o.bgmVolume, AUDIO_DEFAULTS.bgmVolume),
      sfxVolume: vol(o.sfxVolume, AUDIO_DEFAULTS.sfxVolume),
    };
  }

  /**
   * 배경음악/효과음 설정 저장소. 기존 음소거 키(neonSwarm.muted)와 별개입니다.
   * 저장소가 없거나 예외를 던지거나 값이 손상되어도 기본값으로 안전하게 동작합니다.
   */
  function createAudioSettingsStore(storage, key) {
    const k = key || 'neonSwarm.audio';
    let cur = normalizeAudioSettings(null);
    try {
      if (storage) {
        const text = storage.getItem(k);
        if (text) cur = normalizeAudioSettings(JSON.parse(text));
      }
    } catch (e) {
      cur = normalizeAudioSettings(null);
    }
    return {
      get() {
        return Object.assign({}, cur);
      },
      set(patch) {
        cur = normalizeAudioSettings(Object.assign({}, cur, patch));
        try {
          if (storage) storage.setItem(k, JSON.stringify(cur));
        } catch (e) {
          /* 저장 실패는 무시 — 이번 세션 동안은 메모리에 유지 */
        }
        return Object.assign({}, cur);
      },
    };
  }

  return {
    WIDTH,
    HEIGHT,
    PLAYER_Y,
    GRID_COLS,
    FORMATION_TOP,
    ENEMY_TYPES,
    FORMATIONS,
    ENTRY_PATTERNS,
    EXTRA_LIFE_FIRST,
    EXTRA_LIFE_EVERY,
    MAX_SCORE,
    clamp,
    lerp,
    dist,
    bezier,
    overlaps,
    makeRng,
    levelConfig,
    buildFormation,
    slotPosition,
    entrySegments,
    entryDelay,
    diveSegments,
    offsetSegments,
    extraLivesEarned,
    levelClearBonus,
    accuracy,
    formatScore,
    createHighScoreStore,
    BOSS_EVERY,
    BOSS_CYCLE,
    BOSS_TYPES,
    spreadAngles,
    ringAngles,
    waveRowXs,
    widestFreeSpan,
    distPointSegment,
    classifyStage,
    isBossStage,
    getBossType,
    bossConfig,
    captorCount,
    captureTiming,
    BEAM_SPREAD,
    BEAM_MIN_HALF,
    beamHalfWidth,
    beamContains,
    PLAYER_HALF_W,
    DUAL_OFFSET,
    DUAL_HALF_W,
    playerXRange,
    playerPartsX,
    AUDIO_DEFAULTS,
    normalizeAudioSettings,
    createAudioSettingsStore,
  };
});
