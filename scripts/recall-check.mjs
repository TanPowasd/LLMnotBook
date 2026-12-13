// Local synthetic regression comparison. No network, real sessions or provider credentials.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {apply} from '../lib/index.js'
import {cases,transcript} from '../test/recall-cases.mjs'

// Only run previously verified local release builds, if present. Never execute an arbitrary archive.
const hashes={
  '0.3.0':'03311ca05d69623b2b4c1080e2ab1ec5362cc2feb197a657fc9860bea7bcf55d',
  '0.4.0':'b6170f62176c77dc93e23115fecd87df68d0260f9c9ba72b6a4fa5c9b2e491f6',
}
const variants=[]
for(const [version,hash] of Object.entries(hashes)){
  const archive=`dsh-llmnotbook-${version}.tgz`
  const data=await readFile(archive).catch(e=>{if(e.code!=='ENOENT')throw e})
  if(!data || createHash('sha256').update(data).digest('hex')!==hash){console.log(`Skipping unavailable reference ${version}`);continue}
  const code=execFileSync('tar',['-xOf','-','package/lib/index.js'],{input:data,windowsHide:true})
  const previous=await import('data:text/javascript;base64,'+code.toString('base64'))
  variants.push([version,previous.apply,{}])
}
variants.push(['current',apply,{}])
for(const flag of ['aliases','concepts','temporal','relations','diversity','resume'])variants.push([`no ${flag}`,apply,{[flag]:false}])

const root=await realpath(await mkdtemp(join(tmpdir(),'notebook-recall-check-')))
const signal=new AbortController().signal
const route={provider:'synthetic',model:'offline'}
const median=xs=>xs.sort((a,b)=>a-b)[Math.floor(xs.length/2)]
async function run([name,install,retrieval],sample){
  const cwd=await mkdtemp(join(root,'case-'))
  const header={cwd,id:'session',createdAt:1}
  const events=transcript(sample.items)
  const session={header,id:header.id,inheritedEventCount:0,seq:events.length,requestHeader:()=>({config:route}),readEvents:async()=>events}
  const agent={session,id:header.id,model:{current:()=>route}}
  let rpc,tool,dispose
  install({agents:{get:()=>agent},sessions:{get:()=>session},llm:{stream(){throw Error('offline only')}},
    workingDirectory:{get:()=>cwd,host:()=>undefined},sessionQuery:{listSessions:async()=>[{header}],readSession:async()=>({session:header,events,inheritedEventCount:0})},
    commands:{register(){}},effect(init){dispose=init()},on(){},tools:{register(t){tool=t}},connection:{rpc:{handle(_,h){rpc=h}}},
  },{dataRoot:join(cwd,'memory'),retrieval:{...retrieval,maxExcerpts:6}})
  const call=async(method,body={})=>{
    const r=await rpc(method,{sessionId:header.id,...body},signal,{principal:{kind:'owner'}})
    assert.ok(r.ok,r.error?.message);return r.value
  }
  try{
    const preview=await call('preview')
    const selected=preview.sources.map(s=>s.id)
    const view=await call('import',{ticket:preview.ticket,selected})
    await call('share',{enabled:true,confirm:'授权主代理',route,selected,versions:view.sources.map(s=>s.version)})
    const times=[]
    let raw
    for(let i=0;i<6;i++){
      const start=performance.now()
      raw=await tool.execute({query:sample.query},{agent,toolStep:{},signal})
      if(i)times.push(performance.now()-start)
    }
    const reply=JSON.parse(raw)
    assert.ok(['evidence','insufficient'].includes(reply.status),`${name}: ${raw}`)
    const hits=reply.evidence??[]
    assert.ok(hits.length<=6 && hits.every(h=>h.text.length<=470))
    const required=sample.required
    const covered=required.filter(s=>hits.some(h=>h.text.includes(s))).length
    const noise=hits.filter(h=>![...required,...sample.relevant??[]].some(s=>h.text.includes(s))).length
    return {covered,noise,chars:raw.length,hits:hits.length,ms:median(times)}
  }finally{await dispose()}
}
console.log('One tool call per case, at most 6 excerpts of 470 UTF-16 units. Median of 5 warm calls per case.')
const rows=[]
for(const variant of variants){
  const stats=[]
  for(const sample of cases)stats.push(await run(variant,sample))
  const sum=key=>stats.reduce((n,r)=>n+r[key],0)
  rows.push({variant:variant[0],evidence:`${sum('covered')}/${cases.reduce((n,s)=>n+s.required.length,0)}`,
    noise:sum('noise'),excerpts:sum('hits'),jsonChars:sum('chars'),calls:cases.length,medianMs:median(stats.map(s=>s.ms)).toFixed(2)})
}
console.table(rows)
