/** Real Chromium test of production worker generation and cold document loading.
 * Uses synthetic PUBLIC shells, no real school records or credentials. */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'eleeveon-sw-test-'));
const routes = ['/', '/launch', '/login', '/select-role', '/owner', '/branch-admin', '/teacher', '/independent/workspace'];
const make = (name, data) => { const dest = path.join(fixture, name); fs.mkdirSync(path.dirname(dest), {recursive:true}); fs.writeFileSync(dest,data); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, description, timeout=15000) {
  const end=Date.now()+timeout;
  do { try { const value=await fn(); if(value) return value; } catch {} await sleep(150); } while(Date.now()<end);
  throw Error('Timed out: '+description);
}
const scripts=path.resolve(__dirname,'../frontend/scripts');
for(const name of ['build-offline-shell.cjs','offline-worker-template.cjs'])make('scripts/'+name,fs.readFileSync(path.join(scripts,name)));
make('.next/BUILD_ID','test-build-1');
make('.next/prerender-manifest.json',JSON.stringify({routes:Object.fromEntries(routes.map(route=>[route,{initialRevalidateSeconds:false}]))}));
make('.next/static/chunks/portal.js','document.documentElement.dataset.loaded="portal";');
make('.next/static/chunks/lazy.js','window.lazyChunkLoaded=true;');
make('.next/static/css/main.css','body{color:rgb(12,34,56)}');
make('public/manifest.json',JSON.stringify({start_url:'/launch',name:'Eleeveon Schools'}));
make('public/icons/icon-192.png',Buffer.from('89504e470d0a1a0a','hex'));
for(const route of routes)make('.next/server/app/'+(route==='/'?'index':route.slice(1))+'.html','<html><script src="/_next/static/chunks/portal.js"></script><link href="/_next/static/css/main.css"></html>');
const generate=()=>execFileSync(process.execPath,[path.join(fixture,'scripts/build-offline-shell.cjs')],{stdio:'pipe'}).toString();
console.log(generate().trim());
let hideAsset=false, server, browser, socket;
const html = route => '<!doctype html><html><head><link rel="stylesheet" href="/_next/static/css/main.css"><script src="/_next/static/chunks/portal.js" defer></script></head><body><h1>'+route+'</h1></body></html>';
(async()=>{
 try{
  server=http.createServer((req,res)=>{
   const url=new URL(req.url,'http://localhost');
   if(routes.includes(url.pathname)){res.setHeader('Content-Type','text/html');res.end(html(url.pathname));return;}
   if(url.pathname==='/api/private'){res.setHeader('Content-Type','application/json');res.end('{"private":true}');return;}
   let file;
   if(url.pathname.startsWith('/_next/static/'))file=path.join(fixture,'.next',url.pathname.slice('/_next/'.length));
   else file=path.join(fixture,'public',url.pathname.slice(1));
   if((hideAsset&&url.pathname.endsWith('missing.js'))||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end('missing');return;}
   res.setHeader('Content-Type',url.pathname.endsWith('.js')?'application/javascript':url.pathname.endsWith('.css')?'text/css':url.pathname.endsWith('.json')?'application/json':'image/png');
   res.setHeader('Cache-Control','no-store');res.end(fs.readFileSync(file));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
  const browserPath=process.env.CHROMIUM_PATH||'chromium';
  const profile=path.join(fixture,'profile');fs.mkdirSync(profile);
  browser=spawn(browserPath,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-first-run','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore'});
  const port=await until(()=>{const f=path.join(profile,'DevToolsActivePort');return fs.existsSync(f)&&fs.readFileSync(f,'utf8').split('\n')[0];},'Chromium DevTools');
  const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  socket=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let seq=0;const pending=new Map();
  socket.onmessage=event=>{const message=JSON.parse(event.data);if(message.id&&pending.has(message.id)){const [resolve,reject]=pending.get(message.id);pending.delete(message.id);message.error?reject(Error(JSON.stringify(message.error))):resolve(message.result);}};
  const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,[resolve,reject]);socket.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const r=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
  async function navigate(route){
   await cdp('Page.navigate',{url:origin+route});
   await until(()=>evaluate(`location.href===${JSON.stringify(origin+route)}&&document.documentElement.dataset.loaded==="portal"&&document.querySelector("h1")?.textContent===${JSON.stringify(route.split('?')[0])}`),'render '+route);
  }
  const statusExpression=`new Promise(resolve=>{const c=navigator.serviceWorker.controller;if(!c)return resolve(null);const channel=new MessageChannel();const timer=setTimeout(()=>resolve(null),1000);channel.port1.onmessage=e=>{clearTimeout(timer);resolve(e.data);};c.postMessage({type:"ELEEVEON_OFFLINE_SHELL_STATUS"},[channel.port2]);})`;
  await cdp('Page.enable');await cdp('Runtime.enable');await cdp('Network.enable');
  await navigate('/');
  await evaluate('navigator.serviceWorker.register("/sw.js").then(()=>true)');
  const first=await until(async()=>{const s=await evaluate(statusExpression);return s?.ready&&s;},'complete first release and control');
  assert.equal(first.routes.length,routes.length);
  console.log('PASS: complete active worker has every portal route');
  assert.equal(await evaluate('fetch("/api/private").then(r=>r.ok)'),true);
  assert.equal(await evaluate('caches.keys().then(async names=>{for(const n of names){if(await (await caches.open(n)).match(location.origin+"/api/private"))return true;}return false;})'),false);
  console.log('PASS: API responses were not cached');
  // A new build with a missing chunk must not activate or replace the old cache.
  make('.next/BUILD_ID','test-build-2');
  make('.next/static/chunks/missing.js','window.bad=true;');hideAsset=true;
  console.log(generate().trim());
  await evaluate(`(async()=>{let r=await navigator.serviceWorker.getRegistration();await r.update();return true;})()`);
  await until(async()=>evaluate('navigator.serviceWorker.getRegistration().then(r=>!r.installing&&!r.waiting)'), 'failed update discarded');
  const prior=await evaluate(statusExpression);
  assert.equal(prior.ready,true);assert.equal(prior.version,first.version);
  console.log('PASS: partial new release leaves previous complete release active');
  // Remove server connectivity, disable the HTTP cache and then do NEW full
  // document navigations, including a licence query and direct role bookmarks.
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));server=null;
  await cdp('Network.setCacheDisabled',{cacheDisabled:true});
  await cdp('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
  for(const route of ['/', '/launch', '/login', '/select-role', '/owner', '/branch-admin', '/teacher', '/independent/workspace?license=fixture']){
   await navigate(route);
   assert.equal(await evaluate('getComputedStyle(document.body).color'),'rgb(12, 34, 56)');
   assert.equal(await evaluate('fetch("/_next/static/chunks/lazy.js").then(r=>r.text()).then(t=>t.includes("lazyChunkLoaded"))'),true);
  }
  assert.equal(await evaluate('fetch("/api/private").then(()=>false,()=>true)'),true);
  console.log('PASS: 8 offline full-document navigations, CSS and untouched lazy chunk, no server/HTTP cache');
  console.log('PASS: offline API request fails normally, never serves cached private data');
 }finally{
  if(socket)socket.close();if(server){server.closeAllConnections();server.close();}
  if(browser){browser.kill();await sleep(400);}fs.rmSync(fixture,{recursive:true,force:true});
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
