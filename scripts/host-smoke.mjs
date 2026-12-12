// Real DSH launcher, isolated installation profile and disposable synthetic data only.
import {spawn,execFileSync} from 'node:child_process'
import {mkdir,mkdtemp,writeFile,cp,realpath,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'

function desktopDirectory(){
  if(process.env.DSH_DESKTOP_DIR)return process.env.DSH_DESKTOP_DIR
  const key='HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e'
  const dir=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-ItemProperty -LiteralPath '${key}' -ErrorAction SilentlyContinue).InstallLocation`],
    {windowsHide:true,encoding:'utf8'}).trim()
  if(!dir)throw Error('Set DSH_DESKTOP_DIR to the DeepSeek Harness installation directory.')
  return dir
}
const desktop=desktopDirectory()
const env={...process.env,ELECTRON_RUN_AS_NODE:'1'}
for(const key of Object.keys(env)) if(/^(DSH_|DEEPSEEK_|OPENAI_|ANTHROPIC_)/i.test(key)) delete env[key]
const root=await realpath(await mkdtemp(join(tmpdir(),'llmnotbook-check-')))
env.DSH_HOME=root
const profile=join(root,'profiles','web')
const name='dsh-llmnotbook'
const dest=join(profile,'node_modules',name)
const workspace=join(root,'demo-project')
await mkdir(dest,{recursive:true})
await mkdir(workspace)
const manifest=JSON.parse(await readFile('package.json','utf8'))
if(process.argv[2]) {
  const tar=resolve(process.argv[2])
  const members=execFileSync('tar.exe',['-tf',tar],{encoding:'utf8'}).trim().split(/\r?\n/)
  assert.deepEqual(members.sort(),['package.json',...manifest.files].map(f=>`package/${f}`).sort())
  execFileSync('tar.exe',['-xf',tar,'-C',dest,'--strip-components','1'])
} else {
  for(const file of ['package.json',...manifest.files])await cp(resolve(file),join(dest,file))
}
await writeFile(join(profile,'package.json'),JSON.stringify({name:'notebook-smoke',private:true,
  dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app',name]}}}))
await writeFile(join(profile,'cordis.patch.yml'),'- insert:\n    - id: notebook-fixture\n      name: ./fixture.mjs\n')
await cp('test/fixture.mjs',join(profile,'fixture.mjs'))
console.log('Isolated DSH_HOME:',root)
const app=spawn(join(desktop,'DeepSeek Harness.exe'),['--expose-internals',join(desktop,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'),
  'web','--host','127.0.0.1','--port','0','--no-open'],{env,cwd:workspace,windowsHide:true,stdio:['pipe','pipe','pipe']})
const exited=once(app,'exit')
let logs='',browser
const clean=s=>s.replace(/https?:\/\/\S+/g,'[url]').replace(/token=[^\s&]+/gi,'[token]')
try{
  const login=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Startup timeout')),45000)
    const consume=b=>{
      logs+=b.toString().replace(/\x1B\[[\d;]*m/g,'')
      const url=logs.match(/dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\S*)\s/i)?.[1]
      if(url){clearTimeout(timer);resolve(url)}
    }
    app.stdout.on('data',consume);app.stderr.on('data',consume)
    app.once('error',e=>{clearTimeout(timer);reject(e)})
    app.once('exit',()=>{clearTimeout(timer);reject(Error('Host exited'))})
  })
  browser=await chromium.launch({channel:'msedge',headless:true})
  const page=await browser.newPage({viewport:{width:1440,height:900},locale:'zh-CN'})
  page.setDefaultTimeout(14000)
  const origin=new URL(login).origin
  await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort())
  page.on('pageerror',e=>console.log('Page error:',clean(e.message).slice(0,400)))
  page.on('console',msg=>{if(msg.type()==='error'||/llmnotbook/i.test(msg.text()))console.log('Client:',clean(msg.text()).slice(0,500))})
  const auth=await page.request.get(login)
  assert.equal(auth.status(),200)
  async function rpc(prefix,method,payload){
    const r=await page.request.post(origin+prefix+'/'+method,{headers:{Origin:origin},data:{type:'client-request',rpcId:crypto.randomUUID(),method,payload}})
    assert.equal(r.status(),200,`${prefix}/${method}: ${r.status()}`)
    const result=(await r.json()).result
    assert.ok(result.ok,clean(JSON.stringify(result.error)??'rpc error'))
    return result.value
  }
  const project=await rpc('/api','workspace/create',{args:{request:{path:workspace}}})
  const {sessionId}=await rpc('/api','session/create',{args:{request:{workspaceId:project.workspace.workspaceId}}})
  const book=(method,args={})=>rpc('/llmnotbook',method,{sessionId,...args})
  assert.equal((await book('status')).enabled,false)
  await rpc('/fixture','seed',{sessionId})
  const preview=await book('preview')
  assert.equal(preview.sources.length,1,JSON.stringify(preview))
  const source=preview.sources[0].id
  await book('import',{ticket:preview.ticket,selected:[source]})
  const [hit]=await book('search',{query:'偶发卡死'})
  assert.ok(hit?.excerpt.includes('deadlock'))
  assert.equal((await book('read',{source,anchor:hit.id})).focus,hit.id)
  console.log('Host: session/create, preview, import, search, citation passed')
  await page.goto(origin,{waitUntil:'domcontentloaded'})
  const screenshotDir=await mkdtemp(join(await mkdir('test-results',{recursive:true})||resolve('test-results'),'run-'))
  const shot=name=>page.screenshot({path:join(screenshotDir,`${name}.png`)})
  console.log('Screens:',screenshotDir)
  const button=name=>page.getByRole('button',{name,exact:true})
  try{
    await button('继续').click()
    await page.getByText('开始使用',{exact:true}).waitFor()
    await page.keyboard.press('Escape')
    await page.getByText('开始使用',{exact:true}).waitFor({state:'hidden',timeout:2500})
    await button('项目记忆').click({timeout:5000})
    const panel=page.locator('.ln-book')
    await panel.getByRole('searchbox').fill('偶发卡死')
    await panel.getByRole('searchbox').press('Enter')
    await panel.locator('.ln-hit').first().waitFor()
    await panel.getByRole('searchbox').click()
    await page.waitForFunction(()=>document.querySelector('.ln-book')?.getBoundingClientRect().right<=innerWidth+1)
    await shot('search')
    await panel.locator('.ln-hit').first().click()
    await panel.locator('article[data-focus=true] mark').first().waitFor()
    const focused=panel.locator('article[data-focus=true]')
    await focused.getByRole('button',{name:'收藏原文'}).click()
    await focused.getByRole('button',{name:'取消收藏'}).waitFor()
    assert.equal((await book('status')).pinned.length,1)
    await shot('evidence')
    await panel.getByRole('button',{name:'返回',exact:true}).click()
    await panel.getByRole('searchbox').fill(`[${hit.source}#${hit.seq} · ${hit.id}:L2]`)
    await panel.getByRole('searchbox').press('Enter')
    await focused.locator('.ln-line').getByText(/session_queue/).or(focused.locator('.ln-line').filter({hasText:'session_queue'})).first().waitFor()
    await panel.getByRole('button',{name:'返回',exact:true}).click()
    await button('来源').click()
    await button('移入隔离区').click()
    await button('隔离区 1').click()
    assert.equal((await book('status')).pinned.length,0)
    await button('恢复来源').click()
    await button('来源').click()
    await panel.locator('.ln-title').waitFor()
    await button('预览导入').click()
    await button('确认导入').waitFor()
    await shot('preview')
    await button('确认导入').click()
    await panel.locator('.ln-title').waitFor()
    assert.equal((await book('status')).count,3)
    await panel.getByRole('switch').click()
    await page.waitForFunction(()=>document.querySelector('.ln-book input[role=switch]')?.checked)
    await rpc('/fixture','seed',{sessionId})
    assert.equal((await book('status')).count,6)
    await panel.getByRole('switch').click()
    await page.waitForFunction(()=>!document.querySelector('.ln-book input[role=switch]')?.checked)
    await rpc('/fixture','seed',{sessionId})
    assert.equal((await book('status')).count,6)
    await button('移入隔离区').click()
    await button('隔离区 1').click()
    await button('永久清除').click()
    await button('确认永久清除').click()
    await panel.getByText('隔离区为空').waitFor()
    assert.equal((await book('preview')).sources.length,0)
    console.log('UI: search, citation, favorite, restore, reimport, live capture, stop and purge passed')
  }catch(e){await shot('error');throw e}
}catch(e){console.error(clean(logs).slice(-1700));console.error(clean(e.stack).slice(0,1200));process.exitCode=1}
finally{
  await browser?.close()
  app.stdin.end()
  if(app.exitCode===null)app.kill()
  await exited
}
