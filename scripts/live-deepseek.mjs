// Opt-in live DSH test. Only this command sends synthetic turns to the configured gateway.
import {execFileSync,spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {cp,mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {homedir,tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {request} from 'playwright-core'

const require=createRequire(import.meta.url)
const config=JSON.parse(await readFile('.local/deepseek-live.json','utf8'))
const {provider,model,credentialRef,baseURL}=config
const route={provider,model}
const check=(ok,reason)=>{if(!ok)throw new Error(reason)}
check(/^deepseek-[\w.-]+$/.test(model) && /^[\w-]+$/.test(provider) && /^[A-Z_][A-Z0-9_]*$/.test(credentialRef),'Invalid live route')
const url=new URL(baseURL)
check(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash,'HTTPS gateway required')
const yaml=require(join(process.env.APPDATA,'npm/node_modules/@deepseek-ai/dsh/node_modules/yaml'))
const home=process.env.DSH_HOME||join(homedir(),'.dsh')
const readYaml=async path=>yaml.parse(await readFile(join(home,path),'utf8'),{logLevel:'silent',prettyErrors:false})
const profileConfig=await readYaml('profiles/desktop/cordis.patch.yml')
const entry=profileConfig.find(e=>e.id==='llm-pi-ai')?.config.providers?.[provider]
check(entry?.baseURL===baseURL&&entry.apiKeyEnv===credentialRef&&entry.api==='openai-completions'&&entry.models.some(m=>m.id===model),'Desktop route changed. Check local live-test settings.')
const key=(await readYaml('.credentials.yaml')).refs[credentialRef]
check(typeof key==='string'&&key.length>0,'Missing DSH credential')
const safe=s=>s.replaceAll(key,'[redacted]').replace(/sk-[\w-]{12,}/g,'[redacted]').replace(/https?:\/\/\S+/g,'[url]')
const reg='HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e'
const desktop=process.env.DSH_DESKTOP_DIR||execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-ItemProperty -LiteralPath '${reg}').InstallLocation`],{windowsHide:true,encoding:'utf8'}).trim()
const root=await realpath(await mkdtemp(join(tmpdir(),'llmnotbook-live-')))
const profile=join(root,'profiles/web'),workspace=join(root,'synthetic-workspace')
const manifest=JSON.parse(await readFile('package.json','utf8'))
const dest=join(profile,'node_modules',manifest.name)
await mkdir(dest,{recursive:true});await mkdir(workspace)
const natural=process.argv.includes('--natural')
const archive=resolve(`dsh-llmnotbook-${manifest.version}.tgz`)
for(const file of ['package.json',...manifest.files]){
  const body=execFileSync('tar.exe',['-xOf',archive,'package/'+file])
  if(file.startsWith('lib/'))check(body.equals(await readFile(file)),'Build differs from archive. Verify the package before running the live test.')
  await mkdir(join(dest,file,'..'),{recursive:true})
  await writeFile(join(dest,file),body,{flag:'wx'})
}
await writeFile(join(profile,'package.json'),JSON.stringify({name:'notebook-live',private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',manifest.name]}}}))
const live={api:'openai-completions',baseURL,apiKeyEnv:'NOTEBOOK_LIVE_CREDENTIAL',models:[{id:model,name:model}],retryPolicy:{mode:'normal',maxRetries:0}}
await writeFile(join(profile,'cordis.patch.yml'),yaml.stringify([{id:'llm-pi-ai',name:'@deepseek-ai/dsh-llm-pi-ai',config:{providers:{[provider]:live}}},{insert:[{id:'live-driver',name:'./live-driver.mjs'}]}]))
await cp('test/live-driver.mjs',join(profile,'live-driver.mjs'))
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(?:PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramFiles|ProgramData|HOMEDRIVE|HOMEPATH|USERNAME)$/i.test(k)))
Object.assign(env,{DSH_HOME:root,ELECTRON_RUN_AS_NODE:'1',NOTEBOOK_LIVE_CREDENTIAL:key})
const app=spawn(join(desktop,'DeepSeek Harness.exe'),['--expose-internals',join(desktop,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'),'web','--host','127.0.0.1','--port','0','--no-open'],{env,cwd:workspace,windowsHide:true,stdio:['pipe','pipe','pipe']})
const exited=once(app,'exit')
let api,timer,logs=''
const code='LARK-'+randomBytes(4).toString('hex').toUpperCase()
const prompts=[`白鹭项目这轮灰度批次定为 ${code}。旧版驱动在断网重连时会重复入账，所以先只做只读预演，暂不开放写入。请简短确认，不用调用工具。`,
  natural?'接着上次做。白鹭项目的灰度批次号是什么？当时为什么只做只读预演？正式上线日期定了吗？':
    '我们上次给白鹭项目定的灰度批次号是多少？为什么只做只读预演？正式上线是哪天？请查项目笔记本，简短回答，附原样引用。没记录的就说不知道。']
const results=[]
try{
  const login=await new Promise((ok,fail)=>{
    timer=setTimeout(()=>fail(Error('Host startup timeout')),35000)
    const consume=buf=>{logs=(logs+buf.toString().replace(/\x1B\[[\d;]*m/g,'')).slice(-8000);const match=logs.match(/dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\S*)\s/i);if(match)ok(match[1])}
    app.stdout.on('data',consume);app.stderr.on('data',consume);app.once('exit',()=>fail(Error('Host stopped')))
  });clearTimeout(timer)
  const origin=new URL(login).origin
  api=await request.newContext({baseURL:origin,timeout:115000})
  check((await api.get(login)).ok(),'Host auth failed')
  async function rpc(prefix,method,payload){
    const res=await api.post(`/${prefix}/${method}`,{headers:{Origin:origin},data:{type:'client-request',rpcId:crypto.randomUUID(),method,payload}})
    if(!res.ok())throw Error(`${method} ${res.status()} ${safe(await res.text()).slice(0,180)}`)
    const value=(await res.json()).result
    check(value.ok,method+' rejected by host');return value.value
  }
  const project=await rpc('api','workspace/create',{args:{request:{path:workspace}}})
  const create=async()=> (await rpc('api','session/create',{args:{request:{workspaceId:project.workspace.workspaceId}}})).sessionId
  async function turn(sessionId,index){
    const question=prompts[index]
    const reply=await rpc('live-check','turn',{sessionId,question,route,code,blind:index===1})
    const text=reply.messages.at(-1)?.text??''
    console.log('Turn',index+1,'requests',reply.steps.length,'tools',reply.tools.map(t=>t.name),'answer',safe(text).slice(0,800))
    if(!text)console.log('Empty reply, events',reply.events.slice(-14))
    check(text && reply.messages.every(m=>m.provider===provider&&m.model===model),'No final answer from expected route')
    results.push({sessionId,question,text,steps:reply.steps,tools:reply.tools})
    return reply
  }
  const first=await create()
  await turn(first,0)
  const book=(method,p={})=>rpc('llmnotbook',method,{sessionId:first,...p})
  const preview=await book('preview')
  check(preview.sources.length===1,'Unexpected workspace sources')
  const selected=[preview.sources[0].id]
  const view=await book('import',{ticket:preview.ticket,selected})
  await book('share',{route,selected,versions:[view.sources[0].version],enabled:true,confirm:'授权主代理'})
  const second=await create();check(first!==second,'Expected separate sessions')
  const reply=await turn(second,1)
  const evidence=reply.tools.flatMap(t=>{try{return JSON.parse(t.output).evidence??[]}catch{return []}})
  const item=evidence.find(e=>e.role==='user' && e.text.includes(code))
  const text=results[1].text
  const anchor=item && (await book('search',{query:item.citation}))[0]
  const checks={blind:reply.steps[0]?.containsCode===false,called:reply.tools.some(t=>t.name==='notebook_recall'),
    received:!!item&&reply.steps.slice(1).some(s=>s.containsCode),recalled:text.includes(code),reason:/重复入账|重复记账|多次入账/.test(text),
    unknown:/不知道|未记录|没有记录|未提|未说明|无法确认|未给出|没有提|无记录|未明确|不确定|未定|未确定|没定|尚未|没有定|未找到|没找到/.test(text),
    cited:!!item && text.includes(item.citation),original:anchor?.source===selected[0]&&anchor?.role==='user'&&anchor?.excerpt===prompts[0]}
  await book('share',{enabled:false})
  await mkdir('test-results',{recursive:true})
  const dir=await mkdtemp(resolve('test-results/live-'))
  const report={version:manifest.version,route,natural,checks,results}
  await writeFile(join(dir,'transcript.json'),safe(JSON.stringify(report,null,2)))
  const doc=['# DeepSeek 跨会话实测',`LLMnotBook ${manifest.version} · ${provider} / ${model} · 隔离项目，合成资料`,...results.flatMap(({question,text,tools},i)=>[
    `## 会话 ${i===0?'A':'B'}`,`**用户**  ${question}`, ...tools.map(t=>`**工具调用**  \`${t.name}\`  \`${t.args}\``),`**DeepSeek**  ${text}`]),
    '## 核对结果',`会话 B 首个请求包含批次号：${reply.steps[0].containsCode?'是':'否'}`,`原始用户消息引用：\`${item?.citation??'未获取'}\``,
    `返回原文：${item?.text??'未获取'}`,`检查未通过项：${Object.keys(checks).filter(k=>!checks[k]).join(', ')||'无'}`]
  await writeFile(join(dir,'transcript.md'),safe(doc.join('\n\n')+'\n'))
  console.log('Checks',checks,'Report',dir)
  if(!Object.values(checks).every(Boolean))process.exitCode=1
}catch(e){console.log('Failed',safe(e.message).slice(0,300),safe(logs).split('\n').filter(l=>/error|fail|denied/i.test(l)).slice(-3).join(' ').slice(0,350));process.exitCode=1}
finally{clearTimeout(timer);await api?.dispose();app.stdin.end();if(app.exitCode===null)app.kill();await exited}
