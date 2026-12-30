/**
 * 华为云空间（华为云盘）HTTP 客户端。
 * 协议参考公开抓包整理的开源项目 ehuaner/Cloud-Space-API（cloud_space_huawei），
 * 这里用纯 Node fetch 实现，不依赖 Python/requests。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const CLOUD_ORIGIN = 'https://cloud.huawei.com';
export const FOLDER_MIME = 'application/vnd.huawei-apps.folder';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 Edg/147.0.0.0';
const PAGE_CAP = 40;

export class HuaweiError extends Error {
  /**
   * @param {string} message
   * @param {{code?: number|string|null, kind?: string, detail?: unknown}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'HuaweiError';
    this.code = info.code ?? null;
    this.kind = info.kind || 'api';
    this.detail = info.detail ?? null;
  }
}

export function makeTraceId(prefix = '00001') {
  const sec = Math.floor(Date.now() / 1000);
  let rand = '';
  for (let i = 0; i < 8; i++) rand += String(1 + Math.floor(Math.random() * 9));
  return `${prefix}_02_${sec}_${rand}`;
}

function extractCode(body) {
  if (!body || typeof body !== 'object') return undefined;
  if ('code' in body) return body.code;
  if (body.Result && typeof body.Result === 'object' && 'code' in body.Result) return body.Result.code;
  if (body.result && typeof body.result === 'object') {
    if ('resultCode' in body.result) return body.result.resultCode;
    if ('code' in body.result) return body.result.code;
  }
  return undefined;
}

/** 深度查找响应里的某个键（getHomeData 的字段层级不完全固定）。 */
function findDeep(obj, key, depth = 4) {
  if (!obj || typeof obj !== 'object' || depth < 0) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') {
      const found = findDeep(value, key, depth - 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function collectSpaceFields(obj, out = {}, depth = 0, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || depth > 5 || seen.has(obj)) return out;
  seen.add(obj);
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v))) {
      if (/(space|storage|quota|capacity|used|total|remain|free)/i.test(k)) out[k] = v;
    } else if (v && typeof v === 'object') {
      collectSpaceFields(v, out, depth + 1, seen);
    }
  }
  return out;
}

const MIME_BY_EXT = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.htm': 'text/html', '.xml': 'application/xml', '.yaml': 'text/yaml', '.yml': 'text/yaml',
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.zip': 'application/zip', '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
  '.mov': 'video/quicktime', '.apk': 'application/vnd.android.package-archive',
};

export function guessMime(fileName) {
  return MIME_BY_EXT[path.extname(fileName || '').toLowerCase()] || 'application/octet-stream';
}

export function isFolderItem(item) {
  return Boolean(item) && (item.mimeType === FOLDER_MIME || item.type === FOLDER_MIME);
}

function normalizePath(input) {
  if (typeof input !== 'string') return '/';
  let p = input.trim().replace(/\\/g, '/');
  if (!p) return '/';
  if (!p.startsWith('/')) p = `/${p}`;
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

/** 输出给模型看的精简文件信息（去掉巨大的下载链接字段）。 */
export function summarizeItem(item) {
  if (!item || typeof item !== 'object') return null;
  const isFolder = isFolderItem(item);
  return {
    id: item.id,
    name: item.fileName ?? item.name ?? '',
    type: isFolder ? 'folder' : 'file',
    size: typeof item.size === 'number' ? item.size : (item.size != null ? Number(item.size) : null),
    mimeType: item.mimeType || (isFolder ? FOLDER_MIME : undefined),
    editedTime: item.editedTime ?? null,
    createdTime: item.createdTime ?? null,
    parentFolder: item.parentFolder ?? null,
  };
}

export class HuaweiClient {
  /**
   * @param {object} opts
   * @param {Record<string,string>} opts.cookies cloud.huawei.com 的 Cookie
   * @param {string} [opts.deviceId]
   * @param {string} [opts.accountName]
   * @param {(cookies: Record<string,string>) => void|Promise<void>} [opts.onCookiesChange]
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor(opts = {}) {
    if (!opts.cookies || typeof opts.cookies !== 'object') {
      throw new HuaweiError('缺少 cloud.huawei.com 的 Cookie，请先登录华为云空间。', { kind: 'auth', code: 401 });
    }
    this.cookies = { ...opts.cookies };
    this.deviceId = opts.deviceId || '';
    this.accountName = opts.accountName || '';
    this.onCookiesChange = opts.onCookiesChange || null;
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('当前 Node 不支持 fetch（需要 Node 18+）');
    }
    this.persistError = null;
  }

  _cookieHeader() {
    return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  _moduleHeaders(extra = {}) {
    const headers = {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Origin': CLOUD_ORIGIN,
      'Referer': `${CLOUD_ORIGIN}/home`,
      'User-Agent': UA,
      'Cookie': this._cookieHeader(),
      'csrftoken': this.cookies.CSRFToken || '',
      'userid': this.cookies.userId || '',
      'x-hw-device-category': 'Web',
      'x-hw-os-brand': 'Web',
      'x-hw-client-mode': 'frontend',
      'x-hw-device-type': '7',
      ...extra,
    };
    if (this.deviceId && !('x-hw-device-id' in headers)) headers['x-hw-device-id'] = this.deviceId;
    return headers;
  }

  async _syncCookies(resp) {
    let list = [];
    try {
      if (typeof resp.headers?.getSetCookie === 'function') list = resp.headers.getSetCookie();
    } catch { list = []; }
    if (!list || list.length === 0) return;
    let changed = false;
    for (const sc of list) {
      if (typeof sc !== 'string') continue;
      const semi = sc.indexOf(';');
      const first = semi < 0 ? sc : sc.slice(0, semi);
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      const lower = sc.toLowerCase();
      const removed = value === '' || /max-age\s*=\s*0\b/.test(lower) || /expires\s*=\s*thu, 01 jan 1970/.test(lower);
      if (removed) {
        if (name in this.cookies) { delete this.cookies[name]; changed = true; }
        continue;
      }
      if (this.cookies[name] !== value) {
        this.cookies[name] = value;
        changed = true;
      }
    }
    if (changed && this.onCookiesChange) {
      try {
        await this.onCookiesChange({ ...this.cookies });
      } catch (err) {
        this.persistError = err;
      }
    }
  }

  _checkBody(body, context = '') {
    const code = extractCode(body);
    const num = code === undefined || code === null || code === '' ? null : Number(code);
    const errText = body && typeof body === 'object' && typeof body.error === 'string' ? body.error : '';
    if (num === 401) {
      throw new HuaweiError('华为登录已过期（401），请重新登录。', { code: 401, kind: 'auth', detail: body });
    }
    if (num === 402) {
      throw new HuaweiError('华为认为当前设备未受信任（402），请在登录窗口中完成短信/设备验证。', { code: 402, kind: 'auth', detail: body });
    }
    if (errText) {
      throw new HuaweiError(`${context ? `${context}：` : ''}${errText}`, { code: num, kind: 'api', detail: body });
    }
    if (num !== null && Number.isFinite(num) && num !== 0 && num !== 200) {
      throw new HuaweiError(`${context ? `${context}：` : ''}接口失败 code=${code}`, { code, kind: 'api', detail: body });
    }
  }

  /**
   * 发送请求并返回响应对象（已同步 Set-Cookie）。
   */
  async request(method, pathOrUrl, opts = {}) {
    const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${CLOUD_ORIGIN}${pathOrUrl}`;
    const tracePrefix = opts.tracePrefix || '00001';
    const traceId = makeTraceId(tracePrefix);
    const headers = this._moduleHeaders({ 'x-hw-trace-id': traceId, ...(opts.headers || {}) });
    let body = opts.body;
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json;charset=UTF-8';
    }
    const timeoutMs = opts.timeoutMs ?? 60000;
    let signal = opts.signal;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    signal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const isStream = body && typeof body === 'object' && typeof body.getReader === 'function';
    let resp;
    try {
      resp = await this.fetchImpl(url, {
        method,
        headers,
        body,
        signal,
        ...(isStream ? { duplex: 'half' } : {}),
        redirect: 'follow',
      });
    } catch (err) {
      if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        throw new HuaweiError(`华为云空间请求超时或已取消（${method} ${url}）`, { kind: 'network' });
      }
      throw new HuaweiError(`网络请求失败：${err?.message || err}`, { kind: 'network' });
    }
    await this._syncCookies(resp);
    return resp;
  }

  async jsonRequest(method, pathOrUrl, opts = {}) {
    const resp = await this.request(method, pathOrUrl, opts);
    const text = await resp.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new HuaweiError(`华为登录已失效（HTTP ${resp.status}），请重新登录。`, { code: 401, kind: 'auth', detail: text.slice(0, 200) });
    }
    if (!resp.ok) {
      const msg = data?.error || data?.msg || text.slice(0, 200) || resp.statusText;
      throw new HuaweiError(`华为接口 HTTP ${resp.status}：${msg}`, { code: resp.status, kind: 'http', detail: data });
    }
    if (data === null) {
      throw new HuaweiError('华为接口返回了非 JSON 响应（登录状态可能已失效）。', { kind: 'auth', detail: text.slice(0, 200) });
    }
    this._checkBody(data, opts.context || '');
    return data;
  }

  async post(pathName, body, opts = {}) {
    const traceId = makeTraceId(opts.tracePrefix || '00001');
    return this.jsonRequest('POST', pathName, {
      ...opts,
      json: { traceId, ...body },
    });
  }

  /** 初始化：获取设备 ID 与账号名，并刷新 CSRFToken。 */
  async init(opts = {}) {
    const traceId = makeTraceId('00001');
    const home = await this.post(`/html/getHomeData?traceId=${traceId}`, {}, { ...opts, tracePrefix: '00001', context: 'getHomeData' });
    const deviceId = findDeep(home, 'deviceIdForHeader');
    if (typeof deviceId === 'string' && deviceId) this.deviceId = deviceId;
    const accountName = findDeep(home, 'accountName');
    if (!this.accountName && typeof accountName === 'string') this.accountName = accountName;
    await this.heartbeat(opts);
    return { deviceId: this.deviceId, accountName: this.accountName };
  }

  async heartbeat(opts = {}) {
    const traceId = makeTraceId('07100');
    return this.jsonRequest('GET', `/heartbeatCheck?checkType=1&traceId=${traceId}`, {
      ...opts,
      tracePrefix: '07100',
      context: 'heartbeat',
    });
  }

  async getSpaceInfo(opts = {}) {
    let data;
    let source = '/nsp/getInfos';
    try {
      data = await this.post('/nsp/getInfos', {}, { ...opts, tracePrefix: '25001', context: '云空间容量' });
    } catch (err) {
      if (err instanceof HuaweiError && err.kind === 'auth') throw err;
      source = '/nsp/getUserSpace';
      data = await this.post('/nsp/getUserSpace', {}, { ...opts, tracePrefix: '25001', context: '云空间容量' });
    }
    return { source, fields: collectSpaceFields(data) };
  }

  /** 列出文件夹的一页。folderFlag：3=全部，1=仅文件夹，2=仅文件。 */
  async queryFiles({ folderId = 'root', folderFlag = 3, cursor = '', order = 'editedTime desc', signal } = {}) {
    const data = await this.post('/syncDrive/queryDriveFile', {
      id: folderId || 'root',
      order,
      cursor: cursor || '',
      folderFlag,
    }, { tracePrefix: '25001', signal, context: '列出文件' });
    return {
      files: Array.isArray(data.files) ? data.files : [],
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : '',
      serverTime: data.serverTime ?? 0,
    };
  }

  /** 自动翻页收集文件夹的全部子项（设上限防止失控）。 */
  async listAllPages({ folderId = 'root', folderFlag = 3, order = 'editedTime desc', signal, pagesCap = PAGE_CAP } = {}) {
    const files = [];
    let cursor = '';
    let pages = 0;
    let truncated = false;
    for (;;) {
      const page = await this.queryFiles({ folderId, folderFlag, cursor, order, signal });
      files.push(...page.files);
      pages += 1;
      if (!page.nextCursor) break;
      if (pages >= pagesCap) { truncated = true; break; }
      if (page.nextCursor === cursor) { truncated = true; break; }
      cursor = page.nextCursor;
    }
    return { files, truncated, pages };
  }

  /**
   * 把路径解析为云盘条目。
   * 支持 `/文档/报告.pdf` 与 `id:<文件ID>`。
   */
  async resolve(pathStr, { signal, pagesCap = PAGE_CAP } = {}) {
    const raw = typeof pathStr === 'string' ? pathStr.trim() : '';
    if (/^id:/i.test(raw)) {
      const id = raw.slice(3).trim();
      if (!id) throw new HuaweiError('id: 后面缺少文件 ID', { kind: 'input' });
      return { id, item: null, type: 'unknown', displayPath: raw };
    }
    const p = normalizePath(raw || '/');
    if (p === '/') return { id: 'root', item: null, type: 'folder', displayPath: '/' };

    const segments = p.split('/').filter(Boolean);
    let folderId = 'root';
    let item = null;
    let display = '';
    for (let i = 0; i < segments.length; i++) {
      const page = await this.listAllPages({ folderId, folderFlag: 3, signal, pagesCap });
      const want = segments[i];
      const exact = page.files.find((f) => f.fileName === want) ||
        page.files.find((f) => String(f.fileName || '').toLowerCase() === want.toLowerCase());
      if (!exact) {
        const names = page.files.slice(0, 30).map((f) => f.fileName).filter(Boolean).join('、');
        throw new HuaweiError(
          `找不到路径「${p}」中的「${want}」。` +
          (names ? `「${display || '/'}」下有：${names}${page.files.length > 30 ? ' 等' : ''}` : `「${display || '/'}」下没有子项。`) +
          (page.truncated ? '（目录项过多，未全部扫描）' : ''),
          { kind: 'not-found', code: 404 }
        );
      }
      item = exact;
      folderId = exact.id;
      display += `/${exact.fileName}`;
    }
    return { id: folderId, item, type: isFolderItem(item) ? 'folder' : 'file', displayPath: display };
  }

  /** 按 ID 从根目录 BFS 搜索文件信息（协议没有按 ID 直接取详情）。 */
  async findById(fileId, { signal, maxDepth = 5, maxFolders = 120 } = {}) {
    /** @type {{id:string,path:string,depth:number}[]} */
    const queue = [{ id: 'root', path: '/', depth: 0 }];
    let visited = 0;
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur.depth > maxDepth) continue;
      visited += 1;
      if (visited > maxFolders) break;
      const page = await this.listAllPages({ folderId: cur.id, folderFlag: 3, signal, pagesCap: 10 });
      for (const f of page.files) {
        const itemPath = `${cur.path === '/' ? '' : cur.path}/${f.fileName || f.id}`;
        if (f.id === fileId) return { ...f, __path: itemPath, __folderId: cur.id };
        if (isFolderItem(f) && cur.depth < maxDepth) {
          queue.push({ id: f.id, path: itemPath, depth: cur.depth + 1 });
        }
      }
    }
    return null;
  }

  /** 在云盘里按名称模糊搜索（从指定路径开始，BFS，限制深度与数量）。 */
  async search(query, { startPath = '/', maxDepth = 5, maxFolders = 120, maxResults = 50, signal } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) throw new HuaweiError('搜索词不能为空', { kind: 'input' });
    const start = await this.resolve(startPath, { signal });
    if (start.type !== 'folder') throw new HuaweiError(`搜索起点不是文件夹：${start.displayPath}`, { kind: 'input' });
    /** @type {{id:string,path:string,depth:number}[]} */
    const queue = [{ id: start.id, path: start.displayPath === '/' ? '/' : start.displayPath, depth: 0 }];
    const results = [];
    let visited = 0;
    let truncated = false;
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur.depth > maxDepth) continue;
      visited += 1;
      if (visited > maxFolders) { truncated = true; break; }
      const page = await this.listAllPages({ folderId: cur.id, folderFlag: 3, signal, pagesCap: 10 });
      if (page.truncated) truncated = true;
      for (const f of page.files) {
        const itemPath = `${cur.path === '/' ? '' : cur.path}/${f.fileName || f.id}`;
        if (String(f.fileName || '').toLowerCase().includes(q)) {
          results.push({ ...summarizeItem(f), path: itemPath });
          if (results.length >= maxResults) { truncated = true; return { results, truncated, visited }; }
        }
        if (isFolderItem(f) && cur.depth < maxDepth) {
          queue.push({ id: f.id, path: itemPath, depth: cur.depth + 1 });
        }
      }
    }
    return { results, truncated, visited };
  }

  async createFolder({ parentId = 'root', name, signal }) {
    if (!name || !name.trim()) throw new HuaweiError('新建文件夹需要名称', { kind: 'input' });
    const data = await this.post('/syncDrive/mkDriveFile', {
      files: { type: FOLDER_MIME, name: name.trim() },
      parentFolder: parentId || 'root',
      showInRecentListFlag: true,
    }, { tracePrefix: '25001', signal, context: '新建文件夹' });
    const created = data.data && typeof data.data === 'object' ? data.data : data.file || null;
    return summarizeItem(created) || { id: null, name: name.trim(), type: 'folder' };
  }

  async deleteFiles({ items, signal }) {
    if (!Array.isArray(items) || items.length === 0) throw new HuaweiError('删除需要文件列表', { kind: 'input' });
    const fileList = items.map((it) => ({
      fieldId: it.id,
      baseVersion: Number(it.baseVersion ?? it.version ?? 1) || 1,
    }));
    const data = await this.post('/syncDrive/delDriveFile', {
      delType: 0,
      srcPath: '',
      fileList,
    }, { tracePrefix: '25001', signal, context: '删除文件' });
    return { successList: data.successList || [], failList: data.failList || [] };
  }

  async restoreFiles({ ids, cursor = '', signal }) {
    const data = await this.post('/syncDrive/restoreDriveFile', {
      fileIdList: ids,
      cursor: cursor || '',
    }, { tracePrefix: '25001', signal, context: '恢复文件' });
    return { successList: data.successList || [], newSuccessList: data.newSuccessList || [], failList: data.failList || [] };
  }

  async moveFiles({ ids, destId, signal }) {
    const data = await this.post('/syncDrive/moveDriveFile', {
      fileIdList: ids,
      destId: destId || 'root',
    }, { tracePrefix: '25001', signal, context: '移动文件' });
    return { successList: data.successList || [], failList: data.failList || [] };
  }

  async renameFile({ fileId, name, signal }) {
    if (!name || !name.trim()) throw new HuaweiError('重命名需要新名称', { kind: 'input' });
    const data = await this.post('/syncDrive/renameDriveFile', {
      fileId,
      name: name.trim(),
    }, { tracePrefix: '25001', signal, context: '重命名' });
    const item = data.file && typeof data.file === 'object' ? data.file : null;
    return summarizeItem(item) || { id: fileId, name: name.trim() };
  }

  async preProcess({ needToSignUrl, httpMethod, signal }) {
    const data = await this.post('/proxyserver/driveFileProxy/preProcess', {
      needToSignUrl,
      httpMethod,
      generateSignFlag: true,
    }, { tracePrefix: '25001', signal, context: '预处理' });
    return {
      sign: typeof data.sign === 'string' ? data.sign : '',
      requestTimeStamp: data.requestTimeStamp != null ? String(data.requestTimeStamp) : '',
      downloadUrl: typeof data.downloadUrl === 'string' ? data.downloadUrl : '',
    };
  }

  /**
   * 上传本地文件到云盘（content 模式，multipart/form-data）。
   * @param {{filePath: string, parentId?: string, fileName?: string, mimeType?: string, signal?: AbortSignal}} opts
   */
  async uploadFile({ filePath, parentId = 'root', fileName, mimeType, signal }) {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new HuaweiError(`不是文件：${filePath}`, { kind: 'input' });
    const name = (fileName && fileName.trim()) || path.basename(filePath);
    const mime = mimeType || guessMime(name);
    const pre = await this.preProcess({
      needToSignUrl: '/upload/drive/v1/files?uploadType=content&fields=*',
      httpMethod: 'POST',
      signal,
    });
    if (!pre.sign) throw new HuaweiError('上传预处理没有返回签名', { kind: 'api' });
    const timeStamp = pre.requestTimeStamp || String(Date.now());

    const boundary = `----WebKitFormBoundary${crypto.randomBytes(8).toString('hex')}`;
    const head = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${name.replace(/"/g, '%22')}"\r\n` +
      `Content-Type: ${mime}\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const nodeStream = fs.createReadStream(filePath);
    const iterator = nodeStream[Symbol.asyncIterator]();
    let stage = 0;
    const body = new ReadableStream({
      async pull(controller) {
        if (stage === 0) {
          stage = 1;
          controller.enqueue(head);
          return;
        }
        if (stage === 1) {
          const { value, done } = await iterator.next();
          if (done) {
            stage = 2;
            controller.enqueue(tail);
            controller.close();
          } else {
            controller.enqueue(Buffer.isBuffer(value) ? value : Buffer.from(value));
          }
        }
      },
      cancel(reason) {
        nodeStream.destroy(reason instanceof Error ? reason : undefined);
      },
    });

    const properties = new URLSearchParams({
      fileName: name,
      mimeType: mime,
      parentFolder: parentId || 'root',
      attributes: '{"batchOperTime":"0"}',
    }).toString();

    const url = `${CLOUD_ORIGIN}/upload/drive/v1/files?uploadType=content&fields=*&timeStamp=${encodeURIComponent(timeStamp)}`;
    const resp = await this.request('POST', url, {
      body,
      signal,
      timeoutMs: 10 * 60 * 1000,
      tracePrefix: '25001',
      headers: {
        'x-hw-signature': pre.sign,
        'x-hw-properties': properties,
        'x-hw-device-type': '7',
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'accept': 'application/json, text/plain, */*',
      },
    });
    const text = await resp.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (resp.status === 401 || resp.status === 403) {
      throw new HuaweiError(`华为登录已失效（HTTP ${resp.status}），请重新登录。`, { code: 401, kind: 'auth' });
    }
    if (!resp.ok) {
      throw new HuaweiError(`上传失败：HTTP ${resp.status} ${(data?.error || data?.msg || text.slice(0, 200))}`, { code: resp.status, kind: 'http', detail: data });
    }
    if (!data) throw new HuaweiError(`上传返回了非 JSON 响应：${text.slice(0, 200)}`, { kind: 'api' });
    if (data.error) throw new HuaweiError(`上传失败：${data.error}`, { code: extractCode(data), kind: 'api', detail: data });
    if (data.category !== 'drive#file' && !data.id) {
      this._checkBody(data, '上传');
      throw new HuaweiError(`上传未返回文件 ID：${JSON.stringify(data).slice(0, 300)}`, { kind: 'api', detail: data });
    }

    let notifyWarning = null;
    try {
      await this.post('/syncDrive/notifySyncDrive', {}, { tracePrefix: '25001', signal, context: '通知同步' });
    } catch (err) {
      notifyWarning = `文件已上传，但通知同步失败：${err.message}`;
    }
    return {
      id: data.id || data.fileId || '',
      fileName: data.fileName || name,
      size: data.size ?? stat.size,
      sha256: data.sha256 || null,
      warning: notifyWarning,
    };
  }

  /**
   * 获取文件下载流信息并下载到 savePath。
   * @param {{fileId: string, item?: object|null, savePath: string, signal?: AbortSignal}} opts
   */
  async downloadFile({ fileId, item, savePath, signal }) {
    let link = item?.contentDownloadLink && typeof item.contentDownloadLink === 'string' ? item.contentDownloadLink : '';
    if (!link) {
      const pre = await this.preProcess({
        needToSignUrl: `/drive/v1/files/${encodeURIComponent(fileId)}?form=content`,
        httpMethod: 'GET',
        signal,
      });
      link = pre.downloadUrl || '';
      if (!link && pre.sign) link = `${CLOUD_ORIGIN}/drive/v1/files/${encodeURIComponent(fileId)}?form=content`;
    }
    if (!link) throw new HuaweiError('无法获取下载链接（文件可能已被删除或没有下载权限）', { kind: 'api' });
    const resp = await this.request('GET', link, { signal, timeoutMs: 15 * 60 * 1000, tracePrefix: '25001' });
    if (resp.status === 401 || resp.status === 403) {
      throw new HuaweiError(`下载被拒绝（HTTP ${resp.status}），登录可能已失效。`, { code: 401, kind: 'auth' });
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new HuaweiError(`下载失败：HTTP ${resp.status} ${text.slice(0, 200)}`, { code: resp.status, kind: 'http' });
    }
    if (!resp.body) throw new HuaweiError('下载响应没有内容', { kind: 'api' });
    await fsp.mkdir(path.dirname(savePath), { recursive: true });
    const { Readable } = await import('node:stream');
    const { pipeline } = await import('node:stream/promises');
    const tmpPath = `${savePath}.part-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(tmpPath));
      const stat = await fsp.stat(tmpPath);
      await fsp.rename(tmpPath, savePath);
      return { path: savePath, size: stat.size };
    } catch (err) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      throw new HuaweiError(`写入本地文件失败：${err.message}`, { kind: 'io' });
    }
  }
}
