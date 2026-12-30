/**
 * 插件自测：用 mock fetch 跑通 Cookie 解析、协议客户端和工具层。
 * 运行：node test/run.mjs
 */
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';

const toolsEntry = pathToFileURL(
  path.resolve('tools/asar-extract/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'),
).href;
const hook = `export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') return { url: ${JSON.stringify(toolsEntry)}, shortCircuit: true };
  return nextResolve(specifier, context);
}`;
register('data:text/javascript;base64,' + Buffer.from(hook).toString('base64'));

const { createMockFetch } = await import('./mock-fetch.mjs');
const { parseCookieText, assertCloudSessionCookies, pickCloudCookies, isLoggedInCookies } = await import('../lib/cookies.js');
const { HuaweiClient, HuaweiError, summarizeItem, isFolderItem, makeTraceId, guessMime } = await import('../lib/client.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err });
    console.log(`  ✗ ${name}\n    ${err?.stack || err}`);
  }
}

console.log('— Cookie 解析 —');
await test('普通 Cookie 字符串忽略 Path/Domain 属性', () => {
  const c = parseCookieText('isLogin=1; userId=u1; CSRFToken=abc; Path=/; domain=.huawei.com');
  assert.deepEqual(c, { isLogin: '1', userId: 'u1', CSRFToken: 'abc' });
  assert.ok(isLoggedInCookies(c));
});
await test('JSON 数组只保留云空间域与华为共享会话名', () => {
  const c = parseCookieText(JSON.stringify([
    { name: 'isLogin', value: '1', domain: '.huawei.com' },
    { name: 'userId', value: 'u1', domain: 'cloud.huawei.com' },
    { name: 'CSRFToken', value: 'abc', domain: '.cloud.huawei.com' },
    { name: 'other', value: 'x', domain: 'example.com' },
    { name: 'HW_id_id1_cloud_huawei_com_id1_cloud_huawei_com', value: 'hw1', domain: '.huawei.com' },
  ]));
  assert.deepEqual(c, {
    isLogin: '1', userId: 'u1', CSRFToken: 'abc',
    HW_id_id1_cloud_huawei_com_id1_cloud_huawei_com: 'hw1',
  });
  assert.equal(pickCloudCookies([{ name: 'other', value: 'x', domain: 'example.com' }]).other, undefined);
});
await test('缺少 isLogin/userId/CSRFToken 时拒绝', () => {
  assert.throws(() => assertCloudSessionCookies({ isLogin: '1' }), /缺少 userId、CSRFToken/);
  assert.throws(() => parseCookieText('   '), /Cookie 为空/);
});

console.log('— 协议客户端 —');
const workRoot = path.resolve('plugins/dsh-huawei-cloud-space/test/workdir');
await fs.rm(workRoot, { recursive: true, force: true });
await fs.mkdir(workRoot, { recursive: true });
const SESSION = { isLogin: '1', userId: 'u1', CSRFToken: 'abc', loginSecLevel: '2' };

const mock = createMockFetch({ pageSize: 1 });
let client;
await test('初始化：getHomeData + heartbeat，并同步轮换的 CSRFToken', async () => {
  client = new HuaweiClient({ cookies: { ...SESSION }, fetchImpl: mock.fetch });
  const info = await client.init();
  assert.equal(info.deviceId, 'DEV-123');
  assert.equal(info.accountName, 'tester@example.com');
  assert.equal(client.cookies.CSRFToken, 'ROTATED');
  assert.ok(mock.state.requests.some((r) => r.url.includes('/heartbeatCheck')));
});
await test('分页列出目录并在有限页数内合并', async () => {
  const page = await client.queryFiles({ folderId: 'root' });
  assert.equal(page.files.length, 1);
  assert.equal(page.nextCursor, '1');
  const all = await client.listAllPages({ folderId: 'root' });
  assert.equal(all.files.length, 2);
  assert.equal(all.pages, 2);
  assert.deepEqual(all.files.map((f) => f.fileName).sort(), ['note.txt', '文档']);
});
await test('路径解析、未找到报错、按 ID BFS 查找', async () => {
  const r = await client.resolve('/文档/报告.pdf');
  assert.equal(r.id, 'f2');
  assert.equal(r.type, 'file');
  assert.equal(r.displayPath, '/文档/报告.pdf');
  assert.ok(isFolderItem((await client.resolve('/文档')).item));
  assert.equal(isFolderItem(r.item), false);
  await assert.rejects(() => client.resolve('/不存在'), (e) => e instanceof HuaweiError && e.kind === 'not-found' && e.code === 404);
  const found = await client.findById('f2');
  assert.equal(found.fileName, '报告.pdf');
  assert.equal(found.__path, '/文档/报告.pdf');
});
await test('按名称搜索（BFS，含路径）', async () => {
  const { results: found } = await client.search('deep');
  assert.equal(found.length, 1);
  assert.equal(found[0].path, '/文档/子目录/deep.txt');
  assert.equal(summarizeItem(found[0]).name, 'deep.txt');
});
await test('新建文件夹 / 重命名 / 移动 / 删除 / 恢复', async () => {
  const folder = await client.createFolder({ parentId: 'dir1', name: '新文件夹' });
  assert.equal(folder.name, '新文件夹');
  assert.ok(folder.id);
  assert.equal((await client.resolve('/文档/新文件夹')).type, 'folder');
  const renamed = await client.renameFile({ fileId: 'f1', name: 'note2.txt' });
  assert.equal(renamed.name, 'note2.txt');
  const moved = await client.moveFiles({ ids: ['f1'], destId: 'dir2' });
  assert.deepEqual(moved.successList, ['f1']);
  assert.equal((await client.resolve('/文档/子目录/note2.txt')).id, 'f1');
  const del = await client.deleteFiles({ items: [{ id: 'f3', baseVersion: 1 }] });
  assert.deepEqual(del.successList, ['f3']);
  const res = await client.restoreFiles({ ids: ['f3'] });
  assert.deepEqual(res.successList, ['f3']);
});
await test('上传：multipart 流 + 签名/属性头 + notifySyncDrive', async () => {
  const local = path.join(workRoot, 'upload.txt');
  await fs.writeFile(local, 'hello upload', 'utf8');
  const up = await client.uploadFile({ filePath: local, parentId: 'dir1', fileName: 'upload.txt' });
  assert.ok(up.id, '应返回上传后的文件 ID');
  assert.equal(up.fileName, 'upload.txt');
  assert.equal(up.warning, null);
  const req = mock.state.requests.find((r) => r.url.includes('/upload/drive/v1/files'));
  assert.ok(req, '应发出上传请求');
  assert.match(req.headers['x-hw-signature'] || '', /^SIGN:/);
  assert.ok(String(req.headers['x-hw-properties']).includes('fileName=upload.txt'));
  assert.ok(String(req.headers['x-hw-properties']).includes('parentFolder=dir1'));
  assert.equal(mock.state.items.get(up.id).content, 'hello upload');
  assert.ok(mock.state.requests.some((r) => r.url.includes('/syncDrive/notifySyncDrive')));
});
await test('下载：preProcess 签名链接 + 写盘', async () => {
  const item = await client.findById('f2');
  const out = path.join(workRoot, 'out', 'report.pdf');
  const dl = await client.downloadFile({ fileId: 'f2', item, savePath: out });
  assert.equal(dl.size, 10);
  assert.equal(await fs.readFile(out, 'utf8'), 'PDFDATA123');
  const pre = mock.state.requests.find((r) => r.url.includes('/preProcess') && String(r.headers['x-hw-trace-id']).length > 0);
  assert.ok(pre);
});
await test('下载：优先使用列表里自带的 contentDownloadLink', async () => {
  const before = mock.state.requests.length;
  const item = { ...(await client.findById('f2')), contentDownloadLink: 'https://cloud.huawei.com/drive/v1/files/f2?form=content' };
  const out = path.join(workRoot, 'out', 'report2.pdf');
  await client.downloadFile({ fileId: 'f2', item, savePath: out });
  const reqs = mock.state.requests.slice(before);
  assert.ok(reqs.some((r) => r.url === 'https://cloud.huawei.com/drive/v1/files/f2?form=content'));
  assert.ok(!reqs.some((r) => r.url.includes('preProcess')));
  assert.equal(await fs.readFile(out, 'utf8'), 'PDFDATA123');
});
await test('容量信息与辅助函数', async () => {
  const info = await client.getSpaceInfo();
  assert.equal(info.source, '/nsp/getInfos');
  const flat = JSON.stringify(info.fields);
  assert.ok(flat.includes('1000'));
  assert.equal(guessMime('a.PDF'), 'application/pdf');
  assert.match(makeTraceId('07100'), /^07100_02_\d+_\d{8}$/);
});
await test('401 映射为 auth 错误', async () => {
  mock.state.expired = true;
  await assert.rejects(() => client.queryFiles({ folderId: 'root' }), (e) => e instanceof HuaweiError && e.kind === 'auth' && e.code === 401);
  mock.state.expired = false;
});

console.log('— 工具层端到端 —');
const mock2 = createMockFetch({ pageSize: 2 });
const realFetch = globalThis.fetch;
globalThis.fetch = mock2.fetch;
const store = new Map();
let tool;
const ctx = {
  tools: { register(def) { tool = def; } },
  credentials: {
    async readRecord(key) { return store.get(key); },
    async modifyRecord(key, mutate) {
      const next = await mutate(store.get(key));
      if (next !== undefined) store.set(key, next);
      return store.get(key);
    },
    async deleteRecord(key) { store.delete(key); },
  },
  workingDirectory: { async ensure() { return workRoot; } },
};
const plugin = await import('../lib/index.js');
await test('apply 注册 defineTool 成功（参数/输出 schema 可编译）', async () => {
  plugin.apply(ctx, {});
  assert.ok(tool, '应调用 ctx.tools.register');
  assert.equal(tool.name, 'hwcloud_space');
  assert.ok(tool.parameters.required.includes('action'));
  assert.ok(tool.parameters.properties.action.enum.includes('download'));
  assert.equal(tool.timeoutMs, 20 * 60 * 1000);
  assert.equal(tool.output.schema.properties.ok.type, 'boolean');
});
const call = (args) => tool.execute(args, { agent: {}, signal: AbortSignal.timeout(30000) });
await test('参数校验：非法 action 被拒绝', async () => {
  await assert.rejects(() => call({ action: 'nope' }), /invalid arguments/);
});
await test('未登录 status / 无会话 list', async () => {
  const s = await call({ action: 'status' });
  assert.equal(s.ok, true);
  assert.equal(s.data.loggedIn, false);
  const l = await call({ action: 'list', path: '/' });
  assert.equal(l.ok, false);
  assert.equal(l.data.authRequired, true);
});
await test('import_cookies → status → list / search / info', async () => {
  const imp = await call({ action: 'import_cookies', cookie: 'isLogin=1; userId=u1; CSRFToken=abc; loginSecLevel=2' });
  assert.equal(imp.ok, true, imp.message);
  assert.equal(imp.data.accountName, 'tester@example.com');
  const rec = store.get('dsh-huawei-cloud-space/session');
  assert.equal(rec.kind, 'grant');
  assert.equal(rec.payload.cookies.CSRFToken, 'ROTATED');
  assert.equal(rec.payload.deviceId, 'DEV-123');
  const s = await call({ action: 'status' });
  assert.equal(s.data.loggedIn, true);
  assert.equal(s.data.accountName, 'tester@example.com');
  const l = await call({ action: 'list', path: '/' });
  assert.equal(l.ok, true);
  assert.equal(l.data.files.length, 2);
  assert.ok(l.data.files.some((f) => f.name === '文档' && f.type === 'folder'));
  const l2 = await call({ action: 'list', path: '/文档' });
  assert.equal(l2.data.files.length, 2);
  const se = await call({ action: 'search', query: 'deep' });
  assert.equal(se.ok, true);
  assert.equal(se.data.results.length, 1);
  assert.equal(se.data.results[0].path, '/文档/子目录/deep.txt');
  const inf = await call({ action: 'info', path: '/文档/报告.pdf' });
  assert.equal(inf.ok, true);
  assert.equal(inf.data.file.id, 'f2');
  const infId = await call({ action: 'info', path: 'id:dir1' });
  assert.equal(infId.ok, true);
  assert.equal(infId.data.file.type, 'folder');
});
await test('download 保存到工作区相对路径', async () => {
  const r = await call({ action: 'download', path: '/文档/报告.pdf', save_path: 'out/report.pdf' });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.data.size, 10);
  assert.equal(await fs.readFile(path.join(workRoot, 'out', 'report.pdf'), 'utf8'), 'PDFDATA123');
});
await test('upload / mkdir / rename / move / space', async () => {
  await fs.writeFile(path.join(workRoot, 'hello.txt'), 'hello upload', 'utf8');
  const up = await call({ action: 'upload', path: '/文档', local_path: 'hello.txt', name: 'hi.txt' });
  assert.equal(up.ok, true, up.message);
  assert.equal(up.data.cloudPath, '/文档/hi.txt');
  assert.ok(up.data.file.id);
  const uploadedId = up.data.file.id;
  const mk = await call({ action: 'mkdir', path: '/文档/新文件夹' });
  assert.equal(mk.ok, true, mk.message);
  assert.equal(mk.data.cloudPath, '/文档/新文件夹');
  const folderInfo = await call({ action: 'info', path: '/文档/新文件夹' });
  assert.equal(folderInfo.ok, true, folderInfo.message);
  assert.equal(folderInfo.data.file.type, 'folder');
  const page = await call({ action: 'list', path: '/文档' });
  assert.equal(page.data.files.length, 2);
  assert.ok(page.data.nextCursor, '目录超过一页时应返回 nextCursor');
  const rn = await call({ action: 'rename', path: '/文档/hi.txt', name: 'hi2.txt' });
  assert.equal(rn.ok, true, rn.message);
  const mv = await call({ action: 'move', path: '/文档/hi2.txt', to: '/' });
  assert.equal(mv.ok, true, mv.message);
  assert.equal(mv.data.successList.length, 1);
  assert.equal((await call({ action: 'info', path: '/hi2.txt' })).data.file.id, uploadedId);
  const sp = await call({ action: 'space' });
  assert.equal(sp.ok, true);
  assert.equal(sp.data.source, '/nsp/getInfos');
  assert.ok(JSON.stringify(sp.data.fields).includes('1000'));
});
await test('upload 接口报错时返回可读失败', async () => {
  mock2.state.failUpload = true;
  const r = await call({ action: 'upload', path: '/文档', local_path: 'hello.txt' });
  mock2.state.failUpload = false;
  assert.equal(r.ok, false);
  assert.match(r.message, /quota exceeded/);
});
await test('delete（按路径取 baseVersion）→ restore', async () => {
  const uploadedId = [...mock2.state.items.values()].find((it) => it.fileName === 'hi2.txt').id;
  const del = await call({ action: 'delete', path: '/hi2.txt' });
  assert.equal(del.ok, true, del.message);
  assert.deepEqual(del.data.successList, [uploadedId]);
  assert.ok(!mock2.state.items.has(uploadedId));
  const res = await call({ action: 'restore', ids: [uploadedId] });
  assert.equal(res.ok, true, res.message);
  assert.deepEqual(res.data.successList, [uploadedId]);
});
await test('不完整 Cookie 被拒绝', async () => {
  const r = await call({ action: 'import_cookies', cookie: 'foo=bar' });
  assert.equal(r.ok, false);
  assert.match(r.message, /Cookie 不完整/);
});
await test('登录过期（401）：返回 authRequired 并清除本地会话', async () => {
  const imp = await call({ action: 'import_cookies', cookie: 'isLogin=1; userId=u1; CSRFToken=abc' });
  assert.equal(imp.ok, true, imp.message);
  mock2.state.expired = true;
  const l = await call({ action: 'list', path: '/' });
  mock2.state.expired = false;
  assert.equal(l.ok, false);
  assert.equal(l.data.authRequired, true);
  assert.equal(l.data.errorCode, 401);
  assert.match(l.message, /登录已失效/);
  assert.equal(store.has('dsh-huawei-cloud-space/session'), false);
});
await test('logout 清除会话', async () => {
  await call({ action: 'import_cookies', cookie: 'isLogin=1; userId=u1; CSRFToken=abc' });
  const out = await call({ action: 'logout' });
  assert.equal(out.ok, true);
  assert.equal(store.has('dsh-huawei-cloud-space/session'), false);
});
globalThis.fetch = realFetch;

const failed = results.filter((r) => !r.ok);
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`);
if (failed.length > 0) process.exitCode = 1;
