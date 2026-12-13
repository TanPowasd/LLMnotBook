import {hash} from './evidence.js'
import type {Evidence, DueItem, Trace} from './protocol.js'
import type {Scope, Segment} from './grounding.js'

// Calendar days use the host's local timezone. Relative durations start at the original turn.
const number='[零〇一二两三四五六七八九十\\d]{1,3}'
const relative=new RegExp(`(?:(?:再)?过\\s*(${number})\\s*个?\\s*(分钟|小时|天|日|周|星期)|(${number})\\s*(分钟|小时|天|日|周|星期)(?:以|之)?后)`)
const absolute=/(?:^|[^\d])(20\d\d)[年\/-](\d{1,2})[月\/-](\d{1,2})(?:日|号)?(?!\d)/
const relMonthDay=/(下个?月|这个?月|本月)\s*([12]?\d|3[01])(?:日|号)(?!\d)/
const monthDay=/(?:^|[^\d])(1[0-2]|0?[1-9])月([12]?\d|3[01])(?:日|号)(?!\d)/
const explicit=/提醒|别忘|记得|到时|记一下|记住|约好|约定|约了|答应|说好|回访|复查|复盘|跟进|截止|到期|\b(?:remind|remember to|follow up|deadline|appointment|promise)\b/i
const planned=/(?:^|[^它他她])(?:我|咱们|我们)(?:.{0,4})(?:给你|帮你|会|就|来|发|写|继续|续写|补上|打算|计划|准备|再(?:看|查|试|测|定|确认|核对|继续|写|改|做|发|来))|(?:要去|得去|得请|打算|计划|碰头|见面|开会|上线|发布|提交|交付|生日|纪念日|续写|继续写)|\b(?:i'll|i will|we'll|we will|plan to|going to)\b/i
const negative=/不用|不必|不要|取消|不再|别再|无需|已经|完成了|搬完了|不是说|没有答应|如果|假如|要是|可能|也许|本来要|昨天|前天|上周|上个月|早点睡|晚安|明天见|\b(?:cancel|already|might|if|don't|no longer|yesterday|last week)\b/i
const cancel=/取消|不用再?提醒|不要再?提醒|别再?提醒|不必再?提醒|已完成|已经.{0,16}(?:做完|办完|处理完)|\b(?:cancel|no longer needed|already done)\b/i
const digit=(s:string)=>'零一二三四五六七八九'.indexOf(s.replace('两','二').replace('〇','零'))
function integer(text:string){
  if(/^\d+$/.test(text))return Number(text)
  if(text.length===1&&text!=='十')return digit(text)
  if(!/^[一二两三四五六七八九]?十[一二三四五六七八九]?$/.test(text))return NaN
  const [a,b]=text.split('十')
  return (a?digit(a):1)*10+(b?digit(b):0)
}

export function dayKey(time:number){
  const d=new Date(time)
  return d.getFullYear()*10000+(d.getMonth()+1)*100+d.getDate()
}

function deadline(text:string,time:number){
  const d=new Date(time),date=absolute.exec(text),rmd=relMonthDay.exec(text),md=monthDay.exec(text),rel=relative.exec(text)
  const en=/\bin (\d{1,3}) (days?|weeks?|hours?|minutes?)\b/i.exec(text)
  const weekday=/(?<!上)(下周|下星期|下礼拜|本周|这周|周|星期|礼拜)([一二三四五六日天])/.exec(text)
  if(date){
    const y=+date[1],m=+date[2],n=+date[3]
    d.setFullYear(y,m-1,n)
    if(dayKey(+d)!==y*10000+m*100+n)return
  }else if(rmd){
    const n=+rmd[2]
    d.setDate(1)
    if(rmd[1].startsWith('下'))d.setMonth(d.getMonth()+1)
    const y=d.getFullYear(),m=d.getMonth()+1
    d.setDate(n)
    if(dayKey(+d)!==y*10000+m*100+n)return
  }else if(md){
    const m=+md[1],n=+md[2]
    let y=d.getFullYear()
    d.setFullYear(y,m-1,n)
    if(dayKey(+d)!==y*10000+m*100+n)return
    if(dayKey(+d)<dayKey(time)){y++;d.setFullYear(y,m-1,n);if(dayKey(+d)!==y*10000+m*100+n)return}
  }else if(rel||en){
    const amount=rel?integer(rel[1]??rel[3]):Number(en![1]),unit=rel?(rel[2]??rel[4]):en![2]
    if(!Number.isInteger(amount)||amount<=0)return
    if(/小时|分钟|hours?|minutes?/i.test(unit))return {dueAt:time+amount*(/小时|hours?/i.test(unit)?3600000:60000),timeKnown:true}
    d.setDate(d.getDate()+amount*(/周|星期|week/i.test(unit)?7:1))
  }else if(/大后天|后天|明天|明早|明晚|明日|今天|今晚|今早|今日|\b(?:tomorrow|today|tonight)\b/i.test(text)){
    const delta=/大后天/.test(text)?3:/后天/.test(text)?2:/明天|明早|明晚|明日|tomorrow/i.test(text)?1:0
    d.setDate(d.getDate()+delta)
  }else if(weekday){
    const wd='一二三四五六日'.indexOf(weekday[2].replace('天','日'))
    let delta=wd-(d.getDay()+6)%7
    if(weekday[1].startsWith('下')||(delta<0&&!/本周|这周/.test(weekday[1])))delta+=7
    d.setDate(d.getDate()+delta)
  }else return
  const clock=/(?:^|[^\d])(\d{1,2})[:：](\d{2})(?!\d)/.exec(text)
  const hour=new RegExp(`(${number})[点时](半|${number}分)?`).exec(text)
  const period=/凌晨|明早|早上|上午|中午|下午|晚上|明晚|今晚|睡前|tonight|morning|afternoon|evening/i.exec(text)?.[0]
  let h=clock?+clock[1]:hour?integer(hour[1]):!period?0:/下午|afternoon/i.test(period)?14:/中午/.test(period)?12:/晚|tonight|evening/i.test(period)?18:/睡前/.test(period)?21:/凌晨/.test(period)?0:8
  const minute=clock?+clock[2]:hour?.[2]?hour[2]==='半'?30:integer(hour[2].slice(0,-1)):0
  if(h<12 && /下午|晚|睡前|afternoon|evening|tonight|\bpm\b/i.test(text))h+=12
  if(!Number.isInteger(h)||!Number.isInteger(minute)||h<0||h>23||minute<0||minute>59)return
  d.setHours(h,minute,0,0)
  if(+d<time && dayKey(+d)!==dayKey(time))return
  return {dueAt:Math.max(time,+d),timeKnown:!!(clock||hour||period)}
}

type Entry={row:Evidence;title:string;offset:number;text:string;due:DueItem;cancelledAt?:number}
function target(text:string){
  return text.toLowerCase().replace(/(?:取消|不用|不再|别再|已经|已完成|提醒我|提醒|明天|后天|今天|那个|这条|这个|约定|了|吧|请|的|\d+[:：]\d+|\s|[，。！,!.])/g,'')
}

export class ProspectiveIndex {
  private days=new Map<number,Entry[]>()
  private entries:Entry[]=[]
  constructor(scope:Scope[]){
    for(const {rows,title} of scope){
      const pending:Entry[]=[]
      for(const row of rows){
        if(!['assistant','user'].includes(row.role)||row.incomplete)continue
        if(row.role==='user'&&cancel.test(row.text)){
          const subject=target(row.text)
          const matches=pending.filter(e=>!e.cancelledAt && (subject.length>=2?target(e.text).includes(subject):e.due.dueAt>=row.time))
          if(matches.length===1)matches[0].cancelledAt=row.time
        }
        for(const m of row.text.matchAll(/[^。！？!?\n；;]+[。！？!?；;]?/gu)){
          const text=m[0].trim()
          const strong=explicit.test(text)
          if(!text||text.length>900||(!strong&&!planned.test(text))||negative.test(text)||/[?？]$/.test(text))continue
          const when=deadline(text,row.time)
          if(!when||!Number.isFinite(when.dueAt))continue
          if(!strong && when.dueAt<=row.time)continue
          const offset=m.index!+m[0].indexOf(text)
          const due={id:hash(`${row.id}/${offset}`).slice(0,24),...when}
          const item={row,title,text,offset,due}
          const day=dayKey(when.dueAt)
          if(!this.days.has(day))this.days.set(day,[])
          this.days.get(day)!.push(item);this.entries.push(item);pending.push(item)
        }
      }
    }
  }
  lookup(now:number,closed:ReadonlySet<string>,all=false):Segment[]{
    const list=all?this.entries:this.days.get(dayKey(now))??[]
    return list.filter(e=>e.row.time<=now && !(e.cancelledAt!==undefined && e.cancelledAt<=now)
        && (all || (e.due.dueAt<=now&&!closed.has(e.due.id))))
      .sort((a,b)=>a.due.dueAt-b.due.dueAt || a.row.time-b.row.time)
      .map(({row,title,offset,text,due})=>({row,title,offset,text,due:{...due,closed:closed.has(due.id)},hitLine:1+(row.text.slice(0,offset).match(/\n/g)?.length??0)}))
  }
}

const cache=new WeakMap<Scope[],ProspectiveIndex>()
export function prospect(scope:Scope[],now=Date.now(),closed:ReadonlySet<string>=new Set(),all=false){
  let index=cache.get(scope)
  if(!index){index=new ProspectiveIndex(scope);cache.set(scope,index)}
  const segments=index.lookup(now,closed,all)
  const trace:Trace={links:[],appointments:true,notice:'从原话识别的约定，时间按本机日历推算。请核对原文和履行情况，不自动执行。'}
  return {segments,trace}
}
