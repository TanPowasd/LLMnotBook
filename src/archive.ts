import { open, mkdir, readdir, readFile, link, unlink, copyFile, lstat, constants } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { check, evidence, hash, locate, Notice, redact, sourceId } from './evidence.js'
import type { Header } from './evidence.js'
import type { Answer, DecisionLink, Evidence, Note, Payload, Point, RecallGrant, Route, Source, Passage, View } from './protocol.js'
import type { Scope } from './grounding.js'
import {citationPattern, claimLabels, linkLabels} from './protocol.js'
import { SearchIndex } from './search.js'

const key = /^[a-f0-9]{24}$/
export const fingerprint=(rows:Evidence[])=>hash(rows.map(r=>r.digest).join(''))
function verifyId(id:string) { check(key.test(id),'无效的档案编号。') }
async function folder(dir:string) {
  await mkdir(dir,{recursive:true,mode:0o700})
  const info=await lstat(dir)
  check(info.isDirectory() && !info.isSymbolicLink(),'不允许通过链接访问档案。')
}

// Exclusive creation and same-volume links publish only complete files; never replace evidence.
async function create(dir:string,name:string,text:string) {
  const tmp=join(dir,`.${randomUUID()}.tmp`)
  const handle=await open(tmp,'wx',0o600)
  try {
    try { await handle.writeFile(text); await handle.sync() } finally { await handle.close() }
    await link(tmp,join(dir,name))
  } finally { await unlink(tmp) }
}
export function describe(id:string,created:number,child:boolean,rows:Evidence[]):Source {
  const first=rows.find(r=>r.role==='user'||r.role==='delegate') ?? rows[0]
  return {id,child,time:created,title:first?.text.replace(/\s+/g,' ').trim().slice(0,64)||'未命名会话',
    count:rows.length,bytes:rows.reduce((n,r)=>n+Buffer.byteLength(r.text),0)}
}
type RecordBatch = {id:string; created:number; child:boolean; rows:Evidence[]; title?:string; note?:Note}
type Records = {files:Set<string>; hidden:string; sources:Map<string,RecordBatch>; blocked:Set<string>; index?:SearchIndex}
function describeBatch(b:RecordBatch):Source {
  const info=describe(b.id,b.created,b.child,b.rows)
  if(b.title)return {...info,title:b.title,kind:b.note?'note':'document'}
  return info
}
type Change = {op:'capture';enabled:boolean} | {op:'hide'|'restore'|'purge';id:string} | {op:'pin'|'settle';id:string;enabled:boolean}
  | {op:'promote';id:string} | {op:'model';route:Route|null}
  | {op:'purgeGroup';id:string;ids:string[]}
type State = {enabled:boolean; hidden:Set<string>; deleted:Set<string>; pinned:Set<string>; settled:Set<string>; promoted:Set<string>;route:Route|null;recall:RecallGrant|null;revision:number;links:Map<string,DecisionLink>;linkFiles:string[];linkFault?:boolean}
const linkFile=/^decision-\d{10}\.[a-f0-9]{64}\.json$/
const journal=/^\d{10}\.json$/
const consent=/^recall-\d{10}\.json$/
const chunk=/^[a-f0-9]{24}\.[a-f0-9]{64}\.jsonl$/
function freshState():State{return {enabled:false,hidden:new Set(),deleted:new Set(),pinned:new Set(),settled:new Set(),promoted:new Set(),route:null,recall:null,revision:0,links:new Map(),linkFiles:[]}}

const pointKey=(p:Point)=>`${p.anchor}:${p.line}`
function assertLink(links:Iterable<DecisionLink>,edge:DecisionLink){
  const a=pointKey(edge.from),b=pointKey(edge.to)
  check(a!==b,'请选择两处不同的原文。')
  const next=new Map<string,string>()
  for(const l of links){
    const x=pointKey(l.from),y=pointKey(l.to)
    check(!(x===a&&y===b || x===b&&y===a),'两处原文已有关系，请先撤销原关系。')
    if(l.kind==='replaces')next.set(y,x)
  }
  if(edge.kind!=='replaces')return
  check(!next.has(b),'旧决定已经被替代，请关联后续决定或先撤销旧关系。')
  for(let p:string|undefined=a;p;p=next.get(p))check(p!==b,'替代关系不能成环。')
}

function parents(batch:RecordBatch){
  return new Set(batch.note?.claims.flatMap(c=>c.refs.map(ref=>ref.source))??[])
}
function descendants(sources:Map<string,RecordBatch>,roots:Set<string>){
  const excluded=new Set(roots)
  for(let before=-1;before!==excluded.size;){
    before=excluded.size
    for(const batch of sources.values())if([...parents(batch)].some(id=>excluded.has(id)))excluded.add(batch.id)
  }
  return excluded
}

export class Archive {
  readonly project:string
  private dir:string
  private cache?:Records
  private snapshots=new Map<string,Scope[]>()
  reuse(scope:Scope[]){
    const key=hash(JSON.stringify(scope.map(s=>[s.id,s.title,fingerprint(s.rows)])))
    const view=this.snapshots.get(key)??scope
    this.snapshots.delete(key)
    this.snapshots.set(key,view)
    if(this.snapshots.size>3)this.snapshots.delete(this.snapshots.keys().next().value!)
    return view
  }
  private tail:Promise<unknown>=Promise.resolve()
  fault=false
  constructor(readonly home:string,readonly workspace:string) {
    this.project=hash(workspace)
    this.dir=join(home,'projects',this.project)
  }
  private async init() {
    for (const d of [this.home,join(this.home,'projects'),this.dir]) await folder(d)
  }
  async configured() {
    try {return (await readdir(this.dir)).some(n=>journal.test(n))}
    catch(e){if ((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e}
  }
  async hasGrant(){
    try{return (await readdir(this.dir)).some(f=>consent.test(f))}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e}
  }
  private async replayLinks(s:State){
    for(const [i,file] of s.linkFiles.entries()){
      const path=join(this.dir,file)
      check(Number(file.slice(9,19))===i+1 && !(await lstat(path)).isSymbolicLink(),'决策记录不连续或包含链接。')
      const raw=await readFile(path,'utf8')
      check(hash(raw)===file.split('.')[1],'决策记录校验失败。')
      const change=JSON.parse(raw)
      check(change.project===this.project,'决策记录不属于此项目。')
      if(change.op==='retract')check(s.links.delete(change.id),'关系已撤销。')
      else {
        check(change.op==='link' && Object.hasOwn(linkLabels,change.link?.kind),'无效的决策记录。')
        assertLink(s.links.values(),change.link)
        s.links.set(change.link.id,change.link)
      }
    }
  }
  async run<T>(signal:AbortSignal, work:(s:State)=>Promise<T>):Promise<T> {
    const task=this.tail.then(async()=>{
      signal.throwIfAborted()
      await this.init()
      const lock=join(this.dir,'writer.lock')
      let fd
      for (let i=0;!fd;i++) {
        try { fd=await open(lock,'wx',0o600) } catch(e) {
          if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e
          check(i<100,'档案正在使用中。请稍后重试；异常退出后请检查 writer.lock。')
          await wait(40,undefined,{signal})
        }
      }
      try {
        await fd.writeFile(String(process.pid))
        const s=freshState()
        const files=await readdir(this.dir)
        s.linkFiles=files.filter(f=>linkFile.test(f)).sort()
        // A damaged derived journal must not disable primary source access or replay a partial set.
        try {await this.replayLinks(s)} catch {s.links.clear();s.linkFault=true}
        const grants=files.filter(n=>consent.test(n)).sort()
        s.revision=grants.length
        if(grants.length){
          const last=join(this.dir,grants.at(-1)!)
          check(Number(grants.at(-1)!.slice(7,17))===grants.length && !(await lstat(last)).isSymbolicLink(),'主代理授权记录不完整。')
          const entry=JSON.parse(await readFile(last,'utf8'))
          check(entry.project===this.project,'主代理授权归属不一致。')
          s.recall=entry.grant
        }
        const names=files.filter(n=>journal.test(n)).sort()
        for (const [index,name] of names.entries()) {
          check(Number(name.slice(0,10))===index+1 && !(await lstat(join(this.dir,name))).isSymbolicLink(),'档案日志不连续或包含链接。')
          const c:Change=JSON.parse(await readFile(join(this.dir,name),'utf8'))
          if (c.op==='capture') s.enabled=c.enabled===true
          else if (c.op==='model') s.route=c.route
          else {
            verifyId(c.id)
            if (c.op==='pin') {if(c.enabled)s.pinned.add(c.id);else s.pinned.delete(c.id)}
            else if(c.op==='settle'){if(c.enabled)s.settled.add(c.id);else s.settled.delete(c.id)}
            else if (c.op==='hide') s.hidden.add(c.id)
            else if (c.op==='restore') s.hidden.delete(c.id)
            else if (c.op==='purge') s.deleted.add(c.id)
            else if (c.op==='purgeGroup') for(const id of c.ids){verifyId(id);s.deleted.add(id)}
            else if (c.op==='promote') s.promoted.add(c.id)
            else throw new Notice('档案状态不完整。')
          }
        }
        signal.throwIfAborted()
        return await work(s)
      } finally { await fd.close(); await unlink(lock) }
    })
    this.tail=task.catch(()=>{})
    return task
  }
  private async change(c:Change) {
    const n=(await readdir(this.dir)).filter(f=>/^\d{10}\.json$/.test(f)).length
    await create(this.dir,`${String(n+1).padStart(10,'0')}.json`,JSON.stringify({...c,time:Date.now()})+'\n')
    if(c.op!=='model'&&c.op!=='pin'&&c.op!=='capture'&&c.op!=='settle'){this.cache=undefined;this.snapshots.clear()}
  }
  private async records(s:State,selection?:string[]):Promise<Records> {
    const files=(await readdir(this.dir)).filter(n=>chunk.test(n)&&!s.deleted.has(n.slice(0,24))).sort()
    const hidden=JSON.stringify([[...s.hidden],[...s.promoted],[...s.deleted]])
    const cache=this.cache
    if (!selection && cache && cache.hidden===hidden && cache.files.size===files.length && files.every(f=>cache.files.has(f))) return cache
    const sources=new Map<string,RecordBatch>()
    // Follow dependencies only for local integrity checks. Never cache a partial project.
    const queue=selection?[]:files
    const byId=new Map<string,string[]>()
    if(selection){
      for(const f of files){
        const id=f.slice(0,24)
        if(!byId.has(id))byId.set(id,[])
        byId.get(id)!.push(f)
      }
    }
    const enqueue=(id:string)=>{
      for(const f of byId.get(id)??[])queue.push(f)
      byId.delete(id)
    }
    selection?.forEach(enqueue)
    for (const file of queue) {
      const path=join(this.dir,file)
      check(!(await lstat(path)).isSymbolicLink(),'不允许链接档案。')
      const raw=await readFile(path,'utf8')
      check(hash(raw)===file.split('.')[1],'原文校验失败，已停止读取。')
      const [head,...body]=raw.trimEnd().split('\n')
      const meta=JSON.parse(head)
      check(meta.project===this.project && meta.id===file.slice(0,24),'档案归属不一致。')
      const batch:RecordBatch=sources.get(meta.id) ?? {...meta,rows:[]}
      for (const line of body) {
        const row:Evidence=JSON.parse(line)
        check(row.source===meta.id && row.digest===hash(JSON.stringify([row.source,row.seq,row.time,row.role,row.text,row.incomplete])) && row.id===row.digest.slice(0,24),'证据锚点无效。')
        batch.rows.push(row)
      }
      sources.set(meta.id,batch)
      if(selection && batch.note)parents(batch).forEach(enqueue)
    }
    for (const batch of sources.values()) batch.rows.sort((a,b)=>a.seq-b.seq)
    const missing=new Set([...s.hidden,...s.deleted])
    for(const b of sources.values())if(b.note){
      for(const c of b.note.claims)for(const ref of c.refs){
        const row=sources.get(ref.source)?.rows.find(r=>r.id===ref.anchor && r.seq===ref.seq)
        if(!row || locate(row,ref)<0)missing.add(b.id)
      }
    }
    const result={files:new Set(queue),hidden,sources,blocked:descendants(sources,missing)}
    if(!selection)this.cache=result
    return result
  }
  async setRoute(s:State,route:Route|null){
    await this.change({op:'model',route})
    s.route=route
  }
  async settle(s:State,id:string,enabled:boolean){
    verifyId(id)
    if(s.settled.has(id)!==enabled)await this.change({op:'settle',id,enabled})
    if(enabled)s.settled.add(id);else s.settled.delete(id)
    return this.status(s)
  }
  // Store pointers only. A relationship never grants permission to open another source.
  visibleLinks(s:State,scope:Scope[],grant?:RecallGrant){
    if(!s.links.size)return []
    const allowed=new Map(scope.map(x=>[x.id,x.rows]))
    const visible=(p:Point)=>allowed.get(p.source)?.some(r=>r.id===p.anchor && r.seq===p.seq)
    return [...s.links.values()].filter(l=>(!grant||grant.links?.includes(l.id)) && visible(l.from) && visible(l.to))
  }
  private async appendLink(s:State,change:{op:'link';link:DecisionLink}|{op:'retract';id:string}){
    check(!s.linkFault,'关系日志不完整，已暂停写入。')
    const raw=JSON.stringify({project:this.project,time:Date.now(),...change})+'\n'
    const file=`decision-${String(s.linkFiles.length+1).padStart(10,'0')}.${hash(raw)}.json`
    await create(this.dir,file,raw)
    s.linkFiles.push(file)
    if(change.op==='link')s.links.set(change.link.id,change.link)
    else s.links.delete(change.id)
    return this.status(s)
  }
  async relate(s:State,answer:Answer,input:Payload['relation'],guard:()=>void){
    check(input && typeof input.kind==='string' && Object.hasOwn(linkLabels,input.kind),'请选择关系类型。')
    const {kind,effectiveOn}=input
    if(effectiveOn!==undefined)check(typeof effectiveOn==='string' && /^\d{4}-\d{2}-\d{2}$/.test(effectiveOn)
      && Number.isFinite(Date.parse(effectiveOn)) && new Date(effectiveOn).toISOString().slice(0,10)===effectiveOn,'生效日期无效。')
    const allowed=await this.selected(s,answer.selected)
    const refs=answer.claims.flatMap(c=>c.refs)
    const point=(n:number,selectedLine?:number):Point=>{
      const ref=refs[n]
      check(Number.isSafeInteger(n)&&ref,'请从回答中选择引文。')
      const {source,anchor,seq}=ref
      const line=selectedLine??ref.line
      check(Number.isSafeInteger(line)&&ref.quote.split('\n')[line-ref.line]?.trim(),'所选行不在引文内。')
      const row=allowed.find(x=>x.id===source)?.rows.find(r=>r.id===anchor)
      check(row && locate(row,ref)>=0,'决策原文已经失效。')
      return {source,anchor,seq,line}
    }
    const link={id:randomUUID(),kind,from:point(input.from,input.fromLine),to:point(input.to,input.toLine),recordedAt:Date.now(),effectiveOn}
    assertLink(s.links.values(),link)
    guard()
    return this.appendLink(s,{op:'link',link})
  }
  async unrelate(s:State,id:string){
    check(s.links.has(id),'关系已撤销或不存在。')
    return this.appendLink(s,{op:'retract',id})
  }
  private async writeGrant(s:State,grant:RecallGrant|null){
    this.snapshots.clear()
    const entry={project:this.project,time:Date.now(),grant}
    await create(this.dir,`recall-${String(s.revision+1).padStart(10,'0')}.json`,JSON.stringify(entry)+'\n')
    s.revision++;s.recall=grant
  }
  async share(s:State,grant:RecallGrant|null){
    await this.writeGrant(s,grant)
    return this.status(s)
  }
  async shared(s:State,grant:RecallGrant){
    const scope=await this.selected(s,grant.sources.map(x=>x.id))
    for(const [i,source] of scope.entries()){
      const {end,count,version}=grant.sources[i]
      source.rows=source.rows.filter(r=>r.seq<=end)
      check(source.rows.length===count && fingerprint(source.rows)===version,'授权快照已变化。')
      // A live session's display title may have changed since the snapshot.
      if(!['document','note'].includes(source.rows[0].role))source.title=describe(source.id,0,false,source.rows).title
    }
    return this.reuse(scope)
  }
  // Keep the selected set closed: no implicit project-wide fallback, no draft notes.
  async selected(s:State,ids:string[]):Promise<Scope[]> {
    check(Array.isArray(ids)&&ids.length>0&&ids.every(id=>typeof id==='string')&&new Set(ids).size===ids.length,'请选择至少一份来源，不能重复。')
    ids.forEach(verifyId)
    const {sources,blocked}=await this.records(s,ids)
    return ids.map(id=>{
      const b=sources.get(id)
      check(b && !blocked.has(id) && (!b.note||s.promoted.has(id)),'来源已失效、未晋升或不在当前项目。请刷新。')
      return {id,title:describeBatch(b).title,rows:b.rows.slice(),
        // Locally compare the origins of promoted claims. Never put their upstream text in a request.
        origins:b.note?.claims.map(c=>c.refs.map(({anchor,line})=>({anchor,line})))}
    })
  }
  private async snapshot(batch:RecordBatch){
    const {rows,...head}=batch
    const raw=[{...head,project:this.project},...rows].map(r=>JSON.stringify(r)).join('\n')+'\n'
    await create(this.dir,`${batch.id}.${hash(raw)}.jsonl`,raw)
    this.cache=undefined
  }
  async addText(s:State,title:string,body:string){
    check(typeof title==='string' && title.trim() && title.length<=120,'请输入 1 至 120 字的标题。')
    check(typeof body==='string' && body.trim() && !body.includes('\0') && Buffer.byteLength(body)<=1024*1024,'请提供 1 MiB 以内的非空 UTF-8 文本。')
    const name=redact(title.trim())
    const text=redact(body.replace(/\r\n?/g,'\n'))
    const id=hash(JSON.stringify([this.project,'document',name,text])).slice(0,24)
    check(!s.deleted.has(id)&&!s.hidden.has(id),'相同资料已被清除或隔离。')
    if(!(await this.records(s)).sources.has(id)){
      const time=Date.now()
      await this.snapshot({id,title:name,created:time,child:false,rows:[evidence(id,0,time,'document',text)]})
    }
    return {view:await this.status(s),id}
  }
  async saveNote(s:State,answer:Answer){
    const allowed=await this.selected(s,answer.selected)
    check(answer.claims.length,'没有可保存的证据。')
    for(const c of answer.claims)for(const ref of c.refs){
      const row=allowed.find(a=>a.id===ref.source)?.rows.find(r=>r.id===ref.anchor && r.seq===ref.seq)
      check(row && locate(row,ref)>=0,'引文已经失效。')
    }
    const partial=answer.mode==='model' && !!answer.reason
    const id=hash(JSON.stringify([this.project,'note',answer.previousQuestion,answer.question,partial,answer.claims])).slice(0,24)
    check(!s.hidden.has(id)&&!s.deleted.has(id),'这条笔记已隔离或清除。')
    if(!(await this.records(s)).sources.has(id)){
      const time=Date.now()
      const title=answer.trace?.resume?`任务进度 · ${answer.claims[0].text.slice(0,50)}`:answer.question.slice(0,100)
      const note:Note={id,title,time,claims:answer.claims,promoted:false,previousQuestion:answer.previousQuestion,partial}
      const rows=note.claims.map((c,i)=>evidence(id,i,time,'note',
        `【${claimLabels[c.kind]}】${c.text}`))
      await this.snapshot({id,title,created:time,child:false,note,rows})
    }
    return this.status(s)
  }
  async promote(s:State,id:string){
    verifyId(id)
    this.cache=undefined
    const data=await this.records(s)
    check(data.sources.get(id)?.note && !data.blocked.has(id),'笔记缺少有效依据，无法晋升。')
    if(!s.promoted.has(id))await this.change({op:'promote',id})
    s.promoted.add(id)
    return this.status(s)
  }
  async store(s:State,header:Header,rows:Evidence[]) {
    const id=sourceId(this.project,header.id)
    if (!rows.length || s.hidden.has(id)||s.deleted.has(id)) return
    const data=await this.records(s)
    const previous=data.sources.get(id)
    const known=new Map(previous?.rows.map(r=>[r.seq,r.digest]))
    const fresh=rows.filter(row=>{
      check(row.source===id && (!known.has(row.seq)||known.get(row.seq)===row.digest),'原记录发生变化，已保留已有版本。')
      if(known.has(row.seq)) return false
      known.set(row.seq,row.digest)
      return true
    })
    if (!fresh.length) return
    const head={project:this.project,id,created:header.createdAt,child:header.origin==='subagent'}
    const raw=[head,...fresh].map(x=>JSON.stringify(x)).join('\n')+'\n'
    const name=`${id}.${hash(raw)}.jsonl`
    await create(this.dir,name,raw)
    data.files.add(name)
    const batch=previous??{...head,rows:[]}
    const needsSort=(batch.rows.at(-1)?.seq??-1)>=fresh[0].seq
    for(const row of fresh)batch.rows.push(row)
    if(needsSort)batch.rows.sort((a,b)=>a.seq-b.seq)
    data.sources.set(id,batch)
    data.index?.add(fresh)
  }
  async status(s:State):Promise<View> {
    const view:View={workspace:this.workspace,count:0,enabled:s.enabled,sources:[],hidden:[],pinned:[],notes:[],fault:this.fault,recall:s.recall,links:[],linkFault:!!s.linkFault}
    const {sources,blocked}=await this.records(s)
    for(const b of sources.values()) {
      const hidden=s.hidden.has(b.id)
      if(!hidden && blocked.has(b.id))continue
      const info=describeBatch(b)
      if (hidden) view.hidden.push({...info,title:'已隔离 · '+b.id.slice(0,8),dependents:descendants(sources,new Set([b.id])).size-1})
      else {
        if(b.note){
          view.notes.push({...b.note,promoted:s.promoted.has(b.id)})
          if(!s.promoted.has(b.id))continue
        }
        view.sources.push({...info,version:fingerprint(b.rows)});view.count+=info.count
        if(s.pinned.size)for(const {text,digest,...row} of b.rows)if(s.pinned.has(row.id)){
          view.pinned.push({...row,title:info.title,excerpt:text.slice(0,180),offset:0,matched:[]})
        }
      }
    }
    view.sources.sort((a,b)=>b.time-a.time)
    const visible=new Set(view.sources.map(item=>item.id))
    view.links=[...s.links.values()].filter(l=>visible.has(l.from.source)&&visible.has(l.to.source))
    view.notes.sort((a,b)=>b.time-a.time)
    view.pinned.sort((a,b)=>b.time-a.time)
    return view
  }
  async search(s:State,query:string,source?:string) {
    check(query.trim().length>0 && !query.includes('\0'),'请输入有效检索词。')
    if(source!==undefined)verifyId(source)
    const ref=citationPattern.exec(query.trim())
    if(ref){
      const [,id,seq,anchor,lineNumber]=ref
      check(!source||source===id,'引用不在选定来源内。')
      const {sources,blocked}=await this.records(s)
      const b=sources.get(id)
      const entry=b?.rows.find(r=>r.id===anchor && String(r.seq)===seq)
      check(b && !blocked.has(id) && (!b.note||s.promoted.has(id)) && entry,'此引用不可用，或不属于当前工作区。')
      const {text,digest,...row}=entry
      const line=Number(lineNumber??1)
      let offset=0
      for(let i=1;i<line;i++){
        offset=text.indexOf('\n',offset)+1
        check(offset>0,'引用行号超出原文范围。')
      }
      return [{...row,title:describeBatch(b).title,excerpt:text.slice(offset,offset+300),offset,line,matched:[]}]
    }
    check(!/^\[[a-f0-9]{24}#/i.test(query.trim()),'引用格式不完整。')
    const data=await this.records(s)
    const active=[...data.sources.values()].filter(b=>!data.blocked.has(b.id)&&(!b.note||s.promoted.has(b.id)))
    data.index??=new SearchIndex(active.flatMap(b=>b.rows))
    const titles=new Map(active.map(b=>[b.id,describeBatch(b).title]))
    return data.index.search(query,titles,source,s.pinned)
  }
  async pin(s:State,source:string,id:string,enabled:boolean) {
    verifyId(id)
    await this.read(s,source,id)
    if(s.pinned.has(id)!==enabled)await this.change({op:'pin',id,enabled})
    if(enabled)s.pinned.add(id);else s.pinned.delete(id)
    return this.status(s)
  }
  async read(s:State,source:string,anchor?:string):Promise<Passage> {
    verifyId(source)
    const {sources,blocked}=await this.records(s)
    const b=sources.get(source)
    check(b && !blocked.has(source) && (!b.note||s.promoted.has(source)),'档案不可用。')
    const i=anchor?b.rows.findIndex(r=>r.id===anchor):0
    check(i>=0,'未找到这条原文。')
    const start=Math.max(0,i-2), end=i+3
    return {focus:b.rows[i].id,title:describeBatch(b).title,
      rows:b.rows.slice(start,end),earlier:b.rows[start-1]?.id,later:b.rows[end]?.id}
  }
  async capture(s:State,enabled:boolean) {
    if (s.enabled!==enabled) await this.change({op:'capture',enabled})
    s.enabled=enabled
    return this.status(s)
  }
  async manage(s:State,op:'hide'|'restore'|'purge',id:string) {
    verifyId(id)
    const {sources}=await this.records(s)
    const known=sources.has(id)
    check((known || (op==='purge'&&s.deleted.has(id))) && s.hidden.has(id)===(op!=='hide'),'档案状态已变化。')
    if(op!=='restore' && s.recall){
      const affected=descendants(sources,new Set([id]))
      if(s.recall.sources.some(item=>affected.has(item.id)))await this.writeGrant(s,null)
    }
    if (op==='purge') {
      const ids=descendants(sources,new Set([id]))
      const files=(await readdir(this.dir)).filter(f=>ids.has(f.slice(0,24))&&chunk.test(f))
      for(const file of files) {
        const backup=join(this.dir,file+'.bak')
        check(!(await lstat(join(this.dir,file))).isSymbolicLink(),'不能清除链接文件。')
        try { await copyFile(join(this.dir,file),backup,constants.COPYFILE_EXCL) } catch(e) {
          if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e
        }
        check(!(await lstat(backup)).isSymbolicLink() && hash(await readFile(backup,'utf8'))===file.split('.')[1],'备份校验失败，未清除原件。')
      }
      if(!s.deleted.has(id)) await this.change({op:'purgeGroup',id,ids:[...ids]})
      for(const member of ids)s.deleted.add(member)
      for (const file of files) await unlink(join(this.dir,file))
      for (const file of files)await unlink(join(this.dir,file+'.bak'))
    } else {
      await this.change({op,id})
      if(op==='hide') s.hidden.add(id)
      else s.hidden.delete(id)
    }
    return this.status(s)
  }
}
