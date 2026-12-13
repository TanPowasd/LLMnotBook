import type { DecisionLink, Evidence, Point, Trace } from './protocol.js'
import type { Scope, Segment } from './grounding.js'

const why=/为什么|为何|缘由|理由|原因|依据|动机|\b(?:why|reason|rationale)\b/i
export const early=/最初|一开始|起初|原先|最早|原来|\b(?:initially|originally|earliest)\b/i
const latest=/当前|现在|最后|最终|最近|目前|最新|截至|截止|\b(?:latest|current|now|as of)\b/i
const evolution=/演变|演化|变更|变化|改为|替代|冲突|决策|决定|目标版本|\b(?:changed|decision|history)\b/i
const choice=/决定|选用|改为|改用|定为|采用|目标|要求|就这么定|\b(?:decided|chose|replaced)\b/i
const boundary=/^(?:新话题|另一个问题|换个话题|接下来讨论|unrelated\b|new topic\b)/i
export const causal=/因为|由于|原因(?:是|为|在于|[：:])|为了|出于|考虑到|以免|所以|因此|导致|\b(?:because|due to|in order to|reason:|therefore)\b/i
const condition=/再决定|尚未|暂未|待确认|如果|尚需|之后才|通过后|仅当|前提|待审批|\b(?:pending|only if|unless|not yet)\b/i
const deployed=/已(?:经)?(?:正式|全量|成功)?(?:批准|获批|同意|决定|完成)?(?:了)?(?:上线|发布|切换|部署|迁移)|获批|\b(?:approved|deployed|shipped)\b/i
const denied=/未(?:经|曾)?(?:批准|获批|上线|部署|发布|切换|迁移)|尚未|没有|不予|尚不|\b(?:not|never|without)\b/i

export function unsafeAssertion(text:string,quotes:string[],context:string[],supported:boolean){
  if(causal.test(text) && !supported && !quotes.some(q=>causal.test(q)))return true
  if(deployed.test(text) && !denied.test(text) && !condition.test(text)){
    const action=text.match(/上线|发布|切换|部署|迁移|批准|获批|approved|deployed|shipped/i)?.[0]
    return !quotes.some(q=>q.split(/[。！？\n]/).some(sentence=>deployed.test(sentence)&&!denied.test(sentence)
      && !condition.test(sentence)&&(!action || sentence.includes(action))))
  }
  // An extract can omit the negation immediately before it. Inspect its sentence as well.
  const polarity=text.match(/(?:已(?:经)?|确认)(启用|开启|关闭|禁用|通过|完成|批准)/)?.[1]
  if(!polarity||denied.test(text))return false
  const negative=new RegExp(`(?:未|没能|没有|不曾|禁止)(?:能|被)?${polarity}`)
  return context.some(c=>negative.test(c)) && !quotes.some(q=>q.includes('已'+polarity) && !negative.test(q))
}

export function lineStart(text:string,line:number){
  let offset=0
  for(let i=1;i<line;i++){
    offset=text.indexOf('\n',offset)+1
    if(!offset)return -1
  }
  return offset
}
const lineAt=(r:Evidence,offset:number)=>1+(r.text.slice(0,offset).match(/\n/g)?.length??0)
const at=(source:Scope,row:Evidence,offset=0,size=470):Segment=>({row,title:source.title,offset,
  text:row.text.slice(offset,offset+size),hitLine:lineAt(row,offset)})
const key=(s:Segment)=>`${s.row.id}:${s.hitLine??lineAt(s.row,s.offset)}`
const endpoint=(p:Point)=>`${p.anchor}:${p.line}`
export function lineSegment(scope:Scope[],p:Point){
  const source=scope.find(s=>s.id===p.source)
  const row=source?.rows.find(r=>r.id===p.anchor && r.seq===p.seq)
  if(!source||!row)return
  const start=lineStart(row.text,p.line)
  if(start<0)return
  const end=row.text.indexOf('\n',start)
  return at(source,row,start,Math.min(470,(end<0?row.text.length:end)-start))
}

export function neighbors(scope:Scope[],hit:Segment,explicit=false){
  const source=scope.find(s=>s.id===hit.row.source)!
  if(hit.row.role==='document'){
    const row=hit.row,line=hit.hitLine??lineAt(row,hit.offset)
    const start=lineStart(row.text,line)
    const block=row.text.lastIndexOf('\n\n',Math.max(0,start-1))
    const stop=row.text.indexOf('\n\n',start)
    const left=Math.max(block<0?0:block+2,start-420)
    const right=Math.min(stop<0?row.text.length:stop,start+1000)
    return [at(source,row,left,right-left)]
  }
  const i=source.rows.indexOf(hit.row)
  const before:Segment[]=[],after:Segment[]=[]
  for(const dir of [-1,1]){
    const side=dir<0?before:after
    for(let d=1;d<=2;d++){
      const row=source.rows[i+dir*d]
      if(!row || (!explicit && boundary.test((dir<0?source.rows[i-d+1]:row).text.trim())))break
      side.push(at(source,row,dir<0?Math.max(0,row.text.length-470):0))
    }
  }
  return [...before.reverse(),hit,...after]
}

export function literalQuery(query:string){
  return /(?:原话|原文|逐字|精确|exact|verbatim)\s*[:：]?\s*[“「"]([^”」"]+)[”」"]/i.exec(query)?.[1]
    ?? /^[“「"]([^”」"]+)[”」"]$/.exec(query)?.[1]
    ?? /^`([^`]+)`$/.exec(query)?.[1]
}

// Document timestamps are import times. Only recorded conversation events can be cut by day.
export function asOfDay(question:string){
  const match=/(?:截至|截止到?|as of)\s*(\d{4})[年\/-](\d{1,2})[月\/-](\d{1,2})/i.exec(question)
  if(!match)return
  return `${match[1]}-${match[2].padStart(2,'0')}-${match[3].padStart(2,'0')}`
}
export function withinDay(scope:Scope[],day?:string){
  if(!day)return scope
  if(!Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10)!==day)return []
  const end=new Date(`${day}T23:59:59.999`).getTime()
  return scope.map(s=>({...s,rows:s.rows.filter(r=>r.role!=='document'&&r.role!=='note'&&r.time<=end)}))
}

function byIntent(query:string,segments:Segment[],links:DecisionLink[]){
  const first=early.test(query),last=latest.test(query)
  const target=/目标|要求|指定|打算|计划/.test(query)
  const reorder=first||target||links.length>0||(last&&evolution.test(query))
  const category=(s:Segment)=>{
    if(!target)return 0
    if(s.row.role==='call'||s.row.role==='result'||/实测|实际安装|检测到/.test(s.text))return 2
    return choice.test(s.text)?0:1
  }
  const rank=(s:Segment)=>{
    if(!first&&!last)return 0
    const k=key(s)
    const old=links.some(l=>l.kind==='replaces' && endpoint(l.to)===k)
    const newer=links.some(l=>l.kind==='replaces' && endpoint(l.from)===k)
    return (Number(old)-Number(newer))*(first?-1:1)
  }
  return segments.slice().sort((a,b)=>{
    const diff=category(a)-category(b)||rank(a)-rank(b)
    if(diff)return diff
    if(!reorder||(!first&&!last))return 0
    if(a.row.id===b.row.id)return (first?1:-1)*(a.offset-b.offset)
    if([a,b].some(s=>['document','note'].includes(s.row.role)))return 0
    return (first?1:-1)*(a.row.time-b.row.time||a.row.seq-b.row.seq)
  })
}

// Only data supplied by the caller's validated scope is reachable, including the single second pass.
export function expand(scope:Scope[],query:string,hits:Segment[],links:DecisionLink[],limit:number,model=false){
  const reason=why.test(query),history=early.test(query)||latest.test(query)||evolution.test(query)
  const direct=byIntent(query,hits,links)
  const result:Segment[]=[],seen=new Set<string>()
  const add=(seg?:Segment)=>{
    if(!seg || !seg.text.trim() || result.length>=limit)return
    // A long single-line record may have several disjoint hits with the same line number.
    if(seen.has(key(seg)) && result.some(s=>key(s)===key(seg) && s.offset<seg.offset+seg.text.length && seg.offset<s.offset+s.text.length))return
    seen.add(key(seg));result.push(seg)
  }
  const related:DecisionLink[]=[]
  const matched=(p:Point)=>direct.some(h=>{
    if(h.row.id!==p.anchor)return false
    if(key(h)===endpoint(p))return true
    const offset=lineStart(h.row.text,p.line)
    return offset>=h.offset && offset<h.offset+h.text.length
  })
  // Traverse only confirmed replacements inside this already-filtered scope. An absent
  // intermediate endpoint breaks the path. A conflict or explanation is never transitive.
  const reachable=new Set<string>()
  const pending=new Set(links)
  for(let depth=0;depth<(history?limit:1) && pending.size;depth++){
    const frontier=new Set<string>()
    for(const l of pending){
      const from=endpoint(l.from),to=endpoint(l.to)
      if(depth===0?(!matched(l.from)&&!matched(l.to)):
        (l.kind!=='replaces'||(!reachable.has(from)&&!reachable.has(to))))continue
      pending.delete(l)
      const a=lineSegment(scope,l.from),b=lineSegment(scope,l.to)
      const needed=Number(!seen.has(from))+Number(!seen.has(to))
      if(!a||!b||!a.text.trim()||!b.text.trim()||result.length+needed>limit)continue
      for(const seg of byIntent(query,[a,b],[l]))add(seg)
      related.push(l)
      if(l.kind==='replaces'){frontier.add(from);frontier.add(to)}
    }
    if(!frontier.size)break
    for(const id of frontier)reachable.add(id)
  }
  const focus=direct[0]
  if(focus)add(focus)
  const plainNear:Segment[]=[]
  if(reason && focus){
    const near=neighbors(scope,focus)
    for(const n of near)if(n!==focus && !focus.text.includes(n.text)){
      if(causal.test(n.text)||choice.test(n.text))add(n)
      else plainNear.push(n)
    }
    // Identifiers such as issue numbers and paths can link the decision to an earlier explanation.
    const ids=new Set(focus.text.match(/\b(?:[a-z][a-z\d]+-\d+|[a-z][\w/-]*[._/][\w./-]+)\b/gi)??[])
    if(ids.size && !result.some(s=>causal.test(s.text))){
      const tokens=[...ids].slice(0,3)
      for(const source of scope){
        for(const row of source.rows){
          if(row===focus.row)continue
          const token=tokens.find(t=>row.text.includes(t))
          if(!token)continue
          const seg=at(source,row,Math.max(0,row.text.indexOf(token)-170))
          if(causal.test(seg.text)){add(seg);break}
        }
        if(result.some(s=>causal.test(s.text)))break
      }
    }
  }
  for(const d of direct.slice(0,6))add(d)
  for(const n of plainNear)add(n)
  for(const d of direct.slice(6))add(d)
  const trace:Trace={links:related,notice:''}
  if(reason||history||related.length){
    const notes=['仅依据所选快照，记录时间不能证明当前状态。']
    if(asOfDay(query))notes.push('截至日期按本机日历筛选会话记录，文档与笔记的入库时间不用于断代。')
    if(reason)notes.push(related.some(l=>l.kind==='supports')||result.some(s=>causal.test(s.text))
      ?'相邻记录仅供核对，需原文明确说明因果。':'未找到明确的决策理由，请保留未知。')
    if(related.some(l=>l.kind==='conflicts'))notes.push('存在已标记冲突，请并列双方依据。')
    trace.notice=notes.join('')
  }
  return {segments:history||(!model&&reason)?byIntent(query,result,related):result,trace}
}
