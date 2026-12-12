import { randomUUID } from 'node:crypto'
import { normalize, isAbsolute } from 'node:path'
import { Archive, describe } from './archive.js'
import { canonical, check, collect, extract, hash, sourceId } from './evidence.js'
import type { Header, Event, Snapshot } from './evidence.js'
import type { Method, Payload, Source, Evidence } from './protocol.js'

export { Archive, canonical, collect, extract, hash, sourceId }
export { redact, Notice } from './evidence.js'
export { SearchIndex } from './search.js'

export type Session = {
  header:Header; id:string; inheritedEventCount:number; seq:number
  readEvents(from?:number,to?:number):Promise<readonly Event[]>
}
export type Services = {
  sessions:{get(id:string):Session|undefined}
  workingDirectory:{get(session:Session):string; host(session:Session):unknown}
  sessionQuery:{
    listSessions(signal?:AbortSignal):Promise<{header:Header;formatStatus?:string}[]>
    readSession(id:string):Promise<Snapshot>
    observeSession(id:string,options:{signal:AbortSignal;projectionMode:'none'}):Promise<{
      header:Header; cursor:number; data:Pick<Session,'readEvents'>; [Symbol.dispose]():void
    }>
  }
}
type Offer = {expires:number; ticket:string; project:string; candidates:Map<string,{session:string;version:string}>}
const fingerprint = (rows:Evidence[])=>hash(rows.map(r=>r.digest).join(''))
const rootMatches = (cwd:string|undefined,path:string)=>!!cwd && isAbsolute(cwd) && normalize(cwd)===path
const moved = (events:readonly Event[])=>events.some(e=>e.type==='workspace-root/change')

export class Notebook {
  private projects=new Map<string,Archive>()
  private offers=new Map<string,Offer>()
  private observed=new WeakMap<Session,Promise<Archive|null>>()
  private ignoredCalls=new WeakMap<Session,Set<string>>()
  private paused=new WeakSet<Session>()
  private pending=new Set<Promise<unknown>>()
  private writes=new Set<Promise<void>>()
  private lifetime=new AbortController()
  constructor(private ctx:Services,private home:string,private warn:()=>void){}

  private archive(path:string){
    let db=this.projects.get(path)
    if (!db) {db=new Archive(this.home,path);this.projects.set(path,db)}
    return db
  }
  private assertLocal(session:Session) {
    const current=this.ctx.workingDirectory.get(session)
    check(!this.ctx.workingDirectory.host(session)&&session.header.cwd&&rootMatches(session.header.cwd,normalize(current)),
      '当前会话已切换工作区或执行主机，请在原项目新建会话。')
  }
  private async resolve(session:Session){
    this.assertLocal(session)
    const path=await canonical(session.header.cwd)
    check(rootMatches(session.header.cwd,path),'工作区路径发生变化，请重新打开项目。')
    return this.archive(path)
  }
  private track<T>(task:Promise<T>){
    this.pending.add(task)
    const end=()=>this.pending.delete(task)
    task.then(end,end)
    return task
  }
  async drain(){await Promise.allSettled([...this.writes])}
  async dispose(){
    this.lifetime.abort()
    await Promise.allSettled([...this.pending])
    await this.drain()
    this.offers.clear();this.projects.clear()
  }
  observe(session:Session,event:Event) {
    if(this.lifetime.signal.aborted || event.seq<session.inheritedEventCount) return
    if(event.type==='workspace-root/change') {this.paused.add(session);this.offers.delete(session.id);return}
    if(this.paused.has(session)||!session.header.cwd||!['user/message','assistant/message','tool/call','tool/result'].includes(event.type))return
    let observer=this.observed.get(session)
    if(!observer){
      observer=this.resolve(session)
      this.observed.set(session,observer)
    }
    const task=observer.then(async db=>{
      if(!db || this.paused.has(session)||!await db.configured())return
      const ignored=this.ignoredCalls.get(session)??new Set<string>()
      this.ignoredCalls.set(session,ignored)
      try {
        await db.run(new AbortController().signal, async s=>{
          if(!s.enabled||this.paused.has(session))return
          if(!this.checked.has(session)) {
            if(moved(await session.readEvents(0,event.seq))){this.paused.add(session);return}
            this.checked.add(session)
          }
          this.assertLocal(session)
          const row=extract(db.project,session.header,event,ignored)
          if(row)await db.store(s,session.header,[row])
        })
      } catch(error) {db.fault=true;throw error}
    }).catch(()=>{if(!this.lifetime.signal.aborted)this.warn()})
    this.writes.add(task)
    task.then(()=>this.writes.delete(task),()=>this.writes.delete(task))
  }
  private checked=new WeakSet<Session>()
  // Reading a conversation from the sidebar does not necessarily activate its Agent.
  private async scope(id:string,signal:AbortSignal) {
    const live=this.ctx.sessions.get(id)
    if(live){
      const db=await this.resolve(live)
      if(!this.checked.has(live)) {
        if(moved(await live.readEvents(0,live.seq)))this.paused.add(live)
        this.checked.add(live)
      }
      return {db,guard:()=>{
        signal.throwIfAborted()
        check(this.ctx.sessions.get(id)===live && !this.paused.has(live),'会话已变化，请在原工作区新建会话。')
        this.assertLocal(live)
      }}
    }
    const observation=await this.ctx.sessionQuery.observeSession(id,{signal,projectionMode:'none'})
    try {
      const {header,cursor,data}=observation
      const path=await canonical(header.cwd)
      check(header.id===id && rootMatches(header.cwd,path) && !moved(await data.readEvents(0,cursor+1)),
        '旧会话的工作区不明确，请在原项目新建会话。')
      return {db:this.archive(path),guard:()=>{
        signal.throwIfAborted()
        check(!this.ctx.sessions.get(id),'会话刚刚激活，请刷新后重试。')
      }}
    } finally {observation[Symbol.dispose]()}
  }
  request(method:string,payload:unknown,cancel:AbortSignal){
    const signal=AbortSignal.any([cancel,this.lifetime.signal])
    return this.track(this.dispatch(method as Method,payload as Payload,signal))
  }
  private async dispatch(method:Method,p:Payload,signal:AbortSignal){
    signal.throwIfAborted()
    check(p && typeof p.sessionId==='string' && p.sessionId.length<=256,'缺少当前会话。')
    const {db,guard}=await this.scope(p.sessionId,signal)
    guard()
    const query=this.ctx.sessionQuery
    if(method==='preview') {
      const excluded=await db.run(signal,async s=>new Set([...s.deleted,...s.hidden]))
      for (const [id,o] of this.offers) if(o.expires<=Date.now())this.offers.delete(id)
      const offer:Offer={ticket:randomUUID(),project:db.project,expires:Date.now()+600_000,candidates:new Map()}
      const sources:Source[]=[]
      let skipped=0
      for(const {header,formatStatus} of await query.listSessions(signal)){
        guard()
        if (!rootMatches(header.cwd,db.workspace))continue
        const id=sourceId(db.project,header.id)
        if(excluded.has(id))continue
        if(formatStatus==='migration-required'){skipped++;continue}
        try {
          const snap=await query.readSession(header.id)
          if(snap.session.id!==header.id || !rootMatches(snap.session.cwd,db.workspace)||moved(snap.events)){skipped++;continue}
          const rows=collect(db.project,snap)
          if(!rows.length)continue
          sources.push(describe(id,header.createdAt,header.origin==='subagent',rows))
          offer.candidates.set(id,{session:header.id,version:fingerprint(rows)})
        }catch{skipped++}
      }
      guard()
      this.offers.set(p.sessionId,offer)
      return {ticket:offer.ticket,sources,skipped}
    }
    if(method==='import') {
      const offer=this.offers.get(p.sessionId)
      check(offer && offer.ticket===p.ticket && offer.project===db.project && offer.expires>Date.now(),'预览已过期，请重新预览。')
      check(Array.isArray(p.selected)&&p.selected.length>0&&p.selected.every(id=>offer.candidates.has(id)),'请仅选择预览中的会话。')
      this.offers.delete(p.sessionId)
      for (const id of new Set(p.selected)) {
        guard()
        const candidate=offer.candidates.get(id)!
        const snap=await query.readSession(candidate.session)
        check(snap.session.id===candidate.session && rootMatches(snap.session.cwd,db.workspace)&&!moved(snap.events),'会话归属已变化，请重新预览。')
        const rows=collect(db.project,snap)
        check(candidate.version===fingerprint(rows),'会话有新内容，请重新预览。已存档的记录不会重复写入。')
        await db.run(signal,async s=>{guard();await db.store(s,snap.session,rows)})
      }
      return db.run(signal,s=>db.status(s))
    }
    return db.run<unknown>(signal,async s=>{
      guard()
      switch(method){
        case 'status':return db.status(s)
        case 'capture':check(typeof p.enabled==='boolean','无效的设置。');return db.capture(s,p.enabled)
        case 'pin':
          check(typeof p.source==='string' && typeof p.anchor==='string' && typeof p.enabled==='boolean','请指定原文。')
          return db.pin(s,p.source,p.anchor,p.enabled)
        case 'search':check(typeof p.query==='string','请输入检索词。');return db.search(s,p.query,p.source)
        case 'read':check(typeof p.source==='string','请选择档案。');return db.read(s,p.source,p.anchor)
        case 'hide': case 'restore': case 'purge':
          check(typeof p.source==='string' && (method!=='purge'||p.confirm===`清除 ${p.source}`),'请确认清除档案。')
          return db.manage(s,method,p.source)
        default: throw new Error('Unknown method')
      }
    })
  }
}
