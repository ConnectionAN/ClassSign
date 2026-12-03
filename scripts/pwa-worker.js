const RELEASE=__RELEASE__;
const FILES=__FILES__;
const PREFIX='classsign-public-shell-';
const CACHE=PREFIX+RELEASE;
const SHELL='/';

self.addEventListener('install',event=>{
 event.waitUntil((async()=>{
  try{
   const responses=await Promise.all(Object.entries(FILES).map(async ([path,expected])=>{
    const url=new URL(path,self.location.origin).href;
    const response=await fetch(url,{cache:'no-store',credentials:'omit',redirect:'error'});
    if(!response.ok)throw Error('PWA shell unavailable: '+path);
    const bytes=await response.clone().arrayBuffer();
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),x=>x.toString(16).padStart(2,'0')).join('');
    if(hash!==expected)throw Error('PWA shell release mismatch: '+path);
    return [url,response];
   }));
   const cache=await caches.open(CACHE);
   for(const [url,response] of responses)await cache.put(url,response);
  }catch(error){await caches.delete(CACHE);throw error}
 })());
});
self.addEventListener('activate',event=>{
 // Keep one prior shell for old tabs and do not claim first-install clients.
 event.waitUntil((async()=>{
  const prior=(await caches.keys()).filter(key=>key.startsWith(PREFIX)&&key!==CACHE);
  await Promise.all(prior.slice(0,-1).map(key=>caches.delete(key)));
 })().catch(()=>{}));
});
self.addEventListener('message',event=>{
 if(event.data?.type==='CLASS_SIGN_VERSION')event.ports[0]?.postMessage({release:RELEASE});
 if(event.data?.type==='CLASS_SIGN_APPLY'&&event.data.release===RELEASE)event.waitUntil(self.skipWaiting());
});
self.addEventListener('fetch',event=>{
 const request=event.request;
 const url=new URL(request.url);
 if(request.method!=='GET'||url.origin!==self.location.origin||url.search)return;
 if(request.mode==='navigate'&&(url.pathname==='/index.html'||url.pathname===SHELL)){
  // Return a fresh app when online, keep an offline shell without caching authenticated navigations.
  event.respondWith((async()=>{
   try{const response=await fetch(request,{cache:'no-store'});if(response.ok||response.status<500)return response}catch{}
   return (await (await caches.open(CACHE)).match(SHELL))??Response.error();
  })());
  return;
 }
 if(request.mode!=='navigate'&&Object.hasOwn(FILES,url.pathname)){
  event.respondWith((async()=>{
   const cache=await caches.open(CACHE);
   return (await cache.match(request))??fetch(request);
  })());
 }else if(request.mode!=='navigate'&&url.pathname.startsWith('/assets/')){
  event.respondWith((async()=>{
   const prior=(await caches.keys()).filter(key=>key.startsWith(PREFIX)&&key!==CACHE);
   for(const key of prior.reverse()){
    const entry=await (await caches.open(key)).match(request);
    if(entry)return entry;
   }
   return fetch(request);
  })());
 }
});
