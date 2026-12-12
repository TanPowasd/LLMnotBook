import { useEffect, useRef, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import { ArchiveRestore, ArrowLeft, ArrowUpRight, BookOpen, Check, ChevronDown, ChevronUp, Copy, FileText, FolderOpen, Import, LoaderCircle, LockKeyhole, NotebookTabs, RefreshCw, Search, ShieldOff, Star, Trash2, X } from 'lucide-react'
import { channel, plugin, citation, citationPattern } from './protocol.js'
import type { Answer, Hit, Method, Passage, Payload, Preview, Reply, Role, Source, View } from './protocol.js'
import { Study, Notes, Claims, sourceKind, DecisionLinks } from './study.js'
import styles from './style.css'

type Client = {
  effect(fn:()=>()=>unknown,label:string):unknown
  inject(deps:string[],ready:(scope:{on:(name:string,fn:(id:string,cmd:string,result:{kind:string})=>void)=>void})=>void):void
  connection:{rpc:{call(channel:string,method:string,body:Payload,signal:AbortSignal):Promise<{ok:true;value:unknown}|{ok:false;error:{message:string}}>}}
  sidebarRight:{openTabIn(id:string,kind:string):void}
  sidebarRightTabs:{register(data:object):()=>void}
  slots:{inject(name:string,ready:()=>unknown):unknown;register(spec:object,render:ComponentType<{sessionId:string}>):unknown}
}
type Request = <K extends Method>(method:K,args:Payload,signal:AbortSignal)=>Promise<Reply[K]>
const roleLabel:Record<Role,string>={user:'用户',assistant:'助手',call:'调用',result:'工具结果',delegate:'委派',document:'文档',note:'已确认笔记'}
const date = (time:number)=>new Date(time).toLocaleString('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false})
const bytes = (n:number)=> n<1024?`${n} B`:n<1048576?`${(n/1024).toFixed(1)} KB`:`${(n/1048576).toFixed(1)} MB`
function label(s:Source){return `${sourceKind(s)} · ${date(s.time)} · ${s.count} 条 · ${bytes(s.bytes)}`}
function highlight(text:string,terms:string[]){
  if(!terms.length)return text
  const keys=terms.map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))
  return text.split(new RegExp(`(${keys.join('|')})`,'gi')).map((s,i)=>i%2?<mark key={i}>{s}</mark>:s)
}
function original(text:string,terms:string[],line?:number){
  if(!line||!text.includes('\n'))return highlight(text,terms)
  let start=0
  for(let i=1;i<line;i++)start=text.indexOf('\n',start)+1
  const end=text.indexOf('\n',start)
  return <>{text.slice(0,start)}<span className="ln-line">{highlight(text.slice(start,end<0?undefined:end),terms)}</span>{end<0?'':text.slice(end)}</>
}
function Icon({title,action,children,disabled=false}:{title:string;action:()=>void;children:ReactNode;disabled?:boolean}){
  return <button type="button" className="ln-icon" aria-label={title} title={title} onClick={action} disabled={disabled}>{children}</button>
}
function Panel({sessionId,request}:{sessionId:string;request:Request}) {
  const [view,setView]=useState<View>()
  const [preview,setPreview]=useState<Preview>()
  const [selected,setSelected]=useState<string[]>([])
  const [page,setPage]=useState<'study'|'find'|'sources'|'notes'|'hidden'>('study')
  const [scope,setScope]=useState<string[]>([])
  const [question,setQuestion]=useState('')
  const [answer,setAnswer]=useState<Answer>()
  const [model,setModel]=useState<Reply['model']>()
  const choose=(ids:string[])=>{setScope(ids);setAnswer(undefined);setError('')}
  const [query,setQuery]=useState('')
  const [source,setSource]=useState('')
  const [hits,setHits]=useState<Hit[]>()
  const [passage,setPassage]=useState<Passage>()
  const [matches,setMatches]=useState<string[]>([])
  const [line,setLine]=useState<number>()
  const [busy,setBusy]=useState<Method>()
  const [error,setError]=useState('')
  const [purge,setPurge]=useState('')
  const [copied,setCopied]=useState('')
  const active=useRef<AbortController|null>(null)
  const focus=useRef<HTMLElement>(null)
  const input=useRef<HTMLInputElement>(null)
  async function run<K extends Method>(method:K,params:Omit<Payload,'sessionId'>,done:(reply:Reply[K])=>void){
    active.current?.abort()
    const op=active.current=new AbortController()
    setBusy(method); setError('')
    try {
      const reply=await request(method,{...params,sessionId},op.signal)
      if(!op.signal.aborted)done(reply)
    } catch(err){
      if(!op.signal.aborted){
        if(method==='ask' && params.route || method==='authorize')setModel(undefined)
        setError(err instanceof Error?err.message:'请求失败，请重试。')
      }
    }
    finally {if(!op.signal.aborted)setBusy(undefined)}
  }
  function refresh(v:View){
    setView(v);setHits(undefined);setPurge('');setPreview(undefined);setPassage(undefined)
    if(!v.sources.some(s=>s.id===source))setSource('')
    setScope(ids=>ids.filter(id=>v.sources.some(s=>s.id===id)))
    setAnswer(undefined)
  }
  const reload=()=>run('status',{},v=>{refresh(v);void run('model',{},setModel)})
  useEffect(()=>{void reload();return ()=>active.current?.abort()},[sessionId])
  useEffect(()=>{if(passage)(focus.current?.querySelector('.ln-line')??focus.current)?.scrollIntoView({block:'center'})},[passage])
  const open=(source:string,anchor?:string,terms:string[]=[],line?:number)=>run('read',{source,anchor},data=>{setMatches(terms);setLine(line);setPassage(data);setCopied('')})
  const search=()=>run('search',{query:query.trim(),source:source||undefined},results=>{
    setHits(results)
    if(citationPattern.test(query.trim()) && results.length===1)void open(results[0].source,results[0].id,[],results[0].line)
  })
  const pick=()=>run('preview',{},v=>{setPreview(v);setSelected(v.sources.map(s=>s.id))})
  const update=(tab:typeof page)=>{setPage(tab);setPreview(undefined);setPassage(undefined);setPurge('');setError('')}
  const project=view?.workspace.split(/[\\/]/).filter(Boolean).at(-1) || view?.workspace
  const all=preview?.sources??[]
  const chosen=all.filter(s=>selected.includes(s.id))
  const pinned=new Set(view?.pinned.map(r=>r.id))
  const favorites=view?.pinned.filter(r=>!source||source===r.source)??[]
  const busyText=busy==='preview'?'读取项目历史…':busy==='import'?'正在归档…':busy==='search'?'检索原文…':busy==='ask'?'正在核对所选来源…':'正在读取…'
  return <div className="ln-book"><style>{styles}</style>
    <header><div className="ln-row"><NotebookTabs className="ln-accent"/><strong>项目笔记本</strong><span className="ln-fill"/>
      <Icon title="刷新档案" disabled={!!busy} action={reload}><RefreshCw/></Icon>
      <Icon title="预览导入" disabled={!!busy||!view} action={pick}><Import/></Icon></div>
      {view&&<div className="ln-meta" title={view.workspace}><FolderOpen/><span className="ln-clip">{project}</span><span>· {view.sources.length} 个来源 · {view.count} 条</span></div>}
    </header>
    {view&&<nav>{(['study','sources','notes','find','hidden'] as const).map((id,i)=><button key={id} aria-pressed={page===id&&!preview&&!passage} disabled={!!busy} onClick={()=>update(id)}>{['问答','来源','笔记','检索','隔离区'][i]}{id==='hidden'&&!!view.hidden.length?` ${view.hidden.length}`:''}</button>)}</nav>}
    {view?.fault&&<div className="ln-error">存在未归档的记录，请重新预览导入。</div>}
    {view?.linkFault&&<div className="ln-error">决策日志校验失败，已停用关联。原文仍可查阅，请先备份并检查日志。</div>}
    {error&&<div className="ln-error" role="alert">{error}<Icon title="重试加载" action={reload}><RefreshCw/></Icon></div>}
    {busy&&<div className="ln-wait" role="status"><LoaderCircle/>{busyText}<span className="ln-fill"/><Icon title="取消" action={()=>{active.current?.abort();setBusy(undefined);if(busy==='import')void reload()}}><X/></Icon></div>}
    <div className="ln-scroll" key={preview?'preview':passage?'passage':page} aria-busy={!!busy} inert={!!busy}>
    {preview?<>
      <div className="ln-row"><Icon title="返回" action={()=>setPreview(undefined)}><ArrowLeft/></Icon><strong>导入历史</strong><span className="ln-fill"/>
        <button onClick={()=>setSelected(selected.length===all.length?[]:all.map(s=>s.id))}>{selected.length===all.length?'取消全选':'全选'}</button></div>
      <p className="ln-note">仅保存本机脱敏副本。删除 DSH 会话后，档案仍会保留。</p>
      {!!preview.skipped&&<p className="ln-note">已跳过 {preview.skipped} 个切换过工作区或不可读的会话。</p>}
      {all.map(s=><label key={s.id} className="ln-item"><input type="checkbox" checked={selected.includes(s.id)} onChange={e=>setSelected(e.target.checked?[...selected,s.id]:selected.filter(id=>id!==s.id))}/><span><b>{s.title}</b><small>{label(s)}</small></span></label>)}
      {!all.length&&<div className="ln-empty">本工作区没有可导入的会话</div>}
    </>:passage?<>
      <div className="ln-row"><Icon title="返回" action={()=>setPassage(undefined)}><ArrowLeft/></Icon><strong className="ln-clip">{passage.title}</strong></div>
      {passage.earlier&&<button className="ln-more" onClick={()=>open(passage.rows[0].source,passage.earlier)}><ChevronUp/>更早的记录</button>}
      {passage.rows.map(r=><article key={r.id} ref={passage.focus===r.id?focus:null} data-focus={r.id===passage.focus}>
        <div className="ln-meta"><b>{roleLabel[r.role]}</b><span>{date(r.time)}</span><span className="ln-fill"/><span>#{r.seq}{passage.focus===r.id&&line?` · L${line}`:''}</span>
          <Icon title={pinned.has(r.id)?'取消收藏':'收藏原文'} action={()=>run('pin',{source:r.source,anchor:r.id,enabled:!pinned.has(r.id)},setView)}><Star fill={pinned.has(r.id)?'currentColor':'none'}/></Icon>
          <Icon title="复制引用与原文" action={async()=>{try{await navigator.clipboard.writeText(`${citation(r,passage.focus===r.id?line:undefined)}\n${r.text}`);setCopied(r.id)}catch{setError('无法复制，请选择原文。')}}}>{copied===r.id?<Check/>:<Copy/>}</Icon></div>
        <pre>{original(r.text,matches,passage.focus===r.id?line:undefined)}</pre>{r.incomplete&&<small>记录可能不完整，或包含未保存的附件。</small>}
        {r.role==='note'&&view&&<Claims view={view} open={open} claims={view.notes.find(n=>n.id===r.source)?.claims.slice(r.seq,r.seq+1)??[]}/>}
      </article>)}
      {passage.later&&<button className="ln-more" onClick={()=>open(passage.rows[0].source,passage.later)}><ChevronDown/>更晚的记录</button>}
    </>:view&&<>
      {page==='study'&&<Study {...{view,run,open,pick,refresh,question,setQuestion,answer,setAnswer,model,setModel,choose}} selected={scope} notes={()=>update('notes')}/>}
      {page==='notes'&&<Notes {...{view,run,open,refresh,choose}} study={()=>update('study')}/>}
      {page==='sources'&&<DecisionLinks {...{view,run,open,refresh}} links={view.links}/>}
      {page==='find'&&<><form onSubmit={e=>{e.preventDefault();if(query.trim())void search()}}>
        <input type="search" ref={input} aria-label="搜索原文" placeholder="搜索原文或粘贴引用…" maxLength={240} value={query} onChange={e=>{const value=e.target.value;setQuery(citationPattern.exec(value)?.[0]??value);setHits(undefined)}}/>
        <button className="ln-icon" aria-label="搜索" title="搜索" disabled={!query.trim()}><Search/></button>
      </form>
      {!!view.sources.length&&<select aria-label="检索范围" value={source} onChange={e=>{setSource(e.target.value);setHits(undefined)}}><option value="">全部项目来源</option>{view.sources.map(s=><option key={s.id} value={s.id}>{s.title}</option>)}</select>}
      {hits&&<div className="ln-note">{hits.length?`相关记录 · ${hits.length===40?'前 40':hits.length} 条`:'没有找到可核对的证据'}</div>}
      {!hits&&!!favorites.length&&<div className="ln-note">已收藏 · {favorites.length}</div>}
      {(hits??favorites).map(h=><button key={h.id} className="ln-hit" onClick={()=>open(h.source,h.id,h.matched,h.line)}><div className="ln-meta">{pinned.has(h.id)&&<Star fill="currentColor" className="ln-accent"/>}<b>{roleLabel[h.role]}</b>{date(h.time)} · #{h.seq}{h.line?` · L${h.line}`:''}<span className="ln-fill"/><ArrowUpRight/></div><div>{h.offset>0?'…':''}{highlight(h.excerpt,h.matched)}</div>{!h.excerpt.startsWith(h.title)&&<small className="ln-clip">{h.title}</small>}</button>)}
      {!hits&&!!view.sources.length&&<div className="ln-note">最近来源</div>}</>}
      {(page==='sources'||(page==='find'&&!hits))&&<>
        {!view.sources.length&&<div className="ln-empty"><BookOpen/><strong>还没有项目档案</strong><button className="ln-main" onClick={pick}><Import/>预览历史会话</button></div>}
        {view.sources.filter(s=>page==='sources'||!source||s.id===source).slice(0,page==='find'?5:undefined).map(s=><div key={s.id} className="ln-item"><FileText/><button className="ln-title" onClick={()=>open(s.id)}><b>{s.title}</b><small>{label(s)}</small></button>
          {page==='sources'?<Icon title="移入隔离区" action={()=>run('hide',{source:s.id},refresh)}><ShieldOff/></Icon>:<Icon title="在此来源中搜索" action={()=>{setSource(s.id);input.current?.focus()}}><Search/></Icon>}</div>)}
      </>}
      {page==='hidden'&&<>{!view.hidden.length&&<div className="ln-empty">隔离区为空</div>}
        {view.hidden.map(s=><div key={s.id}><div className="ln-item"><span className="ln-fill"><b>{s.title}</b><small>{label(s)}</small></span><Icon title="恢复来源" action={()=>run('restore',{source:s.id},refresh)}><ArchiveRestore/></Icon><Icon title="永久清除" action={()=>setPurge(s.id)}><Trash2/></Icon></div>
          {purge===s.id&&<div className="ln-error">永久清除此来源、关联的 {s.dependents??0} 条笔记和对应插件备份，并阻止再次导入。DSH 原会话不受影响。<div className="ln-row"><button onClick={()=>setPurge('')}>取消</button><button className="ln-danger" onClick={()=>run('purge',{source:s.id,confirm:`清除 ${s.id}`},refresh)}>确认永久清除</button></div></div>}</div>)}
      </>}
    </>}
    </div>
    {preview?<footer><span>{chosen.length} 项 · {bytes(chosen.reduce((sum,s)=>sum+s.bytes,0))}</span><span className="ln-fill"/><button className="ln-main" disabled={!chosen.length||!!busy} onClick={()=>run('import',{ticket:preview.ticket,selected},v=>{refresh(v);choose(selected.length<=12?selected:[]);setPage('study')})}>确认导入</button></footer>:
      view&&<footer><LockKeyhole/>本地存储<span className="ln-fill"/><label className="ln-row"><input type="checkbox" role="switch" checked={view.enabled} disabled={!!busy} onChange={e=>run('capture',{enabled:e.target.checked},refresh)}/>自动归档新记录</label></footer>}
  </div>
}

export const inject=['slots','sidebarRightTabs','sidebarRight','connection']
export function apply(ctx:Client){
  const kind='llmnotbook'
  const request:Request=async <K extends Method>(method:K,params:Payload,signal:AbortSignal)=>{
    const r=await ctx.connection.rpc.call(channel,method,params,signal)
    if(!r.ok)throw new Error(r.error.message)
    return r.value as Reply[K]
  }
  const open=(id:string)=>ctx.sidebarRight.openTabIn(id,kind)
  ctx.effect(()=>ctx.sidebarRightTabs.register({id:plugin,kind,priority:'extension',title:()=> '项目笔记本',
    guide:[{id:kind,order:55,title:()=> '项目笔记本',description:()=> '来源问答与原文引用',icon:NotebookTabs}]}),'llmnotbook: tab')
  ctx.slots.inject('sidebar.right.pane.tab',()=>ctx.slots.register({name:'sidebar.right.pane.tab',key:plugin},
    ({sessionId})=><Panel key={sessionId} sessionId={sessionId} request={request}/>))
  ctx.slots.inject('conversation.session.header.actions',()=>ctx.slots.register({name:'conversation.session.header.actions',id:plugin,order:50},
    ({sessionId})=><button title="项目笔记本" aria-label="项目笔记本" onClick={()=>open(sessionId)} style={{display:'inline-flex',alignItems:'center',padding:5,color:'inherit',border:0,background:'transparent',cursor:'pointer'}}><NotebookTabs size={17}/></button>))
  ctx.inject(['commandUi'],scope=>scope.on('command/executed',(id,cmd,result)=>{if(cmd==='notebook'&&result.kind==='success')open(id)}))
}
