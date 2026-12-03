import {useEffect,useRef,useState} from 'react';
import './pwa-update.css';

type Notice={release:string;kind:'checking'|'activate'|'reload';worker?:ServiceWorker};
const releaseFormat=/^[a-f0-9]{20}$/;
const pageRelease=()=>document.querySelector<HTMLMetaElement>('meta[name="classsign-release"]')?.content;
const updateBlocked=()=>Boolean(document.querySelector('[role="dialog"][aria-modal="true"], dialog[open], [data-pwa-update-blocked], [aria-busy="true"]'))
 ||Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).some(input=>input.value.length>0)
 ||Array.from(document.querySelectorAll('button:disabled')).some(button=>/處理中|儲存中|正在儲存|登入中|送出中/.test(button.textContent??''));

function workerRelease(worker:ServiceWorker|null|undefined):Promise<string|undefined>{
 if(!worker)return Promise.resolve(undefined);
 return new Promise(resolve=>{
  const channel=new MessageChannel();
  const finish=(value?:string)=>{window.clearTimeout(timeout);channel.port1.close();resolve(value)};
  const timeout=window.setTimeout(()=>finish(),1600);
  channel.port1.onmessage=event=>finish(typeof event.data?.release==='string'&&releaseFormat.test(event.data.release)?event.data.release:undefined);
  try{worker.postMessage({type:'CLASS_SIGN_VERSION'},[channel.port2])}catch{channel.port2.close();finish()}
 });
}

export default function PwaUpdate(){
 const [notice,setNotice]=useState<Notice>();
 const [applying,setApplying]=useState(false),[online,setOnline]=useState(navigator.onLine),[hint,setHint]=useState('');
 const refreshCheck=useRef<()=>void>(()=>{}),applyTimer=useRef<number|undefined>(undefined);
 useEffect(()=>{
  const current=pageRelease();
  if(!current||!releaseFormat.test(current))return;
  const sw='serviceWorker' in navigator?navigator.serviceWorker:undefined;
  let registration:ServiceWorkerRegistration|undefined,registrationFailed=!sw,registering:Promise<void>|undefined;
  let disposed=false,published='',checking=false,lastCheck=0,revision=0;
  const watched=new Set<ServiceWorker>();
  async function reconcile(){
   const seq=++revision,release=published;
   if(disposed)return;
   if(!release||release===current){setNotice(undefined);return}
   if(registrationFailed){setNotice({release,kind:'reload'});return}
   const waiting=registration?.waiting,active=registration?.active;
   const [waitingVersion,activeVersion]=await Promise.all([workerRelease(waiting),workerRelease(active)]);
   if(disposed||seq!==revision)return;
   if(activeVersion===release&&active?.state==='activated'){
    window.clearTimeout(applyTimer.current);setApplying(false);setHint('');setNotice({release,kind:'reload'});
   }else if(waitingVersion===release&&waiting?.state==='installed')setNotice({release,kind:'activate',worker:waiting});
   else setNotice({release,kind:'checking'});
  }
  const onWorkerState=()=>{watch();void reconcile()};
  function watch(){
   for(const worker of [registration?.installing,registration?.waiting,registration?.active])if(worker&&!watched.has(worker)){
    watched.add(worker);worker.addEventListener('statechange',onWorkerState);
   }
  }
  const onUpdateFound=()=>{watch();void reconcile()};
  function register(){
   if(!sw||registration)return Promise.resolve();
   if(!registering)registering=sw.register('/service-worker.js',{scope:'/',updateViaCache:'none'}).then(reg=>{
    if(disposed)return;
    registration=reg;registrationFailed=false;reg.addEventListener('updatefound',onUpdateFound);watch();
   }).catch(()=>{registrationFailed=true}).finally(()=>{registering=undefined});
   return registering;
  }
  async function check(force=false){
   if(disposed||checking||!navigator.onLine||(!force&&(document.visibilityState==='hidden'||Date.now()-lastCheck<1000)))return;
   checking=true;lastCheck=Date.now();
   const abort=new AbortController(),timer=window.setTimeout(()=>abort.abort(),7000);
   const readRelease=fetch('/app-version.json',{cache:'no-store',credentials:'omit',signal:abort.signal}).then(async response=>{
    if(!response.ok)return;
    const manifest=await response.json();
    if(typeof manifest.release==='string'&&releaseFormat.test(manifest.release))published=manifest.release;
   }).catch(()=>{}).finally(()=>window.clearTimeout(timer));
   try{
    await Promise.all([readRelease,register()]);
    if(disposed)return;
    await reconcile();
    if(registration?.active&&!registration.installing)await registration.update().catch(()=>{});
    watch();await reconcile();
   }finally{checking=false}
  }
  const onForeground=()=>{void check()};
  const onConnection=()=>{setOnline(navigator.onLine);if(navigator.onLine)void check(true)};
  refreshCheck.current=()=>void check(true);
  document.addEventListener('visibilitychange',onForeground);
  window.addEventListener('pageshow',onForeground);window.addEventListener('focus',onForeground);
  window.addEventListener('online',onConnection);window.addEventListener('offline',onConnection);
  sw?.addEventListener('controllerchange',onWorkerState);
  void check(true);
  return()=>{
   disposed=true;window.clearTimeout(applyTimer.current);
   document.removeEventListener('visibilitychange',onForeground);
   window.removeEventListener('pageshow',onForeground);window.removeEventListener('focus',onForeground);
   window.removeEventListener('online',onConnection);window.removeEventListener('offline',onConnection);
   sw?.removeEventListener('controllerchange',onWorkerState);
   registration?.removeEventListener('updatefound',onUpdateFound);
   for(const worker of watched)worker.removeEventListener('statechange',onWorkerState);
  };
 },[]);
 if(!notice)return null;
 function apply(){
  if(!notice||!navigator.onLine)return;
  if(updateBlocked()){setHint('請先完成簽到、登入或編輯，並關閉操作視窗，再更新。');return}
  setHint('');
  if(notice.kind==='checking'){refreshCheck.current();return}
  if(notice.kind==='reload'){
   // No first-install, foreground, reconnect or worker event triggers reload.
   if(window.confirm('重新載入會清除這一頁尚未儲存的內容。請確認已儲存，再載入新版。')&&!updateBlocked())window.location.reload();
   return;
  }
  if(notice.worker?.state!=='installed'){refreshCheck.current();return}
  setApplying(true);
  try{notice.worker.postMessage({type:'CLASS_SIGN_APPLY',release:notice.release})}catch{setApplying(false);refreshCheck.current();return}
  applyTimer.current=window.setTimeout(()=>{setApplying(false);refreshCheck.current()},8000);
 }
 const label=applying?'正在準備新版…':notice.kind==='activate'?'準備更新':notice.kind==='reload'?'重新載入新版':'再次檢查';
 return <section className="pwa-update-notice" aria-label="版本更新"><div role="status"><strong>{notice.kind==='reload'?'新版已準備好':'有新版本可用'}</strong><p>{!online?'目前離線，連線後可更新。':hint||'原本的桌面捷徑可以繼續使用，不用重新安裝。'}</p></div><button type="button" onClick={apply} disabled={!online||applying}>{label}</button></section>;
}
