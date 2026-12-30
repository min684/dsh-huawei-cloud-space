/**
 * 模拟华为云空间 HTTP 接口，用来在不上网的情况下验证插件协议逻辑。
 */

const FOLDER_MIME = 'application/vnd.huawei-apps.folder';

function json(obj, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function parseBody(init) {
  if (typeof init?.body === 'string') {
    try { return JSON.parse(init.body); } catch { return {}; }
  }
  return {};
}

async function readStreamText(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
}

export function createMockFetch({ pageSize = 1 } = {}) {
  const state = {
    items: new Map(),
    trash: new Set(),
    requests: [],
    expired: false,
    failUpload: false,
    seq: 0,
    pageSize,
  };
  const add = (item) => state.items.set(item.id, {
    editedTime: '2026-12-01T00:00:00.000Z',
    ...item,
  });
  add({ id: 'dir1', fileName: '文档', parentFolder: 'root', mimeType: FOLDER_MIME, version: 7 });
  add({ id: 'f1', fileName: 'note.txt', parentFolder: 'root', mimeType: 'text/plain', size: 5, version: 2, content: 'hello' });
  add({ id: 'f2', fileName: '报告.pdf', parentFolder: 'dir1', mimeType: 'application/pdf', size: 10, version: 3, content: 'PDFDATA123' });
  add({ id: 'dir2', fileName: '子目录', parentFolder: 'dir1', mimeType: FOLDER_MIME, version: 1 });
  add({ id: 'f3', fileName: 'deep.txt', parentFolder: 'dir2', mimeType: 'text/plain', size: 4, version: 1, content: 'deep' });

  const publicItem = (it) => {
    const { content, ...rest } = it;
    return { ...rest };
  };

  function childrenOf(folderId) {
    return [...state.items.values()].filter((it) => it.parentFolder === (folderId || 'root'));
  }

  const mockFetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = (init.method || 'GET').toUpperCase();
    state.requests.push({ method, url: url.toString(), headers: init.headers || {}, hasBody: Boolean(init.body) });

    if (url.pathname === '/html/getHomeData') {
      return json({ code: '0', data: { deviceIdForHeader: 'DEV-123', accountName: 'tester@example.com' } }, {
        headers: { 'set-cookie': 'CSRFToken=ROTATED; Path=/; Domain=cloud.huawei.com' },
      });
    }
    if (url.pathname === '/heartbeatCheck') return json({ code: '0' });

    if (state.expired) return json({ code: '401', error: 'login expired' });

    if (url.pathname === '/nsp/getInfos') {
      return json({ code: '0', data: { totalSpace: 1000, usedSpace: 250, userSpaceInfo: { freeSpace: 750 } } });
    }

    if (url.pathname === '/proxyserver/driveFileProxy/preProcess') {
      const body = parseBody(init);
      const sign = `SIGN:${body.needToSignUrl}:${body.httpMethod}`;
      const downloadUrl = body.httpMethod === 'GET' && body.needToSignUrl.startsWith('/drive/v1/files/')
        ? `https://cloud.huawei.com${body.needToSignUrl}`
        : '';
      return json({ code: '0', sign, requestTimeStamp: '1700000000123', downloadUrl });
    }

    if (url.pathname === '/upload/drive/v1/files' && method === 'POST') {
      if (state.failUpload) return json({ error: 'quota exceeded' });
      const bodyText = init.body && typeof init.body.getReader === 'function'
        ? await readStreamText(init.body)
        : String(init.body || '');
      const props = new URLSearchParams(String(init.headers?.['x-hw-properties'] || init.headers?.['x-hw-properties'.toLowerCase()] || ''));
      const fileName = props.get('fileName') || 'upload.bin';
      const parentFolder = props.get('parentFolder') || 'root';
      const mimeType = props.get('mimeType') || 'application/octet-stream';
      const content = bodyText.split('\r\n\r\n')[1]?.split('\r\n--')[0] ?? '';
      const id = `up${++state.seq}`;
      add({ id, fileName, parentFolder, mimeType, size: id.length, version: 1, content });
      return json({ category: 'drive#file', id, fileName, size: content.length, sha256: 'deadbeef' });
    }

    if (url.pathname.startsWith('/drive/v1/files/') && method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/drive/v1/files/'.length));
      const it = state.items.get(id);
      if (!it) return new Response('not found', { status: 404 });
      return new Response(it.content || '', {
        status: 200,
        headers: { 'content-type': it.mimeType || 'application/octet-stream' },
      });
    }

    if (url.pathname === '/syncDrive/queryDriveFile') {
      const body = parseBody(init);
      let list = childrenOf(body.id);
      if (body.folderFlag === 1) list = list.filter((it) => it.mimeType === FOLDER_MIME);
      if (body.folderFlag === 2) list = list.filter((it) => it.mimeType !== FOLDER_MIME);
      list.sort((a, b) => String(b.editedTime).localeCompare(String(a.editedTime)));
      const start = Number(body.cursor || 0) || 0;
      const page = list.slice(start, start + state.pageSize);
      const next = start + state.pageSize < list.length ? String(start + state.pageSize) : '';
      return json({ code: '0', files: page.map(publicItem), nextCursor: next, serverTime: 1700000000 });
    }

    if (url.pathname === '/syncDrive/mkDriveFile') {
      const body = parseBody(init);
      const id = `newdir${++state.seq}`;
      add({ id, fileName: body.files?.name || 'untitled', parentFolder: body.parentFolder || 'root', mimeType: body.files?.type || FOLDER_MIME, version: 1 });
      return json({ code: '0', data: publicItem(state.items.get(id)) });
    }

    if (url.pathname === '/syncDrive/renameDriveFile') {
      const body = parseBody(init);
      const it = state.items.get(body.fileId);
      if (!it) return json({ code: '404', error: 'not found' });
      it.fileName = body.name;
      return json({ code: '0', file: publicItem(it) });
    }

    if (url.pathname === '/syncDrive/moveDriveFile') {
      const body = parseBody(init);
      const done = [];
      const fail = [];
      for (const id of body.fileIdList || []) {
        const it = state.items.get(id);
        if (it) { it.parentFolder = body.destId || 'root'; done.push(id); } else fail.push(id);
      }
      return json({ code: '0', successList: done, failList: fail });
    }

    if (url.pathname === '/syncDrive/delDriveFile') {
      const body = parseBody(init);
      const done = [];
      for (const entry of body.fileList || []) {
        const it = state.items.get(entry.fieldId);
        if (it) { state.items.delete(entry.fieldId); state.trash.add(entry.fieldId); done.push(entry.fieldId); }
      }
      return json({ code: '0', successList: done, failList: [] });
    }

    if (url.pathname === '/syncDrive/restoreDriveFile') {
      const body = parseBody(init);
      const done = (body.fileIdList || []).filter((id) => state.trash.has(id));
      return json({ code: '0', successList: done, newSuccessList: [], failList: [] });
    }

    if (url.pathname === '/syncDrive/notifySyncDrive') return json({ code: '0' });

    return new Response(`mock: unhandled ${method} ${url.pathname}`, { status: 404 });
  };

  return { state, fetch: mockFetch };
}
