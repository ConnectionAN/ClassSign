import {expect,test} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {extname,join,resolve} from 'node:path';

// Build and serve two releases at the same localhost origin with no real accounts.
test('first install and offline reconnect preserve the active page; apply updated release without reinstalling',async({context,page})=>{
 test.setTimeout(60_000);
 const root=mkdtempSync(join(tmpdir(),'classsign-pwa-'));
 const buildRoot=join(root,'raw');
 let holdInitial=true,releaseInitial:()=>void=()=>{};
 let deployed='a',origin='';
 const server=createServer(async(req,res)=>{
  const pathname=new URL(req.url||'/',origin||'http://localhost').pathname;
  if(pathname==='/index.html'){res.writeHead(308,{location:'/'});res.end();return}
  if(pathname==='/service-worker.js'&&holdInitial)await new Promise<void>(resolve=>{releaseInitial=resolve});
  const path=join(root,deployed,'dist',pathname==='/'?'index.html':pathname.slice(1));
  try{
   const content=readFileSync(path);
   const types:Record<string,string>={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.svg':'image/svg+xml','.ico':'image/x-icon','.jpg':'image/jpeg','.png':'image/png'};
   res.writeHead(200,{'content-type':types[extname(path)]||'text/plain','cache-control':'no-store'});res.end(content);
  }catch{res.writeHead(404);res.end()}
 });
 try{
  execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build','--outDir',buildRoot],{env:{...process.env,VITE_SUPABASE_URL:'https://classsign-test.invalid',VITE_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'}});
  for(const label of ['a','b']){
   const home=join(root,label);mkdirSync(home);cpSync(buildRoot,join(home,'dist'),{recursive:true});
   if(label==='b')writeFileSync(join(home,'dist','assets','e2e-build-marker.txt'),'release B');
   execFileSync(process.execPath,[resolve('scripts/build-pwa.mjs')],{cwd:home});
  }
  const release=(label:string)=>JSON.parse(readFileSync(join(root,label,'dist','app-version.json'),'utf8')).release;
  expect(release('a')).not.toEqual(release('b'));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const addr=server.address();if(!addr||typeof addr==='string')throw Error('No HTTP address');
  origin='http://127.0.0.1:'+addr.port;
  const password=page.getByLabel('密碼',{exact:true});
  let navigations=0;
  page.on('framenavigated',frame=>{if(frame===page.mainFrame())navigations++});
  await page.goto(origin);
  await password.fill('do-not-discard-first-draft');
  const initialNavigations=navigations;
  holdInitial=false;releaseInitial();
  await page.evaluate(async()=>{await navigator.serviceWorker.ready});
  await expect(password).toHaveValue('do-not-discard-first-draft');
  expect(navigations).toBe(initialNavigations);
  expect(await page.evaluate(()=>navigator.serviceWorker.controller)).toBeNull();
  await page.reload();
  await expect.poll(()=>page.evaluate(()=>Boolean(navigator.serviceWorker.controller))).toBe(true);
  await password.fill('do-not-discard-ongoing-draft');
  const controlledNavigations=navigations;
  await context.setOffline(true);
  deployed='b';
  const offlinePage=await context.newPage();
  await offlinePage.goto(origin);
  await expect(offlinePage.locator('meta[name="classsign-release"]')).toHaveAttribute('content',release('a'));
  await offlinePage.close();
  await context.setOffline(false);
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await expect(page.getByRole('button',{name:'準備更新'})).toBeVisible({timeout:20_000});
  await expect(password).toHaveValue('do-not-discard-ongoing-draft');
  await page.getByRole('button',{name:'準備更新'}).click();
  await expect(page.getByText('請先完成簽到、登入或編輯，並關閉操作視窗，再更新。')).toBeVisible();
  expect(navigations).toBe(controlledNavigations);
  await password.fill('');
  await page.getByRole('button',{name:'準備更新'}).click();
  await expect(page.getByRole('button',{name:'重新載入新版'})).toBeVisible({timeout:15_000});
  expect(navigations).toBe(controlledNavigations);
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'重新載入新版'}).click();
  await expect(page.locator('meta[name="classsign-release"]')).toHaveAttribute('content',release('b'));
  await expect(page.getByRole('region',{name:'版本更新'})).toHaveCount(0);
 }finally{
  holdInitial=false;releaseInitial();
  server.closeAllConnections();if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
  rmSync(root,{recursive:true,force:true});
 }
});
