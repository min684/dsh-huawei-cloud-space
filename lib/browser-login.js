/**
 * 华为云空间登录：打开一个专用 Edge/Chrome 配置目录，让用户亲手完成扫码/密码/短信验证，
 * 插件通过本机 DevTools 协议读取 cloud.huawei.com 的 Cookie，再保存到 DSH 凭据服务。
 * 插件绝不接触用户的华为账号密码。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CDPConnection } from './cdp.js';
import { isLoggedInCookies, pickCloudCookies } from './cookies.js';

const LOGIN_URL = 'https://cloud.huawei.com/home';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 寻找可用的 Chromium 系浏览器（优先 Edge）。 */
export function findBrowser() {
  const env = process.env.DSH_HWCLOUD_BROWSER || process.env.HWCLOUD_BROWSER;
  if (env && fs.existsSync(env)) return env;
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 登录专用浏览器配置目录（不碰用户日常浏览器数据）。 */
export function defaultProfileDir() {
  if (process.env.DSH_HWCLOUD_PROFILE_DIR) return process.env.DSH_HWCLOUD_PROFILE_DIR;
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'dsh-huawei-cloud-space', 'edge-profile');
}

async function fetchJson(url, timeoutMs = 5000) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function waitForDevToolsPort(portFile, child, deadline) {
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('浏览器进程提前退出，未能建立登录窗口（可能配置目录被另一个浏览器实例占用）');
    }
    try {
      const text = await fsp.readFile(portFile, 'utf8');
      const first = text.split(/\r?\n/)[0]?.trim();
      if (first && /^\d+$/.test(first)) return Number(first);
    } catch { /* 尚未生成 */ }
    await sleep(200);
  }
  throw new Error('等待浏览器调试端口超时（20 秒）。请关闭残留的登录窗口后重试。');
}

async function findPageTarget(port, deadline) {
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 3000);
      const pages = Array.isArray(list) ? list.filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) : [];
      if (pages.length > 0) {
        const cloud = pages.find((p) => typeof p.url === 'string' && p.url.includes('cloud.huawei.com'));
        return cloud || pages[0];
      }
    } catch (err) { lastErr = err; }
    await sleep(250);
  }
  throw new Error(`无法连接登录窗口的调试接口${lastErr ? `：${lastErr.message}` : ''}`);
}

async function getAllCookies(cdp) {
  const res = await cdp.send('Network.getAllCookies', {}, 10000);
  return Array.isArray(res.cookies) ? res.cookies : [];
}

async function closeBrowser(cdp, child) {
  try { await cdp?.send('Browser.close', {}, 1500); } catch { /* 关闭时连接可能先断 */ }
  try { cdp?.close(); } catch { /* ignore */ }
  if (child && child.exitCode === null) {
    await sleep(400);
    if (child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
  }
}

/**
 * 打开浏览器并等待用户在窗口里完成登录，返回 cloud.huawei.com 的 Cookie。
 * @param {object} opts
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.resetProfile] 清除专用配置目录（切换账号/清掉坏状态）
 * @param {string} [opts.browserPath]
 * @param {string} [opts.profileDir]
 * @param {(msg: string) => void} [opts.log]
 * @returns {Promise<{ cookies: Record<string,string>, profileDir: string, browser: string }>}
 */
export async function signInWithBrowser(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 300000;
  const log = opts.log || (() => {});
  const browser = opts.browserPath || findBrowser();
  if (!browser) {
    throw new Error('找不到 Microsoft Edge 或 Google Chrome，无法打开登录窗口。请安装 Edge，或设置环境变量 DSH_HWCLOUD_BROWSER 指向浏览器可执行文件；也可以用 action=import_cookies。');
  }
  const profileDir = opts.profileDir || defaultProfileDir();
  if (opts.resetProfile) {
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
  await fsp.mkdir(profileDir, { recursive: true });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  await fsp.rm(portFile, { force: true }).catch(() => {});

  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-features=msEdgeFirstRunExperience',
    '--start-maximized',
    LOGIN_URL,
  ];
  if (process.env.DSH_HWCLOUD_HEADLESS === '1' || opts.headless) args.unshift('--headless=new');

  log('正在打开华为云空间登录窗口…');
  const child = spawn(browser, args, { stdio: 'ignore', windowsHide: true });
  let spawnError = null;
  child.once('error', (err) => { spawnError = err; });

  const deadline = Date.now() + timeoutMs;
  let cdp = null;
  try {
    if (opts.signal?.aborted) throw new Error('登录被取消');
    const port = await waitForDevToolsPort(portFile, child, Date.now() + Math.min(20000, Math.max(5000, timeoutMs)));
    if (spawnError) throw spawnError;
    const target = await findPageTarget(port, Date.now() + 15000);
    cdp = await CDPConnection.connect(target.webSocketDebuggerUrl, { timeoutMs: 15000 });
    try { await cdp.send('Network.enable', {}, 5000); } catch { /* 无需 enable 也能 getAllCookies */ }

    log('请在浏览器窗口里登录华为账号（扫码/密码/短信验证均可）。本窗口只用于读取 cloud.huawei.com 的 Cookie。');
    let lastLoggedState = false;
    while (Date.now() < deadline) {
      if (opts.signal?.aborted) throw new Error('登录被取消');
      if (child.exitCode !== null) throw new Error('登录窗口被关闭，登录未完成。');
      let all;
      try {
        all = await getAllCookies(cdp);
      } catch (err) {
        if (child.exitCode !== null) throw new Error('登录窗口被关闭，登录未完成。');
        throw new Error(`读取登录状态失败：${err.message}`);
      }
      const cloud = pickCloudCookies(all);
      const logged = isLoggedInCookies(cloud);
      if (logged && !lastLoggedState) {
        log('检测到已登录，正在等待页面写入完整会话 Cookie…');
      }
      lastLoggedState = logged;
      if (logged) {
        // 等待前端 JS 把 loginSecLevel / functionSupport / shareToken 等补齐并稳定
        await sleep(1800);
        const fresh = pickCloudCookies(await getAllCookies(cdp));
        if (isLoggedInCookies(fresh)) {
          return { cookies: fresh, profileDir, browser };
        }
      }
      await sleep(1200);
    }
    throw new Error(
      `等待登录超时（${Math.round(timeoutMs / 1000)} 秒）。请确认已在登录窗口完成登录；` +
      '若仍然失败，可用 action=import_cookies 粘贴浏览器里 cloud.huawei.com 的 Cookie。'
    );
  } finally {
    await closeBrowser(cdp, child);
  }
}
