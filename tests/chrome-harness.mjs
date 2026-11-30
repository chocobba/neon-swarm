/*
 * 실제 헤드리스 Chrome/Chromium 을 DevTools 프로토콜로 조작하는 작은 도우미 (외부 npm 의존성 없음, Node 22+).
 * e2e-features.mjs 와 render-bgm-preview.mjs 가 공유합니다.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 기본은 로컬 index.html (file://). E2E_BASE_URL(예: 호스팅된 경로)을 주면 같은 시험을 그 주소에서 실행 */
export function pageUrl(query) {
  const base = process.env.E2E_BASE_URL || pathToFileURL(join(root, 'index.html')).href;
  return base + (query ? (base.includes('?') ? '&' : '?') + query : '');
}

export function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const pw = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pw)) {
    for (const d of readdirSync(pw).filter((n) => n.startsWith('chromium-')).sort().reverse()) {
      for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = join(pw, d, sub);
        if (existsSync(p)) return p;
      }
    }
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try {
      return execFileSync('which', [name], { encoding: 'utf8' }).trim();
    } catch {
      /* 다음 후보 */
    }
  }
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return existsSync(mac) ? mac : null;
}

const KEYS = {
  Space: { key: ' ', keyCode: 32, text: ' ' },
  ArrowLeft: { key: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', keyCode: 39 },
  KeyP: { key: 'p', keyCode: 80 },
  KeyM: { key: 'm', keyCode: 77 },
  KeyB: { key: 'b', keyCode: 66 },
  Escape: { key: 'Escape', keyCode: 27 },
  Enter: { key: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', keyCode: 9 },
};

/**
 * Chrome 을 띄우고 첫 페이지에 연결합니다. Chrome 이 없으면 null (호출자가 실패로 처리해야 함).
 * @param {{width?:number,height?:number,shotDir?:string,realAutoplayPolicy?:boolean}} [opts]
 */
export async function launch(opts = {}) {
  const chromePath = findChrome();
  if (!chromePath) return null;
  const profile = mkdtempSync(join(tmpdir(), 'neon-swarm-profile-'));
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      // 기본은 자동 재생 제한 해제(결정적 테스트). opts.realAutoplayPolicy 면 사용자 제스처 정책을 그대로 둔다.
      ...(opts.realAutoplayPolicy ? [] : ['--autoplay-policy=no-user-gesture-required']),
      '--allow-file-access-from-files',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      `--window-size=${opts.width || 1000},${opts.height || 900}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const wsUrl = await new Promise((res, rej) => {
    let buf = '';
    const timer = setTimeout(() => rej(new Error('Chrome DevTools 시작 시간 초과')), 20000);
    chrome.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        res(m[1]);
      }
    });
    chrome.on('exit', (code) => rej(new Error('Chrome exited: ' + code)));
  });
  const port = new URL(wsUrl).port;
  let target = null;
  for (let i = 0; i < 50 && !target; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = targets.find((t) => t.type === 'page');
    if (!target) await sleep(100);
  }
  if (!target) {
    chrome.kill('SIGKILL');
    throw new Error('Chrome 페이지 대상을 찾지 못했습니다');
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });

  let msgId = 0;
  const pending = new Map();
  const errors = [];
  const listeners = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push('console.error: ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push('log: ' + msg.params.entry.text + ' ' + (msg.params.entry.url || ''));
    listeners.forEach((fn) => fn(msg));
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++msgId;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('evaluate failed: ' + expr.slice(0, 120) + ' → ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const waitLoad = () =>
    new Promise((res) => {
      const fn = (m) => {
        if (m.method === 'Page.loadEventFired') {
          listeners.splice(listeners.indexOf(fn), 1);
          res();
        }
      };
      listeners.push(fn);
    });
  const key = (type, code) =>
    send('Input.dispatchKeyEvent', {
      type,
      code,
      key: KEYS[code].key,
      windowsVirtualKeyCode: KEYS[code].keyCode,
      ...(type === 'keyDown' && KEYS[code].text ? { text: KEYS[code].text } : {}),
    });
  const tap = async (code) => {
    await key('keyDown', code);
    await key('keyUp', code);
  };
  const shotDir = opts.shotDir || join(root, 'test-results');
  const screenshot = async (name) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    mkdirSync(shotDir, { recursive: true });
    const file = join(shotDir, name + '.png');
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  };
  /** 실제 마우스 클릭 (CSS 좌표). 요소 중심을 눌러 포커스 이동까지 실제 브라우저 동작을 재현 */
  const clickAt = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const clickSelector = async (sel) => {
    const pt = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!pt) throw new Error('요소 없음: ' + sel);
    await clickAt(pt.x, pt.y);
  };
  const setViewport = async (width, height, mobile, dpr) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr || 1, mobile: !!mobile });
    await send('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
  };
  const navigate = async (url) => {
    const loaded = waitLoad();
    await send('Page.navigate', { url });
    await loaded;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  const close = async () => {
    try {
      ws.close();
    } catch {
      /* 무시 */
    }
    chrome.kill('SIGKILL');
    await sleep(200);
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* 무시 */
    }
  };
  return { chromePath, send, evaluate, key, tap, screenshot, clickAt, clickSelector, setViewport, navigate, errors, close, sleep, shotDir };
}
