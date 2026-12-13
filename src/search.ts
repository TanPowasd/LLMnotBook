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
const stop = new Set([
  // Chinese function words, pronouns, connectors and conversational fillers
  '怎么','什么','那个','这个','我们','你们','他们','她们','它们','咱们','大家','自己','别人',
  '之前','后来','当初','时候','一下','为什么','如何','最后','解决','记得','问题','原因','方案','当时','项目','以前','哪里','上次',
  '哪些','哪个','这些','那些','这里','那里','这儿','那儿','这样','那样','这么','那么','怎么样','怎么了','多少','几个',
  '已经','还是','或者','但是','不过','因为','所以','如果','虽然','而且','然后','接着','于是','其实','确实','应该','可以','可能','需要',
  '觉得','认为','好像','似乎','大概','比较','非常','特别','真的','真是','一直','总是','经常','刚才','刚刚','现在','目前','最近',
  '一点','一些','一起','一种','一个','没有','不是','不要','不能','不会','不知道','好的','好吧','谢谢','哈哈','哈哈哈','嗯嗯','是的','对呀',
  '的','了','吗','呢','吧','啊','呀','哦','嘛','啦','哈','嗯','呗','哇','哟',
  // English function words and apostrophe contraction fragments
  'the','and','for','that','this','these','those','with','from','into','onto','over','under','above','below','about','after','before','between','through','during',
  'how','why','what','when','where','who','whom','whose','which','while','until','since','because','though','although','whether',
  'is','am','are','was','were','be','been','being','have','has','had','do','does','did','will','would','could','should','can','may','might','must','shall',
  'to','of','in','on','at','by','as','up','down','out','off','or','nor','but','if','so','than','then','too','very','just','only','also','still','even','ever','yet',
  'not','no','any','some','all','both','each','every','few','more','most','other','another','such','own','same','much','many','here','there','now','once','again',
  'it','its','he','him','his','she','her','hers','they','them','their','theirs','you','your','yours','we','us','our','ours','my','me','mine',
  'don','didn','doesn','won','isn','aren','wasn','weren','haven','hasn','hadn','couldn','wouldn','shouldn','ve','re','ll',
  'get','got','getting','really','actually','something','anything','everything','nothing','someone','anyone','everyone',
])
// Single-character Chinese grammar glue excluded from standalone 1-char terms and cross-particle bigrams.
const zhParticle = new Set([...'的了着过吗呢吧啊呀哦嘛啦哈嗯呗哇哟'])
const zhCharStop = new Set([
  ...zhParticle,
  ...'我你他她它咱谁哪怎什几这那是在有和与跟把被给让向从到对为以也都很太最就又才再不没别未非',
  ...'一二两三四五六七八九十百千万个只条张本件次点位些种份套双架座台辆',
  ...'上中下里外前后左右大小多少长短高低好坏新旧真假快慢',
  ...'来去说看听做想知要会能可该得成当叫问回进出起开打拿找用买吃喝玩走跑坐站住睡',
])
const irregular:Record<string,string> = {
  bought:'buy',went:'go',gone:'go',took:'take',taken:'take',came:'come',gave:'give',given:'give',
  found:'find',told:'tell',wrote:'write',written:'write',ate:'eat',eaten:'eat',ran:'run',met:'meet',
  spent:'spend',sent:'send',built:'build',left:'leave',kept:'keep',felt:'feel',paid:'pay',heard:'hear',
  began:'begin',begun:'begin',drove:'drive',driven:'drive',spoke:'speak',spoken:'speak',
  chose:'choose',chosen:'choose',broke:'break',broken:'break',brought:'bring',thought:'think',
  taught:'teach',caught:'catch',knew:'know',known:'know',grew:'grow',grown:'grow',flew:'fly',flown:'fly',
  drew:'draw',drawn:'draw',wore:'wear',worn:'wear',won:'win',lost:'lose',sold:'sell',held:'hold',
  stood:'stand',understood:'understand',slept:'sleep',children:'child',people:'person',men:'man',women:'woman',
  mice:'mouse',teeth:'tooth',feet:'foot',
}
const vowel=/[aeiouy]/
function undouble(w:string){
  return w.length>=4 && w.at(-1)===w.at(-2) && !/[slfz]$/.test(w) ? w.slice(0,-1) : w
}
export function stem(raw:string){
  const w=irregular[raw]??raw
  if(w.length<4||!/^[a-z]+$/.test(w))return w
  if(w.length>=5&&w.endsWith('ies'))return w.slice(0,-3)+'i'
  if(w.length>=5&&w.endsWith('ied'))return w.slice(0,-3)+'i'
  if(w.length>=5&&w.endsWith('ying'))return w.slice(0,-4)+'i'
  if(w.length>=6&&w.endsWith('ily'))return w.slice(0,-3)+'i'
  let s=w
  if(s.length>=5&&/(?:ches|shes|sses|xes|zes)$/.test(s))s=s.slice(0,-2)
  else if(s.length>=4&&s.endsWith('s')&&!/[suiy]s$/.test(s))s=s.slice(0,-1)
  if(s.length>=6&&s.endsWith('ing')&&vowel.test(s.slice(0,-3)))s=undouble(s.slice(0,-3))
  else if(s.length>=5&&s.endsWith('ed')&&vowel.test(s.slice(0,-2)))s=undouble(s.slice(0,-2))
  else if(s.length>=6&&s.endsWith('ly')&&vowel.test(s.slice(0,-2)))s=s.slice(0,-2)
  if(s.length>=4&&s.endsWith('ie'))return s.slice(0,-1)
  if(s.length>=4&&s.endsWith('y')&&!/[aeiou]y$/.test(s))return s.slice(0,-1)+'i'
  if(s.length>=4&&s.endsWith('e')&&!/[aeiouy]e$/.test(s)&&vowel.test(s.slice(0,-1)))return s.slice(0,-1)
  return s
}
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
function tokenize(text:string) {
  const tf = new Map<string,number>()
  const weights = new Map<string,number>()
  let length = 0
  const add=(token:string,w:number)=>{
    tf.set(token,(tf.get(token)??0)+1)
    if((weights.get(token)??0)<w)weights.set(token,w)
    if(w>.5)length++
  }
  for (const [part] of text.matchAll(/[\p{Script=Han}]+|[a-z\d]+(?:[._:/-][a-z\d]+)*/gu)) {
    if (/^\p{Script=Han}/u.test(part)) {
      const seen2 = new Set<number>()
      for (const {segment,index} of segmenter.segment(part)) {
        if (segment.length > 1) {
          if (segment.length === 2) seen2.add(index)
          if (!stop.has(segment)) add(segment,1)
        } else if (!zhCharStop.has(segment)) {
          add(segment,.55)
        }
      }
      for (let i=1;i<part.length;i++) {
        if (seen2.has(i-1) || zhParticle.has(part[i-1]) || zhParticle.has(part[i])) continue
        const pair = part.slice(i-1,i+1)
        if (!stop.has(pair)) add(pair,.45)
      }
    } else {
      const pieces = /[._:/-]/.test(part) ? [part,...part.split(/[._:/-]/)] : [part]
      for (const word of pieces) {
        if (word.length <= 1 || word.length > 96 || stop.has(word)) continue
        const norm = /^[a-z]{4,}$/.test(word) ? stem(word) : word
        if (norm.length > 1 && !stop.has(norm)) add(norm,1)
      }
    }
  }
  return {tf,weights,length}
}
export function terms(text:string) {
  return new Set(tokenize(text).tf.keys())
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
  private postings = new Map<string,number[]>() // flat [fragIdx, tf, ...]
  private pairs?:Map<number,number[]>
  private channels = new Map<number,number[]>()
  private queries = 0
  private totalLen = 0
  private post<K>(map:Map<K,number[]>,key:K,n:number){
    const rows=map.get(key)
    if(!rows)map.set(key,[n])
    else if(rows.at(-1)!==n)rows.push(n)
  }
  constructor(rows:Evidence[]) { this.add(rows) }
  add(rows:Evidence[]) {
    if(this.pairs||this.channels.size){this.pairs=undefined;this.channels.clear()}
    for (const row of rows) {
      for (let at=0;at<row.text.length;at+=720) {
        const lower = row.text.slice(at,at+960).toLowerCase()
        const {tf,length} = tokenize(lower)
        const n = this.fragments.push({row,at,lower,length})-1
        this.totalLen += length
        for (const [key,count] of tf) {
          let list = this.postings.get(key)
          if (!list) { list = []; this.postings.set(key,list) }
          list.push(n,count)
        }
      }
    }
  }
  private channel(id:number,test:(lower:string)=>boolean){
    let list=this.channels.get(id)
    if(!list){
      list=[]
      for(let i=0;i<this.fragments.length;i++)if(test(this.fragments[i].lower))list.push(i)
      this.channels.set(id,list)
    }
    return list
  }
  private ensurePairs(){
    if(this.pairs)return this.pairs
    // Lazily build a bigram index once the snapshot is queried repeatedly.
    const map=new Map<number,number[]>()
    for(let n=0;n<this.fragments.length;n++){
      const lower=this.fragments[n].lower
      for(let i=1;i<lower.length;i++)this.post(map,lower.charCodeAt(i-1)*65536+lower.charCodeAt(i),n)
    }
    return this.pairs=map
  }
  *matches(raw:string,source?:string,semantic=false):Generator<Match> {
    const q = raw.trim().toLowerCase()
    check(q.length > 0 && !q.includes('\0'),'请输入有效检索词。')
    this.queries++
    const {tf:qtf,weights:qWeights} = tokenize(q)
    const scores = new Map<number,number>()
    const add = (i:number,score:number) => scores.set(i,(scores.get(i) ?? 0)+score)
    const total = this.fragments.length
    const avgLen = Math.max(8,this.totalLen/Math.max(1,total))
    const k1 = 1.5, b = .75
    for (const [term,qf] of qtf) {
      const posting = this.postings.get(term)
      if (!posting) continue
      const df = posting.length >> 1
      const idf = Math.log(1+(total-df+.5)/(df+.5))
      const qWeight = idf * (qWeights.get(term) ?? 1) * qf
      for (let j=0;j<posting.length;j+=2) {
        const i = posting[j], count = posting[j+1]
        const denom = count + k1 * (1 - b + b * this.fragments[i].length / avgLen)
        add(i,qWeight * (count * (k1 + 1)) / denom)
      }
    }
    const candidates=new Set(scores.keys())
    const include=(indices?:number[])=>{for(const i of indices??[])candidates.add(i)}
    const aliases = groups.filter((group,i)=>{
      if(!group.some(w=>contains(q,w)))return false
      include(this.channel(i,lower=>group.some(w=>contains(lower,w))));return true
    }).flat()
    const active=semantic?concepts.filter((pattern,i)=>{
      if(!pattern.test(q))return false
      include(this.channel(groups.length+i,lower=>pattern.test(lower)));return true
    }):[]
    if(q.length===1){
      for(let i=0;i<this.fragments.length;i++){
        if(!candidates.has(i)&&(!source||this.fragments[i].row.source===source)&&this.fragments[i].lower.includes(q))candidates.add(i)
      }
    }else if(q.length<=960){
      if(this.queries>=3||this.pairs){
        const pairs=this.ensurePairs()
        let rarest:number[]|undefined
        for(let j=1;j<q.length;j++){
          const pair=pairs.get(q.charCodeAt(j-1)*65536+q.charCodeAt(j))
          if(!pair){rarest=undefined;break}
          if(!rarest||pair.length<rarest.length)rarest=pair
        }
        include(rarest)
      }else{
        for(let i=0;i<this.fragments.length;i++){
          if(!candidates.has(i)&&(!source||this.fragments[i].row.source===source)&&this.fragments[i].lower.includes(q))candidates.add(i)
        }
      }
    }
    for (const i of candidates) {
      const f=this.fragments[i]
      if (source && source !== f.row.source) continue
      const exact = f.lower.indexOf(q)
      const expanded = aliases.filter(a=>contains(f.lower,a))
      const shared=active.flatMap(pattern=>pattern.exec(f.lower)?.[0]??[])
      if (exact < 0 && !scores.has(i) && !expanded.length && !shared.length) continue
      const literal = [...qtf.keys()].filter(k=>f.lower.includes(k)).sort((a,b)=>b.length-a.length)
      if (!literal.length && scores.has(i)) {
        for (const [word] of f.lower.matchAll(/[a-z]{4,}/g)) {
          if (qtf.has(stem(word))) { literal.push(word); if (literal.length===4) break }
        }
      }
      const matched = [...new Set([...(exact>=0?[q]:[]), ...literal,...expanded,...shared])].slice(0,8)
      const cosine=shared.length?shared.length/Math.sqrt(active.length*concepts.filter(pattern=>pattern.test(f.lower)).length):0
      const pos=matched.length?Math.max(0,f.lower.indexOf(matched[0])):0
      yield {row:f.row,position:f.at+pos,matched,exact:exact>=0,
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
