import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {getDb} from '../../funds/src/db/database.js';
const policyRoot=new URL('../knowledge/',import.meta.url);
const chunks=JSON.parse('['+readFileSync(new URL('条款切片.jsonl',policyRoot),'utf8').trim().split('\n').join(',')+']');
const parameters=JSON.parse(readFileSync(new URL('参数表.json',policyRoot),'utf8'));
export function initializeKnowledge(){
 const db=getDb();db.exec('CREATE TABLE IF NOT EXISTS d_policy_chunk (chunk_id TEXT PRIMARY KEY, policy_id TEXT NOT NULL, version TEXT NOT NULL, clause_id TEXT NOT NULL, payload TEXT NOT NULL)');
 db.prepare('DELETE FROM d_policy_chunk').run();
 const insert=db.prepare('INSERT OR REPLACE INTO d_policy_chunk VALUES (?,?,?,?,?)');
 for(const c of chunks)insert.run(c.chunk_id,c.policy_id,c.policy_version,c.id,JSON.stringify(c));
}
export function policyContext(document){
 const all=getDb().prepare('SELECT payload FROM d_policy_chunk ORDER BY clause_id').all().map(r=>JSON.parse(r.payload));
 const dates=[...new Set(document.items.map(i=>i.occurDate).filter(Boolean))];
 const clauses=all.filter(c=>dates.some(d=>d>=c.effective_from.slice(0,10)&&d<c.effective_to_exclusive.slice(0,10))).map(c=>({id:c.id,title:c.title,text:c.text,source:c.source_locator,policyId:c.policy_id,version:c.policy_version,effectiveFrom:c.effective_from,effectiveTo:c.effective_to_exclusive,businessTypes:c.business_types,missing:c.on_missing,exception:c.exception}));
 return {policyId:parameters.metadata.policy_id,version:parameters.metadata.version,notice:parameters.metadata.authority_notice,clauses,parameters:parameters.parameters};
}
export function listKnowledge(){return {metadata:parameters.metadata,clauses:chunks.map(c=>({id:c.id,title:c.title,text:c.text,source:c.source_locator,version:c.policy_version}))};}

export function policyParameter(name){return parameters.parameters[name]?.value;}

export const policyDigest=createHash('sha256').update(JSON.stringify({chunks,parameters})).digest('hex');
export function policyAppliesDate(date){return date>=parameters.metadata.effective_from.slice(0,10)&&date<parameters.metadata.effective_to_exclusive.slice(0,10);}
