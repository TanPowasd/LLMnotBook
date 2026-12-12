import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, mkdir, realpath, readdir, readFile, appendFile, copyFile, writeFile } from 'node:fs/promises'
import { Notebook, collect, hash, redact } from '../lib/core.js'
import { apply } from '../lib/index.js'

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
    {seq:7,type:'tool/result',data:{message:{toolCallId:'real',content:[{type:'text',text:'truncated'}]}}}]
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

test('RPC rejects non-owner before consulting the host; no tool or prompt registration',async()=>{
  let handler,dispose
  apply({commands:{register(cmd){assert.equal(cmd.name,'notebook');assert.equal(cmd.recordInput,false)}},
    effect(init){dispose=init()},on(){},connection:{rpc:{handle(_,h){handler=h}}}}, {dataRoot:tmpdir()})
  const res=await handler('status',{sessionId:'now'},new AbortController().signal,{principal:{kind:'guest'}})
  assert.equal(res.ok,false);assert.match(res.error.message,/所有者/)
  await dispose()
})
