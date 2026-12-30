/**
 * 极简 Chrome DevTools Protocol WebSocket 客户端（纯 Node，无第三方依赖）。
 * 只用于登录流程里向本机 Edge 询问 Cookie，不会把 CDP 暴露到网络。
 */
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export class CDPConnection extends EventEmitter {
  /**
   * @param {net.Socket} socket
   */
  constructor(socket) {
    super();
    this.socket = socket;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._nextId = 1;
    this._pending = new Map();
    this._closed = false;
    this._handshakeDone = false;

    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('close', () => this._onClose(new Error('CDP 连接已关闭')));
    this.socket.on('error', (err) => this._onClose(err));
  }

  /**
   * 用 Debugging 端口和路径建立连接。
   * @param {string} wsUrl 形如 ws://127.0.0.1:9222/devtools/page/XXX（也可传 http:// 的 /json/list 结果）
   * @param {{timeoutMs?: number}} [opts]
   */
  static connect(wsUrl, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 15000;
    const url = new URL(wsUrl);
    const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname;
    const port = Number(url.port || (url.protocol === 'wss:' ? 443 : 80));
    const pathName = `${url.pathname || '/'}${url.search || ''}`;

    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      let settled = false;
      let headerBuffer = Buffer.alloc(0);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`连接 CDP 超时（${host}:${port}）`));
      }, timeoutMs);

      const onError = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`无法连接 CDP 端口：${err.message}`));
      };
      socket.once('error', onError);

      socket.once('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        const handshake =
          `GET ${pathName} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n';
        socket.write(handshake);
      });

      const onHandshakeData = (chunk) => {
        headerBuffer = Buffer.concat([headerBuffer, chunk]);
        const idx = headerBuffer.indexOf('\r\n\r\n');
        if (idx < 0) return;
        socket.removeListener('data', onHandshakeData);
        const head = headerBuffer.subarray(0, idx).toString('utf8');
        const rest = headerBuffer.subarray(idx + 4);
        if (!/^HTTP\/1\.1 101/i.test(head)) {
          socket.removeListener('error', onError);
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          const line = head.split('\r\n')[0] || '未知响应';
          reject(new Error(`CDP WebSocket 握手失败：${line}`));
          return;
        }
        socket.removeListener('error', onError);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const conn = new CDPConnection(socket);
        conn._handshakeDone = true;
        if (rest.length > 0) conn._onData(rest);
        resolve(conn);
      };
      socket.on('data', onHandshakeData);
      socket.once('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('CDP 连接在握手前关闭'));
        }
      });
    });
  }

  _onClose(err) {
    if (this._closed) return;
    this._closed = true;
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this._pending.clear();
    this.emit('closed', err);
  }

  /** 发送一条 CDP 命令，返回结果对象。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = this._nextId++;
    const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return;
        this._pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._sendFrame(0x1, payload);
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  /** 请求浏览器关闭（页面 target 上也能调用 Browser.close）。 */
  close() {
    if (this._closed) return;
    try { this._sendFrame(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    try { this.socket.end(); } catch { /* ignore */ }
    this._closed = true;
  }

  _sendFrame(opcode, payload) {
    const maskKey = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) {
      header = Buffer.alloc(2 + 4);
      header[1] = 0x80 | payload.length;
    } else if (payload.length <= 0xffff) {
      header = Buffer.alloc(4 + 4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10 + 4);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    header[0] = 0x80 | (opcode & 0x0f);
    maskKey.copy(header, header.length - 4);
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= maskKey[i & 3];
    this.socket.write(Buffer.concat([header, masked]));
  }

  _onData(chunk) {
    if (this._closed) return;
    this._buffer = Buffer.concat([this._buffer, chunk]);
    try {
      this._parseFrames();
    } catch (err) {
      this._onClose(err);
      try { this.socket.destroy(); } catch { /* ignore */ }
    }
  }

  _parseFrames() {
    for (;;) {
      const buf = this._buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(0x7fffffff)) throw new Error('CDP 帧过大');
        len = Number(big);
        offset = 10;
      }
      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + len) return;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      this._buffer = buf.subarray(offset + len);

      if (opcode === 0x9) { // ping
        this._sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue; // pong
      if (opcode === 0x8) { // close
        this._onClose(new Error('CDP 连接已关闭'));
        try { this.socket.end(); } catch { /* ignore */ }
        return;
      }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode === 0x0) {
          if (!this._fragmentOpcode) continue;
          this._fragments.push(payload);
        } else {
          this._fragments = [payload];
          this._fragmentOpcode = opcode;
        }
        if (!fin) continue;
        const full = Buffer.concat(this._fragments);
        const wasOpcode = this._fragmentOpcode;
        this._fragments = [];
        this._fragmentOpcode = 0;
        if (wasOpcode !== 0x1) continue; // 只处理文本 JSON
        let msg;
        try { msg = JSON.parse(full.toString('utf8')); } catch { continue; }
        this._handleMessage(msg);
      }
    }
  }

  _handleMessage(msg) {
    if (msg && typeof msg.id === 'number') {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(`${msg.error.message || 'CDP error'}${msg.error.code ? ` (${msg.error.code})` : ''}`));
      } else {
        pending.resolve(msg.result || {});
      }
      return;
    }
    if (msg && typeof msg.method === 'string') {
      this.emit(msg.method, msg.params || {});
      this.emit('event', msg);
    }
  }
}
