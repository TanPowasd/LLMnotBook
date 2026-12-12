import { build } from 'esbuild'
import { readFile, copyFile } from 'node:fs/promises'
const {name} = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
await build({entryPoints: ['src/index.ts','src/core.ts'], outdir:'lib', bundle:true,
  format:'esm', platform:'node', target:'node24', charset:'utf8', splitting:false})
await copyFile('node_modules/lucide-react/LICENSE','lib/LICENSE.lucide')
await build({entryPoints: ['src/client.tsx'], outfile:'lib/client.js', bundle:true,
  platform:'browser', target:'es2022', format:'cjs', external:['react','react/jsx-runtime'],
  jsx:'automatic', charset:'utf8', loader:{'.css':'text'},
  banner:{js:`window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:require=>{const module={exports:{}}; const exports=module.exports;`},
  footer:{js:'return module.exports;}});'}})
