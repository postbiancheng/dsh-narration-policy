import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const read=(f)=>JSON.parse(readFileSync(new URL('../'+f,import.meta.url),'utf8'))
test('DSH display metadata is exported, localized and included in npm archive',()=>{
 const pkg=read('package.json')
 assert.equal(pkg.name,'@postbiancheng/dsh-narration-policy')
 assert.equal(pkg.exports['./locale/*.json'],'./locale/*.json')
 assert.ok(pkg.files.includes('locale'))
 assert.equal(read('locale/zh.json').meta.title,'叙述策略')
 assert.equal(read('locale/en.json').meta.title,'Narration Policy')
})
