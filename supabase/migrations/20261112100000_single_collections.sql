begin;

alter table public.student_billing_policies add unique (id,owner,student);
alter table public.lessons add unique (id,owner,student,session);
alter table public.student_material_purchases add unique (id,owner,student);

create table public.single_receivables (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null,
  student uuid not null,
  policy_id uuid not null,
  lesson_id uuid,
  material_id uuid,
  source_session uuid,
  -- Root of the makeup chain, shared with the monthly tuition line.
  billing_session uuid,
  recognition_day date not null,
  amount bigint not null check (amount >= 0),
  state text not null default 'active' check (state in ('active','correction','void')),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  issued_at timestamptz not null default now(),
  actor uuid not null references auth.users(id),
  unique (id,owner,student),
  foreign key (policy_id,owner,student) references public.student_billing_policies(id,owner,student),
  foreign key (lesson_id,owner,student,source_session) references public.lessons(id,owner,student,session),
  foreign key (billing_session,owner,student) references public.class_sessions(id,owner,student),
  foreign key (material_id,owner,student) references public.student_material_purchases(id,owner,student),
  check (
    (lesson_id is not null and source_session is not null and billing_session is not null and material_id is null)
    or (lesson_id is null and source_session is null and billing_session is null and material_id is not null)
  )
);
create unique index single_lesson_once on public.single_receivables(lesson_id)
  where state <> 'void' and lesson_id is not null;
create index single_receivables_lookup
  on public.single_receivables(owner,student,recognition_day,id);
create index single_receivables_session
  on public.single_receivables(source_session) where state <> 'void' and source_session is not null;

create table studio_private.billing_source_claims (
  owner uuid not null,
  source_type text not null check (source_type in ('session','material')),
  source_id uuid not null,
  monthly_item uuid references public.billing_items(id),
  receivable uuid references public.single_receivables(id),
  primary key (owner,source_type,source_id),
  check (num_nonnulls(monthly_item,receivable) = 1)
);

-- Existing posted lines already use the original/root session. Audit this
-- invariant and the owner/student pairing before relying on existing claims.
lock table public.billing_items in share row exclusive mode;
do $$
begin
  if exists (
    select 1 from public.billing_items i
    join public.billing_invoices v on v.id=i.invoice
    left join public.class_sessions s on s.id=i.source_session
    left join public.student_material_purchases m on m.id=i.material
    where i.posted and (v.state <> 'issued' or i.owner <> v.owner
      or (i.source_session is not null and
        (s.original is not null or s.owner <> i.owner or s.student <> v.student))
      or (i.material is not null and
        (m.owner <> i.owner or m.student <> v.student or m.cancelled)))
  ) then
    raise exception 'Posted source requires reconciliation';
  end if;
end $$;

insert into studio_private.billing_source_claims(owner,source_type,source_id,monthly_item)
select owner,case when material is null then 'session' else 'material' end,
       coalesce(material,source_session),id
from public.billing_items
where posted and coalesce(material,source_session) is not null;

create function studio_private.sync_v15_source_claim() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  monthly boolean := tg_table_name = 'billing_items';
  old_claim boolean := false;
  new_claim boolean := false;
  source uuid;
  kind text;
begin
  if monthly then
    if tg_op <> 'INSERT' then
      old_claim := old.posted and coalesce(old.source_session,old.material) is not null;
    end if;
    if tg_op <> 'DELETE' then
      source := coalesce(new.source_session,new.material);
      kind := case when new.material is null then 'session' else 'material' end;
      new_claim := new.posted and source is not null;
      if new_claim and not exists (
        select 1 from public.billing_invoices v
        left join public.class_sessions s on s.id=new.source_session
        left join public.student_material_purchases m on m.id=new.material
        where v.id=new.invoice and v.owner=new.owner and (
          (kind='session' and s.owner=v.owner and s.student=v.student and s.original is null)
          or (kind='material' and m.owner=v.owner and m.student=v.student and not m.cancelled))
      ) then raise exception '月繳列帳來源與學生不符'; end if;
    end if;
  else
    if tg_op <> 'INSERT' then old_claim := old.state <> 'void'; end if;
    if tg_op <> 'DELETE' then
      source := coalesce(new.billing_session,new.material_id);
      kind := case when new.material_id is null then 'session' else 'material' end;
      new_claim := new.state <> 'void';
    end if;
  end if;

  if old_claim then
    delete from studio_private.billing_source_claims
    where owner=old.owner
      and ((monthly and monthly_item=old.id) or (not monthly and receivable=old.id));
  end if;
  if new_claim then
    insert into studio_private.billing_source_claims(owner,source_type,source_id,monthly_item,receivable)
    values (new.owner,kind,source,case when monthly then new.id end,
            case when not monthly then new.id end)
    on conflict (owner,source_type,source_id) do nothing;
    if not found then raise exception '課程或教材來源已列帳，請先完成原帳務更正'; end if;
  end if;
  return null;
end $$;

create unique index claims_monthly_item on studio_private.billing_source_claims(monthly_item)
  where monthly_item is not null;
create unique index claims_receivable on studio_private.billing_source_claims(receivable)
  where receivable is not null;
create trigger v15_monthly_source_claim
  after insert or update on public.billing_items
  for each row execute function studio_private.sync_v15_source_claim();
create trigger v15_single_source_claim
  after insert or update on public.single_receivables
  for each row execute function studio_private.sync_v15_source_claim();

create table public.collection_transactions (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null,
  student uuid not null,
  request_id uuid not null,
  request_payload jsonb not null,
  amount bigint not null,
  method text not null check (method in ('cash','transfer')),
  payment_day date not null,
  notes text not null default '' check (length(notes) <= 500),
  reverses uuid unique,
  reversal_reason text check (length(btrim(reversal_reason)) between 1 and 500),
  actor uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  unique (id,owner,student),
  unique (owner,request_id),
  foreign key (student,owner) references public.students(id,owner),
  foreign key (reverses,owner,student) references public.collection_transactions(id,owner,student),
  check (reverses is distinct from id),
  check ((reverses is null and amount > 0 and reversal_reason is null)
      or (reverses is not null and amount < 0 and reversal_reason is not null))
);
create index collection_transactions_day on public.collection_transactions(owner,payment_day,id);

create table public.collection_allocations (
  transaction_id uuid not null,
  receivable_id uuid not null,
  owner uuid not null,
  student uuid not null,
  amount bigint not null check (amount <> 0),
  created_at timestamptz not null default now(),
  primary key (transaction_id,receivable_id),
  foreign key (transaction_id,owner,student) references public.collection_transactions(id,owner,student),
  foreign key (receivable_id,owner,student) references public.single_receivables(id,owner,student)
);
create index collection_allocations_receivable on public.collection_allocations(receivable_id);

create table public.single_billing_audit (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null,
  student uuid not null,
  entity uuid not null,
  action text not null,
  before_data jsonb,
  after_data jsonb,
  reason text,
  actor uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  foreign key (student,owner) references public.students(id,owner)
);
create index single_billing_audit_lookup on public.single_billing_audit(owner,student,created_at,id);

-- All writers must take the same owner advisory transaction lock before
-- reading balances, then lock affected receivables in UUID order.
create function studio_private.check_v15_collection() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  transaction_key uuid;
  tx public.collection_transactions%rowtype;
  original public.collection_transactions%rowtype;
begin
  if tg_table_name = 'collection_transactions' then transaction_key := new.id;
  else transaction_key := new.transaction_id;
  end if;
  select * into strict tx from public.collection_transactions where id=transaction_key;
  if (select coalesce(sum(amount),0) from public.collection_allocations
      where transaction_id=tx.id) <> tx.amount
    or exists (
      select 1 from public.collection_allocations a
      where a.transaction_id=tx.id and sign(a.amount) <> sign(tx.amount)
    ) then
    raise exception 'Collection allocations do not match the transaction';
  end if;
  if tx.reverses is not null then
    select * into strict original from public.collection_transactions where id=tx.reverses;
    if original.reverses is not null or original.amount::numeric <> -tx.amount::numeric
       or original.method <> tx.method or exists (
      select 1 from
        (select receivable_id,amount from public.collection_allocations where transaction_id=tx.id) a
        full join
        (select receivable_id,amount from public.collection_allocations where transaction_id=original.id) b
        using (receivable_id)
      where a.amount::numeric is distinct from -b.amount::numeric
    ) then
      raise exception 'Reversal does not mirror original allocations';
    end if;
  end if;
  if exists (
    select 1 from public.collection_allocations a
    join public.single_receivables r on r.id=a.receivable_id
    cross join lateral (
      select sum(x.amount) paid from public.collection_allocations x where x.receivable_id=r.id
    ) net
    where a.transaction_id=tx.id and
      (net.paid < 0 or net.paid > r.amount or (r.state='void' and net.paid<>0))
  ) then
    raise exception 'Collection exceeds the receivable balance';
  end if;
  return null;
end $$;

create constraint trigger v15_transaction_balance
  after insert on public.collection_transactions deferrable initially deferred
  for each row execute function studio_private.check_v15_collection();
create constraint trigger v15_allocation_balance
  after insert on public.collection_allocations deferrable initially deferred
  for each row execute function studio_private.check_v15_collection();

alter table studio_private.billing_source_claims enable row level security;
revoke all on studio_private.billing_source_claims from public,anon,authenticated;
revoke all on function studio_private.sync_v15_source_claim() from public,anon,authenticated;
revoke all on function studio_private.check_v15_collection() from public,anon,authenticated;

do $$
declare t text;
begin
  foreach t in array array[
    'single_receivables','collection_transactions',
    'collection_allocations','single_billing_audit'
  ] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated',t);
    execute format('grant select on public.%I to authenticated',t);
    execute format('create policy studio_read on public.%I for select to authenticated using (owner=(select public.studio_owner()))',t);
  end loop;
end $$;

-- Phase 3 RPC and signing integration.

create function studio_private.per_lesson_policy(workspace uuid, student_id uuid, applies_on date)
returns uuid language sql stable set search_path='' as $$
  select case when p.billing_mode='per_lesson' then p.id end
  from public.student_billing_policies p
  where p.owner=workspace and p.student=student_id and p.effective_from<=applies_on
  order by p.effective_from desc limit 1;
$$;

create function studio_private.single_lesson_quote(workspace uuid, student_id uuid, lesson_day date, session_id uuid)
returns jsonb language plpgsql stable set search_path='' as $$
declare
  policy_day date := lesson_day;
  root_id uuid;
  root_booking_source text;
  policy_id uuid;
  rate public.student_per_lesson_rates%rowtype;
  policy_mode text;
  current_fee integer;
begin
  select fee into strict current_fee from public.students where id=student_id and owner=workspace;
  if session_id is not null then
    with recursive chain as (
      select c.* from public.class_sessions c where c.id=session_id and c.owner=workspace
        and c.student=student_id and c.day=lesson_day
      union all
      select parent.* from public.class_sessions parent join chain child on parent.id=child.original
    )
    select id,original_day,booking_source into root_id,policy_day,root_booking_source
      from chain where original is null;
    if not found then raise exception '排課已異動，請重新整理'; end if;
  end if;
  policy_id:=studio_private.per_lesson_policy(workspace,student_id,policy_day);
  if root_booking_source='appointment' then
    -- The booking path previously verified eligibility. Honor an existing
    -- booking even if a later policy now covers its original date.
    select id into policy_id from public.student_billing_policies
    where owner=workspace and student=student_id and effective_from<=policy_day
      and schedule_mode='appointment' and billing_mode='per_lesson'
    order by effective_from desc limit 1;
    if policy_id is null then raise exception '找不到原預約的單堂政策'; end if;
  end if;
  if policy_id is null then return jsonb_build_object('per_lesson',false); end if;

  select schedule_mode into policy_mode from public.student_billing_policies where id=policy_id;
  select * into rate from public.student_per_lesson_rates
    where owner=workspace and student=student_id and effective_from<=lesson_day
    order by effective_from desc,created_at desc,id desc limit 1;
  current_fee:=coalesce(rate.amount,current_fee);
  return jsonb_build_object('per_lesson',true,'policy_id',policy_id,'rate_id',rate.id,
    'billing_session',root_id,'schedule_mode',policy_mode,'amount',current_fee,
    'token',policy_id::text||':'||coalesce(rate.id::text,'legacy')||':'||current_fee::text);
end $$;

-- An INSERT made by either scheduled or immediate signing creates the
-- receivable in the same database transaction as the attendance record.
create function studio_private.single_attendance_accounting() returns trigger
language plpgsql set search_path='' as $$
declare
  quote jsonb;
  r public.single_receivables%rowtype;
  prior public.single_receivables%rowtype;
begin
  if tg_op='INSERT' then
    quote:=studio_private.single_lesson_quote(new.owner,new.student,new.day,new.session);
    if quote->'per_lesson' is distinct from 'true'::jsonb then return null; end if;
    if new.session is null then raise exception '單堂課程請使用單堂簽到，並填寫上課時間'; end if;
    if new.fee is distinct from (quote->>'amount')::integer then raise exception '費率已變更，請重新確認'; end if;
    insert into public.single_receivables(owner,student,policy_id,lesson_id,source_session,
      billing_session,recognition_day,amount,snapshot,actor)
    values(new.owner,new.student,(quote->>'policy_id')::uuid,new.id,new.session,
      (quote->>'billing_session')::uuid,new.day,new.fee,
      (quote-'token')||jsonb_build_object('day',new.day),auth.uid()) returning * into r;
    insert into public.single_billing_audit(owner,student,entity,action,after_data,actor)
    values(r.owner,r.student,r.id,'issue_lesson',to_jsonb(r),auth.uid());
  elsif old.voided is null and new.voided is not null then
    select * into prior from public.single_receivables
    where owner=new.owner and lesson_id=new.id and state='active' for update;
    if not found then return null; end if;
    update public.single_receivables set state='correction' where id=prior.id returning * into r;
    insert into public.single_billing_audit(owner,student,entity,action,before_data,after_data,reason,actor)
    values(r.owner,r.student,r.id,'attendance_void',to_jsonb(prior),to_jsonb(r),new.reason,auth.uid());
  end if;
  return null;
end $$;
create trigger single_attendance_accounting
  after insert or update of voided on public.lessons
  for each row execute function studio_private.single_attendance_accounting();

create function studio_private.single_billing_action(b jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  u uuid:=public.studio_owner();
  actor_id uuid:=auth.uid();
  op text:=b->>'action';
  sid uuid;
  request_key uuid;
  r public.single_receivables%rowtype;
  prior public.single_receivables%rowtype;
  m public.student_material_purchases%rowtype;
  tx public.collection_transactions%rowtype;
  original public.collection_transactions%rowtype;
  allocations jsonb;
  payload jsonb;
  policy_id uuid;
  total bigint;
  paid numeric;
  method text;
  payment_day date;
  reason text;
  item record;
  local_day date:=(now() at time zone 'Asia/Taipei')::date;
begin
  if u is null or actor_id is null then raise exception '此帳號已停用或沒有工作室權限' using errcode='42501'; end if;
  if jsonb_typeof(b) is distinct from 'object' or octet_length(b::text)>32768
    or op is null or op not in ('quote','list','issue_material','collect','reverse','void_receivable') then
    raise exception '單堂帳務要求格式錯誤';
  end if;
  sid:=(b->>'student')::uuid;
  if sid is null or not exists(select 1 from public.students where id=sid and owner=u) then
    raise exception '找不到學生' using errcode='42501';
  end if;
  if op='quote' then
    return studio_private.single_lesson_quote(u,sid,(b->>'day')::date,(b->>'session')::uuid);
  end if;
  if op='list' then
    return jsonb_build_object(
      'receivables',coalesce((select jsonb_agg(to_jsonb(r0)||jsonb_build_object(
        'paid',coalesce((select sum(a.amount) from public.collection_allocations a where a.receivable_id=r0.id),0))
        order by r0.recognition_day,r0.id) from public.single_receivables r0 where r0.owner=u and r0.student=sid),'[]'::jsonb),
      'materials',coalesce((select jsonb_agg(jsonb_build_object('id',m0.id,'name',m0.name,
        'amount',m0.quantity::bigint*m0.unit_price,'purchased',m0.purchased) order by m0.purchased,m0.id)
        from public.student_material_purchases m0
        where m0.owner=u and m0.student=sid and not m0.cancelled
        and studio_private.per_lesson_policy(u,sid,m0.purchased) is not null
        and not exists(select 1 from studio_private.billing_source_claims c
          where c.owner=u and c.source_type='material' and c.source_id=m0.id)),'[]'::jsonb),
      'transactions',coalesce((select jsonb_agg((to_jsonb(t)-'request_payload')||
        jsonb_build_object('allocations',(select jsonb_agg(a order by a.receivable_id)
          from public.collection_allocations a where a.transaction_id=t.id)) order by t.payment_day desc,t.created_at desc)
        from public.collection_transactions t where t.owner=u and t.student=sid),'[]'::jsonb),
      'audit',coalesce((select jsonb_agg(jsonb_build_object('entity',a.entity,'action',a.action,
        'reason',a.reason,'created_at',a.created_at,'actor',a.actor) order by a.created_at desc)
        from public.single_billing_audit a where a.owner=u and a.student=sid),'[]'::jsonb)
    );
  end if;

  perform pg_advisory_xact_lock(hashtextextended(u::text,0));
  reason:=btrim(coalesce(b->>'reason',''));
  if op='issue_material' then
    select * into m from public.student_material_purchases where id=(b->>'id')::uuid
      and owner=u and student=sid for update;
    if not found or m.cancelled then raise exception '找不到可列帳教材'; end if;
    select * into r from public.single_receivables where owner=u and student=sid and material_id=m.id and state<>'void';
    if found then return jsonb_build_object('id',r.id); end if;
    policy_id:=studio_private.per_lesson_policy(u,sid,m.purchased);
    if policy_id is null then raise exception '教材購入日適用月繳學費袋'; end if;
    insert into public.single_receivables(owner,student,policy_id,material_id,recognition_day,amount,snapshot,actor)
    values(u,sid,policy_id,m.id,m.purchased,m.quantity::bigint*m.unit_price,
      jsonb_build_object('name',m.name,'quantity',m.quantity,'unit_price',m.unit_price),actor_id)
    returning * into r;
    insert into public.single_billing_audit(owner,student,entity,action,after_data,actor)
    values(u,sid,r.id,'issue_material',to_jsonb(r),actor_id);
    return jsonb_build_object('id',r.id);
  end if;
  if op='void_receivable' then
    if length(reason) not between 1 and 500 then raise exception '請填寫作廢原因'; end if;
    select * into prior from public.single_receivables
      where id=(b->>'id')::uuid and owner=u and student=sid for update;
    if not found then raise exception '找不到應收'; end if;
    if prior.state='void' then return jsonb_build_object('id',prior.id); end if;
    if prior.lesson_id is not null and prior.state<>'correction' then raise exception '請先作廢原簽到'; end if;
    if (select coalesce(sum(a.amount),0) from public.collection_allocations a where a.receivable_id=prior.id)<>0 then
      raise exception '請先沖銷相關收款';
    end if;
    update public.single_receivables set state='void' where id=prior.id returning * into r;
    insert into public.single_billing_audit(owner,student,entity,action,before_data,after_data,reason,actor)
    values(u,sid,r.id,op,to_jsonb(prior),to_jsonb(r),reason,actor_id);
    return jsonb_build_object('id',r.id);
  end if;

  request_key:=(b->>'request_id')::uuid;
  if request_key is null then raise exception '缺少交易識別碼'; end if;
  payload:=b-'request_id';
  select * into tx from public.collection_transactions t where t.owner=u and t.request_id=request_key;
  if found then
    if tx.student<>sid or tx.request_payload<>payload then raise exception '交易識別碼已使用，請重新開始'; end if;
    return jsonb_build_object('id',tx.id);
  end if;
  payment_day:=(b->>'payment_day')::date;
  if payment_day is null or not isfinite(payment_day) or payment_day>local_day then raise exception '請填寫有效收款日期'; end if;
  if op='reverse' then
    if length(reason) not between 1 and 500 then raise exception '請填寫沖銷原因'; end if;
    select * into original from public.collection_transactions
      where id=(b->>'id')::uuid and owner=u and student=sid and reverses is null for update;
    if not found then raise exception '找不到原始收款'; end if;
    if payment_day<original.payment_day then raise exception '沖銷日期不可早於原收款'; end if;
    if exists(select 1 from public.collection_transactions where reverses=original.id) then
      raise exception '原收款已沖銷';
    end if;
    perform 1 from public.single_receivables rr
      join public.collection_allocations a on a.receivable_id=rr.id
      where a.transaction_id=original.id order by rr.id for update of rr;
    insert into public.collection_transactions(owner,student,request_id,request_payload,amount,method,
      payment_day,reverses,reversal_reason,actor)
    values(u,sid,request_key,payload,-original.amount,original.method,payment_day,original.id,reason,actor_id)
    returning * into tx;
    insert into public.collection_allocations(transaction_id,receivable_id,owner,student,amount)
    select tx.id,a.receivable_id,u,sid,-a.amount from public.collection_allocations a where a.transaction_id=original.id;
  else
    allocations:=b->'allocations';
    method:=b->>'method';
    total:=(b->>'amount')::bigint;
    if total is null or total<=0 or method is null or method not in ('cash','transfer')
       or jsonb_typeof(allocations) is distinct from 'object' or allocations='{}'::jsonb then
      raise exception '請填寫收款金額、方式及分配';
    end if;
    for item in select key::uuid id,value::text::bigint amount from jsonb_each(allocations) order by 1 loop
      select * into r from public.single_receivables
        where id=item.id and owner=u and student=sid and state='active' for update;
      if not found then raise exception '包含不可收款的項目，請重新整理'; end if;
      select coalesce(sum(a.amount),0) into paid from public.collection_allocations a where a.receivable_id=r.id;
      if item.amount is null or item.amount<=0 or item.amount>r.amount-paid then
        raise exception '分配金額須大於零且不可超過未收餘額';
      end if;
    end loop;
    if total<>(select sum(value::text::bigint) from jsonb_each(allocations)) then
      raise exception '分配金額合計須等於實際收款';
    end if;
    insert into public.collection_transactions(owner,student,request_id,request_payload,amount,method,payment_day,notes,actor)
    values(u,sid,request_key,payload,total,method,payment_day,coalesce(b->>'notes',''),actor_id)
    returning * into tx;
    insert into public.collection_allocations(transaction_id,receivable_id,owner,student,amount)
    select tx.id,key::uuid,u,sid,value::text::bigint from jsonb_each(allocations);
  end if;
  insert into public.single_billing_audit(owner,student,entity,action,after_data,reason,actor)
  values(u,sid,tx.id,op,(to_jsonb(tx)-'request_payload')||jsonb_build_object('allocations',
    (select jsonb_agg(a order by a.receivable_id) from public.collection_allocations a where a.transaction_id=tx.id)),
    nullif(reason,''),actor_id);
  return jsonb_build_object('id',tx.id);
end $$;

create function public.single_billing_action(b jsonb) returns jsonb
language sql security invoker set search_path='' as $$
  select studio_private.single_billing_action(b);
$$;
revoke all on function studio_private.per_lesson_policy(uuid,uuid,date),
  studio_private.single_lesson_quote(uuid,uuid,date,uuid),
  studio_private.single_attendance_accounting(),studio_private.single_billing_action(jsonb),
  public.single_billing_action(jsonb) from public,anon,authenticated;
grant execute on function studio_private.single_billing_action(jsonb),public.single_billing_action(jsonb) to authenticated;

do $patch$
declare
  definition text;
  anchor text;
begin
  definition:=pg_get_functiondef('studio_private.scheduled_action(jsonb)'::regprocedure);
  anchor:=$a$ vf int;vwd int;result jsonb;$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected schedule declarations'; end if;
  definition:=replace(definition,anchor,' quote jsonb;'||anchor);
  anchor:=$a$jsonb_agg(to_jsonb(x) order by x.day,x.minute) from public.class_sessions x where x.owner=u and x.day between vdate and vto$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected calendar session selection'; end if;
  definition:=replace(definition,anchor,$a$jsonb_agg(to_jsonb(x)||jsonb_build_object('single_receivable_id',
    (select sr.id from public.single_receivables sr where sr.source_session=x.id and sr.state<>'void'
      and sr.owner=u order by sr.issued_at desc,sr.id desc limit 1)) order by x.day,x.minute)
    from public.class_sessions x where x.owner=u and x.day between vdate and vto$a$);
  anchor:=$a$   if b->'feeConfirmed' is distinct from 'true'::jsonb then raise exception '請確認實際學費';end if;$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected signing fee confirmation'; end if;
  execute replace(definition,anchor,anchor||$a$
   quote:=studio_private.single_lesson_quote(u,sid,vdate,c.id);
   if quote->'per_lesson'='true'::jsonb and
      (b->>'feeToken' is distinct from quote->>'token' or vf is distinct from (quote->>'amount')::integer) then
    raise exception '單堂費率已變更，請重新開啟簽到並確認金額';
   end if;$a$);

  definition:=pg_get_functiondef('studio_private.pre_billing_action(jsonb)'::regprocedure);
  anchor:=$a$'actualFee',oneoff_session.estimated_fee$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected immediate signing handler'; end if;
  execute replace(definition,anchor,$a$'actualFee',case
    when studio_private.per_lesson_policy(u,s.id,lesson_day) is not null then (b->>'actualFee')::integer
    else oneoff_session.estimated_fee end$a$);

  definition:=pg_get_functiondef('studio_private.billing_prepare(uuid,uuid)'::regprocedure);
  anchor:=$a$and c.booking_source is null$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected monthly tuition selection'; end if;
  definition:=replace(definition,anchor,anchor||
    ' and studio_private.per_lesson_policy(c.owner,c.student,c.original_day) is null');
  anchor:=$a$from public.student_material_purchases m where m.owner=u and m.student=s.id and not m.cancelled$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected monthly material selection'; end if;
  execute replace(definition,anchor,anchor||
    ' and studio_private.per_lesson_policy(m.owner,m.student,m.purchased) is null');

  definition:=pg_get_functiondef('studio_private.billing_v1_action(jsonb)'::regprocedure);
  anchor:=$a$if not found then raise exception '找不到教材';end if;$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected material cancellation handler'; end if;
  execute replace(definition,anchor,anchor||$a$
  if exists(select 1 from studio_private.billing_source_claims c
    where c.owner=u and c.source_type='material' and c.source_id=m.id and c.receivable is not null) then
   raise exception '教材已列入單堂帳款，請先完成帳務更正';
  end if;$a$);

  definition:=pg_get_functiondef('studio_private.billing_action(jsonb)'::regprocedure);
  anchor:=$a$return studio_private.billing_before_item_controls(b)||jsonb_build_object('exclusions'$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected billing list handler'; end if;
  execute replace(definition,anchor,$a$return jsonb_build_object('single_materials',coalesce((
    select jsonb_object_agg(sr.material_id,jsonb_build_object('state',sr.state,'amount',sr.amount,'paid',
      coalesce((select sum(a.amount) from public.collection_allocations a where a.receivable_id=sr.id),0)))
    from public.single_receivables sr where sr.owner=u and sr.material_id is not null and sr.state<>'void'
   ),'{}'::jsonb))||studio_private.billing_before_item_controls(b)||jsonb_build_object('exclusions'$a$);
end $patch$;

commit;
