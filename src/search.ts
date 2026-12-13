import type { Evidence, Hit } from './protocol.js'
import { check } from './evidence.js'

// Expansion terms are retrieval hints only. They never enter the source text.
const groups = [
  ['卡死','卡顿','假死','死锁','阻塞','锁等待','无响应','hang','hung','freeze','frozen','deadlock','blocked','lock wait','lock contention','not responding'],
  ['偶发','随机出现','间歇','sporadic','intermittent','flaky','occasionally'],
  ['超时','timeout','timed out','etimedout','deadline exceeded'],
  ['崩溃','闪退','crash','segfault','segmentation fault','panic','fatal error'],
  ['内存不足','内存溢出','oom','out of memory','heap limit'],
  ['并发','竞态','concurrency','race condition','concurrent'],
  ['权限','访问被拒','permission denied','eacces','forbidden','access denied'],
  ['登录','登陆','认证','sign in','login','auth','authentication'],
  ['重试','退避','retry','backoff'], ['缓存','cache','cached'],
  ['限流','请求过多','rate limit','too many requests','429'],
  ['回退','回滚','rollback','revert'], ['故障','报错','异常','exception','error'],
]
const stop = new Set(['怎么','什么','那个','我们','之前','后来','当初','时候','一下','为什么','如何','这个','最后','解决','记得','问题','原因','方案','当时','项目','以前','哪里','上次','的','了','吗','the','how','why','was','did','what','and','for','that'])
const segmenter = new Intl.Segmenter('zh',{granularity:'word'})
function contains(text:string,alias:string){
  if (/\p{Script=Han}/u.test(alias)) return text.includes(alias)
  let pos=text.indexOf(alias)
  while(pos>=0){
    if(!/[a-z0-9]/.test(text[pos-1]??'')&&!/[a-z0-9]/.test(text[pos+alias.length]??''))return true
    pos=text.indexOf(alias,pos+1)
  }
  return false
}
export function terms(text:string) {
  const words = new Set<string>()
  for (const [part] of text.matchAll(/[\p{Script=Han}]+|[a-z\d]+(?:[._:/-][a-z\d]+)*/gu)) {
    if (/^\p{Script=Han}/u.test(part)) {
      for (const {segment} of segmenter.segment(part)) {
        if (segment.length > 1 && !stop.has(segment)) words.add(segment)
      }
      for (let i=1;i<part.length;i++) {
        const pair = part.slice(i-1,i+1)
        if (!stop.has(pair)) words.add(pair)
      }
    } else {
      for (const word of [part,...part.split(/[._:/-]/)]) {
        if (word.length > 1 && word.length <= 96 && !stop.has(word)) words.add(word)
      }
    }
  }
  return words
}

type Fragment = { row:Evidence; at:number; lower:string; length:number }
export type Match={row:Evidence;position:number;matched:string[];exact:boolean;lexical:number;aliases:number;concepts:number}

// Sparse bilingual concept vectors. These features affect candidate discovery only.
// Require an actual match for a concept on both sides, never match on time alone.
const concepts=[
  /没(?:有)?反应|不响应|转圈|卡住|卡死|死锁|无响应|\b(?:deadlock|stalled|unresponsive|lock contention|hung|frozen)\b/i,
  /无法登入|登不进|进不去账号|登录失败|认证失败|\b(?:login failed|invalid credentials|sign.in failure|unauthorized)\b/i,
  /响应太慢|延迟过高|等了很久|响应慢|\b(?:high latency|slow response|timed out|timeout)\b/i,
  /内存不够|内存爆了|内存耗尽|\b(?:out of memory|oom|heap limit)\b/i,
  /撤回发布|退回旧版|恢复旧版|还原版本|回滚|\b(?:rollback|rolled back|reverted)\b/i,
  /反复尝试|重新尝试|重试|\b(?:retry|retrying|backoff|retried)\b/i,
  /访问不了|没有权限|禁止访问|权限不足|\b(?:permission denied|forbidden|access denied|eacces)\b/i,
  /灰度发布|小流量上线|小范围发布|\b(?:canary deployment|canary release|staged rollout)\b/i,
  /重复提交|重复执行|幂等|\b(?:idempotent|idempotency|duplicate request)\b/i,
  /断电后丢失|保存到磁盘|写入磁盘|持久化|\b(?:durability|persisted|persistence|flush to disk)\b/i,
]
export class SearchIndex {
  private fragments:Fragment[] = []
  private postings = new Map<string,number[]>()
  constructor(rows:Evidence[]) { this.add(rows) }
  add(rows:Evidence[]) {
    for (const row of rows) {
      for (let at=0;at<row.text.length;at+=720) {
        const lower = row.text.slice(at,at+960).toLowerCase()
        const keys = terms(lower)
        const n = this.fragments.push({row,at,lower,length:keys.size})-1
        for (const key of keys) {
          const list = this.postings.get(key)
          if (list) list.push(n)
          else this.postings.set(key,[n])
        }
      }
    }
  }
  *matches(raw:string,source?:string,semantic=false):Generator<Match> {
    const q = raw.trim().toLowerCase()
    check(q.length > 0 && q.length <= 240,'请输入不超过 240 字的检索词。')
    const keys = terms(q)
    const scores = new Map<number,number>()
    const add = (i:number,score:number) => scores.set(i,(scores.get(i) ?? 0)+score)
    for (const term of keys) {
      const posting = this.postings.get(term) ?? []
      const idf = Math.log(1+(this.fragments.length+.5)/(posting.length+.5))
      for (const i of posting) add(i,idf * 2.2 / (1.3+.9*this.fragments[i].length/80))
    }
    const aliases = groups.filter(group=>group.some(w=>contains(q,w))).flat()
    const active=semantic?concepts.filter(pattern=>pattern.test(q)):[]
    for (const [i,f] of this.fragments.entries()) {
      if (source && source !== f.row.source) continue
      const exact = f.lower.indexOf(q)
      const expanded = aliases.filter(a=>contains(f.lower,a))
      const shared=active.flatMap(pattern=>pattern.exec(f.lower)?.[0]??[])
      if (exact < 0 && !scores.has(i) && !expanded.length && !shared.length) continue
      const literal = [...keys].filter(k=>f.lower.includes(k)).sort((a,b)=>b.length-a.length)
      const matched = [...new Set([...(exact>=0?[q]:[]), ...literal,...expanded,...shared])].slice(0,8)
      const cosine=shared.length?shared.length/Math.sqrt(active.length*concepts.filter(pattern=>pattern.test(f.lower)).length):0
      yield {row:f.row,position:f.at+f.lower.indexOf(matched[0]),matched,exact:exact>=0,
        lexical:scores.get(i)??0,aliases:Math.min(4,expanded.length),concepts:cosine}
    }
  }
  search(raw:string,titles:Map<string,string>,source?:string,pinned:ReadonlySet<string>=new Set(),perPassage=false,oldest=false):Hit[] {
    const best = new Map<string,Hit & {score:number}>()
    for(const {row,position,matched,exact,lexical,aliases} of this.matches(raw,source)){
      const score=(lexical+(exact?18:0)+aliases*2)*(pinned.has(row.id)?1.35:1)
      const start = Math.max(0,position-55)
      const resultKey=perPassage?`${row.id}:${start}`:row.id
      if (score <= (best.get(resultKey)?.score ?? 0)) continue
      const line = 1+(row.text.slice(0,position).match(/\n/g)?.length??0)
      const {id,role,time,seq,incomplete} = row
      best.set(resultKey,{id,role,time,seq,incomplete,source:row.source,score,matched,line,
        title:titles.get(row.source)!,excerpt:row.text.slice(start,start+300),offset:start})
    }
    return [...best.values()].sort((a,b)=>b.score-a.score||(oldest?-1:1)*(b.time-a.time||b.seq-a.seq))
      .slice(0,40).map(({score,...hit})=>hit)
  }
}
