import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

function connectWebSocket(url) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    });
    req.on('error', reject);
    req.on('upgrade', (_res, sock) => {
      const handlers = { message: [] };
      let buffer = Buffer.alloc(0);
      let fragments = [];
      sock.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          if (buffer.length < 2) return;
          const fin = (buffer[0] & 0x80) !== 0;
          const opcode = buffer[0] & 0x0f;
          let length = buffer[1] & 0x7f;
          let offset = 2;
          if (length === 126) {
            if (buffer.length < 4) return;
            length = buffer.readUInt16BE(2);
            offset = 4;
          } else if (length === 127) {
            if (buffer.length < 10) return;
            length = Number(buffer.readBigUInt64BE(2));
            offset = 10;
          }
          if (buffer.length < offset + length) return;
          const payload = buffer.subarray(offset, offset + length);
          buffer = buffer.subarray(offset + length);
          if (opcode === 0x8) return sock.end();
          if (opcode === 0x1 || opcode === 0x0) {
            fragments.push(payload);
            if (fin) {
              const text = Buffer.concat(fragments).toString('utf8');
              fragments = [];
              handlers.message.forEach((fn) => fn({ data: text }));
            }
          }
        }
      });
      resolve({
        addEventListener(type, fn) {
          if (type === 'message') handlers.message.push(fn);
        },
        send(text) {
          const payload = Buffer.from(text, 'utf8');
          const mask = randomBytes(4);
          let header;
          if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
          else if (payload.length < 65536) {
            header = Buffer.alloc(4);
            header[0] = 0x81;
            header[1] = 0x80 | 126;
            header.writeUInt16BE(payload.length, 2);
          } else {
            header = Buffer.alloc(10);
            header[0] = 0x81;
            header[1] = 0x80 | 127;
            header.writeBigUInt64BE(BigInt(payload.length), 2);
          }
          const masked = Buffer.from(payload);
          for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4];
          sock.write(Buffer.concat([header, mask, masked]));
        },
        close() {
          sock.destroy();
        },
      });
    });
    req.end();
  });
}

export async function launchChromium() {
  const candidates = [process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  let executable;
  for (const candidate of candidates) {
    try { await fs.access(candidate); executable = candidate; break; } catch {}
  }
  if (!executable) throw new Error('Chrome/Chromium is required for reader/CMS browser verification');
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'mps-reader-cms-'));
  const port = 9800 + Math.floor(Math.random() * 800);
  const child = spawn(executable, ['--headless=new', '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--disable-crash-reporter',
    '--disable-breakpad', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  let socket;
  let target;
  const pending = new Map();
  let sequence = 0;
  let loadWaiters = [];
  const close = async () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Browser closed')); }
    pending.clear();
    if (socket) {
      socket.send(JSON.stringify({ id: ++sequence, method: 'Browser.close' }));
      await new Promise((resolve) => setTimeout(resolve, 400));
      socket.close();
    }
    if (child.exitCode === null && child.signalCode === null) child.kill();
    child.unref();
    if (path.dirname(path.resolve(profile)) !== path.resolve(os.tmpdir())) throw new Error('Unexpected browser profile cleanup path');
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }).catch(() => {});
  };
  try {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        target = (await response.json()).find((entry) => entry.type === 'page');
        if (target) break;
      } catch {}
      if (child.exitCode != null) throw new Error('Browser exited during startup');
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!target) throw new Error('Browser CDP startup timed out');
    socket = await connectWebSocket(target.webSocketDebuggerUrl);
    socket.addEventListener('message', (event) => {
      const result = JSON.parse(event.data);
      if (result.id && pending.has(result.id)) {
        const entry = pending.get(result.id);
        pending.delete(result.id);
        clearTimeout(entry.timer);
        result.error ? entry.reject(new Error(result.error.message)) : entry.resolve(result.result);
      } else if (result.method === 'Page.loadEventFired') {
        const waiters = loadWaiters; loadWaiters = [];
        waiters.forEach((resolve) => resolve());
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timed out: ${method}`)); }, 30000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.enable');
    await send('Runtime.enable');
    return {
      executable, send, targetId: target.id, close,
      async evaluate(expression) {
        const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      },
      async navigate(url) {
        let timer;
        const loaded = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Navigation timed out: ' + url)), 30000);
          loadWaiters.push(resolve);
        });
        try { await send('Page.navigate', { url }); await loaded; }
        finally { clearTimeout(timer); }
        await new Promise((resolve) => setTimeout(resolve, 150));
      },
      async viewport(width, height = 900) {
        await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
        await new Promise((resolve) => setTimeout(resolve, 100));
      },
    };
  } catch (error) { await close(); throw error; }
}
