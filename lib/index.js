import { defineTool } from '@deepseek-ai/dsh-tools';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { HuaweiClient, HuaweiError, summarizeItem, isFolderItem } from './client.js';
import { parseCookieText, assertCloudSessionCookies } from './cookies.js';
import { signInWithBrowser, defaultProfileDir, findBrowser } from './browser-login.js';

export const name = 'dsh-huawei-cloud-space';
export const inject = ['tools', 'credentials', 'workingDirectory'];

const TOOL_NAME = 'hwcloud_space';
const CREDENTIAL_KEY = 'dsh-huawei-cloud-space/session';
const DOWNLOAD_DIR = 'huawei-cloud-downloads';

/** 同一时间只允许一个浏览器登录流程。 */
let loginInFlight = false;

function result(action, ok, message, data = {}) {
  return { ok, action, message, data };
}

function abortError(signal) {
  if (signal?.aborted) {
    const err = new Error('操作已取消');
    err.name = 'AbortError';
    return err;
  }
  return null;
}

async function workspaceDir(ctx, exec) {
  try {
    if (ctx.workingDirectory?.ensure) {
      const wd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
      if (typeof wd === 'string' && wd) return wd;
      if (wd && typeof wd === 'object') {
        if (typeof wd.cwd === 'string' && wd.cwd) return wd.cwd;
        if (typeof wd.path === 'string' && wd.path) return wd.path;
        if (typeof wd.workingDirectory === 'string' && wd.workingDirectory) return wd.workingDirectory;
      }
    }
  } catch { /* 回退到进程工作目录 */ }
  return process.cwd();
}

async function loadSession(ctx) {
  let rec;
  try { rec = await ctx.credentials.readRecord(CREDENTIAL_KEY); } catch (err) {
    throw new HuaweiError(`读取华为云空间登录凭据失败：${err?.message || err}`, { kind: 'credentials' });
  }
  if (!rec || rec.kind !== 'grant' || !rec.payload || typeof rec.payload !== 'object') return null;
  const payload = rec.payload;
  if (!payload.cookies || typeof payload.cookies !== 'object') return null;
  return {
    cookies: { ...payload.cookies },
    deviceId: typeof payload.deviceId === 'string' ? payload.deviceId : '',
    accountName: typeof payload.accountName === 'string' ? payload.accountName : '',
    updatedAt: typeof payload.updatedAt === 'number' ? payload.updatedAt : 0,
  };
}

async function saveSession(ctx, session) {
  const payload = {
    cookies: { ...session.cookies },
    deviceId: session.deviceId || '',
    accountName: session.accountName || '',
    updatedAt: Date.now(),
  };
  let current = null;
  try { current = await ctx.credentials.readRecord(CREDENTIAL_KEY); } catch { current = null; }
  if (current && current.kind && current.kind !== 'grant') {
    try { await ctx.credentials.deleteRecord(CREDENTIAL_KEY); } catch { /* ignore */ }
  }
  await ctx.credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'grant', payload }));
  session.updatedAt = payload.updatedAt;
}

function makeClient(ctx, session) {
  return new HuaweiClient({
    cookies: session.cookies,
    deviceId: session.deviceId,
    accountName: session.accountName,
    onCookiesChange: async (cookies) => {
      session.cookies = cookies;
      await saveSession(ctx, session);
    },
  });
}

/** 确保已有设备 ID（没有就调用 getHomeData 获取）。 */
async function ensureDeviceId(ctx, session, client, signal) {
  if (!session.deviceId) {
    await client.init({ signal });
    if (client.deviceId) session.deviceId = client.deviceId;
    if (!session.accountName && client.accountName) session.accountName = client.accountName;
    await saveSession(ctx, session);
  }
}

async function requireClient(ctx, signal) {
  const session = await loadSession(ctx);
  if (!session) {
    throw new HuaweiError('尚未登录华为云空间。请先执行 action=login（打开窗口扫码/登录）或 action=import_cookies（导入浏览器 Cookie）。', { kind: 'auth', code: 401 });
  }
  const client = makeClient(ctx, session);
  await ensureDeviceId(ctx, session, client, signal);
  return { session, client };
}

function safeFileName(name) {
  let s = String(name || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/, '');
  if (!s || s === '.' || s === '..') s = 'download';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(s)) s = `_${s}`;
  return s;
}

function describeError(err) {
  if (err instanceof HuaweiError) {
    if (err.kind === 'auth' && err.code === 401) return '登录已失效，请重新执行 action=login（或 import_cookies）。';
    if (err.kind === 'auth' && err.code === 402) return '华为认为当前设备未受信任，请执行 action=login 并在弹出的窗口里完成短信/设备验证。';
    return err.message;
  }
  if (err?.name === 'AbortError') return '操作已取消或超时。';
  return err?.message || String(err);
}

function parseIds(input) {
  if (input === undefined || input === null) return [];
  const raw = Array.isArray(input) ? input : String(input).split(/[,\n，、\s]+/);
  return raw.map((s) => String(s).trim()).filter(Boolean);
}

export function apply(ctx, _config = {}) {
  async function resolveTarget(client, p, signal) {
    const res = await client.resolve(p, { signal });
    if (res.item) return { ...res, item: res.item };
    if (/^id:/i.test(String(p || '').trim())) {
      const found = await client.findById(res.id, { signal });
      return { ...res, item: found, type: found ? (isFolder(found) ? 'folder' : 'file') : 'unknown' };
    }
    return res;
  }

  function isFolder(item) {
    return isFolderItem(item);
  }

  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: [
      '华为云空间（华为云盘）文件管理工具。',
      '第一次使用先调用 action=status；未登录时用 action=login 打开专用 Edge/Chrome 登录窗口，用户扫码或密码登录后插件只读取 cloud.huawei.com 的 Cookie（不接触密码）；',
      '也可以用 action=import_cookies 导入用户浏览器里 cloud.huawei.com 的 Cookie 字符串/JSON。',
      '路径用 / 开头（如 /文档/报告.pdf），也可以直接用 id:<文件ID>。',
      '支持：list 列目录、search 按名称搜索、info 看详情、download 下载到工作区、upload 上传本地文件、mkdir 建文件夹、move 移动、rename 重命名、delete 移入回收站、restore 恢复回收站文件、space 查容量。',
      'download/upload 的本地路径相对于当前工作区；本地路径参数名分别是 save_path / local_path。',
    ].join(' '),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'login', 'import_cookies', 'logout', 'list', 'search', 'info', 'download', 'upload', 'mkdir', 'move', 'rename', 'delete', 'restore', 'space'],
        description: '要执行的操作。',
      },
      path: {
        type: 'string',
        description: '云盘路径（以 / 开头，根为 /）或 id:<文件ID>。list/info/download/move/rename/delete 时是目标；upload/mkdir 时是所在文件夹（mkdir 不传 name 时则是新文件夹的完整路径）。',
      },
      to: {
        type: 'string',
        description: 'move 的目标文件夹路径（或 id:<ID>）。',
      },
      name: {
        type: 'string',
        description: 'rename 的新名称；upload 时覆盖云端文件名；mkdir 时配合 path 作为父文件夹、创建该名称的子文件夹。',
      },
      query: {
        type: 'string',
        description: 'search 的搜索关键词（不区分大小写的名称包含匹配）。',
      },
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: '文件 ID 列表（delete/restore/move 可批量；rename 只取第一个）。与 path 可同时使用。',
      },
      cursor: {
        type: 'string',
        description: 'list 下一页的翻页游标（来自上一次返回的 data.nextCursor）；restore 时可选。',
      },
      local_path: {
        type: 'string',
        description: 'upload 要上传的本地文件路径（相对工作区或绝对路径）。',
      },
      save_path: {
        type: 'string',
        description: 'download 保存到本地的路径（相对工作区或绝对路径）；省略则保存到工作区 huawei-cloud-downloads/ 下。',
      },
      cookie: {
        type: 'string',
        description: 'import_cookies 的 Cookie：可以是 a=1; b=2 字符串、Chrome/Edge 扩展导出的 JSON 数组，或本地 .json/.txt 文件路径。',
      },
      timeout_seconds: {
        type: 'number',
        description: 'login 等待用户完成登录的秒数，默认 300，范围 30-900。',
      },
      reset_profile: {
        type: 'boolean',
        description: 'login 前清空专用浏览器配置目录（切换华为账号、或登录状态异常时使用）。',
      },
      max_depth: {
        type: 'number',
        description: 'search 的目录扫描深度，默认 5，范围 1-8。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          message: { type: 'string', required: true },
          data: { type: 'object', additionalProperties: true, required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.ok ? '成功' : '失败'} · ${value.action}\n${value.message}` +
          (value.data && Object.keys(value.data).length > 0 ? `\n${JSON.stringify(value.data, null, 2)}` : ''),
      }],
    },
    timeoutMs: 20 * 60 * 1000,
    execute: async (args, exec) => {
      const action = String(args.action || '').trim();
      const signal = exec.signal;
      try {
        if (!action) return result('unknown', false, '缺少 action 参数。');

        if (action === 'login') {
          if (loginInFlight) {
            return result(action, false, '已有一个华为云空间登录流程在进行中，请在浏览器窗口完成它后再试。');
          }
          loginInFlight = true;
          try {
            const timeoutSeconds = Math.min(900, Math.max(30, Number(args.timeout_seconds) || 300));
            const login = await signInWithBrowser({
              signal,
              timeoutMs: timeoutSeconds * 1000,
              resetProfile: Boolean(args.reset_profile),
            });
            assertCloudSessionCookies(login.cookies);
            const session = { cookies: login.cookies, deviceId: '', accountName: '', updatedAt: 0 };
            const client = makeClient(ctx, session);
            await client.init({ signal });
            session.deviceId = client.deviceId || '';
            session.accountName = client.accountName || '';
            await saveSession(ctx, session);
            return result(action, true,
              `登录成功${session.accountName ? `：${session.accountName}` : ''}，已保存登录状态（Cookie 加密保存在 DSH 凭据里）。`,
              {
                loggedIn: true,
                accountName: session.accountName,
                browserProfile: login.profileDir,
                note: '之后可以直接用 list/search/download/upload 等操作；登录 Cookie 过期后再执行 login 即可。',
              });
          } finally {
            loginInFlight = false;
          }
        }

        if (action === 'import_cookies') {
          let cookieText = typeof args.cookie === 'string' ? args.cookie.trim() : '';
          if (!cookieText) return result(action, false, '缺少 cookie 参数：请粘贴 cloud.huawei.com 的 Cookie，或提供 Cookie 文件路径。');
          if (!cookieText.includes('=') && !cookieText.startsWith('[') && !cookieText.startsWith('{')) {
            try {
              const st = await fsp.stat(cookieText);
              if (st.isFile()) cookieText = await fsp.readFile(cookieText, 'utf8');
            } catch { /* 按纯文本 Cookie 处理 */ }
          }
          const cookies = parseCookieText(cookieText);
          assertCloudSessionCookies(cookies);
          const session = { cookies, deviceId: '', accountName: '', updatedAt: 0 };
          const client = makeClient(ctx, session);
          await client.init({ signal });
          session.deviceId = client.deviceId || '';
          session.accountName = client.accountName || '';
          await saveSession(ctx, session);
          return result(action, true,
            `Cookie 已导入并验证通过${session.accountName ? `：${session.accountName}` : ''}。`,
            { loggedIn: true, accountName: session.accountName });
        }

        if (action === 'logout') {
          try { await ctx.credentials.deleteRecord(CREDENTIAL_KEY); } catch { /* 记录不存在也无妨 */ }
          return result(action, true, '已清除本插件保存的华为云空间登录状态。');
        }

        if (action === 'status') {
          const session = await loadSession(ctx);
          if (!session) {
            return result(action, true, '尚未登录华为云空间。请执行 action=login（或 import_cookies）。', { loggedIn: false, state: 'not_logged_in' });
          }
          const client = makeClient(ctx, session);
          try {
            await client.init({ signal });
            if (client.deviceId) session.deviceId = client.deviceId;
            if (client.accountName) session.accountName = client.accountName;
            await saveSession(ctx, session);
            return result(action, true,
              `已登录华为云空间${session.accountName ? `：${session.accountName}` : ''}。`,
              {
                loggedIn: true,
                state: 'ok',
                accountName: session.accountName,
                loginSecLevel: session.cookies.loginSecLevel || null,
                sessionSavedAt: session.updatedAt ? new Date(session.updatedAt).toISOString() : null,
              });
          } catch (err) {
            if (err instanceof HuaweiError && err.kind === 'auth' && err.code === 401) {
              await ctx.credentials.deleteRecord(CREDENTIAL_KEY).catch(() => {});
              return result(action, true, '华为云空间登录已过期，请重新执行 action=login（或 import_cookies）。', { loggedIn: false, state: 'expired' });
            }
            if (err instanceof HuaweiError && err.kind === 'auth' && err.code === 402) {
              return result(action, true, '当前登录状态有效，但华为认为设备未受信任：请执行 action=login 并在窗口里完成短信/设备验证。', { loggedIn: false, state: 'device_untrusted' });
            }
            throw err;
          }
        }

        if (action === 'space') {
          const { session, client } = await requireClient(ctx, signal);
          const info = await client.getSpaceInfo({ signal });
          return result(action, true, `云空间容量信息${session.accountName ? `（${session.accountName}）` : ''}。`, {
            accountName: session.accountName || null,
            source: info.source,
            fields: info.fields,
          });
        }

        if (action === 'list') {
          const { client } = await requireClient(ctx, signal);
          const p = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '/';
          const target = await client.resolve(p, { signal });
          if (target.item && !isFolder(target.item)) {
            return result(action, true, `「${target.displayPath}」是文件，不是文件夹；用 action=info 或 download。`, {
              path: target.displayPath, type: 'file', file: summarizeItem(target.item),
            });
          }
          const page = await client.queryFiles({ folderId: target.id, folderFlag: 3, cursor: args.cursor || '', signal });
          const files = page.files.map((f) => ({
            ...summarizeItem(f),
            path: `${target.displayPath === '/' ? '' : target.displayPath}/${f.fileName || f.id}`,
          }));
          return result(action, true,
            `「${target.displayPath}」共 ${files.length} 项${page.nextCursor ? '（还有下一页）' : ''}。`,
            { path: target.displayPath, folderId: target.id, files, nextCursor: page.nextCursor || null });
        }

        if (action === 'search') {
          const { client } = await requireClient(ctx, signal);
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (!query) return result(action, false, 'search 需要 query 参数。');
          const maxDepth = Math.min(8, Math.max(1, Number(args.max_depth) || 5));
          const start = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '/';
          const found = await client.search(query, { startPath: start, maxDepth, signal });
          return result(action, true,
            `搜索「${query}」找到 ${found.results.length} 项${found.truncated ? '（结果或扫描范围已截断）' : ''}。`,
            { query, startPath: start, results: found.results, truncated: found.truncated });
        }

        if (action === 'info') {
          const { client } = await requireClient(ctx, signal);
          const p = typeof args.path === 'string' ? args.path.trim() : '';
          if (!p) return result(action, false, 'info 需要 path（或 id:<ID>）。');
          const target = await resolveTarget(client, p, signal);
          if (!target.item) {
            return result(action, false, `找不到「${p}」对应的文件或文件夹（可能已被删除，或 ID 不在前 5 层目录内）。`);
          }
          const item = target.item;
          return result(action, true, `文件详情：${item.fileName || p}`, {
            path: item.__path || target.displayPath,
            file: {
              ...summarizeItem(item),
              sha256: item.sha256 || null,
              hasThumbnail: Boolean(item.thumbnailDownloadLink || item.smallThumbnailDownloadLink),
            },
          });
        }

        if (action === 'download') {
          const { client } = await requireClient(ctx, signal);
          const p = typeof args.path === 'string' ? args.path.trim() : '';
          if (!p) return result(action, false, 'download 需要 path（或 id:<ID>）。');
          const target = await resolveTarget(client, p, signal);
          if (!target.item) return result(action, false, `找不到要下载的文件：${p}`);
          if (isFolder(target.item)) return result(action, false, '不能直接下载文件夹；请下载文件夹里的单个文件。');
          const fileName = target.item.fileName || `file-${target.id}`;
          const cwd = await workspaceDir(ctx, exec);
          let savePath;
          if (typeof args.save_path === 'string' && args.save_path.trim()) {
            const raw = args.save_path.trim();
            const abs = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
            let existing = null;
            try { existing = await fsp.stat(abs); } catch { existing = null; }
            if ((existing && existing.isDirectory()) || /[\\/]$/.test(raw)) {
              savePath = path.join(abs, safeFileName(fileName));
            } else {
              savePath = abs;
            }
          } else {
            savePath = path.join(cwd, DOWNLOAD_DIR, safeFileName(fileName));
          }
          const dl = await client.downloadFile({ fileId: target.item.id, item: target.item, savePath, signal });
          return result(action, true, `已下载「${fileName}」到本地（${dl.size} 字节）。`, {
            cloudPath: target.item.__path || target.displayPath,
            fileName,
            savedPath: dl.path,
            size: dl.size,
          });
        }

        if (action === 'upload') {
          const { client } = await requireClient(ctx, signal);
          const local = typeof args.local_path === 'string' ? args.local_path.trim() : '';
          if (!local) return result(action, false, 'upload 需要 local_path（要上传的本地文件）。');
          const cwd = await workspaceDir(ctx, exec);
          const localAbs = path.isAbsolute(local) ? local : path.resolve(cwd, local);
          let stat;
          try { stat = await fsp.stat(localAbs); } catch { return result(action, false, `本地文件不存在：${localAbs}`); }
          if (!stat.isFile()) return result(action, false, `本地路径不是文件：${localAbs}`);
          const parentRaw = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '/';
          const parent = await client.resolve(parentRaw, { signal });
          if (parent.item && !isFolder(parent.item)) return result(action, false, `上传目标「${parent.displayPath}」不是文件夹。`);
          if (parent.type === 'file') return result(action, false, `上传目标「${parent.displayPath}」不是文件夹。`);
          const uploaded = await client.uploadFile({
            filePath: localAbs,
            parentId: parent.id,
            fileName: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined,
            signal,
          });
          return result(action, true,
            `已上传「${uploaded.fileName}」到云盘「${parent.displayPath}」。${uploaded.warning ? `注意：${uploaded.warning}` : ''}`,
            {
              file: {
                id: uploaded.id,
                name: uploaded.fileName,
                size: uploaded.size,
                sha256: uploaded.sha256,
                type: 'file',
                parentFolder: parent.id,
              },
              cloudPath: `${parent.displayPath === '/' ? '' : parent.displayPath}/${uploaded.fileName}`,
              localPath: localAbs,
              warning: uploaded.warning || null,
            });
        }

        if (action === 'mkdir') {
          const { client } = await requireClient(ctx, signal);
          let parentRaw = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '/';
          let folderName = typeof args.name === 'string' ? args.name.trim() : '';
          if (folderName) {
            parentRaw = parentRaw || '/';
          } else {
            const norm = (parentRaw || '/').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
            if (norm === '/' || !norm.trim()) return result(action, false, 'mkdir 需要 path="/父目录/新文件夹" 或同时提供 path 和 name。');
            const trimmed = norm.replace(/\/+$/, '');
            const idx = trimmed.lastIndexOf('/');
            folderName = trimmed.slice(idx + 1).trim();
            parentRaw = trimmed.slice(0, idx) || '/';
            if (!folderName) return result(action, false, '无法从 path 解析出新文件夹名称。');
          }
          const parent = await client.resolve(parentRaw, { signal });
          if (parent.item && !isFolder(parent.item)) return result(action, false, `父路径「${parent.displayPath}」不是文件夹。`);
          if (parent.type === 'file') return result(action, false, `父路径「${parent.displayPath}」不是文件夹。`);
          const folder = await client.createFolder({ parentId: parent.id, name: folderName, signal });
          return result(action, true, `已在「${parent.displayPath}」创建文件夹「${folderName}」。`, {
            folder: { name: folder.name || folderName, id: folder.id || null, type: 'folder' },
            cloudPath: `${parent.displayPath === '/' ? '' : parent.displayPath}/${folderName}`,
          });
        }

        if (action === 'move' || action === 'rename' || action === 'delete') {
          const { client } = await requireClient(ctx, signal);
          const ids = parseIds(args.ids);
          const p = typeof args.path === 'string' ? args.path.trim() : '';
          /** @type {{id: string, name?: string, path?: string, version?: number}[]} */
          const targets = [];
          for (const id of ids) targets.push({ id });
          if (p) {
            const res = await client.resolve(p, { signal });
            if (res.item) {
              targets.push({ id: res.item.id, name: res.item.fileName, path: res.displayPath, version: res.item.version ?? res.item.baseVersion });
            } else if (/^id:/i.test(p)) {
              targets.push({ id: res.id });
            } else {
              return result(action, false, `找不到路径：${p}`);
            }
          }
          if (targets.length === 0) return result(action, false, `${action} 需要 path（或 id:<ID>）或 ids。`);

          if (action === 'rename') {
            if (targets.length !== 1) return result(action, false, 'rename 一次只能重命名一个文件或文件夹。');
            const newName = typeof args.name === 'string' ? args.name.trim() : '';
            if (!newName) return result(action, false, 'rename 需要 name（新名称）。');
            const renamed = await client.renameFile({ fileId: targets[0].id, name: newName, signal });
            return result(action, true, `已重命名为「${newName}」。`, { file: renamed, id: targets[0].id });
          }

          if (action === 'move') {
            const to = typeof args.to === 'string' ? args.to.trim() : '';
            if (!to) return result(action, false, 'move 需要 to（目标文件夹路径）。');
            const dest = await client.resolve(to, { signal });
            if (dest.item && !isFolder(dest.item)) return result(action, false, `目标「${dest.displayPath}」不是文件夹。`);
            if (dest.type === 'file') return result(action, false, `目标「${dest.displayPath}」不是文件夹。`);
            const moved = await client.moveFiles({ ids: targets.map((t) => t.id), destId: dest.id, signal });
            return result(action, true,
              `移动完成：成功 ${moved.successList.length} 个${moved.failList.length ? `，失败 ${moved.failList.length} 个` : ''}。`,
              { to: dest.displayPath, successList: moved.successList, failList: moved.failList });
          }

          // delete：协议需要每个文件的 baseVersion；列表里有就用，否则默认 1。
          const items = [];
          for (const t of targets) {
            let version = t.version;
            if (version === undefined) {
              const found = await client.findById(t.id, { signal, maxDepth: 3, maxFolders: 60 }).catch(() => null);
              if (found) {
                t.name = t.name || found.fileName;
                t.path = t.path || found.__path;
                version = found.version ?? found.baseVersion;
              }
            }
            items.push({ id: t.id, baseVersion: version ?? 1 });
          }
          const deleted = await client.deleteFiles({ items, signal });
          return result(action, true,
            `已移入回收站：成功 ${deleted.successList.length} 个${deleted.failList.length ? `，失败 ${deleted.failList.length} 个` : ''}。`,
            {
              targets: targets.map((t) => ({ id: t.id, name: t.name || null, path: t.path || null })),
              successList: deleted.successList,
              failList: deleted.failList,
              note: '删除是移入回收站，可用 action=restore 配合 ids 恢复。',
            });
        }

        if (action === 'restore') {
          const { client } = await requireClient(ctx, signal);
          const ids = parseIds(args.ids);
          if (ids.length === 0) return result(action, false, 'restore 需要 ids（回收站里的文件 ID 列表）。');
          const restored = await client.restoreFiles({ ids, cursor: args.cursor || '', signal });
          return result(action, true,
            `恢复完成：成功 ${restored.successList.length} 个${restored.failList.length ? `，失败 ${restored.failList.length} 个` : ''}。`,
            restored);
        }

        return result(action, false, `不支持的 action：${action}`);
      } catch (err) {
        if (err instanceof HuaweiError && err.kind === 'auth' && err.code === 401) {
          await ctx.credentials.deleteRecord(CREDENTIAL_KEY).catch(() => {});
          return result(action, false, describeError(err), { authRequired: true, errorCode: 401 });
        }
        if (err instanceof HuaweiError && err.kind === 'auth' && err.code === 402) {
          return result(action, false, describeError(err), { authRequired: true, errorCode: 402 });
        }
        return result(action, false, describeError(err), {
          errorCode: err?.code ?? null,
          kind: err?.kind || 'error',
        });
      }
    },
  }));
}
