import {test} from 'node:test'
import assert from 'node:assert/strict'
import {decide,name} from '../scripts/npm-release.mjs'
const m={name,version:'1.7.3',dsh:{bundle:{patch:'./cordis.patch.yml'}}}
const meta={name,versions:{'1.7.2':{}},'dist-tags':{latest:'1.7.2'}}
test('initial publication waits for interactive setup',()=>assert.equal(decide(m,null).publish,false))
test('new stable version publishes latest',()=>assert.deepEqual(decide(m,meta),{publish:true,tag:'latest'}))
test('published versions never republish',()=>assert.equal(decide(m,{...meta,versions:{'1.7.3':{}}}).publish,false))
test('older version cannot downgrade latest',()=>assert.equal(decide({...m,version:'1.7.1'},meta).publish,false))
test('prerelease does not replace latest',()=>assert.deepEqual(decide({...m,version:'1.8.0-alpha.1'},meta),{publish:true,tag:'next'}))
test('unexpected identity or release tag is rejected',()=>{assert.throws(()=>decide({...m,name:'wrong'},meta));assert.throws(()=>decide(m,meta,'v9.9.9'))})
