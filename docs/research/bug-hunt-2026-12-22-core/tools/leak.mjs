// VM-2222: lists new public texts (findings.json, parts/notes) that name a private security task. Run it before a commit.
import fs from 'node:fs';import {execSync} from 'node:child_process';
const H='docs/research/bug-hunt-2026-12-22-core';const all=JSON.parse(fs.readFileSync(H+'/findings.json','utf8'));
const sec=new Set(all.filter(f=>f.private).map(f=>f.task));
const base=(()=>{try{return JSON.parse(execSync('git show HEAD:'+H+'/findings.json',{encoding:'utf8',maxBuffer:1<<26}))}catch{return[]}})();const old=new Set(base.map(f=>f.slug));
for(const f of all)if(!f.private&&!old.has(f.slug))for(const [k,v] of Object.entries(f)){const s=JSON.stringify(v);for(const m of s.matchAll(/VM-\d+/g))if(sec.has(m[0])){const i=m.index;console.log(f.slug,k,m[0],'…'+s.slice(Math.max(0,i-160),i+140));}}
for(const n of fs.readdirSync(H+'/parts/notes')){const t=fs.readFileSync(H+'/parts/notes/'+n,'utf8');let o='';try{o=execSync('git show HEAD:'+H+'/parts/notes/'+n,{encoding:'utf8',stdio:['ignore','pipe','ignore']})}catch{/* a new notes file: nothing committed yet */};const lines=new Set(o.split('\n'));t.split('\n').forEach((l,i)=>{if(lines.has(l))return;for(const m of l.matchAll(/VM-\d+|private\//g))if(sec.has(m[0])||m[0]==='private/')console.log(n+':'+(i+1),m[0],l.slice(0,300));});}
