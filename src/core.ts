import { randomUUID } from 'node:crypto'
import { normalize, isAbsolute } from 'node:path'
import { Archive, describe, fingerprint } from './archive.js'
import { excerpts } from './recall.js'
import type { Caller } from './recall.js'
import type { RetrievalOptions } from './ranking.js'
import { canonical, check, collect, extract, hash, redact, sourceId } from './evidence.js'
import { answer, prepare } from './grounding.js'
import { prospect } from './prospective.js'
import type { Reader } from './grounding.js'
import type { Header, Event, Snapshot } from './evidence.js'
import type { Answer, Method, Payload, Route, Source } from './protocol.js'

export { Archive, canonical, collect, extract, hash, sourceId }
export { redact, Notice } from './evidence.js'
export { SearchIndex } from './search.js'
export { ProspectiveIndex,prospect } from './prospective.js'
export { indexFor } from './ranking.js'

export type Session = {
  header:Header; id:string; inheritedEventCount:number; seq:number
  requestHeader():{config:Route}|undefined
  readEvents(from?:number,to?:number):Promise<readonly Event[]>
}
export type Services = {
  agents?:{get(id:string):{model:{current():Route|undefined}}|undefined}
  llm?:Reader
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
const rootMatches = (cwd:string|undefined,path:string)=>!!cwd && isAbsolute(cwd) && normalize(cwd)===path
const moved = (events:readonly Event[])=>events.some(e=>e.type==='workspace-root/change')
const sameRoute=(a?:Route|null,b?:Route|null)=>!!a&&!!b&&a.provider===b.provider&&a.model===b.model

export class Notebook {
  private projects=new Map<string,Archive>()
  private offers=new Map<string,Offer>()
  private answers=new Map<string,{ticket:string; project:string; answer:Answer; expires:number; route:Route|null}>()
  private reading=new Map<AbortController,string>()
  private observed=new WeakMap<Session,Promise<Archive|null>>()
  private ignoredCalls=new WeakMap<Session,Set<string>>()
  private paused=new WeakSet<Session>()
  private pending=new Set<Promise<unknown>>()
  private writes=new Set<Promise<void>>()
  private lifetime=new AbortController()
  private reminded=new WeakMap<Session,Set<string>>()
  constructor(private ctx:Services,private home:string,private warn:()=>void,private retrieval:RetrievalOptions={}){}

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
    this.offers.clear();this.projects.clear();this.answers.clear()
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
  recall(agent:Caller,query:string,cancel:AbortSignal){
    return this.track(this.readForAgent(agent,query,AbortSignal.any([cancel,this.lifetime.signal])))
  }
  private async readForAgent(agent:Caller,query:string,signal:AbortSignal){
    const {session,id}=agent
    const owner=()=>this.ctx.agents?.get(id)===agent && this.ctx.sessions.get(id)===session && session.id===id
      && !session.header.origin && !session.header.parentSession
    check(owner(),'仅允许本项目主代理。')
    const {db,guard}=await this.scope(id,signal)
    guard()
    return db.run(signal,async s=>{
      const grant=s.recall
      const authorized=()=>owner() && sameRoute(grant?.route,session.requestHeader()?.config) && sameRoute(grant?.route,this.route(id))
      check(grant && authorized(),'未授权。')
      const scope=await db.shared(s,grant)
      guard();check(authorized(),'会话或授权已变化。')
      return excerpts(scope,query,s.pinned,db.visibleLinks(s,scope,grant),this.retrieval,s.settled)
    })
  }
  reminder(agent:Caller,route:Route,cancel:AbortSignal){
    const signal=AbortSignal.any([cancel,this.lifetime.signal])
    return this.track(this.dueForAgent(agent,route,signal).catch(()=>false))
  }
  private async dueForAgent(agent:Caller,route:Route,signal:AbortSignal){
    const {session,id}=agent
    if(session.header.origin||session.header.parentSession||session.id!==id||this.ctx.sessions.get(id)!==session||this.ctx.agents?.get(id)!==agent)return false
    const {db,guard}=await this.scope(id,signal)
    if(!await db.hasGrant())return false
    return db.run(signal,async s=>{
      const grant=s.recall
      if(!grant?.reminders||!sameRoute(grant.route,route))return false
      const scope=await db.shared(s,grant)
      guard()
      if(this.ctx.agents?.get(id)!==agent||!sameRoute(this.route(id),route))return false
      const seen=this.reminded.get(session)??new Set<string>()
      const due=prospect(scope,Date.now(),s.settled).segments.filter(seg=>!seen.has(seg.due!.id))
      if(!due.length)return false
      for(const seg of due)seen.add(seg.due!.id)
      this.reminded.set(session,seen)
      return true
    })
  }
  private route(id:string):Route|null {
    const current=this.ctx.agents?.get(id)?.model.current()
    return current?.model && current.provider && this.ctx.llm ? {model:current.model,provider:current.provider} : null
  }
  private invalidate(db:Archive){
    for(const [op,project] of this.reading)if(project===db.project)op.abort()
    for(const [id,record] of this.answers)if(record.project===db.project)this.answers.delete(id)
  }
  private async research(db:Archive,p:Payload,guard:()=>void,signal:AbortSignal){
    check(typeof p.query==='string' && p.query.trim() && !p.query.includes('\0'),'请输入有效问题。')
    check(Array.isArray(p.selected),'请先勾选来源。')
    const selected=p.selected.slice()
    const question=redact(p.query.trim())
    const op=new AbortController()
    const active=AbortSignal.any([op.signal,signal])
    this.reading.set(op,db.project)
    try{
      const {segments,trace,route,previousQuestion}=await db.run(active,async s=>{
        const scope=db.reuse(await db.selected(s,selected))
        guard()
        const route=p.route?this.route(p.sessionId):null
        if(p.route)check(sameRoute(route,p.route)&&sameRoute(route,s.route),'模型已变化或未授权，请刷新并确认。')
        let previous:Answer|undefined
        if(p.followUp!==undefined){
          const saved=this.answers.get(p.sessionId)
          check(saved && saved.project===db.project && saved.ticket===p.followUp && saved.expires>Date.now()
            && sameRoute(route,saved.route) && selected.length===saved.answer.selected.length
            && selected.every(id=>saved.answer.selected.includes(id)),'追问的来源或模型已变化，请重新提问。')
          previous=saved.answer
        }
        return {...prepare(scope,question,s.pinned,db.visibleLinks(s,scope),this.retrieval.maxExcerpts??(route?32:20),!!route,previous,this.retrieval,s.settled),route,previousQuestion:previous?.question}
      })
      guard();active.throwIfAborted()
      if(route)check(sameRoute(route,this.route(p.sessionId)),'模型已变化，请重新授权。')
      const result=await answer(question,selected,segments,active,route&&!trace.ambiguous?{reader:this.ctx.llm!,route}:undefined,previousQuestion,trace,this.retrieval.maxTokens)
      // Do not hold the archive lock across a model call. Recheck authorization and sources before publishing.
      return await db.run(active,async s=>{
        guard()
        if(route)check(sameRoute(route,this.route(p.sessionId))&&sameRoute(route,s.route),'授权或模型已变化，回答已丢弃。')
        const current=await db.selected(s,selected)
        const visible=db.visibleLinks(s,current)
        check(trace.links.every(l=>visible.some(v=>v.id===l.id)),'证据关系已变化，请重新提问。')
        guard();active.throwIfAborted()
        for(const [id,item] of this.answers)if(item.expires<=Date.now())this.answers.delete(id)
        this.answers.delete(p.sessionId)
        if(!result.claims.length||trace.ambiguous)return result
        const ticket=randomUUID()
        this.answers.set(p.sessionId,{ticket,project:db.project,answer:result,expires:Date.now()+1_800_000,route})
        return {...structuredClone(result),ticket}
      })
    }finally{this.reading.delete(op)}
  }
  private async dispatch(method:Method,p:Payload,signal:AbortSignal){
    signal.throwIfAborted()
    check(p && typeof p.sessionId==='string' && p.sessionId.length<=256,'缺少当前会话。')
    const {db,guard}=await this.scope(p.sessionId,signal)
    guard()
    const query=this.ctx.sessionQuery
    if(method==='ask')return this.research(db,p,guard,signal)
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
        case 'settle':{
          const saved=this.answers.get(p.sessionId)
          check(saved && saved.ticket===p.ticket && saved.project===db.project && saved.expires>Date.now(),'请重新查看约定。')
          check(typeof p.enabled==='boolean' && typeof p.dueId==='string' && saved.answer.claims.some(c=>c.due?.id===p.dueId),'请选择有效的约定。')
          await db.selected(s,saved.answer.selected)
          guard()
          const view=await db.settle(s,p.dueId,p.enabled)
          this.answers.delete(p.sessionId)
          return view
        }
        case 'share':{
          if(p.enabled===false)return db.share(s,null)
          const route=this.route(p.sessionId)
          check(p.enabled===true && route && sameRoute(p.route,route) && p.confirm==='授权主代理','请核对主代理模型并确认。')
          check(Array.isArray(p.selected) && Array.isArray(p.versions) && p.versions.length===p.selected.length,'请核对来源。')
          const scope=await db.selected(s,p.selected)
          const sources=scope.map(({id,rows},i)=>{
            const version=fingerprint(rows)
            check(rows.length && version===p.versions![i],'来源已变化，请刷新并重新确认。')
            return {id,count:rows.length,end:rows.at(-1)!.seq,version}
          })
          guard();check(sameRoute(route,this.route(p.sessionId)),'模型已变化，请重新确认。')
          const available=db.visibleLinks(s,scope).map(l=>l.id)
          const links=p.links??[]
          check(Array.isArray(links)&&links.every(id=>available.includes(id)),'授权关系已变化，请刷新。')
          return db.share(s,{route,sources,links,reminders:p.reminders===true})
        }
        case 'relate':{
          const saved=this.answers.get(p.sessionId)
          check(saved && saved.ticket===p.ticket && saved.project===db.project && saved.expires>Date.now(),'回答已过期，请重新提问。')
          check(p.confirm==='确认关联','请先核对引文。')
          const view=await db.relate(s,saved.answer,p.relation,guard)
          this.invalidate(db)
          return view
        }
        case 'unrelate':{
          check(typeof p.linkId==='string'&&p.confirm===`撤销 ${p.linkId}`,'请确认要撤销的关系。')
          const view=await db.unrelate(s,p.linkId)
          this.invalidate(db)
          return view
        }
        case 'model':{
          const route=this.route(p.sessionId)
          return {route,authorized:sameRoute(route,s.route),grant:s.route}
        }
        case 'authorize':{
          const route=this.route(p.sessionId)
          check(typeof p.enabled==='boolean' && (!p.enabled||sameRoute(p.route,route)),'请核对当前模型。')
          this.invalidate(db)
          await db.setRoute(s,p.enabled?route:null)
          return {route,authorized:sameRoute(route,s.route),grant:s.route}
        }
        case 'addText':return db.addText(s,p.title!,p.text!)
        case 'saveNote':{
          const saved=this.answers.get(p.sessionId)
          check(saved && saved.ticket===p.ticket && saved.project===db.project && saved.expires>Date.now(),'回答已过期，请重新提问。')
          const view=await db.saveNote(s,saved.answer)
          this.answers.delete(p.sessionId)
          return view
        }
        case 'promote':
          check(typeof p.source==='string'&&p.confirm===`晋升 ${p.source}`,'请先审核笔记，再确认晋升。')
          return db.promote(s,p.source)
        case 'status':return db.status(s)
        case 'capture':check(typeof p.enabled==='boolean','无效的设置。');return db.capture(s,p.enabled)
        case 'pin':
          check(typeof p.source==='string' && typeof p.anchor==='string' && typeof p.enabled==='boolean','请指定原文。')
          return db.pin(s,p.source,p.anchor,p.enabled)
        case 'search':check(typeof p.query==='string','请输入检索词。');return db.search(s,p.query,p.source)
        case 'read':check(typeof p.source==='string','请选择档案。');return db.read(s,p.source,p.anchor)
        case 'hide': case 'restore': case 'purge':
          check(typeof p.source==='string' && (method!=='purge'||p.confirm===`清除 ${p.source}`),'请确认清除档案。')
          this.invalidate(db)
          return db.manage(s,method,p.source)
        default: throw new Error('Unknown method')
      }
    })
  }
}
