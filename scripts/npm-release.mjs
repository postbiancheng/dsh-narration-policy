// Publication policy, using only public registry metadata; no tokens.
import { readFileSync, appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
export const name = '@postbiancheng/dsh-narration-policy'
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const valid = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
function stableCompare(a,b) {
  const aa = stable.exec(a), bb = stable.exec(b)
  if (!aa || !bb) throw Error('Invalid stable registry version')
  for (let i=1;i<=3;i++) if (BigInt(aa[i])!==BigInt(bb[i])) return BigInt(aa[i])>BigInt(bb[i])?1:-1
  return 0
}
export function decide(manifest, metadata, releaseTag='') {
  const v=manifest.version
  if (manifest.name!==name || !valid.test(v) || manifest.private===true ||
      manifest.dsh?.bundle?.patch!=='./cordis.patch.yml') throw Error('Invalid publication manifest')
  if (releaseTag && ![v,'v'+v,name+'@'+v].includes(releaseTag)) throw Error('Release tag does not match manifest')
  if (!metadata) return {publish:false,reason:'First publication requires interactive setup'}
  if (metadata.name!==name || !metadata.versions || typeof metadata.versions!=='object') throw Error('Invalid registry metadata')
  if (Object.hasOwn(metadata.versions,v)) return {publish:false,reason:'Version already published'}
  if (!stable.test(v)) return {publish:true,tag:'next'}
  const latest=metadata['dist-tags']?.latest
  if (latest && stableCompare(v,latest)<=0) return {publish:false,reason:'Older stable version; latest unchanged'}
  return {publish:true,tag:'latest'}
}
async function main(){
  const manifest=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
  const r=await fetch('https://registry.npmjs.org/'+encodeURIComponent(name),{signal:AbortSignal.timeout(20000),headers:{accept:'application/json'}})
  if (!r.ok && r.status!==404) throw Error('Registry check failed: '+r.status)
  const result=decide(manifest,r.status===404?null:await r.json(),process.env.RELEASE_TAG)
  console.log(result.reason??('Publishing '+manifest.version+' with '+result.tag+' tag'))
  appendFileSync(process.env.GITHUB_OUTPUT,'publish='+result.publish+'\n'+(result.tag?'tag='+result.tag+'\n':''))
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) main().catch(e=>{console.error(e.message);process.exitCode=1})
