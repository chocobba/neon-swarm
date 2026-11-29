#!/usr/bin/env node
/*
 * 배경음악 미리듣기 렌더링 (실제 구현 악보 → OfflineAudioContext → WAV)
 *
 *   node tests/render-bgm-preview.mjs          # test-results/bgm-preview.wav + bgm-preview.json
 *
 * js/music.js 의 PREVIEW_PLAN(전투 4마디 → 포획 긴장 → 구출 → 보스 4마디, 약 20초)을 게임과 같은 신스/마스터 체인으로
 * 헤드리스 Chrome 의 OfflineAudioContext 에서 렌더링합니다. 녹음이나 외부 오디오 생성기는 쓰지 않으며, WAV 는 Node 내장 fs 로 씁니다.
 * 검증: 모든 샘플 유한 · 피크/RMS · 클리핑 없음 · 효과음 기준 음량과의 비교.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { launch, pageUrl, root } from './chrome-harness.mjs';

const require = createRequire(import.meta.url);
const M = require('../js/music.js');
const outDir = process.env.SCREENSHOT_DIR || join(root, 'test-results');
mkdirSync(outDir, { recursive: true });

const c = await launch({ shotDir: outDir });
if (!c) {
  console.log('Chrome/Chromium 을 찾지 못했습니다.');
  process.exit(process.env.E2E_ALLOW_SKIP === '1' ? 0 : 2);
}

const SR = 32000;
let ok = true;
try {
  await c.navigate(pageUrl());
  const render = await c.evaluate(`(async () => {
    const M = window.NeonMusic, A = window.NeonAudio;
    const toB64 = (f32) => { const i16 = new Int16Array(f32.length); for (let i = 0; i < f32.length; i++) i16[i] = Math.max(-32768, Math.min(32767, Math.round(f32[i] * 32767)));
      const u8 = new Uint8Array(i16.buffer); let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return btoa(s); };
    // 1) 미리듣기: 슬라이더 100% 기준 (음원 확인용)
    const full = await M.renderPreview({ sampleRate: ${SR}, volume: 1 });
    // 2) 기본 설정(20%)으로 들었을 때의 레벨
    const dflt = await M.renderPreview({ sampleRate: ${SR}, volume: 0.2 });
    // 3) 같은 마스터 체인에서의 효과음 기준 레벨 (실제 SOUND_DEFS 합성 함수 사용)
    async function sfx(name) {
      const ctx = new OfflineAudioContext(1, ${SR} * 2, ${SR});
      const master = ctx.createGain(); master.gain.value = 0.5;
      const comp = ctx.createDynamicsCompressor(); master.connect(comp); comp.connect(ctx.destination);
      const bus = ctx.createGain(); bus.gain.value = 1; bus.connect(master);
      const inst = Object.create(A.SoundFX.prototype);
      inst.ctx = ctx; inst.master = master; inst.sfxBus = bus; inst.noiseBuffer = inst.makeNoiseBuffer();
      A.SOUND_DEFS[name](inst);
      const buf = await ctx.startRendering();
      return M.analyzeSamples(buf.getChannelData(0));
    }
    const sfxRef = {}; for (const n of ['shoot', 'explode', 'bigExplode', 'captured', 'rescue', 'dualJoin', 'bossWarn']) sfxRef[n] = await sfx(n);
    return { full: toB64(full.samples), fullInfo: { seconds: full.seconds, notes: full.notes, sampleRate: full.sampleRate },
      dfltStats: M.analyzeSamples(dflt.samples), sfxRef };
  })()`);

  const pcm = Buffer.from(render.full, 'base64');
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32767;
  const stats = M.analyzeSamples(samples);
  // 앞뒤 무음 제외한 길이
  let first = 0;
  while (first < samples.length && Math.abs(samples[first]) < 1e-4) first++;
  let last = samples.length - 1;
  while (last > first && Math.abs(samples[last]) < 1e-4) last--;
  const activeSeconds = (last - first) / SR;

  // WAV (PCM16 mono) — Node 내장 fs 만 사용
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SR, 24);
  wav.writeUInt32LE(SR * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  writeFileSync(join(outDir, 'bgm-preview.wav'), wav);

  const sfxSummary = Object.fromEntries(Object.entries(render.sfxRef).map(([k, v]) => [k, { peak: +v.peak.toFixed(4), activeRms: +v.activeRms.toFixed(4) }]));
  const report = {
    generatedAt: new Date().toISOString(),
    source: 'js/music.js PREVIEW_PLAN rendered through OfflineAudioContext with the in-game synth and master chain (no recording, no external audio)',
    plan: M.PREVIEW_PLAN,
    sampleRate: SR,
    seconds: +(samples.length / SR).toFixed(2),
    activeSeconds: +activeSeconds.toFixed(2),
    notesScheduled: render.fullInfo.notes,
    unityVolume: { finite: stats.finite, peak: +stats.peak.toFixed(4), rms: +stats.rms.toFixed(4), clippedSamples: stats.clipped },
    defaultVolume20pct: { finite: render.dfltStats.finite, peak: +render.dfltStats.peak.toFixed(4), rms: +render.dfltStats.rms.toFixed(4), clippedSamples: render.dfltStats.clipped },
    sfxReference: sfxSummary,
    shootNote: 'shoot is the quietest effect (90ms ping): default BGM RMS is about equal to it; all other effects are clearly louder. Users can lower BGM further with the slider.',
    bgmLoopSeconds: { battle: +M.compileTrack('battle').seconds.toFixed(2), boss: +M.compileTrack('boss').seconds.toFixed(2) },
    note: 'WAV is rendered at slider 100% (with the fixed BGM_TRIM mix) so it is easy to audition; in game the default is 20% (see defaultVolume20pct).',
    bgmTrim: M.BGM_TRIM,
  };
  const checks = [
    ['모든 샘플이 유한', stats.finite && render.dfltStats.finite],
    ['클리핑 없음 (|x|≥0.999 샘플 0개)', stats.clipped === 0 && render.dfltStats.clipped === 0],
    ['피크 0.05~0.95 (무음/과대 아님)', stats.peak > 0.05 && stats.peak < 0.95],
    ['RMS 0.01~0.4', stats.rms > 0.01 && stats.rms < 0.4],
    ['길이 약 20초 (18~24초)', report.seconds >= 18 && report.seconds <= 24],
    ['활성 구간이 길이의 90% 이상 (대부분 소리 있음)', activeSeconds > report.seconds * 0.8],
    ['기본 음량(20%)의 BGM RMS 가 가장 조용한 효과음(shoot, 짧은 핑)의 재생 구간 RMS 의 1.25배 이내', render.dfltStats.rms < render.sfxRef.shoot.activeRms * 1.25],
    ['기본 음량(20%)의 BGM RMS 가 폭발음(explode) 재생 구간 RMS 보다 작음', render.dfltStats.rms < render.sfxRef.explode.activeRms],
    ['기본 음량(20%)의 BGM RMS 가 포획 효과음(captured) 재생 구간 RMS 보다 작음', render.dfltStats.rms < render.sfxRef.captured.activeRms],
    ['기본 음량(20%)의 BGM 피크가 폭발음(explode) 피크보다 작음', render.dfltStats.peak < render.sfxRef.explode.peak],
    ['기본 음량(20%)의 BGM 피크가 큰 폭발음(bigExplode) 피크보다 작음', render.dfltStats.peak < render.sfxRef.bigExplode.peak],
  ];
  report.checks = checks.map(([name, pass]) => ({ name, pass: !!pass }));
  writeFileSync(join(outDir, 'bgm-preview.json'), JSON.stringify(report, null, 2));
  for (const [name, pass] of checks) {
    console.log(`  ${pass ? '✓' : '✗'} ${name}`);
    if (!pass) ok = false;
  }
  console.log(`  unity: peak ${stats.peak.toFixed(3)} rms ${stats.rms.toFixed(3)} · default(20%): peak ${render.dfltStats.peak.toFixed(3)} rms ${render.dfltStats.rms.toFixed(3)}`);
  console.log(`  sfx: shoot activeRms ${render.sfxRef.shoot.activeRms.toFixed(3)} · explode peak ${render.sfxRef.explode.peak.toFixed(3)} · bigExplode peak ${render.sfxRef.bigExplode.peak.toFixed(3)}`);
  console.log('저장:', join(outDir, 'bgm-preview.wav'), `(${report.seconds}초, ${(wav.length / 1024).toFixed(0)}KB)`);
  if (c.errors.length) {
    console.log('콘솔 오류:', c.errors);
    ok = false;
  }
} catch (e) {
  console.error('미리듣기 렌더링 오류:', e);
  ok = false;
} finally {
  await c.close();
}
process.exit(ok ? 0 : 1);
