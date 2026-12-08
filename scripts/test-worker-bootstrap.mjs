import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectWorkerDatabase} from '../src/worker-bootstrap.js';
function fake({state=false, snapshot=false, stateRow=false, tables=[], meta=false, metaRow=false}={}) {
  return async (strings) => {
    const q=strings.join(' ');
    if(q.includes("to_regclass('starclub_database_state')")) return [{relation:state?'starclub_database_state':null}];
    if(q.includes('octet_length')) return [{present:snapshot}];
    if(q.includes('EXISTS(SELECT 1 FROM starclub_database_state)')) return [{present:stateRow}];
    if(q.includes('pg_catalog.pg_tables')) return tables.map(tablename=>({tablename}));
    if(q.includes("to_regclass('starclub_sync_meta')")) return [{relation:meta?'starclub_sync_meta':null}];
    if(q.includes('EXISTS(SELECT 1 FROM starclub_sync_meta)')) return [{present:metaRow}];
    throw new Error('Unexpected query '+q);
  };
}
test('empty schema denied by default',()=>assert.rejects(inspectWorkerDatabase(fake(),false),/snapshot is missing/));
test('explicit permission allows clean initialization',async()=>assert.equal(await inspectWorkerDatabase(fake(),true),'initialize'));
test('empty control tables allow interrupted first boot retry',async()=>assert.equal(await inspectWorkerDatabase(fake({state:true,meta:true}),true),'initialize'));
test('existing snapshot always restores even if permission remains true',async()=>{for(const flag of [false,true])assert.equal(await inspectWorkerDatabase(fake({state:true,snapshot:true,tables:['products']}),flag),'restore');});
test('existing app tables block initialization',()=>assert.rejects(inspectWorkerDatabase(fake({tables:['products']}),true),/existing application tables/));
test('invalid snapshot row blocks initialization',()=>assert.rejects(inspectWorkerDatabase(fake({state:true,stateRow:true}),true),/Invalid StarClub snapshot/));
test('orphaned metadata blocks initialization',()=>assert.rejects(inspectWorkerDatabase(fake({meta:true,metaRow:true}),true),/sync metadata/));
