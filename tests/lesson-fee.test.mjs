import {PGlite} from '@electric-sql/pglite';
import {readFileSync,readdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import test from 'node:test';import assert from 'node:assert/strict';
test('legacy zero signatures resolve signing-time rates without rewriting records or widening access',async t=>{
 const db=new PGlite();t.after(()=>db.close());const admin=randomUUID(),outsider=randomUUID();
 await db.exec(`create role anon;create role authenticated;create schema auth;
 create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,created_at timestamptz default now(),last_sign_in_at timestamptz);
 create table auth.identities(user_id uuid references auth.users(id),provider text);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;`);
 await db.query("insert into auth.users(id,email,email_confirmed_at,last_sign_in_at) values($1,'a942065123@gmail.com',now(),now()),($2,'outsider@example.com',now(),now())",[admin,outsider]);
 const dir=new URL('../supabase/migrations/',import.meta.url);
 await db.exec(readFileSync(new URL('001_studio.sql',dir),'utf8'));await db.query('insert into public.teacher_access values($1)',[admin]);
 const migrations=readdirSync(dir).filter(f=>f!=='001_studio.sql'&&f.endsWith('.sql')).sort();
 const legacyMigration=migrations.findIndex(f=>f.endsWith('_legacy_lesson_fee.sql'));
 assert.ok(legacyMigration>=0);
 for(const file of migrations.slice(0,legacyMigration))await db.exec(readFileSync(new URL(file,dir),'utf8'));
 const rows=async(q,p=[])=>(await db.query(q,p)).rows;
 async function as(id){await db.exec('reset role');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);await db.exec('set role authenticated')}
 const rpc=async b=>(await rows('select public.studio_action($1::jsonb) r',[JSON.stringify(b)]))[0].r;
 const bill=async b=>(await rows('select public.billing_action($1::jsonb) r',[JSON.stringify(b)]))[0].r;
 const list=()=>bill({action:'list'});
 const draft=async(student,month)=>(await bill({action:'draft',student,month})).invoice;
 const issue=async id=>{const v=(await list()).invoices.find(v=>v.id===id);await bill({action:'issue',invoice:id,fingerprint:v.fingerprint})};

 await as(admin);await rpc({action:'student',name:'legacy',fee:0});const sid=(await rows('select id from public.students'))[0].id;
 await rpc({action:'slot',student:sid,starts:'2020-01-06',ends:'2020-01-27',weekday:1,minute:540});
 await rpc({action:'calendar',from:'2020-01-01',to:'2020-01-31'});
 await rpc({action:'fee',student:sid,fee:400});
 const sessions=await rows('select * from public.class_sessions order by day');
 const sign='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
 const legacy={action:'lesson',id:randomUUID(),student:sid,session:sessions[0].id,day:sessions[0].day,teacher:sign,learner:sign,expectedFee:400,actualFee:0,feeConfirmed:true};
 await rpc(legacy);
 const signedBefore=await rows('select * from public.lessons');
 await db.exec('reset role');
 for(const file of migrations.slice(legacyMigration))await db.exec(readFileSync(new URL(file,dir),'utf8'));
 await as(admin);
 let record=(await rows('select * from public.lesson_records where id=$1',[legacy.id]))[0];
 assert.equal(record.fee,400);assert.equal(record.original_fee,0);assert.equal(record.fee_source,'signing_rate');
 await assert.rejects(rows('select teacher,learner from public.lessons'),/permission denied/);
 await db.exec('reset role');
 assert.deepEqual(await rows('select * from public.lessons'),signedBefore);
 await as(admin);
 const detail=await rpc({action:'detail',student:sid,id:legacy.id});assert.equal(detail.lesson.fee,400);assert.equal(detail.lesson.original_fee,0);assert.equal(detail.lesson.teacher,sign);
 await rpc({action:'fee',student:sid,fee:850});
 assert.equal((await rows('select fee from public.lesson_records where id=$1',[legacy.id]))[0].fee,400);
 const report=(await rows("select public.report_snapshot('2020-01-01','2020-01-31') r"))[0].r;
 assert.equal(report.lessons.find(l=>l.id===legacy.id).fee,400);
 const invoice=await draft(sid,'2020-01-01');let state=await list();assert.equal(state.items.find(i=>i.invoice===invoice&&i.source_session===sessions[0].id).amount,400);
 const next={...legacy,id:randomUUID(),session:sessions[1].id,day:sessions[1].day,expectedFee:850};
 await assert.rejects(rpc(next),/零元費率/);await rpc({...next,actualFee:850});await rpc({...next,actualFee:850});
 assert.equal((await rows('select fee from public.lessons where id=$1',[next.id]))[0].fee,850);
 // True zero-fee students remain free; no historical zero-to-positive transition before their signatures.
 await rpc({action:'student',name:'free',fee:0});const free=(await rows("select id from public.students where name='free'"))[0].id;
 await rpc({action:'oneoff_lesson',id:randomUUID(),student:free,day:'2020-02-01',minute:700,duration:60,teacher:sign,learner:sign});
 assert.equal((await rows('select fee,fee_source from public.lesson_records where student=$1',[free]))[0].fee,0);
 await rpc({action:'slot',student:free,starts:'2020-02-03',ends:'2020-02-03',weekday:1,minute:800});
 await rpc({action:'calendar',from:'2020-02-03',to:'2020-02-03'});
 const freeSession=(await rows('select * from public.class_sessions where student=$1 and slot is not null',[free]))[0];
 const freeLesson=randomUUID();await rpc({action:'lesson',id:freeLesson,student:free,session:freeSession.id,day:freeSession.day,expectedFee:0,actualFee:0,feeConfirmed:true,teacher:sign,learner:sign});
 await rpc({action:'fee',student:free,fee:600});
 assert.equal((await rows('select fee from public.lesson_records where id=$1',[freeLesson]))[0].fee,0);
 // The legacy repair must not replace an explicitly confirmed single-lesson zero fee.
 await rpc({action:'student',name:'single-free',fee:0});
 const single=(await rows("select id from public.students where name='single-free'"))[0].id;
 await rpc({action:'slot',student:single,starts:'2020-03-02',ends:'2020-03-02',weekday:1,minute:800});
 const singleClass=(await rpc({action:'calendar',from:'2020-03-02',to:'2020-03-02'})).sessions.find(c=>c.student===single);
 await rpc({action:'fee',student:single,fee:600});
 await db.exec('reset role');
 await db.query(`insert into public.student_billing_policies(owner,student,effective_from,schedule_mode,billing_mode,actor)
  values($1,$2,'2020-03-01','fixed','per_lesson',$1)`,[admin,single]);
 await db.query(`insert into public.student_per_lesson_rates(owner,student,effective_from,amount,actor)
  values($1,$2,'2020-03-01',0,$1)`,[admin,single]);
 await as(admin);
 const quote=(await rows('select public.single_billing_action($1::jsonb) r',[JSON.stringify({
  action:'quote',student:single,session:singleClass.id,day:singleClass.day,
 })]))[0].r;
 const zero={...legacy,id:randomUUID(),student:single,session:singleClass.id,day:singleClass.day,actualFee:0,feeToken:quote.token};
 await rpc(zero);
 assert.deepEqual((await rows('select fee,fee_source from public.lesson_records where id=$1',[zero.id]))[0],
  {fee:0,fee_source:'signed_snapshot'});
 const zeroReport=(await rows("select public.report_snapshot('2020-03-01','2020-03-31') r"))[0].r;
 assert.ok(zeroReport.lessons.some(l=>l.id===zero.id&&l.fee===0&&l.billing_mode==='per_lesson'));
 await as(outsider);assert.equal((await rows('select * from public.lesson_records')).length,0);
 await db.exec('reset role;set role anon');await assert.rejects(rows('select * from public.lesson_records'),/permission denied/);
});
