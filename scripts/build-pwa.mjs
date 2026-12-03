import {createHash} from 'node:crypto';
import {readdir,readFile,writeFile} from 'node:fs/promises';
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
async function walk(dir){
 const entries=await readdir(dir,{withFileTypes:true});
 return (await Promise.all(entries.map(e=>e.isDirectory()?walk(dir+'/'+e.name):[dir+'/'+e.name]))).flat();
}
const html=await readFile('dist/index.html','utf8');
const template=await readFile(new URL('./pwa-worker.js',import.meta.url),'utf8');
if(!html.includes('</head>')||html.includes('name="classsign-release"'))throw Error('Invalid built index.html');
const assets=[...await walk('dist/assets'),...await walk('dist/icons'),...await walk('dist/brand'),'dist/icon.svg','dist/favicon.ico','dist/manifest.webmanifest'].sort();
const files={};
for(const path of assets)files[path.slice(4)]=digest(await readFile(path));
const release=digest(JSON.stringify([html,files,template])).slice(0,20);
const index=html.replace('</head>','<meta name="classsign-release" content="'+release+'"/></head>');
files['/']=digest(index);
await Promise.all([
 writeFile('dist/index.html',index),
 writeFile('dist/app-version.json',JSON.stringify({release})+'\n'),
 writeFile('dist/service-worker.js',template.replace('__RELEASE__',JSON.stringify(release)).replace('__FILES__',JSON.stringify(files))),
]);
