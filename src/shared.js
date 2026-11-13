export const STORAGE_KEY = 'solder_pm.components.v1';
export const SETTINGS_KEY = 'solder_pm.settings.v1';
export const AUTH_KEY = 'solder_pm.auth.v1';
// 整批导入/恢复前保存的旧数据副本键名，用于出错时回滚
export const STORAGE_BACKUP_KEY = 'solder_pm.components.backup.v1';

export const emptyState = {
  id: null,
  name: '',
  category: '',
  package: '',
  location: '',
  datasheet: '',
  notes: '',
  createdAt: null,
  updatedAt: null,
};

export function generateId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function escapeHtml(value) {
  if (value == null) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const SAFE_URL_SCHEMES = ['http:', 'https:', 'mailto:'];

// 对外部可控 URL 做 scheme 白名单校验（仅允许 http/https/mailto），
// 非法协议（javascript:/data:/vbscript: 等）或无法解析的值返回空字符串。
export function safeUrl(value) {
  if (value == null) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  try {
    // 归一化解析（与浏览器 href 行为一致：剥离换行、补全相对路径）
    const url = new URL(raw, 'https://local.invalid/');
    if (!SAFE_URL_SCHEMES.includes(url.protocol)) return '';
    return raw;
  } catch {
    return '';
  }
}

export function storageRead() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data.map((item) => ({
      ...emptyState,
      ...item,
    }));
  } catch (error) {
    console.error('读取本地数据失败', error);
    return [];
  }
}

// 写入失败（如存储配额已满）返回 false，由调用方决定如何提示与回滚
export function storageWrite(items) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    return true;
  } catch (error) {
    console.error('保存数据失败', error);
    return false;
  }
}

/**
 * 原子提交整批数据：先把旧值原样存入备份键，再一次性写入新值。
 * 调用方应在数据全量校验通过后使用；写入失败返回 false，由调用方决定提示与回滚。
 * 备份内容为 { existed, value }：existed 记录事务前主键是否存在，
 * 这样「事务前没有主键」与「没有可回滚的备份」两种情形才能区分开。
 */
export function storageWriteWithBackup(items) {
  try {
    const previous = localStorage.getItem(STORAGE_KEY);
    const next = JSON.stringify(items);
    localStorage.setItem(
      STORAGE_BACKUP_KEY,
      JSON.stringify({ existed: previous !== null, value: previous }),
    );
    localStorage.setItem(STORAGE_KEY, next);
    return true;
  } catch (error) {
    console.error('保存数据失败', error);
    return false;
  }
}

/**
 * 从备份键恢复上一次提交前的数据，供导入/恢复异常时回滚。
 * 事务前本无主键时移除主键，恢复到「无数据」状态。
 * @returns {boolean} 是否成功恢复（无备份或恢复失败返回 false）
 */
export function storageRestoreBackup() {
  try {
    const raw = localStorage.getItem(STORAGE_BACKUP_KEY);
    if (raw === null) return false;
    const entry = JSON.parse(raw);
    // 旧格式备份（直接存原始数据）：按「事务前有旧值」恢复
    if (!entry || typeof entry !== 'object' || typeof entry.existed !== 'boolean') {
      localStorage.setItem(STORAGE_KEY, raw);
      return true;
    }
    if (entry.existed) {
      if (typeof entry.value !== 'string') return false;
      localStorage.setItem(STORAGE_KEY, entry.value);
      return true;
    }
    localStorage.removeItem(STORAGE_KEY);
    return true;
  } catch (error) {
    console.error('恢复备份数据失败', error);
    return false;
  }
}

export function settingsRead() {
  const fallback = { token: '', gistUrl: '' };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return fallback;
    const data = JSON.parse(raw);
    return {
      token: String(data.token || ''),
      gistUrl: String(data.gistUrl || ''),
    };
  } catch (error) {
    console.error('读取设置失败', error);
    return fallback;
  }
}

export function settingsWrite(value) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(value));
}

/* 前台与后台共用的轻提示（容器为各页面里的 #toast） */
export function showToast(message, options = {}) {
  const container = document.querySelector('#toast');
  if (!container) return;
  const isError = options.isError || /失败|错误|Failed/i.test(message);
  const duration = options.duration ?? (isError ? 6000 : 3000);
  const existing = Array.from(container.children);
  while (existing.length >= 5) existing.shift().remove();
  const item = document.createElement('div');
  item.className = 'toast__item';
  if (isError) item.classList.add('toast__item--danger');
  item.textContent = message;
  container.appendChild(item);
  const dismiss = () => {
    item.classList.add('toast--leave');
    item.addEventListener('animationend', () => item.remove(), { once: true });
  };
  if (options.persistent !== true) setTimeout(dismiss, duration);
  item.addEventListener('click', () => {
    if (!item.classList.contains('toast--leave')) dismiss();
  });
}

export const STORAGE_WRITE_ERROR_MESSAGE = '保存失败：浏览器本地存储不可用或已满，更改未保存';

/* ── 认证系统：PBKDF2-SHA256 ──────────────────────────────
 * 参考 blog 项目方案，使用 Web Crypto API 实现密码哈希。
 * 密码以 {salt, hash} 格式存储在 localStorage，永不存储明文。
 * 登录态由 sessionStorage 管理，关闭标签页自动登出。
 */

const PBKDF2_ITERATIONS = 600000;

function _toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function _fromBase64(str) {
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function _hashPassword(password, salt) {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt,
      iterations: PBKDF2_ITERATIONS,
    },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

function _constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a[i] ^ b[i];
  }
  return result === 0;
}

/**
 * 读取存储的密码哈希数据。
 * @returns {{ salt: string, hash: string } | null}
 */
export function authReadPassword() {
  try {
    const raw = localStorage.getItem(AUTH_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    // 兼容旧格式 { password: 'xxx' } — 视作未设置
    if (data && typeof data.password === 'string') return null;
    if (data && data.salt && data.hash) {
      return { salt: String(data.salt), hash: String(data.hash) };
    }
    return null;
  } catch (error) {
    console.error('读取认证密码失败', error);
    return null;
  }
}

/**
 * 使用 PBKDF2-SHA256 哈希密码并存储。
 * @param {string} password
 */
export async function authWritePassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await _hashPassword(password, salt);
  localStorage.setItem(
    AUTH_KEY,
    JSON.stringify({ salt: _toBase64(salt), hash: _toBase64(hash) }),
  );
}

// 仅清理登录会话标志：退出登录使用，不触碰已存储的管理密码
export function authClearSession() {
  sessionStorage.removeItem('solder_pm.admin_ok');
}

// 仅重置管理密码（清空密码哈希），与退出登录在代码层面彻底分离
export function authResetPassword() {
  localStorage.removeItem(AUTH_KEY);
}

// 彻底清除认证信息（密码 + 会话），供显式重置场景使用
export function authClear() {
  authResetPassword();
  authClearSession();
}

export function authIsLoggedIn() {
  return sessionStorage.getItem('solder_pm.admin_ok') === '1';
}

/**
 * 验证密码并登录。首次使用时自动设置密码。
 * @param {string} password
 * @returns {Promise<boolean>}
 */
export async function authLogin(password) {
  const stored = authReadPassword();
  if (!stored) {
    // 首次设置密码
    await authWritePassword(password);
    sessionStorage.setItem('solder_pm.admin_ok', '1');
    return true;
  }
  const salt = _fromBase64(stored.salt);
  const storedHash = _fromBase64(stored.hash);
  const inputHash = await _hashPassword(password, salt);
  if (_constantTimeEqual(storedHash, inputHash)) {
    sessionStorage.setItem('solder_pm.admin_ok', '1');
    return true;
  }
  return false;
}

export function authLogout() {
  // 退出登录只结束会话，保留 AUTH_KEY 中的密码哈希，
  // 避免下次登录误入「首次设置密码」分支而绕过访问限制
  authClearSession();
}

export function summarizeChanges(base, target) {
  // 以 id 为键建索引，线性计算新增/删除/更新，避免 some/find 的二次扫描。
  // 只记录 base 中首次出现的 id，与旧实现 find 的语义保持一致。
  const baseById = new Map();
  base.forEach((item) => {
    if (!baseById.has(item.id)) baseById.set(item.id, item);
  });
  const targetIds = new Set(target.map((item) => item.id));

  let added = 0;
  let removed = 0;
  let maybeUpdated = 0;
  target.forEach((item) => {
    const current = baseById.get(item.id);
    if (!current) {
      added += 1;
    } else if (current.updatedAt !== item.updatedAt) {
      maybeUpdated += 1;
    }
  });
  base.forEach((item) => {
    if (!targetIds.has(item.id)) removed += 1;
  });

  return {
    totalBase: base.length,
    totalTarget: target.length,
    added,
    removed,
    maybeUpdated,
  };
}

export function getSortedItems(items, sortKey, sortDirection) {
  const sorted = items.slice();
  sorted.sort((a, b) => {
    if (sortKey === 'name') {
      return sortDirection === 'asc' ? a.name.localeCompare(b.name, 'zh') : b.name.localeCompare(a.name, 'zh');
    }
    const timeA = a.updatedAt || a.createdAt || '';
    const timeB = b.updatedAt || b.createdAt || '';
    return sortDirection === 'asc' ? timeA.localeCompare(timeB) : timeB.localeCompare(timeA);
  });
  return sorted;
}

// 导入记录允许的文本字段（缺失时回退为空串）
const IMPORT_TEXT_FIELDS = ['name', 'category', 'package', 'location', 'datasheet', 'notes'];
// 时间字段允许 null（与 emptyState 默认值一致）
const IMPORT_DATE_FIELDS = ['createdAt', 'updatedAt'];

// 单条记录的 schema 校验与规范化。注意：src/admin-sync.js 的 parseGistComponents
// 内联了同一套规则（该函数会被单独抽取到受限沙箱执行，拿不到模块导入），改规则时需同步。
function normalizeImportedItem(item, index) {
  const label = `第 ${index + 1} 条记录`;
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`${label}不是有效对象`);
  }
  // id 必填且为非空字符串，保证后续按 id 比对/渲染时不会出现歧义
  if (typeof item.id !== 'string' || !item.id.trim()) {
    throw new Error(`${label}缺少 id，或 id 不是非空字符串`);
  }
  IMPORT_TEXT_FIELDS.forEach((field) => {
    if (item[field] !== undefined && typeof item[field] !== 'string') {
      throw new Error(`${label}的 ${field} 必须是字符串（实际为 ${typeof item[field]}）`);
    }
  });
  IMPORT_DATE_FIELDS.forEach((field) => {
    const value = item[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new Error(`${label}的 ${field} 必须是字符串或 null（实际为 ${typeof value}）`);
    }
  });
  // 数值范围：quantity 若提供，必须是非负有限数（数量不允许负数/NaN/Infinity）
  if (item.quantity !== undefined && item.quantity !== null) {
    if (typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity < 0) {
      throw new Error(`${label}的 quantity 必须是非负有限数值`);
    }
  }
  // 规范化：补齐默认字段，同时保留用户已有定制字段（如 quantity）
  return {
    ...item,
    name: item.name ?? '',
    category: item.category ?? '',
    package: item.package ?? '',
    location: item.location ?? '',
    datasheet: item.datasheet ?? '',
    notes: item.notes ?? '',
    createdAt: item.createdAt ?? null,
    updatedAt: item.updatedAt ?? null,
  };
}

export function parseImportedText(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('导入文件不是有效的 JSON');
  }
  if (!Array.isArray(data)) {
    throw new Error('导入文件格式不正确，需要是数组');
  }
  // 先规范化整批并全量校验（含唯一 id），任何坏数据都在写入前被拒绝
  const seenIds = new Set();
  const normalized = data.map((item, index) => {
    const result = normalizeImportedItem(item, index);
    if (seenIds.has(result.id)) {
      throw new Error(`第 ${index + 1} 条记录的 id 与前面重复：${result.id}`);
    }
    seenIds.add(result.id);
    return result;
  });
  // 渲染可用性检查：写入前确认类别字段不会让渲染链路抛错（如 null.trim）
  normalized.forEach((item) => {
    resolveCategoryKey(item.category);
    getPackageSuggestions(item.category);
  });
  return normalized;
}

export function resolveCategoryKey(category = '') {
  return CATEGORY_ALIAS_MAP.get(category.trim().toLowerCase()) || category.trim();
}

export function getPackageSuggestions(category = '') {
  const key = resolveCategoryKey(category);
  return PACKAGE_SUGGESTIONS[key] || [];
}

export function getCategoryOptions() {
  return Object.keys(PACKAGE_SUGGESTIONS);
}

const PACKAGE_SUGGESTIONS = {
  '电阻': ['0402', '0603', '0805', '1206', '1210', '2010', '2512', 'AXIAL-0.3', 'AXIAL-0.4', 'MELF'],
  '电容': ['0402', '0603', '0805', '1206', '1210', '1812', 'RADIAL-0.1', 'RADIAL-0.2', 'SMC', 'D-case'],
  '电感': ['0402', '0603', '0805', '1206', '2520', '3225', '4532', 'THT-axial'],
  '二极管': ['SOD-123', 'SOD-323', 'SOD-523', 'SMA', 'SMB', 'SMC', 'MELF', 'DO-35', 'DO-41'],
  '三极管/MOSFET': ['SOT-23', 'SOT-323', 'SOT-89', 'SOT-223', 'DPAK', 'D2PAK', 'TO-92', 'TO-220', 'TO-247'],
  'IC/集成电路': ['DIP-8', 'DIP-14', 'DIP-16', 'DIP-20', 'DIP-28', 'SOIC-8', 'SOIC-14', 'SOIC-16', 'TSSOP-20', 'QFN-32', 'LQFP-48', 'LQFP-64', 'BGA-100'],
  'MCU/单片机': ['LQFP-32', 'LQFP-48', 'LQFP-64', 'LQFP-100', 'QFN-32', 'QFN-48', 'TQFP-44'],
  'LED': ['0402', '0603', '0805', '1206', '5050', '3528', '2835', 'PLCC-2', '5mm-THT', '3mm-THT'],
  '连接器': ['XH-2.54', 'PH-2.0', 'ZH-1.5', 'KK-2.54', 'MX3.0', 'SMD-1.27'],
  '晶振': ['HC-49S', 'HC-49U', 'SMD-3225', 'SMD-5032', 'SMD-7050'],
  '按键/开关': ['1x2', '1x4', '1x8', '1x20', '2x4', '2x20', '2.54mm', '2.0mm', '1.27mm'],
  '继电器': ['DIP-4', 'DIP-5', 'DIP-6', 'DIP-8', 'SMD-4'],
  '保险丝': ['0603F', '0805F', '1203F', '5x20', '6x30'],
};

const CATEGORY_SYNONYMS = {
  '电阻': ['电阻', 'Resistor'],
  '电容': ['电容', 'Capacitor'],
  '电感': ['电感', 'Inductor'],
  '二极管': ['二极管', 'Diode'],
  '三极管/MOSFET': ['三极管', 'MOSFET', 'MOSFET / Transistor', 'Transistor'],
  'IC/集成电路': ['IC', '集成电路', 'IC / 集成电路'],
  'MCU/单片机': ['MCU', '单片机', 'MCU / 单片机'],
  'LED': ['LED'],
  '连接器': ['连接器', 'Connector', '连接器/Connector'],
  '晶振': ['晶振', 'Crystal', '晶振 / Crystal'],
  '按键/开关': ['按键', '开关', '按键/开关'],
  '继电器': ['继电器', 'Relay', '继电器/Relay'],
  '保险丝': ['保险丝', 'Fuse', '保险丝/Fuse'],
};

const CATEGORY_ALIAS_MAP = new Map();
Object.entries(CATEGORY_SYNONYMS).forEach(([key, aliases]) => {
  aliases.forEach((alias) => {
    CATEGORY_ALIAS_MAP.set(alias.trim().toLowerCase(), key);
  });
});
