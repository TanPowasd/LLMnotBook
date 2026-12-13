// Loaded only in the disposable live-test profile. Observe the actual DSH loop without supplying answers.
import {randomUUID} from 'node:crypto'
export const inject=['sessions','agents','tools','llm','connection','webServer']
export function apply(ctx){
  const pending=new Map()
  let requests=0
  ctx.tools.guard(exec=>exec.name==='notebook_recall'?undefined:'This test permits notebook_recall only.')
  ctx.on('llm/stream',(options,next)=>{
    const run=pending.get(options.sessionId)
    if(!run || options.provider!==run.route.provider || options.model!==run.route.model || options.purpose || ++requests>7){
      throw Error('Outside the live test route or request limit')
    }
    const names=(options.tools??[]).map(t=>t.name)
    if(names.some(name=>name!=='notebook_recall'))throw Error('Unexpected tool exposed')
    const containsCode=JSON.stringify([options.system,options.tools,options.messages]).includes(run.code)
    run.steps.push({containsCode,tools:names})
    if(run.blind && run.steps.length===1 && containsCode)throw Error('Answer present before retrieval')
    return next()
  },{prepend:true})
  ctx.connection.rpc.handle('/live-check',async(method,{sessionId,route,question,code,blind},signal,peer)=>{
    const agent=ctx.agents.get(sessionId),session=ctx.sessions.get(sessionId)
    if(peer.principal.kind!=='owner'||!agent||session?.header.cwd!==process.cwd()||agent.session!==session)throw Error('Wrong test workspace')
    if(method!=='turn'||pending.has(sessionId))throw Error('Invalid test request')
    agent.model.select(route)
    const release=agent.ctx.tools.restrict({allow:['notebook_recall']})
    const state={route,code,blind,steps:[]}
    const start=session.seq
    pending.set(sessionId,state)
    try{
      agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:question}]})
      await agent.whenIdle()
      await ctx.sessions.flush(session)
      const events=await session.readEvents(start)
      const tools=[],messages=[]
      for(const e of events){
        const m=e.data.message
        if(e.type==='tool/call')tools.push({name:e.data.name,id:e.data.callId,args:e.data.arguments})
        if(e.type==='tool/result'){
          const call=tools.find(c=>c.id===m.toolCallId)
          if(call)call.output=m.content.filter(b=>b.type==='text').map(b=>b.text).join('')
        }
        if(e.type==='assistant/message')messages.push({provider:m.source.provider,model:m.source.model,
          text:m.content.filter(b=>b.type==='text').map(b=>b.text).join('')})
      }
      return {ok:true,value:{steps:state.steps,tools,messages,events:events.map(e=>e.type)}}
    }finally{pending.delete(sessionId);release()}
  })
}
