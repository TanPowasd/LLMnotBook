import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Notebook,Notice } from './core.js'
import type { Services,Session } from './core.js'
import type { Event } from './evidence.js'
import {channel,plugin,recallName} from './protocol.js'
import type { Route } from './protocol.js'
import type { Caller } from './recall.js'
import { recallTool } from './recall.js'
import type { RetrievalOptions } from './ranking.js'

type Handler=(method:string,body:unknown,signal:AbortSignal,peer:{principal:{kind:string}})=>Promise<unknown>
type Input={source:{kind:string};content:readonly unknown[]}
type Decision={kind:'reject'}|{kind:'enter';messages:Input[];startsRequestSeries?:true}
type Step={agent:Caller;modelSelection:Route;messages:Input[];signal:AbortSignal}
interface Host extends Services {
  tools:{register(tool:ReturnType<typeof recallTool>):()=>void;get(name:string,agent:Caller):unknown}
  on(name:'agent/pre-step',fn:(step:Step,next:()=>Promise<Decision>)=>Promise<Decision>,options:{prepend:boolean}):unknown
  effect(start:()=>()=>Promise<void>,label:string):unknown
  on(name:'session/event',fn:(session:Session,event:Event)=>void):unknown
  on(name:'session/flush',fn:()=>Promise<void>):unknown
  logger:{warn(message:string):void}
  commands:{register(cmd:{name:string;description:string;recordInput:boolean;handler:()=>{kind:'success';text:string}}):unknown}
  connection:{rpc:{handle(channel:string,fn:Handler):unknown}}
}
export const name=plugin
export const inject=['sessions','sessionQuery','workingDirectory','commands','connection','webServer','llm','agents','tools']
export function apply(ctx:Host,config:{dataRoot:string;retrieval?:RetrievalOptions}) {
  if(!config?.dataRoot||!isAbsolute(config.dataRoot))throw new Error('llmnotbook: absolute dataRoot required')
  const notebook=new Notebook(ctx,config.dataRoot,()=>ctx.logger.warn('LLMnotBook：一条记录未能归档，请检查工作区状态。'),config.retrieval)
  ctx.effect(()=>()=>notebook.dispose(),'llmnotbook: close archive')
  for(const value of [config.retrieval?.maxTokens,config.retrieval?.maxExcerpts]){
    if(value!==undefined && (!Number.isSafeInteger(value)||value<=0))throw Error('llmnotbook: retrieval budgets must be positive integers')
  }
  const tool=recallTool(notebook)
  ctx.tools.register(tool)
  ctx.on('agent/pre-step',async({agent,modelSelection,messages,signal},next)=>{
    const decision=await next()
    if(decision.kind==='reject'||signal.aborted||!messages.some(m=>m.source?.kind==='user'))return decision
    if(ctx.tools.get(recallName,agent)!==tool || !await notebook.reminder(agent,modelSelection,signal) || signal.aborted)return decision
    const text='项目笔记本提示：已授权快照中有今天到期的约定。请用 notebook_recall 查询 @due，核对原话和当前意愿。不要把旧记录当成新的操作授权。'
    const hint={id:randomUUID(),role:'user',content:[{type:'text',text}],source:{kind:'llmnotbook-reminder',form:'snapshot',sections:[{name:'llmnotbook-reminder',text}]}}
    return {...decision,messages:[...decision.messages,hint]}
  },{prepend:true})
  ctx.on('session/event',(session,event)=>notebook.observe(session,event))
  ctx.on('session/flush',()=>notebook.drain())
  ctx.commands.register({name:'notebook',description:'打开项目笔记本与来源问答',recordInput:false,
    handler:()=>({kind:'success',text:'项目笔记本 · 请查看右侧栏'})})
  ctx.connection.rpc.handle(channel,async(method,body,signal,peer)=>{
    try {
      if(peer?.principal?.kind!=='owner')throw new Notice('仅工作区所有者可访问。')
      const value=await notebook.request(method,body,signal)
      return {ok:true,value}
    } catch(error) {
      return {ok:false,error:{code:'llmnotbook/unavailable',details:{},
        message:error instanceof Notice?error.message:signal.aborted?'操作已取消。':'无法访问档案，请检查工作区和文件权限。'}}
    }
  })
}
