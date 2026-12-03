import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {closeSync,mkdirSync,mkdtempSync,openSync,readFileSync,readdirSync,unlinkSync,writeFileSync} from 'node:fs';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

// Starts its own password-protected loopback cluster with synthetic identities.
// No existing database connection string is accepted.
const [binArg,reportArg]=process.argv.slice(2);
if(!binArg||!reportArg)throw Error('Usage: node scripts/rehearse-v15.mjs <PostgreSQL bin> <result.json>');
const bin=resolve(binArg),output=resolve(reportArg);
mkdirSync(dirname(output),{recursive:true});
const work=mkdtempSync(join(tmpdir(),'classsign-pg17-run-'));
const cluster=join(work,'cluster'),backup=join(work,'baseline.dump'),log=join(work,'postgres.log');
const password=randomBytes(32).toString('hex');
const login='classsign_rehearsal';
const admin=randomUUID(),staff=randomUUID(),outsider=randomUUID();
const sig='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
const lit=value=>"'"+String(value).replaceAll("'","''")+"'";
const json=value=>lit(JSON.stringify(value))+'::jsonb';
const exe=name=>join(bin,name+(process.platform==='win32'?'.exe':''));
const socket=net.createServer();
await new Promise((resolve,reject)=>socket.once('error',reject).listen(0,'127.0.0.1',resolve));
const {port}=socket.address();
await new Promise(resolve=>socket.close(resolve));

const env={...process.env,PGHOST:'127.0.0.1',PGPORT:String(port),PGUSER:login,PGPASSWORD:password,
 PGDATABASE:'postgres',PGCLIENTENCODING:'UTF8',PGCONNECT_TIMEOUT:'8'};
for(const variable of ['PGSERVICE','PGSERVICEFILE','PGOPTIONS','PGPASSFILE','PGAPPNAME'])delete env[variable];
function run(name,args,input) {
 const process=spawnSync(exe(name),args,{env,input,encoding:'utf8',windowsHide:true,timeout:45000});
 if(process.error)throw process.error;
 if(process.status!==0)throw Error(name+' failed: '+(process.stderr||process.stdout).trim());
 return process.stdout.trim();
}
const psqlArgs=db=>['-X','-qAt','-v','ON_ERROR_STOP=1','-d',db];
const sql=(db,input)=>run('psql',psqlArgs(db),input);
const as=(actor,statement)=>`set request.jwt.claim.sub = ${lit(actor)}; set role authenticated;
${statement};
reset role;`;
const action=(name,body)=>`select public.${name}(${json(body)})`;
const rpc=(db,name,body,actor=admin)=>JSON.parse(sql(db,as(actor,action(name,body))));
const migrations=fileURLToPath(new URL('../supabase/migrations/',import.meta.url));
const files=readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort();
const legacy=files.filter(name=>name<'20261111090000');
const v15=files.slice(legacy.length);
const migrate=(db,file)=>sql(db,readFileSync(join(migrations,file),'utf8')
 .replace(/'[a-z0-9._%+-]+@gmail\.com'/gi,"'admin@example.test'"));
assert.equal(legacy.length,12);

const publicTables=['teacher_access','app_accounts','students','fee_changes','weekly_slots','class_sessions','lessons',
 'schedule_events','student_material_purchases','billing_invoices','billing_items','billing_payments',
 'billing_adjustments','billing_audit','billing_draft_exclusions'];
function manifest(db,originalColumns) {
 const expressions=Object.entries(originalColumns).map(([table,columns])=>
  `select ${lit(table)} as table_name,count(*) as row_count,
    md5(coalesce(string_agg(to_jsonb(t)::text,E'\\n' order by to_jsonb(t)::text),'')) as digest
    from (select ${columns} from ${table}) t`);
 return JSON.parse(sql(db,`select jsonb_object_agg(table_name,jsonb_build_object('count',row_count,'digest',digest))
   from (${expressions.join(' union all ')}) s;`));
}

function asyncSql(db,application,input) {
 const child=spawn(exe('psql'),psqlArgs(db),{env:{...env,PGAPPNAME:application},windowsHide:true,stdio:'pipe'});
 return new Promise((resolve,reject)=>{
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',text=>stdout+=text);
  child.stderr.setEncoding('utf8').on('data',text=>stderr+=text);
  child.once('error',reject);
  child.once('close',code=>resolve({code,stdout:stdout.trim(),stderr:stderr.trim()}));
  child.stdin.end(input);
 });
}
async function parallel(db,first,second) {
 const hold=asyncSql(db,'classsign_rehearsal_first',`begin;
${as(admin,first)}
select pg_sleep(2);
commit;`);
 let held=false;
 for(let attempt=0;attempt<40&&!held;attempt++){
  await delay(40);
  held=sql(db,`select exists(select 1 from pg_locks l join pg_stat_activity a on a.pid=l.pid
    where l.locktype='advisory' and l.granted and a.application_name='classsign_rehearsal_first');`)==='t';
 }
 assert.ok(held,'first independent connection must hold the studio lock');
 const waiting=asyncSql(db,'classsign_rehearsal_second',as(staff,second));
 let blocked=false;
 for(let attempt=0;attempt<30&&!blocked;attempt++){
  await delay(35);
  blocked=sql(db,`select exists(select 1 from pg_stat_activity
    where application_name='classsign_rehearsal_second' and wait_event_type='Lock' and wait_event='advisory');`)==='t';
 }
 const results=await Promise.all([hold,waiting]);
 assert.ok(blocked,'second independent connection must wait for the studio lock');
 assert.equal(results[0].code,0,results[0].stderr);
 return results;
}

let server,stopped;
try {
 const passwordFile=join(work,'init-password.txt');
 writeFileSync(passwordFile,password+'\n');
 try {
  run('initdb',['-D',cluster,'-U',login,'--auth=scram-sha-256','--encoding=UTF8','--locale=C','--pwfile',passwordFile]);
 } finally {unlinkSync(passwordFile)}
 const logfile=openSync(log,'w');
 try {
  server=spawn(exe('postgres'),['-D',cluster,'-h','127.0.0.1','-p',String(port)],{
   env,windowsHide:true,stdio:['ignore',logfile,logfile],
  });
  stopped=new Promise(resolve=>{server.once('error',resolve);server.once('exit',resolve)});
 } finally {closeSync(logfile)}
 let listening=false;
 for(let attempt=0;attempt<80&&!listening&&server.exitCode===null;attempt++){
  await delay(100);
  listening=spawnSync(exe('pg_isready'),['-q','-t','1'],{env,windowsHide:true,timeout:2000}).status===0;
 }
 assert.ok(listening,readFileSync(log,'utf8').trim());
 const version=sql('postgres','show server_version;');
 assert.match(version,/^17\./);
 sql('postgres','create database baseline; create database upgraded; create database restored;');
 sql('baseline',`create role anon;create role authenticated;create schema auth;
  create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
   created_at timestamptz default now(),last_sign_in_at timestamptz);
  create table auth.identities(user_id uuid references auth.users(id),provider text);
  create function auth.uid() returns uuid language sql stable as
   $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
  grant usage on schema auth to authenticated;
  insert into auth.users(id,email,email_confirmed_at,last_sign_in_at) values
   (${lit(admin)},'admin@example.test',now(),now()),(${lit(staff)},'staff@example.test',now(),now()),
   (${lit(outsider)},'outsider@example.test',now(),now());
  insert into auth.identities values(${lit(staff)},'google');`);
 for(const file of legacy) {
  migrate('baseline',file);
  if(file==='001_studio.sql')sql('baseline',`insert into public.teacher_access values(${lit(admin)});`);
 }
 rpc('baseline','studio_action',{action:'student',name:'月繳演練',fee:800});
 rpc('baseline','studio_action',{action:'student',name:'單堂演練',fee:800});
 const students=JSON.parse(sql('baseline','select jsonb_object_agg(name,id) from public.students;'));
 const monthly=students['月繳演練'],single=students['單堂演練'];
 rpc('baseline','studio_action',{action:'slot',student:monthly,starts:'2025-11-01',ends:'2025-12-31',weekday:1,minute:540,duration:45});
 const oldLesson=randomUUID();
 rpc('baseline','studio_action',{action:'oneoff_lesson',id:oldLesson,student:monthly,day:'2025-11-04',
  minute:600,duration:45,teacher:sig,learner:sig});
 rpc('baseline','billing_action',{action:'material',id:randomUUID(),student:monthly,name:'歷史教材',purchased:'2025-11-05',quantity:1,unit_price:350});
 const bill=body=>rpc('baseline','billing_action',body);
 const invoice=bill({action:'draft',student:monthly,month:'2025-11-01'}).invoice;
 const fingerprint=bill({action:'list'}).invoices.find(row=>row.id===invoice).fingerprint;
 bill({action:'issue',invoice,fingerprint});
 bill({action:'payment',invoice,id:randomUUID(),amount:1250,method:'cash',day:'2025-11-15'});
 const totalsQuery=`select jsonb_build_object('issued',(select sum(i.amount) from public.billing_items i where i.posted),
  'payments',(select sum(p.amount) from public.billing_payments p));`;
 const totals=JSON.parse(sql('baseline',totalsQuery));
 assert.deepEqual(totals,{issued:4350,payments:1250});
 const columns=Object.fromEntries([...publicTables.map(table=>'public.'+table),'auth.users','auth.identities',
  'studio_private.workspace_settings'].map(table=>[table,sql('baseline',`select string_agg(quote_ident(attname),',' order by attnum)
   from pg_attribute where attrelid=${lit(table)}::regclass and attnum>0 and not attisdropped;`)]));
 const before=manifest('baseline',columns);
 run('pg_dump',['-d','baseline','-Fc','-f',backup]);
 run('pg_restore',['--exit-on-error','-d','upgraded',backup]);
 assert.deepEqual(manifest('upgraded',columns),before);
 for(const file of v15)migrate('upgraded',file);
 assert.deepEqual(manifest('upgraded',columns),before);
 assert.deepEqual(JSON.parse(sql('upgraded',totalsQuery)),totals);
 assert.equal(sql('upgraded','select count(*) from public.single_receivables;'),'0');
 assert.equal(sql('upgraded','select count(*) from studio_private.billing_source_claims;'),
  sql('baseline','select count(*) from public.billing_items where posted and coalesce(source_session,material) is not null;'));
 run('pg_restore',['--exit-on-error','-d','restored',backup]);
 assert.deepEqual(manifest('restored',columns),before);
 assert.equal(sql('restored',`select to_regclass('public.single_receivables') is null;`),'t');
 const collections=v15.findIndex(file=>file.endsWith('_single_collections.sql'));
 assert.ok(collections>=0);
 for(const file of v15.slice(0,collections))migrate('restored',file);
 sql('restored','update public.student_material_purchases set cancelled=true;');
 assert.throws(()=>migrate('restored',v15[collections]),/Posted source requires reconciliation/);
 assert.equal(sql('restored',`select to_regclass('public.single_receivables') is null
  and to_regclass('studio_private.billing_source_claims') is null;`),'t');
 assert.deepEqual(JSON.parse(sql('restored',totalsQuery)),totals);

 const db='upgraded';
 assert.throws(()=>sql(db,as(admin,'select teacher from public.lessons')),/permission denied/);
 assert.equal(rpc(db,'studio_action',{action:'detail',student:monthly,id:oldLesson}).lesson.teacher,sig);
 assert.throws(()=>sql(db,as(outsider,"select public.report_snapshot('2025-11-01','2025-11-30')")),/工作室權限/);
 assert.throws(()=>sql(db,"set role anon; select public.report_snapshot('2025-11-01','2025-11-30');"),/permission denied/);
 const date=sql(db,"select (now() at time zone 'Asia/Taipei')::date;");
 const tomorrow=sql(db,"select (now() at time zone 'Asia/Taipei')::date+1;");
 sql(db,`insert into public.student_billing_policies(owner,student,effective_from,schedule_mode,billing_mode,actor)
  values(${lit(admin)},${lit(single)},${lit(date)},'appointment','per_lesson',${lit(admin)});
  insert into public.student_per_lesson_rates(owner,student,effective_from,amount,actor)
  values(${lit(admin)},${lit(single)},${lit(date)},800,${lit(admin)});`);
 const booking={action:'book',student:single,day:tomorrow,minute:720,duration:45,note:'並行預約演練'};
 const [,bookingRace]=await parallel(db,action('appointment_action',{...booking,session:randomUUID()}),
  action('appointment_action',{...booking,session:randomUUID()}));
 assert.notEqual(bookingRace.code,0);
 assert.match(bookingRace.stderr,/課程時段重疊/);

 const quote=rpc(db,'single_billing_action',{action:'quote',student:single,day:date});
 for(const minute of [600,660]){
  rpc(db,'studio_action',{action:'oneoff_lesson',id:randomUUID(),student:single,day:date,minute,duration:45,
   actualFee:quote.amount,feeToken:quote.token,teacher:sig,learner:sig});
 }
 const ledger=()=>rpc(db,'single_billing_action',{action:'list',student:single});
 const [first,second]=ledger().receivables;
 const collect={action:'collect',student:single,payment_day:date,method:'transfer',amount:600,allocations:{[first.id]:600}};
 const [,overpayment]=await parallel(db,action('single_billing_action',{...collect,request_id:randomUUID()}),
  action('single_billing_action',{...collect,request_id:randomUUID()}));
 assert.notEqual(overpayment.code,0);
 assert.match(overpayment.stderr,/未收餘額/);
 assert.equal(ledger().receivables.find(row=>row.id===first.id).paid,600);
 const duplicate={...collect,amount:400,allocations:{[second.id]:400},request_id:randomUUID()};
 const [accepted,retry]=await parallel(db,action('single_billing_action',duplicate),action('single_billing_action',duplicate));
 assert.equal(retry.code,0,retry.stderr);
 assert.deepEqual(JSON.parse(accepted.stdout),JSON.parse(retry.stdout));
 assert.equal(ledger().transactions.length,2);
 const report=JSON.parse(sql(db,as(staff,`select public.report_snapshot(${lit(date)},${lit(date)})`)));
 assert.equal(report.single_transactions.length,2);
 assert.equal(report.single_receivables.length,2);
 assert.ok(!JSON.stringify(report).includes(sig));
 sql(db,`update public.app_accounts set disabled=true where user_id=${lit(staff)};`);
 assert.throws(()=>rpc(db,'single_billing_action',{action:'list',student:single},staff),/工作室權限/);
 assert.equal(sql(db,as(staff,'select count(*) from public.single_receivables')),'0');

 const result={result:'PASS',postgres:version,baselineMigrations:legacy,newMigrations:v15,totals,preserved:before,
  restoreVerified:true,failedMigrationRollbackVerified:true,signatureAccessVerified:true,concurrentBooking:'one booking, one conflict',
  concurrentOverpayment:'one payment, one rejection',concurrentRetry:'same transaction returned by both sessions',
  syntheticDataOnly:true};
 writeFileSync(output,JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify({result:result.result,postgres:version,baseline:legacy.length,upgrades:v15.length,totals,report:output},null,2));
} finally {
 if(server&&server.exitCode===null&&server.pid){
  try {run('pg_ctl',['-D',cluster,'-m','fast','-w','-t','25','stop'])}
  catch {server.kill()}
  await stopped;
 }
}
