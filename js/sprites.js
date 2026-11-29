/*
 * NEON SWARM — 절차적 픽셀 스프라이트
 * 문자열 픽셀 맵을 오프스크린 캔버스에 네온 글로우와 함께 미리 그려 둡니다. 외부 이미지 없음.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NeonSprites = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PIXEL = 2; // 픽셀 하나의 논리 크기
  const PIXEL_DEFAULT = PIXEL;
  const BOSS_PIXEL = 3; // 보스 스프라이트의 픽셀 크기
  const PAD = 5; // 글로우 여백
  const RES = 3; // 고해상도 화면 대비 슈퍼샘플링 배율

  const PALETTES = {
    player: { A: '#3cf0ff', B: '#ffffff', C: '#ff3cac', D: '#ffb13c' },
    drone: { A: '#3cf0ff', B: '#ffffff' },
    stinger: { A: '#ff3cac', B: '#ffffff', C: '#b44cff' },
    warden: { A: '#ffffff', B: '#ffd23c', C: '#ff7a3c' },
    wardenHurt: { A: '#ffffff', B: '#3cff9a', C: '#3cf0ff' },
    // 웹 캐리어: 보라색 다리 + 연보라 몸통 + 초록 네온 웹 발생기
    captor: { A: '#b44cff', B: '#e6c2ff', C: '#3cff9a', D: '#ffffff' },
    // 포획된 기체: 같은 기체를 붉게 물들임
    captive: { A: '#ff5a6e', B: '#ffffff', C: '#ffb13c', D: '#ff3cac' },
    webQueenClosed: { A: '#ff3cac', B: '#ffffff', C: '#3b2a6a', D: '#b44cff', E: '#7a1a5a', F: '#3cf0ff' },
    webQueenOpen: { A: '#ff3cac', B: '#ffffff', C: '#ffd23c', D: '#b44cff', E: '#7a1a5a', F: '#3cf0ff' },
    mantis: { A: '#8f9ac6', B: '#ffffff', C: '#3cf0ff', D: '#ff7a3c', E: '#2a3262', F: '#ffd23c' },
    mantisCoreShield: { A: '#8f9ac6', B: '#ffffff', C: '#3b4a8a', D: '#ff7a3c', E: '#2a3262', F: '#ffd23c' },
    mantisCoreOpen: { A: '#8f9ac6', B: '#ffffff', C: '#3cf0ff', D: '#ff7a3c', E: '#2a3262', F: '#ffd23c' },
    hive1: { A: '#ffd23c', B: '#ffffff', C: '#3cff9a', D: '#ff7a3c', E: '#6b4a10', F: '#3cf0ff' },
    hive2: { A: '#ff3cac', B: '#ffffff', C: '#ff7a3c', D: '#ffd23c', E: '#5a1048', F: '#b44cff' },
  };

  /** 왼쪽 절반(마지막 열이 중심 열)을 좌우 대칭으로 펼칩니다. */
  function sym(half) {
    return half.map((r) => r + r.slice(0, -1).split('').reverse().join(''));
  }

  /** 좌우 반전 */
  function flip(rows) {
    return rows.map((r) => r.split('').reverse().join(''));
  }

  const QUEEN_HALF = [
    '.............AB',
    '............AAB',
    '..A.......AAAAB',
    '..AA.....AAAAAB',
    '...AA...AAAAAAB',
    '....AAAAAAAAAAB',
    '.D..AAAEEAAAAAB',
    '..D.AAEFFEAAAAB',
    '...DAAAEEAAAAAB',
    '..D.AAAAAAAAAAB',
    '.D..AAACCCCCCCC',
    'D...AAACCCCCCCC',
    'D...AAAACCCCCCC',
    '.D...AAAAAAAAAA',
    '..D...AAA.AAAAA',
    '...D...AA..AABB',
    '....D...A...ABB',
    '.....D...A...AB',
  ];

  const MANTIS_BODY_HALF = [
    '..........AAAAB',
    '.........AEEEEB',
    '...AA...AAEEEEB',
    '..AAAA.AAAAAAAB',
    '.AAEEAAAAAAAAAB',
    'AAEEEAAAAEEEEEB',
    'AEEEEAAAEEEEEEB',
    'AAEEEAAAEEEEEEB',
    '.AAEEAAAAAAAAAB',
    '..AAAA.AAAAAAAB',
    '...AA...AAEEEEB',
    '..D.......AAAAB',
    '.D.D.......AABB',
    'D...D......ABB.',
  ];

  const MANTIS_TURRET = [
    '...AAAA...',
    '..AABBAA..',
    '.AAEEEEAA.',
    'AAEEFFEEAA',
    'AAEEFFEEAA',
    '.AAEEEEAA.',
    '..AAAAAA..',
    '...A..A...',
    '...D..D...',
  ];

  const MANTIS_CORE_HALF = [
    '.....AAAB',
    '...AAAAAB',
    '..AACCCCB',
    '.AACCBBCB',
    '.ACCBBCCB',
    'AACCBCCCB',
    '.ACCBBCCB',
    '.AACCBBCB',
    '..AACCCCB',
    '...AAAAAB',
    '.....AAAB',
  ];

  const HIVE_HALF = [
    '........AAAAB',
    '......AAEEEEB',
    '....AAEEAAAAB',
    '...AEEAACCCCB',
    '..AEAACCCBBCB',
    '.AEAACCBBFFBB',
    '.AEACCBFFFFFB',
    'AEAACCBFFFFFB',
    'AEACCBBFFFFFB',
    'AEACCBFFFFFFB',
    'AEAACCBFFFFFB',
    '.AEACCBBFFBBB',
    '.AEAACCBBBBCB',
    '..AEAACCCCCCB',
    '...AEEAACCCCB',
    '....AAEEAAAAB',
    '......AAEEEEB',
    '........AAAAB',
  ];


  const ART = {
    player: [
      '......A......',
      '......A......',
      '.....ABA.....',
      '.....ABA.....',
      '..C..AAA..C..',
      '..C.AAAAA.C..',
      '.CCAABBBAACC.',
      'CCAAAAAAAAACC',
      'CAA.AAAAA.AAC',
      'C...AA.AA...C',
      '.....D.D.....',
    ],
    drone: [
      [
        '..A.....A..',
        '...A...A...',
        '..AAAAAAA..',
        '.AABAAABAA.',
        'AAAAAAAAAAA',
        'A.AAAAAAA.A',
        'A.A.....A.A',
        '...AA.AA...',
      ],
      [
        '..A.....A..',
        'A..A...A..A',
        'A.AAAAAAA.A',
        'AAABAAABAAA',
        'AAAAAAAAAAA',
        '..AAAAAAA..',
        '..A.....A..',
        '.A.......A.',
      ],
    ],
    stinger: [
      [
        'A.........A',
        'AA...B...AA',
        'AAA.BBB.AAA',
        '.AAACCCAAA.',
        '..ACCCCCA..',
        '.AAACCCAAA.',
        'AA..CCC..AA',
        'A....C....A',
        '.....C.....',
      ],
      [
        '...........',
        'A....B....A',
        'AA..BBB..AA',
        'AAAACCCAAAA',
        '.AACCCCCAA.',
        '..AACCCAA..',
        '.AA.CCC.AA.',
        '.A...C...A.',
        '.....C.....',
      ],
    ],
    warden: [
      [
        '...A.....A...',
        '....A...A....',
        '..BBBBBBBBB..',
        '.BBAABBBAABB.',
        'BBBAABBBAABBB',
        'BBBBBBBBBBBBB',
        'C.BBCCCCCBB.C',
        'CC.BB...BB.CC',
        'CCC.......CCC',
        '.CC.......CC.',
      ],
      [
        '...A.....A...',
        '..A.......A..',
        '..BBBBBBBBB..',
        '.BBAABBBAABB.',
        'BBBAABBBAABBB',
        'BBBBBBBBBBBBB',
        '..BBCCCCCBB..',
        '.C.BB...BB.C.',
        'CC.........CC',
        'C...........C',
      ],
    ],
    // 웹 캐리어 (13×10): 둥근 몸통 아래 초록 네온 웹 발생기, 거미줄 같은 다리
    captor: [
      [
        '.A.........A.',
        '..A..BBB..A..',
        '...ABBBBBA...',
        '.AAABDBDBAAA.',
        'A.ABBBBBBBA.A',
        'A..ABBBBBA..A',
        '.A..ABBBA..A.',
        '.....CCC.....',
        '....C.C.C....',
        '.....C.C.....',
      ],
      [
        'A..........A.',
        '.A...BBB..A..',
        '..AABBBBBAA..',
        '.AAABDBDBAAA.',
        'A.ABBBBBBBA.A',
        '..AABBBBBAA..',
        'A..AABBBAA..A',
        '.....CCC.....',
        '.....C.C.....',
        '....C.C.C....',
      ],
    ],
    queen: [sym(QUEEN_HALF)],
    mantisBody: [sym(MANTIS_BODY_HALF)],
    mantisTurret: [MANTIS_TURRET],
    mantisCore: [sym(MANTIS_CORE_HALF)],
    hive: [sym(HIVE_HALF)],
  };

  const WHITE = { A: '#ffffff', B: '#ffffff', C: '#ffffff', D: '#ffffff', E: '#ffffff', F: '#ffffff' };

  function renderSprite(createCanvas, rows, palette, glow, pixel) {
    const PIXEL = pixel || PIXEL_DEFAULT;
    const cols = rows[0].length;
    const w = cols * PIXEL + PAD * 2;
    const h = rows.length * PIXEL + PAD * 2;
    const canvas = createCanvas(Math.ceil(w * RES), Math.ceil(h * RES));
    const g = canvas.getContext('2d');
    g.scale(RES, RES);
    const paint = (blur) => {
      for (let y = 0; y < rows.length; y++) {
        for (let x = 0; x < cols; x++) {
          const ch = rows[y][x];
          if (ch === '.') continue;
          const color = palette[ch];
          g.fillStyle = color;
          if (blur) {
            g.shadowColor = color;
            g.shadowBlur = blur; // shadowBlur는 변환 행렬 영향을 받지 않으므로 장치 픽셀 단위
          }
          g.fillRect(PAD + x * PIXEL, PAD + y * PIXEL, PIXEL, PIXEL);
        }
      }
    };
    if (glow) {
      g.globalAlpha = 0.6;
      paint(3 * RES);
      g.globalAlpha = 1;
    }
    g.shadowBlur = 0;
    g.shadowColor = 'rgba(0,0,0,0)';
    paint(0);
    return { canvas, w, h };
  }

  /**
   * 모든 스프라이트를 미리 렌더링합니다.
   * @param {(w:number,h:number)=>HTMLCanvasElement} createCanvas
   */
  function buildSprites(createCanvas) {
    const frames = (art, pal, glow = true) => art.map((rows) => renderSprite(createCanvas, rows, pal, glow));
    const boss = (rows, pal, glow = true) => renderSprite(createCanvas, rows, pal, glow, BOSS_PIXEL);
    return {
      captor: frames(ART.captor, PALETTES.captor),
      captive: renderSprite(createCanvas, ART.player, PALETTES.captive, true),
      queen: [boss(ART.queen[0], PALETTES.webQueenClosed), boss(ART.queen[0], PALETTES.webQueenOpen)],
      mantisBody: boss(ART.mantisBody[0], PALETTES.mantis),
      mantisTurretL: boss(ART.mantisTurret[0], PALETTES.mantis),
      mantisTurretR: boss(flip(ART.mantisTurret[0]), PALETTES.mantis),
      mantisCore: [boss(ART.mantisCore[0], PALETTES.mantisCoreShield), boss(ART.mantisCore[0], PALETTES.mantisCoreOpen)],
      hive: [boss(ART.hive[0], PALETTES.hive1), boss(ART.hive[0], PALETTES.hive2)],
      bossFlash: {
        queen: boss(ART.queen[0], WHITE, false),
        mantisBody: boss(ART.mantisBody[0], WHITE, false),
        mantisTurretL: boss(ART.mantisTurret[0], WHITE, false),
        mantisTurretR: boss(flip(ART.mantisTurret[0]), WHITE, false),
        mantisCore: boss(ART.mantisCore[0], WHITE, false),
        hive: boss(ART.hive[0], WHITE, false),
      },
      player: renderSprite(createCanvas, ART.player, PALETTES.player, true),
      drone: frames(ART.drone, PALETTES.drone),
      stinger: frames(ART.stinger, PALETTES.stinger),
      warden: frames(ART.warden, PALETTES.warden),
      wardenHurt: frames(ART.warden, PALETTES.wardenHurt),
      flash: {
        drone: frames(ART.drone, WHITE, false),
        stinger: frames(ART.stinger, WHITE, false),
        warden: frames(ART.warden, WHITE, false),
        captor: frames(ART.captor, WHITE, false),
      },
    };
  }

  return { PIXEL, BOSS_PIXEL, PAD, RES, PALETTES, ART, sym, flip, buildSprites };
});
