import { isAbsolute } from 'node:path'
import { Notebook,Notice } from './core.js'
import type { Services,Session } from './core.js'
import type { Event } from './evidence.js'
import {channel,plugin} from './protocol.js'
import { recallTool } from './recall.js'
import type { RetrievalOptions } from './ranking.js'

type Handler=(method:string,body:unknown,signal:AbortSignal,peer:{principal:{kind:string}})=>Promise<unknown>
interface Host extends Services {
  tools:{register(tool:ReturnType<typeof recallTool>):()=>void}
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
  ctx.tools.register(recallTool(notebook))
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
