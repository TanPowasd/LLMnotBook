import { open, mkdir, readdir, readFile, link, unlink, copyFile, lstat, constants } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { check, hash, Notice, sourceId } from './evidence.js'
import type { Header } from './evidence.js'
import type { Evidence, Source, Passage, View } from './protocol.js'
import {citationPattern} from './protocol.js'
import { SearchIndex } from './search.js'

const key = /^[a-f0-9]{24}$/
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
type RecordBatch = {id:string; created:number; child:boolean; rows:Evidence[]}
type Change = {op:'capture';enabled:boolean} | {op:'hide'|'restore'|'purge';id:string} | {op:'pin';id:string;enabled:boolean}
type State = {enabled:boolean; hidden:Set<string>; deleted:Set<string>; pinned:Set<string>}
const journal=/^\d{10}\.json$/
const chunk=/^[a-f0-9]{24}\.[a-f0-9]{64}\.jsonl$/
function freshState():State{return {enabled:false,hidden:new Set(),deleted:new Set(),pinned:new Set()}}

export class Archive {
  readonly project:string
  private dir:string
  private cache?:{files:Set<string>; hidden:string; sources:Map<string,RecordBatch>; index?:SearchIndex}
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
        const names=(await readdir(this.dir)).filter(n=>journal.test(n)).sort()
        for (const [index,name] of names.entries()) {
          check(Number(name.slice(0,10))===index+1 && !(await lstat(join(this.dir,name))).isSymbolicLink(),'档案日志不连续或包含链接。')
          const c:Change=JSON.parse(await readFile(join(this.dir,name),'utf8'))
          if (c.op==='capture') s.enabled=c.enabled===true
          else {
            verifyId(c.id)
            if (c.op==='pin') {if(c.enabled)s.pinned.add(c.id);else s.pinned.delete(c.id)}
            else if (c.op==='hide') s.hidden.add(c.id)
            else if (c.op==='restore') s.hidden.delete(c.id)
            else if (c.op==='purge') s.deleted.add(c.id)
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
    if(c.op==='hide'||c.op==='restore'||c.op==='purge') this.cache=undefined
  }
  private async records(s:State) {
    const files=(await readdir(this.dir)).filter(n=>chunk.test(n)&&!s.deleted.has(n.slice(0,24))).sort()
    const hidden=JSON.stringify([...s.hidden])
    const cache=this.cache
    if (cache && cache.hidden===hidden && cache.files.size===files.length && files.every(f=>cache.files.has(f))) return cache
    const sources=new Map<string,RecordBatch>()
    for (const file of files) {
      const path=join(this.dir,file)
      check(!(await lstat(path)).isSymbolicLink(),'不允许链接档案。')
      const raw=await readFile(path,'utf8')
      check(hash(raw)===file.split('.')[1],'原文校验失败，已停止读取。')
      const [head,...body]=raw.trimEnd().split('\n')
      const meta=JSON.parse(head)
      check(meta.project===this.project && meta.id===file.slice(0,24),'档案归属不一致。')
      const batch=sources.get(meta.id) ?? {...meta,rows:[]}
      for (const line of body) {
        const row:Evidence=JSON.parse(line)
        check(row.source===meta.id && row.digest===hash(JSON.stringify([row.source,row.seq,row.time,row.role,row.text,row.incomplete])) && row.id===row.digest.slice(0,24),'证据锚点无效。')
        batch.rows.push(row)
      }
      sources.set(meta.id,batch)
    }
    for (const batch of sources.values()) batch.rows.sort((a,b)=>a.seq-b.seq)
    this.cache={files:new Set(files),hidden,sources}
    return this.cache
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
    const view:View={workspace:this.workspace,count:0,enabled:s.enabled,sources:[],hidden:[],pinned:[],fault:this.fault}
    for(const b of (await this.records(s)).sources.values()) {
      const hidden=s.hidden.has(b.id)
      const info=describe(b.id,b.created,b.child,b.rows)
      if (hidden) view.hidden.push({...info,title:'已隔离 · '+b.id.slice(0,8)})
      else {
        view.sources.push(info);view.count+=info.count
        if(s.pinned.size)for(const {text,digest,...row} of b.rows)if(s.pinned.has(row.id)){
          view.pinned.push({...row,title:info.title,excerpt:text.slice(0,180),offset:0,matched:[]})
        }
      }
    }
    view.sources.sort((a,b)=>b.time-a.time)
    view.pinned.sort((a,b)=>b.time-a.time)
    return view
  }
  async search(s:State,query:string,source?:string) {
    check(query.trim().length>0 && query.length<=240,'请输入不超过 240 字的检索词。')
    if(source!==undefined)verifyId(source)
    const ref=citationPattern.exec(query.trim())
    if(ref){
      const [,id,seq,anchor,lineNumber]=ref
      check(!source||source===id,'引用不在选定来源内。')
      const b=(await this.records(s)).sources.get(id)
      const entry=b?.rows.find(r=>r.id===anchor && String(r.seq)===seq)
      check(b && !s.hidden.has(id) && entry,'此引用不可用，或不属于当前工作区。')
      const {text,digest,...row}=entry
      const line=Number(lineNumber??1)
      let offset=0
      for(let i=1;i<line;i++){
        offset=text.indexOf('\n',offset)+1
        check(offset>0,'引用行号超出原文范围。')
      }
      return [{...row,title:describe(id,b.created,b.child,b.rows).title,excerpt:text.slice(offset,offset+300),offset,line,matched:[]}]
    }
    check(!/^\[[a-f0-9]{24}#/i.test(query.trim()),'引用格式不完整。')
    const data=await this.records(s)
    const active=[...data.sources.values()].filter(b=>!s.hidden.has(b.id))
    data.index??=new SearchIndex(active.flatMap(b=>b.rows))
    const titles=new Map(active.map(b=>[b.id,describe(b.id,b.created,b.child,b.rows).title]))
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
    const b=(await this.records(s)).sources.get(source)
    check(b && !s.hidden.has(source),'档案不可用。')
    const i=anchor?b.rows.findIndex(r=>r.id===anchor):0
    check(i>=0,'未找到这条原文。')
    const start=Math.max(0,i-2), end=i+3
    return {focus:b.rows[i].id,title:describe(b.id,b.created,b.child,b.rows).title,
      rows:b.rows.slice(start,end),earlier:b.rows[start-1]?.id,later:b.rows[end]?.id}
  }
  async capture(s:State,enabled:boolean) {
    if (s.enabled!==enabled) await this.change({op:'capture',enabled})
    s.enabled=enabled
    return this.status(s)
  }
  async manage(s:State,op:'hide'|'restore'|'purge',id:string) {
    verifyId(id)
    const known=(await this.records(s)).sources.has(id)
    check((known || (op==='purge'&&s.deleted.has(id))) && s.hidden.has(id)===(op!=='hide'),'档案状态已变化。')
    if (op==='purge') {
      const files=(await readdir(this.dir)).filter(f=>f.startsWith(id+'.')&&/^[a-f0-9]{24}\.[a-f0-9]{64}\.jsonl$/.test(f))
      for(const file of files) {
        const backup=join(this.dir,file+'.bak')
        try { await copyFile(join(this.dir,file),backup,constants.COPYFILE_EXCL) } catch(e) {
          if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e
        }
        check(hash(await readFile(backup,'utf8'))===file.split('.')[1],'备份校验失败，未清除原件。')
      }
      if(!s.deleted.has(id)) await this.change({op,id})
      s.deleted.add(id)
      for (const file of files) await unlink(join(this.dir,file))
      for (const file of await readdir(this.dir)) if (file.startsWith(id+'.') && /^[a-f0-9]{24}\.[a-f0-9]{64}\.jsonl\.bak$/.test(file)) await unlink(join(this.dir,file))
    } else {
      await this.change({op,id})
      if(op==='hide') s.hidden.add(id)
      else s.hidden.delete(id)
    }
    return this.status(s)
  }
}
