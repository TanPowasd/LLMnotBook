// Only mounted by host-smoke.mjs inside a fresh temporary profile.
import {randomUUID} from 'node:crypto'
export const inject=['sessions','agents','llm','connection','webServer']
export function apply(ctx){
  const turns=new Map()
  // A deterministic reader only in this temporary profile. Never dispatch a model request.
  ctx.on('llm/stream',async function* (options){
    const turn=turns.get(options.sessionId)
    if(turn && !options.purpose){
      if(options.provider!=='fixture' || ++turn.steps>3)throw Error('Unexpected test model step')
      const schema=options.tools?.find(tool=>tool.name==='notebook_recall')
      if(!schema || (turn.schema && turn.schema!==JSON.stringify(schema)))throw Error('Missing or changed recall schema')
      turn.schema=JSON.stringify(schema)
      if(turn.steps===1){
        turn.hints=options.messages.filter(m=>m.source?.kind==='llmnotbook-reminder').map(m=>m.content[0].text)
        turn.leaked=/校对星图|核对清单|打印日程表/.test(JSON.stringify(options.messages))
      }
      const message=options.messages.findLast(m=>m.role==='tool' && m.toolCallId===turn.callId)
      const result=message && JSON.parse(message.content[0].text)
      if(result)turn.results.push(result)
      if(turn.steps===1 || (turn.steps===2 && result?.status==='evidence')){
        const query=turn.steps===1?(turn.hints.length?'@due':turn.resume?'@recent':'灰度环境'):result.evidence[0].citation
        const block={type:'tool-call',name:'notebook_recall',id:randomUUID(),arguments:JSON.stringify({query})}
        turn.callId=block.id
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments}
        yield {type:'block-end',index:0,block}
        yield {type:'finish',reason:{kind:'tool-calls'}}
      }else{
        const text=result?.evidence?.[0]?.citation??'未能确认。'
        yield {type:'block-end',index:0,block:{type:'text',text}}
        yield {type:'finish',reason:{kind:'stop'}}
      }
      return
    }
    const data=JSON.parse(options.messages[0].content[0].text)
    if(options.tools || options.sessionId || options.messages.length!==1 || options.provider!=='fixture')throw Error('Not isolated')
    const doc=data.sources.find(s=>s.text.includes('先用灰度环境压测'))
    const log=data.sources.find(s=>s.text.includes('保留现有重试策略'))
    const follow=data.question==='压测通过就能直接切换吗？'
    if(follow && (data.previousQuestion!=='登录队列的修复方案和切换条件是什么？' ||
      /暂时保留原有重试策略|验收条件是并发登录/.test(JSON.stringify(options.messages))))throw Error('Unexpected follow-up context')
    const claims=doc && log ? follow ? [
      {kind:'plan',text:'还不能直接切换。压测通过后，需要再决定是否切换。',refs:[{n:log.n,quote:'压测通过后再决定要不要切换。'},{n:doc.n,quote:'先用灰度环境压测，确认并发登录不再超时。'}]},
    ] : [
      {kind:'plan',text:'先缩短事务持锁时间，暂时保留原有重试策略。',refs:[{n:log.n,quote:'先缩短事务持锁时间，保留现有重试策略。'}]},
      {kind:'fact',text:'切换前先在灰度环境压测，验收条件是并发登录不再超时。',refs:[{n:doc.n,quote:'先用灰度环境压测，确认并发登录不再超时。'},{n:log.n,quote:'压测通过后再决定要不要切换。'}]},
    ]:[]
    const text=JSON.stringify({claims})
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'text-delta',index:0,text}
    yield {type:'block-end',index:0,block:{type:'text',text}}
    yield {type:'finish',reason:{kind:'stop'}}
  },{prepend:true})
  ctx.connection.rpc.handle('/fixture',async(method,{sessionId,model},signal,peer)=>{
    if(!['seed','recall','progress','second','resume','promise'].includes(method)||peer.principal.kind!=='owner')throw Error('Invalid fixture')
    const session=ctx.sessions.get(sessionId)
    if(!session || session.header.cwd!==process.cwd())throw Error('Unexpected fixture cwd')
    const agent=ctx.agents.get(sessionId)
    agent.model.select({provider:'fixture',model:model??'local-test'})
    if(method==='recall'||method==='resume'){
      const turn={steps:0,results:[],resume:method==='resume'}
      turns.set(sessionId,turn)
      try{
        agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text:turn.resume?'接着上次做':'压测通过就能切换吗？'}]})
        await agent.whenIdle()
        const events=await session.readEvents()
        const errors=events.filter(e=>e.type==='tool/result' && e.data.message.isError).map(e=>e.data.message.content[0].text)
        return {ok:true,value:{...turn,errors,events:events.map(e=>e.type)}}
      }finally{turns.delete(sessionId)}
    }
    const messages=method==='promise'?['今天提醒我校对星图。','提醒我两小时后核对清单。','明天提醒我打印日程表。']:method==='second'?['请检查报表导出功能。','下一步核对导出的列名。']:method==='progress'?[
      '请修复登录队列，先不要上线。','阻塞项是灰度资源未就绪。','下一步先核对压测记录，再讨论切换。',
    ]:[
      '帮我看看，为什么两台机器同时登录会偶尔没反应？',
      '复现日志：intermittent deadlock while waiting for transaction lock\n位置：src/auth/session_queue.ts:84',
      '先缩短事务持锁时间，保留现有重试策略。压测通过后再决定要不要切换。',
    ]
    for (const text of messages)session.append('user/message',{id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]},{surfaceOp:'append'})
    await ctx.sessions.flush(session)
    return {ok:true,value:true}
  })
}
