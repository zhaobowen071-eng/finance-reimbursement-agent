import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const folder=process.argv[2]||'agent/training/data-v2';
const manifest=JSON.parse(readFileSync(resolve(folder,'manifest.json'),'utf8'));
const identifiers=new Set(), families=new Set(), transcripts=new Set();
const counts={};
for(const [split,count] of Object.entries({train:800,valid:100,test:100})) {
  const text=readFileSync(resolve(folder,split+'.jsonl'),'utf8');
  const lines=text.trimEnd().split('\n');
  const cases=JSON.parse(readFileSync(resolve(folder,split+'-cases.json'),'utf8'));
  assert.equal(lines.length,count);
  assert.equal(cases.length,count);
  assert.equal(createHash('sha256').update(text).digest('hex'),manifest.splits[split].hash);
  const thisFamily=new Set();const actionCounts={};
  for(const [i,c] of cases.entries()) {
    assert(!identifiers.has(c.caseId));identifiers.add(c.caseId);
    assert(!families.has(c.family));thisFamily.add(c.family);
    const example=JSON.parse(lines[i]);
    assert(!transcripts.has(lines[i]));transcripts.add(lines[i]);
    assert.equal(JSON.parse(example.messages.at(-1).content).tool,c.expectedTool);
    actionCounts[c.expectedTool]=(actionCounts[c.expectedTool]||0)+1;
  }
  for(const f of thisFamily) families.add(f);
  counts[split]={count,families:[...thisFamily],actionCounts};
}
console.log(JSON.stringify({data:folder,counts,disjointCaseIds:true,disjointFamilies:true,uniqueTranscript:true,verifiedSHA256:true},null,2));
