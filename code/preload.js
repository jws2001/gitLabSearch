const https = require('https');
const http = require('http');
const { URL, pathToFileURL } = require('url');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// utools.db 键（仅存放配置 / 用户数据，不放 Token 和大体积缓存）
const CONFIG_DB_KEY = 'config:gitlab';
const PROJECTS_DB_KEY = 'projects:list';
const CLONES_DB_KEY = 'clones:map';

// 仅允许的编辑器可执行文件（固定用途白名单）
const EDITOR_BINARIES = new Set(['code', 'code-insiders']);

function request(urlStr, options = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (e) {
      reject(new Error('无效的 URL: ' + urlStr));
      return;
    }
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: options.method || 'GET',
        headers: options.headers || {},
        timeout: options.timeout || 15000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      }
    );
    req.on('error', (err) => reject(err));
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.end();
  });
}

function normalizeBase(baseUrl) {
  return baseUrl.replace(/\/+$/, '');
}

async function testConnection(baseUrl, token) {
  const res = await request(`${normalizeBase(baseUrl)}/api/v4/user`, {
    headers: { 'PRIVATE-TOKEN': token, 'Accept': 'application/json' },
  });
  if (res.status === 200) {
    return JSON.parse(res.body);
  }
  const err = new Error(`连接失败：HTTP ${res.status}`);
  err.status = res.status;
  throw err;
}

async function fetchProjects(baseUrl, token, onProgress) {
  const perPage = 100;
  let page = 1;
  const all = [];
  let maxRetry = 1;
  while (true) {
    const url = `${normalizeBase(baseUrl)}/api/v4/projects?membership=true&per_page=${perPage}&page=${page}&order_by=last_activity_at&sort=desc`;
    const res = await request(url, {
      headers: { 'PRIVATE-TOKEN': token, 'Accept': 'application/json' },
    });
    if (res.status === 401 || res.status === 403) {
      const err = new Error('Token 无效或权限不足');
      err.status = res.status;
      throw err;
    }
    if (res.status === 429 && maxRetry > 0) {
      maxRetry--;
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (res.status !== 200) {
      throw new Error(`同步失败：HTTP ${res.status}`);
    }
    const items = JSON.parse(res.body);
    for (const p of items) {
      all.push({
        id: p.id,
        name: p.name,
        name_with_namespace: p.name_with_namespace,
        path_with_namespace: p.path_with_namespace,
        description: p.description || '',
        web_url: p.web_url,
        ssh_url_to_repo: p.ssh_url_to_repo,
        http_url_to_repo: p.http_url_to_repo,
        avatar_url: p.avatar_url || '',
        visibility: p.visibility,
        last_activity_at: p.last_activity_at,
        star_count: p.star_count || 0,
        namespace_full_path: (p.namespace && p.namespace.full_path) || '',
      });
    }
    if (onProgress) {
      try { onProgress({ page, total: all.length }); } catch (_) {}
    }
    const nextPage = res.headers['x-next-page'];
    if (!nextPage || items.length < perPage) break;
    page = parseInt(nextPage, 10);
    if (!page || page > 200) break;
  }
  return all;
}

function dbGet(key) {
  const doc = utools.db.get(key);
  return doc ? doc.data : null;
}

function dbPut(key, data) {
  const existing = utools.db.get(key);
  const doc = existing
    ? { _id: key, _rev: existing._rev, data }
    : { _id: key, data };
  let res = utools.db.put(doc);
  if (!res.ok) {
    const latest = utools.db.get(key);
    if (latest) {
      latest.data = data;
      res = utools.db.put(latest);
    }
  }
  if (!res.ok) throw new Error('写入本地数据库失败');
  return res;
}

function dbRemove(key) {
  const existing = utools.db.get(key);
  if (existing) utools.db.remove(existing);
}

// --------- 本地文件存储（不进入 utools.db 同步数据） ---------

function localDataDir() {
  let base = '';
  try {
    if (utools && typeof utools.getPath === 'function') base = utools.getPath('userData');
  } catch (_) {}
  if (!base) base = path.join(os.homedir(), '.utools-gitlab-search');
  const dir = path.join(base, 'gitlab-search-plugin');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

function localFilePath(name) {
  return path.join(localDataDir(), name);
}

const TOKEN_FILE = 'token';
const PROJECTS_CACHE_FILE = 'projects-cache.json';

function writeToken(token) {
  const file = localFilePath(TOKEN_FILE);
  if (!token) {
    try { fs.unlinkSync(file); } catch (_) {}
    return;
  }
  fs.writeFileSync(file, String(token), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (_) {}
}

function readToken() {
  try {
    return fs.readFileSync(localFilePath(TOKEN_FILE), 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function stripToken(config) {
  if (!config || typeof config !== 'object') return config;
  const next = Object.assign({}, config);
  delete next.token;
  return next;
}

/**
 * 读取 Token：仅从插件本地文件读取。
 * 兼容旧版本：若 utools.db 里还有明文 Token，迁移到本地文件并从 db 删除。
 */
function getToken() {
  const fromFile = readToken();
  if (fromFile) return fromFile;
  const legacy = dbGet(CONFIG_DB_KEY);
  if (legacy && typeof legacy.token === 'string' && legacy.token) {
    writeToken(legacy.token);
    try { dbPut(CONFIG_DB_KEY, stripToken(legacy)); } catch (_) {}
    return legacy.token;
  }
  return '';
}

function setToken(token) {
  writeToken((token || '').trim());
  const config = dbGet(CONFIG_DB_KEY);
  if (config && 'token' in config) {
    try { dbPut(CONFIG_DB_KEY, stripToken(config)); } catch (_) {}
  }
  return true;
}

/** 项目列表缓存放本地文件，避免随同步库扩散、也不占同步库体积。 */
function getProjectsCache() {
  try {
    const raw = fs.readFileSync(localFilePath(PROJECTS_CACHE_FILE), 'utf8');
    const doc = JSON.parse(raw);
    if (doc && Array.isArray(doc.items)) return doc;
  } catch (_) {}
  // 兼容旧版本：把 utools.db 里的项目缓存迁移到本地文件
  const legacy = dbGet(PROJECTS_DB_KEY);
  if (legacy && Array.isArray(legacy.items)) {
    try {
      fs.writeFileSync(localFilePath(PROJECTS_CACHE_FILE), JSON.stringify(legacy), 'utf8');
      dbRemove(PROJECTS_DB_KEY);
    } catch (_) {}
    return legacy;
  }
  return null;
}

function putProjectsCache(doc) {
  fs.writeFileSync(localFilePath(PROJECTS_CACHE_FILE), JSON.stringify(doc), 'utf8');
  return true;
}

function removeProjectsCache() {
  try { fs.unlinkSync(localFilePath(PROJECTS_CACHE_FILE)); } catch (_) {}
  dbRemove(PROJECTS_DB_KEY);
  return true;
}

function pathExists(p) {
  try { return !!p && fs.existsSync(p); } catch (_) { return false; }
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~' || p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

function pickDirectory(defaultPath, title) {
  const opts = {
    title: title || '选择克隆目标目录',
    properties: ['openDirectory', 'createDirectory'],
  };
  const hint = expandHome(defaultPath);
  if (hint && pathExists(hint)) opts.defaultPath = hint;
  try {
    const dirs = utools.showOpenDialog(opts);
    return dirs && dirs.length ? dirs[0] : null;
  } catch (err) {
    return null;
  }
}

function showInFileManager(p) {
  if (!p) return;
  if (typeof utools.shellShowItemInFolder === 'function') {
    utools.shellShowItemInFolder(p);
  } else if (typeof utools.shellOpenPath === 'function') {
    utools.shellOpenPath(p);
  }
}

// 记录「项目路径 -> 本地克隆目录」的映射，供 VS Code 打开时定位

/**
 * 查找项目在本地是否已有克隆目录。
 * 优先查克隆记录，其次按「默认克隆目录/项目名」猜测。
 * @param {{ path_with_namespace?: string, name?: string, id?: number|string }} project
 * @param {string} [cloneDir]
 * @returns {string|null}
 */
function findLocalRepo(project, cloneDir) {
  if (!project) return null;
  const projectPath = project.path_with_namespace || project.name || '';
  const name = String(projectPath).split('/').filter(Boolean).pop() || '';
  const key = project.path_with_namespace || (project.id != null ? String(project.id) : '');
  const candidates = [];

  const clonesDoc = dbGet(CLONES_DB_KEY) || {};
  const clones = clonesDoc.items || clonesDoc;
  if (key && clones && typeof clones[key] === 'string' && clones[key]) {
    candidates.push(expandHome(clones[key]));
  }

  const root = expandHome(cloneDir || '');
  if (root && name) {
    candidates.push(path.join(root, name));
  }

  for (const dir of candidates) {
    if (pathExists(dir)) return dir;
  }
  return null;
}

function spawnDetached(command, args, waitClose) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore' });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const ok = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.on('error', fail);
    if (waitClose) {
      child.on('close', (code) => {
        if (code === 0) ok();
        else fail(Object.assign(new Error(`${command} 退出码 ${code}`), { code }));
      });
    } else {
      child.on('spawn', () => {
        child.unref();
        ok();
      });
    }
  });
}

function badRequest(message, kind) {
  return Object.assign(new Error(message), { kind: kind || 'BAD_REQUEST' });
}

/**
 * 白名单解析编辑器命令：只接受固定的 code / code-insiders。
 * 不接受渲染层传入的任意命令或任意路径，避免被当作任意命令执行入口。
 */
function resolveEditorCommand(command) {
  const raw = typeof command === 'string' ? command.trim() : '';
  if (!raw) return 'code';
  if (!EDITOR_BINARIES.has(raw)) {
    throw badRequest('编辑器命令仅支持 code 或 code-insiders', 'BAD_COMMAND');
  }
  return raw;
}

/**
 * 校验待打开的目录：必须是已存在的绝对路径目录，并解析为真实路径。
 * 避免把任意字符串（如命令行参数）传给编辑器进程。
 */
function resolveLocalDirectory(target) {
  if (typeof target !== 'string' || !target.trim()) {
    throw badRequest('缺少要打开的本地目录', 'NO_TARGET');
  }
  const targetPath = expandHome(target.trim());
  if (!path.isAbsolute(targetPath)) {
    throw badRequest('只能打开绝对路径的本地目录', 'BAD_TARGET');
  }
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch (_) {
    throw badRequest('本地目录不存在', 'BAD_TARGET');
  }
  if (!stat.isDirectory()) {
    throw badRequest('目标不是目录', 'BAD_TARGET');
  }
  try {
    return fs.realpathSync(targetPath);
  } catch (_) {
    return targetPath;
  }
}

/**
 * 用 VS Code 打开本地目录（文件夹）。
 * 优先执行白名单命令（默认 code），失败时回退到 macOS open -a / vscode:// 协议。
 * @param {string} target 本地目录（必须是已存在的绝对路径）
 * @param {string} [command] 仅支持 code / code-insiders
 * @returns {Promise<{ via: string }>}
 */
async function openInVSCode(target, command) {
  const dir = resolveLocalDirectory(target);
  const cmd = resolveEditorCommand(command);

  try {
    await spawnDetached(cmd, [dir], false);
    return { via: cmd };
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // 命令不在 PATH 中：macOS 下按应用名尝试
  if (process.platform === 'darwin') {
    try {
      await spawnDetached('open', ['-a', 'Visual Studio Code', dir], true);
      return { via: 'open -a' };
    } catch (_) {}
  }

  // 最后回退到 vscode:// 协议（需系统已关联 VS Code）
  try {
    const filePath = pathToFileURL(dir).pathname;
    utools.shellOpenExternal('vscode://file' + filePath);
    return { via: 'protocol' };
  } catch (_) {
    throw Object.assign(
      new Error('未找到 VS Code，请确认已安装，或在设置中填写 code 命令'),
      { kind: 'NO_VSCODE' }
    );
  }
}

const CLONE_URL_SCHEMES = new Set(['http:', 'https:', 'ssh:', 'git:']);

/** 校验 clone 地址：只允许常见 Git 传输协议，拒绝以 - 开头的参数注入。 */
function isSafeCloneUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value.startsWith('-') || /[\s\u0000]/.test(value)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    try {
      return CLONE_URL_SCHEMES.has(new URL(value).protocol);
    } catch (_) {
      return false;
    }
  }
  // scp 风格：git@host:group/repo.git
  return /^[\w.-]+@[\w.-]+:[\w./-]+$/.test(value);
}

/** 项目名会拼进本地目录，限制为安全的单级目录名。 */
function isSafeProjectName(name) {
  return (
    typeof name === 'string' &&
    name !== '.' &&
    name !== '..' &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

/**
 * 执行 git clone。
 * @param {{ url: string, targetDir: string, projectName: string, onProgress?: (info)=>void }} opts
 * @returns {Promise<{ dest: string }>}
 */
function cloneRepo(opts) {
  return new Promise((resolve, reject) => {
    if (!opts || !opts.url || !opts.targetDir || !opts.projectName) {
      reject(badRequest('参数不完整'));
      return;
    }
    if (!isSafeCloneUrl(opts.url)) {
      reject(badRequest('不支持的仓库地址', 'BAD_URL'));
      return;
    }
    if (!isSafeProjectName(opts.projectName)) {
      reject(badRequest('非法的项目目录名', 'BAD_NAME'));
      return;
    }
    const targetDir = expandHome(opts.targetDir);
    let stat;
    try {
      stat = fs.statSync(targetDir);
    } catch (_) {
      reject(Object.assign(new Error(`目录不存在：${targetDir}`), { kind: 'NO_DIR' }));
      return;
    }
    if (!stat.isDirectory()) {
      reject(Object.assign(new Error(`不是目录：${targetDir}`), { kind: 'NO_DIR' }));
      return;
    }
    const dest = path.join(targetDir, opts.projectName);
    if (fs.existsSync(dest)) {
      reject(Object.assign(new Error(`目标路径已存在：${dest}`), { kind: 'EXISTS', dest }));
      return;
    }
    const proc = spawn('git', ['clone', '--progress', opts.url, dest], {
      cwd: targetDir,
      env: {
        ...process.env,
        // 禁止 git 在终端弹出用户名/密码交互提示（会让子进程挂死）
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      // git clone --progress 把进度写到 stderr，用 \r 分片
      const lines = text.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
      const last = lines[lines.length - 1];
      if (last && opts.onProgress) {
        try { opts.onProgress({ line: last }); } catch (_) {}
      }
    });
    proc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        reject(Object.assign(new Error('未找到 git 命令，请先安装 git'), { kind: 'NO_GIT' }));
      } else {
        reject(err);
      }
    });
    proc.on('close', (code) => {
      if (code === 0) {
        resolve({ dest });
      } else {
        const msg = stderrBuf.trim().split(/\n/).slice(-3).join('\n') || `git clone 退出码 ${code}`;
        const err = new Error(msg);
        err.kind = 'GIT_FAIL';
        err.code = code;
        err.stderr = stderrBuf;
        reject(err);
      }
    });
  });
}

function defaultCloneDir() {
  const guess = path.join(os.homedir(), 'Code');
  if (pathExists(guess)) return guess;
  return os.homedir();
}

/** 只允许用系统浏览器打开 http/https 链接，避免渲染层唤起任意本地协议。 */
function openExternal(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch (_) {
    throw badRequest('无效链接', 'BAD_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('仅支持打开 http/https 链接', 'BAD_URL');
  }
  utools.shellOpenExternal(parsed.href);
}

window.services = {
  testConnection,
  fetchProjects,
  cloneRepo,
  pickDirectory,
  showInFileManager,
  findLocalRepo,
  openInVSCode,
  pathExists,
  defaultCloneDir,
  getToken,
  setToken,
  cache: {
    getProjects: getProjectsCache,
    putProjects: putProjectsCache,
    removeProjects: removeProjectsCache,
  },
  db: {
    get: dbGet,
    put: dbPut,
    remove: dbRemove,
  },
  open: openExternal,
  copy: (text) => {
    utools.copyText(text);
    return true;
  },
  notify: (msg) => utools.showNotification(msg),
  outPlugin: () => utools.outPlugin(),
};
