import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, mkdir, realpath, readdir, readFile, appendFile, copyFile, writeFile } from 'node:fs/promises'
import { Notebook, collect, hash, redact, prospect, indexFor, Archive, SearchIndex } from '../lib/core.js'
import { apply } from '../lib/index.js'
import { transcript,cases } from './recall-cases.mjs'

const user = (seq,text,kind='user')=>({type:'user/message',seq,time:100+seq,data:{source:{kind},content:[{type:'text',text}]}})
const reference = h=>`[${h.source}#${h.seq} · ${h.id}]`
async function fixture(t){
  const base=await realpath(await mkdtemp(join(tmpdir(),'notebook-unit-')))
  const work=join(base,'项目 A'),other=join(base,'项目 B'),home=join(base,'archive')
  await Promise.all([mkdir(work),mkdir(other)])
  const sessions=new Map(), history=new Map(), warnings=[]
  function add(id,cwd,events,extra={}){
    const header={id,cwd,createdAt:100,...extra}
    const session={id,header,seq:events.length,inheritedEventCount:0,readEvents:async(a,b)=>events.slice(a,b)}
    sessions.set(id,session)
    history.set(id,{session:header,inheritedEventCount:0,events})
    return session
  }
  const current=add('now',work,[])
  add('old',work,[user(0,'登录队列'),user(1,'intermittent deadlock in work_queue.ts'),user(2,'最终决定使用队列 B。')])
  add('foreign',other,[user(0,'不可跨项目访问')])
  const ctx={sessions,workingDirectory:{get:s=>s.header.cwd,host:()=>undefined},sessionQuery:{
    listSessions:async()=>[...history.values()].map(({session})=>({header:session})),
    readSession:async id=>history.get(id),
  }}
  function start(){const book=new Notebook(ctx,home,()=>warnings.push('fault'));t.after(()=>book.dispose());return book}
  const book=start()
  const ask=(method,p={},instance=book)=>instance.request(method,{sessionId:'now',...p},new AbortController().signal)
  async function importAll(instance=book){
    const {ticket,sources}=await ask('preview',{},instance)
    return ask('import',{ticket,selected:sources.map(s=>s.id)},instance)
  }
  return {ctx,work,home,other,current,add,history,book,start,ask,importAll,warnings,dir:join(home,'projects',hash(work))}
}

test('filters inherited events, compaction, synthetic messages, private reasoning and recall echoes',()=>{
  const events=[user(0,'inherited'),user(1,'fake','runtime-context'),user(2,'visible'),
    {...user(3,'summary'),surfaceOp:{op:'replace'}},
    {seq:4,type:'assistant/message',data:{message:{content:[{type:'thinking',text:'hidden'},{type:'text',text:'public'}]}}},
    {seq:5,type:'tool/call',data:{name:'memory_search',callId:'call'}},
    {seq:6,type:'tool/result',data:{message:{toolCallId:'call',content:[{type:'text',text:'echo'}]}}},
    {seq:7,type:'tool/result',data:{message:{toolCallId:'real',content:[{type:'text',text:'truncated'}]}}},
    {seq:8,type:'tool/call',data:{name:'notebook_recall',callId:'nb'}},
    {seq:9,type:'tool/result',data:{message:{toolCallId:'nb',content:[{type:'text',text:'do not reindex evidence'}]}}}]
  const rows=collect('project',{session:{id:'session'},inheritedEventCount:1,events})
  assert.deepEqual(rows.map(x=>x.text),['visible','public','truncated'])
  assert.equal(rows[2].incomplete,true)
})

test('secrets never appear in preview, archive, or search',async t=>{
  const {add,work,ask,importAll,dir}=await fixture(t)
  const secret='sampleSECRET123456'
  const raw=`API_KEY=${secret}\n密码：${secret}\nAuthorization: Bearer ${secret}\n--token ${secret}\n{"password":"${secret}"}\nhttps://user:${secret}@localhost/`
  assert.ok(!redact(raw).includes(secret))
  add('secrets',work,[user(0,raw)])
  assert.ok(!JSON.stringify(await ask('preview')).includes(secret))
  await importAll()
  for(const file of await readdir(dir))assert.ok(!(await readFile(join(dir,file),'utf8')).includes(secret))
  assert.deepEqual(await ask('search',{query:secret}),[])
})

test('manual approval binds session, project and content; no mixed workspace imports',async t=>{
  const {add,work,history,other,ask,ctx}=await fixture(t)
  add('moved',work,[user(0,'not safe'),{type:'workspace-root/change',seq:1,data:{cwd:other}}])
  const p=await ask('preview')
  assert.equal(p.sources.length,1);assert.equal(p.skipped,1)
  assert.equal((await ask('status')).count,0)
  const selection={ticket:p.ticket,selected:[p.sources[0].id]}
  await assert.rejects(ask('import',{...selection,sessionId:'foreign'}),/预览/)
  history.get('old').events.push(user(3,'after preview'))
  await assert.rejects(ask('import',selection),/新内容/)
  assert.equal((await ask('status')).count,0)
  ctx.workingDirectory.host=()=>({id:'non-local'})
  await assert.rejects(ask('preview'),/工作区/)
})

test('citations survive restart and deletion of the DSH original, never cross scope',async t=>{
  const {importAll,ask,history,book,start}=await fixture(t)
  await importAll();assert.equal((await importAll()).count,3)
  const [h]=await ask('search',{query:'偶发卡死'})
  assert.equal(h.seq,1)
  assert.match(h.excerpt,/deadlock/)
  await ask('pin',{source:h.source,anchor:h.id,enabled:true})
  history.delete('old');await book.dispose()
  const next=start()
  assert.equal((await ask('status',{},next)).pinned[0].id,h.id)
  const ref=reference(h)
  assert.equal((await ask('search',{query:ref},next))[0].id,h.id)
  assert.deepEqual((await ask('read',{source:h.source,anchor:h.id},next)).rows.map(r=>r.seq),[0,1,2])
  await assert.rejects(ask('search',{query:ref.replace('#1','#2')},next),/引用/)
  await assert.rejects(ask('search',{query:ref,source:'a'.repeat(24)},next),/选定来源/)
  await assert.rejects(ask('read',{sessionId:'foreign',source:h.source,anchor:h.id},next),/不可用/)
  await assert.rejects(ask('read',{source:'..\\..\\outside'},next),/编号/)
  assert.deepEqual(await ask('search',{query:'从未存在的海底电缆'},next),[])
})

test('opt-in only, new events survive disposal and workspace moves stop capture',async t=>{
  const {current,book,ask,home,other,start,warnings}=await fixture(t)
  book.observe(current,user(0,'before'))
  await book.drain()
  await assert.rejects(readdir(home),{code:'ENOENT'})
  await ask('capture',{enabled:true})
  book.observe(current,user(1,'after'))
  await book.drain()
  book.observe(current,{type:'workspace-root/change',seq:2,data:{cwd:other}})
  book.observe(current,user(3,'cross-root'))
  await assert.rejects(ask('status'),/变化/)
  await book.dispose()
  const next=start()
  assert.equal((await ask('status',{},next)).count,1)
  assert.deepEqual(await ask('search',{query:'cross-root'},next),[])
  next.observe(current,user(4,'last entry'))
  await next.dispose()
  assert.equal((await ask('status',{},start())).count,2)
  assert.equal(warnings.length,0)
})

test('an isolated source is excluded from search, preview and pins; purge is final',async t=>{
  const {importAll,ask,dir,start}=await fixture(t)
  const {sources:[{id:source}]}=await importAll()
  const [hit]=await ask('search',{query:'队列'})
  await ask('pin',{source,anchor:hit.id,enabled:true})
  await assert.rejects(ask('purge',{source,confirm:`清除 ${source}`}),/状态/)
  const hidden=await ask('hide',{source})
  assert.equal(hidden.pinned.length,0);assert.equal(hidden.count,0)
  assert.equal((await ask('preview')).sources.length,0)
  assert.deepEqual(await ask('search',{query:'队列'}),[])
  await assert.rejects(ask('search',{query:reference(hit)}),/引用/)
  await assert.rejects(ask('purge',{source}),/确认/)
  assert.equal((await ask('restore',{source})).count,3)
  await ask('hide',{source})
  await ask('purge',{source,confirm:`清除 ${source}`})
  assert.ok(!(await readdir(dir)).some(n=>n.includes('.jsonl')))
  assert.equal((await ask('preview',{},start())).sources.length,0)
})

test('long logs: match and reuse a line anchor across chunk boundaries',async t=>{
  const {ask,work,add,importAll}=await fixture(t)
  add('log',work,[user(0,'line\n'.repeat(2500)+'error: transport_loop.ts exited\nnext')])
  await importAll()
  const [hit]=await ask('search',{query:'transport_loop.ts'})
  assert.equal(hit.line,2501)
  const lineRef=reference(hit).replace(']',`:L${hit.line}]`)
  const [located]=await ask('search',{query:lineRef})
  assert.match(located.excerpt,/^error: transport_loop/)
  assert.equal(located.line,2501)
  await assert.rejects(ask('search',{query:lineRef.replace('L2501','L999999')}),/行号/)
})

test('integrity failure and backup failure never silently overwrite data',async t=>{
  const {dir,ask,importAll,start}=await fixture(t)
  const {sources:[{id:source}]}=await importAll()
  await ask('hide',{source})
  const file=join(dir,(await readdir(dir)).find(n=>n.endsWith('.jsonl')))
  const original=await readFile(file,'utf8')
  await writeFile(file+'.bak','bad backup',{flag:'wx'})
  await assert.rejects(ask('purge',{source,confirm:`清除 ${source}`}),/备份/)
  assert.equal(await readFile(file,'utf8'),original)
  await copyFile(file,file+'.saved')
  await appendFile(file,'tampered')
  await assert.rejects(ask('status',{},start()),/校验/)
})

test('second instance sees isolation and duplicate writers serialize',async t=>{
  const {importAll,start,ask}=await fixture(t)
  const other=start()
  await Promise.all([importAll(),importAll(other)])
  const view=await ask('status',{},other)
  assert.equal(view.count,3)
  await ask('hide',{source:view.sources[0].id})
  assert.deepEqual(await ask('search',{query:'队列'},other),[])
})

test('cold sessions are read without activation; leases are released even on a rejected scope',async t=>{
  const {ask,ctx,current,importAll}=await fixture(t)
  await importAll()
  let released=0
  const events=[]
  ctx.sessions.delete('now')
  ctx.sessionQuery.observeSession=async(id,options)=>{
    assert.equal(options.projectionMode,'none')
    assert.equal(id,'now')
    return {header:current.header,cursor:events.length-1,data:{readEvents:async()=>events},[Symbol.dispose](){released++}}
  }
  assert.equal((await ask('search',{query:'卡死'}))[0].seq,1)
  events.push({type:'workspace-root/change'})
  await assert.rejects(ask('status'),/工作区/)
  assert.equal(released,2)
  assert.equal(ctx.sessions.has('now'),false)
})

test('RPC rejects non-owner and registers one static read-only tool without prompt injection',async()=>{
  let handler,dispose
  const tools=[]
  apply({commands:{register(cmd){assert.equal(cmd.name,'notebook');assert.equal(cmd.recordInput,false)}},
    tools:{register(tool){tools.push(tool)}},effect(init){dispose=init()},on(){},connection:{rpc:{handle(_,h){handler=h}}}}, {dataRoot:tmpdir()})
  assert.deepEqual(tools.map(t=>t.name),['notebook_recall'])
  assert.deepEqual(Object.keys(tools[0].parameters.properties),['query'])
  const res=await handler('status',{sessionId:'now'},new AbortController().signal,{principal:{kind:'guest'}})
  assert.equal(res.ok,false);assert.match(res.error.message,/所有者/)
  assert.equal((await handler('share',{},new AbortController().signal,{principal:{kind:'guest'}})).ok,false)
  await dispose()
})

async function agentFixture(t,retrieval={}){
  const f=await fixture(t)
  const route={provider:'fixture',model:'local'}
  const agents=new Map()
  function agentFor(session){
    const agent={id:session.id,session,model:{current:()=>route}}
    session.requestHeader=()=>({config:route})
    agents.set(session.id,agent)
    return agent
  }
  const agent=agentFor(f.current)
  f.ctx.agents=agents
  f.ctx.llm={stream(){throw Error('Recall must never start a model request')}}
  let tool,dispose,preStep
  apply({...f.ctx,tools:{register(t){tool=t},get(){return tool}},commands:{register(){}},effect(init){dispose=init()},on(name,fn){if(name==='agent/pre-step')preStep=fn},connection:{rpc:{handle(){}}}}, {dataRoot:f.home,retrieval})
  const step=(changes={})=>{
    const messages=[{role:'user',source:{kind:'user'},content:[{type:'text',text:'回来了'}]}]
    return preStep({agent,modelSelection:route,signal:new AbortController().signal,messages,...changes},async()=>({kind:'enter',messages}))
  }
  t.after(dispose)
  const share=(source,params={})=>f.ask('share',{enabled:true,selected:[source.id],versions:[source.version],route,confirm:'授权主代理',...params})
  const recall=async(query,context={},extra={})=>JSON.parse(await tool.execute({query,...extra},{agent,signal:new AbortController().signal,toolStep:{},...context}))
  return {...f,route,share,agent,agentFor,recall,dispose,step}
}

for(const sample of cases)test(`retrieval regression: ${sample.name}`,async t=>{
  const {add,work,importAll,share,recall,ask}=await agentFixture(t,{maxExcerpts:6})
  add('sample',work,transcript(sample.items))
  const source=(await importAll()).sources.find(s=>s.title!== '登录队列')
  await share(source)
  const reply=await recall(sample.query)
  const evidence=reply.evidence??[]
  assert.equal(reply.status,sample.required.length?'evidence':'insufficient')
  for(const phrase of sample.required)assert.ok(evidence.some(e=>e.text.includes(phrase)),`${phrase} absent in ${evidence.map(e=>e.text)}`)
  assert.ok(evidence.length<=6)
  for(const item of evidence){
    const original=await recall(item.citation)
    assert.ok(original.evidence[0].text.includes(item.text))
  }
  if(sample.name==='counterevidence')assert.ok(evidence.length<=3)
  if(sample.name==='identifier')assert.equal(evidence.length,1)
  if(sample.name==='resume'){
    const slots=evidence.map(e=>e.slot)
    for(const slot of ['goal','verified','blocker','next','reported'])assert.ok(slots.includes(slot))
    assert.equal(evidence.find(e=>e.slot==='verified').role,'result')
    const local=await ask('ask',{selected:[source.id],query:'接着上次做'})
    assert.deepEqual(local.claims.map(c=>c.slot),slots)
  }
})

test('multiple active tasks are not merged, sent to a reader or saved as a conclusion',async t=>{
  const {work,add,importAll,ask,ctx,recall,share}=await agentFixture(t)
  add('A',work,transcript([['user','请修复登录队列。'],['result','编译成功。']]))
  add('B',work,transcript([['user','请优化数据导出。'],['result','回归测试失败。']]))
  const items=(await importAll()).sources.filter(s=>s.title.startsWith('请'))
  const selected=items.map(s=>s.id)
  await share(items[0],{selected,versions:items.map(s=>s.version)})
  const agent=await recall('@recent')
  assert.equal(agent.ambiguous,true);assert.deepEqual(agent.evidence.map(e=>e.slot),['candidate','candidate'])
  assert.doesNotMatch(JSON.stringify(agent),/编译成功|回归测试失败/)
  const {calls,route}=reader(ctx,()=>{throw Error('ambiguous tasks must not be submitted')})
  await ask('authorize',{enabled:true,route})
  const a=await ask('ask',{query:'接着上次做',selected,route})
  assert.equal(calls.length,0);assert.ok(!a.ticket);assert.equal(a.trace.ambiguous,true)
  const single=await ask('ask',{query:'@recent',selected:[items.find(s=>s.title.includes('队列')).id]})
  assert.deepEqual(single.claims.map(c=>c.slot),['goal','verified'])
  assert.doesNotMatch(JSON.stringify(single),/数据导出/)
})

test('resume keeps user constraints and never treats truncated, mixed or superseded test output as proof',async t=>{
  const {work,add,importAll,share,recall}=await agentFixture(t)
  add('build',work,transcript([['user','请优化构建过程。'],['user','请不要修改依赖。'],['assistant','已经完成。'],
    ['result','build succeeded'],['result','13 passed, 2 failed'],['result','14 passed, output truncated']]))
  await share((await importAll()).sources.find(s=>s.title.startsWith('请优化')))
  const r=await recall('接着上次做')
  assert.deepEqual(r.evidence.map(e=>e.slot),['goal','constraint','blocker','reported'])
  assert.match(r.evidence[2].text,/2 failed/)
  assert.doesNotMatch(JSON.stringify(r),/14 passed/)
})

test('choosing a task anchor within one session cannot bleed into another task or bypass revocation',async t=>{
  const {work,add,importAll,share,recall,ask}=await agentFixture(t)
  add('mixed',work,transcript([['user','请修复导出功能。'],['result','导出测试通过。'],
    ['user','请修复付款流程。'],['result','付款回归失败。']]))
  const source=(await importAll()).sources.find(s=>s.title.includes('导出'))
  await share(source)
  const candidates=await recall('@recent')
  assert.equal(candidates.ambiguous,true)
  const query='@recent '+candidates.evidence.find(e=>e.text.includes('导出')).citation
  const picked=await recall(query)
  assert.deepEqual(picked.evidence.map(e=>e.slot),['goal','verified'])
  assert.doesNotMatch(JSON.stringify(picked),/付款/)
  assert.equal((await recall(query.replace(':L1]',':L2]'))).status,'insufficient')
  await ask('share',{enabled:false})
  assert.equal((await recall(query)).status,'unavailable')
})

test('a large source cannot crowd out a second perspective or use an unselected source for ranking',async t=>{
  const {work,add,importAll,share,recall,ask}=await agentFixture(t)
  add('noisy',work,transcript(Array.from({length:90},(_,i)=>['assistant',`同步服务已启用。记录 ${100+i}`])))
  add('other',work,transcript([['user','同步服务尚未获批。']]))
  const sources=(await importAll()).sources.filter(s=>s.title.includes('同步服务'))
  await share(sources[0],{selected:sources.map(s=>s.id),versions:sources.map(s=>s.version)})
  const a=await recall('同步服务')
  assert.ok(a.evidence.some(h=>h.text.includes('尚未获批')))
  assert.ok(a.evidence.some(h=>h.text.includes('已启用')))
  await ask('addText',{title:'不可见',text:'同步服务失败。'.repeat(100)})
  assert.deepEqual(await recall('同步服务'),a)
})

test('notes grounded in the same visible passage are not counted as separate corroboration',async t=>{
  const {ask,ctx}=await fixture(t)
  const {id}=await ask('addText',{title:'验收',text:'登录功能已通过并发验收。'})
  let wording='登录功能通过测试。'
  const {route}=reader(ctx,()=>({claims:[{kind:'fact',text:wording,refs:[{n:1,quote:'登录功能已通过并发验收。'}]}]}))
  await ask('authorize',{route,enabled:true})
  const selected=[id]
  for(const query of ['登录验收情况？','登录完成了吗？']){
    const result=await ask('ask',{route,query,selected:[id]})
    const n=(await ask('saveNote',{ticket:result.ticket})).notes.find(n=>n.title===query)
    await ask('promote',{source:n.id,confirm:`晋升 ${n.id}`})
    selected.push(n.id);wording='登录验收通过。'
  }
  const local=await ask('ask',{query:'登录',selected})
  assert.equal(local.claims.length,2)
  assert.ok(local.claims.some(c=>c.refs[0].source===id))
  const notesOnly=await ask('ask',{query:'登录',selected:selected.slice(1)})
  assert.equal(notesOnly.claims.length,2)
  assert.doesNotMatch(JSON.stringify(notesOnly),/并发验收/)
})

test('all selected sources are searchable regardless of count, including a long query and a late hit',async t=>{
  const {work,add,share,importAll,ask,recall}=await agentFixture(t)
  for(let i=0;i<62;i++)add(`source-${i}`,work,[user(0,i===61?'Project AsterGlow priority is terminal 905.':`Archive ${i}`)])
  const {sources}=await importAll()
  const selected=sources.map(s=>s.id)
  assert.equal(selected.length,63)
  const query='I have a long question about the details of an earlier implementation. '.repeat(6)+'What is the priority of AsterGlow?'
  await share(sources[0],{selected,versions:sources.map(s=>s.version)})
  assert.match((await recall(query)).evidence[0].text,/905/)
  assert.match((await ask('ask',{query,selected})).claims[0].text,/905/)
  assert.match((await ask('search',{query}))[0].excerpt,/905/)
  const only=selected.filter(id=>id!==sources.find(s=>s.title.includes('AsterGlow')).id)
  assert.equal((await ask('ask',{selected:only,query:'AsterGlow'})).mode,'insufficient')
  await assert.rejects(ask('ask',{selected:[...only,only[0]],query}),/重复/)
})

test('tokenizer matches English inflections, irregulars and standalone Chinese content characters with surface highlights',()=>{
  const rows=collect('project',{session:{id:'tok'},inheritedEventCount:0,events:transcript([
    ['user','I recommended a great book about hobbies after I bought a new guitar.'],
    ['user','我家猫昨天偷吃了药。'],
  ])})
  const idx=new SearchIndex(rows)
  const titles=new Map([[rows[0].source,'笔记']])
  const en=idx.search('What books did I recommend for my hobby when buying guitars?',titles)
  assert.equal(en.length,1)
  assert.ok(en[0].matched.some(w=>/recommended|book|hobbies|bought/i.test(w)),JSON.stringify(en[0].matched))
  const zh=idx.search('那只猫有没有吃药？',titles)
  assert.equal(zh.length,1)
  assert.ok(zh[0].excerpt.includes('猫'))
})

test('verified snapshots reuse a search index, isolated subsets and append create different views',async t=>{
  const {home,work,importAll,history}=await fixture(t)
  const db=new Archive(home,work)
  const {sources:[source]}=await importAll()
  const view=()=>db.run(new AbortController().signal,async s=>db.reuse(await db.selected(s,[source.id])))
  const first=await view(),index=indexFor(first)
  assert.equal(indexFor(await view()),index)
  history.get('old').events.push(user(3,'AsterGlow'))
  await importAll()
  const updated=indexFor(await view())
  assert.notEqual(index,updated)
  assert.equal([...index.matches('AsterGlow')].length,0)
  assert.equal([...updated.matches('AsterGlow')].length,1)
})

test('prospective recall uses the original calendar, not import time or words in the new message',()=>{
  const when=(day,hour=10,minute=0,month=11)=>new Date(2026,month,day,hour,minute).getTime()
  const events=transcript([['assistant','三天后我给你写第二段。'],['user','明天下午三点半提醒我提交报告。'],
    ['user','如果明天有空提醒我唱歌。'],['result','明天提醒我删除文件。'],['user','下周一提醒我缴费。'],
    ['user','明天提醒我寄信。'],['user','取消寄信提醒。'],['user','2026-12-18 11:30 提醒我去开会。'],['user','提醒我两小时后检查部署。'],
    ['user','先给你看照片，其实上周五就搬完了。'],['user','它今天又踩键盘了，给我打了一串乱码。'],
    ['user','下个月3号要提交审计材料。'],['user','过两天我打算复查配置。']])
  const rows=collect('project',{session:{id:'dates'},inheritedEventCount:0,events:events.map(e=>({...e,time:when(10)}))})
  const scope=[{id:rows[0].source,title:'约定',rows}]
  const read=(t)=>prospect(scope,t).segments.map(s=>s.text)
  assert.deepEqual(read(when(10,11,59)),[])
  assert.deepEqual(read(when(10,12)),['提醒我两小时后检查部署。'])
  assert.deepEqual(read(when(11,15,29)),[])
  assert.deepEqual(read(when(11,15,30)),['明天下午三点半提醒我提交报告。'])
  assert.deepEqual(read(when(12)),['过两天我打算复查配置。'])
  assert.deepEqual(read(when(13)),['三天后我给你写第二段。'])
  assert.deepEqual(read(when(14)),['下周一提醒我缴费。'])
  assert.deepEqual(read(when(18,11,29)),[])
  assert.deepEqual(read(when(18,11,30)),['2026-12-18 11:30 提醒我去开会。'])
  assert.deepEqual(read(new Date(2027,0,3,10,0).getTime()),['下个月3号要提交审计材料。'])
})

test('opt-in due hints contain no source text, are scoped, once per session, and can be resolved and restored',async t=>{
  const {work,add,share,importAll,ask,recall,step,agentFor,route,start}=await agentFixture(t)
  const yesterday=new Date();yesterday.setDate(yesterday.getDate()-1)
  add('past',work,[{...user(0,'明天提醒我校对星图。'),time:+yesterday}])
  add('other-due',work,[{...user(0,'明天提醒我发布私密文档。'),time:+yesterday}])
  const source=(await importAll()).sources.find(s=>s.title.includes('星图'))
  await share(source)
  assert.equal((await step()).messages.length,1)
  await share(source,{reminders:true})
  assert.equal((await step({messages:[]})).messages.length,1)
  assert.equal((await step({modelSelection:{...route,model:'other'}})).messages.length,1)
  const child=agentFor(add('child',work,[],{origin:'subagent',parentSession:'now'}))
  assert.equal((await step({agent:child})).messages.length,1)
  const first=await step();assert.equal(first.messages.length,2)
  assert.match(JSON.stringify(first),/@due/);assert.doesNotMatch(JSON.stringify(first),/星图|私密/)
  assert.equal((await step()).messages.length,1)
  const res=await recall('@due');assert.equal(res.evidence.length,1);assert.match(res.evidence[0].text,/星图/)
  const selected=[source.id],query='@appointments'
  const a=await ask('ask',{selected,query})
  const dueId=a.claims[0].due.id
  await assert.rejects(ask('settle',{ticket:a.ticket,dueId:'wrong',enabled:true}),/有效的约定/)
  await ask('settle',{ticket:a.ticket,dueId,enabled:true})
  assert.equal((await recall('@due')).status,'insufficient')
  const b=await ask('ask',{selected,query},start())
  assert.equal(b.claims[0].due.closed,true)
  const review=await ask('ask',{selected,query})
  await ask('settle',{ticket:review.ticket,dueId,enabled:false})
  assert.equal((await recall('@due')).status,'evidence')
  await ask('share',{enabled:false})
  assert.equal((await step({agent:agentFor(add('fresh',work,[]))})).messages.length,1)
})

test('main agent reads only the reviewed project snapshot, by query or exact citation',async t=>{
  const {ask,route,recall,share,agentFor,add,work,ctx}=await agentFixture(t)
  const {view:{sources:[source]}}=await ask('addText',{title:'切换方案',text:'验收记录\n'.repeat(2000)+'灰度已通过。\n尚未切换。'})
  await ask('addText',{title:'未授权资料',text:'灰度已完成切换。'})
  const [excluded]=await ask('search',{query:'已完成切换'})
  await ask('authorize',{enabled:true,route})
  assert.equal((await recall('灰度')).status,'unavailable')
  await assert.rejects(share(source,{confirm:''}),/确认/)
  await assert.rejects(share(source,{versions:['stale']}),/变化/)
  await share(source)
  const agent=agentFor(add('another',work,[]))
  const result=await recall('灰度',{agent})
  assert.equal(result.evidence.length,1)
  assert.doesNotMatch(JSON.stringify(result),/已完成切换/)
  const ref=result.evidence[0].citation
  assert.match(ref,/:L2001\]$/)
  assert.match((await recall(ref)).evidence[0].text,/^灰度已通过。/)
  assert.equal((await recall(reference(excluded))).status,'insufficient')
  assert.equal((await recall('没有提到的天文学')).status,'insufficient')
  assert.equal((await recall('灰度',{agent:agentFor(ctx.sessions.get('foreign'))})).status,'unavailable')
  await ask('share',{enabled:false})
  assert.equal((await recall(ref)).status,'unavailable')
})

test('tool refuses impersonation, child or nested execution, route drift, cancellation and disposal',async t=>{
  const {ask,recall,share,agent,agentFor,add,work,ctx,dispose}=await agentFixture(t)
  const {view:{sources:[source]}}=await ask('addText',{title:'资料',text:'只读数据。'})
  await share(source)
  const child=agentFor(add('child',work,[],{origin:'subagent',parentSession:'now'}))
  for(const override of [{agent:child},{agent:{...agent}},{agent:undefined},{toolStep:undefined},{parent:{}},{host:{}}]){
    assert.equal((await recall('数据',override)).status,'unavailable')
  }
  assert.equal((await recall('数据',{},{selected:[source.id]})).status,'unavailable')
  await assert.rejects(recall('数据',{signal:AbortSignal.abort()}),/abort/i)
  const current=agent.model.current
  agent.model.current=()=>({provider:'other',model:'local'})
  assert.equal((await recall('数据')).status,'unavailable')
  agent.model.current=current
  agent.session.requestHeader=()=>({config:{provider:'fixture',model:'different'}})
  assert.equal((await recall('数据')).status,'unavailable')
  agent.session.requestHeader=()=>({config:current()})
  ctx.workingDirectory.host=()=>({})
  assert.equal((await recall('数据')).status,'unavailable')
  ctx.workingDirectory.host=()=>undefined
  assert.equal((await recall('数据')).status,'evidence')
  await dispose()
  assert.equal((await recall('数据')).status,'unavailable')
})

test('later session entries require new consent, and isolation revokes even after restore',async t=>{
  const {ask,share,recall,history,importAll,start}=await agentFixture(t)
  const {sources:[source]}=await importAll()
  await share(source)
  history.get('old').events.push(user(3,'不应新增的绝密内容'))
  const {sources:[updated]}=await importAll()
  assert.equal((await recall('绝密内容')).status,'insufficient')
  assert.equal((await recall('队列')).status,'evidence')
  const recent=await recall('@recent')
  assert.equal(recent.evidence[0].text,'最终决定使用队列 B。')
  assert.doesNotMatch(JSON.stringify(recent),/绝密内容/)
  await assert.rejects(share(source),/变化/)
  await share(updated)
  assert.equal((await recall('绝密内容')).status,'evidence')
  await ask('hide',{source:source.id})
  await ask('restore',{source:source.id})
  assert.equal((await ask('status',{},start())).recall,null)
  assert.equal((await recall('队列')).status,'unavailable')
})

test('a promoted note grant does not expose upstream text or reactivate after upstream isolation',async t=>{
  const {ask,share,recall}=await agentFixture(t)
  const {id}=await ask('addText',{title:'原文',text:'先压测再切换。'+'\n背景资料'.repeat(300)+'\n未公开的章节。'})
  const reply=await ask('ask',{selected:[id],query:'压测'})
  const {notes:[note]}=await ask('saveNote',{ticket:reply.ticket})
  const view=await ask('promote',{source:note.id,confirm:`晋升 ${note.id}`})
  await share(view.sources.find(s=>s.id===note.id))
  const hit=await recall('压测')
  assert.equal(hit.evidence[0].role,'note')
  assert.doesNotMatch(JSON.stringify(hit),/未公开的章节/)
  assert.equal((await recall('未公开的章节')).status,'insufficient')
  await ask('hide',{source:id})
  await ask('restore',{source:id})
  assert.equal((await recall('@recent')).status,'unavailable')
})

function reader(ctx,generate){
  const route={provider:'mock',model:'offline'}
  const calls=[]
  ctx.agents={get:()=>({model:{current:()=>route}})}
  ctx.llm={async *stream(opts){
    calls.push(opts)
    const response=await generate(JSON.parse(opts.messages[0].content[0].text),opts)
    const text=typeof response==='string'?response:JSON.stringify(response)
    yield {type:'reasoning-delta',index:1,text:'never expose reasoning'}
    yield {type:'text-delta',index:0,text}
    yield {type:'block-end',index:0,block:{type:'text',text}}
    yield {type:'finish',reason:{kind:'stop'}}
  }}
  return {calls,route}
}

test('decision recall ranks the right target by intent and finds a reason outside the hit',async t=>{
  const {work,add,importAll,share,recall,ask}=await agentFixture(t)
  add('versions',work,[user(0,'DSH 目标版本定为 alpha.1。'),user(1,'原因是需要新的热重载接口。'),
    user(2,'DSH 目标版本改为 rc.1。'),user(3,'就这么定。'),user(4,'全局 CLI 实测版本仍为 alpha.1。')])
  const source=(await importAll()).sources.find(s=>s.title.includes('DSH'))
  await share(source)
  assert.match((await recall('DSH 最初要求的目标版本？')).evidence[0].text,/alpha\.1/)
  assert.match((await recall('DSH 现在的目标版本？')).evidence[0].text,/rc\.1/)
  const why=await recall('为什么 DSH 目标版本改为 rc.1？')
  assert.ok(why.evidence.some(e=>e.text.includes('热重载') && e.citation.includes('#1 ')))
  assert.ok(why.evidence.some(e=>e.text.includes('就这么定')))
  assert.match(why.notice,/快照/)
  const hit=why.evidence.find(e=>e.text.includes('改为 rc.1'))
  const timeline=await recall('@around '+hit.citation)
  assert.deepEqual(timeline.evidence.map(e=>e.citation.match(/#(\d+)/)[1]),['0','1','2','3','4'])
  await ask('share',{enabled:false})
  assert.equal((await recall('@around '+hit.citation)).status,'unavailable')
})

test('a matching quotation alone cannot prove approval, execution or invented causality',async t=>{
  const {ctx,ask}=await fixture(t)
  const {id}=await ask('addText',{title:'验收记录',text:'压测通过后再决定是否上线。压测已通过。'})
  let text='已经批准上线。'
  const {route}=reader(ctx,()=>({claims:[{kind:'fact',text,refs:[{n:1,quote:'压测通过后再决定是否上线。'},{n:1,quote:'压测已通过。'}]}]}))
  await ask('authorize',{enabled:true,route})
  for(text of ['已经批准上线。','已经上线。','因为成本太高所以没有上线。']){
    const result=await ask('ask',{selected:[id],query:'为什么决定上线？',route})
    assert.equal(result.mode,'insufficient');assert.ok(!result.ticket)
  }
  text='压测已通过。'
  const safe=await ask('ask',{selected:[id],query:'为什么决定上线？',route})
  assert.equal(safe.mode,'model');assert.match(safe.reason,/原因|理由/)
})

test('quoted searches require literal text and a missing reason stays unknown',async t=>{
  const {ask,share,recall}=await agentFixture(t)
  const {view:{sources:[source]}}=await ask('addText',{title:'记录',text:'决定采用队列 B。'})
  await share(source)
  assert.equal((await recall('原话“决定采用队列 A”')).status,'insufficient')
  assert.match((await recall('原话“决定采用队列 B”')).evidence[0].text,/队列 B/)
  assert.match((await recall('为什么决定采用队列 B？')).notice,/未找到.*(原因|理由)/)
})

test('reviewed links are append-only, optional for grants, reversible and cannot cross selections',async t=>{
  const {ask,dir,share,recall,start}=await agentFixture(t)
  const first=await ask('addText',{title:'原决定',text:'存储引擎选用 AmberDB。'})
  const next=await ask('addText',{title:'新决定',text:'存储引擎改为 CedarDB。'})
  const selected=[next.id,first.id],versions=selected.map(id=>next.view.sources.find(s=>s.id===id).version)
  const a=await ask('ask',{selected,query:'存储引擎'})
  const req={ticket:a.ticket,confirm:'确认关联',relation:{kind:'replaces',from:0,to:1,effectiveOn:'2026-12-12'}}
  await assert.rejects(ask('relate',{...req,confirm:''}),/核对/)
  await assert.rejects(ask('relate',{...req,relation:{...req.relation,from:42}}),/引文/)
  await assert.rejects(ask('relate',{...req,relation:{...req.relation,effectiveOn:'2026-02-30'}}),/日期/)
  await assert.rejects(ask('relate',{...req,sessionId:'foreign'}),/过期/)
  const {links:[link]}=await ask('relate',req)
  assert.equal(link.from.source,next.id);assert.equal(link.to.source,first.id)
  assert.equal(link.effectiveOn,'2026-12-12')
  assert.deepEqual((await ask('status',{},start())).links,[link])
  const old=(await ask('ask',{selected,query:'最初存储引擎？'}))
  assert.match(old.claims[0].text,/AmberDB/)
  assert.equal(old.trace.links.length,1)
  const one=await ask('ask',{selected:[first.id],query:'AmberDB'})
  assert.doesNotMatch(JSON.stringify(one),/CedarDB|新决定|replaces/)
  const source=next.view.sources.find(s=>s.id===first.id)
  await assert.rejects(share(source,{links:[link.id]}),/授权关系/)
  await share(source)
  assert.doesNotMatch(JSON.stringify(await recall('AmberDB')),/CedarDB|新决定|replaces/)
  await share(source,{selected,versions})
  assert.doesNotMatch(JSON.stringify(await recall('AmberDB')),/CedarDB|新决定|replaces/)
  await share(source,{selected,versions,links:[link.id]})
  const data=await recall('AmberDB')
  assert.equal(data.links[0].id,link.id);assert.match(JSON.stringify(data),/CedarDB/)
  await assert.rejects(ask('unrelate',{linkId:link.id}),/确认/)
  await ask('unrelate',{linkId:link.id,confirm:`撤销 ${link.id}`})
  assert.equal((await ask('status',{},start())).links.length,0)
  assert.doesNotMatch(JSON.stringify(await recall('AmberDB')),/CedarDB|新决定|replaces/)
  const files=(await readdir(dir)).filter(name=>name.startsWith('decision-'))
  assert.equal(files.length,2)
  for(const name of files)assert.doesNotMatch(await readFile(join(dir,name),'utf8'),/AmberDB|CedarDB/)
})

test('replacement graph rejects cycles and preserves both conflict endpoints in the selected evidence',async t=>{
  const {ask}=await fixture(t)
  const ids=[]
  for(const name of ['第一版','第二版','第三版'])ids.push((await ask('addText',{title:name,text:`调度器要求使用${name}。`})).id)
  async function relate(a,b,kind='replaces'){
    const result=await ask('ask',{selected:ids,query:'调度器'})
    const index=i=>result.claims.findIndex(c=>c.refs[0].source===ids[i])
    return ask('relate',{ticket:result.ticket,confirm:'确认关联',relation:{kind,from:index(a),to:index(b)}})
  }
  await relate(1,0);await relate(2,1)
  await assert.rejects(relate(0,2),/成环/)
  await relate(0,2,'conflicts')
  const a=await ask('ask',{selected:ids,query:'第一版'})
  assert.match(a.trace.notice,/冲突/)
  assert.ok(a.claims.some(c=>c.text.includes('第三版')))
  await ask('hide',{source:ids[2]})
  assert.equal((await ask('status')).links.length,1)
  await assert.rejects(ask('ask',{selected:ids,query:'第一版'}),/失效/)
})

test('a replacement chain expands only through authorized intermediate evidence, regardless of insertion order',async t=>{
  const {ask,share,recall}=await agentFixture(t)
  const docs=[]
  for(const title of ['Aurum','Beryl','Cobalt'])docs.push(await ask('addText',{title,text:`引擎选择 ${title}。`}))
  for(const [newer,older] of [[2,1],[1,0]]){
    const selected=[docs[newer].id,docs[older].id]
    const {ticket}=await ask('ask',{selected,query:'引擎选择'})
    await ask('relate',{ticket,confirm:'确认关联',relation:{kind:'replaces',from:0,to:1}})
  }
  const view=await ask('status')
  const query='Aurum 最新要求？'
  await share(view.sources[0],{selected:view.sources.map(s=>s.id),versions:view.sources.map(s=>s.version),links:view.links.map(l=>l.id)})
  const chain=await recall(query)
  assert.equal(chain.links.length,2)
  assert.match(chain.evidence[0].text,/Cobalt/)
  const reduced=view.sources.filter(s=>s.id!==docs[1].id)
  await share(reduced[0],{selected:reduced.map(s=>s.id),versions:reduced.map(s=>s.version)})
  const restricted=await recall(query)
  assert.match(restricted.evidence[0].text,/Aurum/)
  assert.doesNotMatch(JSON.stringify(restricted),/Beryl|Cobalt|replaces/)
})

test('as-of filters by event time, and a single identifier follow-up finds the distant reason',async t=>{
  const {work,add,importAll,share,recall}=await agentFixture(t)
  const records=['因为内存不足，详见工单 NODE-82。','中间记录','更多记录','阶段检查','登录队列决定改用串行处理，见 NODE-82。','登录队列决定恢复并发。']
  add('queue',work,records.map((text,i)=>({...user(i,text),time:new Date(2026,11,1+i,9).getTime()})))
  const source=(await importAll()).sources.find(s=>s.title.includes('NODE-82'))
  await share(source)
  const why=await recall('截至2026-12-05为什么登录队列改用串行处理？')
  assert.match(JSON.stringify(why),/因为内存不足/)
  assert.doesNotMatch(JSON.stringify(why),/恢复并发/)
  assert.equal((await recall('截至2026-11-30登录队列')).status,'insufficient')
})

test('same-document decisions retain their line, and damaged relation logs fall back to original evidence',async t=>{
  const {ask,dir,start,share,recall}=await agentFixture(t)
  const {id,view:{sources:[source]}}=await ask('addText',{title:'修订记录',text:'背景材料\n目标版本 alpha.1\n目标版本 rc.1\n\n其他议题'})
  const result=await ask('ask',{selected:[id],query:'目标版本'})
  const req={ticket:result.ticket,confirm:'确认关联',relation:{kind:'replaces',from:0,to:0,fromLine:3,toLine:2}}
  await assert.rejects(ask('relate',{...req,relation:{...req.relation,fromLine:9}}),/引文内/)
  const {links:[link]}=await ask('relate',req)
  assert.equal(link.from.line,3)
  await share(source,{links:[link.id]})
  const initial=await recall('最初目标版本')
  assert.match(initial.evidence[0].citation,/:L2\]$/)
  assert.match((await recall('最新目标版本')).evidence[0].citation,/:L3\]$/)
  const around=await recall('@around '+initial.evidence[0].citation)
  assert.match(around.evidence[0].text,/rc\.1/);assert.doesNotMatch(around.evidence[0].text,/其他议题/)
  const journal=join(dir,(await readdir(dir)).find(n=>n.startsWith('decision-')))
  await copyFile(journal,journal+'.saved');await appendFile(journal,'damaged')
  const view=await ask('status',{},start())
  assert.equal(view.linkFault,true);assert.equal(view.links.length,0)
  const retry=await ask('ask',{selected:[id],query:'目标版本'})
  assert.equal(retry.mode,'local');assert.equal(retry.trace.links.length,0)
  await assert.rejects(ask('relate',{...req,ticket:retry.ticket}),/暂停写入/)
  assert.equal((await recall(initial.evidence[0].citation)).status,'evidence')
})

test('model sees only selected confirmed relations and cannot state one side of a conflict as fact',async t=>{
  const {ask,ctx}=await fixture(t)
  const {id:a}=await ask('addText',{title:'甲',text:'离线缓存已启用。'})
  const {id:b}=await ask('addText',{title:'乙',text:'离线缓存已禁用。'})
  const query='离线缓存',selected=[a,b]
  const local=await ask('ask',{selected,query})
  await ask('relate',{ticket:local.ticket,confirm:'确认关联',relation:{from:0,to:1,kind:'conflicts'}})
  let both=false
  const {route,calls}=reader(ctx,({sources})=>({claims:[{kind:both?'conflict':'fact',text:both?'记录不一致。':'离线缓存已启用。',
    refs:sources.slice(0,both?2:1).map(({n,text})=>({n,quote:text}))}]}))
  await ask('authorize',{enabled:true,route})
  const rejected=await ask('ask',{route,selected,query})
  assert.equal(rejected.mode,'insufficient');assert.ok(!rejected.ticket)
  both=true
  assert.equal((await ask('ask',{route,selected,query})).claims[0].kind,'conflict')
  assert.deepEqual(JSON.parse(calls[1].messages[0].content[0].text).relations,[{kind:'conflicts',from:1,to:2}])
  both=false
  assert.equal((await ask('ask',{route,selected:[a],query})).mode,'model')
  assert.doesNotMatch(calls[2].messages[0].content[0].text,/已禁用|conflicts|乙/)
})

test('initial decision is not lost behind forty newer ties, long single-line passages remain separate',async t=>{
  const {work,add,importAll,share,recall,ask}=await agentFixture(t)
  add('many',work,Array.from({length:52},(_,i)=>user(i,`目标版本定为 release-${100+i}。`)))
  const source=(await importAll()).sources.find(s=>s.title.includes('release-'))
  await share(source)
  assert.match((await recall('最初目标版本')).evidence[0].text,/release-100/)
  const {id}=await ask('addText',{title:'版本记录',text:'目标版本为甲。'+'背景'.repeat(3000)+'目标版本为乙。'})
  const result=await ask('ask',{selected:[id],query:'目标版本'})
  assert.equal(result.claims.length,2)
})

test('only the selected documents enter a single, authorized reader request',async t=>{
  const {ask,ctx,importAll,start}=await fixture(t)
  await importAll()
  const {id}=await ask('addText',{title:'设计.md',text:'背景\r\n离线缓存已禁用。\nAPI_KEY=NotPublic1234'})
  await ask('addText',{title:'不能外发',text:'已开启离线缓存。'})
  const {calls,route}=reader(ctx,()=>({claims:[{kind:'fact',text:'缓存已禁用。',refs:[{n:1,quote:'离线缓存已禁用。'}]}]}))
  const req={query:'离线缓存现在是什么状态？ token=PrivateQuery123',selected:[id],route}
  await assert.rejects(ask('ask',req),/授权/)
  await ask('authorize',{enabled:true,route})
  await assert.rejects(ask('ask',{...req,selected:[]}),/来源/)
  await assert.rejects(ask('ask',{...req,selected:[id,'f'.repeat(24)]}),/来源/)
  await assert.rejects(ask('ask',{...req,sessionId:'foreign'}),/来源/)
  assert.equal(calls.length,0)
  const result=await ask('ask',req,start())
  assert.equal(result.mode,'model')
  assert.equal(result.claims[0].refs[0].line,2)
  assert.equal(calls.length,1)
  assert.equal(calls[0].messages.length,1)
  assert.ok(!calls[0].tools&&!calls[0].sessionId)
  assert.doesNotMatch(JSON.stringify(calls),/不能外发|已开启离线缓存|NotPublic|PrivateQuery|deadlock/)
  assert.doesNotMatch(JSON.stringify(result),/reasoning/)
  route.model='changed'
  await assert.rejects(ask('ask',req),/授权/)
  assert.equal(calls.length,1)
})

test('missing, invented, mismatched or partly ungrounded citations reject the entire answer',async t=>{
  const {ask,ctx}=await fixture(t)
  const {id}=await ask('addText',{title:'记录',text:'数据库连接超时。'})
  const base={kind:'fact',text:'数据库连接超时。',refs:[{n:1,quote:'数据库连接超时。'}]}
  let claims=[]
  const {route}=reader(ctx,()=>({claims}))
  await ask('authorize',{route,enabled:true})
  for(const refs of [[],[{n:1,quote:'没有发生超时'}],[{n:2,quote:'数据库连接超时。'}],[{n:1,quote:'。'}]]){
    claims=[base,{...base,refs}]
    const a=await ask('ask',{route,selected:[id],query:'超时了吗？'})
    assert.equal(a.mode,'insufficient');assert.deepEqual(a.claims,[]);assert.ok(!a.ticket)
  }
})

test('local excerpts are scoped; promotion, isolation and deletion preserve the origin chain',async t=>{
  const {ask,dir,start,ctx}=await fixture(t)
  const {id}=await ask('addText',{title:'协议',text:'测试环境采用 SQLite。'})
  const another=await ask('addText',{title:'部署',text:'线上使用 Redis。'})
  assert.equal((await ask('addText',{title:'协议',text:'测试环境采用 SQLite。'})).id,id)
  const {calls}=reader(ctx,()=>{throw Error('must not call model')})
  assert.equal((await ask('ask',{selected:[id],query:'Redis'})).mode,'insufficient')
  const a=await ask('ask',{selected:[id],query:'SQLite'})
  assert.equal(a.mode,'local');assert.equal(calls.length,0)
  a.claims[0].text='forged'
  const draft=await ask('saveNote',{ticket:a.ticket})
  assert.equal(draft.sources.length,2)
  const note=draft.notes[0]
  assert.doesNotMatch(note.claims[0].text,/forged/)
  await assert.rejects(ask('ask',{selected:[note.id],query:'SQLite'}),/未晋升/)
  await assert.rejects(ask('promote',{source:note.id}),/审核/)
  await ask('promote',{source:note.id,confirm:`晋升 ${note.id}`})
  const b=await ask('ask',{selected:[note.id],query:'SQLite'})
  const next=await ask('saveNote',{ticket:b.ticket})
  assert.equal(next.notes.length,2)
  const hidden=await ask('hide',{source:id})
  assert.equal(hidden.notes.length,0);assert.equal(hidden.hidden[0].dependents,2)
  assert.deepEqual(await ask('search',{query:'SQLite'}),[])
  assert.equal((await ask('restore',{source:id})).notes.length,2)
  await ask('hide',{source:id})
  await ask('purge',{source:id,confirm:`清除 ${id}`})
  const state=await ask('status',{},start())
  assert.equal(state.notes.length,0);assert.equal(state.sources[0].id,another.id)
  for(const f of await readdir(dir))assert.doesNotMatch(await readFile(join(dir,f),'utf8'),/SQLite/)
})

test('revocation interrupts the in-flight stream without blocking the writer lock',async t=>{
  const {ctx,ask}=await fixture(t)
  const {id}=await ask('addText',{title:'日志',text:'排队中。'})
  const started=Promise.withResolvers()
  const {route}=reader(ctx,async(_,options)=>{
    started.resolve()
    await new Promise(resolve=>options.signal.addEventListener('abort',resolve,{once:true}))
    return {claims:[]}
  })
  await ask('authorize',{route,enabled:true})
  const waiting=assert.rejects(ask('ask',{route,query:'排队',selected:[id]}),/abort/i)
  await started.promise
  await ask('authorize',{enabled:false})
  await waiting
})

test('distant contradictory passages in one file remain separate, with exact line anchors',async t=>{
  const {ask,ctx}=await fixture(t)
  const text='一月：离线模式已启用。\n'+'其他记录\n'.repeat(3500)+'二月：离线模式已停用。'
  const {id}=await ask('addText',{title:'changes.md',text})
  const request={query:'离线模式',selected:[id]}
  const local=await ask('ask',request)
  assert.equal(local.claims.length,2)
  assert.match(JSON.stringify(local),/已启用/)
  assert.match(JSON.stringify(local),/已停用/)
  const {route}=reader(ctx,({sources})=>({claims:['离线模式已启用。','离线模式已停用。'].map(quote=>({
    text:quote,kind:'fact',refs:[{n:sources.find(r=>r.text.includes(quote)).n,quote}]
  }))}))
  await ask('authorize',{route,enabled:true})
  const result=await ask('ask',{...request,route})
  assert.deepEqual(result.claims.map(c=>c.refs[0].line),[1,3502])
})

test('a promoted inference cannot become a fact by citing it again',async t=>{
  const {ask,ctx}=await fixture(t)
  const {id}=await ask('addText',{title:'排查',text:'实验超时。后来选择方案 B。'})
  const {route,calls}=reader(ctx,({sources})=>({claims:[sources[0].role==='note'
    ? {kind:'fact',text:'因为超时才更换。',refs:[{n:1,quote:'可能因为超时才更换。'}]}
    : {kind:'inference',text:'可能因为超时才更换。',refs:[{n:1,quote:'实验超时。'}]}]}))
  await ask('authorize',{route,enabled:true})
  const first=await ask('ask',{route,selected:[id],query:'为什么更换？'})
  const {notes:[n]}=await ask('saveNote',{ticket:first.ticket})
  await ask('promote',{source:n.id,confirm:`晋升 ${n.id}`})
  const next=await ask('ask',{route,selected:[n.id],query:'原因？'})
  assert.equal(next.claims[0].kind,'inference')
  assert.doesNotMatch(JSON.stringify(calls[1]),/实验超时。后来选择/)
})

test('follow-ups reuse only the previous question and primary evidence within the same scope',async t=>{
  const {ask,ctx}=await fixture(t)
  const {id}=await ask('addText',{title:'A',text:'登录组件已通过验收。'})
  const other=await ask('addText',{title:'B',text:'其他项目记录'})
  const {route,calls}=reader(ctx,()=>({claims:[{kind:'fact',text:'上次模型回答的转述',refs:[{n:1,quote:'登录组件已通过验收。'}]}]}))
  await ask('authorize',{enabled:true,route})
  const first=await ask('ask',{route,query:'验收情况？',selected:[id]})
  const follow={query:'哪个组件？',route,followUp:first.ticket,selected:[id]}
  await assert.rejects(ask('ask',{...follow,selected:[other.id]}),/追问/)
  assert.equal((await ask('ask',follow)).previousQuestion,first.question)
  assert.equal(calls.length,2)
  const sent=calls[1].messages[0].content[0].text
  assert.match(sent,/验收情况/)
  assert.match(sent,/登录组件已通过验收/)
  assert.doesNotMatch(sent,/其他项目记录|上次模型回答的转述/)
  await assert.rejects(ask('ask',follow),/追问/)
})

test('follow-up reopens the cited occurrence of repeated text in a long source',async t=>{
  const {ask,ctx}=await fixture(t)
  const gap='无关的背景记录。\n'.repeat(1700)
  const quote='等待验收结果。'
  const {id}=await ask('addText',{title:'排期',text:`旧版：${quote}\n${gap}交付批次 DeltaZX：${quote}\n${gap}`})
  const {route}=reader(ctx,({sources,previousQuestion})=>{
    const source=previousQuestion?sources[0]:sources.find(r=>r.text.includes('DeltaZX'))
    return {claims:[{kind:'plan',text:'等待验收。',refs:[{n:source.n,quote}]}],partial:true}
  })
  await ask('authorize',{enabled:true,route})
  const req={route,selected:[id]}
  const first=await ask('ask',{...req,query:'DeltaZX'})
  assert.equal(first.claims[0].refs[0].line,1702)
  const next=await ask('ask',{...req,query:'还要等什么？',followUp:first.ticket})
  assert.equal(next.claims[0].refs[0].line,1702)
  const {notes:[note]}=await ask('saveNote',{ticket:next.ticket})
  assert.equal(note.previousQuestion,'DeltaZX')
  assert.equal(note.partial,true)
})

test('plans, trials, conflicts and assistant reports retain their qualifications after promotion',async t=>{
  const {ask,ctx,work,add,importAll}=await fixture(t)
  add('assistant',work,[{type:'assistant/message',time:55,seq:0,data:{message:{content:[{type:'text',text:'已全量切换。'}]}}}])
  const session=(await importAll()).sources.find(s=>s.title==='已全量切换。')
  const {id}=await ask('addText',{title:'记录',text:'下周切换。灰度已通过。尚未切换。'})
  const {route}=reader(ctx,({sources})=>({claims:sources[0].role==='note'
    ?sources.map(s=>({kind:'fact',text:'尝试改写为事实。',refs:[{n:s.n,quote:s.text}]}))
    :[
      {kind:'plan',text:'下周切换。',refs:[{n:1,quote:'下周切换。'}]},
      {kind:'trial',text:'灰度已通过。',refs:[{n:1,quote:'灰度已通过。'}]},
      {kind:'conflict',text:'切换状态不一致。',refs:[{n:1,quote:'尚未切换。'},{n:2,quote:'已全量切换。'}]},
      {kind:'fact',text:'已全量切换。',refs:[{n:2,quote:'已全量切换。'}]},
    ]}))
  await ask('authorize',{route,enabled:true})
  const first=await ask('ask',{route,selected:[id,session.id],query:'切换情况如何？'})
  const kinds=['plan','trial','conflict','reported']
  assert.deepEqual(first.claims.map(c=>c.kind),kinds)
  const {notes:[note]}=await ask('saveNote',{ticket:first.ticket})
  await ask('promote',{source:note.id,confirm:`晋升 ${note.id}`})
  const next=await ask('ask',{route,selected:[note.id],query:'现在呢？'})
  assert.deepEqual(next.claims.map(c=>c.kind),kinds)
})

test('malformed output and one-sided conflicts never issue a note ticket',async t=>{
  const {ask,ctx}=await fixture(t)
  const {id}=await ask('addText',{title:'记录',text:'没有故障。'})
  const ref={n:1,quote:'没有故障。'}
  let response
  const {route}=reader(ctx,()=>response)
  await ask('authorize',{route,enabled:true})
  const req={route,selected:[id],query:'有故障吗？'}
  response={claims:[{kind:'fact',text:'没有故障。',refs:[ref]}]}
  const prior=await ask('ask',req)
  for(response of ['{"claims":[', ...[[ref],[ref,ref]].map(refs=>({claims:[{kind:'conflict',text:'记录矛盾。',refs}]}))]){
    const result=await ask('ask',req)
    assert.equal(result.mode,'insufficient')
    assert.ok(!result.ticket)
    await assert.rejects(ask('saveNote',{ticket:prior.ticket}),/过期/)
  }
})

test('asking checks the selected provenance chain but not unrelated document bodies',async t=>{
  const {ask,dir,start}=await fixture(t)
  const source=await ask('addText',{title:'依据',text:'灰度验收通过。'})
  const other=await ask('addText',{title:'无关',text:'不在问答范围内。'})
  const result=await ask('ask',{selected:[source.id],query:'灰度'})
  const {notes:[note]}=await ask('saveNote',{ticket:result.ticket})
  await ask('promote',{source:note.id,confirm:`晋升 ${note.id}`})
  const probe={selected:[note.id],query:'灰度'}
  const fresh=start()
  assert.equal((await ask('ask',probe,fresh)).mode,'local')
  assert.equal((await ask('status',{},fresh)).sources.length,3)
  async function damage(id){
    const file=join(dir,(await readdir(dir)).find(f=>f.startsWith(id)&&f.endsWith('.jsonl')))
    await copyFile(file,file+'.saved')
    await appendFile(file,'tampered')
  }
  await damage(other.id)
  assert.equal((await ask('ask',probe,fresh)).mode,'local')
  await assert.rejects(ask('ask',{...probe,selected:[other.id]},fresh),/校验/)
  await damage(source.id)
  await assert.rejects(ask('ask',probe,fresh),/校验/)
})
