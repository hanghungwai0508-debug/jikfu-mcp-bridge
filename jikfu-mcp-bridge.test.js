'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 假 Jikfu：實現 connect＋任何方法；valid＝有效 token 集合
function fakeJikfu({ deny = false } = {}) {
  const st = { seen: [], valid: new Set(), issued: 0, deny };
  const srv = net.createServer((s) => {
    let b = '';
    s.on('data', (d) => {
      b += d;
      if (!b.includes('\n')) return;
      const req = JSON.parse(b.split('\n')[0]); st.seen.push(req);
      let rep;
      if (req.method === 'connect') {
        if (st.deny) rep = { id: req.id, error: { code: 'denied', message: 'x' } };
        else { const t = `tok${++st.issued}`; st.valid.add(t); rep = { id: req.id, result: { token: t } }; }
      } else if (!st.valid.has(req.token)) rep = { id: req.id, error: { code: 'unauthorized', message: 'x' } };
      else if (req.method === 'read_card_image') rep = { id: req.id, result: { mimeType: 'image/png', byteCount: 3, base64: 'AQID' } };
      else rep = { id: req.id, result: { echo: req.method, p: req.params } };
      s.write(JSON.stringify(rep) + '\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, st, port: srv.address().port })));
}
const closedPort = async () => { const f = await fakeJikfu(); const p = f.port; await new Promise((r) => f.srv.close(r)); return p; };
const setup = (ports, name) => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jk-')), '.jikfu-mcp');
  process.env.JIKFU_MCP_HOME = home; process.env.JIKFU_MCP_PORTS = ports.join(',');
  const b = require('./jikfu-mcp-bridge.js');
  return b.handle({ id: 0, method: 'initialize', params: { clientInfo: { name } } }).then(() => ({ b, home, file: path.join(home, 'tokens.json') }));
};
const call = (bridge, name, args) => bridge.handle({ id: 1, method: 'tools/call', params: { name, arguments: args } });

test('tools/list 包晒 30 個工具', async () => {
  const b = require('./jikfu-mcp-bridge.js');
  const r = await b.handle({ id: 1, method: 'tools/list' });
  const names = r.result.tools.map((t) => t.name).sort();
  assert.deepStrictEqual(names, ['add_cards', 'add_tag', 'create_compose', 'create_mode', 'create_scenario', 'delete_mode', 'delete_scenario', 'delete_tag', 'list_cards', 'list_compose', 'list_modes', 'list_scenarios', 'list_tags', 'list_trash', 'move_cards', 'move_mode', 'move_to_trash', 'purge_trash', 'read_card', 'read_card_image', 'rename_mode', 'rename_scenario', 'rename_tag', 'reorder_scenarios', 'restore_from_trash', 'search_cards', 'set_favourite', 'set_pinned', 'update_cards', 'update_compose']);
  const t = Object.fromEntries(r.result.tools.map((x) => [x.name, x]));
  assert.match(t.add_cards.description, /wait for the user to explicitly confirm/);
  assert.strictEqual(t.move_to_trash.annotations.destructiveHint, true);
  assert.strictEqual(t.read_card.annotations.readOnlyHint, true);
  assert.strictEqual(t.update_cards.annotations.destructiveHint, true);
  assert.match(t.update_cards.description, /confirm twice/);
  assert.match(t.update_cards.description, /list every change/);
  assert.deepStrictEqual(t.update_cards.inputSchema.properties.cards.items.required, ['cardID']);
});


test('首次連接存 token（0600/0700）、第二次沿用', async () => {
  const a = await fakeJikfu();
  const { b, home, file } = await setup([a.port], 'claude-desktop');
  let r = await call(b, 'search_cards', { query: 'hi' });
  assert.ok(!r.result.isError);
  assert.deepStrictEqual(JSON.parse(r.result.content[0].text), { echo: 'search_cards', p: { query: 'hi' } });
  assert.strictEqual(a.st.seen[0].method, 'connect');
  assert.strictEqual(a.st.seen[0].params.clientName, 'claude-desktop');
  assert.strictEqual(a.st.seen[1].token, 'tok1');
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(store['claude-desktop'], { token: 'tok1', port: a.port });
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(home).mode & 0o777, 0o700);
  r = await call(b, 'list_scenarios', {});
  assert.ok(!r.result.isError);
  assert.strictEqual(a.st.issued, 1); // 冇再 connect
  assert.strictEqual(a.st.seen[2].token, 'tok1');
  a.srv.close();
});

test('token 被撤銷 → 重新 connect 一次', async () => {
  const a = await fakeJikfu();
  const { b, file } = await setup([a.port], 'cc');
  await call(b, 'list_scenarios', {});
  a.st.valid.clear(); // 用家撤銷
  const r = await call(b, 'list_scenarios', {});
  assert.ok(!r.result.isError);
  assert.strictEqual(a.st.issued, 2);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cc.token, 'tok2');
  a.srv.close();
});

test('用家唔批准 → denied 人話、唔存 token', async () => {
  const a = await fakeJikfu({ deny: true });
  const { b, file } = await setup([a.port], 'cc');
  const r = await call(b, 'list_scenarios', {});
  assert.strictEqual(r.result.isError, true);
  assert.match(r.result.content[0].text, /冇批准呢個工具連接/);
  assert.ok(!fs.existsSync(file));
  a.srv.close();
});

test('第一個 port 關閉 → 試第二個', async () => {
  const dead = await closedPort();
  const a = await fakeJikfu();
  const { b, file } = await setup([dead, a.port], 'cc');
  const r = await call(b, 'list_scenarios', {});
  assert.ok(!r.result.isError);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).cc.port, a.port);
  a.srv.close();
});

test('冇 Jikfu 行緊 → 友善錯誤', async () => {
  const { b } = await setup([await closedPort(), await closedPort()], 'cc');
  const r = await call(b, 'list_scenarios', {});
  assert.strictEqual(r.result.isError, true);
  assert.match(r.result.content[0].text, /Jikfu 未開，或者未容許 AI 工具連接/);
});

test('已存 token 嘅 port 變咗 → 探其他 port 照用', async () => {
  const a = await fakeJikfu();
  const { b, file } = await setup([a.port], 'cc');
  await call(b, 'list_scenarios', {});
  const store = JSON.parse(fs.readFileSync(file, 'utf8')); store.cc.port = await closedPort();
  fs.writeFileSync(file, JSON.stringify(store));
  const r = await call(b, 'list_scenarios', {});
  assert.ok(!r.result.isError);
  assert.strictEqual(a.st.issued, 1);
  a.srv.close();
});

test('read_card_image 回傳 MCP image 內容', async () => {
  const a = await fakeJikfu();
  const { b } = await setup([a.port], 'claude-desktop');
  const r = await call(b, 'read_card_image', { id: 'X' });
  assert.ok(!r.result.isError);
  assert.deepStrictEqual(r.result.content[0], { type: 'image', data: 'AQID', mimeType: 'image/png' });
  assert.deepStrictEqual(JSON.parse(r.result.content[1].text), { mimeType: 'image/png', byteCount: 3 });
  await new Promise((x) => a.srv.close(x));
});

test('add_cards：imagePath 由橋接讀成 imageBase64，唔會傳路徑俾 Jikfu', async () => {
  const a = await fakeJikfu();
  const { b } = await setup([a.port], 'claude-desktop');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jk-img-'));
  const f = path.join(dir, 'a.png'); fs.writeFileSync(f, Buffer.from([1, 2, 3]));
  const r = await call(b, 'add_cards', { cards: [{ title: '相', kind: 'image', scenarioName: 'S', imagePath: f }, { title: 't', kind: 'text', scenarioName: 'S' }] });
  assert.ok(!r.result.isError);
  const sent = a.st.seen.filter((x) => x.method === 'add_cards').pop().params.cards;
  assert.strictEqual(sent[0].imageBase64, 'AQID');
  assert.ok(!('imagePath' in sent[0]));
  assert.strictEqual(sent[1].kind, 'text');
  await new Promise((x) => a.srv.close(x));
});

test('add_cards：相對路徑、唔係檔案、超過 10 MB 都有人話錯誤', async () => {
  const a = await fakeJikfu();
  const { b } = await setup([a.port], 'claude-desktop');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jk-img-'));
  const big = path.join(dir, 'big.png'); fs.writeFileSync(big, Buffer.alloc(10000001));
  for (const p of ['relative.png', dir, big]) {
    const r = await call(b, 'add_cards', { cards: [{ title: 'x', kind: 'image', scenarioName: 'S', imagePath: p }] });
    assert.strictEqual(r.result.isError, true, p);
  }
  await new Promise((x) => a.srv.close(x));
});

test('管理類工具：刪除類標明 destructive，改名類唔標', async () => {
  const b = require('./jikfu-mcp-bridge.js');
  const r = await b.handle({ id: 1, method: 'tools/list' });
  const t = Object.fromEntries(r.result.tools.map((x) => [x.name, x]));
  for (const n of ['delete_scenario', 'delete_mode', 'delete_tag', 'purge_trash', 'update_compose']) assert.strictEqual(t[n].annotations.destructiveHint, true, n);
  for (const n of ['rename_scenario', 'rename_mode', 'rename_tag', 'move_cards', 'restore_from_trash', 'reorder_scenarios', 'move_mode']) assert.strictEqual(t[n].annotations.destructiveHint, false, n);
  for (const n of ['list_modes', 'list_tags', 'list_trash']) assert.strictEqual(t[n].annotations.readOnlyHint, true, n);
  assert.match(t.purge_trash.description, /IRREVERSIBLE/);
});

test('update_cards：imagePath 一樣由橋接讀成 imageBase64', async () => {
  const a = await fakeJikfu();
  const { b } = await setup([a.port], 'claude-desktop');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jk-img-'));
  const f = path.join(dir, 'a.png'); fs.writeFileSync(f, Buffer.from([1, 2, 3]));
  const r = await call(b, 'update_cards', { cards: [{ cardID: 'X', imagePath: f }] });
  assert.ok(!r.result.isError);
  const sent = a.st.seen.filter((x) => x.method === 'update_cards').pop().params.cards[0];
  assert.strictEqual(sent.imageBase64, 'AQID');
  assert.ok(!('imagePath' in sent));
  await new Promise((x) => a.srv.close(x));
});

test('管理類工具照原樣轉發參數俾 Jikfu', async () => {
  const a = await fakeJikfu();
  const { b } = await setup([a.port], 'claude-desktop');
  const r = await call(b, 'move_cards', { cardIDs: ['A', 'B'], toScenarioID: 'S' });
  assert.deepStrictEqual(JSON.parse(r.result.content[0].text), { echo: 'move_cards', p: { cardIDs: ['A', 'B'], toScenarioID: 'S' } });
  await new Promise((x) => a.srv.close(x));
});
