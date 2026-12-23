// UI bug hunt VM-2223: puts a real headless Chromium behind Workbench > Browser, for the open page of drive.mjs (send it with do.sh).
// Start one first: chrome-headless-shell --headless --no-sandbox --remote-debugging-port=9333 --remote-allow-origins='*' --window-size=1000,700 <url>
// Then go to /projects/<g.slug>/workbench/browser. g.failClose and g.failHttp make closing or the first read fail; g.ws.close() drops the connection.
/* eslint-disable */
await ctx.grantPermissions(['clipboard-read','clipboard-write'],{origin:base}).catch(()=>{});
const pid=(await call('GET','/projects?limit=5')).body.items[0]; g.slug=pid.slug;
const now=new Date().toISOString();
const mk=(id,node)=>({id,project_id:pid.id,persistent:false,memory_mb:1024,idle_minutes:30,started_at:now,last_used_at:now,browser:'HeadlessChrome/146.0.7680.0',node_id:'01MAFWPG57HGW893X8NKP9GC2J',node_name:node,cdp_path:`/api/v1/browsers/${id}/cdp`});
g.sessions=g.sessions??[mk('01MAFWPG57HGW893X8NKP9AAAA','pi5-master'),mk('01MAFWPG57HGW893X8NKP9BBBB','steamdeck')];
g.calls=[];
await page.route(/\/api\/v1\/browsers(\?|$|\/[A-Z0-9]+$)/, async r=>{const m=r.request().method(); g.calls.push(m+' '+r.request().url().split('/api/v1')[1]); if(m==='GET')return r.fulfill({json:{items:g.sessions,next_cursor:null}}); if(m==='DELETE'){ if(g.failClose)return r.fulfill({status:502,json:{error:{code:'node_unreachable',message:'The node did not answer.'}}}); return r.fulfill({status:204,body:''});} return r.continue();});
await page.route(/\/api\/v1\/browsers\/[A-Z0-9]+\/cdp\//, async r=>{ if(g.failHttp) return r.fulfill({status:502,body:'x'}); const rest=r.request().url().split('/cdp')[1]; const x=await fetch('http://127.0.0.1:9333'+rest,{method:r.request().method()}); let t=await x.text(); try{const j=JSON.parse(t); for(const k of Array.isArray(j)?j:[j]) delete k.webSocketDebuggerUrl; t=JSON.stringify(j);}catch{} return r.fulfill({status:x.status,contentType:'application/json',body:t});});
await page.routeWebSocket(/\/cdp\/devtools\/page\//, ws=>{ g.ws=ws; const id=ws.url().split('/devtools/page/')[1]; const up=new WebSocket('ws://127.0.0.1:9333/devtools/page/'+id); const q=[]; ws.onMessage(m=>{ (g.sent??=[]).push(String(m).slice(0,200)); up.readyState===1?up.send(m):q.push(m)}); up.onopen=()=>q.forEach(m=>up.send(m)); up.onmessage=e=>{try{ws.send(String(e.data))}catch{}}; up.onclose=()=>{try{ws.close()}catch{}}; ws.onClose(()=>up.close()); });
