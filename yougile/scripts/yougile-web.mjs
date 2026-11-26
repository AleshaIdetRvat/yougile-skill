#!/usr/bin/env node
// YouGile web-app protocol client (unofficial, reverse-engineered from the ru.yougile.com web app).
// Covers only what public API v2 cannot do: real @mentions, chat participants, card order in a
// column, column order, one-off sort by sticker, editing a sent message, clearing a column colour,
// values of non-string stickers. Read references/web-api.md before using it.
//
// Node >= 22 (built-in fetch and WebSocket), no npm dependencies.
//
// Credentials: ~/.yougile/<account>.web.json = {userId, key, email}, mode 600. The profile is
// chosen by --account <name>, else YOUGILE_WEB_ACCOUNT, else YOUGILE_ACCOUNT, else "default".
// YOUGILE_WEB_KEY_FILE=<path> overrides the profile path entirely (a bot keeping its key elsewhere).
// The web key is NOT the API v2 key: it is a full session key of the account. Never print it.
//
// Every invocation downloads the whole data snapshot once (~26 MB, 1.5-3 s) and works from it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// ---- protocol constants (taken from web client 41.4.6; may break after a YouGile release) ----
const LOGIN_URL = 'https://ru.yougile.com/data/key';
const DATA_URL = 'https://yougile.com';
const WS_URL = 'wss://yougile.com:8443/data/ws-native';
const PROTO_VERSION = 4;
const MINOR_VER = 11;
const APP_VERSION = process.env.YOUGILE_WEB_APP_VERSION || '41.4.6';
const META = { v: MINOR_VER, appVersion: APP_VERSION, clientType: 'web' };

const TASK_COLORS = ['task-primary', 'task-gray', 'task-red', 'task-pink', 'task-yellow', 'task-green', 'task-turquoise', 'task-blue', 'task-violet'];
const COLUMN_COLORS = { 1: 'grey-blue (default)', 2: 'light red', 3: 'light orange', 4: 'light yellow', 5: 'light green', 6: 'light turquoise', 7: 'light blue', 8: 'light violet', 9: 'dark grey', 10: 'red', 11: 'orange', 12: 'yellow', 13: 'green', 14: 'turquoise', 15: 'blue', 16: 'violet' };

const HELP = `yougile-web.mjs - YouGile web-app protocol (unofficial). See references/web-api.md.

usage: node yougile-web.mjs [--account <name>] <command> ...

auth:
  login <email> [--force]           password from stdin (never argv); saves ~/.yougile/<account>.web.json
  whoami                            owner of the stored key (name, userId, email)

read:
  get <objId>                       raw object from the snapshot (task, column, board, sticker, ...)

chat:
  msg <taskId> <text> [--mention <userId>]...
                                    send a message; every "@<userId>" in text (or each --mention,
                                    appended) becomes a real mention + adds author and mentioned
                                    users to chat participants. Plain text only (no HTML).
  edit-msg <taskId> <messageKey> <newText>
                                    rewrite a sent message (messageKey = timestamp key = API id)
  subscribe <taskId> <userId> [--off]
                                    add/remove a chat participant (gets notifications)

order:
  order <columnId|boardId>          print cards of a column (columns of a board) in display order, JSON
  card-order <columnId> <taskId>... put these cards first, in this order; the rest keep order
  move-card <taskId> (--before <taskId> | --after <taskId> | --top | --bottom)
  col-order <boardId> <columnId>... put these columns first (left), in this order
  sort-column <columnId> <stickerId> [asc|desc]
                                    one-off reorder by sticker value (like the app menu)

look:
  color <taskId> <${TASK_COLORS.slice(1).join('|')}|none>
  col-color <columnId> <1..16|none>
  sticker <taskId> <stickerId> <value> | --clear
                                    any sticker type: string = state id, text/numeric = string
  board-sticker <boardId> <stickerId> on|off

Ids are UUIDs only: task codes like BOT-1526 are not in the web snapshot. Resolve a code with
  python3 scripts/yougile.py tasks get --id BOT-1526   (field "id").`;

// ---- args ----
const VALUE_FLAGS = new Set(['account', 'mention', 'before', 'after']);
const BOOL_FLAGS = new Set(['top', 'bottom', 'clear', 'off', 'force', 'help']);
const flags = {}; const pos = [];
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (VALUE_FLAGS.has(k)) {
        const v = inline ?? argv[++i];
        if (v === undefined) die(`--${k} needs a value`);
        (flags[k] ??= []).push(v);
      } else if (BOOL_FLAGS.has(k)) flags[k] = [true];
      else die(`unknown option --${k}`);
    } else if (a === '-h') flags.help = [true];
    else pos.push(a);
  }
}
const f1 = k => flags[k]?.[0];
const cmd = pos.shift();

function die(msg, code = 1) { console.error('error: ' + msg); process.exit(code); }
const uuid = () => crypto.randomUUID();
const now = () => Date.now();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- credentials ----
const account = f1('account') || process.env.YOUGILE_WEB_ACCOUNT || process.env.YOUGILE_ACCOUNT || 'default';
if (!/^[A-Za-z0-9._-]+$/.test(account) || account.startsWith('.')) die('bad account name: ' + account);
const CONFIG_DIR = path.join(os.homedir(), '.yougile');
// YOUGILE_WEB_KEY_FILE — explicit key file instead of the profile (bots with their own key elsewhere).
const CRED_PATH = process.env.YOUGILE_WEB_KEY_FILE || path.join(CONFIG_DIR, `${account}.web.json`);

function loadCreds() {
  let c;
  try { c = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8')); } catch {
    die(`no web key for account "${account}" (${CRED_PATH}). Run: login <email> --account ${account}  (password on stdin)`, 3);
  }
  if (!c.userId || !c.key) die(`${CRED_PATH} has no userId/key - run login again`, 3);
  return c;
}
function saveCreds(c) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CRED_PATH, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(CRED_PATH, 0o600);
}

async function readPassword() {
  if (!process.stdin.isTTY) {
    let s = ''; for await (const ch of process.stdin) s += ch;
    return s.replace(/\r?\n$/, '');
  }
  process.stderr.write('YouGile password: ');
  process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
  return new Promise((res, rej) => {
    let s = '';
    process.stdin.on('data', d => {
      for (const ch of d) {
        if (ch === '\r' || ch === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stderr.write('\n'); return res(s); }
        if (ch === '\u0003') { process.stdin.setRawMode(false); return rej(new Error('cancelled')); }
        if (ch === '\u007f') s = s.slice(0, -1); else s += ch;
      }
    });
  });
}

// ---- HTTP ----
async function postJSON(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text();
  try { return JSON.parse(t); } catch { die(`${url}: HTTP ${r.status}, not JSON`); }
}
async function fetchIndex(creds) {
  const idx = await postJSON(DATA_URL + '/data/index-v2', { userId: creds.userId, key: creds.key, minorVersion: MINOR_VER, acceptAll: true, companies: [], withLazyTasks: false, ...META });
  if (idx.result !== 'ok') die(`snapshot refused (${idx.error || idx.result || 'no result'}) - key revoked or client version outdated; try login again`, 4);
  return idx;
}

// ---- WebSocket ----
class Conn {
  constructor(creds) { this.creds = creds; this.waiters = []; this.log = process.env.YG_DEBUG ? console.error : () => {}; }
  async open(revisions = {}) {
    this.ws = new WebSocket(WS_URL);
    this.ws.onmessage = e => {
      const [type, p] = JSON.parse(e.data); this.log('<', type, JSON.stringify(p).slice(0, 300));
      for (const w of [...this.waiters]) if (w.test(type, p)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.res([type, p]); }
    };
    const ready = this.wait(t => t === 'ready');
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = () => rej(new Error('websocket connect failed')); });
    await ready;
    this.send('start-request', { userId: this.creds.userId, key: this.creds.key, revisions, version: PROTO_VERSION, minorVer: MINOR_VER, source: 'web', appVersion: APP_VERSION, supportsWebSocketErrorCodes: true });
    const [, r] = await this.wait(t => t === 'start-response');
    if (r.result !== 'ok') die('websocket start refused: ' + JSON.stringify(r).slice(0, 300) + ' (client version outdated?)', 4);
    return this;
  }
  send(type, p) { this.log('>', type, JSON.stringify(p).slice(0, 300)); this.ws.send(JSON.stringify([type, p])); }
  wait(test, ms = 15000) {
    return new Promise((res, rej) => {
      const w = { test, res }; this.waiters.push(w);
      setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) { this.waiters.splice(i, 1); rej(new Error('timeout waiting for server')); } }, ms).unref();
    });
  }
  // changes: { objId: { plus: [[path, value]...], minus: [[path, oldValue]...] } | { newObj } }
  async commit(companyId, changes, fromRevision) {
    const id = uuid(); const ch = {};
    for (const [k, v] of Object.entries(changes)) ch[k] = v.newObj
      ? { revision: 1, isNew: true, plus: [], minus: [], newObj: v.newObj }
      : { revision: 1, isNew: false, plus: v.plus || [], minus: v.minus || [] };
    this.send('commit-request', { version: PROTO_VERSION, branch: { companyId, fromRevision, id, changes: ch }, minorVer: MINOR_VER });
    const [, r] = await this.wait((t, p) => t === 'commit-response' && p.branchId === id);
    return r;
  }
  close() { try { this.ws.close(); } catch {} }
}

// ---- commands that need no snapshot ----
if (!cmd || cmd === 'help' || f1('help')) { console.log(HELP); process.exit(0); }

if (cmd === 'login') {
  const email = pos[0]; if (!email || !email.includes('@')) die('usage: login <email> [--account <name>] [--force]  (password on stdin)');
  const password = await readPassword(); if (!password) die('empty password on stdin');
  const r = await postJSON(LOGIN_URL, { email, password });
  if (r.nextStep) die('the account has two-factor auth; this script cannot pass it. Take user_id/user_key from the browser localStorage instead (see references/web-api.md)', 5);
  if (!r.key || !r.userId) die('login refused: ' + (r.error || r.result || 'no key in answer'), 6);
  let old = null; try { old = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8')); } catch {}
  if (old?.userId && old.userId !== r.userId && !f1('force')) die(`profile "${account}" holds another person's key (${old.email || old.userId}); use another --account or --force`, 7);
  saveCreds({ userId: r.userId, key: r.key, email });
  console.log(`Saved web key for ${email} (userId ${r.userId}) to ${CRED_PATH}`);
  process.exit(0);
}

const KNOWN = ['whoami', 'get', 'order', 'msg', 'edit-msg', 'subscribe', 'card-order', 'move-card', 'col-order', 'sort-column', 'color', 'col-color', 'sticker', 'board-sticker'];
if (!KNOWN.includes(cmd)) { console.error(HELP); die('unknown command: ' + cmd); }

// ---- snapshot helpers ----
const creds = loadCreds();
const idx = await fetchIndex(creds);
const find = id => {
  if (!id) die('missing id');
  for (const c of idx.companies) if (c.data[id]) return [c, c.data[id]];
  die(`object not found in snapshot: ${id}${UUID_RE.test(id) ? '' : ' (ids must be UUIDs; task codes are not supported)'}`, 2);
};
const all = c => Object.values(c.data);
const title = (c, id) => c.data[id]?.title ?? id;
const accName = (c, uid) => c.accounts?.find?.(a => a.id === uid)?.realName ?? idx.companies.flatMap(x => x.accounts || []).find(a => a.id === uid)?.realName;

let conn;
async function commit(c, changes) {
  conn ??= await new Conn(creds).open({ [c.id]: c.revision });
  const r = await conn.commit(c.id, changes, c.revision);
  if (r.result !== 'ok' || r.allSucceeded === false) { console.error('commit failed: ' + JSON.stringify(r).slice(0, 500)); process.exitCode = 2; return false; }
  return true;
}
const done = (ok, text) => console.log(ok ? text : 'NOT saved: ' + text);

// Ordered list = Connections(from = Tag ".order" located at containerId).modLists[containerId]
function orderObj(c, containerId) {
  const tag = all(c).find(o => o.dataType === 'Tag' && o.title === '.order' && o.location === containerId && !o.deleted);
  const con = tag && all(c).find(o => o.dataType === 'Connections' && o.from === tag.id);
  return { tag, con, list: con?.modLists?.[containerId] || [] };
}
function children(c, parentId) { return all(c).filter(o => o.dataType === 'Hub' && o.location === parentId && !o.deleted && !o.archived).map(o => o.id); }
async function writeOrder(c, containerId, list) {
  const { con } = orderObj(c, containerId);
  if (con) return commit(c, { [con.id]: { plus: [[['modLists', containerId], list]] } });
  const tagId = uuid(), conId = uuid(), ts = now();
  return commit(c, {
    [tagId]: { newObj: { id: tagId, timestamp: ts, dataType: 'Tag', title: '.order', location: containerId } },
    [conId]: { newObj: { id: conId, timestamp: ts, dataType: 'Connections', from: tagId, to: { [containerId]: 1 }, modLists: { [containerId]: list } } },
  });
}
// given first, then the rest of the current list, then children missing from the list (e.g. created via API)
const merged = (first, cur, kids) => { const s = new Set(first); return [...first, ...cur.filter(x => !s.has(x) && kids.includes(x)), ...kids.filter(x => !s.has(x) && !cur.includes(x))]; };
function requireChildren(c, containerId, ids, what) {
  const kids = children(c, containerId);
  const bad = ids.filter(id => !kids.includes(id));
  if (bad.length) die(`not a ${what} of ${title(c, containerId)}: ${bad.join(', ')}`);
  if (new Set(ids).size !== ids.length) die('duplicate ids');
  return kids;
}
function notifyCon(c) {
  const tag = all(c).find(o => o.dataType === 'Tag' && o.title === 'notify' && !o.deleted);
  const con = all(c).find(o => o.dataType === 'Connections' && o.from === tag?.id);
  if (!con) die('chat participants list (notify) not found in this company', 2);
  return con;
}
const numbered = (c, ids) => ids.map((id, i) => `  ${i + 1}. ${title(c, id)}`).join('\n');

// ---- commands ----
switch (cmd) {
  case 'whoami': {
    const user = idx.companies.map(c => c.data[creds.userId]).find(Boolean);
    const name = idx.companies.flatMap(x => x.accounts || []).find(a => a.id === creds.userId)?.realName;
    const email = user?.email || creds.email;
    console.log(`${name || '(no name)'}  userId ${creds.userId}${email ? `  email ${email}` : ''}  profile "${account}"  companies ${idx.companies.length}`);
    break;
  }
  case 'get': { const [, o] = find(pos[0]); console.log(JSON.stringify(o, null, 1)); break; }
  case 'msg': {
    const [taskId, text0] = pos; if (!text0) die('usage: msg <taskId> <text> [--mention <userId>]...');
    const [c, task] = find(taskId);
    let text = text0; const chunks = []; const mentions = [...(flags.mention || [])];
    for (const uid of mentions) if (!text.includes('@' + uid)) text += ' @' + uid;
    for (const m of text.matchAll(/@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)) {
      const uid = m[1]; const name = accName(c, uid); if (!name) die('unknown user ' + uid);
      text = text.replace('@' + uid, '@' + name);
      chunks.push({ type: 'user', replacement: '@' + name, data: { userId: uid } });
      if (!mentions.includes(uid)) mentions.push(uid);
    }
    const ts = now();
    const msg = { id: uuid(), timestamp: ts, dataType: 'ChatMessage', ...(chunks.length ? { properties: { params: { chunks } } } : {}), from: creds.userId, text, reactions: {} };
    const changes = {};
    if (task.chat) changes[taskId] = { plus: [[['chat', 'messages', String(ts)], msg], [['chat', 'messagesCount'], (task.chat.messagesCount || 0) + 1], [['chat', 'lastSeenMessages', creds.userId], ts]] };
    else changes[taskId] = { plus: [[['chat'], { id: uuid(), timestamp: ts, dataType: 'Chat', messages: { [ts]: msg }, messagesCount: 1, lastSeenMessages: { [creds.userId]: ts } }]] };
    if (mentions.length) { // the app also adds author + mentioned users to chat participants
      const nc = notifyCon(c); const cur = nc.modLists?.[taskId] || [];
      const next = [...new Set([...cur, creds.userId, ...mentions])];
      if (next.length !== cur.length || !nc.to?.[taskId]) changes[nc.id] = { plus: [[['to', taskId], 1], [['modLists', taskId], next]] };
    }
    const ok = await commit(c, changes);
    done(ok, `Message ${ts} in "${task.title}" as ${accName(c, creds.userId) || creds.userId}${chunks.length ? `, mentions: ${chunks.map(x => x.replacement).join(', ')}` : ''}\n  ${text}`);
    break;
  }
  case 'edit-msg': {
    const [taskId, key, text] = pos; if (text === undefined) die('usage: edit-msg <taskId> <messageKey> <newText>');
    const [c, task] = find(taskId);
    const m = task.chat?.messages?.[key]; if (!m) die(`no message ${key} in "${task.title}"`);
    if (m.from !== creds.userId) console.error(`warning: message ${key} was written by ${accName(c, m.from) || m.from}, not by the key owner`);
    const ok = await commit(c, { [taskId]: { plus: [[['chat', 'messages', key, 'text'], text], [['chat', 'messages', key, 'edited'], { timestamp: now() }]] } });
    done(ok, `Edited message ${key} in "${task.title}"`);
    break;
  }
  case 'subscribe': {
    const [taskId, uid] = pos; if (!uid) die('usage: subscribe <taskId> <userId> [--off]');
    const [c, task] = find(taskId); const name = accName(c, uid); if (!name) die('unknown user ' + uid);
    const nc = notifyCon(c); const cur = nc.modLists?.[taskId] || [];
    const next = f1('off') ? cur.filter(x => x !== uid) : [...new Set([...cur, uid])];
    const ok = await commit(c, { [nc.id]: { plus: [[['to', taskId], 1], [['modLists', taskId], next]] } });
    done(ok, `${f1('off') ? 'Removed' : 'Added'} ${name} ${f1('off') ? 'from' : 'to'} chat participants of "${task.title}"; now: ${next.map(u => accName(c, u) || u).join(', ') || '(none)'}`);
    break;
  }
  case 'order': { // read-only: display order of cards in a column (or columns on a board), JSON
    const [cont] = pos; if (!cont) die('usage: order <columnId|boardId>');
    const [c] = find(cont); const l = merged([], orderObj(c, cont).list, children(c, cont));
    console.log(JSON.stringify(l.map(id => ({ id, title: title(c, id) }))));
    break;
  }
  case 'card-order': {
    const [col, ...ids] = pos; if (!ids.length) die('usage: card-order <columnId> <taskId>...');
    const [c] = find(col); const kids = requireChildren(c, col, ids, 'card');
    const l = merged(ids, orderObj(c, col).list, kids);
    done(await writeOrder(c, col, l), `Card order in column "${title(c, col)}":\n${numbered(c, l)}`);
    break;
  }
  case 'move-card': {
    const [taskId] = pos; const [c, t] = find(taskId); const col = t.location;
    const ref = f1('before') || f1('after');
    if (!ref && !f1('top') && !f1('bottom')) die('usage: move-card <taskId> (--before <id>|--after <id>|--top|--bottom)');
    const l = merged([], orderObj(c, col).list, children(c, col)).filter(x => x !== taskId);
    if (ref && !l.includes(ref)) die('reference card is not in the same column');
    const at = f1('top') ? 0 : f1('bottom') ? l.length : l.indexOf(ref) + (f1('after') ? 1 : 0);
    l.splice(at, 0, taskId);
    done(await writeOrder(c, col, l), `Card order in column "${title(c, col)}":\n${numbered(c, l)}`);
    break;
  }
  case 'col-order': {
    const [board, ...ids] = pos; if (!ids.length) die('usage: col-order <boardId> <columnId>...');
    const [c] = find(board); const kids = requireChildren(c, board, ids, 'column');
    const l = merged(ids, orderObj(c, board).list, kids);
    done(await writeOrder(c, board, l), `Column order on board "${title(c, board)}" (left to right):\n${numbered(c, l)}`);
    break;
  }
  case 'sort-column': {
    const [col, sid, dir = 'asc'] = pos; if (!sid || !['asc', 'desc'].includes(dir)) die('usage: sort-column <columnId> <stickerId> [asc|desc]');
    const [c] = find(col); const [, st] = find(sid);
    const l = merged([], orderObj(c, col).list, children(c, col));
    const states = st.states?.index ? Object.keys(st.states.index) : null; // string sticker: states in their defined order
    const num = st.properties?.stickerType === 'numeric';
    const key = id => { const v = c.data[id].stickers?.[sid]; if (v === undefined || v === '' || typeof v === 'object') return null; if (states) { const i = states.indexOf(v); return i < 0 ? null : i; } return num ? Number(v) : String(v); };
    const sorted = l.map((id, i) => [id, key(id), i]).sort((a, b) => {
      if (a[1] === null || b[1] === null) return (a[1] === null) - (b[1] === null) || a[2] - b[2];
      const d = typeof a[1] === 'string' ? a[1].localeCompare(b[1], 'ru', { numeric: true }) : a[1] - b[1];
      return (dir === 'desc' ? -d : d) || a[2] - b[2];
    }).map(x => x[0]);
    done(await writeOrder(c, col, sorted), `Column "${title(c, col)}" sorted by "${st.title}" ${dir} (one-off):\n${numbered(c, sorted)}`);
    break;
  }
  case 'color': {
    const [taskId, v] = pos; const value = v === 'none' ? 'task-primary' : v;
    if (!TASK_COLORS.includes(value)) die('colour must be one of: none, ' + TASK_COLORS.slice(1).join(', '));
    const [c, t] = find(taskId);
    done(await commit(c, { [taskId]: { plus: [[['data', 'color'], value]] } }), `Colour of "${t.title}": ${v === 'none' ? 'none' : value}`);
    break;
  }
  case 'col-color': {
    const [colId, v] = pos; const [c, o] = find(colId);
    if (v === 'none') done(await commit(c, { [colId]: { plus: [], minus: [[['data', 'columnColor'], o.data?.columnColor ?? {}]] } }), `Colour of column "${o.title}" cleared`);
    else {
      const n = Number(v); if (!COLUMN_COLORS[n]) die('column colour must be 1..16 or none');
      done(await commit(c, { [colId]: { plus: [[['data', 'columnColor'], { hue: n }]] } }), `Colour of column "${o.title}": ${n} (${COLUMN_COLORS[n]})`);
    }
    break;
  }
  case 'sticker': {
    const [taskId, sid, val] = pos; if (!sid || (val === undefined && !f1('clear'))) die('usage: sticker <taskId> <stickerId> <value> | --clear');
    const [c, t] = find(taskId); const st = c.data[sid];
    if (!st || st.dataType !== 'Tag') die('sticker not found: ' + sid, 2);
    if (f1('clear')) done(await commit(c, { [taskId]: { plus: [], minus: [[['stickers', sid], t.stickers?.[sid] ?? '']] } }), `Sticker "${st.title}" cleared on "${t.title}"`);
    else {
      if (st.states?.index && !(val in st.states.index)) die(`"${st.title}" is a list sticker: value must be a state id (${Object.keys(st.states.index).join(', ')})`);
      done(await commit(c, { [taskId]: { plus: [[['stickers', sid], String(val)]] } }), `Sticker "${st.title}" on "${t.title}" = ${val}`);
    }
    break;
  }
  case 'board-sticker': {
    const [board, sid, onoff] = pos; if (!['on', 'off'].includes(onoff)) die('usage: board-sticker <boardId> <stickerId> on|off');
    const [c, b] = find(board); const st = c.data[sid]; if (!st || st.dataType !== 'Tag') die('sticker not found: ' + sid, 2);
    if (onoff === 'off') done(await commit(c, { [board]: { plus: [], minus: [[['stickers', sid], b.stickers?.[sid] ?? {}]] } }), `Sticker "${st.title}" hidden on board "${b.title}"`);
    else done(await commit(c, { [board]: { plus: [[['stickers', sid], {}]] } }), `Sticker "${st.title}" shown on board "${b.title}"`);
    break;
  }
}
conn?.close();
process.exit(process.exitCode ?? 0);
