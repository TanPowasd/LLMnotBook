import type { Scope, Segment } from './grounding.js'
import { citation } from './protocol.js'
import type { Evidence, TaskSlot, Trace } from './protocol.js'

const resume=/^(?:@recent|(?:请)?(?:接着上次(?:的任务)?做|继续上次(?:的任务|的工作)?|上次做到哪(?:里)?了|接着做|继续之前的任务)|continue (?:where we left off|the last task)|resume last task)[？?！!。\s]*$/i
export const isResume=(query:string)=>resume.test(query.trim())||query.startsWith('@recent ')
const goal=/^(?:请|帮我|我们要|目标|任务|优先|先做|先把|修复|打磨|实现|解决|开发|完成|构建|优化|继续调试|迁移|改造|新增|排查|更新|检查|新话题|另一个问题|换个话题|(?:please|fix|implement|build|task|goal|investigate|update|add|debug)\b)|最终决定/i
const constraint=/不要|暂缓|必须|禁止|仅限|不得|先别|保持|只允许|不能|\b(?:without|never|must|do not|only)\b/i
const next=/下一步|后续需要|待办|接下来|计划(?:是|要|先)|\b(?:next step|todo|follow.up)\b/i
const blocked=/阻塞|受阻|未就绪|仍需|等待审批|无法继续|没有权限|尚未解决|\b(?:blocked|blocker|pending approval|permission denied)\b/i
const failure=/失败|未通过|报错|超时|(?:^|\s)[1-9]\d*\s+(?:failed|errors?)\b|\b(?:error:|denied|timed out|not (?:all )?(?:tests )?passed|fail(?:ed)?\s*[:=]?\s*[1-9])\b|exit code\s*[1-9]/i
const success=/测试通过|验证通过|校验通过|构建成功|编译成功|\b[1-9]\d*\s+(?:tests?\s+)?passed\b|\bpass\s+[1-9]\d*|\bbuild succeeded\b|\ball tests passed\b/i
const completion=/已(?:经)?(?:完成|修复|通过|实现|解决|上线|部署)|\b(?:fixed|completed|done|deployed|passed)\b/i
const order:TaskSlot[]=['goal','constraint','verified','blocker','next','reported']

function segment(source:Scope,row:Evidence,slot:TaskSlot,pattern?:RegExp):Segment{
  const at=pattern?row.text.search(pattern):-1
  const offset=Math.max(0,at>=0?at-140:slot==='recent'?row.text.length-470:0)
  const text=row.text.slice(offset,offset+470)
  return {row,title:source.title,text,offset,slot,hitLine:1+(row.text.slice(0,offset).match(/\n/g)?.length??0)}
}

// Read visible user turns only. Distinct task starts remain separate, even in a single transcript.
function tasks(source:Scope){
  const found:{source:Scope;start:number;end:number}[]=[]
  let end=source.rows.length
  for(let i=end-1;i>=0 && found.length<3;i--){
    const row=source.rows[i],text=row.text.trim()
    if(row.role!=='user'||isResume(text)||!goal.test(text)||next.test(text)||blocked.test(text)||/^请(?:不要|勿|先别)/.test(text))continue
    found.push({source,start:i,end});end=i
  }
  return found
}

export function recent(scope:Scope[],structured=true,choice?:string):{segments:Segment[];trace:Trace}{
  const trace:Trace={links:[],notice:'仅依据所选快照。工具记录仅反映当次运行，当前代码、安装或部署状态仍需在本机核对。',resume:true}
  const candidates=structured?scope.flatMap(tasks).sort((a,b)=>b.source.rows[b.start].time-a.source.rows[a.start].time):[]
  const latest=choice?candidates.find(t=>citation(t.source.rows[t.start],1)===choice):candidates[0]
  if(!latest){
    if(choice)return {segments:[],trace}
    const segments=scope.flatMap(s=>s.rows.slice(-3).map(row=>segment(s,row,'recent')))
      .sort((a,b)=>b.row.time-a.row.time||b.row.seq-a.row.seq).slice(0,6)
    trace.notice='未识别出明确任务，以下是快照中的最近记录。请先核实当前进度。'
    return {segments,trace}
  }
  const {source,start,end}=latest
  const root=source.rows[start]
  const alternatives=candidates.filter(t=>root.time-t.source.rows[t.start].time<=30*60_000)
  const distinct=new Map<string,Segment>()
  for(const t of alternatives){
    const r=t.source.rows[t.start]
    if(!distinct.has(r.text))distinct.set(r.text,segment(t.source,r,'candidate'))
  }
  if(!choice&&distinct.size>1){
    trace.ambiguous=true
    trace.notice='有多个近期任务，请先确认要继续哪一项。确认后可用 @recent 加空格和该条引用查看进度。'
    return {segments:[...distinct.values()].slice(0,6),trace}
  }
  const slots=new Map<TaskSlot,Segment>([['goal',segment(source,root,'goal')]])
  for(let i=start+1;i<end;i++){
    const row=source.rows[i]
    if(row.role==='call'||row.role==='delegate'||row.role==='note'||row.role==='document')continue
    const set=(slot:TaskSlot,pattern:RegExp)=>slots.set(slot,segment(source,row,slot,pattern))
    if(row.role==='result'){
      if(failure.test(row.text)||blocked.test(row.text)){
        set('blocker',failure.test(row.text)?failure:blocked)
        slots.delete('verified')
      }
      else if(!row.incomplete&&success.test(row.text))set('verified',success)
    }else if(blocked.test(row.text))set('blocker',blocked)
    else if(next.test(row.text))set('next',next)
    else if(row.role==='user'&&constraint.test(row.text))set('constraint',constraint)
    else if(row.role==='assistant'&&completion.test(row.text))set('reported',completion)
  }
  return {segments:order.flatMap(slot=>slots.get(slot)??[]),trace}
}
