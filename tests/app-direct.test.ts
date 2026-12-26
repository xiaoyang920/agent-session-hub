import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { SessionHubRegistry } from '../src/core/registry';
import { AppDirect, parseModels } from '../src/core/app-direct';
import { liveExpired, liveState } from '../src/shared/live-progress';
import { component, readDelivery, ttl } from '../src/core/app-sidecar';
import { chatArgs } from '../src/core/chat-runner';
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
  const bridge = path.join(reg.paths.hubDataDir, 'bridge');
  function hook(to: 'codex' | 'antigravity') {
    const input = to === 'codex' ? {hook_event_name:'UserPromptSubmit', session_id:cxId, cwd:home, transcript_path:cx} :
      {hookEventName:'PreInvocation', conversationId:agId, workspacePaths:[home], transcriptPath:ag, invocationNum:0};
    return execFileSync(process.execPath,[path.join(bridge,'native-hook.js')],{input:JSON.stringify(input),encoding:'utf8'});
  }
  return { home, reg, chats: reg.chats, uid, cx, ag, link, direct: new AppDirect(reg.paths), bridge, hook };
}

const accept = async () => 'accepted' as const;
const event = (type: string, data: object) => line({ type:'event_msg', payload:{type,...data} });

test('额度耗尽后跨 App 接力，重启保留且钩子只传一次', async t => {
  const { home, chats, uid, cx, ag, link, hook } = setup(t);
  execFileSync('git',['init','-q'],{cwd:home});
  fs.writeFileSync(path.join(home,'pending.txt'),'work');
  const turn_id=randomUUID();
  chats.sendDirect(link,'codex','补齐登录测试',0,accept);
  fs.appendFileSync(cx,event('task_started',{turn_id})+cxRow('user','补齐登录测试')+
    cxRow('assistant','已定位问题 token=SECRET','commentary')+
    line({type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',input:'*** Update File: src/login.ts\n+RAW_PATCH'}})+
    line({type:'response_item',payload:{type:'function_call',call_id:'1',name:'exec_command',arguments:'{"cmd":"npm test"}'}})+
    line({type:'response_item',payload:{type:'function_call_output',call_id:'1',output:'RAW_OUTPUT quota exceeded, exit code: 1'}})+
    event('task_complete',{turn_id:randomUUID(),error:'quota exceeded'}));
  assert.equal(chats.sync(uid,0).direct?.state,'seen');
  fs.appendFileSync(cx,event('task_complete',{turn_id,last_agent_message:null,error:{codex_error_info:'usage_limit_exceeded'}}));
  const interrupted=chats.sync(uid,0);
  assert.equal(interrupted.direct,undefined);
  assert.match(interrupted.failure!.error,/额度/);
  for(let i=0;i<40&&!chats.sync(uid,0).checkpoint?.git;i++) await wait(25);
  const reopened=registry(home).chats;
  const ticket=reopened.sendDirect(link,'antigravity','继续',0,accept).direct!;
  assert.equal(ticket.prompt,'继续');
  const text=JSON.parse(hook('antigravity')).injectSteps[0].systemMessage.systemMessage;
  for(const token of ['补齐登录测试','已定位问题','额度','src/login.ts','npm test','退出码 1','pending.txt']) assert.ok(text.includes(token),text);
  assert.equal(text.split('补齐登录测试').length,2);
  assert.doesNotMatch(text,/SECRET|RAW_PATCH|RAW_OUTPUT/);
  assert.deepEqual(JSON.parse(hook('antigravity')),{});
  fs.appendFileSync(ag,agRow('USER_INPUT','继续')+agRow('PLANNER_RESPONSE','已完成'));
  assert.equal(reopened.sync(uid,0).checkpoint,undefined);
});

test('Antigravity 中断后交给 Codex，忽略工具错误和内部推理', t => {
  const { chats,uid,cx,ag,link,hook }=setup(t);
  chats.sendDirect(link,'antigravity','修改表单',0,accept);
  fs.appendFileSync(ag,agRow('USER_INPUT','修改表单')+line({type:'PLANNER_RESPONSE',content:'正在改表单',thinking:'PRIVATE',
    tool_calls:[{name:'replace_file_content',args:{TargetFile:'form.ts'}},{name:'run_command',args:{CommandLine:'npm test'}}]})+
    agRow('GENERIC','updated')+line({type:'GENERIC',exit_code:2,content:'quota exceeded'})+
    line({type:'ERROR',retryable:true,content:'retrying'}));
  assert.equal(chats.sync(uid,0).direct?.state,'seen');
  fs.appendFileSync(ag,agRow('ERROR','quota exceeded'));
  assert.equal(chats.sync(uid,0).direct,undefined);
  chats.sendDirect(link,'codex','继续',0,accept);
  const text=JSON.parse(hook('codex')).hookSpecificOutput.additionalContext;
  assert.match(text,/修改表单[\s\S]*额度[\s\S]*正在改表单[\s\S]*form.ts[\s\S]*退出码 2/);
  assert.doesNotMatch(text,/PRIVATE/);
  fs.appendFileSync(cx,cxRow('user','继续')+cxRow('assistant','完成','final_answer'));
  assert.equal(chats.sync(uid,0).direct,undefined);
});

test('原生端无结束事件时可手动保留进度，晚到的最终回答清理断点', t => {
  const {chats,uid,cx,link}=setup(t);
  const ticket=chats.sendDirect(link,'codex','跑测试',0,accept).direct!;
  fs.appendFileSync(cx,cxRow('user','跑测试')+cxRow('assistant','执行了一半','commentary'));
  chats.dismissDirect(uid,ticket.id);
  assert.match(chats.sync(uid,0).checkpoint!.details,/执行了一半/);
  fs.appendFileSync(cx,cxRow('assistant','已完成','final_answer'));
  assert.equal(chats.sync(uid,0).checkpoint,undefined);
});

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
  fs.writeFileSync(path.join(home,'agentapi'),"#!/usr/bin/env node\nconsole.log(JSON.stringify({error:{code:'RESOURCE_EXHAUSTED'}}))");
  chats.sendDirect(link,'antigravity','请求被限额',0,direct.dispatch);
  for(let i=0;i<60&&chats.activeDirect(uid);i++) await wait(50);
  assert.equal(chats.sync(uid,0).checkpoint?.request,'请求被限额');
  assert.equal(chats.activeDirect(uid),undefined);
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

test('中断时只注入一份执行摘要，保留最新任务和读取线索，工具原文留在本机', t => {
  const { chats, uid, ag, link, hook } = setup(t);
  chats.sendDirect(link, 'antigravity', '排查接口', 0, accept);
  fs.appendFileSync(ag, agRow('USER_INPUT', '排查接口') +
    line({ type: 'PLANNER_RESPONSE', content: '找到异常', tool_calls: [
      { name: 'read_file', args: { Path: 'src/api.ts' } },
      { name: 'update_steps', args: { steps: '[{"title":"核对鉴权","status":"in_progress"}]' } },
      { name: 'run_command', args: { CommandLine: 'npm test' } },
    ] }) + agRow('GENERIC', 'RAW_SOURCE') + agRow('GENERIC', 'ok') +
    line({ type: 'GENERIC', exit_code: 1, content: 'RAW_OUTPUT' }) + agRow('ERROR', 'quota exceeded'));
  const point = chats.sync(uid, 0).checkpoint!;
  assert.match(point.details, /核对鉴权/);
  const text = JSON.parse(hook('codex')).hookSpecificOutput.additionalContext;
  for (const key of ['断点接力', '本机详情', 'src/api.ts', '找到异常', '核对鉴权', 'npm test', '退出码 1'])
    assert.equal(text.split(key).length, 2, text);
  assert.doesNotMatch(text, /RAW_SOURCE|RAW_OUTPUT|【执行摘要/);
  assert.deepEqual(JSON.parse(hook('codex')), {});
});

test('Codex 直连原位刷新公开执行事件、晚到的结果与停止状态', async t => {
  const { home, chats, uid, cx, link } = setup(t);
  const call = (payload: object) => line({type:'response_item', payload});
  const turn_id = randomUUID();
  chats.sendDirect(link,'codex','核对进度',0,accept);
  await wait(1);
  assert.deepEqual(chats.sync(uid,0).live, []);
  fs.appendFileSync(cx, event('task_started',{turn_id}) + cxRow('user','核对进度') +
    cxRow('assistant','开始检查','commentary'));
  const initial = chats.sync(uid,0);
  const offset = initial.shared.count;
  assert.equal(initial.direct?.state,'seen');
  assert.equal(initial.live?.[0].tools,0);
  const id = initial.messages.at(-1)!.id;

  fs.appendFileSync(cx,call({type:'custom_tool_call', name:'exec', call_id:'cmd', input:'npm test'}));
  const running = chats.sync(uid,offset);
  assert.equal(running.live?.[0].pending,1);
  assert.equal(running.messages.length,0);
  assert.equal(running.toolUpdates?.[0].id,id);
  assert.equal(running.toolUpdates?.[0].toolCalls?.[0].execution,'pending');
  assert.equal(chats.sync(uid,offset,running.shared.toolRevision).toolUpdates,undefined);
  fs.appendFileSync(cx,event('item_completed',{item:{type:'CommandExecution',id:'exec-A',parsed_cmd:[
    {type:'read',cmd:'cat a.ts'},{type:'search',cmd:'rg test'},{type:'unknown',cmd:'npm test'}
  ],exit_code:0}}) + event('item_completed',{item:{type:'FileChange',changes:{'src/a.ts':{}}}}));
  const activity = chats.sync(uid,offset,running.shared.toolRevision);
  assert.deepEqual(activity.toolUpdates?.[0].toolCalls?.[0].actions?.map(a=>a.kind),
    ['file_read','search','shell_run','file_write']);
  fs.appendFileSync(cx,call({type:'custom_tool_call_output',call_id:'cmd',output:'done'}) +
    cxRow('assistant','核对完成','final_answer') + event('task_complete',{turn_id,last_agent_message:'核对完成'}));
  const done = chats.sync(uid,offset,activity.shared.toolRevision);
  assert.equal(done.toolUpdates?.[0].toolCalls?.[0].execution,'completed');
  assert.deepEqual(done.live,[]);
  assert.equal(done.direct,undefined);
  assert.equal(done.messages.length,1);
  assert.equal(registry(home).chats.session(uid).messages.find(m=>m.id===id)?.toolCalls?.[0].resultPreview,'done');
});

test('Antigravity 直连仅追加结果时也更新，额度耗尽后清除运行状态', async t => {
  const { chats, uid, ag, link } = setup(t);
  chats.sendDirect(link,'antigravity','验证脚本',0,accept);
  fs.appendFileSync(ag,agRow('USER_INPUT','验证脚本') + line({type:'PLANNER_RESPONSE',content:'执行中',
    tool_calls:[{name:'run_command',args:{CommandLine:'npm test'}}]}));
  const initial = chats.sync(uid,0);
  assert.equal(initial.live?.[0].agent,'antigravity');
  assert.equal(initial.live?.[0].pending,1);
  fs.appendFileSync(ag,line({type:'GENERIC',exit_code:2}));
  const result = chats.sync(uid,initial.shared.count,initial.shared.toolRevision);
  assert.equal(result.live?.[0].pending,0);
  assert.equal(result.toolUpdates?.[0].toolCalls?.[0].execution,'failed');
  assert.equal(result.messages.length,0);
  fs.appendFileSync(ag,line({type:'ERROR',error:'quota exceeded'}));
  const stopped = chats.sync(uid,initial.shared.count,result.shared.toolRevision);
  assert.deepEqual(stopped.live,[]);
  assert.equal(stopped.direct,undefined);
  assert.ok(stopped.checkpoint);
});

test('原生窗口发起的任务会显示，归档式旧进度、结束事件和解除配对不留下运行状态', t => {
  const { chats, uid, cx, ag, link, reg } = setup(t);
  const step = (role: string, text: string) => line({ type:'response_item', timestamp:new Date().toISOString(),
    payload:{type:'message',role,phase:'commentary',content:[{text}]} });
  const turn_id = randomUUID();
  fs.appendFileSync(cx,event('task_started',{turn_id})+step('user','检查'));
  assert.deepEqual(chats.sync(uid,0).live,[]);
  fs.appendFileSync(cx,step('assistant','检查中'));
  assert.equal(chats.sync(uid,0).live?.[0].agent,'codex');
  fs.appendFileSync(cx,event('task_complete',{turn_id}));
  assert.deepEqual(chats.sync(uid,0).live,[]);
  const work = (created_at: string) => line({type:'USER_INPUT',content:'读取',created_at}) +
    line({type:'PLANNER_RESPONSE',content:'',created_at,tool_calls:[{name:'view_file',args:{Path:'a.ts'}}]});
  fs.appendFileSync(ag,work(new Date(Date.now()-360000).toISOString()));
  assert.deepEqual(chats.sync(uid,0).live,[]);
  fs.appendFileSync(ag,work(new Date().toISOString()));
  assert.equal(chats.sync(uid,0).live?.[0].agent,'antigravity');
  reg.bridge.disconnect(link.id);
  assert.deepEqual(chats.sync(uid,0).live,[]);
});

test('停止等待产生的旧提示在原会话继续对话后自动清除，也可手动关闭', async t => {
  const { chats, uid, ag, link } = setup(t);
  const d = chats.sendDirect(link, 'antigravity', '第一次提问', 0, accept).direct!;
  await wait(5);
  // First seen, then another user prompt arrives in the native app → state becomes unknown.
  fs.appendFileSync(ag, agRow('USER_INPUT', '第一次提问') + agRow('USER_INPUT', '原生补发'));
  assert.equal(chats.sync(uid, 0).direct?.state, 'unknown');
  chats.dismissDirect(uid, d.id);
  const stuck = chats.sync(uid, 0);
  assert.equal(stuck.direct, undefined);
  assert.equal(stuck.checkpoint, undefined);
  assert.match(stuck.failure?.error ?? '', /已停止等待/);
  // Subsequent native final reply automatically clears the stale warning.
  fs.appendFileSync(ag, agRow('PLANNER_RESPONSE', '已经继续回复'));
  assert.equal(chats.sync(uid, 0).failure, undefined);
  // Manual clearFailure dismisses a saved failure notice cleanly.
  const d2 = chats.sendDirect(link, 'antigravity', '第二次提问', 0, async () => 'rejected').direct!;
  await wait(5);
  assert.ok(d2);
  assert.ok(chats.sync(uid, 0).failure);
  chats.clearFailure(uid);
  assert.equal(chats.sync(uid, 0).failure, undefined);
});

test('图片附件落盘于会话目录、拒绝越权路径，并随直连与 Codex CLI 参数正确传递', async t => {
  const { chats, uid, link, home } = setup(t);
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6bQAAAAASUVORK5CYII=';
  const saved = chats.saveAttachment(uid, 'shot.png', tinyPng);
  assert.ok(fs.existsSync(saved.path));
  assert.equal(saved.mime, 'image/png');

  // Reject path outside this thread's attachments directory
  const outside = path.join(home, 'evil.png');
  fs.writeFileSync(outside, Buffer.from('x'));
  assert.throws(() => chats.sendDirect(link, 'antigravity', '看看', 0, accept, undefined, [outside]), /超出当前会话范围/);

  // Image-only send via App Direct succeeds and embeds attachment marker
  const d = chats.sendDirect(link, 'antigravity', '', 0, accept, undefined, [saved.path]).direct!;
  assert.match(d.prompt, /请查看附带图片/);
  assert.match(d.prompt, /\[Hub 图片附件\]/);
  assert.ok(d.prompt.includes(saved.path));

  // Codex CLI args attach -i natively for both exec and resume
  const execArgs = chatArgs('codex', '检查截图', undefined, [saved.path]);
  assert.deepEqual(execArgs.slice(-3), ['-i', saved.path, '-']);
  const resumeArgs = chatArgs('codex', '继续检查', 'thread-123', [saved.path]);
  assert.deepEqual(resumeArgs.slice(-5), ['resume', 'thread-123', '-i', saved.path, '-']);
});

test('Antigravity 权限提示区分字符串标记、已启动和最终返回，保留有用的命令预览', t => {
  const { chats, uid, ag, link } = setup(t);
  const since = Date.now() - 360_000;
  const created_at = new Date(since).toISOString();
  chats.sendDirect(link,'antigravity','检查项目',0,accept);
  fs.appendFileSync(ag,line({type:'USER_INPUT',content:'检查项目',created_at}) +
    line({type:'PLANNER_RESPONSE',created_at,tool_calls:[{name:'run_command',args:{
      BypassSandbox:'true',toolSummary:'检查项目脚本',CommandLine:'npm test --token secret_value\nnot-displayed',
    }},{name:'read_file',args:{Path:'src/index.ts'}}]}));
  const first = chats.sync(uid,0);
  const live = first.live![0];
  assert.equal(live.pending,2);
  assert.equal(live.wait?.title,'检查项目脚本');
  assert.equal(live.wait?.since,since);
  assert.match(live.wait!.command!,/npm test/);
  assert.doesNotMatch(JSON.stringify(live),/secret_value|not-displayed/);
  assert.equal(liveState(live,since+5999).attention,false);
  assert.equal(liveState(live,since+6000).label,'可能需要确认');
  assert.equal(liveState(live,Date.now()).detail?.kind,'permission');
  assert.equal(liveExpired(live,since+1800000),true);
  fs.appendFileSync(ag,line({type:'GENERIC',status:'RUNNING',created_at:new Date().toISOString()}));
  const running = chats.sync(uid,first.shared.count);
  assert.equal(running.live?.[0].wait?.kind,'command');
  assert.equal(liveState(running.live![0],Date.now()).attention,false);
  assert.equal(running.toolUpdates?.at(-1)?.toolCalls?.[0].execution,'running');
  fs.appendFileSync(ag,line({type:'GENERIC',status:'DONE'})+agRow('PLANNER_RESPONSE','结束'));
  assert.deepEqual(chats.sync(uid,0).live,[]);
});

test('仅展示待回答的原生提问，对端回答后卡片自动消失', t => {
  const { chats, uid, ag, link } = setup(t);
  chats.sendDirect(link,'antigravity','开始',0,accept);
  fs.appendFileSync(ag,agRow('USER_INPUT','开始')+line({type:'PLANNER_RESPONSE',tool_calls:[
    {name:'ask_question',id:'q',args:{Question:'选一个环境',Options:['本地',{label:'集成测试'}]}},
    {name:'run_command',id:'r',args:{CommandLine:'npm test',BypassSandbox:false}}
  ]}));
  const first = chats.sync(uid,0).live![0];
  assert.equal(liveState(first,Date.now()).label,'等待回答');
  assert.deepEqual(first.wait?.options,['本地','集成测试']);
  fs.appendFileSync(ag,line({type:'TOOL_RESPONSE',tool_call_id:'q',content:'本地'}));
  const next = chats.sync(uid,0).live![0];
  assert.equal(next.wait?.kind,'command');
  assert.equal(liveState(next,next.wait!.since+14999).detail,undefined);
  assert.equal(liveState(next,next.wait!.since+15000).detail?.command,'npm test');
  assert.equal(liveState(next,next.updated+90001).label,'等待新进度');
  fs.appendFileSync(ag,line({type:'TOOL_RESULT',tool_call_id:'r',exit_code:0}));
  assert.equal(chats.sync(uid,0).live![0].wait,undefined);
});

test('Codex 以工具的实际开始时间计时，不从脚本文字或历史命令推测审批', t => {
  const { chats, uid, cx, link } = setup(t);
  const since = Date.now();
  const call = (payload: object) => line({type:'response_item',timestamp:new Date(since).toISOString(),payload});
  chats.sendDirect(link,'codex','继续工作',0,accept);
  fs.appendFileSync(cx,cxRow('user','继续工作')+cxRow('assistant','执行中','commentary')+
    call({type:'custom_tool_call',call_id:'other',name:'exec',input:'// sandbox_permissions: "require_escalated"' }));
  assert.equal(chats.sync(uid,0).live![0].wait,undefined);
  fs.appendFileSync(cx,call({type:'function_call',call_id:'e',name:'exec_command',arguments:JSON.stringify({
    cmd:'npm run build',sandbox_permissions:'require_escalated',justification:'构建项目'
  })}));
  const first = chats.sync(uid,0).live![0];
  assert.equal(first.wait?.since,since);
  assert.equal(first.wait?.kind,'permission');
  assert.equal(first.wait?.title,'构建项目');
  fs.appendFileSync(cx,call({type:'function_call_output',call_id:'e',output:'done'}) +
    call({type:'function_call',call_id:'q',name:'request_user_input',arguments:JSON.stringify({
      questions:[{question:'保存吗？',options:[{label:'保存'},{label:'取消'}]}]
    })}));
  const question = chats.sync(uid,0).live![0];
  assert.equal(question.wait?.title,'保存吗？');
  assert.deepEqual(question.wait?.options,['保存','取消']);
  fs.appendFileSync(cx,event('turn_aborted',{}));
  assert.deepEqual(chats.sync(uid,0).live,[]);
});
