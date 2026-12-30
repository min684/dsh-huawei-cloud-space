/**
 * 华为云空间 Cookie 解析与校验。
 * 只接受 cloud.huawei.com 的会话 Cookie（以及少量 .huawei.com 上的共享华为 Cookie）。
 */

const CLOUD_COOKIE_NAMES = new Set([
  'isLogin', 'CSRFToken', 'userId', 'needActive', 'loginSecLevel',
  'functionSupport', 'webOfficeEditToken', 'shareToken',
  'HWWAFSESID', 'HWWAFSESTIME',
  'JSESSIONID', 'loginID', 'token', 'siteID',
  'CASLOGINSITE', 'LOGINACCSITE', 'HuaweiID_CAS_ISCASLOGIN',
]);

/** 从 Cookie 名判断它是否可能是 cloud.huawei.com 上有用的会话值。 */
function isCloudCookieName(name) {
  if (CLOUD_COOKIE_NAMES.has(name)) return true;
  // 浏览器里 JS 设置的 HW_id_... 系列（域可能是 .huawei.com）
  return /^HW_(id|idts|refts|idn|idvc|viewts)_/.test(name);
}

function domainIsCloud(domain) {
  if (!domain) return false;
  const d = String(domain).toLowerCase().replace(/^\./, '');
  return d === 'cloud.huawei.com' || d.endsWith('.cloud.huawei.com');
}

function domainIsHuawei(domain) {
  if (!domain) return false;
  const d = String(domain).toLowerCase().replace(/^\./, '');
  return d === 'huawei.com' || d.endsWith('.huawei.com');
}

/**
 * 解析多种格式的 Cookie 输入：
 *  - `a=1; b=2`
 *  - `Cookie: a=1; b=2`
 *  - Chrome/Edge 扩展导出的 JSON 数组 [{name,value,domain,...}]
 *  - `{ "a": "1", ... }` 或 `{ "cookies": [...] }`
 * @param {string} input
 * @returns {Record<string, string>}
 */
export function parseCookieText(input) {
  if (typeof input !== 'string') throw new Error('Cookie 输入必须是文本');
  let text = input.replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('Cookie 为空');
  if (/^cookie\s*:/i.test(text)) text = text.replace(/^cookie\s*:/i, '').trim();

  /** @type {Record<string, string>} */
  const result = {};
  let parsed = null;
  if (text.startsWith('[') || text.startsWith('{')) {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }

  if (parsed !== null) {
    const list = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed.cookies) ? parsed.cookies : null);
    if (list) {
      for (const c of list) {
        if (!c || typeof c !== 'object' || typeof c.name !== 'string') continue;
        const value = typeof c.value === 'string' ? c.value : '';
        if (!value) continue;
        const domain = typeof c.domain === 'string' ? c.domain : (typeof c.host_key === 'string' ? c.host_key : '');
        if (domain) {
          if (!domainIsCloud(domain) && !(domainIsHuawei(domain) && isCloudCookieName(c.name))) continue;
        }
        result[c.name] = value;
      }
    } else if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') result[k] = v;
        else if (v && typeof v === 'object' && typeof v.value === 'string') result[k] = v.value;
      }
    }
  } else {
    for (const part of text.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (!key) continue;
      if (/^(path|domain|expires|max-age|samesite|secure|httponly|priority)$/i.test(key)) continue;
      result[key] = value;
    }
  }

  if (Object.keys(result).length === 0) {
    throw new Error('没有解析出任何 Cookie；请确认粘贴的是 cloud.huawei.com 的 Cookie（a=1; b=2 或浏览器扩展导出的 JSON）');
  }
  return result;
}

/**
 * 校验是否是“看起来已登录”的 cloud.huawei.com 会话。
 * @param {Record<string, string>} cookies
 */
export function assertCloudSessionCookies(cookies) {
  const isLogin = String(cookies.isLogin ?? '').toLowerCase();
  const missing = [];
  if (isLogin !== '1' && isLogin !== 'true') missing.push('isLogin=1');
  if (!cookies.userId) missing.push('userId');
  if (!cookies.CSRFToken) missing.push('CSRFToken');
  if (missing.length > 0) {
    throw new Error(
      `Cookie 不完整，缺少 ${missing.join('、')}。请在已登录 cloud.huawei.com 的浏览器中导出 Cookie，` +
      '至少需要 cloud.huawei.com 的 isLogin、userId、CSRFToken（以及 loginSecLevel 等）。'
    );
  }
  return cookies;
}

/** 过滤出一组 cookie 中与云空间会话相关的，返回纯对象。 */
export function pickCloudCookies(allCookies) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!Array.isArray(allCookies)) return out;
  for (const c of allCookies) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string' || c.value === '') continue;
    const domain = typeof c.domain === 'string' ? c.domain : '';
    if (domainIsCloud(domain) || (domainIsHuawei(domain) && isCloudCookieName(c.name))) {
      out[c.name] = c.value;
    }
  }
  return out;
}

export function isLoggedInCookies(cookies) {
  return String(cookies?.isLogin ?? '').toLowerCase() === '1' &&
    Boolean(cookies?.userId) && Boolean(cookies?.CSRFToken);
}
