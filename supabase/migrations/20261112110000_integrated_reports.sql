begin;

create index single_receivables_report_session on public.single_receivables(source_session,issued_at desc,id desc)
  where source_session is not null;
create index single_receivables_lesson_history on public.single_receivables(lesson_id) where lesson_id is not null;
create index single_billing_audit_report_entity on public.single_billing_audit(owner,student,entity,created_at,id);

-- Preserve the legacy zero-fee repair for monthly signatures. A confirmed
-- zero in the dated single-lesson policy is already a valid fee snapshot.
do $patch$
declare
  definition text:=pg_get_functiondef('studio_private.scheduled_action(jsonb)'::regprocedure);
  anchor text:='if vf=0 and c.estimated_fee=0 and c.original is null and s.fee>0';
begin
  if strpos(definition,anchor)=0 then raise exception 'Unexpected legacy fee guard'; end if;
  execute replace(definition,anchor,
    $a$if quote->'per_lesson' is distinct from 'true'::jsonb and vf=0 and c.estimated_fee=0 and c.original is null and s.fee>0$a$);
end $patch$;

create or replace view public.lesson_records with (security_invoker=true) as
select l.id,l.student,l.owner,l.day,l.created,l.reason,l.voided,l.session,l.fee as original_fee,
  case when legacy.resolve then rate.amount else l.fee end as fee,
  case when legacy.resolve then 'signing_rate' else 'signed_snapshot' end as fee_source
from public.lessons l
left join public.class_sessions c on c.id=l.session and c.owner=l.owner and c.student=l.student
left join public.weekly_slots w on w.id=c.slot and w.owner=l.owner and w.student=l.student
left join lateral (
  select f.amount,f.changed from public.fee_changes f
  where f.student=l.student and f.owner=l.owner and f.changed<=l.created
  order by f.changed desc,f.id desc limit 1
) rate on true
cross join lateral (
  select l.fee=0 and c.estimated_fee=0 and c.original is null and w.estimated_fee=0
    and rate.amount>0 and exists(select 1 from public.fee_changes z
      where z.student=l.student and z.owner=l.owner and z.amount=0 and z.changed<rate.changed)
    and not exists(select 1 from public.single_receivables sr where sr.owner=l.owner and sr.lesson_id=l.id)
    as resolve
) legacy;

-- Read one MVCC snapshot. Table grants and studio RLS apply to every source.
create or replace function public.report_snapshot(date_from date, date_to date) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare
  workspace uuid:=public.studio_owner();
  result jsonb;
begin
  if workspace is null then
    raise exception '此帳號已停用或沒有工作室權限' using errcode='42501';
  end if;
  if date_from is null or date_to is null or date_to<date_from or date_to-date_from>3660 then
    raise exception '請指定有效期間（最多十年）';
  end if;

  with recursive sessions as (
    select c.id::text,c.student,c.slot,c.original_day,c.day,c.status,c.original,c.needs_makeup,
      c.booking_source,c.id as session_id,
      case when c.original is not null then 'makeup'
        when c.booking_source='appointment' then 'appointment'
        when c.slot is null then 'oneoff'
        when c.day<>c.original_day or c.minute<>w.minute or c.duration<>w.duration then 'moved'
        else 'fixed' end as schedule_source
    from public.class_sessions c left join public.weekly_slots w on w.id=c.slot
    where c.owner=workspace and c.day between date_from and date_to
    union all
    select w.id::text||':'||d::date::text,w.student,w.id,d::date,d::date,'planned',null::uuid,false,
      null::text,null::uuid,'fixed'
    from public.weekly_slots w join public.students s on s.id=w.student and s.active=1
    cross join generate_series(date_from::timestamp,date_to::timestamp,interval '1 day') d
    where w.owner=workspace and d::date>=w.starts and (w.ends is null or d::date<=w.ends)
      and extract(isodow from d)=w.weekday
      and studio_private.next_fixed_day(w.owner,w.student,d::date)=d::date
      and not exists(select 1 from public.class_sessions c where c.slot=w.id and c.original_day=d::date)
  ), ancestors as (
    select c.id as report_id,c.id as root_id,c.original,c.original_day from sessions c
    union all
    select a.report_id,p.id::text,p.original,p.original_day
    from ancestors a join public.class_sessions p on p.id=a.original and p.owner=workspace
  ), classified as (
    select c.*,a.root_id as billing_session,
      case when c.booking_source='appointment' or sr.id is not null then 'per_lesson'
        else coalesce(p.billing_mode,'monthly') end as billing_mode
    from sessions c join ancestors a on a.report_id=c.id and a.original is null
    left join lateral (
      select r.id from public.single_receivables r
      where r.owner=workspace and r.source_session=c.session_id
      order by r.issued_at desc,r.id desc limit 1
    ) sr on true
    left join lateral (
      select bp.billing_mode from public.student_billing_policies bp
      where bp.owner=workspace and bp.student=c.student and bp.effective_from<=a.original_day
      order by bp.effective_from desc limit 1
    ) p on true
  )
  select jsonb_build_object(
    'generated_at',now(),
    'has_single',exists(select 1 from public.student_billing_policies p where p.owner=workspace and p.billing_mode='per_lesson'),
    'invoices',coalesce((select jsonb_agg(v order by v.month,v.id) from public.billing_invoices v where v.owner=workspace),'[]'::jsonb),
    'items',coalesce((select jsonb_agg(i) from public.billing_items i where i.owner=workspace),'[]'::jsonb),
    'payments',coalesce((select jsonb_agg(p order by p.day,p.created,p.id) from public.billing_payments p where p.owner=workspace),'[]'::jsonb),
    'adjustments',coalesce((select jsonb_agg(a) from public.billing_adjustments a where a.owner=workspace),'[]'::jsonb),
    'materials',coalesce((select jsonb_agg(to_jsonb(m)||jsonb_build_object(
      'billing_mode',coalesce(p.billing_mode,'monthly')) order by m.purchased,m.id)
      from public.student_material_purchases m
      left join lateral (
        select bp.billing_mode from public.student_billing_policies bp
        where bp.owner=workspace and bp.student=m.student and bp.effective_from<=m.purchased
        order by bp.effective_from desc limit 1
      ) p on true where m.owner=workspace),'[]'::jsonb),
    'students',coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'active',s.active))
      from public.students s where s.owner=workspace),'[]'::jsonb),
    'lessons',coalesce((select jsonb_agg(jsonb_build_object('id',l.id,'student',l.student,'day',l.day,
      'fee',case when c.billing_mode='per_lesson' then l.original_fee else l.fee end,
      'session',l.session,'voided',l.voided,'billing_mode',
      coalesce(c.billing_mode,'monthly'),'schedule_source',coalesce(c.schedule_source,'legacy'),
      'billing_session',c.billing_session) order by l.day,l.id)
      from public.lesson_records l left join classified c on c.id=l.session::text
      where l.owner=workspace and l.day between date_from and date_to),'[]'::jsonb),
    'sessions',coalesce((select jsonb_agg(c order by c.day,c.id) from classified c),'[]'::jsonb),
    'pending',coalesce((select jsonb_agg(c.id) from public.class_sessions c
      where c.owner=workspace and c.status='leave' and c.needs_makeup
      and not exists(select 1 from public.class_sessions m where m.original=c.id and m.status<>'cancelled')),'[]'::jsonb),
    'single_receivables',coalesce((select jsonb_agg(jsonb_build_object(
      'id',r.id,'student',r.student,'lesson_id',r.lesson_id,'material_id',r.material_id,
      'recognition_day',r.recognition_day,'amount',r.amount,'state',r.state,
      'label',r.snapshot->>'name','schedule_mode',r.snapshot->>'schedule_mode',
      'audit',coalesce((select jsonb_agg(jsonb_build_object(
        'action',a.action,'reason',a.reason,'created_at',a.created_at) order by a.created_at,a.id)
        from public.single_billing_audit a where a.owner=workspace and a.student=r.student and a.entity=r.id),'[]'::jsonb)
      ) order by r.recognition_day,r.id) from public.single_receivables r where r.owner=workspace),'[]'::jsonb),
    'single_transactions',coalesce((select jsonb_agg(jsonb_build_object('id',t.id,'student',t.student,
      'amount',t.amount,'method',t.method,'day',t.payment_day,'notes',t.notes,'reverses',t.reverses,
      'reversal_reason',t.reversal_reason,'allocations',coalesce((select jsonb_agg(jsonb_build_object(
        'receivable_id',a.receivable_id,'amount',a.amount) order by a.receivable_id)
        from public.collection_allocations a where a.transaction_id=t.id),'[]'::jsonb)
      ) order by t.payment_day,t.created_at,t.id) from public.collection_transactions t where t.owner=workspace),'[]'::jsonb)
  ) into result;
  return result;
end $$;

commit;
