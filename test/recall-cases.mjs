// Shared by the isolated RPC checks and local retrieval regressions. No user data.
export const transcript=(items)=>items.map(([role,text],seq)=>{
  const content=[{type:'text',text}]
  const event={seq,time:1000+seq}
  if(role==='user')return {...event,type:'user/message',data:{source:{kind:'user'},content}}
  return {...event,type:role==='result'?'tool/result':'assistant/message',data:{message:{content}}}
})
export const cases=[
  {name:'counterevidence',query:'离线缓存',items:[
    ['user','离线缓存尚未启用，仍在等待审批。'],
    ...Array.from({length:10},(_,i)=>['assistant',`第 ${i+1} 次复述，离线缓存已启用。`]),
  ],required:['尚未启用','已启用']},
  {name:'resume',query:'@recent',items:[
    ['user','请修复登录队列，先不要上线。'],['assistant','我已经完成修复。'],
    ['result','登录队列回归测试通过，18 passed, 0 failed'],
    ['user','阻塞项是灰度资源未就绪。'],['user','下一步先复核压测记录。'],
    ...Array.from({length:20},(_,i)=>['result',`目录扫描输出 ${i}`]),
  ],required:['不要上线','18 passed','灰度资源','复核压测'],relevant:['完成修复']},
  {name:'paraphrase',query:'服务为何一直没反应',items:[
    ['user','排查记录'],['result','worker stalled: lock contention in queue.c'],
  ],required:['lock contention']},
  {name:'identifier',query:'session_queue.ts',items:[
    ['result','位置 src/auth/session_queue.ts:84'],
    ...Array.from({length:9},(_,i)=>['result',`session-${i}.ts`]),
  ],required:['session_queue.ts:84']},
  {name:'no-hit',query:'火星轨道周期',items:[['user','请修复登录队列。']],required:[]},
  {name:'alias',query:'限流',items:[['result','HTTP 429: too many requests']],required:['429']},
  {name:'near-duplicates',query:'同步服务',items:[
    ['user','生产同步服务暂未启用，必须审批。'],
    ...Array.from({length:45},(_,i)=>['assistant',`同步服务已启用，生产环境部署顺利（跟踪编号 ${100+i}）。`]),
  ],required:['暂未启用','已启用']},
  {name:'timeline',query:'最初的目标版本',items:[
    ...Array.from({length:52},(_,i)=>['user',`目标版本定为 release-${100+i}。`]),
  ],required:['release-100'],relevant:['目标版本定为']},
]
