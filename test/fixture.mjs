// Only mounted by host-smoke.mjs inside a fresh temporary profile.
import {randomUUID} from 'node:crypto'
export const inject=['sessions','connection','webServer']
export function apply(ctx){
  ctx.connection.rpc.handle('/fixture',async(method,{sessionId},signal,peer)=>{
    if(method!=='seed'||peer.principal.kind!=='owner')throw Error('Invalid fixture')
    const session=ctx.sessions.get(sessionId)
    if(!session || session.header.cwd!==process.cwd())throw Error('Unexpected fixture cwd')
    const messages=[
      '帮我看看，为什么两台机器同时登录会偶尔没反应？',
      '复现日志：intermittent deadlock while waiting for transaction lock\n位置：src/auth/session_queue.ts:84',
      '先缩短事务持锁时间，保留现有重试策略。压测通过后再决定要不要切换。',
    ]
    for (const text of messages)session.append('user/message',{id:randomUUID(),role:'user',source:{kind:'user'},content:[{type:'text',text}]},{surfaceOp:'append'})
    await ctx.sessions.flush(session)
    return {ok:true,value:true}
  })
}
