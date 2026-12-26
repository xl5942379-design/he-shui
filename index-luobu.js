/**
 * 玄谈 · 聊天服务器
 *
 * 纯 Node 实现，零第三方依赖。需要 Node 18+。
 *   node index.js
 *
 * 环境变量：
 *   PORT      监听端口，默认 3000
 *   DATA_DIR  数据目录，默认 ./data（data.json + files/ 都放这里）
 *
 * 官方账号首次启动自动创建：admin / zhujun0909
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { makeCaptcha } = require('./captcha');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const FILES_DIR = path.join(DATA_DIR, 'files');
const DISK_DIR = path.join(DATA_DIR, 'disk');                   // 网盘文件不对外直接暴露
const BILI_DIR = path.join(DATA_DIR, 'bili', 'videos');        // 哔哩轻版视频文件
fs.mkdirSync(BILI_DIR, { recursive: true });

fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(DISK_DIR, { recursive: true });

// 体积上限（可用环境变量调，默认已经放得很宽）
const MB = 1024 * 1024;
const MAX_BODY = Number(process.env.MAX_BODY_MB || 160) * MB;   // 整个请求体
const MAX_IMAGE = Number(process.env.MAX_IMAGE_KB || 120) * 1024;  // 聊天图片 120KB
const MAX_AVATAR = Number(process.env.MAX_AVATAR_KB || 120) * 1024; // 头像 120KB
const MAX_FILE = Number(process.env.MAX_FILE_KB || 1024) * 1024;   // 聊天文件 1MB
const MAX_DISK = Number(process.env.MAX_DISK_MB || 100) * MB;   // 网盘单文件

// ---------------------------------------------------------------- 数据

const db = {
  users: {},
  conversations: {},
  messages: {},
  tokens: {},
  captchas: {},
  redpackets: {},
  diskFiles: {},
  diskShares: {},
  publicBase: 'http://192.140.181.253:18080',
  aiConfig: { token: 'sk-fe9062d807d44913a6931e3c26f14847', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com' },
  cards: {},
  rpsInvites: {},
  rpsGames: {},
  biliVideos: {},
  fmLogs: [],
  appUpdate: { enabled: false, version: '', notes: '', url: '', forced: false, updatedAt: 0 },
  luobuUsers: {},
  luobuTokens: {},
  luobuCodes: {},
};
const WM_PARSE_URL = process.env.WM_PARSE_URL || 'http://127.0.0.1:18090/api/v1/parse';
const WM_KEY = process.env.WM_KEY || 'wm_c8c58ded6bbb6db03e159272f40520f5c8c310df0c4bec00';

function load() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    ['users', 'conversations', 'messages', 'tokens', 'captchas', 'redpackets', 'diskFiles', 'diskShares', 'cards', 'rpsInvites', 'rpsGames', 'biliVideos', 'fmLogs', 'appUpdate', 'luobuUsers', 'luobuTokens', 'luobuCodes'].forEach((k) => {
      if (raw[k]) db[k] = raw[k];
    });
    if (typeof raw.publicBase === 'string' && raw.publicBase) db.publicBase = raw.publicBase;
    if (raw.aiConfig && typeof raw.aiConfig === 'object') {
      db.aiConfig = Object.assign({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' }, raw.aiConfig);
    }
  } catch (e) {
    console.error('读取数据失败：', e.message);
  }
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify(db));
    } catch (e) {
      console.error('保存数据失败：', e.message);
    }
  }, 300);
}

// ---------------------------------------------------------------- 工具

const uid = () => crypto.randomBytes(8).toString('hex');
const now = () => Date.now();
const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 32).toString('hex');

function pub(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    nickname: user.nickname,
    avatar: user.avatar || '',
    color: user.color || 0,
    title: user.title || '',
    coins: user.coins || 0,
    isAdmin: !!user.isAdmin,
    items: Array.isArray(user.items) ? user.items : [],
    hasPayPass: !!user.payPass,
    aiReady: !!user.aiReady,
    parseQuota: user.parseQuota === undefined ? 1 : user.parseQuota,
    aiQuota: user.aiQuota === undefined ? 0 : user.aiQuota,
    diskAccess: !!(user.diskAccess || user.isAdmin),
    online: sockets.has(user.id),
    lastSeen: user.lastSeen || 0,
  };
}

function findUserByName(name) {
  const lower = String(name || '').toLowerCase();
  return Object.values(db.users).find((u) => u.username.toLowerCase() === lower);
}

function createUser(username, password, nickname, avatar, color) {
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: uid(),
    username,
    salt,
    pass: hashPassword(password, salt),
    nickname,
    avatar: avatar || '',
    color: color || 0,
    title: '',
    coins: 0,
    isAdmin: false,
    items: [],
    paySalt: '',
    payPass: '',
    parseQuota: 1,
    aiQuota: 0,
    diskAccess: false,
    usedCards: [],
    createdAt: now(),
  };
  db.users[user.id] = user;
  return user;
}

// ---------------------------------------------------------------- 文件

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/zip': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
};

const EXT_MIME = {};
Object.keys(MIME_EXT).forEach((m) => { EXT_MIME[MIME_EXT[m]] = m; });
EXT_MIME['.jpeg'] = 'image/jpeg';
EXT_MIME['.heic'] = 'image/heic';
EXT_MIME['.mov'] = 'video/quicktime';
EXT_MIME['.bin'] = 'application/octet-stream';

function extFor(mime, name) {
  if (MIME_EXT[mime]) return MIME_EXT[mime];
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext && EXT_MIME[ext]) return ext;
  return '.bin';
}

function saveFile(base64, mime, originalName) {
  const buffer = Buffer.from(base64, 'base64');
  const name = uid() + extFor(mime, originalName);
  fs.writeFileSync(path.join(FILES_DIR, name), buffer);
  return { name, size: buffer.length, url: '/files/' + name };
}

// ---------------------------------------------------------------- 会话

function directConversation(a, b) {
  const found = Object.values(db.conversations).find(
    (c) => c.kind === 'private' && c.memberIds.length === 2 &&
      c.memberIds.includes(a) && c.memberIds.includes(b)
  );
  if (found) return found;
  const conv = {
    id: uid(), kind: 'private', name: '', ownerId: a,
    memberIds: [a, b], createdAt: now(),
  };
  db.conversations[conv.id] = conv;
  db.messages[conv.id] = [];
  save();
  return conv;
}

function officialGroup() {
  let group = Object.values(db.conversations).find((c) => c.kind === 'group' && c.official);
  if (group) return group;
  const admin = findUserByName('admin');
  group = {
    id: uid(), kind: 'group', name: '官方公告', avatar: '', official: true,
    ownerId: admin ? admin.id : '', memberIds: admin ? [admin.id] : [],
    createdAt: now(),
  };
  db.conversations[group.id] = group;
  db.messages[group.id] = [];
  save();
  return group;
}

function addMessage(conv, sender, payload) {
  const message = {
    id: uid(),
    conversationId: conv.id,
    senderId: sender.id,
    senderName: sender.nickname,
    senderAvatar: sender.avatar || '',
    senderTitle: sender.title || '',
    kind: payload.kind || 'text',
    text: payload.text || '',
    url: payload.url || '',
    name: payload.name || '',
    size: payload.size || 0,
    amount: payload.amount || 0,
    toUserId: payload.toUserId || '',
    toName: payload.toName || '',
    packetId: payload.packetId || '',
    packetTotal: payload.packetTotal || 0,
    packetCount: payload.packetCount || 0,
    packetClaimed: payload.packetClaimed || 0,
    packetTarget: payload.packetTarget || '',
    packetTargetId: payload.packetTargetId || '',
    packetClaimedBy: payload.packetClaimedBy || [],
    deleted: false,
    burn: Number(payload.burn) || 0,
    expiresAt: Number(payload.expiresAt) || 0,
    edited: false,
    editedAt: 0,
    expired: false,
    createdAt: now(),
  };
  if (!db.messages[conv.id]) db.messages[conv.id] = [];
  db.messages[conv.id].push(message);
  save();
  broadcast(conv.memberIds, { type: 'message', message, conversationId: conv.id });
  return message;
}

function officialTell(user, text) {
  const admin = findUserByName('admin');
  if (!admin) return;
  const conv = directConversation(admin.id, user.id);
  addMessage(conv, admin, { kind: 'system', text });
}

function convView(conv, viewerId) {
  const members = conv.memberIds.map((id) => pub(db.users[id])).filter(Boolean);
  const nowTs = now();
  const msgs = (db.messages[conv.id] || []).filter((m) => !(m.expiresAt && m.expiresAt <= nowTs));
  const last = msgs[msgs.length - 1];
  let title = conv.name || '对话';
  let avatar = conv.avatar || '';
  if (conv.kind === 'private') {
    const other = members.find((m) => m.id !== viewerId) || members[0];
    title = other ? other.nickname : '对话';
    avatar = other ? other.avatar : '';
  }
  let lastText = '';
  if (last) {
    if (last.deleted) lastText = '消息已删除';
    else if (last.kind === 'image') lastText = '[图片]';
    else if (last.kind === 'file') lastText = '[文件] ' + (last.name || '');
    else if (last.kind === 'screenshot') lastText = '[截屏提醒]';
    else if (last.expired) lastText = '[文件已过期]';
    else lastText = last.text;
  }
  return {
    id: conv.id, kind: conv.kind, name: conv.name || '', title, avatar, members,
    ownerId: conv.ownerId || '', announce: conv.announce || '',
    reads: conv.reads || {},
    lastText, lastAt: last ? last.createdAt : conv.createdAt,
  };
}

// ---------------------------------------------------------------- WebSocket

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const sockets = new Map();

function sendFrame(client, text) {
  const payload = Buffer.from(text);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (client.socket.writable) client.socket.write(Buffer.concat([header, payload]));
}

function broadcast(userIds, payload) {
  const data = JSON.stringify(payload);
  userIds.forEach((id) => {
    const set = sockets.get(id);
    if (!set) return;
    set.forEach((client) => sendFrame(client, data));
  });
}

function broadcastAll(payload) {
  broadcast(Array.from(sockets.keys()), payload);
}

function handleOpcode(client, opcode, payload) {
  if (opcode === 0x8) { client.socket.end(); return; }
  if (opcode === 0x9) {
    if (client.socket.writable) client.socket.write(Buffer.from([0x8a, 0]));
    return;
  }
  if (opcode === 0x1) {
    const text = payload.toString('utf8');
    if (text === 'ping') { sendFrame(client, JSON.stringify({ type: 'pong' })); return; }
    if (text.length > 400000) return;
    let obj = null;
    try { obj = JSON.parse(text); } catch (e) { return; }
    if (!obj || obj.type !== 'call' || !obj.to) return;
    const target = String(obj.to);
    if (!db.users[target]) return;
    broadcast([target], {
      type: 'call',
      from: client.userId,
      fromName: (db.users[client.userId] && db.users[client.userId].nickname) || '',
      action: String(obj.action || '').slice(0, 16),
      callId: String(obj.callId || '').slice(0, 64),
      video: !!obj.video,
      data: typeof obj.data === 'string' ? obj.data : '',
    });
  }
}

function parseFrames(client, chunk) {
  client.buf = client.buf ? Buffer.concat([client.buf, chunk]) : chunk;
  for (;;) {
    const buf = client.buf;
    if (buf.length < 2) return;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2); offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      len = Number(buf.readBigUInt64BE(2)); offset = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (buf.length < offset + maskLen + len) return;
    let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
    if (masked) {
      const mask = buf.subarray(offset, offset + 4);
      const out = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i % 4];
      payload = out;
    }
    client.buf = buf.subarray(offset + maskLen + len);
    handleOpcode(client, opcode, payload);
  }
}

// ---------------------------------------------------------------- 聊天附件 10 天自动清理

const FILE_TTL_MS = 10 * 24 * 3600 * 1000;

function cleanupExpiredChatFiles() {
  const t = now();
  let changed = false;
  const used = new Set();
  // 头像不能当成普通附件删掉
  Object.values(db.users).forEach((u) => {
    if (u && typeof u.avatar === 'string' && u.avatar.startsWith('/files/')) used.add(u.avatar);
  });
  const expiredUrls = new Set();
  Object.keys(db.messages).forEach((cid) => {
    const list = db.messages[cid] || [];
    list.forEach((m) => {
      if (!m || !m.url || !String(m.url).startsWith('/files/')) return;
      if ((m.createdAt || 0) + FILE_TTL_MS <= t) {
        expiredUrls.add(m.url);
        m.expired = true;
        m.url = '';
        m.size = 0;
        changed = true;
      } else {
        used.add(m.url);
      }
    });
  });
  // 消息里的附件过期后，没有其它消息或头像再用到就立刻从磁盘删掉
  expiredUrls.forEach((url) => {
    if (used.has(url)) return;
    try { fs.unlinkSync(path.join(FILES_DIR, path.basename(url))); } catch (e) {}
  });
  try {
    fs.readdirSync(FILES_DIR).forEach((name) => {
      const p = path.join(FILES_DIR, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && !used.has('/files/' + name) && st.mtimeMs + FILE_TTL_MS <= t) fs.unlinkSync(p);
      } catch (e) {}
    });
  } catch (e) {}
  if (changed) save();
}
setInterval(cleanupExpiredChatFiles, 30 * 60 * 1000).unref();

// ---------------------------------------------------------------- 限流

const hits = new Map();
function limited(key, max, windowMs) {
  const t = now();
  const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
  arr.push(t);
  hits.set(key, arr);
  return arr.length > max;
}

// ---------------------------------------------------------------- 代理缓存

const proxyCache = new Map();   // key -> { at, type, body, disposition }
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_MAX = 150;

function cacheGet(key) {
  const hit = proxyCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL) { proxyCache.delete(key); return null; }
  return hit;
}

function cachePut(key, value) {
  if (proxyCache.size >= CACHE_MAX) {
    const first = proxyCache.keys().next().value;
    if (first) proxyCache.delete(first);
  }
  proxyCache.set(key, { ...value, at: Date.now() });
}

// ---------------------------------------------------------------- 路由

const routes = [];
function route(method, pattern, handler, opts) {
  routes.push({
    method,
    parts: pattern.split('/').filter(Boolean),
    handler,
    auth: (opts && opts.auth) || false,
    admin: (opts && opts.admin) || false,
    binary: (opts && opts.binary) || false,
    disk: (opts && opts.disk) || false,
  });
}

function matchRoute(method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== method) continue;
    if (r.parts.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < r.parts.length; i++) {
      const p = r.parts[i];
      if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
      else if (p !== parts[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------- 接口

route('GET', '/api/health', () => ({ body: { ok: true, name: 'chat-server', time: now() } }));

route('POST', '/api/captcha', (ctx) => {
  if (limited('captcha:' + ctx.ip, 30, 60 * 1000)) {
    return { status: 429, body: { error: '请求太频繁，等一分钟再试' } };
  }
  const id = uid();
  const { code, png } = makeCaptcha();
  db.captchas[id] = { code, exp: now() + 3 * 60 * 1000 };
  save();
  return { body: { id, image: png.toString('base64') } };
});

route('POST', '/api/register', (ctx) => {
  if (limited('register:' + ctx.ip, 10, 10 * 60 * 1000)) {
    return { status: 429, body: { error: '注册太频繁，稍后再试' } };
  }
  const b = ctx.body || {};
  const uname = String(b.username || '').trim();
  const pass = String(b.password || '');
  const nick = String(b.nickname || '').trim() || uname;

  const cap = db.captchas[b.captchaId];
  if (!cap || cap.exp < now()) {
    if (b.captchaId) delete db.captchas[b.captchaId];
    return { status: 400, body: { error: '验证码已过期，点一下图片换一张' } };
  }
  if (String(b.captcha || '').trim() !== cap.code) {
    return { status: 400, body: { error: '验证码不对' } };
  }
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(uname)) {
    return { status: 400, body: { error: '用户名要 3-20 位，只能用字母、数字、下划线' } };
  }
  if (pass.length < 6) return { status: 400, body: { error: '密码至少 6 位' } };
  if (nick.length > 12) return { status: 400, body: { error: '昵称最多 12 个字' } };
  if (findUserByName(uname)) return { status: 400, body: { error: '这个用户名已经被注册了' } };

  delete db.captchas[b.captchaId];

  const user = createUser(uname, pass, nick, '', Number(b.color) || 0);
  const group = officialGroup();
  if (!group.memberIds.includes(user.id)) group.memberIds.push(user.id);

  const token = crypto.randomBytes(24).toString('hex');
  db.tokens[token] = user.id;
  save();

  const admin = findUserByName('admin');
  addMessage(group, admin || user, {
    kind: 'system',
    text: '欢迎 ' + nick + ' 加入。称号和金币由玄谈官方发放，有问题可以直接私信。',
  });

  return { body: { token, user: pub(user) } };
});

route('POST', '/api/login', (ctx) => {
  if (limited('login:' + ctx.ip, 20, 5 * 60 * 1000)) {
    return { status: 429, body: { error: '尝试次数太多，过几分钟再试' } };
  }
  const b = ctx.body || {};
  const user = findUserByName(b.username);
  if (!user) return { status: 400, body: { error: '用户名或密码不对' } };
  const hash = hashPassword(String(b.password || ''), user.salt);
  const a = Buffer.from(hash, 'hex');
  const c = Buffer.from(user.pass, 'hex');
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) {
    return { status: 400, body: { error: '用户名或密码不对' } };
  }
  const token = crypto.randomBytes(24).toString('hex');
  db.tokens[token] = user.id;   // token 不过期，服务端不重启就一直有效
  save();
  return { body: { token, user: pub(user) } };
});

route('POST', '/api/logout', (ctx) => {
  delete db.tokens[ctx.token];
  save();
  return { body: { ok: true } };
}, { auth: true });

route('GET', '/api/me', (ctx) => ({ body: pub(ctx.user) }), { auth: true });

route('PATCH', '/api/me', (ctx) => {
  const b = ctx.body || {};
  if (b.nickname !== undefined) {
    const nick = String(b.nickname).trim();
    if (!nick || nick.length > 12) return { status: 400, body: { error: '昵称要 1-12 个字' } };
    ctx.user.nickname = nick;
  }
  if (b.avatarData) {
    const buf = Buffer.from(String(b.avatarData), 'base64');
    if (buf.length > MAX_AVATAR) {
      return { status: 400, body: { error: '头像压缩后超过 120KB，请重试' } };
    }
    const saved = saveFile(String(b.avatarData), String(b.avatarMime || 'image/jpeg'), 'avatar.jpg');
    ctx.user.avatar = saved.url;
  }
  if (b.color !== undefined) ctx.user.color = Number(b.color) || 0;
  save();
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: pub(ctx.user) };
}, { auth: true });

route('POST', '/api/password', (ctx) => {
  const b = ctx.body || {};
  const oldHash = hashPassword(String(b.oldPassword || ''), ctx.user.salt);
  if (oldHash !== ctx.user.pass) return { status: 400, body: { error: '原密码不对' } };
  const np = String(b.newPassword || '');
  if (np.length < 6) return { status: 400, body: { error: '新密码至少 6 位' } };
  ctx.user.salt = crypto.randomBytes(16).toString('hex');
  ctx.user.pass = hashPassword(np, ctx.user.salt);
  save();
  return { body: { ok: true } };
}, { auth: true });

route('GET', '/api/users', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const list = Object.values(db.users)
    .filter((u) => u.id !== ctx.user.id)
    .filter((u) => !q || u.nickname.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50)
    .map(pub);
  return { body: list };
}, { auth: true });

route('GET', '/api/conversations', (ctx) => {
  const list = Object.values(db.conversations)
    .filter((c) => c.memberIds.includes(ctx.user.id))
    .map((c) => convView(c, ctx.user.id))
    .sort((a, b) => b.lastAt - a.lastAt);
  return { body: list };
}, { auth: true });

route('POST', '/api/conversations/direct', (ctx) => {
  const other = db.users[String((ctx.body || {}).userId || '')];
  if (!other) return { status: 404, body: { error: '找不到这个用户' } };
  const conv = directConversation(ctx.user.id, other.id);
  save();
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

route('POST', '/api/conversations/group', (ctx) => {
  const b = ctx.body || {};
  const groupName = String(b.name || '').trim();
  if (!groupName || groupName.length > 20) {
    return { status: 400, body: { error: '群名要 1-20 个字' } };
  }
  const ids = new Set([ctx.user.id]);
  (Array.isArray(b.memberIds) ? b.memberIds : []).forEach((id) => {
    if (db.users[id]) ids.add(id);
  });
  if (ids.size < 2) return { status: 400, body: { error: '至少选一个成员' } };
  const conv = {
    id: uid(), kind: 'group', name: groupName, avatar: '',
    ownerId: ctx.user.id, memberIds: Array.from(ids), createdAt: now(),
  };
  db.conversations[conv.id] = conv;
  db.messages[conv.id] = [];
  addMessage(conv, ctx.user, { kind: 'system', text: ctx.user.nickname + ' 创建了群聊「' + groupName + '」' });
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

route('POST', '/api/conversations/:id/members', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 404, body: { error: '会话不存在' } };
  }
  if (conv.kind !== 'group') return { status: 400, body: { error: '私聊不能加人' } };
  (Array.isArray((ctx.body || {}).memberIds) ? ctx.body.memberIds : []).forEach((id) => {
    if (db.users[id] && !conv.memberIds.includes(id)) conv.memberIds.push(id);
  });
  save();
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

// 已读回执：记录某个成员读到了哪里
route('POST', '/api/conversations/:id/read', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 404, body: { error: '会话不存在' } };
  }
  if (!conv.reads || typeof conv.reads !== 'object') conv.reads = {};
  conv.reads[ctx.user.id] = now();
  save();
  broadcast(conv.memberIds, { type: 'read', conversationId: conv.id, userId: ctx.user.id, at: conv.reads[ctx.user.id] });
  return { body: { ok: true, at: conv.reads[ctx.user.id] } };
}, { auth: true });

// 群管理：改群名 / 群头像 / 群公告（仅群主）
route('PATCH', '/api/conversations/:id', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 404, body: { error: '会话不存在' } };
  }
  if (conv.kind !== 'group') return { status: 400, body: { error: '只有群聊可以修改' } };
  if (conv.ownerId !== ctx.user.id && !ctx.user.isAdmin) {
    return { status: 403, body: { error: '只有群主可以修改群资料' } };
  }
  const b = ctx.body || {};
  let changed = false;
  if (b.name !== undefined) {
    const name = String(b.name || '').trim();
    if (!name || name.length > 20) return { status: 400, body: { error: '群名要 1-20 个字' } };
    conv.name = name;
    changed = true;
  }
  if (b.announce !== undefined) {
    conv.announce = String(b.announce || '').slice(0, 500);
    changed = true;
  }
  if (b.avatarData) {
    const size = Buffer.byteLength(String(b.avatarData), 'base64');
    if (size > MAX_AVATAR) return { status: 400, body: { error: '群头像压缩后超过 120KB，请重试' } };
    const saved = saveFile(String(b.avatarData), String(b.avatarMime || 'image/jpeg'), 'group-avatar.jpg');
    conv.avatar = saved.url;
    changed = true;
  }
  if (!changed) return { status: 400, body: { error: '没有要修改的内容' } };
  save();
  broadcast(conv.memberIds, { type: 'conversation_update', conversationId: conv.id, name: conv.name || '', avatar: conv.avatar || '', announce: conv.announce || '' });
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

// 群主：踢人
route('POST', '/api/conversations/:id/kick', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) return { status: 404, body: { error: '会话不存在' } };
  if (conv.kind !== 'group') return { status: 400, body: { error: '只有群聊可以踢人' } };
  if (conv.ownerId !== ctx.user.id && !ctx.user.isAdmin) return { status: 403, body: { error: '只有群主可以踢人' } };
  const targetId = String((ctx.body || {}).userId || '');
  if (targetId === ctx.user.id) return { status: 400, body: { error: '不能踢自己，请用退群或转让群主' } };
  const target = db.users[targetId];
  if (!target || !conv.memberIds.includes(targetId)) return { status: 404, body: { error: '这个成员不在群里' } };
  conv.memberIds = conv.memberIds.filter((id) => id !== targetId);
  if (conv.reads) delete conv.reads[targetId];
  addMessage(conv, ctx.user, { kind: 'system', text: (target.nickname || target.username) + ' 已被移出群聊' });
  save();
  broadcast([targetId], { type: 'conversation_removed', conversationId: conv.id });
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

// 群主转让
route('POST', '/api/conversations/:id/owner', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) return { status: 404, body: { error: '会话不存在' } };
  if (conv.kind !== 'group') return { status: 400, body: { error: '只有群聊有群主' } };
  if (conv.ownerId !== ctx.user.id && !ctx.user.isAdmin) return { status: 403, body: { error: '只有群主可以转让' } };
  const targetId = String((ctx.body || {}).userId || '');
  const target = db.users[targetId];
  if (!target || !conv.memberIds.includes(targetId)) return { status: 404, body: { error: '这个成员不在群里' } };
  if (targetId === conv.ownerId) return { status: 400, body: { error: '他已经是群主了' } };
  conv.ownerId = targetId;
  addMessage(conv, ctx.user, { kind: 'system', text: '群主已转让给 ' + (target.nickname || target.username) });
  save();
  broadcast(conv.memberIds, { type: 'conversation_update', conversationId: conv.id, ownerId: targetId });
  return { body: convView(conv, ctx.user.id) };
}, { auth: true });

// 退群（群主退群需要先转让）
route('POST', '/api/conversations/:id/leave', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) return { status: 404, body: { error: '会话不存在' } };
  if (conv.kind !== 'group') return { status: 400, body: { error: '只有群聊可以退群' } };
  const others = conv.memberIds.filter((id) => id !== ctx.user.id);
  if (conv.ownerId === ctx.user.id && others.length > 0) {
    return { status: 400, body: { error: '你是群主，退群前请先把群主转让给其他成员' } };
  }
  const me = ctx.user;
  if (others.length === 0) {
    delete db.conversations[conv.id];
    delete db.messages[conv.id];
    save();
    return { body: { ok: true, deleted: true } };
  }
  conv.memberIds = others;
  if (conv.reads) delete conv.reads[ctx.user.id];
  addMessage(conv, me, { kind: 'system', text: (me.nickname || me.username) + ' 退出了群聊' });
  save();
  broadcast([ctx.user.id], { type: 'conversation_removed', conversationId: conv.id });
  return { body: { ok: true } };
}, { auth: true });

route('GET', '/api/conversations/:id/messages', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 404, body: { error: '会话不存在' } };
  }
  const t = now();
  return { body: (db.messages[conv.id] || []).filter((m) => !(m.expiresAt && m.expiresAt <= t)).slice(-300) };
}, { auth: true });

route('POST', '/api/conversations/:id/messages', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 403, body: { error: '你不在这个会话里' } };
  }
  const b = ctx.body || {};
  const kind = String(b.kind || 'text');
  const text = String(b.text || '').trim();
  // 阅后即焚：秒数，0 表示不销毁；最长 30 天
  const burnSec = Math.max(0, Math.min(30 * 86400, Math.round(Number(b.burn) || 0)));
  const burnExtra = burnSec ? { burn: burnSec, expiresAt: now() + burnSec * 1000 } : {};
  if (kind === 'text' || kind === 'system') {
    if (!text) return { status: 400, body: { error: '消息不能为空' } };
    if (text.length > 2000) return { status: 400, body: { error: '消息太长了' } };
    return { body: addMessage(conv, ctx.user, { kind: 'text', text, ...burnExtra }) };
  }
  if (kind === 'screenshot') {
    return { body: addMessage(conv, ctx.user, { kind: 'screenshot', text: '', ...burnExtra }) };
  }
  if (kind === 'image') {
    if (!b.data) return { status: 400, body: { error: '没有收到图片' } };
    const size = Buffer.byteLength(String(b.data), 'base64');
    if (size > MAX_IMAGE) return { status: 400, body: { error: '图片压缩后超过 120KB，请重试' } };
    const saved = saveFile(String(b.data), String(b.mime || 'image/jpeg'), 'image.jpg');
    return { body: addMessage(conv, ctx.user, { kind: 'image', url: saved.url, size: saved.size, text: text, ...burnExtra }) };
  }
  if (kind === 'file') {
    if (!b.data) return { status: 400, body: { error: '没有收到文件' } };
    const size = Number(b.size) || Buffer.byteLength(String(b.data), 'base64');
    if (size > MAX_FILE) return { status: 400, body: { error: '文件不能超过 1MB' } };
    const saved = saveFile(String(b.data), String(b.mime || 'application/octet-stream'), String(b.name || 'file'));
    return { body: addMessage(conv, ctx.user, { kind: 'file', url: saved.url, name: String(b.name || '文件').slice(0, 80), size: saved.size, ...burnExtra }) };
  }
  return { status: 400, body: { error: '不支持的消息类型' } };
}, { auth: true });

// 双向删除：发送者或官方可以撤回，双方都看不到原文
route('POST', '/api/messages/:id/delete', (ctx) => {
  const messageId = ctx.params.id;
  let conv = null;
  let message = null;
  for (const c of Object.values(db.conversations)) {
    if (!c.memberIds.includes(ctx.user.id)) continue;
    const list = db.messages[c.id] || [];
    const found = list.find((m) => m.id === messageId);
    if (found) { conv = c; message = found; break; }
  }
  if (!message) return { status: 404, body: { error: '消息不存在' } };
  if (message.senderId !== ctx.user.id && !ctx.user.isAdmin) {
    return { status: 403, body: { error: '只能删除自己发的消息' } };
  }
  message.deleted = true;
  message.text = '';
  message.url = '';
  message.name = '';
  message.size = 0;
  save();
  broadcast(conv.memberIds, { type: 'deleted', conversationId: conv.id, messageId });
  return { body: message };
}, { auth: true });

// 编辑自己发的文字消息
route('POST', '/api/messages/:id/edit', (ctx) => {
  const text = String((ctx.body || {}).text || '').trim();
  if (!text) return { status: 400, body: { error: '消息不能为空' } };
  if (text.length > 2000) return { status: 400, body: { error: '消息太长了' } };
  let conv = null;
  let message = null;
  for (const c of Object.values(db.conversations)) {
    if (!c.memberIds.includes(ctx.user.id)) continue;
    const found = (db.messages[c.id] || []).find((m) => m.id === ctx.params.id);
    if (found) { conv = c; message = found; break; }
  }
  if (!message) return { status: 404, body: { error: '消息不存在' } };
  if (message.senderId !== ctx.user.id) return { status: 403, body: { error: '只能编辑自己的消息' } };
  if (message.deleted) return { status: 400, body: { error: '消息已撤回' } };
  if (message.kind !== 'text') return { status: 400, body: { error: '只能编辑文字消息' } };
  message.text = text;
  message.edited = true;
  message.editedAt = now();
  save();
  broadcast(conv.memberIds, { type: 'edited', conversationId: conv.id, messageId: message.id, text, edited: true, editedAt: message.editedAt });
  return { body: message };
}, { auth: true });

// 官方：称号与金币

route('GET', '/api/admin/users', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const list = Object.values(db.users)
    .filter((u) => !q || u.nickname.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 100)
    .map(pub);
  return { body: list };
}, { auth: true, admin: true });

route('POST', '/api/admin/title', (ctx) => {
  const b = ctx.body || {};
  const user = db.users[b.userId];
  if (!user) return { status: 404, body: { error: '找不到这个用户' } };
  const t = String(b.title || '').trim();
  if (t.length > 12) return { status: 400, body: { error: '称号最多 12 个字' } };
  user.title = t;
  save();
  if (t) officialTell(user, '官方给你授予了称号「' + t + '」');
  broadcast([user.id], { type: 'user', user: pub(user) });
  return { body: pub(user) };
}, { auth: true, admin: true });

route('POST', '/api/admin/coins', (ctx) => {
  const b = ctx.body || {};
  const user = db.users[b.userId];
  if (!user) return { status: 404, body: { error: '找不到这个用户' } };
  const delta = Math.round(Number(b.amount) || 0);
  if (!delta) return { status: 400, body: { error: '数量不能是 0' } };
  user.coins = Math.max(0, (user.coins || 0) + delta);
  save();
  const verb = delta > 0 ? '发放了 ' + delta + ' 金币' : '收回了 ' + Math.abs(delta) + ' 金币';
  officialTell(user, '官方给你' + verb + '，当前余额 ' + user.coins);
  broadcast([user.id], { type: 'user', user: pub(user) });
  return { body: pub(user) };
}, { auth: true, admin: true });

// ---------------------------------------------------------------- 支付密码 / 转账

route('POST', '/api/paypass', (ctx) => {
  const pass = String((ctx.body || {}).pass || '');
  if (!/^\d{6}$/.test(pass)) return { status: 400, body: { error: '支付密码要 6 位数字' } };
  const salt = crypto.randomBytes(16).toString('hex');
  ctx.user.paySalt = salt;
  ctx.user.payPass = hashPassword(pass, salt);
  save();
  return { body: { ok: true, user: pub(ctx.user) } };
}, { auth: true });

function checkPayPass(user, pass) {
  if (!user.payPass) return '先设置支付密码';
  if (hashPassword(String(pass || ''), user.paySalt) !== user.payPass) return '支付密码不对';
  return '';
}

// 私信转账：金币从我转给对方，扣支付密码
route('POST', '/api/transfer', (ctx) => {
  const b = ctx.body || {};
  const amount = Math.round(Number(b.amount) || 0);
  const to = db.users[String(b.toUserId || '')];
  if (!to) return { status: 404, body: { error: '找不到这个用户' } };
  if (to.id === ctx.user.id) return { status: 400, body: { error: '不能转给自己' } };
  if (amount <= 0) return { status: 400, body: { error: '金额要大于 0' } };
  const bad = checkPayPass(ctx.user, b.pass);
  if (bad) return { status: 400, body: { error: bad } };
  if ((ctx.user.coins || 0) < amount) {
    return { status: 400, body: { error: '金币不够，当前 ' + (ctx.user.coins || 0) } };
  }
  ctx.user.coins -= amount;
  to.coins = (to.coins || 0) + amount;
  const conv = directConversation(ctx.user.id, to.id);
  const message = addMessage(conv, ctx.user, {
    kind: 'transfer', amount, toUserId: to.id, toName: to.nickname,
    text: '转账 ' + amount + ' 金币',
  });
  save();
  broadcast([to.id], { type: 'user', user: pub(to) });
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: { message, me: pub(ctx.user), to: pub(to) } };
}, { auth: true });

// ---------------------------------------------------------------- 红包

route('POST', '/api/conversations/:id/redpacket', (ctx) => {
  const conv = db.conversations[ctx.params.id];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 403, body: { error: '你不在这个会话里' } };
  }
  const b = ctx.body || {};
  let total = Math.round(Number(b.total) || 0);
  let count = Math.round(Number(b.count) || 0);
  const targetId = String(b.targetUserId || '');
  let target = null;
  if (targetId) {
    target = db.users[targetId];
    if (!target || !conv.memberIds.includes(targetId)) {
      return { status: 400, body: { error: '这个人不在会话里' } };
    }
    count = 1;
  }
  if (total <= 0) return { status: 400, body: { error: '总金额要大于 0' } };
  if (count < 1) return { status: 400, body: { error: '份数至少 1 份' } };
  if (total < count) return { status: 400, body: { error: '每份至少 1 金币' } };
  if ((ctx.user.coins || 0) < total) {
    return { status: 400, body: { error: '金币不够，当前 ' + (ctx.user.coins || 0) } };
  }
  ctx.user.coins -= total;
  const packet = {
    id: uid(), convId: conv.id, senderId: ctx.user.id,
    total, count, targetUserId: target ? target.id : '',
    claimed: [], messageId: '', createdAt: now(),
  };
  const message = addMessage(conv, ctx.user, {
    kind: 'redpacket',
    text: target ? ('发给 ' + target.nickname + ' 的红包') : '拼手气红包',
    packetId: packet.id, packetTotal: total, packetCount: count, packetClaimed: 0,
    packetTarget: target ? target.nickname : '', packetTargetId: target ? target.id : '',
  });
  packet.messageId = message.id;
  db.redpackets[packet.id] = packet;
  save();
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: { message, me: pub(ctx.user) } };
}, { auth: true });

route('POST', '/api/redpackets/:id/claim', (ctx) => {
  const packet = db.redpackets[ctx.params.id];
  if (!packet) return { status: 404, body: { error: '红包不存在' } };
  const conv = db.conversations[packet.convId];
  if (!conv || !conv.memberIds.includes(ctx.user.id)) {
    return { status: 403, body: { error: '你不在这个会话里' } };
  }
  if (packet.targetUserId && packet.targetUserId !== ctx.user.id) {
    return { status: 403, body: { error: '这个红包是发给别人的' } };
  }
  if (packet.claimed.some((c) => c.userId === ctx.user.id)) {
    return { status: 400, body: { error: '你已经领过了' } };
  }
  if (packet.claimed.length >= packet.count) {
    return { status: 400, body: { error: '红包已经领完了' } };
  }
  const left = packet.count - packet.claimed.length;
  const gotSoFar = packet.claimed.reduce((sum, c) => sum + c.amount, 0);
  const share = left === 1 ? packet.total - gotSoFar : Math.floor(packet.total / packet.count);
  packet.claimed.push({
    userId: ctx.user.id, nickname: ctx.user.nickname, amount: share, at: now(),
  });
  ctx.user.coins = (ctx.user.coins || 0) + share;
  const list = db.messages[conv.id] || [];
  const msg = list.find((m) => m.id === packet.messageId);
  if (msg) {
    msg.packetClaimed = packet.claimed.length;
    msg.packetClaimedBy = packet.claimed.map((c) => c.userId);
  }
  save();
  if (msg) broadcast(conv.memberIds, { type: 'message_update', conversationId: conv.id, message: msg });
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return {
    body: {
      amount: share, coins: ctx.user.coins || 0,
      claimed: packet.claimed.length, count: packet.count,
      message: msg || null,
    },
  };
}, { auth: true });

// ---------------------------------------------------------------- 商店

const SHOP = [
  { id: 'title_newbie', type: 'title', value: '新人', name: '称号 · 新人', desc: '低调起步', price: 200 },
  { id: 'title_active', type: 'title', value: '活跃', name: '称号 · 活跃', desc: '常在线的意思', price: 800 },
  { id: 'title_vip', type: 'title', value: '贵宾', name: '称号 · 贵宾', desc: '金色徽章挂在名字旁', price: 2000 },
  { id: 'title_elder', type: 'title', value: '元老', name: '称号 · 元老', desc: '老资格', price: 5000 },
  { id: 'title_boss', type: 'title', value: '大佬', name: '称号 · 大佬', desc: '一看就不好惹', price: 12000 },
  { id: 'title_gold', type: 'title', value: '黄金会员', name: '称号 · 黄金会员', desc: '黑金最靓的那个', price: 30000 },
  {
    id: 'ai_chat', type: 'unlock', name: 'AI 助手', desc: '兑换后通讯录里出现 AI 助手，可以随便聊',
    price: 6000,
  },
  {
    id: 'ai_code', type: 'unlock', name: 'AI 写代码', desc: '让 AI 助手帮你写代码、改代码',
    price: 20000, requires: 'ai_chat',
  },
];

route('GET', '/api/shop', (ctx) => {
  const items = (ctx.user.items || []);
  return {
    body: {
      coins: ctx.user.coins || 0,
      items: SHOP.map((it) => ({ ...it, owned: items.includes(it.id) })),
    },
  };
}, { auth: true });

route('POST', '/api/shop/buy', (ctx) => {
  const id = String((ctx.body || {}).itemId || '');
  const item = SHOP.find((x) => x.id === id);
  if (!item) return { status: 404, body: { error: '没有这个商品' } };
  const items = ctx.user.items || (ctx.user.items = []);
  if (items.includes(item.id)) return { status: 400, body: { error: '你已经有了' } };
  if (item.type === 'title' && ctx.user.title === item.value) {
    return { status: 400, body: { error: '你现在挂的就是这个称号' } };
  }
  if (item.requires && !items.includes(item.requires)) {
    return { status: 400, body: { error: '得先兑换 AI 助手' } };
  }
  if ((ctx.user.coins || 0) < item.price) {
    return { status: 400, body: { error: '金币不够，还差 ' + (item.price - (ctx.user.coins || 0)) } };
  }
  ctx.user.coins -= item.price;
  if (item.type === 'title') {
    ctx.user.title = item.value;
  } else {
    items.push(item.id);
  }
  save();
  broadcast([ctx.user.id], { type: 'user', user: pub(ctx.user) });
  return { body: { ok: true, user: pub(ctx.user) } };
}, { auth: true });

// ---------------------------------------------------------------- AI（DeepSeek）

route('GET', '/api/ai/status', (ctx) => ({
  body: {
    enabled: !!db.aiConfig.token,
    model: db.aiConfig.model || 'deepseek-chat',
    canChat: (ctx.user.aiQuota || 0) > 0,
    canCode: (ctx.user.aiQuota || 0) > 0,
    aiQuota: ctx.user.aiQuota || 0,
  },
}), { auth: true });

function aiConfigView() {
  return {
    enabled: !!db.aiConfig.token,
    baseUrl: db.aiConfig.baseUrl || 'https://api.deepseek.com',
    model: db.aiConfig.model || 'deepseek-chat',
    keyTail: db.aiConfig.token ? db.aiConfig.token.slice(-4) : '',
    keyLen: db.aiConfig.token ? db.aiConfig.token.length : 0,
    updatedAt: db.aiConfig.updatedAt || 0,
  };
}

route('GET', '/api/admin/ai', (ctx) => ({ body: aiConfigView() }), { auth: true, admin: true });

route('POST', '/api/admin/ai', (ctx) => {
  const b = ctx.body || {};
  const token = String(b.token || '').trim();
  const model = String(b.model || '').trim();
  const baseUrl = String(b.baseUrl || '').trim();
  if (token) {
    if (token.length < 8 || token.length > 300) {
      return { status: 400, body: { error: 'API Key 长度不对（8~300 个字符）' } };
    }
    db.aiConfig.token = token;
  }
  if (baseUrl) {
    if (!/^https?:\/\//i.test(baseUrl)) {
      return { status: 400, body: { error: 'API 地址要以 http:// 或 https:// 开头' } };
    }
    db.aiConfig.baseUrl = baseUrl.replace(/\/+$/, '');
  }
  if (model) db.aiConfig.model = model;
  if (b.clear === true) db.aiConfig.token = '';
  db.aiConfig.updatedAt = now();
  save();
  return { body: { ok: true, ...aiConfigView() } };
}, { auth: true, admin: true });

// 用当前配置实际请求一次 AI，确认 API 地址 / Key / 模型可用
route('POST', '/api/admin/ai/test', async (ctx) => {
  if (!db.aiConfig.token) return { status: 400, body: { error: '还没有配置 API Key' } };
  const started = now();
  let res;
  try {
    res = await fetch((db.aiConfig.baseUrl || 'https://api.deepseek.com') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + db.aiConfig.token },
      body: JSON.stringify({
        model: db.aiConfig.model || 'deepseek-chat',
        messages: [{ role: 'user', content: '只回复两个字：正常' }],
        temperature: 0,
        stream: false,
      }),
    });
  } catch (e) {
    return { status: 502, body: { error: '连不上 AI 接口：' + e.message } };
  }
  const raw = await res.text();
  let data = null;
  try { data = JSON.parse(raw); } catch (e) { data = null; }
  if (!res.ok || !data) {
    const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status + ' ' + raw.slice(0, 120));
    return { status: 502, body: { error: 'AI 接口返回错误：' + msg } };
  }
  const reply = (((data.choices || [])[0] || {}).message || {}).content || '';
  return {
    body: {
      ok: true,
      reply: String(reply).trim(),
      model: data.model || db.aiConfig.model,
      ms: now() - started,
      baseUrl: db.aiConfig.baseUrl || 'https://api.deepseek.com',
    },
  };
}, { auth: true, admin: true });

route('POST', '/api/ai/chat', async (ctx) => {
  if (!db.aiConfig.token) {
    return { status: 400, body: { error: '官方还没配置 AI，请让主账号在「我 → AI 设置」里填 DeepSeek 的 key' } };
  }
  if ((ctx.user.aiQuota || 0) <= 0) {
    return { status: 403, body: { error: 'AI 助手需要先填卡密兑换次数', code: 'NO_AI_QUOTA' } };
  }
  const canCode = true;
  const incoming = Array.isArray((ctx.body || {}).messages) ? ctx.body.messages : [];
  if (!incoming.length) return { status: 400, body: { error: '没有内容' } };
  const cleaned = incoming.slice(-20).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 8000),
  }));
  const system = canCode
    ? '你是玄谈 App 里的 AI 助手，用简体中文回答。你既能正常聊天，也能写代码：写代码时给出完整可运行的文件或片段，说明放哪里、怎么跑，不要省略关键部分。'
    : '你是玄谈 App 里的 AI 助手，用简体中文回答。只做日常聊天和解释，不写代码；如果用户要写代码，告诉他去商店兑换「AI 写代码」。';
  let res;
  try {
    res = await fetch((db.aiConfig.baseUrl || 'https://api.deepseek.com') + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + db.aiConfig.token,
      },
      body: JSON.stringify({
        model: db.aiConfig.model || 'deepseek-chat',
        messages: [{ role: 'system', content: system }, ...cleaned],
        temperature: 0.7,
        stream: false,
      }),
    });
  } catch (e) {
    return { status: 502, body: { error: '连不上 DeepSeek：' + e.message } };
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!res.ok || !data) {
    const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
    return { status: 502, body: { error: 'DeepSeek 返回错误：' + msg } };
  }
  const reply = (((data.choices || [])[0] || {}).message || {}).content || '';
  ctx.user.aiQuota = Math.max(0, (ctx.user.aiQuota || 0) - 1);
  save();
  return { body: { reply: String(reply).trim(), model: data.model || db.aiConfig.model, aiQuota: ctx.user.aiQuota } };
}, { auth: true });

// 玄聊 App 的 AI 助手（对话界面里直接用，不扣卡密次数，仅限频）
route('POST', '/api/ai/xchat', async (ctx) => {
  if (!db.aiConfig.token) return { status: 400, body: { error: '官方还没配置 AI Key' } };
  if (limited('xai:' + ctx.user.id, 120, 60 * 1000)) return { status: 429, body: { error: '发得太快了，稍等一下' } };
  const incoming = Array.isArray((ctx.body || {}).messages) ? ctx.body.messages : [];
  if (!incoming.length) return { status: 400, body: { error: '没有内容' } };
  const cleaned = incoming.slice(-20).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content || '').slice(0, 4000),
  }));
  const system = '你是「玄聊」App 里的 AI 助手，用简体中文回答。回答简洁、直接、可以带一点幽默。';
  let res;
  try {
    res = await fetch((db.aiConfig.baseUrl || 'https://api.deepseek.com') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + db.aiConfig.token },
      body: JSON.stringify({
        model: db.aiConfig.model || 'deepseek-chat',
        messages: [{ role: 'system', content: system }, ...cleaned],
        temperature: 0.7,
        stream: false,
      }),
    });
  } catch (e) {
    return { status: 502, body: { error: '连不上 DeepSeek：' + e.message } };
  }
  const raw = await res.text();
  let data = null;
  try { data = JSON.parse(raw); } catch (e) { data = null; }
  if (!res.ok || !data) {
    const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
    return { status: 502, body: { error: 'DeepSeek 返回错误：' + msg } };
  }
  const reply = (((data.choices || [])[0] || {}).message || {}).content || '';
  return { body: { reply: String(reply).trim(), model: data.model || db.aiConfig.model } };
}, { auth: true });

// ---------------------------------------------------------------- 卡密 / 解析额度 / AI 透传

route('GET', '/api/quota', (ctx) => ({
  body: {
    parseQuota: ctx.user.parseQuota === undefined ? 1 : ctx.user.parseQuota,
    aiQuota: ctx.user.aiQuota || 0,
    diskAccess: !!(ctx.user.diskAccess || ctx.user.isAdmin),
  },
}), { auth: true });

route('POST', '/api/card/redeem', (ctx) => {
  const b = ctx.body || {};
  const code = String(b.code || '').trim().toUpperCase();
  if (!code) return { status: 400, body: { error: '请输入卡密' } };
  const card = db.cards[code] || Object.values(db.cards).find((c) => String(c.code || '').toUpperCase() === code);
  if (!card) return { status: 400, body: { error: '卡密不存在' } };
  if (card.enabled === false) return { status: 400, body: { error: '这张卡密已被禁用' } };
  if (card.usedBy) return { status: 400, body: { error: '这张卡密已经被使用过了' } };
  const addParse = Number(card.parseQuota) || 0;
  const addAI = Number(card.aiQuota) || 0;
  const addDisk = !!card.disk;
  if (addParse <= 0 && addAI <= 0 && !addDisk) return { status: 400, body: { error: '这张卡密没有额度' } };
  const alreadyDisk = !!(ctx.user.diskAccess || ctx.user.isAdmin);
  if (addDisk && alreadyDisk && addParse <= 0 && addAI <= 0) {
    return { status: 400, body: { error: '网盘权限已经开启了' } };
  }
  card.usedBy = ctx.user.id;
  card.usedByUsername = ctx.user.username;
  card.usedAt = now();
  ctx.user.parseQuota = (ctx.user.parseQuota === undefined ? 1 : ctx.user.parseQuota) + addParse;
  ctx.user.aiQuota = (ctx.user.aiQuota || 0) + addAI;
  let addedDisk = false;
  if (addDisk && !alreadyDisk) { ctx.user.diskAccess = true; addedDisk = true; }
  if (!Array.isArray(ctx.user.usedCards)) ctx.user.usedCards = [];
  ctx.user.usedCards.push(code);
  save();
  return { body: { ok: true, addedParse: addParse, addedAI: addAI, addedDisk, diskAccess: !!(ctx.user.diskAccess || ctx.user.isAdmin), parseQuota: ctx.user.parseQuota, aiQuota: ctx.user.aiQuota } };
}, { auth: true });

async function proxyParse(url) {
  const target = WM_PARSE_URL + '?url=' + encodeURIComponent(url);
  let res;
  try {
    res = await fetch(target, { headers: { 'X-API-Key': WM_KEY, 'Accept': 'application/json' } });
  } catch (e) {
    return { status: 502, body: { code: 502, message: '解析服务连接失败：' + e.message, data: null } };
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!data) return { status: 502, body: { code: 502, message: '解析服务返回异常', data: null } };
  return { status: 200, body: data };
}

async function handleParse(ctx) {
  const url = String((ctx.body && ctx.body.url) || ctx.query.get('url') || '').trim();
  if (!url) return { status: 400, body: { error: '缺少链接 url' } };
  if ((ctx.user.parseQuota || 0) <= 0) {
    return { status: 403, body: { error: '解析次数已用完，请填卡密兑换额度', code: 'NO_PARSE_QUOTA' } };
  }
  const out = await proxyParse(url);
  const code = out.body && (out.body.code === 200 || out.body.code === '200');
  if (code) {
    ctx.user.parseQuota = Math.max(0, (ctx.user.parseQuota || 1) - 1);
    save();
    if (out.body) out.body.parseQuota = ctx.user.parseQuota;
  }
  return out;
}

route('POST', '/api/parse', handleParse, { auth: true });
route('GET', '/api/parse', handleParse, { auth: true });

route('POST', '/api/ai/raw', async (ctx) => {
  if (!db.aiConfig.token) return { status: 400, body: { error: '官方还没配置 AI Key' } };
  if ((ctx.user.aiQuota || 0) <= 0) {
    return { status: 403, body: { error: 'AI 助手需要先填卡密兑换次数', code: 'NO_AI_QUOTA' } };
  }
  const b = ctx.body || {};
  const incoming = Array.isArray(b.messages) ? b.messages : [];
  if (!incoming.length) return { status: 400, body: { error: '没有内容' } };
  const messages = incoming.slice(-24).map((m) => {
    const out = { role: m.role === 'assistant' ? 'assistant' : (m.role === 'tool' ? 'tool' : (m.role === 'system' ? 'system' : 'user')), content: String(m.content === undefined ? '' : m.content).slice(0, 12000) };
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.name) out.name = m.name;
    return out;
  });
  const payload = {
    model: db.aiConfig.model || 'deepseek-chat',
    messages,
    temperature: 0.7,
    stream: false,
  };
  if (Array.isArray(b.tools) && b.tools.length) {
    payload.tools = b.tools;
    payload.tool_choice = b.tool_choice || 'auto';
  }
  let res;
  try {
    res = await fetch((db.aiConfig.baseUrl || 'https://api.deepseek.com') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + db.aiConfig.token },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return { status: 502, body: { error: '连不上 DeepSeek：' + e.message } };
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!res.ok || !data) {
    const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
    return { status: 502, body: { error: 'DeepSeek 返回错误：' + msg } };
  }
  const msg = (((data.choices || [])[0] || {}).message) || {};
  const last = messages[messages.length - 1];
  const shouldCharge = !last || last.role === 'user' || last.role === 'system';
  if (shouldCharge) ctx.user.aiQuota = Math.max(0, (ctx.user.aiQuota || 0) - 1);
  save();
  return { body: { message: msg, model: data.model || db.aiConfig.model, aiQuota: ctx.user.aiQuota || 0 } };
}, { auth: true });


// ---------------------------------------------------------------- 门户卡密验证 / 小游戏

function findCardByCode(raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!code) return null;
  const bare = code.replace(/-/g, '');
  return db.cards[code] || Object.values(db.cards).find((c) => {
    const cc = String(c.code || '').toUpperCase();
    return cc === code || cc.replace(/-/g, '') === bare;
  }) || null;
}

route('POST', '/api/portal/check', (ctx) => {
  if (limited('portalcheck:' + ctx.ip, 60, 60 * 1000)) {
    return { status: 429, body: { ok: false, error: '试得太频繁，等一分钟再试' } };
  }
  const card = findCardByCode((ctx.body || {}).code);
  if (!card) return { body: { ok: false, error: '卡密不存在' } };
  if (card.enabled === false) return { body: { ok: false, error: '这张卡密已被禁用' } };
  if (card.usedBy) {
    return { body: { ok: false, error: '这张卡密已经被使用过了', used: true, usedBy: card.usedByUsername || '', code: card.code } };
  }
  return {
    body: {
      ok: true, code: card.code, parseQuota: Number(card.parseQuota) || 0,
      aiQuota: Number(card.aiQuota) || 0, disk: !!card.disk,
      note: card.note || '', createdAt: card.createdAt || 0,
    },
  };
});

function cleanupRps() {
  const t = now();
  Object.keys(db.rpsInvites || {}).forEach((id) => {
    const inv = db.rpsInvites[id];
    if (!inv || (inv.status !== 'pending' && t - (inv.createdAt || 0) > 10 * 60 * 1000)) delete db.rpsInvites[id];
    else if (inv.status === 'pending' && t - (inv.createdAt || 0) > 3 * 60 * 1000) inv.status = 'expired';
  });
  Object.keys(db.rpsGames || {}).forEach((id) => {
    const g = db.rpsGames[id];
    if (!g) return;
    if (g.status !== 'playing' && t - (g.createdAt || 0) > 15 * 60 * 1000) delete db.rpsGames[id];
  });
}

function rpsGameView(g, viewerId) {
  if (!g) return null;
  const a = db.users[g.aId] || {};
  const b = db.users[g.bId] || {};
  const finished = g.status === 'finished';
  const myMove = viewerId === g.aId ? g.aMove : g.bMove;
  const otherMove = viewerId === g.aId ? g.bMove : g.aMove;
  const otherChosen = viewerId === g.aId ? g.bMove !== null && g.bMove !== undefined : g.aMove !== null && g.aMove !== undefined;
  let result = '';
  if (finished && g.winnerId) result = g.winnerId === viewerId ? 'win' : 'lose';
  else if (finished) result = 'draw';
  return {
    id: g.id, aId: g.aId, bId: g.bId,
    aName: a.nickname || a.username || '玩家', bName: b.nickname || b.username || '玩家',
    aAvatar: a.avatar || '', bAvatar: b.avatar || '',
    status: g.status,
    myMove: myMove === undefined ? null : myMove,
    otherMove: (finished && otherMove !== undefined) ? otherMove : null,
    otherChosen: !!otherChosen,
    result, winnerId: g.winnerId || '', createdAt: g.createdAt,
  };
}

function rpsInviteView(inv) {
  const from = db.users[inv.fromId] || {};
  const to = db.users[inv.toId] || {};
  return {
    id: inv.id, fromId: inv.fromId, toId: inv.toId,
    fromName: from.nickname || from.username || '玩家',
    fromAvatar: from.avatar || '', toName: to.nickname || to.username || '玩家',
    status: inv.status, createdAt: inv.createdAt,
  };
}

route('GET', '/api/game/online', (ctx) => {
  const list = Object.values(db.users)
    .filter((u) => u.id !== ctx.user.id)
    .map((u) => ({
      id: u.id, username: u.username, nickname: u.nickname, avatar: u.avatar || '',
      color: u.color || 0, online: sockets.has(u.id), isAdmin: !!u.isAdmin,
    }))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.nickname.localeCompare(b.nickname));
  return { body: { users: list, onlineCount: list.filter((u) => u.online).length } };
}, { auth: true });

route('POST', '/api/game/invite', (ctx) => {
  cleanupRps();
  const toId = String((ctx.body || {}).toUserId || '');
  const to = db.users[toId];
  if (!to) return { status: 404, body: { error: '找不到这个用户' } };
  if (toId === ctx.user.id) return { status: 400, body: { error: '不能邀请自己' } };
  const existing = Object.values(db.rpsInvites || {}).find((i) =>
    i.status === 'pending' && i.fromId === ctx.user.id && i.toId === toId);
  if (existing) return { body: rpsInviteView(existing) };
  const inv = { id: uid(), fromId: ctx.user.id, toId, status: 'pending', createdAt: now() };
  db.rpsInvites[inv.id] = inv;
  save();
  broadcast([toId], { type: 'game_invite', invite: rpsInviteView(inv) });
  return { body: rpsInviteView(inv) };
}, { auth: true });

route('GET', '/api/game/state', (ctx) => {
  cleanupRps();
  const me = ctx.user.id;
  const incoming = Object.values(db.rpsInvites || {})
    .filter((i) => i.toId === me && i.status === 'pending')
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(rpsInviteView);
  const outgoing = Object.values(db.rpsInvites || {})
    .filter((i) => i.fromId === me && i.status === 'pending')
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(rpsInviteView);
  const games = Object.values(db.rpsGames || {})
    .filter((g) => (g.aId === me || g.bId === me))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 6)
    .map((g) => rpsGameView(g, me));
  return { body: { incoming, outgoing, games } };
}, { auth: true });

route('POST', '/api/game/respond', (ctx) => {
  cleanupRps();
  const b = ctx.body || {};
  const inv = db.rpsInvites[String(b.inviteId || '')];
  if (!inv || inv.toId !== ctx.user.id) return { status: 404, body: { error: '邀请不存在或已过期' } };
  if (inv.status !== 'pending') return { status: 400, body: { error: '这个邀请已经处理过了' } };
  if (!b.accept) {
    inv.status = 'declined';
    save();
    broadcast([inv.fromId], { type: 'game_declined', inviteId: inv.id });
    return { body: { ok: true, accepted: false } };
  }
  inv.status = 'accepted';
  const game = {
    id: uid(), aId: inv.fromId, bId: inv.toId,
    aMove: null, bMove: null, status: 'playing', winnerId: '', createdAt: now(),
  };
  db.rpsGames[game.id] = game;
  save();
  broadcast([game.aId, game.bId], { type: 'game_start', gameId: game.id });
  return { body: { ok: true, accepted: true, game: rpsGameView(game, ctx.user.id) } };
}, { auth: true });

route('POST', '/api/game/move', (ctx) => {
  const b = ctx.body || {};
  const g = db.rpsGames[String(b.gameId || '')];
  if (!g) return { status: 404, body: { error: '对局不存在' } };
  if (g.aId !== ctx.user.id && g.bId !== ctx.user.id) return { status: 403, body: { error: '你不在这一局里' } };
  if (g.status !== 'playing') return { body: rpsGameView(g, ctx.user.id) };
  const move = Number(b.move);
  if (![0, 1, 2].includes(move)) return { status: 400, body: { error: '请选择石头、剪刀或布' } };
  if (ctx.user.id === g.aId) g.aMove = move; else g.bMove = move;
  if (g.aMove !== null && g.bMove !== null) {
    const d = (g.aMove - g.bMove + 3) % 3;
    g.winnerId = d === 0 ? '' : (d === 2 ? g.aId : g.bId);
    g.status = 'finished';
  }
  save();
  broadcast([g.aId, g.bId], { type: 'game_update', gameId: g.id });
  return { body: rpsGameView(g, ctx.user.id) };
}, { auth: true });

route('POST', '/api/game/cancel-invite', (ctx) => {
  const inv = db.rpsInvites[String((ctx.body || {}).inviteId || '')];
  if (!inv || inv.fromId !== ctx.user.id) return { status: 404, body: { error: '邀请不存在' } };
  inv.status = 'cancelled';
  save();
  broadcast([inv.toId], { type: 'game_invite_cancelled', inviteId: inv.id });
  return { body: { ok: true } };
}, { auth: true });

// 管理后台：卡密生成
function makeCardCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const block = () => Array.from({ length: 4 }, () => chars[crypto.randomInt(0, chars.length)]).join('');
  return 'PG-' + block() + '-' + block() + '-' + block();
}

route('GET', '/api/admin/cards', (ctx) => {
  const list = Object.values(db.cards).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { body: { cards: list, total: list.length } };
}, { auth: true, admin: true });

route('POST', '/api/admin/cards', (ctx) => {
  const b = ctx.body || {};
  const count = Math.max(1, Math.min(200, Number(b.count) || 1));
  const parseQuota = Math.max(0, Math.min(100000, Number(b.parseQuota) || 0));
  const aiQuota = Math.max(0, Math.min(100000, Number(b.aiQuota) || 0));
  const disk = !!b.disk;
  if (parseQuota <= 0 && aiQuota <= 0 && !disk) return { status: 400, body: { error: '解析次数、AI 次数、网盘权限至少要选一个' } };
  const note = String(b.note || '').slice(0, 60);
  const created = [];
  for (let i = 0; i < count; i++) {
    let code;
    do { code = makeCardCode(); } while (db.cards[code]);
    db.cards[code] = { code, parseQuota, aiQuota, disk, note, createdAt: now(), createdBy: ctx.user.username, enabled: true, usedBy: null, usedAt: null, usedByUsername: '' };
    created.push(code);
  }
  save();
  return { body: { ok: true, created } };
}, { auth: true, admin: true });

route('POST', '/api/admin/cards/:code/toggle', (ctx) => {
  const code = String(ctx.params.code || '').toUpperCase();
  const card = db.cards[code] || Object.values(db.cards).find((c) => String(c.code || '').toUpperCase() === code);
  if (!card) return { status: 404, body: { error: '卡密不存在' } };
  card.enabled = card.enabled === false;
  save();
  return { body: { ok: true, card } };
}, { auth: true, admin: true });


// ---------------------------------------------------------------- 雪地吃鸡 · 轻量单人版

const GAME_SKINS = ['frost_lord', 'night_gold', 'crimson_flame', 'aurora'];
const GAME_DEFAULT_EQUIPMENT = { helmet: 2, armor: 2, backpack: 2 };

function ensureGame(user) {
  if (!user.game || typeof user.game !== 'object') {
    user.game = {
      skinId: 'frost_lord',
      equipment: Object.assign({}, GAME_DEFAULT_EQUIPMENT),
      subwayCoins: 200,
      friends: [],
      createdAt: now(),
    };
  }
  if (!GAME_SKINS.includes(user.game.skinId)) user.game.skinId = 'frost_lord';
  if (!user.game.equipment || typeof user.game.equipment !== 'object') {
    user.game.equipment = Object.assign({}, GAME_DEFAULT_EQUIPMENT);
  }
  if (!Array.isArray(user.game.friends)) user.game.friends = [];
  if (typeof user.game.subwayCoins !== 'number' || !isFinite(user.game.subwayCoins)) user.game.subwayCoins = 0;
  return user.game;
}

function gameProfileView(user) {
  const g = ensureGame(user);
  const friends = g.friends.map((id) => db.users[id]).filter(Boolean).map((u) => ({
    id: u.id, username: u.username, nickname: u.nickname, avatar: u.avatar || '',
  }));
  return {
    skinId: g.skinId,
    equipment: {
      helmet: Number(g.equipment.helmet) || 0,
      armor: Number(g.equipment.armor) || 0,
      backpack: Number(g.equipment.backpack) || 0,
    },
    subwayCoins: Math.max(0, Math.round(g.subwayCoins || 0)),
    friendIds: g.friends.slice(),
    friends,
    isAdmin: !!user.isAdmin,
  };
}

route('GET', '/api/game/profile', (ctx) => {
  ensureGame(ctx.user);
  save();
  return { body: gameProfileView(ctx.user) };
}, { auth: true });

route('GET', '/api/game/config', (ctx) => ({
  body: {
    game: 'pubg_light_single',
    map: 'glacier_zone_advanced',
    fps: 120,
    quality: 'smooth',
    brightness: 100,
    lockSettings: true,
    skins: GAME_SKINS,
  },
}), { auth: true });

route('POST', '/api/game/profile/skin', (ctx) => {
  const skinId = String((ctx.body || {}).skinId || '');
  if (!GAME_SKINS.includes(skinId)) return { status: 400, body: { error: '未知皮肤' } };
  const g = ensureGame(ctx.user);
  g.skinId = skinId;
  save();
  return { body: gameProfileView(ctx.user) };
}, { auth: true });

route('GET', '/api/game/friends', (ctx) => {
  const g = ensureGame(ctx.user);
  return { body: { friends: gameProfileView(ctx.user).friends, friendIds: g.friends.slice() } };
}, { auth: true });

route('GET', '/api/game/friends/search', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const g = ensureGame(ctx.user);
  const list = Object.values(db.users)
    .filter((u) => u.id !== ctx.user.id)
    .filter((u) => !q || u.nickname.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 50)
    .map((u) => ({
      id: u.id, username: u.username, nickname: u.nickname, avatar: u.avatar || '',
      isFriend: g.friends.includes(u.id),
    }));
  return { body: list };
}, { auth: true });

route('POST', '/api/game/friends/add', (ctx) => {
  const targetId = String((ctx.body || {}).userId || '');
  const target = db.users[targetId];
  if (!target) return { status: 404, body: { error: '找不到这个用户' } };
  if (targetId === ctx.user.id) return { status: 400, body: { error: '不能加自己' } };
  const g = ensureGame(ctx.user);
  if (!g.friends.includes(targetId)) {
    g.friends.push(targetId);
    if (g.friends.length > 200) g.friends = g.friends.slice(-200);
    save();
  }
  return { body: gameProfileView(ctx.user) };
}, { auth: true });

route('POST', '/api/game/friends/remove', (ctx) => {
  const targetId = String((ctx.body || {}).userId || '');
  const g = ensureGame(ctx.user);
  g.friends = g.friends.filter((id) => id !== targetId);
  save();
  return { body: gameProfileView(ctx.user) };
}, { auth: true });

// 单人对局结算：服务端计算奖励，客户端不能自己涨币
route('POST', '/api/game/match/reward', (ctx) => {
  const b = ctx.body || {};
  const won = !!b.won;
  const kills = Math.max(0, Math.min(50, Number(b.kills) || 0));
  const coins = (won ? 30 : 8) + Math.min(kills, 20) * 2;
  const g = ensureGame(ctx.user);
  g.subwayCoins = Math.max(0, Math.round((g.subwayCoins || 0) + coins));
  save();
  return { body: { added: coins, subwayCoins: g.subwayCoins } };
}, { auth: true });

route('GET', '/api/game/admin/users', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const list = Object.values(db.users)
    .filter((u) => !q || u.nickname.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 100)
    .map((u) => Object.assign({ userId: u.id, username: u.username, nickname: u.nickname }, gameProfileView(u)));
  return { body: { users: list, skins: GAME_SKINS } };
}, { auth: true, admin: true });

route('POST', '/api/game/admin/user', (ctx) => {
  const b = ctx.body || {};
  const user = db.users[String(b.userId || '')];
  if (!user) return { status: 404, body: { error: '找不到这个用户' } };
  const g = ensureGame(user);
  if (b.skinId !== undefined) {
    if (!GAME_SKINS.includes(String(b.skinId))) return { status: 400, body: { error: '未知皮肤' } };
    g.skinId = String(b.skinId);
  }
  if (b.equipment && typeof b.equipment === 'object') {
    const eq = g.equipment;
    ['helmet', 'armor', 'backpack'].forEach((k) => {
      if (b.equipment[k] !== undefined) eq[k] = Math.max(0, Math.min(3, Math.round(Number(b.equipment[k]) || 0)));
    });
  }
  if (b.subwayCoins !== undefined) {
    const n = Math.round(Number(b.subwayCoins));
    if (!isFinite(n)) return { status: 400, body: { error: '地铁币数量不对' } };
    g.subwayCoins = Math.max(0, Math.min(1000000000, n));
  }
  save();
  broadcast([user.id], { type: 'user', user: pub(user) });
  return { body: { ok: true, user: Object.assign({ userId: user.id, username: user.username, nickname: user.nickname }, gameProfileView(user)) } };
}, { auth: true, admin: true });


// ---------------------------------------------------------------- 哔哩轻版（视频社区）

const BILI_CATEGORIES = ['推荐', '动画', '游戏', '音乐', '知识', '科技', '生活', '影视'];

function ensureUserBili(user) {
  if (!Array.isArray(user.biliFavs)) user.biliFavs = [];
  if (!Array.isArray(user.biliHistory)) user.biliHistory = [];
  return user;
}

function biliVideoView(v, ctxUser, token) {
  const u = ctxUser || {};
  const likedBy = Array.isArray(v.likedBy) ? v.likedBy : [];
  const coinedBy = Array.isArray(v.coinedBy) ? v.coinedBy : [];
  const favBy = Array.isArray(v.favBy) ? v.favBy : [];
  return {
    id: v.id,
    title: v.title,
    desc: v.desc || '',
    category: v.category || '动画',
    duration: v.duration || 0,
    uploaderId: v.uploaderId || '',
    uploaderUsername: v.uploaderUsername || '',
    uploaderName: v.uploaderName || '哔哩轻版',
    createdAt: v.createdAt || 0,
    views: v.views || 0,
    likes: likedBy.length,
    coins: coinedBy.length,
    favorites: favBy.length,
    commentCount: (v.comments || []).length,
    danmakuCount: (v.danmaku || []).length,
    liked: !!u.id && likedBy.includes(u.id),
    coined: !!u.id && coinedBy.includes(u.id),
    faved: !!u.id && favBy.includes(u.id),
    coverHue: Number(v.coverHue) || 340,
    fileUrl: '/api/bili/video/' + v.id + '/file?t=' + encodeURIComponent(token || ''),
  };
}

function biliDetailView(v, ctxUser, token) {
  const base = biliVideoView(v, ctxUser, token);
  const comments = (v.comments || []).slice().reverse().map((c) => ({
    id: c.id, userId: c.userId, nickname: c.nickname || '用户', avatar: c.avatar || '',
    text: c.text, createdAt: c.createdAt || 0, likes: c.likes || 0,
    isAdmin: !!c.isAdmin,
  }));
  const danmaku = (v.danmaku || []).slice(-300).map((d) => ({
    id: d.id, text: d.text, time: Number(d.time) || 0, color: d.color || '#ffffff',
  }));
  return Object.assign(base, { comments, danmaku });
}

function seedBiliIfNeeded() {
  if (!fs.existsSync(BILI_DIR)) fs.mkdirSync(BILI_DIR, { recursive: true });
  const seeds = [
    { file: 'sample1.mp4', title: '【测试视频】哔哩轻版开站演示', category: '动画', duration: 10, hue: 340, desc: '第一批试玩版自带测试视频，管理员可以在后台继续上传视频。' },
    { file: 'sample2.mp4', title: '小电视动画 · 播放 / 弹幕 / 三连测试', category: '动画', duration: 10, hue: 200, desc: '测试视频播放、弹幕、点赞、投币、收藏、评论。' },
  ];
  let added = false;
  for (const s of seeds) {
    const full = path.join(BILI_DIR, s.file);
    if (!fs.existsSync(full)) continue;
    let found = Object.values(db.biliVideos || {}).find((v) => v.fileName === s.file);
    if (found) continue;
    const admin = findUserByName('admin');
    const id = uid();
    db.biliVideos[id] = {
      id, fileName: s.file, title: s.title, desc: s.desc, category: s.category,
      duration: s.duration, coverHue: s.hue,
      uploaderId: admin ? admin.id : '', uploaderUsername: admin ? admin.username : 'admin',
      uploaderName: admin ? admin.nickname : '哔哩轻版',
      createdAt: now(), views: 0, likedBy: [], coinedBy: [], favBy: [],
      comments: [], danmaku: [
        { id: uid(), text: '小电视你好呀～', time: 0.5, color: '#ffffff' },
        { id: uid(), text: '哔哩轻版测试弹幕', time: 1.2, color: '#fb7299' },
        { id: uid(), text: '高清 1080P 测试', time: 2.0, color: '#78d5ff' },
      ],
    };
    added = true;
  }
  if (added) save();
}

route('GET', '/api/bili/feed', (ctx) => {
  seedBiliIfNeeded();
  ensureUserBili(ctx.user);
  const cat = String(ctx.query.get('category') || '推荐').trim();
  let list = Object.values(db.biliVideos || {});
  if (cat && cat !== '推荐' && cat !== '全部') list = list.filter((v) => v.category === cat);
  list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { body: { categories: BILI_CATEGORIES, videos: list.map((v) => biliVideoView(v, ctx.user, ctx.token)) } };
}, { auth: true });

route('GET', '/api/bili/search', (ctx) => {
  seedBiliIfNeeded();
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const list = Object.values(db.biliVideos || {})
    .filter((v) => !q || String(v.title || '').toLowerCase().includes(q) ||
      String(v.desc || '').toLowerCase().includes(q) ||
      String(v.category || '').toLowerCase().includes(q) ||
      String(v.uploaderName || '').toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 60);
  return { body: { videos: list.map((v) => biliVideoView(v, ctx.user, ctx.token)) } };
}, { auth: true });

route('GET', '/api/bili/video/:id', (ctx) => {
  seedBiliIfNeeded();
  const v = db.biliVideos[ctx.params.id];
  if (!v) return { status: 404, body: { error: '视频不存在' } };
  v.views = (v.views || 0) + 1;
  const u = ensureUserBili(ctx.user);
  u.biliHistory = [v.id].concat(u.biliHistory.filter((id) => id !== v.id)).slice(0, 60);
  save();
  return { body: biliDetailView(v, ctx.user, ctx.token) };
}, { auth: true });

function toggleBiliList(v, field, userId) {
  if (!Array.isArray(v[field])) v[field] = [];
  const i = v[field].indexOf(userId);
  if (i >= 0) v[field].splice(i, 1); else v[field].push(userId);
  return i < 0;
}

route('POST', '/api/bili/video/:id/like', (ctx) => {
  const v = db.biliVideos[ctx.params.id];
  if (!v) return { status: 404, body: { error: '视频不存在' } };
  toggleBiliList(v, 'likedBy', ctx.user.id);
  save();
  return { body: biliDetailView(v, ctx.user, ctx.token) };
}, { auth: true });

route('POST', '/api/bili/video/:id/coin', (ctx) => {
  const v = db.biliVideos[ctx.params.id];
  if (!v) return { status: 404, body: { error: '视频不存在' } };
  toggleBiliList(v, 'coinedBy', ctx.user.id);
  save();
  return { body: biliDetailView(v, ctx.user, ctx.token) };
}, { auth: true });

route('POST', '/api/bili/video/:id/fav', (ctx) => {
  const v = db.biliVideos[ctx.params.id];
  if (!v) return { status: 404, body: { error: '视频不存在' } };
  const u = ensureUserBili(ctx.user);
  const added = toggleBiliList(v, 'favBy', ctx.user.id);
  if (added) {
    if (!u.biliFavs.includes(v.id)) u.biliFavs.unshift(v.id);
  } else {
    u.biliFavs = u.biliFavs.filter((id) => id !== v.id);
  }
  save();
  return { body: biliDetailView(v, ctx.user, ctx.token) };
}, { auth: true });

route('POST', '/api/bili/video/:id/comment', (ctx) => {
  const v = db.biliVideos[ctx.params.id];
  if (!v) return { status: 404, body: { error: '视频不存在' } };
  const text = String((ctx.body || {}).text || '').trim();
  if (!text) return { status: 400, body: { error: '评论不能为空' } };
  if (text.length > 500) return { status: 400, body: { error: '评论最多 500 字' } };
  if (!Array.isArray(v.comments)) v.comments = [];
  v.comments.push({
    id: uid(), userId: ctx.user.id, nickname: ctx.user.nickname,
    avatar: ctx.user.avatar || '', text, createdAt: now(), likes: 0, isAdmin: !!ctx.user.isAdmin,
  });
  if (v.comments.length > 500) v.comments = v.comments.slice(-500);
  save();
  return { body: biliDetailView(v, ctx.user, ctx.token) };
}, { auth: true });

route('POST', '/api/bili/video/:id/danmaku', (ctx) => {
  const v = db.biliVideos[ctx.params.id];
  if (!v) return { status: 404, body: { error: '视频不存在' } };
  const b = ctx.body || {};
  const text = String(b.text || '').trim();
  if (!text) return { status: 400, body: { error: '弹幕不能为空' } };
  if (text.length > 60) return { status: 400, body: { error: '弹幕最多 60 字' } };
  if (!Array.isArray(v.danmaku)) v.danmaku = [];
  v.danmaku.push({
    id: uid(), text, time: Math.max(0, Number(b.time) || 0),
    color: /^#[0-9a-fA-F]{6}$/.test(String(b.color || '')) ? String(b.color) : '#ffffff',
  });
  if (v.danmaku.length > 1000) v.danmaku = v.danmaku.slice(-1000);
  save();
  return { body: { ok: true, danmaku: biliDetailView(v, ctx.user, ctx.token).danmaku } };
}, { auth: true });

function handleBiliFile(ctx) {
  const token = ctx.query.get('t') || (String(ctx.req.headers.authorization || '').startsWith('Bearer ') ? String(ctx.req.headers.authorization).slice(7) : '');
  const userId = db.tokens[token];
  if (!userId || !db.users[userId]) {
    ctx.res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('unauthorized');
    return { raw: true };
  }
  const v = db.biliVideos[ctx.params.id];
  if (!v) {
    ctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('not found');
    return { raw: true };
  }
  const full = path.join(BILI_DIR, path.basename(v.fileName || ''));
  if (!full.startsWith(BILI_DIR) || !fs.existsSync(full)) {
    ctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('file missing');
    return { raw: true };
  }
  const stat = fs.statSync(full);
  const range = ctx.req.headers.range;
  const headers = {
    'Content-Type': v.mime || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  };
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(String(range));
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (!isFinite(start) || start < 0) start = 0;
    if (!isFinite(end) || end >= stat.size) end = stat.size - 1;
    if (start > end) {
      ctx.res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
      ctx.res.end();
      return { raw: true };
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + stat.size;
    headers['Content-Length'] = end - start + 1;
    ctx.res.writeHead(206, headers);
    if (ctx.req.method === 'HEAD') { ctx.res.end(); return { raw: true }; }
    fs.createReadStream(full, { start, end }).pipe(ctx.res);
  } else {
    headers['Content-Length'] = stat.size;
    ctx.res.writeHead(200, headers);
    if (ctx.req.method === 'HEAD') { ctx.res.end(); return { raw: true }; }
    fs.createReadStream(full).pipe(ctx.res);
  }
  return { raw: true };
}

route('GET', '/api/bili/video/:id/file', handleBiliFile);
route('HEAD', '/api/bili/video/:id/file', handleBiliFile);

route('GET', '/api/bili/profile', (ctx) => {
  seedBiliIfNeeded();
  const u = ensureUserBili(ctx.user);
  const mapView = (id) => {
    const v = db.biliVideos[id];
    return v ? biliVideoView(v, ctx.user, ctx.token) : null;
  };
  return {
    body: {
      user: pub(ctx.user),
      favorites: u.biliFavs.map(mapView).filter(Boolean),
      history: u.biliHistory.map(mapView).filter(Boolean),
      uploads: Object.values(db.biliVideos || {}).filter((v) => v.uploaderId === ctx.user.id)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((v) => biliVideoView(v, ctx.user, ctx.token)),
    },
  };
}, { auth: true });

route('POST', '/api/bili/admin/upload', (ctx) => {
  const buf = ctx.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return { status: 400, body: { error: '没有收到视频文件' } };
  const maxBytes = 120 * MB;
  if (buf.length > maxBytes) return { status: 400, body: { error: '视频最大 120MB' } };
  const title = String(ctx.query.get('title') || '').trim();
  if (!title) return { status: 400, body: { error: '请填写视频标题' } };
  if (title.length > 80) return { status: 400, body: { error: '标题最多 80 字' } };
  const category = BILI_CATEGORIES.includes(String(ctx.query.get('category') || '')) && String(ctx.query.get('category')) !== '推荐'
    ? String(ctx.query.get('category')) : '动画';
  const desc = String(ctx.query.get('desc') || '').trim().slice(0, 500);
  const duration = Math.max(0, Number(ctx.query.get('duration')) || 0);
  const id = uid();
  const fileName = id + '.mp4';
  fs.writeFileSync(path.join(BILI_DIR, fileName), buf);
  const v = {
    id, fileName, title, desc, category, duration,
    coverHue: Math.floor(Math.random() * 360),
    uploaderId: ctx.user.id, uploaderUsername: ctx.user.username, uploaderName: ctx.user.nickname,
    createdAt: now(), views: 0, likedBy: [], coinedBy: [], favBy: [], comments: [], danmaku: [],
  };
  db.biliVideos[id] = v;
  save();
  return { body: biliVideoView(v, ctx.user, ctx.token) };
}, { auth: true, admin: true, binary: true });

route('GET', '/api/bili/admin/videos', (ctx) => {
  seedBiliIfNeeded();
  const list = Object.values(db.biliVideos || {}).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map((v) => biliVideoView(v, ctx.user, ctx.token));
  return { body: { videos: list, categories: BILI_CATEGORIES } };
}, { auth: true, admin: true });

route('POST', '/api/bili/admin/video/:id/delete', (ctx) => {
  const v = db.biliVideos[ctx.params.id];
  if (!v) return { status: 404, body: { error: '视频不存在' } };
  try { fs.unlinkSync(path.join(BILI_DIR, path.basename(v.fileName || ''))); } catch (e) {}
  delete db.biliVideos[ctx.params.id];
  Object.values(db.users).forEach((u) => {
    if (Array.isArray(u.biliFavs)) u.biliFavs = u.biliFavs.filter((id) => id !== ctx.params.id);
    if (Array.isArray(u.biliHistory)) u.biliHistory = u.biliHistory.filter((id) => id !== ctx.params.id);
  });
  save();
  return { body: { ok: true } };
}, { auth: true, admin: true });

const BILI_ADMIN_HTML_FILE = path.join(__dirname, 'bili-admin.html');
function sendBiliAdmin(ctx) {
  if (!fs.existsSync(BILI_ADMIN_HTML_FILE)) {
    ctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('not found');
    return;
  }
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(fs.readFileSync(BILI_ADMIN_HTML_FILE, 'utf8'));
  return { raw: true };
}
route('GET', '/biliadmin', sendBiliAdmin);
route('GET', '/biliadmin/', sendBiliAdmin);

const GAME_ADMIN_HTML_FILE = path.join(__dirname, 'game-admin.html');
function sendGameAdmin(ctx) {
  if (!fs.existsSync(GAME_ADMIN_HTML_FILE)) {
    ctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('not found');
    return;
  }
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(fs.readFileSync(GAME_ADMIN_HTML_FILE, 'utf8'));
  return { raw: true };
}
route('GET', '/gameadmin', sendGameAdmin);
route('GET', '/gameadmin/', sendGameAdmin);


// ---------------------------------------------------------------- 科学秘典 · 云存档 / 排行榜

function defaultMideSave() {
  return {
    version: 1,
    mide: 0,
    floor: 1,
    maxFloor: 1,
    upgrades: { hp: 0, hand: 0, power: 0, guard: 0, wealth: 0 },
    relics: [],
    unlockedCards: [],
    achievements: [],
    stats: { wins: 0, losses: 0, kills: 0, bossKills: 0, cardPlays: 0 },
    updatedAt: now(),
  };
}

function ensureMide(user) {
  if (!user.mideSave || typeof user.mideSave !== 'object') {
    user.mideSave = defaultMideSave();
  }
  const d = defaultMideSave();
  const g = user.mideSave;
  g.version = Number(g.version) || 1;
  g.mide = Math.max(0, Math.min(1000000000, Math.round(Number(g.mide) || 0)));
  g.floor = Math.max(1, Math.min(999, Math.round(Number(g.floor) || 1)));
  g.maxFloor = Math.max(g.floor, Math.max(1, Math.min(999, Math.round(Number(g.maxFloor) || 1))));
  if (!g.upgrades || typeof g.upgrades !== 'object') g.upgrades = d.upgrades;
  ['hp', 'hand', 'power', 'guard', 'wealth'].forEach((k) => {
    g.upgrades[k] = Math.max(0, Math.min(99, Math.round(Number(g.upgrades[k]) || 0)));
  });
  if (!Array.isArray(g.relics)) g.relics = [];
  g.relics = g.relics.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 40);
  if (!Array.isArray(g.unlockedCards)) g.unlockedCards = [];
  g.unlockedCards = g.unlockedCards.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 120);
  if (!Array.isArray(g.achievements)) g.achievements = [];
  g.achievements = g.achievements.filter((x) => typeof x === 'string').map((x) => x.slice(0, 60)).slice(0, 120);
  if (!g.stats || typeof g.stats !== 'object') g.stats = d.stats;
  ['wins', 'losses', 'kills', 'bossKills', 'cardPlays'].forEach((k) => {
    g.stats[k] = Math.max(0, Math.min(1000000000, Math.round(Number(g.stats[k]) || 0)));
  });
  g.updatedAt = Number(g.updatedAt) || now();
  user.mideSave = g;
  return g;
}

function mideSaveView(save) {
  return JSON.parse(JSON.stringify(save));
}

route('GET', '/api/mide/save', (ctx) => {
  const g = ensureMide(ctx.user);
  save();
  return { body: { save: mideSaveView(g) } };
}, { auth: true });

route('POST', '/api/mide/save', (ctx) => {
  const b = ctx.body || {};
  const g = ensureMide(ctx.user);
  const old = mideSaveView(g);
  const d = defaultMideSave();
  // 只接受客户端字段，并做范围校验
  if (b.mide !== undefined) g.mide = Math.max(0, Math.min(1000000000, Math.round(Number(b.mide) || 0)));
  if (b.floor !== undefined) g.floor = Math.max(1, Math.min(999, Math.round(Number(b.floor) || 1)));
  if (b.maxFloor !== undefined) g.maxFloor = Math.max(g.maxFloor, Math.max(1, Math.min(999, Math.round(Number(b.maxFloor) || 1))));
  if (b.upgrades && typeof b.upgrades === 'object') {
    ['hp', 'hand', 'power', 'guard', 'wealth'].forEach((k) => {
      if (b.upgrades[k] !== undefined) g.upgrades[k] = Math.max(0, Math.min(99, Math.round(Number(b.upgrades[k]) || 0)));
    });
  }
  if (Array.isArray(b.relics)) g.relics = b.relics.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 40);
  if (Array.isArray(b.unlockedCards)) g.unlockedCards = b.unlockedCards.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 120);
  if (Array.isArray(b.achievements)) g.achievements = Array.from(new Set(b.achievements.filter((x) => typeof x === 'string').map((x) => x.slice(0, 60)))).slice(0, 120);
  if (b.stats && typeof b.stats === 'object') {
    ['wins', 'losses', 'kills', 'bossKills', 'cardPlays'].forEach((k) => {
      if (b.stats[k] !== undefined) g.stats[k] = Math.max(0, Math.min(1000000000, Math.round(Number(b.stats[k]) || 0)));
    });
  }
  g.maxFloor = Math.max(g.maxFloor, g.floor);
  g.updatedAt = now();
  save();
  return { body: { ok: true, save: mideSaveView(g), previousMide: old.mide } };
}, { auth: true });

route('GET', '/api/mide/leaderboard', (ctx) => {
  const rows = Object.values(db.users).map((u) => {
    const g = ensureMide(u);
    return {
      userId: u.id,
      username: u.username,
      nickname: u.nickname,
      avatar: u.avatar || '',
      title: u.title || '',
      isAdmin: !!u.isAdmin,
      maxFloor: g.maxFloor,
      mide: g.mide,
      wins: g.stats.wins,
      bossKills: g.stats.bossKills,
      relics: g.relics.length,
      updatedAt: g.updatedAt || 0,
    };
  }).sort((a, b) => b.maxFloor - a.maxFloor || b.mide - a.mide || b.wins - a.wins || b.updatedAt - a.updatedAt);
  const top = rows.slice(0, 50).map((r, i) => Object.assign({ rank: i + 1, isMe: r.userId === ctx.user.id }, r));
  const meIndex = rows.findIndex((r) => r.userId === ctx.user.id);
  const me = meIndex >= 0 ? Object.assign({ rank: meIndex + 1, isMe: true }, rows[meIndex]) : null;
  save();
  return { body: { top, me } };
}, { auth: true });

// ---------- 科学秘典 · 管理员后台（设置密点）

function mideAdminView(u) {
  const g = ensureMide(u);
  return {
    userId: u.id,
    username: u.username,
    nickname: u.nickname,
    isAdmin: !!u.isAdmin,
    mide: g.mide,
    floor: g.floor,
    maxFloor: g.maxFloor,
    wins: g.stats.wins,
    relics: g.relics.length,
    updatedAt: g.updatedAt || 0,
  };
}

route('GET', '/api/mide/admin/users', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const users = Object.values(db.users)
    .filter((u) => !q || (u.nickname || '').toLowerCase().includes(q) || (u.username || '').toLowerCase().includes(q))
    .sort((a, b) => (b.mideSave && b.mideSave.mide || 0) - (a.mideSave && a.mideSave.mide || 0))
    .slice(0, 200)
    .map(mideAdminView);
  return { body: { users } };
}, { auth: true, admin: true });

route('POST', '/api/mide/admin/user', (ctx) => {
  const b = ctx.body || {};
  const user = db.users[String(b.userId || '')];
  if (!user) return { status: 404, body: { error: '找不到这个用户' } };
  if (b.mide === undefined) return { status: 400, body: { error: '缺少密点数量' } };
  const n = Math.round(Number(b.mide));
  if (!isFinite(n)) return { status: 400, body: { error: '密点数量不对' } };
  const g = ensureMide(user);
  g.mide = Math.max(0, Math.min(1000000000, n));
  g.updatedAt = now();
  save();
  return { body: { ok: true, user: mideAdminView(user) } };
}, { auth: true, admin: true });

const MIDE_ADMIN_HTML_FILE = path.join(__dirname, 'mide-admin.html');
function sendMideAdmin(ctx) {
  if (!fs.existsSync(MIDE_ADMIN_HTML_FILE)) {
    ctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('not found');
    return;
  }
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(fs.readFileSync(MIDE_ADMIN_HTML_FILE, 'utf8'));
  return { raw: true };
}
route('GET', '/mideadmin', sendMideAdmin);
route('GET', '/mideadmin/', sendMideAdmin);

// ---------------------------------------------------------------- 盘古文件 · 操作日志后台

const FM_LOG_LIMIT = 3000;

route('POST', '/api/fm/log', (ctx) => {
  if (limited('fmlog:' + ctx.user.id, 900, 60 * 1000)) {
    return { status: 429, body: { error: '操作日志写入太频繁' } };
  }
  const b = ctx.body || {};
  const action = String(b.action || '').trim().slice(0, 40);
  if (!action) return { status: 400, body: { error: '缺少操作类型' } };
  if (!Array.isArray(db.fmLogs)) db.fmLogs = [];
  db.fmLogs.push({
    id: uid(),
    time: now(),
    userId: ctx.user.id,
    username: ctx.user.username,
    nickname: ctx.user.nickname || ctx.user.username,
    action,
    path: String(b.path || '').slice(0, 900),
    detail: String(b.detail || '').slice(0, 300),
    ip: ctx.ip,
  });
  if (db.fmLogs.length > FM_LOG_LIMIT) db.fmLogs.splice(0, db.fmLogs.length - FM_LOG_LIMIT);
  save();
  return { body: { ok: true } };
}, { auth: true });

route('GET', '/api/fm/admin/logs', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase();
  const action = String(ctx.query.get('action') || '').trim();
  const limit = Math.max(1, Math.min(1000, Number(ctx.query.get('limit')) || 500));
  const all = Array.isArray(db.fmLogs) ? db.fmLogs : [];
  const rows = all
    .filter((e) => {
      if (action && e.action !== action) return false;
      if (!q) return true;
      return [e.action, e.path, e.detail, e.username, e.nickname].some((v) => String(v || '').toLowerCase().includes(q));
    })
    .slice()
    .sort((a, b) => (b.time || 0) - (a.time || 0))
    .slice(0, limit);
  const actions = Array.from(new Set(all.map((e) => e.action).filter(Boolean))).sort();
  return { body: { logs: rows, total: all.length, actions } };
}, { auth: true, admin: true });

route('POST', '/api/fm/admin/clear', (ctx) => {
  db.fmLogs = [];
  save();
  return { body: { ok: true } };
}, { auth: true, admin: true });

const FM_ADMIN_HTML_FILE = path.join(__dirname, 'fm-admin.html');
function sendFmAdmin(ctx) {
  if (!fs.existsSync(FM_ADMIN_HTML_FILE)) {
    ctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('not found');
    return { raw: true };
  }
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(fs.readFileSync(FM_ADMIN_HTML_FILE, 'utf8'));
  return { raw: true };
}
route('GET', '/fmadmin', sendFmAdmin);
route('GET', '/fmadmin/', sendFmAdmin);

// ---------------------------------------------------------------- 玄聊 · 版本更新推送

route('GET', '/api/app/update', (ctx) => ({
  body: { update: db.appUpdate || { enabled: false, version: '', notes: '', url: '', forced: false } },
}));

route('POST', '/api/admin/update', (ctx) => {
  const b = ctx.body || {};
  const cur = db.appUpdate || {};
  const next = {
    enabled: b.enabled === undefined ? !!cur.enabled : !!b.enabled,
    version: b.version === undefined ? (cur.version || '') : String(b.version || '').slice(0, 30),
    notes: b.notes === undefined ? (cur.notes || '') : String(b.notes || '').slice(0, 2000),
    url: b.url === undefined ? (cur.url || '') : String(b.url || '').slice(0, 500),
    forced: b.forced === undefined ? !!cur.forced : !!b.forced,
    updatedAt: now(),
  };
  if (next.url && !/^https?:\/\//i.test(next.url)) {
    return { status: 400, body: { error: '下载链接要以 http:// 或 https:// 开头' } };
  }
  db.appUpdate = next;
  save();
  const payload = { type: 'update', update: next };
  Array.from(sockets.keys()).forEach((id) => broadcast([id], payload));
  return { body: { ok: true, update: next } };
}, { auth: true, admin: true });

const XCHAT_ADMIN_HTML_FILE = path.join(__dirname, 'xchat-admin.html');
function sendXChatAdmin(ctx) {
  if (!fs.existsSync(XCHAT_ADMIN_HTML_FILE)) {
    ctx.res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    ctx.res.end('not found');
    return { raw: true };
  }
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(fs.readFileSync(XCHAT_ADMIN_HTML_FILE, 'utf8'));
  return { raw: true };
}
route('GET', '/xchatadmin', sendXChatAdmin);
route('GET', '/xchatadmin/', sendXChatAdmin);

// ---------------------------------------------------------------- 链接预览

const PREVIEW_KEY = process.env.PREVIEW_KEY || 'xcpreview2026';
const PREVIEW_HK = process.env.PREVIEW_HK || 'http://64.90.20.162:18084';
const linkPreviewCache = new Map();

function htmlDecode(str) {
  return String(str || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function previewHostBlocked(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h === '::1' || h === '[::1]') return true;
  return ['127.', '10.', '192.168.', '169.254.', '172.16.', '172.17.', '172.18.', '172.19.', '172.2', '172.30.', '172.31.', '0.0.0.0'].some((b) => h.startsWith(b));
}

function validPreviewUrl(raw) {
  let u;
  try { u = new URL(String(raw || '')); } catch (e) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (previewHostBlocked(u.hostname)) return null;
  return u.href;
}

function parsePreviewHtml(html, baseUrl) {
  const text = String(html || '');
  const pick = (patterns) => {
    for (const re of patterns) {
      const m = text.match(re);
      if (m && m[1]) {
        const v = htmlDecode(m[1]);
        if (v) return v;
      }
    }
    return '';
  };
  const meta = (prop) => [
    new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']+)["\']', 'i'),
    new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']' + prop + '["\']', 'i'),
  ];
  const title = pick([...meta('og:title'), ...meta('twitter:title'), /<title[^>]*>([\s\S]*?)<\/title>/i]);
  const description = pick([...meta('og:description'), ...meta('description'), ...meta('twitter:description')]);
  let image = pick([...meta('og:image'), ...meta('twitter:image')]);
  const site = pick([...meta('og:site_name')]);
  let host = '';
  try { host = new URL(baseUrl).hostname.replace(/^www\./, ''); } catch (e) {}
  if (image) {
    try { image = new URL(image, baseUrl).href; } catch (e) { image = ''; }
    if (!/^https?:\/\//i.test(image)) image = '';
  }
  if (!title && !description && !image) return null;
  return {
    url: baseUrl,
    title: title.slice(0, 120),
    description: description.slice(0, 240),
    image: image.slice(0, 500),
    site: (site || host).slice(0, 60),
  };
}

async function fetchPreviewDirect(target) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const res = await fetch(target, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' },
    });
    const ct = String(res.headers.get('content-type') || '');
    if (!ct.includes('text/html') && !ct.includes('application/xhtml')) return null;
    const body = await res.text();
    return parsePreviewHtml(body, target);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPreviewViaHk(target) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const url = PREVIEW_HK + '/preview?url=' + encodeURIComponent(target) + '&key=' + encodeURIComponent(PREVIEW_KEY);
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.title) return data;
    return null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

route('POST', '/api/link/preview', async (ctx) => {
  const target = validPreviewUrl((ctx.body || {}).url);
  if (!target) return { status: 400, body: { error: '链接无效' } };
  const cached = linkPreviewCache.get(target);
  if (cached && now() - cached.at < 60 * 60 * 1000) return { body: { preview: cached.data } };
  let preview = await fetchPreviewDirect(target);
  if (!preview) preview = await fetchPreviewViaHk(target);
  if (!preview) {
    let host = '';
    try { host = new URL(target).hostname.replace(/^www\./, ''); } catch (e) {}
    preview = { url: target, title: '', description: '', image: '', site: host };
  }
  if (linkPreviewCache.size > 300) linkPreviewCache.clear();
  linkPreviewCache.set(target, { at: now(), data: preview });
  return { body: { preview } };
}, { auth: true });

const ADMIN_HTML_FILE = path.join(__dirname, 'admin.html');
route('GET', '/admin', (ctx) => {
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(fs.readFileSync(ADMIN_HTML_FILE, 'utf8'));
  return { raw: true };
});
route('GET', '/admin/', (ctx) => {
  ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  ctx.res.end(fs.readFileSync(ADMIN_HTML_FILE, 'utf8'));
  return { raw: true };
});

// ---------------------------------------------------------------- 浏览器代理

const BLOCK_HOSTS = [
  'localhost', '127.', '0.0.0.0', '10.', '192.168.', '169.254.',
  '172.16.', '172.17.', '172.18.', '172.19.', '172.2', '172.30.', '172.31.',
  '[::1]', '::1',
];

function proxyBlocked(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return true;
  if (h.endsWith('.local') || h.endsWith('.internal')) return true;
  return BLOCK_HOSTS.some((b) => h.startsWith(b) || h === b);
}

function proxyEncode(url, token) {
  return '/api/proxy?t=' + encodeURIComponent(token) + '&url=' + encodeURIComponent(url);
}

function transformHtml(html, base, token, opts) {
  let out = html;
  if (!opts.js) {
    out = out.replace(/<script[\s\S]*?<\/script>/gi, '');
    out = out.replace(/<noscript[\s\S]*?<\/noscript>/gi, '');
    out = out.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    out = out.replace(/<link[^>]+rel=["']?(?:preload|prefetch|dns-prefetch|preconnect)["']?[^>]*>/gi, '');
  }
  if (opts.noimg) {
    out = out.replace(/<picture[\s\S]*?<\/picture>/gi, '');
    out = out.replace(/<img[^>]*>/gi, '');
    out = out.replace(/<svg[\s\S]*?<\/svg>/gi, '');
  }
  return absolutize(out, base, token);
}

function absolutize(html, base, token) {
  return html.replace(/(\b(?:href|src|action|poster)\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (m, head, quoted, dq, sq, bare) => {
      let value;
      let q;
      if (dq !== undefined) { value = dq; q = '"'; }
      else if (sq !== undefined) { value = sq; q = "'"; }
      else { value = bare; q = '"'; }
      const v = String(value).trim();
      if (!v || v.startsWith('#') || v.startsWith('data:') || v.startsWith('javascript:') ||
          v.startsWith('blob:') || v.startsWith('mailto:') || v.startsWith('tel:')) {
        return m;
      }
      let abs;
      try { abs = new URL(v, base).toString(); } catch (e) { return m; }
      if (!/^https?:/i.test(abs)) return m;
      return head + q + proxyEncode(abs, token) + q;
    });
}
route('GET', '/api/proxy', async (ctx) => {
  const res = ctx.res;
  const fail = (status, text) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('<html><body style="font-family:-apple-system;padding:24px;color:#333">' +
      '<h3 style="margin:0 0 8px">打不开这个页面</h3><p style="color:#666;font-size:14px">' +
      text + '</p></body></html>');
    return { raw: true };
  };

  const token = ctx.query.get('t') || '';
  if (!db.tokens[token]) return fail(401, '登录已失效，回 App 里重新登录再试');

  const noimg = ctx.query.get('noimg') === '1';
  const keepJs = ctx.query.get('js') === '1';
  const target = String(ctx.query.get('url') || '').trim();
  if (!target) return fail(400, '没有给地址');
  let parsed;
  try { parsed = new URL(target); } catch (e) { return fail(400, '地址不对'); }
  if (!/^https?:$/.test(parsed.protocol)) return fail(400, '只支持 http / https');
  if (proxyBlocked(parsed.hostname)) return fail(403, '这个地址不允许访问');

  const cacheKey = target + '|img:' + (noimg ? 0 : 1) + '|js:' + (keepJs ? 1 : 0);
  const cached = cacheGet(cacheKey);
  if (cached) {
    const st = cached.status || 200;
    const headers = {
      'Content-Type': cached.type,
      'Content-Length': cached.body.length,
      'Cache-Control': cached.cacheControl || 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
    };
    if (cached.disposition) headers['Content-Disposition'] = cached.disposition;
    res.writeHead(st, headers);
    res.end(cached.body);
    return { raw: true };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let upstream;
  try {
    upstream = await fetch(parsed.toString(), {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/*;q=0.8,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });
  } catch (e) {
    clearTimeout(timer);
    return fail(502, e.name === 'AbortError' ? '对方网站 15 秒没响应，可能太远或太慢' : ('连不上对方网站：' + e.message));
  }
  clearTimeout(timer);

  const type = (upstream.headers.get('content-type') || 'application/octet-stream').toLowerCase();
  const isHtml = type.includes('text/html') || type.includes('application/xhtml');
  const isText = isHtml || type.includes('text/plain') || type.includes('application/json') ||
    type.includes('text/css') || type.includes('javascript') || type.includes('xml');

  let buf;
  try {
    buf = Buffer.from(await upstream.arrayBuffer());
  } catch (e) {
    return fail(502, '读取内容失败');
  }
  if (buf.length > 40 * 1024 * 1024) return fail(413, '这个文件太大了（超过 40MB）');

  const finalUrl = upstream.url || parsed.toString();
  if (isHtml) {
    const html = transformHtml(buf.toString('utf8'), finalUrl, token, { noimg, js: keepJs });
    const out = Buffer.from(html, 'utf8');
    res.writeHead(upstream.status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': out.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(out);
    cachePut(cacheKey, {
      status: upstream.status,
      type: 'text/html; charset=utf-8',
      body: out,
      cacheControl: 'no-store',
    });
    return { raw: true };
  }

  const headers = {
    'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  };
  const isImage = type.startsWith('image/');
  const isMedia = type.startsWith('video/') || type.startsWith('audio/');
  if (!isText && !isImage && !isMedia) {
    const name = decodeURIComponent(parsed.pathname.split('/').pop() || 'download');
    headers['Content-Disposition'] = 'attachment; filename="' + name.replace(/["\\]/g, '') + '"';
  }
  headers['Cache-Control'] = 'public, max-age=86400';
  res.writeHead(upstream.status, headers);
  res.end(buf);
  cachePut(cacheKey, {
    status: upstream.status,
    type: headers['Content-Type'],
    body: buf,
    disposition: headers['Content-Disposition'] || '',
    cacheControl: 'public, max-age=86400',
  });
  return { raw: true };
}, { auth: false });

// ---------------------------------------------------------------- 网盘

const DISK_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const shareTokens = new Map();   // 下载票据：token -> { code, exp, counted }

const diskCode = (len) => {
  const buf = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += DISK_ALPHABET[buf[i] % DISK_ALPHABET.length];
  return out;
};

function safeName(name) {
  let s = String(name || '').replace(/[\\/]/g, '_').replace(/[\r\n\t]/g, ' ').trim();
  if (!s) s = '未命名文件';
  if (s.length > 120) s = s.slice(0, 120);
  return s;
}

function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function diskFileView(f) {
  if (!f) return null;
  return {
    id: f.id, name: f.name, size: f.size, sizeText: fmtSize(f.size),
    mime: f.mime || 'application/octet-stream', createdAt: f.createdAt,
  };
}

function shareByCode(code) {
  const key = String(code || '').toLowerCase();
  return Object.values(db.diskShares).find((s) => s.code === key) || null;
}

function shareProblem(s) {
  if (!s || s.revoked) return '这个分享已经取消了';
  if (s.exp && s.exp < now()) return '这个分享已经过期了';
  if (s.maxDownloads && (s.downloads || 0) >= s.maxDownloads) return '这个分享的下载次数用完了';
  if (!db.diskFiles[s.fileId]) return '文件已经被删除了';
  return '';
}

function derivedBase(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return host ? proto + '://' + host : '';
}

/// 生成分享链接用来拼前缀：设了固定域名就用域名，否则用请求里的地址
function hostBase(req) {
  return db.publicBase || derivedBase(req);
}

function normalizeBase(v) {
  let s = String(v || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\/[^\s\/]+$/i.test(s)) return null;
  return s.toLowerCase();
}

function diskShareView(s, req) {
  const f = db.diskFiles[s.fileId];
  const problem = shareProblem(s);
  return {
    id: s.id, code: s.code, fileId: s.fileId,
    fileName: f ? f.name : '（文件已删除）',
    size: f ? f.size : 0, sizeText: f ? fmtSize(f.size) : '0 B',
    key: s.key,
    exp: s.exp || 0,
    expText: s.exp ? new Date(s.exp).toISOString().slice(0, 10) : '永久有效',
    maxDownloads: s.maxDownloads || 0,
    downloads: s.downloads || 0,
    createdAt: s.createdAt,
    link: hostBase(req) + '/d/' + s.code,
    active: !problem,
    problem,
  };
}

function newShareToken(code) {
  const token = crypto.randomBytes(20).toString('hex');
  shareTokens.set(token, { code, exp: now() + 30 * 60 * 1000, counted: false });
  if (shareTokens.size > 500) {
    const t = now();
    shareTokens.forEach((v, k) => { if (v.exp < t) shareTokens.delete(k); });
  }
  return token;
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

route('GET', '/api/disk/config', (ctx) => ({
  body: {
    publicBase: db.publicBase || '',
    derived: derivedBase(ctx.req),
    isAdmin: !!ctx.user.isAdmin,
    sample: (db.publicBase || derivedBase(ctx.req)) + '/d/abcd1234',
  },
}), { auth: true, disk: true });

route('POST', '/api/disk/config', (ctx) => {
  const value = normalizeBase((ctx.body || {}).publicBase);
  if (value === null) {
    return { status: 400, body: { error: '域名要写成 https://pan.你的域名.com，不要带路径和结尾斜杠' } };
  }
  db.publicBase = value;
  save();
  return {
    body: {
      ok: true,
      publicBase: value,
      sample: hostBase(ctx.req) + '/d/abcd1234',
    },
  };
}, { auth: true, admin: true });

route('GET', '/api/disk/files', (ctx) => {
  const list = Object.values(db.diskFiles)
    .filter((f) => f.ownerId === ctx.user.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((f) => {
      const view = diskFileView(f);
      const share = Object.values(db.diskShares).find((s) => s.fileId === f.id && !shareProblem(s));
      view.shareCode = share ? share.code : '';
      return view;
    });
  const used = list.reduce((n, f) => n + f.size, 0);
  return { body: { files: list, count: list.length, used, usedText: fmtSize(used) } };
}, { auth: true, disk: true });

route('POST', '/api/disk/upload', (ctx) => {
  if (limited('diskupload:' + ctx.user.id, 60, 10 * 60 * 1000)) {
    return { status: 429, body: { error: '上传太频繁，等一会儿再试' } };
  }
  const buf = ctx.body;
  if (!Buffer.isBuffer(buf) || !buf.length) {
    return { status: 400, body: { error: '没有收到文件内容' } };
  }
  if (buf.length > MAX_DISK) {
    return { status: 400, body: { error: '单个文件最大 ' + Math.round(MAX_DISK / MB) + ' MB' } };
  }
  const name = safeName(ctx.query.get('name'));
  const mime = String(ctx.query.get('mime') || 'application/octet-stream').slice(0, 120);
  const stored = uid() + extFor(mime, name);
  fs.writeFileSync(path.join(DISK_DIR, stored), buf);
  const file = {
    id: uid(), ownerId: ctx.user.id, name, size: buf.length,
    mime, stored, createdAt: now(),
  };
  db.diskFiles[file.id] = file;
  save();
  return { body: diskFileView(file) };
}, { auth: true, binary: true, disk: true });

route('DELETE', '/api/disk/files/:id', (ctx) => {
  const file = db.diskFiles[ctx.params.id];
  if (!file || file.ownerId !== ctx.user.id) {
    return { status: 404, body: { error: '文件不存在' } };
  }
  Object.values(db.diskShares).forEach((s) => {
    if (s.fileId === file.id) s.revoked = true;
  });
  try { fs.unlinkSync(path.join(DISK_DIR, file.stored)); } catch (e) { /* 文件已经不在 */ }
  delete db.diskFiles[file.id];
  save();
  return { body: { ok: true } };
}, { auth: true, disk: true });

route('GET', '/api/disk/files/:id/download', (ctx) => {
  const file = db.diskFiles[ctx.params.id];
  if (!file || file.ownerId !== ctx.user.id) {
    return { status: 404, body: { error: '文件不存在' } };
  }
  const filePath = path.join(DISK_DIR, file.stored);
  if (!filePath.startsWith(DISK_DIR) || !fs.existsSync(filePath)) {
    return { status: 404, body: { error: '文件已经不在了' } };
  }
  const stat = fs.statSync(filePath);
  ctx.res.writeHead(200, {
    'Content-Type': file.mime || 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': "attachment; filename=\"download\"; filename*=UTF-8''" +
      encodeURIComponent(file.name),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
  });
  fs.createReadStream(filePath).pipe(ctx.res);
  return { raw: true };
}, { auth: true, disk: true });

route('POST', '/api/disk/files/:id/share', (ctx) => {
  const file = db.diskFiles[ctx.params.id];
  if (!file || file.ownerId !== ctx.user.id) {
    return { status: 404, body: { error: '文件不存在' } };
  }
  const b = ctx.body || {};
  const key = String(b.key || '').trim();
  if (key.length < 4 || key.length > 32) {
    return { status: 400, body: { error: '卡密要 4-32 位' } };
  }
  if (/\s/.test(key)) {
    return { status: 400, body: { error: '卡密里不要有空格' } };
  }
  const days = Math.max(0, Math.min(365, Number(b.days) || 0));
  const maxDownloads = Math.max(0, Math.min(100000, Number(b.maxDownloads) || 0));

  // 一个文件同时只保留一个有效分享，重新生成会让旧链接失效
  Object.values(db.diskShares).forEach((s) => {
    if (s.fileId === file.id) s.revoked = true;
  });
  const share = {
    id: uid(), code: diskCode(8), fileId: file.id, ownerId: ctx.user.id,
    key, exp: days ? now() + days * 86400000 : 0,
    maxDownloads, downloads: 0, createdAt: now(), revoked: false,
  };
  db.diskShares[share.id] = share;
  save();
  return { body: diskShareView(share, ctx.req) };
}, { auth: true, disk: true });

route('GET', '/api/disk/shares', (ctx) => {
  const list = Object.values(db.diskShares)
    .filter((s) => s.ownerId === ctx.user.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((s) => diskShareView(s, ctx.req));
  return { body: { shares: list } };
}, { auth: true, disk: true });

route('DELETE', '/api/disk/shares/:id', (ctx) => {
  const share = db.diskShares[ctx.params.id];
  if (!share || share.ownerId !== ctx.user.id) {
    return { status: 404, body: { error: '分享不存在' } };
  }
  share.revoked = true;
  save();
  return { body: { ok: true } };
}, { auth: true, disk: true });

route('GET', '/api/disk/share/:code', (ctx) => {
  const share = shareByCode(ctx.params.code);
  const problem = shareProblem(share);
  const file = share ? db.diskFiles[share.fileId] : null;
  const owner = share ? db.users[share.ownerId] : null;
  return {
    body: {
      ok: !problem,
      problem,
      code: share ? share.code : '',
      fileName: file ? file.name : '',
      size: file ? file.size : 0,
      sizeText: file ? fmtSize(file.size) : '0 B',
      owner: owner ? (owner.nickname || owner.username) : '',
      expiresAt: share ? (share.exp || 0) : 0,
      remaining: share && share.maxDownloads
        ? Math.max(0, share.maxDownloads - (share.downloads || 0))
        : -1,
    },
  };
});

route('POST', '/api/disk/share/:code/open', (ctx) => {
  if (limited('diskopen:' + ctx.ip, 40, 60 * 1000)) {
    return { status: 429, body: { error: '试得太频繁了，等一分钟' } };
  }
  const share = shareByCode(ctx.params.code);
  const problem = shareProblem(share);
  if (problem) return { status: 400, body: { error: problem } };

  if (limited('diskkey:' + share.code + ':' + ctx.ip, 10, 10 * 60 * 1000)) {
    return { status: 429, body: { error: '卡密错太多次了，过十分钟再试' } };
  }
  const key = String((ctx.body || {}).key || '').trim();
  if (!sameSecret(key, share.key)) {
    return { status: 400, body: { error: '卡密不对' } };
  }
  const file = db.diskFiles[share.fileId];
  const token = newShareToken(share.code);
  return {
    body: {
      ok: true,
      fileName: file.name,
      size: file.size,
      sizeText: fmtSize(file.size),
      url: hostBase(ctx.req) + '/api/disk/s/' + share.code + '/file?t=' + token,
      path: '/api/disk/s/' + share.code + '/file?t=' + token,
    },
  };
});

route('GET', '/api/disk/s/:code/file', (ctx) => {
  const token = String(ctx.query.get('t') || '');
  const rec = shareTokens.get(token);
  if (!rec || rec.exp < now() || rec.code !== String(ctx.params.code || '').toLowerCase()) {
    return { status: 403, body: { error: '下载链接已失效，请重新输入卡密' } };
  }
  const share = shareByCode(ctx.params.code);
  const problem = shareProblem(share);
  if (problem) return { status: 403, body: { error: problem } };

  const file = db.diskFiles[share.fileId];
  const filePath = path.join(DISK_DIR, file.stored);
  if (!filePath.startsWith(DISK_DIR) || !fs.existsSync(filePath)) {
    return { status: 404, body: { error: '文件已经不在了' } };
  }

  if (!rec.counted) {
    rec.counted = true;
    share.downloads = (share.downloads || 0) + 1;
    save();
  }

  const stat = fs.statSync(filePath);
  ctx.res.writeHead(200, {
    'Content-Type': file.mime || 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': "attachment; filename=\"download\"; filename*=UTF-8''" +
      encodeURIComponent(file.name),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
  });
  fs.createReadStream(filePath).pipe(ctx.res);
  return { raw: true };
});

function sharePageHtml(share, file, error) {
  const problem = shareProblem(share);
  const ready = !problem;
  const owner = share ? db.users[share.ownerId] : null;
  const rows = ready ? `
      <div class="row"><span>文件</span><b>${esc(file.name)}</b></div>
      <div class="row"><span>大小</span><b>${esc(fmtSize(file.size))}</b></div>
      <div class="row"><span>分享者</span><b>${esc(owner ? (owner.nickname || owner.username) : '未知')}</b></div>
      <div class="row"><span>有效期</span><b>${share.exp ? esc(new Date(share.exp).toISOString().slice(0, 10)) : '永久有效'}</b></div>
      ${share.maxDownloads ? `<div class="row"><span>剩余次数</span><b>${Math.max(0, share.maxDownloads - (share.downloads || 0))}</b></div>` : ''}
    ` : '';

  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>盘古网盘 · 提取文件</title>
<style>
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body { margin:0; min-height:100vh; background:#0b0a09; color:#f2ede3;
    font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;
    display:flex; align-items:center; justify-content:center; padding:24px 18px; }
  .card { width:100%; max-width:420px; background:#151310; border:1px solid #2a2620;
    border-radius:18px; padding:24px 20px; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .brand { font-size:20px; font-weight:700; letter-spacing:2px;
    background:linear-gradient(180deg,#e8c477,#a8823a); -webkit-background-clip:text;
    background-clip:text; color:transparent; }
  .sub { color:#8c8478; font-size:12px; margin-top:4px; }
  .rows { margin:18px 0 6px; border-top:1px solid #26221c; }
  .row { display:flex; justify-content:space-between; gap:12px; padding:11px 0;
    border-bottom:1px solid #26221c; font-size:14px; }
  .row span { color:#8c8478; flex:none; }
  .row b { font-weight:500; text-align:right; word-break:break-all; }
  input { width:100%; margin-top:16px; padding:14px 14px; font-size:16px; color:#f2ede3;
    background:#0f0d0b; border:1px solid #332d24; border-radius:12px; outline:none; }
  input:focus { border-color:#c9a24d; }
  button { width:100%; margin-top:14px; padding:15px; font-size:16px; font-weight:600;
    color:#191410; background:linear-gradient(180deg,#eccd8b,#c9a24d); border:0;
    border-radius:12px; }
  button:active { opacity:.85; }
  .err { margin-top:14px; padding:11px 13px; border-radius:10px; font-size:13px;
    color:#f0b4ae; background:rgba(180,60,50,.12); border:1px solid rgba(180,60,50,.3); }
  .foot { margin-top:18px; text-align:center; color:#5f594f; font-size:11px; letter-spacing:1px; }
</style></head>
<body><div class="card">
  <div class="brand">盘古网盘</div>
  <div class="sub">输入分享者给你的卡密，提取文件</div>
  <div class="rows">${ready ? rows : ''}</div>
  ${ready
    ? `<form method="post">
         <input name="key" placeholder="请输入卡密" autocomplete="off" autocapitalize="off"
                spellcheck="false" autofocus>
         <button type="submit">提取并下载</button>
       </form>`
    : `<div class="err">${esc(problem)}</div>`}
  ${error ? `<div class="err">${esc(error)}</div>` : ''}
  <div class="foot">PANGU DRIVE</div>
</div></body></html>`;
}

async function handleSharePage(req, res, url) {
  const raw = url.pathname.replace(/^\/d\//, '').replace(/\/+$/, '');
  const code = decodeURIComponent(raw).toLowerCase();
  let share = shareByCode(code);
  const file = share ? db.diskFiles[share.fileId] : null;
  let error = '';

  if (req.method === 'POST') {
    let body = null;
    try { body = (await readRaw(req, 16 * 1024)).toString('utf8'); } catch (e) { body = ''; }
    const params = new URLSearchParams(body || '');
    const key = String(params.get('key') || '').trim();

    if (limited('diskpage:' + code + ':' + clientIp(req), 20, 10 * 60 * 1000)) {
      error = '试得太频繁了，过十分钟再试';
    } else if (shareProblem(share)) {
      error = '';
    } else if (!sameSecret(key, share.key)) {
      error = '卡密不对，检查一下大小写';
    } else {
      const token = newShareToken(share.code);
      res.writeHead(302, {
        Location: '/api/disk/s/' + share.code + '/file?t=' + token,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }
  }

  const html = Buffer.from(sharePageHtml(share, file, error), 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': html.length,
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

// ---------------------------------------------------------------- HTTP

function serveFile(req, res, name) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) {
    sendJson(res, 400, { error: '文件名不对' });
    return;
  }
  const filePath = path.join(FILES_DIR, name);
  if (!filePath.startsWith(FILES_DIR) || !fs.existsSync(filePath)) {
    sendJson(res, 404, { error: '文件不存在' });
    return;
  }
  const ext = path.extname(name).toLowerCase();
  const mime = EXT_MIME[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*',
  });
  fs.createReadStream(filePath).pipe(res);
}

// ---------------------------------------------------------------- 罗布乐思风格 App 账号（邮箱验证码注册）

const LUOBU_FROM = 'sing@ipa888.top';

function luobuValidEmail(e) {
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(e) && e.length <= 254;
}
function luobuPub(u) {
  return { id: u.id, email: u.email, username: u.username, nickname: u.nickname, birthday: u.birthday, robux: u.robux || 0, createdAt: u.createdAt };
}
function luobuAuth(ctx) {
  const h = String(ctx.req.headers.authorization || '');
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const id = db.luobuTokens[tok];
  return { tok, user: id ? db.luobuUsers[id] : null };
}
function luobuAge(birthday, date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(birthday || ''));
  if (!m) return -1;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return -1;
  let age = date.getFullYear() - y;
  if (date.getMonth() + 1 < mo || (date.getMonth() + 1 === mo && date.getDate() < d)) age--;
  return age;
}
function luobuSendMail(to, code) {
  return new Promise((resolve) => {
    const subj = '=?UTF-8?B?' + Buffer.from('【罗布乐思】注册邮箱验证码', 'utf8').toString('base64') + '?=';
    const body = '你的罗布乐思注册验证码是：\r\n\r\n    ' + code + '\r\n\r\n验证码 10 分钟内有效，请尽快在 App 内输入。\r\n如果这不是你本人的操作，请忽略这封邮件。\r\n';
    const bodyEnc = Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    const msg = [
      'From: =?UTF-8?B?' + Buffer.from('罗布乐思', 'utf8').toString('base64') + '?= <' + LUOBU_FROM + '>',
      'Reply-To: ' + LUOBU_FROM,
      'To: <' + to + '>',
      'Subject: ' + subj,
      'Date: ' + new Date().toUTCString(),
      'Message-ID: <' + Date.now() + '.' + crypto.randomBytes(6).toString('hex') + '@ipa888.top>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      bodyEnc,
      '',
    ].join('\r\n');
    let p;
    try {
      p = spawn('/usr/sbin/sendmail', ['-t', '-i', '-f', LUOBU_FROM], { stdio: ['pipe', 'ignore', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => resolve({ ok: false, error: e.message }));
    p.on('close', (code) => {
      resolve(code === 0 ? { ok: true } : { ok: false, error: err.trim() || ('sendmail exit ' + code) });
    });
    p.stdin.on('error', () => {});
    p.stdin.write(msg);
    p.stdin.end();
  });
}

route('POST', '/api/luobu/send-code', async (ctx) => {
  const b = ctx.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  if (!luobuValidEmail(email)) return { status: 400, body: { error: '请输入正确的邮箱地址' } };
  if (Object.values(db.luobuUsers).some((u) => u.email === email)) {
    return { status: 400, body: { error: '这个邮箱已经注册过了，直接登录即可' } };
  }
  const t = now();
  const prev = db.luobuCodes[email];
  if (prev && prev.sentAt && t - prev.sentAt < 60 * 1000) {
    return { status: 429, body: { error: '发送太频繁，请 ' + Math.ceil((60 * 1000 - (t - prev.sentAt)) / 1000) + ' 秒后再试' } };
  }
  if (limited('luobu-code-ip:' + ctx.ip, 30, 10 * 60 * 1000)) {
    return { status: 429, body: { error: '请求太频繁，请稍后再试' } };
  }
  if (limited('luobu-code-email:' + email, 8, 60 * 60 * 1000)) {
    return { status: 429, body: { error: '这个邮箱获取验证码次数太多，请稍后再试' } };
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const r = await luobuSendMail(email, code);
  if (!r.ok) return { status: 500, body: { error: '验证码邮件发送失败：' + r.error } };
  db.luobuCodes[email] = { code, sentAt: t, exp: t + 10 * 60 * 1000, tries: 0 };
  save();
  return { body: { ok: true, expiresIn: 600 } };
});

route('POST', '/api/luobu/register', (ctx) => {
  const b = ctx.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  const code = String(b.code || '').trim();
  const pass = String(b.password || '');
  const username = String(b.username || '').trim();
  const birthday = String(b.birthday || '').trim();

  if (!luobuValidEmail(email)) return { status: 400, body: { error: '请输入正确的邮箱地址' } };
  if (!/^\d{6}$/.test(code)) return { status: 400, body: { error: '请输入 6 位数字验证码' } };
  const rec = db.luobuCodes[email];
  if (!rec || rec.exp < now()) {
    return { status: 400, body: { error: '验证码已过期或还没获取，请重新获取验证码' } };
  }
  if (rec.code !== code) {
    rec.tries = (rec.tries || 0) + 1;
    if (rec.tries >= 6) delete db.luobuCodes[email];
    save();
    return { status: 400, body: { error: '验证码不对，请检查邮件里的 6 位数字' } };
  }
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    return { status: 400, body: { error: '用户名要 3-20 位，只能包含字母、数字、下划线' } };
  }
  if (pass.length < 8) return { status: 400, body: { error: '密码至少 8 位' } };
  if (pass.length > 64) return { status: 400, body: { error: '密码太长了' } };
  if (Object.values(db.luobuUsers).some((u) => u.email === email)) {
    return { status: 400, body: { error: '这个邮箱已经注册过了，直接登录即可' } };
  }
  if (Object.values(db.luobuUsers).some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    return { status: 400, body: { error: '这个用户名已经被使用了，换一个试试' } };
  }
  const age = luobuAge(birthday, new Date());
  if (age < 0) return { status: 400, body: { error: '请选择正确的出生日期' } };
  if (age < 18) return { status: 400, body: { error: '未满 18 岁不能注册' } };

  delete db.luobuCodes[email];
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: uid(),
    email,
    username,
    nickname: username,
    salt,
    pass: hashPassword(pass, salt),
    birthday,
    robux: 0,
    createdAt: now(),
  };
  db.luobuUsers[user.id] = user;
  const token = crypto.randomBytes(24).toString('hex');
  db.luobuTokens[token] = user.id;
  save();
  return { body: { token, user: luobuPub(user) } };
});

route('POST', '/api/luobu/login', (ctx) => {
  if (limited('luobu-login:' + ctx.ip, 40, 10 * 60 * 1000)) {
    return { status: 429, body: { error: '尝试次数太多，请稍后再试' } };
  }
  const b = ctx.body || {};
  const name = String(b.email || b.username || '').trim().toLowerCase();
  const pass = String(b.password || '');
  if (!name || !pass) return { status: 400, body: { error: '请输入账号和密码' } };
  const u = Object.values(db.luobuUsers).find((x) => x.email === name || x.username.toLowerCase() === name);
  if (!u) return { status: 400, body: { error: '账号或密码不对' } };
  const a = Buffer.from(hashPassword(pass, u.salt), 'hex');
  const c = Buffer.from(u.pass, 'hex');
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) {
    return { status: 400, body: { error: '账号或密码不对' } };
  }
  const token = crypto.randomBytes(24).toString('hex');
  db.luobuTokens[token] = u.id;
  save();
  return { body: { token, user: luobuPub(u) } };
});

route('GET', '/api/luobu/me', (ctx) => {
  const a = luobuAuth(ctx);
  if (!a.user) return { status: 401, body: { error: '登录已失效，请重新登录' } };
  return { body: { user: luobuPub(a.user) } };
});

route('POST', '/api/luobu/logout', (ctx) => {
  const a = luobuAuth(ctx);
  if (a.tok) { delete db.luobuTokens[a.tok]; save(); }
  return { body: { ok: true } };
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,Content-Disposition',
    });
    res.end();
    return;
  }

  // 分享页（浏览器打开链接就能输卡密）
  if (url.pathname === '/d' || url.pathname.startsWith('/d/')) {
    if (req.method === 'GET' || req.method === 'POST') {
      await handleSharePage(req, res, url);
      return;
    }
  }

  // 静态文件
  if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
    serveFile(req, res, url.pathname.slice('/files/'.length));
    return;
  }

  const found = matchRoute(req.method, url.pathname);
  if (!found) {
    sendJson(res, 404, { error: '没有这个接口' });
    return;
  }

  const ctx = {
    req, res, params: found.params, query: url.searchParams,
    ip: clientIp(req), body: {}, user: null, token: '',
  };

  try {
    if (req.method !== 'GET') {
      if (found.route.binary) {
        ctx.body = await readRaw(req, MAX_BODY);
      } else {
        ctx.body = await readBody(req);
      }
    }

    if (found.route.auth) {
      const header = req.headers.authorization || '';
      ctx.token = header.startsWith('Bearer ') ? header.slice(7) : '';
      const userId = db.tokens[ctx.token];
      const user = userId ? db.users[userId] : null;
      if (!user) { sendJson(res, 401, { error: '登录已失效，请重新登录' }); return; }
      ctx.user = user;
    }

    if (found.route.admin && !ctx.user.isAdmin) {
      sendJson(res, 403, { error: '只有官方账号可以这样操作' });
      return;
    }

    if (found.route.disk && !ctx.user.isAdmin && !ctx.user.diskAccess) {
      sendJson(res, 403, { error: '网盘功能未开启，请先输入卡密兑换网盘权限', code: 'NO_DISK_ACCESS' });
      return;
    }

    const result = (await found.route.handler(ctx)) || {};
    if (result.raw) return;
    sendJson(res, result.status || 200, result.body || {});
  } catch (e) {
    console.error('请求出错：', req.method, url.pathname, e.message);
    sendJson(res, 500, { error: e.message === 'too large' ? '内容太大了' : '服务器内部错误' });
  }
});

// ---------------------------------------------------------------- 启动

load();
cleanupExpiredChatFiles();
if (!findUserByName('admin')) {
  const admin = createUser('admin', 'zhujun0909', '玄谈官方', '', 2);
  admin.isAdmin = true;
  admin.title = '官方';
  admin.coins = 999999;
  save();
  console.log('已创建官方账号 admin');
}
officialGroup();

setInterval(() => {
  const t = now();
  Object.keys(db.captchas).forEach((id) => {
    if (db.captchas[id].exp < t) delete db.captchas[id];
  });
}, 10 * 60 * 1000).unref();

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  const token = url.searchParams.get('token') || '';
  const userId = db.tokens[token];
  if (!userId || !db.users[userId]) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  const client = { socket, userId, buf: null };
  if (!sockets.has(userId)) sockets.set(userId, new Set());
  sockets.get(userId).add(client);
  if (db.users[userId]) { db.users[userId].lastSeen = now(); save(); }
  sendFrame(client, JSON.stringify({ type: 'ready' }));
  broadcastAll({ type: 'presence', userId, online: true, lastSeen: now() });
  socket.on('data', (chunk) => {
    try { parseFrames(client, chunk); }
    catch (e) { console.error('ws 解析出错：', e.message); socket.destroy(); }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    const set = sockets.get(userId);
    if (set) { set.delete(client); if (!set.size) sockets.delete(userId); }
    if (!sockets.has(userId)) {
      if (db.users[userId]) { db.users[userId].lastSeen = now(); save(); }
      broadcastAll({ type: 'presence', userId, online: false, lastSeen: now() });
    }
  });
});

const heartbeat = setInterval(() => {
  sockets.forEach((set) => set.forEach((client) => sendFrame(client, JSON.stringify({ type: 'ping' }))));
}, 30 * 1000);
heartbeat.unref();

server.listen(PORT, '127.0.0.1', () => {
  console.log('玄谈服务器已启动：http://127.0.0.1:' + PORT);
  console.log('数据目录：' + DATA_DIR);
});
