#!/usr/bin/env node
'use strict';
// Jikfu MCP 橋接：Claude Desktop／Claude Code（stdio JSON-RPC）⇄ Jikfu Mac App（本機 TCP）。零依賴，Node 18+。
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'jikfu', version: '1.2.0' };
const CALL_TIMEOUT_MS = 15000;
const MAX_IMAGE_BYTES = 10000000; // 同 App 一致：圖片卡經 MCP 上限 10 MB

const uuid = (d) => ({ type: 'string', description: d });
const RO = { readOnlyHint: true };
const WR = { readOnlyHint: false, destructiveHint: false };

const CARD_PROPS = {
  scenarioID: uuid('Target scenario ID. Use either scenarioID or scenarioName.'),
  scenarioName: { type: 'string', description: 'Target scenario name. If not found, a new scenario is created.' },
  title: { type: 'string', description: 'Card title.' },
  kind: { type: 'string', enum: ['text', 'link', 'color', 'image'], description: 'Card kind. For kind=image give imagePath (absolute path of an image file on this Mac, max 10 MB).' },
  imagePath: { type: 'string', description: 'Image cards only: absolute path of an image file (png, jpg, gif, webp, heic), max 10 MB. Read by this bridge on the user\'s Mac.' },
  imageBase64: { type: 'string', description: 'Image cards only, alternative to imagePath: image file bytes as base64 (max 10 MB).' },
  texts: { type: 'object', additionalProperties: { type: 'string' }, description: 'Language code (zh-Hant, zh-Hans, en...) to text.' },
  links: { type: 'object', additionalProperties: { type: 'string' }, description: 'Language code to URL.' },
  colorHex: { type: 'string', description: 'Colour as hex, for kind=color.' },
  tags: { type: 'array', items: { type: 'string' }, description: 'Tag names; created if missing.' },
  isFavourite: { type: 'boolean' },
  isPinned: { type: 'boolean' },
};

const UPDATE_PROPS = {
  cardID: uuid('ID of the card to edit (from list_cards / search_cards).'),
  kind: { type: 'string', enum: ['text', 'link', 'color'], description: 'Optional check only; the card kind cannot be changed.' },
  title: { type: 'string', description: 'New title. Omit to keep.' },
  texts: { type: 'object', additionalProperties: { type: 'string' }, description: 'Text cards only. Language code to new text; only the given languages change, an empty string removes that language. Omit to keep.' },
  links: { type: 'object', additionalProperties: { type: 'string' }, description: 'Link cards only. Language code to new URL; empty string removes that language. Omit to keep.' },
  colorHex: { type: 'string', description: 'Colour cards only. New hex colour. Omit to keep.' },
  tags: { type: 'array', items: { type: 'string' }, description: 'Replaces the whole tag list. Omit to keep.' },
  imagePath: { type: 'string', description: 'Image cards only: absolute path of a new image file to replace the picture (max 10 MB). Read by this bridge.' },
  imageBase64: { type: 'string', description: 'Image cards only, alternative to imagePath: new image bytes as base64 (max 10 MB).' },
};

const TOOLS = [
  { name: 'list_modes', description: 'List the user\'s custom modes (groups of scenarios) with how many scenarios each has.',
    inputSchema: { type: 'object', properties: {} }, annotations: RO },
  { name: 'list_tags', description: 'List all tags with how many (non-private) cards use each.',
    inputSchema: { type: 'object', properties: {} }, annotations: RO },
  { name: 'list_trash', description: 'List items in Jikfu\'s 7-day trash (cards and whole scenarios) with days left. Items from Private cards are not shown.',
    inputSchema: { type: 'object', properties: {} }, annotations: RO },
  { name: 'rename_scenario', description: 'Rename a scenario. The user confirms once in Jikfu.',
    inputSchema: { type: 'object', properties: { id: uuid('Scenario ID.'), name: { type: 'string', description: 'New name.' } }, required: ['id', 'name'] }, annotations: WR },
  { name: 'rename_mode', description: 'Rename a custom mode. The user confirms once in Jikfu.',
    inputSchema: { type: 'object', properties: { id: uuid('Mode ID from list_modes.'), name: { type: 'string', description: 'New name.' } }, required: ['id', 'name'] }, annotations: WR },
  { name: 'rename_tag', description: 'Rename a tag on every card that uses it. The user confirms once in Jikfu.',
    inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'Current tag name.' }, to: { type: 'string', description: 'New tag name.' } }, required: ['from', 'to'] }, annotations: WR },
  { name: 'reorder_scenarios', description: 'Put the given scenarios first, in the given order; the others keep their relative order after them. The user confirms once in Jikfu.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: uuid('Scenario ID.'), description: 'Scenario IDs in the new order.' } }, required: ['ids'] }, annotations: WR },
  { name: 'move_mode', description: 'Move a custom mode up (negative offset) or down (positive) in the mode list. The user confirms once in Jikfu.',
    inputSchema: { type: 'object', properties: { id: uuid('Mode ID.'), offset: { type: 'integer', description: 'Negative = earlier, positive = later.' } }, required: ['id', 'offset'] }, annotations: WR },
  { name: 'move_cards', description: 'Move cards to another scenario. Assembly (compose) cards and cards used inside an assembly card cannot be moved. The user confirms once in Jikfu.',
    inputSchema: { type: 'object', properties: { cardIDs: { type: 'array', items: uuid('Card ID.') }, toScenarioID: uuid('Target scenario ID.') }, required: ['cardIDs', 'toScenarioID'] }, annotations: WR },
  { name: 'restore_from_trash', description: 'Restore items from the trash (ids from list_trash). The user confirms once in Jikfu.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: uuid('Trash item ID from list_trash.') } }, required: ['ids'] }, annotations: WR },
  { name: 'delete_scenario', description: 'DESTRUCTIVE. Deletes a scenario and ALL its cards into the 7-day trash (restorable for 7 days). Before calling, tell the user which scenario and how many cards. The user must confirm twice in Jikfu.',
    inputSchema: { type: 'object', properties: { id: uuid('Scenario ID.') }, required: ['id'] }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'delete_mode', description: 'DESTRUCTIVE. Deletes a custom mode. Its scenarios and cards are kept (they just leave the mode). The user must confirm twice in Jikfu.',
    inputSchema: { type: 'object', properties: { id: uuid('Mode ID.') }, required: ['id'] }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'delete_tag', description: 'DESTRUCTIVE. Removes a tag from every card and from the tag list (cards are kept). The user must confirm twice in Jikfu.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Tag name.' } }, required: ['name'] }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'purge_trash', description: 'DESTRUCTIVE AND IRREVERSIBLE. Permanently deletes items from the trash (ids from list_trash); they cannot be restored. Before calling, list exactly what will be erased and get the user\'s explicit OK. The user must confirm twice in Jikfu, with the count shown.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: uuid('Trash item ID from list_trash.') } }, required: ['ids'] }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'update_compose', description: 'Change an assembly (compose) card: new title and/or new steps (each step = list of card IDs from the same scenario). Omit steps to keep them. The user must confirm twice in Jikfu.',
    inputSchema: { type: 'object', properties: { cardID: uuid('Assembly card ID from list_compose.'), title: { type: 'string' }, steps: { type: 'array', items: { type: 'array', items: uuid('Card ID.') } } }, required: ['cardID'] }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'list_scenarios', description: 'List all scenarios (situations) in Jikfu with their modes and card counts.',
    inputSchema: { type: 'object', properties: {} }, annotations: RO },
  { name: 'list_cards', description: 'List all cards inside one scenario.',
    inputSchema: { type: 'object', properties: { scenarioID: uuid('Scenario ID from list_scenarios.') }, required: ['scenarioID'] }, annotations: RO },
  { name: 'search_cards', description: 'Search cards by keyword across all scenarios.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Search keyword.' } }, required: ['query'] }, annotations: RO },
  { name: 'read_card', description: 'Read the full content of one card.',
    inputSchema: { type: 'object', properties: { id: uuid('Card ID.') }, required: ['id'] }, annotations: RO },
  { name: 'read_card_image', description: 'Read the picture of an image card (kind=image, or a text card with hasImage=true). Cards the user marked Private are never available. Max 10 MB.',
    inputSchema: { type: 'object', properties: { id: uuid('Card ID.') }, required: ['id'] }, annotations: RO },
  { name: 'add_cards', description: 'Add one or more cards to Jikfu. Before calling, list the cards you are about to add in the conversation and wait for the user to explicitly confirm. Text, link, colour and image cards. Cards rejected (e.g. free-plan limit) are reported back in "rejected".',
    inputSchema: { type: 'object', properties: { cards: { type: 'array', items: { type: 'object', properties: CARD_PROPS, required: ['title', 'kind'] }, description: 'Cards to add.' } }, required: ['cards'] }, annotations: WR },
  { name: 'create_scenario', description: 'Create a new scenario, optionally inside a named mode.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Scenario name.' }, modeName: { type: 'string', description: 'Optional mode name to put it in.' } }, required: ['name'] }, annotations: WR },
  { name: 'create_mode', description: 'Create a new mode (a group of scenarios).',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Mode name.' } }, required: ['name'] }, annotations: WR },
  { name: 'set_favourite', description: 'Mark or unmark a card as favourite.',
    inputSchema: { type: 'object', properties: { cardID: uuid('Card ID.'), value: { type: 'boolean', description: 'true to favourite, false to remove.' } }, required: ['cardID', 'value'] }, annotations: WR },
  { name: 'set_pinned', description: 'Pin or unpin a card.',
    inputSchema: { type: 'object', properties: { cardID: uuid('Card ID.'), value: { type: 'boolean', description: 'true to pin, false to unpin.' } }, required: ['cardID', 'value'] }, annotations: WR },
  { name: 'add_tag', description: 'Add a tag (by name; created if missing) to one or more cards.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Tag name.' }, cardIDs: { type: 'array', items: { type: 'string' }, description: 'Card IDs.' } }, required: ['name', 'cardIDs'] }, annotations: WR },
  { name: 'list_compose', description: 'List the compose (assembly) cards in one scenario, with their steps and member card IDs.',
    inputSchema: { type: 'object', properties: { scenarioID: uuid('Scenario ID from list_scenarios.') }, required: ['scenarioID'] }, annotations: RO },
  { name: 'create_compose', description: 'Create a new compose (assembly) card in a scenario from EXISTING cards of the same scenario. steps is a list of steps; each step is a list of member card IDs. Before calling, list the planned steps in the conversation and wait for the user to explicitly confirm.',
    inputSchema: { type: 'object', properties: { scenarioID: uuid('Scenario ID.'), title: { type: 'string', description: 'Title of the compose card.' }, steps: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'Steps; each is a list of member card IDs.' } }, required: ['scenarioID', 'title', 'steps'] }, annotations: WR },
  { name: 'move_to_trash', description: 'DESTRUCTIVE. Moves cards to Jikfu\'s 7-day trash (restorable within 7 days, then gone). Before calling, tell the user which cards will be deleted and wait for the user to explicitly confirm. Jikfu then asks the user to confirm twice.',
    inputSchema: { type: 'object', properties: { cardIDs: { type: 'array', items: { type: 'string' }, description: 'Card IDs to move to trash.' } }, required: ['cardIDs'] },
    annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'update_cards', description: 'DESTRUCTIVE. Edits existing cards (title, texts, links, colour, tags; the kind cannot change). Before calling, list every change (card and before -> after) in the conversation and wait for the user to explicitly confirm. Jikfu then asks the user to confirm twice; if they decline, nothing changes. Omitted fields stay unchanged.',
    inputSchema: { type: 'object', properties: { cards: { type: 'array', items: { type: 'object', properties: UPDATE_PROPS, required: ['cardID'] }, description: 'Cards to edit.' } }, required: ['cards'] },
    annotations: { readOnlyHint: false, destructiveHint: true } },
];
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

const DEFAULT_PORTS = [47931, 47932, 47933, 47934, 47935];
const CONNECT_TIMEOUT_MS = 120000; // 等用家喺 Jikfu 撳批准
const CONNECT_FAIL = 'Jikfu 未開，或者未容許 AI 工具連接（設定 › AI 工具）';
const DENIED_FAIL = 'Jikfu 冇批准呢個工具連接';

function getPorts() {
  const env = process.env.JIKFU_MCP_PORTS;
  if (env) {
    const l = env.split(',').map((x) => Number(x.trim())).filter((n) => n > 0);
    if (l.length) return l;
  }
  return DEFAULT_PORTS;
}

// ---- token 儲存：~/.jikfu-mcp/tokens.json（目錄 0700、檔案 0600）----
const tokenDir = () => process.env.JIKFU_MCP_HOME || path.join(os.homedir(), '.jikfu-mcp');
const tokenFile = () => path.join(tokenDir(), 'tokens.json');
function loadTokens() {
  try {
    const j = JSON.parse(fs.readFileSync(tokenFile(), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch (_) { return {}; }
}
function saveTokens(store) {
  fs.mkdirSync(tokenDir(), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(tokenDir(), 0o700); } catch (_) { /* 唔係自己建嘅目錄就算 */ }
  const tmp = tokenFile() + '.tmp' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, tokenFile());
}

// 前綴同伺服器訊息一樣（或包含）就唔好重複講。
function joinMsg(prefix, message) {
  if (!message || message === prefix || String(prefix).includes(message)) return prefix;
  if (String(message).includes(prefix)) return message;
  return `${prefix}：${message}`;
}

const ERR_TEXT = {
  unauthorized: 'Jikfu 唔認呢個工具，請喺 Jikfu 設定入面重新批准',
  not_found: '搵唔到指定嘅項目',
  invalid: '請求內容唔啱',
  free_limit: '免費版上限已滿',
  denied: 'Jikfu 拒絕咗呢個操作',
  internal: 'Jikfu 內部出錯',
};

let clientName = 'unknown-client';
let nextId = 1;
const connErr = () => Object.assign(new Error(CONNECT_FAIL), { conn: true });

// 向指定 port 發一行請求；連唔到 → reject {conn:true}；有回應 → resolve 成個 msg
function request(port, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let buf = '';
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); fn(v); };
    const timer = setTimeout(() => finish(reject, new Error('Jikfu 冇回應')), timeoutMs);
    sock.on('connect', () => sock.write(JSON.stringify({ id: String(nextId++), ...payload }) + '\n'));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, nl)); } catch (_) { return finish(reject, new Error('Jikfu 回應格式唔啱')); }
      finish(resolve, msg);
    });
    sock.on('error', () => finish(reject, connErr()));
    sock.on('close', () => finish(reject, connErr()));
  });
}

// 逐個 port 試，直至有回應；全部連唔到 → CONNECT_FAIL
async function firstAnswer(ports, payload, timeoutMs) {
  for (const port of ports) {
    try { return { port, msg: await request(port, payload, timeoutMs) }; }
    catch (e) { if (!e.conn) throw e; }
  }
  throw connErr();
}

async function connectJikfu() {
  const { port, msg } = await firstAnswer(getPorts(), { method: 'connect', params: { clientName } }, CONNECT_TIMEOUT_MS);
  if (msg.error) {
    if (msg.error.code === 'denied') throw new Error(DENIED_FAIL);
    throw new Error(joinMsg(ERR_TEXT[msg.error.code] || ERR_TEXT.internal, msg.error.message));
  }
  const token = msg.result && msg.result.token;
  if (!token) throw new Error('Jikfu 回應格式唔啱');
  const store = loadTokens();
  store[clientName] = { token, port };
  saveTokens(store);
  return { token, port };
}

function unwrap(msg) {
  if (msg.error) {
    const base = ERR_TEXT[msg.error.code] || ERR_TEXT.internal;
    const extra = msg.error.message && msg.error.code !== 'unauthorized' && !String(msg.error.message).includes(ERR_TEXT[msg.error.code] || '\u0000') ? `：${msg.error.message}` : '';
    throw new Error(base + extra);
  }
  return msg.result;
}

// 向 Jikfu 發一個請求；成功 resolve 結果，失敗 reject Error(message=人話)
async function callJikfu(method, params) {
  const body = (token) => ({ token, method, params: params || {} });
  let entry = loadTokens()[clientName];
  if (entry && entry.token) {
    const ports = [entry.port, ...getPorts().filter((p) => p !== entry.port)];
    const { msg } = await firstAnswer(ports, body(entry.token), CALL_TIMEOUT_MS);
    if (!(msg.error && msg.error.code === 'unauthorized')) return unwrap(msg);
    const store = loadTokens(); delete store[clientName]; saveTokens(store); // 已被撤銷，重新連接一次
  }
  entry = await connectJikfu();
  const { msg } = await firstAnswer([entry.port], body(entry.token), CALL_TIMEOUT_MS);
  return unwrap(msg);
}

// 將 imagePath 讀成 imageBase64（只讀普通檔案、≤10 MB、冇 symlink）；App 端仲會驗圖片格式。
function prepareImages(args) {
  if (!args || !Array.isArray(args.cards)) return args;
  const cards = args.cards.map((c) => {
    if (!c || typeof c !== 'object' || !c.imagePath) return c;
    const { imagePath, ...rest } = c;
    if ((c.kind !== undefined && c.kind !== 'image') || c.imageBase64) return rest;
    if (!path.isAbsolute(imagePath)) throw new Error('imagePath 要係絕對路徑');
    const st = fs.lstatSync(imagePath);
    if (!st.isFile()) throw new Error('imagePath 唔係普通圖片檔案');
    if (st.size <= 0 || st.size > MAX_IMAGE_BYTES) throw new Error('圖片超過 10 MB 或者係空檔；請先縮細再加入');
    return { ...rest, imageBase64: fs.readFileSync(imagePath).toString('base64') };
  });
  return { ...args, cards };
}

async function handle(req) {
  const { id, method, params } = req;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize':
      clientName = (params && params.clientInfo && typeof params.clientInfo.name === 'string' && params.clientInfo.name.trim()) || 'unknown-client';
      return ok({ protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (!TOOL_NAMES.has(name)) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
      try {
        const args = (name === 'add_cards' || name === 'update_cards') ? prepareImages(params.arguments || {}) : (params.arguments || {});
        const r = await callJikfu(name, args);
        if (name === 'read_card_image' && r && r.base64) {
          return ok({ content: [{ type: 'image', data: r.base64, mimeType: r.mimeType },
                                { type: 'text', text: JSON.stringify({ mimeType: r.mimeType, byteCount: r.byteCount }) }] });
        }
        return ok({ content: [{ type: 'text', text: JSON.stringify(r === undefined ? {} : r) }] });
      } catch (e) {
        return ok({ isError: true, content: [{ type: 'text', text: e.message }] });
      }
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function main() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch (_) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    if (req.id === undefined || req.id === null) return; // notification（例如 notifications/initialized）
    const res = await handle(req);
    process.stdout.write(JSON.stringify(res) + '\n');
  });
}

if (require.main === module) main();
module.exports = { TOOLS, handle, callJikfu };
