import {PGlite} from '@electric-sql/pglite';
import {randomUUID} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('student policies enforce safe dates and preserve the legacy monthly ledger', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const admin = randomUUID();
  const outsider = randomUUID();
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
      created_at timestamptz default now(),last_sign_in_at timestamptz);
    create table auth.identities(user_id uuid references auth.users(id),provider text);
    create function auth.uid() returns uuid language sql stable as
      $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated;`);
  await db.query(`insert into auth.users(id,email,email_confirmed_at,last_sign_in_at)
    values($1,'admin@example.test',now(),now()),($2,'outsider@example.test',now(),now())`, [admin, outsider]);
  const directory = new URL('../supabase/migrations/', import.meta.url);
  for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
    const sql = readFileSync(new URL(file, directory), 'utf8').replace(/'[a-z0-9._%+-]+@gmail\.com'/gi, "'admin@example.test'");
    await db.exec(sql);
    if (file === '001_studio.sql') await db.query('insert into public.teacher_access values($1)', [admin]);
  }
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  async function actAs(id) {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id]);
    await db.exec('set role authenticated');
  }
  const rpc = async (name, payload) => (await rows(`select public.${name}($1::jsonb) as result`, [JSON.stringify(payload)]))[0].result;
  const studio = payload => rpc('studio_action', payload);
  const bill = payload => rpc('billing_action', payload);
  await actAs(admin);
  await studio({action:'student', name:'測試學生', fee:800});
  const student = (await rows('select id from public.students'))[0].id;
  const policy = payload => rpc('student_policy_action', {student, ...payload});
  const initial = await policy({action:'list'});
  assert.deepEqual(initial.policies, []);
  assert.deepEqual(initial.rates, []);

  const issuedMonth = initial.next_month;
  const laterMonth = (await rows("select ($1::date + interval '1 month')::date::text as day", [issuedMonth]))[0].day;
  const returnMonth = (await rows("select ($1::date + interval '2 months')::date::text as day", [issuedMonth]))[0].day;
  await studio({action:'slot', student, starts:initial.today, weekday:1, minute:540, duration:60});
  const invoice = (await bill({action:'draft', student, month:issuedMonth})).invoice;
  const draft = (await bill({action:'list'})).invoices.find(row => row.id === invoice);
  await bill({action:'issue', invoice, fingerprint:draft.fingerprint});
  const before = await bill({action:'list'});
  assert.ok(before.items.some(item => item.invoice === invoice && item.posted && item.amount === 800));

  const change = {action:'save_policy', schedule_mode:'appointment', billing_mode:'per_lesson', default_duration:45};
  await assert.rejects(policy({...change, effective_from:issuedMonth}), /已開立/);
  await assert.rejects(policy({...change, effective_from:laterMonth.slice(0,8)+'15'}), /首日/);
  await assert.rejects(policy({...change, billing_mode:'monthly', effective_from:laterMonth}), /有效的排課及收費組合/);
  const planned = await policy({...change, effective_from:laterMonth, notes:'彈性上課'});
  await assert.rejects(policy({...change, effective_from:returnMonth}), /其他操作更新/);
  await assert.rejects(policy({...change, expected_policy:planned.id, effective_from:laterMonth}), /晚於/);
  assert.equal(planned.actor, admin);

  const baseline = (await policy({action:'list'})).rates[0];
  assert.equal(baseline.amount, 800);
  assert.equal(baseline.effective_from, laterMonth);
  const rate = {action:'save_rate', amount:950, expected_rate:baseline.id};
  await assert.rejects(policy({...rate, effective_from:issuedMonth}), /沒有單堂收費政策/);
  const updated = await policy({...rate, effective_from:laterMonth});
  await assert.rejects(policy({...rate, effective_from:laterMonth}), /其他操作更新/);
  const monthly = await policy({action:'save_policy', schedule_mode:'fixed', billing_mode:'monthly',
    expected_policy:planned.id, effective_from:returnMonth});
  assert.equal(monthly.billing_mode, 'monthly');
  const history = await policy({action:'list'});
  assert.deepEqual(history.policies.map(row => row.id), [monthly.id, planned.id]);
  assert.deepEqual(history.rates.map(row => row.id), [updated.id, baseline.id]);
  assert.equal((await rows('select fee from public.students'))[0].fee, 800);
  assert.equal((await rows('select count(*)::int as count from public.fee_changes'))[0].count, 1);

  const after = await bill({action:'list'});
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(after.invoices, before.invoices);
  assert.equal(after.audit.filter(row => row.action.startsWith('student_')).length, 4);
  await t.test('appointments share the schedule lock, keep their identity, and stay out of monthly tuition', async () => {
    const appointment = payload => rpc('appointment_action', {student, ...payload});
    const options = await appointment({action:'options',day:laterMonth});
    assert.deepEqual(options, [{id:student,duration:45}]);
    assert.deepEqual(await appointment({action:'options',day:returnMonth}), []);
    const date = async (day, offset) => (await rows('select ($1::date + $2::int)::text as day',[day,offset]))[0].day;
    const offset = (await rows('select (8-extract(isodow from $1::date)::int)%7 as n',[laterMonth]))[0].n;
    const monday = await date(laterMonth,offset);
    const mondayAfter = await date(monday,7);
    const otherStudent = randomUUID();
    await studio({action:'student',name:'另一位學生',fee:600,id:otherStudent});
    const other = (await rows("select id from public.students where name='另一位學生'"))[0].id;
    await studio({action:'slot',student:other,starts:monday,weekday:1,minute:600,duration:30});
    const input = {action:'book',session:randomUUID(),day:monday,minute:590,duration:45,note:'預約備註'};
    await assert.rejects(appointment(input), /重疊/);
    await assert.rejects(appointment({...input,day:issuedMonth}), /每次預約/);
    const booked = await appointment({...input,minute:540});
    assert.equal(booked.estimated_fee,950);
    assert.equal(booked.status,'planned');
    assert.equal(booked.booking_source,'appointment');
    assert.equal((await appointment({...input,minute:540})).id,booked.id);
    await assert.rejects(appointment({...input,minute:541}), /識別碼/);
    await assert.rejects(appointment({...input,session:randomUUID(),minute:550}), /重疊/);
    await assert.rejects(studio({action:'slot',student:other,starts:monday,weekday:1,minute:540,duration:45}), /重疊/);
    await assert.rejects(studio({action:'cancel',student,session:booked.id}), /單堂預約/);
    const report = (await rows('select public.report_snapshot($1::date,$1::date) result',[monday]))[0].result;
    assert.ok(report.sessions.some(row => row.id===booked.id));
    assert.ok(!report.sessions.some(row => row.student===student && row.slot));
    const monthDraft = (await bill({action:'draft',student,month:laterMonth})).invoice;
    assert.equal((await bill({action:'list'})).items.filter(item => item.invoice===monthDraft && item.kind==='tuition').length,0);
    const calendar = await studio({action:'calendar',from:monday,to:monday});
    assert.ok(calendar.sessions.some(row => row.id===booked.id));
    assert.ok(!calendar.sessions.some(row => row.slot && row.student===student));
    const move = {action:'reschedule',session:booked.id,day:mondayAfter,minute:540,duration:45,note:'改期',version:1};
    const moved = await appointment(move);
    assert.equal(moved.id,booked.id);
    assert.equal(moved.original_day,monday);
    assert.equal(moved.booking_version,2);
    assert.equal((await appointment(move)).booking_version,2);
    await assert.rejects(appointment({...move,minute:555}), /已異動/);
    await assert.rejects(appointment({action:'cancel',session:booked.id,version:1}), /已異動/);
    const cancelled = await appointment({action:'cancel',session:booked.id,version:2});
    assert.equal(cancelled.status,'cancelled');
    assert.equal((await appointment({action:'cancel',session:booked.id,version:2})).booking_version,3);
    const restoredSlot = await appointment({...input,session:randomUUID(),day:mondayAfter,minute:540});
    const history = await studio({action:'calendar',from:mondayAfter,to:mondayAfter});
    assert.ok(history.sessions.some(row => row.id===restoredSlot.id));
    assert.deepEqual(history.events.filter(event => event.session===booked.id).map(event=>event.action).sort(),
      ['appointment_book','appointment_cancel','appointment_reschedule']);
    assert.ok(history.events.filter(event => event.session===booked.id).every(event => event.actor===admin));

    const fixed = calendar.sessions.find(row => row.student===other && row.slot);
    const tuesday = await date(monday,1);
    await studio({action:'move',student:other,session:fixed.id,day:tuesday,minute:780});
    await assert.rejects(appointment({...input,session:randomUUID(),day:tuesday,minute:790}), /重疊/);
    await studio({action:'leave',student:other,session:fixed.id,needsMakeup:true});
    await studio({action:'makeup',student:other,session:fixed.id,day:tuesday,minute:840});
    await assert.rejects(appointment({...input,session:randomUUID(),day:tuesday,minute:845}), /重疊/);

    await db.exec('reset role');
    await db.query(`insert into public.student_billing_policies
      (owner,student,effective_from,schedule_mode,billing_mode,actor)
      values($1,$2,$3,'appointment','per_lesson',$1)`,[admin,student,initial.today]);
    await actAs(admin);
    const todayBooking = await appointment({...input,session:randomUUID(),day:initial.today,minute:0});
    const quote = await rpc('single_billing_action',{action:'quote',student,session:todayBooking.id,day:initial.today});
    const sign = {action:'lesson',student,session:todayBooking.id,id:randomUUID(),day:initial.today,
      actualFee:quote.amount,feeToken:quote.token,feeConfirmed:true,
      teacher:'data:image/png;base64,iVBORw0KGgoAAAA=',learner:'data:image/png;base64,iVBORw0KGgoAAAA='};
    await assert.rejects(studio({...sign,bookingVersion:0}), /預約已異動/);
    await studio({...sign,bookingVersion:1});
    await studio({...sign,bookingVersion:1});
    await assert.rejects(appointment({action:'cancel',session:todayBooking.id,version:1}), /待上課/);
    const single = payload => rpc('single_billing_action',{student,...payload});
    const issued = (await single({action:'list'})).receivables;
    assert.equal(issued.length,1);
    const first = issued[0];
    assert.equal(first.amount,800);
    assert.equal(first.lesson_id,sign.id);
    const quoteBeforeChange = await single({action:'quote',day:initial.today});
    await policy({action:'save_rate',effective_from:initial.today,amount:900,expected_rate:null});
    const secondQuote = await single({action:'quote',day:initial.today});
    const immediate = {...sign,action:'oneoff_lesson',session:undefined,bookingVersion:undefined,id:randomUUID(),
      minute:60,duration:45};
    await assert.rejects(studio({...immediate,actualFee:quoteBeforeChange.amount,feeToken:quoteBeforeChange.token}), /費率已變更/);
    assert.deepEqual(await rows('select id from public.class_sessions where id=$1',[immediate.id]),[]);
    await studio({...immediate,actualFee:secondQuote.amount,feeToken:secondQuote.token});
    await studio({...immediate,actualFee:secondQuote.amount,feeToken:secondQuote.token});
    const second = (await single({action:'list'})).receivables.find(item=>item.lesson_id===immediate.id);
    assert.equal(second.amount,900);
    const material = randomUUID();
    await bill({action:'material',id:material,student,name:'教材',purchased:initial.today,quantity:1,unit_price:350});
    assert.ok((await single({action:'list'})).materials.some(row=>row.id===material));
    const materialIssue = await single({action:'issue_material',id:material});
    assert.deepEqual(await single({action:'issue_material',id:material}),materialIssue);
    await assert.rejects(bill({action:'cancel_material',id:material,student,reason:'測試'}), /單堂帳款/);
    const currentMonth=initial.today.slice(0,7)+'-01';
    const currentDraft=(await bill({action:'draft',student,month:currentMonth})).invoice;
    assert.ok(!(await bill({action:'list'})).items.some(item=>item.invoice===currentDraft &&
      (item.material===material||item.source_session===todayBooking.id||item.source_session===immediate.id)));
    const payment = {action:'collect',request_id:randomUUID(),payment_day:initial.today,method:'cash',amount:1350,
      allocations:{[first.id]:800,[second.id]:200,[materialIssue.id]:350}};
    await assert.rejects(single({...payment,amount:1349}), /等於實際收款/);
    assert.equal((await single({action:'list'})).transactions.length,0);
    const receipt = await single(payment);
    assert.deepEqual(await single(payment),receipt);
    await assert.rejects(single({...payment,notes:'異動請求'}), /識別碼已使用/);
    await assert.rejects(single({...payment,request_id:randomUUID()}), /未收餘額/);
    const paid = await single({action:'list'});
    assert.equal(paid.transactions.length,1);
    assert.equal(paid.transactions[0].allocations.length,3);
    assert.equal(paid.receivables.find(item=>item.id===second.id).paid,200);
    assert.deepEqual((await bill({action:'list'})).single_materials[material],{amount:350,paid:350,state:'active'});
    const mixedSnapshot=(await rows('select public.report_snapshot($1::date,$1::date) result',[initial.today]))[0].result;
    assert.equal(mixedSnapshot.single_transactions[0].allocations.length,3);
    assert.equal(mixedSnapshot.single_transactions[0].id,receipt.id);
    assert.ok(mixedSnapshot.lessons.some(row=>row.id===sign.id&&row.billing_mode==='per_lesson'&&row.schedule_source==='appointment'));
    assert.ok(!JSON.stringify(mixedSnapshot).includes('iVBORw0KGgo'));
    await studio({action:'void',student,id:sign.id,reason:'測試更正'});
    const reopened = (await rows('select status,booking_version from public.class_sessions where id=$1',[todayBooking.id]))[0];
    assert.deepEqual(reopened,{status:'planned',booking_version:2});
    assert.equal((await single({action:'list'})).receivables.find(item=>item.id===first.id).state,'correction');
    await assert.rejects(single({action:'void_receivable',id:first.id,reason:'取消原課費'}), /先沖銷/);
    const replacement={...sign,id:randomUUID(),bookingVersion:2,actualFee:secondQuote.amount,feeToken:secondQuote.token};
    await assert.rejects(studio(replacement), /來源已列帳/);
    assert.deepEqual(await rows('select id from public.lessons where id=$1',[replacement.id]),[]);
    const reversal = {action:'reverse',id:receipt.id,request_id:randomUUID(),payment_day:initial.today,reason:'整筆沖銷重新登記'};
    const reversed = await single(reversal);
    assert.deepEqual(await single(reversal),reversed);
    await assert.rejects(single({...reversal,request_id:randomUUID()}), /已沖銷/);
    const corrected = await single({action:'list'});
    assert.equal(corrected.transactions.find(row=>row.id===reversed.id).amount,-1350);
    assert.ok(corrected.receivables.every(row=>row.paid===0));
    await single({action:'void_receivable',id:first.id,reason:'取消原課費'});
    await studio(replacement);
    assert.equal((await single({action:'list'})).receivables.find(row=>row.lesson_id===replacement.id).amount,900);
    assert.ok(!(JSON.stringify(await single({action:'list'}))).includes('iVBORw0KGgo'));

    await db.exec('reset role');
    await assert.rejects(db.query(`insert into public.billing_items
      (invoice,owner,kind,label,amount,source_session,snapshot,posted)
      values($1,$2,'tuition','重複測試',900,$3,'{}',true)`,[currentDraft,admin,todayBooking.id]), /來源已列帳/);
    await actAs(admin);

    // A makeup keeps the root lesson's billing mode after a switch back
    // to monthly, while using the rate applicable on the makeup date.
    await studio({action:'student',name:'跨模式補課學生',fee:750});
    const fixedStudent=(await rows("select id from public.students where name='跨模式補課學生'"))[0].id;
    const yesterday=await date(initial.today,-1);
    const previousWeekday=(await rows('select extract(isodow from $1::date)::int n',[yesterday]))[0].n;
    await studio({action:'slot',student:fixedStudent,starts:yesterday,ends:yesterday,weekday:previousWeekday,minute:960,duration:45});
    await db.exec('reset role');
    await db.query(`insert into public.student_billing_policies
      (owner,student,effective_from,schedule_mode,billing_mode,actor)
      values($1,$2,$3,'fixed','per_lesson',$1),($1,$2,$4,'fixed','monthly',$1)`,[admin,fixedStudent,yesterday,initial.today]);
    await db.query(`insert into public.student_per_lesson_rates(owner,student,effective_from,amount,actor)
      values($1,$2,$3,750,$1),($1,$2,$4,850,$1)`,[admin,fixedStudent,yesterday,initial.today]);
    await actAs(admin);
    const root=(await studio({action:'calendar',from:yesterday,to:yesterday})).sessions.find(row=>row.student===fixedStudent);
    await studio({action:'leave',student:fixedStudent,session:root.id,needsMakeup:true});
    await studio({action:'makeup',student:fixedStudent,session:root.id,day:initial.today,minute:960});
    const makeup=(await studio({action:'calendar',from:initial.today,to:initial.today})).sessions.find(row=>row.original===root.id);
    const fixedBilling=payload=>rpc('single_billing_action',{student:fixedStudent,...payload});
    assert.deepEqual((await fixedBilling({action:'list'})).receivables,[]);
    const makeupQuote=await fixedBilling({action:'quote',session:makeup.id,day:initial.today});
    assert.equal(makeupQuote.amount,850);
    await studio({...sign,id:randomUUID(),student:fixedStudent,session:makeup.id,actualFee:makeupQuote.amount,feeToken:makeupQuote.token});
    const [makeupReceivable]= (await fixedBilling({action:'list'})).receivables;
    assert.equal(makeupReceivable.billing_session,root.id);
    assert.equal(makeupReceivable.source_session,makeup.id);
    const afterSnapshot=(await rows('select public.report_snapshot($1::date,$1::date) result',[initial.today]))[0].result;
    assert.equal(afterSnapshot.single_transactions.find(row=>row.id===reversed.id).reverses,receipt.id);
    assert.ok(afterSnapshot.single_receivables.find(row=>row.id===first.id).audit.some(event=>event.action==='attendance_void'));
    assert.ok(afterSnapshot.sessions.some(row=>row.id===makeup.id&&row.billing_mode==='per_lesson'&&row.billing_session===root.id));
  });
  await assert.rejects(db.query('update public.student_billing_policies set notes=$1', ['direct']), /permission denied/);
  await studio({action:'archive', student, active:false});
  await assert.rejects(policy({...change, effective_from:returnMonth}), /封存學生/);
  assert.equal((await policy({action:'list'})).policies.length, 3);

  await actAs(outsider);
  assert.deepEqual(await rows('select id from public.student_billing_policies'), []);
  assert.deepEqual(await rows('select id from public.student_per_lesson_rates'), []);
  await assert.rejects(policy({action:'list'}), /沒有工作室權限/);
  await assert.rejects(rpc('appointment_action',{action:'options',day:laterMonth}), /沒有工作室權限/);
  await assert.rejects(rpc('single_billing_action',{action:'list',student}), /沒有工作室權限/);
  assert.deepEqual(await rows('select id from public.single_receivables'),[]);
  await db.exec('reset role; set role anon');
  await assert.rejects(policy({action:'list'}), /permission denied/);
  await assert.rejects(rpc('appointment_action',{action:'options',day:laterMonth}), /permission denied/);
  await assert.rejects(rpc('single_billing_action',{action:'list',student}), /permission denied/);
});
