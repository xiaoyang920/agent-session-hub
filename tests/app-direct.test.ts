import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { SessionHubRegistry } from '../src/core/registry';
import { AppDirect, parseModels } from '../src/core/app-direct';
import { component, readDelivery, ttl } from '../src/core/app-sidecar';
import type { AppDelivery } from '../src/shared/types';

const line = (row: object) => JSON.stringify(row) + '\n';
const cxRow = (role: string, text: string, phase?: string) => line({type: 'response_item',
  payload: { type: 'message', role, content: [{ text }], phase }});
const agRow = (type: string, content: string) => line({ type, content });
const cxId = randomUUID(), agId = randomUUID();
function registry(home: string) {
  const reg = new SessionHubRegistry(home, async () => { throw Error('unexpected CLI'); });
  Object.assign(reg.getAdapter('antigravity')!, {
    loadSummariesDb: () => new Map([[agId, { workspace_uris: JSON.stringify([home]) }]]),
  });
  return reg;
}
function setup(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-direct-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const reg = registry(home);
  const cx = path.join(reg.paths.codexSessionsDir, cxId + '.jsonl');
  const ag = path.join(reg.paths.antigravityBrainDir, agId, '.system_generated/logs/transcript.jsonl');
  for (const f of [cx, ag]) fs.mkdirSync(path.dirname(f), {recursive:true});
  fs.writeFileSync(cx, line({type:'session_meta', payload:{id:cxId,cwd:home}}) +
    cxRow('user', '继续') + cxRow('assistant', '旧回答'));
  fs.writeFileSync(ag, agRow('USER_INPUT','旧问题') + agRow('PLANNER_RESPONSE','旧回复'));
  reg.refreshIndex();
  const c = reg.getSession('codex:' + cxId)!;
  const a = reg.getSession('antigravity:' + agId)!;
  const uid = reg.chats.create(home, a).uid;
  const [pair] = reg.bridge.connect(c,a,uid);
  const link = reg.bridge.directLink(uid, pair.id, 'codex');
  return { home, reg, chats: reg.chats, uid, cx, ag, link, direct: new AppDirect(reg.paths) };
}

test('App 直连只发到选定原会话，程序重启后只核对新增记录，进度和对端回复不能误报成功', async t => {
  const { home, reg, chats, uid, cx, ag, link } = setup(t);
  const deliveries: AppDelivery[] = [];
  const start = chats.sendDirect(link, 'codex', '继续', 0, async d => {
    deliveries.push(d);
    assert.equal(registry(home).chats.activeDirect(uid)?.id, d.id);
    return 'accepted';
  });
  assert.equal(start.direct?.state, 'sending');
  assert.equal(deliveries[0].target, cxId);
  assert.equal(deliveries[0].prompt, '继续');
  assert.throws(() => chats.sendDirect(link, 'antigravity', '继续', 0, async () => 'accepted'), /任务/);
  assert.throws(() => chats.send(uid, 'codex', '继续', 0), /任务/);
  assert.throws(() => chats.prepareDesktop(uid,'codex','继续'), /当前任务/);
  assert.throws(() => reg.bridge.directLink(uid, 'old', 'codex'), /配对/);
  await wait(5);
  const open = registry(home).chats;
  fs.appendFileSync(ag, agRow('USER_INPUT','继续') + agRow('PLANNER_RESPONSE','对端回复'));
  assert.equal(open.sync(uid, 0).direct?.state, 'queued');
  fs.appendFileSync(cx, cxRow('user','继续') + cxRow('assistant','正在做','commentary'));
  assert.equal(open.sync(uid, 0).direct?.state, 'seen');
  fs.appendFileSync(cx, cxRow('assistant','已完成','final_answer'));
  const done = open.sync(uid, start.shared.count);
  assert.equal(done.direct, undefined);
  assert.deepEqual(done.messages.map(m=>m.text), ['继续','对端回复','继续','正在做','已完成']);
  assert.deepEqual(done.shared.bindings,{});
  assert.equal(open.sync(uid, done.shared.count).messages.length,0);
  assert.equal(deliveries.length,1);
});

test('停止等待不取消原生执行，晚到回复继续同步，过期或撤销配对的任务不能投递', async t => {
  const { reg, chats, uid, ag, link } = setup(t);
  const hub = reg.paths.hubDataDir;
  const d = chats.sendDirect(link,'antigravity','检查',0,async ()=>'unknown').direct!;
  assert.equal(readDelivery(hub,link.id,d.id).target,agId);
  const file = path.join(hub,'threads',uid.slice(7),'thread.json');
  const data = JSON.parse(fs.readFileSync(file,'utf8'));
  data.direct.created -= ttl + 1;
  fs.writeFileSync(file,JSON.stringify(data));
  assert.throws(() => readDelivery(hub,link.id,d.id));
  await wait(5);
  assert.equal(chats.sync(uid,0).direct?.state,'unknown');
  chats.dismissDirect(uid,d.id);
  assert.equal(chats.sync(uid,0).failure?.request,'检查');
  fs.appendFileSync(ag,agRow('USER_INPUT','检查')+agRow('PLANNER_RESPONSE','晚到'));
  assert.equal(chats.sync(uid,0).messages.at(-1)?.text,'晚到');
  const next=chats.sendDirect(link,'antigravity','第二轮',0,async ()=>'accepted').direct!;
  reg.bridge.disconnect(link.id);
  assert.throws(()=>readDelivery(hub,link.id,next.id));
  assert.equal(chats.sync(uid,0).direct,undefined);
});

test('组件离线不回退到 CLI，日志改写或目标 ID 不符时拒绝发送', async t => {
  const { chats, uid, cx, link, direct } = setup(t);
  const d=chats.sendDirect(link,'antigravity','保留输入',0,direct.dispatch);
  await wait(5);
  const failed=chats.sync(uid,0);
  assert.ok(d.direct);
  assert.equal(failed.failure?.request,'保留输入');
  assert.equal(failed.direct,undefined);
  let calls = 0;
  const dispatch = async () => { calls++; return 'accepted' as const; };
  assert.throws(()=>chats.sendDirect({...link,codex:{...link.codex,id:randomUUID()}},'codex','不应发送',0,dispatch));
  fs.writeFileSync(cx,fs.readFileSync(cx,'utf8').replace('旧回答','改写了'));
  assert.throws(()=>chats.sendDirect(link,'codex','不应发送',0,dispatch),/暂停/);
  assert.equal(calls,0);
});

test('模型列表只取合法 ID 和名称，忽略工具状态行和重复项', () => {
  assert.deepEqual(parseModels([
    'Fetching available models...', 'gemini-4-neon-high\tGemini Neon (High)',
    'bad id\tname', '--help\tname', 'empty\t', 'gemini-4-neon-high\tGemini Neon (High)',
    'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  ].join('\r\n')), [
    { id:'gemini-4-neon-high', label:'Gemini Neon (High)' },
    { id:'claude-sonnet-5-5-low', label:'Claude Sonnet 5.5 (Low)' },
  ]);
});

test('拒绝向 Codex 或旧组件发送指定模型，非法 ID 不保存也不投递', async t => {
  const { chats, uid, link, direct, reg } = setup(t);
  const inbox = path.join(reg.paths.hubDataDir,'bridge/direct');
  fs.mkdirSync(inbox, { recursive:true });
  fs.writeFileSync(path.join(inbox,'online'),String(process.pid));
  assert.ok(direct.status().online);
  assert.equal(direct.status().modelSelection,false);
  const dispatch = async () => 'accepted' as const;
  assert.throws(() => chats.sendDirect(link,'codex','测试',0,dispatch,'pro'),/Codex/);
  for (const id of ['', '--model=pro', 'a b', 'a\n', 'x'.repeat(129), 123 as unknown as string])
    assert.throws(() => chats.sendDirect(link,'antigravity','测试',0,dispatch,id),/模型/);
  assert.equal(chats.activeDirect(uid),undefined);
  const d=chats.sendDirect(link,'antigravity','测试',0,dispatch,'pro').direct!;
  assert.equal(await direct.dispatch(d),'rejected');
  assert.deepEqual(fs.readdirSync(inbox),['online']);
  const file=path.join(reg.paths.hubDataDir,'threads',uid.slice(7),'thread.json');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  data.direct.model='--help';
  fs.writeFileSync(file,JSON.stringify(data));
  assert.throws(()=>readDelivery(reg.paths.hubDataDir,link.id,d.id));
});

test('升级直连脚本保留已有组件配置', t => {
  const { home, direct } = setup(t);
  const folder=path.join(home,'.gemini/config/sidecars',component);
  direct.install();
  const file=path.join(folder,'sidecar.json');
  const custom={ ...JSON.parse(fs.readFileSync(file,'utf8')), projectId: randomUUID() };
  fs.writeFileSync(file, JSON.stringify(custom));
  fs.writeFileSync(path.join(folder,'hub-direct.cjs'),'old');
  direct.install();
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),custom);
  assert.match(fs.readFileSync(path.join(folder,'hub-direct.cjs'),'utf8'),/--model=/);
});

test('安装的 Sidecar 调用 agentapi --as-user，模型参数与原文和约束分别传递', {skip:process.platform==='win32'}, async t => {
  const { home, chats, uid, ag, link, direct } = setup(t);
  const folder=path.join(home,'.gemini/config/sidecars',component);
  const capture=path.join(home,'args.jsonl');
  direct.install();
  const config=JSON.parse(fs.readFileSync(path.join(folder,'sidecar.json'),'utf8'));
  fs.writeFileSync(path.join(home,'agentapi'),[
    '#!/usr/bin/env node',
    "require('fs').appendFileSync('"+capture+"',JSON.stringify(process.argv.slice(2))+'\\n')",
    "console.log(JSON.stringify({response:{}}))",
  ].join('\n'),{mode:0o700});
  const child=spawn(config.command,config.args,{cwd:folder,env:{HOME:home,PATH:home+':'+path.dirname(config.command)+':/usr/bin'}});
  t.after(()=>{child.kill()});
  for(let i=0;i<40&&!direct.status().online;i++) await wait(50);
  assert.ok(direct.status().online);
  assert.ok(direct.status().modelSelection);
  chats.saveConstraints(uid,'保持兼容');
  const prompt='固定约束\n保持兼容\n\n本轮请求\n请检查 "$HOME"\n第二行';
  chats.sendDirect(link,'antigravity','请检查 "$HOME"\n第二行',0,direct.dispatch);
  for(let i=0;i<60&&chats.activeDirect(uid)?.state==='sending';i++) await wait(50);
  assert.equal(chats.activeDirect(uid)?.state,'queued');
  assert.deepEqual(JSON.parse(fs.readFileSync(capture,'utf8')),['send-message','--as-user',agId,prompt]);
  fs.appendFileSync(ag,agRow('USER_INPUT','<USER_REQUEST>'+prompt+'</USER_REQUEST>')+agRow('PLANNER_RESPONSE','完成'));
  const update=chats.sync(uid,0);
  assert.equal(update.direct,undefined);
  assert.deepEqual(update.messages.slice(-2).map(m=>m.text),[prompt,'完成']);
  const model='gemini-4-neon-high';
  const ticket=chats.sendDirect(link,'antigravity','换个模型',0,direct.dispatch,model).direct!;
  assert.equal(registry(home).chats.activeDirect(uid)?.model,model);
  for(let i=0;i<60&&chats.activeDirect(uid)?.state==='sending';i++) await wait(50);
  assert.equal(chats.activeDirect(uid)?.state,'queued');
  assert.deepEqual(JSON.parse(fs.readFileSync(capture,'utf8').trim().split('\n')[1]),
    ['send-message','--as-user','--model='+model,agId,'固定约束\n保持兼容\n\n本轮请求\n换个模型']);
  fs.appendFileSync(ag,agRow('USER_INPUT',ticket.prompt)+line({type:'PLANNER_RESPONSE',content:'完成',model:'actual-model'}));
  const reply=chats.sync(uid,0);
  assert.equal(reply.direct,undefined);
  assert.equal(reply.messages.at(-1)?.model,'actual-model');
});

test('Codex 入队传入原 ID 和单个多行参数，不启动 exec 或新会话', {skip:process.platform==='win32'}, async t => {
  const { home, chats, uid, reg, link } = setup(t);
  const fake = path.join(home, 'mock-codex');
  const capture = path.join(home, 'argv.json');
  fs.writeFileSync(fake, '#!/usr/bin/env node\n' +
    'require("fs").writeFileSync(' + JSON.stringify(capture) + ',JSON.stringify(process.argv.slice(2)))', {mode:0o700});
  const transport = new AppDirect(reg.paths, () => fake);
  const prompt = '--help\n$(echo ignored)';
  chats.sendDirect(link,'codex',prompt,0,transport.dispatch);
  for(let i=0;i<60&&chats.activeDirect(uid)?.state==='sending';i++) await wait(50);
  assert.equal(chats.activeDirect(uid)?.state,'queued');
  assert.deepEqual(JSON.parse(fs.readFileSync(capture,'utf8')),['queue','--thread',cxId,'--message='+prompt]);
});
