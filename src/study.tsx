import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, BookMarked, Bot, Check, FilePlus2, Files, Import, Library, LockKeyhole, MessageSquare, Plus, Search, ShieldOff, Sparkles, SquarePen, X } from 'lucide-react'
import { citation, claimLabels, linkLabels, slotLabels } from './protocol.js'
import type { Answer, Claim, DecisionLink, LinkKind, Method, Payload, Point, Reference, Reply, Route, Source, View } from './protocol.js'

type Run = <K extends Method>(method:K,params:Omit<Payload,'sessionId'>,done:(v:Reply[K])=>void)=>Promise<void>
type Open = (source:string,anchor?:string,terms?:string[],line?:number)=>unknown
type Props = {
  view:View; run:Run; open:Open; pick:()=>void; refresh:(v:View)=>void
  selected:string[]; choose:(ids:string[])=>void
  answer?:Answer; setAnswer:(a?:Answer)=>void
  question:string; setQuestion:(s:string)=>void
  notes:()=>void; model?:Reply['model']; setModel:(m:Reply['model'])=>void
}
export function sourceKind(s:Source){return s.kind==='document'?'文档':s.kind==='note'?'已确认笔记':s.child?'子代理':'会话'}
const modelName=(r:Route)=>`${r.provider} / ${r.model}`
function pointLabel(view:View,p:Point){
  return `${view.sources.find(s=>s.id===p.source)?.title??'来源'} · #${p.seq} · L${p.line}`
}

export function DecisionLinks({view,run,refresh,open,links}:Pick<Props,'view'|'run'|'refresh'|'open'>&{links:DecisionLink[]}){
  const [removing,setRemoving]=useState('')
  if(!links.length)return null
  const point=(p:Point)=><button className="ln-point" onClick={()=>open(p.source,p.anchor,[],p.line)}>{pointLabel(view,p)}<ArrowUpRight/></button>
  return <section className="ln-links"><strong>已确认的关系 · {links.length}</strong>
    {links.map(l=><div key={l.id} className="ln-edge">
      {point(l.from)}<b>{l.kind==='supports'?'为下条提供依据':linkLabels[l.kind]}</b>{point(l.to)}
      <div className="ln-row"><small className="ln-fill">{l.effectiveOn?`${l.effectiveOn} 生效`:'生效日期未知'} · {new Date(l.recordedAt).toLocaleDateString('zh-CN')} 记录</small>
        {removing!==l.id?<button onClick={()=>setRemoving(l.id)}>撤销关系</button>:<><button onClick={()=>setRemoving('')}>取消</button>
          <button className="ln-danger" onClick={()=>run('unrelate',{linkId:l.id,confirm:`撤销 ${l.id}`},refresh)}>确认撤销</button></>}
      </div></div>)}
  </section>
}

function LinkEditor({answer,run,refresh,view}:Pick<Props,'run'|'refresh'|'view'>&{answer:Answer}){
  const [from,setFrom]=useState(0),[to,setTo]=useState(1)
  const [kind,setKind]=useState<LinkKind>('supports')
  const [day,setDay]=useState('')
  const refs=answer.claims.flatMap(c=>c.refs).flatMap((r,index)=>r.quote.split('\n').map((quote,i)=>({...r,index,quote,line:r.line+i}))).filter(r=>r.quote.trim())
  if(!answer.ticket || refs.length<2)return null
  const field=(label:string,value:number,change:(i:number)=>void)=><label>{label}
    <select aria-label={label} value={value} onChange={e=>change(Number(e.target.value))}>
      {refs.map((r,i)=><option key={i} value={i}>{r.index+1}. L{r.line} · {r.quote.slice(0,50)} · {pointLabel(view,r)}</option>)}
    </select><span className="ln-preview-quote">{refs[value].quote}</span></label>
  const same=refs[from].anchor===refs[to].anchor && refs[from].line===refs[to].line
  return <details className="ln-links"><summary>关联两条引文</summary>
    <div className="ln-edge">
      {field(kind==='replaces'?'新决定':kind==='supports'?'依据':'第一条引文',from,setFrom)}
      <select aria-label="关系类型" value={kind} onChange={e=>setKind(e.target.value as LinkKind)}>
        <option value="supports">为下条提供依据</option><option value="replaces">替代下条决定</option><option value="conflicts">与下条冲突</option>
      </select>
      {field(kind==='replaces'?'旧决定':kind==='supports'?'对应决定':'第二条引文',to,setTo)}
      <div className="ln-row"><label>生效日期（可选） <input type="date" value={day} onChange={e=>setDay(e.target.value)}/></label></div>
      <small>{same?'请选择两处不同的原文。':'核对对象、环境及关联方向。只保存行号和关系，可在「来源」撤销。'}</small>
      <button className="ln-main" disabled={same} onClick={()=>run('relate',{ticket:answer.ticket,confirm:'确认关联',relation:{kind,from:refs[from].index,to:refs[to].index,fromLine:refs[from].line,toLine:refs[to].line,effectiveOn:day||undefined}},refresh)}>确认关联</button>
    </div></details>
}

export function Claims({claims,open,view,selectTask,settle}:{claims:Claim[];open:Open;view:View;selectTask?:(r:Reference)=>void;settle?:(id:string,enabled:boolean)=>void}){
  let number=0
  const cite=(r:Reference)=>{
    const n=++number
    const title=view.sources.find(s=>s.id===r.source)?.title??'来源'
    return <button key={n} type="button" className="ln-cite" title={`${title} · #${r.seq} · L${r.line}`}
      onClick={()=>open(r.source,r.anchor,[r.quote],r.line)}>
      <span className="ln-number">{n}</span>
      <span className="ln-fill"><small className="ln-clip">{title} · #{r.seq} · L{r.line}</small>
        <span className="ln-quote">{r.quote}</span></span><ArrowUpRight/>
    </button>
  }
  return <div className="ln-claims">{claims.map((c,i)=><section key={i}>
    {c.due&&<div className="ln-row ln-due"><b className={c.due.closed?'':'ln-accent'}>{c.due.closed?'已处理':c.due.dueAt>Date.now()?'待到期':'待核对'}</b>
      <span className="ln-fill">{new Date(c.due.dueAt).toLocaleDateString('zh-CN')}{c.due.timeKnown?' '+new Date(c.due.dueAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}):''}</span>
      {settle&&<button onClick={()=>settle(c.due!.id,!c.due!.closed)}>{c.due.closed?'恢复提醒':'标为已处理'}</button>}</div>}
    {c.slot&&<b className={c.slot==='blocker'||c.slot==='candidate'?'ln-maybe':'ln-accent'}>{slotLabels[c.slot]}</b>}
    {c.kind!=='excerpt'&&!c.slot&&<p><b className={c.kind==='inference'||c.kind==='conflict'?'ln-maybe':'ln-accent'}>{claimLabels[c.kind]}</b>{c.text}</p>}
    {c.refs.map(cite)}
    {c.slot==='candidate'&&selectTask&&<button className="ln-accent" onClick={()=>selectTask(c.refs[0])}>查看此任务</button>}
  </section>)}</div>
}

function AddDocument({add,close}:{add:(title:string,text:string)=>void;close:()=>void}){
  const [title,setTitle]=useState('')
  const [body,setBody]=useState('')
  const [error,setError]=useState('')
  const file=useRef<HTMLInputElement>(null)
  const [loading,setLoading]=useState(false)
  return <section className="ln-document">
    <div className="ln-row"><strong>新建资料快照</strong><span className="ln-fill"/>
      <button onClick={()=>file.current?.click()} disabled={loading}><FilePlus2/>选择文本文件</button>
      <button onClick={close} aria-label="取消添加" title="取消添加"><X/></button></div>
    <input ref={file} type="file" hidden onChange={async e=>{
      const f=e.currentTarget.files?.[0];if(!f)return
      e.currentTarget.value='';setError('');setLoading(true)
      try{
        if(f.size>1024*1024)throw Error()
        const text=new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer())
        if(!text.trim()||text.includes('\0'))throw Error()
        setTitle(f.name.slice(0,120));setBody(text)
      }catch{setError('请选择 1 MiB 以内、非空的 UTF-8 文本或代码文件。')}
      finally{setLoading(false)}
    }}/>
    <input aria-label="资料标题" type="text" placeholder="资料标题" maxLength={120} value={title} onChange={e=>setTitle(e.target.value)}/>
    <textarea aria-label="资料正文" placeholder="粘贴文档、代码或会议记录…" rows={8} value={body} onChange={e=>setBody(e.target.value)}/>
    {error&&<p role="alert" className="ln-error">{error}</p>}
    <div className="ln-row"><small>仅保存在本机 · {body.length} 字符</small><span className="ln-fill"/>
      <button className="ln-main" disabled={loading||!body.trim()||!title.trim()} onClick={()=>add(title,body)}><Plus/>加入来源</button></div>
  </section>
}

function AgentAccess({view,run,refresh,chosen,model,setModel}:Pick<Props,'view'|'run'|'refresh'|'model'|'setModel'>&{chosen:Source[]}){
  const [review,setReview]=useState(false)
  const grant=view.recall
  const links=view.links.filter(l=>[l.from,l.to].every(p=>chosen.some(s=>s.id===p.source)))
  const [include,setInclude]=useState(false)
  const [reminders,setReminders]=useState(false)
  const route=model?.route
  const applied=grant && route?.provider===grant.route.provider && route.model===grant.route.model
  const current=grant?.sources.map(snapshot=>{
    const source=view.sources.find(s=>s.id===snapshot.id)
    return `${source?.title??'来源不可用'} · ${snapshot.count} 条${source?.version!==snapshot.version?'（旧快照）':''}`
  })
  return <div className="ln-access">
    <div className="ln-row ln-route"><Bot/><span className="ln-fill">主代理 · {grant?`${grant.sources.length} 份快照${applied?'':'（模型不匹配）'}`:'未授权'}</span>
      {grant&&<button onClick={()=>run('share',{enabled:false},v=>{setReview(false);refresh(v)})}><ShieldOff/>撤销读取</button>}
      <button disabled={!chosen.length} onClick={()=>run('model',{},m=>{setModel(m);setReview(true)})}><LockKeyhole/>{grant?'更新范围':'授权主代理'}</button>
    </div>
    {grant&&<details><summary>{modelName(grant.route)} · 已授权来源{grant.reminders?' · 到期提示已开启':''}</summary>{current?.map((s,i)=><small key={i}>{s}</small>)}</details>}
    {review&&<div className="ln-confirm">
      {route?<><strong>{modelName(route)} · 本项目所有主会话</strong>
        {chosen.map(s=><small key={s.id}>{s.title} · {s.count} 条</small>)}
        <label className="ln-row"><input type="checkbox" checked={reminders} onChange={e=>setReminders(e.target.checked)}/>在主会话提示当日到期的约定</label>
        <small>开启后，有约定到期时会在新消息后提醒主代理查证。提示不含原文，读取仍限上述快照。</small>
        {!!links.length&&<><label className="ln-row"><input type="checkbox" checked={include} onChange={e=>setInclude(e.target.checked)}/>一并授权以下 {links.length} 条已确认关系</label>
          {links.map(l=><small key={l.id}>{pointLabel(view,l.from)} · {linkLabels[l.kind]} · {pointLabel(view,l.to)}</small>)}</>}
        <p>{grant?'本次选择将替换原授权。':''}仅开放上述快照，不含日后追加的内容。命中的原文将进入 DSH 聊天历史，可能由云端模型处理。切换模型或分享会话可能再次发送历史；撤销只阻止后续读取。</p></>:<p>当前会话未选择模型。</p>}
      <div className="ln-row"><button onClick={()=>setReview(false)}>取消</button><span className="ln-fill"/>
        {route&&<button className="ln-main" onClick={()=>run('share',{enabled:true,route,reminders,selected:chosen.map(s=>s.id),versions:chosen.map(s=>s.version!),links:include?links.map(l=>l.id):[],confirm:'授权主代理'},v=>{setReview(false);setInclude(false);setReminders(false);refresh(v)})}><Check/>确认只读授权</button>}
      </div>
    </div>}
  </div>
}

export function Study({view,run,open,pick,refresh,selected,choose,answer,setAnswer,question,setQuestion,notes,model,setModel}:Props){
  const [adding,setAdding]=useState(false)
  const [confirm,setConfirm]=useState(false)
  const [filter,setFilter]=useState('')
  const [expanded,setExpanded]=useState(!answer)
  const [following,setFollowing]=useState(false)
  const prompt=useRef<HTMLTextAreaElement>(null)
  const output=useRef<HTMLDivElement>(null)
  const sources=view.sources.filter(s=>s.title.toLowerCase().includes(filter.trim().toLowerCase()))
  const selectedSet=new Set(selected)
  const chosen=view.sources.filter(s=>selectedSet.has(s.id))
  const ready=!!question.trim() && chosen.length>0 && chosen.length===selected.length
  function appointments(){
    setFollowing(false);setAnswer(undefined)
    void run('ask',{query:'@appointments',selected},res=>{setExpanded(false);setAnswer(res)})
  }
  function settle(dueId:string,enabled:boolean){
    void run('settle',{ticket:answer?.ticket,dueId,enabled},v=>{refresh(v);appointments()})
  }
  useEffect(()=>{if(answer)output.current?.scrollIntoView({block:'nearest'})},[answer])
  useEffect(()=>{if(!answer)setFollowing(false)},[answer])
  function progress(ref?:Reference){
    setFollowing(false);setAnswer(undefined)
    const query=ref?'@recent '+citation({...ref,id:ref.anchor},ref.line):'@recent'
    void run('ask',{query,selected},res=>{setExpanded(false);setAnswer(res)})
  }
  function ask(useModel:boolean){
    if(!ready)return
    const route=useModel && model?.authorized ? model.route : null
    if(useModel&&!route)return
    const followUp=following&&route?answer?.ticket:undefined
    setAnswer(undefined)
    void run('ask',{query:question,selected,followUp,...route?{route}:{}},res=>{setExpanded(false);setFollowing(false);setAnswer(res)})
  }
  if(adding)return <AddDocument close={()=>setAdding(false)} add={(title,text)=>run('addText',{title,text},({view:v,id})=>{
    refresh(v);choose([id]);setFilter('');setAdding(false);setExpanded(true)
  })}/>
  return <div className="ln-study">
    <div className="ln-row ln-tools"><button className="ln-picker" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
      <Library/>来源 <span>{chosen.length} / {view.sources.length}</span></button><span className="ln-fill"/>
      <button onClick={pick} title="预览工作区历史"><Import/>会话</button>
      <button onClick={()=>setAdding(true)} title="添加文本或代码"><FilePlus2/>添加资料</button></div>
    {expanded&&!!view.sources.length&&<>
      <div className="ln-row ln-select"><input aria-label="筛选来源" placeholder="筛选来源…" value={filter} onChange={e=>setFilter(e.target.value)}/>
        <button onClick={()=>choose(sources.map(s=>s.id))} disabled={!sources.length}>{filter.trim()?'全选匹配项':'全选'}</button>
        <button disabled={!selected.length} onClick={()=>choose([])}>清空</button></div>
      <div className="ln-pool">{sources.map(s=><div key={s.id} className="ln-row">
        <label className="ln-row ln-fill"><input type="checkbox" checked={selectedSet.has(s.id)}
          onChange={e=>choose(e.target.checked?[...selected,s.id]:selected.filter(id=>id!==s.id))}/>
          <span className="ln-clip" title={s.title}>{s.title}</span></label><small>{sourceKind(s)}</small>
          <button className="ln-icon" aria-label={`查看 ${s.title}`} title="查看来源" onClick={()=>open(s.id)}><ArrowUpRight/></button>
        </div>)}{!sources.length&&<small>未匹配到来源</small>}</div>
    </>}
    {!expanded&&<button className="ln-clip ln-scope" onClick={()=>setExpanded(true)}>{chosen.map(s=>s.title).join(' · ')}</button>}
    {(expanded||view.recall)&&!!view.sources.length&&<AgentAccess key={selected.join(':')} {...{view,run,refresh,chosen,model,setModel}}/>}
    {!view.sources.length?<div className="ln-empty"><Files/><strong>本项目还没有来源</strong>
      <button className="ln-main" onClick={pick}><Import/>预览历史会话</button><button onClick={()=>setAdding(true)}><SquarePen/>粘贴文本或导入文件</button></div>:<>
      <div className="ln-compose">
        {following&&answer&&<div className="ln-row ln-follow"><small className="ln-fill ln-clip">追问：{answer.question}</small>
          <button className="ln-icon" aria-label="取消追问" title="取消追问" onClick={()=>{setQuestion(answer.question);setFollowing(false)}}><X/></button></div>}
        <textarea ref={prompt} aria-label="向所选来源提问" placeholder={following?'继续追问…':'想从这些资料中确认什么？'} rows={3} value={question}
          onChange={e=>{setQuestion(e.target.value);if(!following)setAnswer(undefined)}}/>
        <div className="ln-row"><small>{chosen.length?`限定 ${chosen.length} 份来源`:'尚未勾选来源'}</small><span className="ln-fill"/>
          {!following&&<button onClick={appointments} disabled={!chosen.length||chosen.length!==selected.length} title="查看所选会话中有日期的约定">查看约定</button>}
          {!following&&<button onClick={()=>progress()} disabled={!chosen.length||chosen.length!==selected.length} title="从勾选的本地快照查看进度，不调用模型">查看进度</button>}
          {!following&&<button onClick={()=>ask(false)} disabled={!ready} className={model?.authorized?'':'ln-main'}><Search/>查原文</button>}
          {model?.authorized&&<button disabled={!ready} className="ln-main" onClick={()=>ask(true)}><Sparkles/>提问</button>}
        </div>
      </div>
      <div className="ln-row ln-route"><LockKeyhole/><span className="ln-fill ln-clip" title={model?.route?modelName(model.route):''}>{model?.authorized&&model.route?modelName(model.route):'本地检索'}</span>
        {model?.grant&&<button title={`撤销 ${modelName(model.grant)}`} onClick={()=>run('authorize',{enabled:false},m=>{setModel(m);setAnswer(undefined);setConfirm(false)})}>撤销授权</button>}
        {!model?.authorized&&<button onClick={()=>run('model',{},m=>{setModel(m);setConfirm(!m.authorized)})}><MessageSquare/>启用模型问答</button>}
      </div>
      {confirm&&!model?.authorized&&<div className="ln-confirm">
        {model?.route?<><strong>{modelName(model.route)}</strong><p>本工作区点击「提问」时，将发送脱敏问题、所选资料的标题、片段及其角色和时间。追问还会发送上一问，不含上次回答。模型可能使用云端并产生费用。</p></>:<p>当前会话没有可用模型，请先在 DSH 中选定模型。</p>}
        <div className="ln-row"><button onClick={()=>setConfirm(false)}>取消</button><span className="ln-fill"/>
        {model?.route&&<button className="ln-main" onClick={()=>run('authorize',{enabled:true,route:model.route!},m=>{setModel(m);setConfirm(false)})}><Check/>授权此模型</button>}</div>
      </div>}
      {answer&&<div ref={output} className="ln-answer" aria-live="polite">
        <div className="ln-row"><strong>{answer.mode==='insufficient'?'未能确认':answer.trace?.appointments?'约定清单':answer.trace?.resume?'任务进度':answer.mode==='local'?'相关原文':'依据所选来源'}</strong><span className="ln-fill"/>
          {answer.mode==='model'&&!following&&<button onClick={()=>{setFollowing(true);setQuestion('');prompt.current?.focus()}}><MessageSquare/>追问</button>}
          {answer.ticket&&!answer.trace?.appointments&&<button onClick={()=>run('saveNote',{ticket:answer.ticket},v=>{refresh(v);notes()})}><BookMarked/>保存为笔记</button>}
        </div>
        {answer.previousQuestion&&<small>上一个问题：{answer.previousQuestion}</small>}
        {answer.reason&&<small>{answer.reason}</small>}
        {answer.trace?.notice&&<small className="ln-trace">{answer.trace.notice}</small>}
        {answer.trace&&<DecisionLinks {...{view,open,run,refresh}} links={answer.trace.links}/>}
        <Claims claims={answer.claims} open={open} view={view} selectTask={progress} settle={settle}/>
        {!view.linkFault&&!answer.trace?.appointments&&<LinkEditor key={answer.ticket} {...{answer,view,run,refresh}}/>}
      </div>}
    </>}
  </div>
}

export function Notes({view,open,run,refresh,choose,study}:Pick<Props,'view'|'open'|'run'|'refresh'|'choose'>&{study:()=>void}){
  const [confirm,setConfirm]=useState('')
  if(!view.notes.length)return <div className="ln-empty"><BookMarked/><strong>还没有笔记</strong><button className="ln-main" onClick={study}>返回问答</button></div>
  return <>{view.notes.map(n=><section key={n.id} className="ln-note-card">
    <div className="ln-row"><strong className="ln-fill">{n.title}</strong><small>{n.promoted?'已晋升':'草稿'}</small>
    <button className="ln-icon" title="隔离笔记" aria-label="隔离笔记" onClick={()=>run('hide',{source:n.id},refresh)}><ShieldOff/></button></div>
    {n.previousQuestion&&<small>上一个问题：{n.previousQuestion}</small>}
    {n.partial&&<small>只有部分问题能从所选资料确认。</small>}
    <Claims claims={n.claims} open={open} view={view}/>
    {n.promoted?<button onClick={()=>{choose([n.id]);study()}}><MessageSquare/>用这份来源提问</button>:confirm!==n.id?
      <button onClick={()=>setConfirm(n.id)}><Library/>晋升为来源</button>:
      <div className="ln-confirm">确认已核对全部引文？整份笔记将成为独立来源，保留计划、试验、推测等标记。
      <div className="ln-row"><button onClick={()=>setConfirm('')}>取消</button><span className="ln-fill"/>
        <button className="ln-main" onClick={()=>run('promote',{source:n.id,confirm:`晋升 ${n.id}`},v=>{refresh(v);setConfirm('')})}><Check/>确认晋升</button>
      </div></div>}
  </section>)}</>
}
