import { SearchIndex, terms } from './search.js'
import { early } from './decisions.js'
import type { DecisionLink, Evidence } from './protocol.js'
import type { Scope, Segment } from './grounding.js'

export type RetrievalOptions = {
  hybrid?:boolean; aliases?:boolean; concepts?:boolean; temporal?:boolean
  relations?:boolean; diversity?:boolean; resume?:boolean
  maxTokens?:number; maxExcerpts?:number
}

const temporal=/当前|现在|最后|最终|最近|目前|最新|截至|截止|演变|变化|\b(?:latest|current|recent|history)\b/i
const complex=/为什么|为何|原因|依据|冲突|对比|比较|区别|演变|变化|哪些|总结|\b(?:compare|why|history|conflict|summary)\b/i
const code=/^[a-z\d@][a-z\d_-]*(?:[./_:][a-z\d_.:/-]+)+$/i
const negate=/尚未|暂未|没有|未能|未通过|未完成|未启用|禁止|取消|撤销|不能|不再|不要|失败|拒绝|停用|禁用|关闭|否决|回滚|\b(?:not|never|disabled|failed|rejected|cancelled|without)\b/i
const positive=/通过|允许|完成|同意|批准|启用|开启|支持|成功|上线|\b(?:passed|enabled|approved|success)\b/i
const status=(text:string)=>negate.test(text)?-1:positive.test(text)?1:0
const trusted=(row:Evidence)=>row.role==='user'||row.role==='document'?2:row.role==='assistant'?0:1

export function budget(query:string,sources:number,model:boolean,ceiling:number,linked:boolean){
  const deep=linked||complex.test(query)||early.test(query)||temporal.test(query)
  const count=deep?(model?32:20):code.test(query)?5:model?16:8
  const spread=code.test(query)?0:Math.ceil(Math.log2(sources+1))*4
  return Math.min(ceiling,Math.max(spread,count))
}

type Candidate={
  row:Evidence;position:number;at:number;text:string;exact:boolean;lexical:number;aliases:number;concepts:number
  intent:number;related:number;score:number;signature:string;state:number;words?:Set<string>
}

// Keep versions, negations and conditions. Only presentation prefixes and whitespace are folded.
function signature(text:string){
  return text.toLowerCase().replace(/^(?:【(?:摘录|结论|转述)】|第\s*\d+\s*次(?:复述|重申|重复)[，,：:]?)/,'').replace(/\s+/g,' ').trim()
}

function overlap(a:Candidate,b:Candidate){
  if(a.signature===b.signature)return 1
  if(a.state!==b.state)return 0
  const x=a.words??=terms(a.signature),y=b.words??=terms(b.signature)
  let shared=0
  for(const key of x)if(y.has(key))shared++
  return shared/Math.max(1,x.size+y.size-shared)
}

// A second paraphrase of the same selected lines is not independent corroboration.
// Keep opposing versions, qualifications, explicit links and all direct source material.
export function independentNotes(scope:Scope[],hits:Segment[],links:DecisionLink[]){
  if(!scope.some(s=>s.origins))return hits
  const visible=new Set(scope.flatMap(s=>s.rows.map(r=>r.id)))
  const endpoints=new Set(links.flatMap(l=>[l.from.anchor,l.to.anchor]))
  const seen=new Set<string>()
  return hits.filter(({row})=>{
    if(row.role!=='note'||endpoints.has(row.id))return true
    const refs=scope.find(s=>s.id===row.source)?.origins?.[row.seq]
    if(!refs?.length || !refs.every(r=>visible.has(r.anchor)))return true
    const origin=refs.map(r=>`${r.anchor}:${r.line}`).sort().join(',')
    const qualification=row.text.match(/^【[^】]+】/)?.[0]??''
    const values=row.text.match(/[a-z\d]+(?:[._-][a-z\d]+)*/gi)?.join(' ')
    const key=JSON.stringify([origin,qualification,status(row.text),values])
    if(seen.has(key))return false
    seen.add(key)
    return true
  })
}

// Rankings are calculated on the already-filtered snapshot, never on the project-wide search index.
export function ranked(scope:Scope[],query:string,pinned:Set<string>,links:DecisionLink[],limit:number,model:boolean,options:RetrievalOptions){
  const index=indexFor(scope)
  const titles=new Map(scope.map(s=>[s.id,s.title]))
  const linked=new Set(links.flatMap(l=>[l.from.anchor,l.to.anchor]))
  const oldest=early.test(query)
  const chronology=options.temporal!==false && (oldest||temporal.test(query))
  const candidates:Candidate[]=[]
  const seen=new Set<string>()
  for(const hit of index.matches(query,undefined,options.concepts!==false)){
    const {row,position,exact,lexical,concepts}=hit
    const aliases=options.aliases===false?0:hit.aliases
    if(!lexical&&!exact&&!aliases&&!concepts)continue
    if(code.test(query)&&!exact)continue
    const at=Math.max(0,position-175)
    const id=`${row.id}:${at}`
    if(seen.has(id))continue
    seen.add(id)
    const text=row.text.slice(at,at+(model?900:470))
    const related=options.relations!==false && linked.has(row.id)?1:0
    const intent=chronology && row.role!=='note' && row.role!=='document'?1:0
    candidates.push({row,position,at,text,exact,lexical,aliases,concepts,intent,related,
      score:0,signature:signature(text),state:status(text)})
  }
  const tie=(a:Candidate,b:Candidate)=>{
    if(a.row.source!==b.row.source)return 0
    return (oldest?-1:1)*(b.row.time-a.row.time||b.row.seq-a.row.seq)
  }
  // Weighted reciprocal rank fusion. A channel contributes nothing when there is no match.
  function vote(weight:number,value:(item:Candidate)=>number,byTime=false){
    const list=candidates.filter(c=>value(c)>0).sort((a,b)=>value(b)-value(a)||
      (byTime?(oldest?-1:1)*(b.row.time-a.row.time):0)||tie(a,b))
    for(const [rank,c] of list.entries())c.score+=weight/(20+rank+1)
  }
  vote(2,c=>Number(c.exact))
  vote(1,c=>c.lexical)
  const maxLex=candidates.reduce((m,c)=>Math.max(m,c.lexical),0)
  if(maxLex>0)for(const c of candidates)if(c.lexical>0)c.score+=.095*c.lexical/maxLex
  if(options.aliases!==false)vote(1.2,c=>c.aliases)
  if(options.concepts!==false)vote(1.2,c=>c.concepts)
  if(chronology)vote(oldest?.9:.45,c=>c.intent&&(!maxLex||c.lexical>=maxLex*.45)?1:0,true)
  if(links.length&&options.relations!==false)vote(1.3,c=>c.related)
  for(const c of candidates)c.score*=pinned.has(c.row.id)?1.25:1
  candidates.sort((a,b)=>b.score-a.score||tie(a,b))
  const peak=candidates[0]?.score||1
  const diverse=options.diversity!==false
  const unique=new Map<string,Candidate>()
  for(const c of candidates){
    // Explicit relationship endpoints are never collapsed with unrelated statements.
    const key=diverse && !c.related?c.signature:`${c.row.id}:${c.at}`
    const prior=unique.get(key)
    if(!prior || (!chronology && trusted(prior.row)<trusted(c.row)))unique.set(key,c)
  }
  const pool=[...unique.values()]
  // Bound similarity work and reserve candidates for less frequent sources and opposing states.
  const shortlist=new Set(pool.slice(0,64))
  const buckets=new Set<string>()
  for(const c of pool){
    const bucket=`${c.row.source}:${c.state}:${c.related}`
    if(!buckets.has(bucket)){shortlist.add(c);buckets.add(bucket)}
  }
  const selected:Candidate[]=[]
  const represented=new Set<string>()
  const redundancy=new Map<Candidate,number>()
  while(shortlist.size && selected.length<limit){
    let best:Candidate|undefined,score=-Infinity
    for(const c of shortlist){
      const previous=selected.at(-1)
      let similarity=redundancy.get(c)??0
      if(previous&&diverse){
        similarity=Math.max(similarity,overlap(c,previous))
        redundancy.set(c,similarity)
      }
      if(selected.some(a=>a.row===c.row && (c.row.role!=='document' ? a.state===c.state : Math.abs(a.at-c.at)<250)))continue
      const opposite=diverse && c.state!==0 && selected.some(a=>a.state===-c.state) && !selected.some(a=>a.state===c.state)
      const coverage=represented.has(c.row.source)?0:.015*(c.score/peak)
      const dupPenalty=similarity>.45?.45*similarity*similarity:0
      const utility=.64*c.score/peak-dupPenalty+coverage+(opposite ? .3 : 0)
      if(utility>score){score=utility;best=c}
    }
    if(!best)break
    selected.push(best);represented.add(best.row.source);shortlist.delete(best)
  }
  return selected.map(({row,position,at,text}):Segment=>({row,title:titles.get(row.source)!,offset:at,text,
    hitLine:1+(row.text.slice(0,position).match(/\n/g)?.length??0)}))
}

// Only a project-owned, verified view may be reused. Changed grants and date filters get new views.
const indexes=new WeakMap<Scope[],SearchIndex>()
export function indexFor(scope:Scope[]){
  let index=indexes.get(scope)
  if(!index){index=new SearchIndex(scope.flatMap(s=>s.rows));indexes.set(scope,index)}
  return index
}
