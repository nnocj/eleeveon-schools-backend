'use strict';
/** Deterministic service-worker lifecycle and routing test. */
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const assert=require('node:assert/strict'),{execFileSync}=require('node:child_process');
const fixture=fs.mkdtempSync(path.join(os.tmpdir(),'eleeveon-offline-test-'));
const routes=['/','/launch','/login','/select-role','/owner','/branch-admin','/teacher','/independent/workspace'];
const origin='https://schools.example.invalid';
const set=(name,value)=>{const f=path.join(fixture,name);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,value);};
const scripts=path.resolve(__dirname,'../frontend/scripts');
for(const s of ['build-offline-shell.cjs','offline-worker-template.cjs'])set('scripts/'+s,fs.readFileSync(path.join(scripts,s)));
set('.next/BUILD_ID','build1');
const manifest={routes:Object.fromEntries(routes.map(route=>[route,{initialRevalidateSeconds:false}]))};
set('.next/prerender-manifest.json',JSON.stringify(manifest));
set('.next/static/chunks/portal.js','portal code');set('.next/static/chunks/lazy.js','lazy code');set('.next/static/css/portal.css','portal css');
set('public/manifest.json','{}');
for(const route of routes)set('.next/server/app/'+(route==='/'?'index':route.slice(1))+'.html','<html><script src="/_next/static/chunks/portal.js"></script><link href="/_next/static/css/portal.css"></html>');
const generate=()=>{execFileSync(process.execPath,[path.join(fixture,'scripts/build-offline-shell.cjs')],{stdio:'pipe'});return fs.readFileSync(path.join(fixture,'public/sw.js'),'utf8');};
const cacheDB=new Map();
const normalize=request=>typeof request==='string'?new URL(request,origin).href:request.url;
const caches={open:async name=>{
 if(!cacheDB.has(name))cacheDB.set(name,new Map());const cache=cacheDB.get(name);
 return {match:async key=>cache.get(normalize(key))?.clone(),put:async(key,value)=>{cache.set(normalize(key),value.clone());},keys:async()=>[...cache.keys()].map(url=>({url}))};
},keys:async()=>[...cacheDB.keys()],delete:async name=>cacheDB.delete(name)};
let online=true,missing=null,requests=[],claimed=0;
async function fetchPublic(request,init){
 const url=new URL(normalize(request));requests.push({path:url.pathname,init});
 if(!online)throw Error('Internet disabled');
 if(url.pathname===missing)return new Response('missing',{status:404});
 if(routes.includes(url.pathname))return new Response('<html><script src="/_next/static/chunks/portal.js"></script><link href="/_next/static/css/portal.css"></html>',{headers:{'content-type':'text/html'}});
 if(url.pathname.endsWith('.js'))return new Response('javascript',{headers:{'content-type':'application/javascript'}});
 if(url.pathname.endsWith('.css'))return new Response('css',{headers:{'content-type':'text/css'}});
 if(url.pathname==='/manifest.json')return new Response('{}',{headers:{'content-type':'application/json'}});
 throw Error('unexpected fetch '+url.pathname);
}
function worker(code){
 const handlers={};
 const self={location:{origin},clients:{claim:async()=>{claimed++;}},addEventListener:(name,fn)=>handlers[name]=fn};
 vm.runInNewContext(code,{self,caches,fetch:fetchPublic,URL,Response,AbortController,setTimeout,clearTimeout,console});
 const lifecycle=async name=>{let promise;handlers[name]({waitUntil:p=>{promise=p;}});return promise;};
 const status=async()=>{let promise,reply;handlers.message({data:{type:'ELEEVEON_OFFLINE_SHELL_STATUS'},ports:[{postMessage:v=>reply=v}],waitUntil:p=>promise=p});await promise;return reply;};
 const fetch=async (url,mode='navigate',method='GET')=>{let result;handlers.fetch({request:{url:new URL(url,origin).href,mode,method,headers:new Headers()},respondWith:p=>result=p});return result?await result:null;};
 return {lifecycle,status,fetch};
}
(async()=>{
 try{
  const old=worker(generate());await old.lifecycle('install');await old.lifecycle('activate');const first=await old.status();assert.equal(first.ready,true);assert.equal(first.routes.length,routes.length);assert.equal(claimed,1);
  assert(requests.every(({init})=>init.credentials==='omit'&&init.redirect==='error'));
  console.log('PASS: all required static documents/assets downloaded without credentials; complete cache active');
  online=false;const count=requests.length;
  for(const r of routes){const response=await old.fetch(r+'?offline=1');assert.equal(response.status,200);assert.match(await response.text(),/portal\.js/);}
  assert.equal(await (await old.fetch('/_next/static/chunks/lazy.js','cors')).text(),'javascript');
  assert.equal(await (await old.fetch('/_next/static/css/portal.css','cors')).text(),'css');
  assert.equal(requests.length,count);
  console.log('PASS: 8 cold navigations and never-before-opened lazy chunk and CSS require zero network calls');
  for(const [u,mode,method] of [['/api/session/me','cors','GET'],['/branch-admin?_rsc=123','cors','GET'],['/api/session/logout','cors','POST'],['https://backend.example.invalid/sync/pull','cors','GET'],['/school-private-photo.png','cors','GET']])assert.equal(await old.fetch(u,mode,method),null);
  console.log('PASS: API, POST, private media, cross-origin and RSC requests bypass cache');
  online=true;set('.next/BUILD_ID','build2');set('.next/static/chunks/missing.js','oops');missing='/_next/static/chunks/missing.js';
  const newer=worker(generate());await assert.rejects(newer.lifecycle('install'));assert.equal((await old.status()).ready,true);assert.equal((await newer.status()).ready,false);assert.equal(claimed,1);
  console.log('PASS: failed release never replaces old release or advertises readiness');
  missing=null;await newer.lifecycle('install');assert.equal((await old.status()).ready,true);assert.equal((await newer.status()).ready,true);
  await newer.lifecycle('activate');assert.equal((await old.status()).ready,false);assert.equal((await newer.status()).ready,true);
  console.log('PASS: completed replacement activates independently; older version cleaned only after activation');
  manifest.routes['/teacher'].initialRevalidateSeconds=60;set('.next/prerender-manifest.json',JSON.stringify(manifest));assert.throws(generate);
  console.log('PASS: dynamic/ISR portal is rejected at build time rather than cached');
 }finally{fs.rmSync(fixture,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
