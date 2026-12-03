begin;

-- Each effective date starts a period ending before the next effective date.
-- No backfill is required for the implicit fixed/monthly default.
create table public.student_billing_policies (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null,
  student uuid not null,
  effective_from date not null check (isfinite(effective_from)),
  schedule_mode text not null check (schedule_mode in ('fixed', 'appointment')),
  billing_mode text not null check (billing_mode in ('monthly', 'per_lesson')),
  default_duration integer check (default_duration between 1 and 1440),
  notes text not null default '' check (length(notes) <= 4000),
  actor uuid not null references auth.users(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (student, owner) references public.students(id, owner),
  unique (owner, student, effective_from),
  check (schedule_mode <> 'appointment' or billing_mode = 'per_lesson')
);

-- Dated per-lesson rates coexist with legacy fee_changes, whose readers
-- interpret changed as an immediate rate change.
create table public.student_per_lesson_rates (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null,
  student uuid not null,
  effective_from date not null check (isfinite(effective_from)),
  amount integer not null check (amount between 0 and 1000000),
  actor uuid not null references auth.users(id),
  created_at timestamptz not null default clock_timestamp(),
  foreign key (student, owner) references public.students(id, owner)
);
create index student_per_lesson_rate_lookup
  on public.student_per_lesson_rates(owner, student, effective_from desc, created_at desc, id desc);

alter table public.student_billing_policies enable row level security;
alter table public.student_per_lesson_rates enable row level security;
revoke all on public.student_billing_policies, public.student_per_lesson_rates from public, anon, authenticated;
grant select on public.student_billing_policies, public.student_per_lesson_rates to authenticated;
create policy studio_read on public.student_billing_policies for select to authenticated
  using (owner = (select public.studio_owner()));
create policy studio_read on public.student_per_lesson_rates for select to authenticated
  using (owner = (select public.studio_owner()));

create function studio_private.student_policy_action(b jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  workspace uuid := public.studio_owner();
  actor_id uuid := auth.uid();
  action_name text := b->>'action';
  student_row public.students%rowtype;
  latest public.student_billing_policies%rowtype;
  applicable public.student_billing_policies%rowtype;
  saved_policy public.student_billing_policies%rowtype;
  saved_rate public.student_per_lesson_rates%rowtype;
  previous_rate public.student_per_lesson_rates%rowtype;
  local_day date := (now() at time zone 'Asia/Taipei')::date;
  effective_day date;
  next_month date := (date_trunc('month',local_day::timestamp) + interval '1 month')::date;
  requested_schedule text;
  requested_billing text;
begin
  if workspace is null or actor_id is null then
    raise exception '此帳號已停用或沒有工作室權限' using errcode='42501';
  end if;
  if jsonb_typeof(b) is distinct from 'object' or octet_length(b::text) > 24576
     or action_name is null or action_name not in ('list', 'save_policy', 'save_rate') then
    raise exception '課程與收費設定要求格式錯誤';
  end if;

  if action_name <> 'list' then
    -- Serialize with studio_action and billing_action, including invoice issuance.
    perform pg_advisory_xact_lock(hashtextextended(workspace::text, 0));
  end if;
  select * into student_row from public.students
  where owner=workspace and id=(b->>'student')::uuid;
  if not found then raise exception '找不到學生' using errcode='42501'; end if;

  if action_name = 'list' then
    return jsonb_build_object(
      'today', local_day, 'next_month', next_month,
      'latest_issued_month', (select max(i.month) from public.billing_invoices i
        where i.owner=workspace and i.student=student_row.id and i.state='issued'),
      'policies', coalesce((select jsonb_agg(to_jsonb(p) order by p.effective_from desc)
        from public.student_billing_policies p where p.owner=workspace and p.student=student_row.id),'[]'::jsonb),
      'rates', coalesce((select jsonb_agg(to_jsonb(r) order by r.effective_from desc, r.created_at desc, r.id desc)
        from public.student_per_lesson_rates r where r.owner=workspace and r.student=student_row.id),'[]'::jsonb)
    );
  end if;

  if student_row.active <> 1 then raise exception '封存學生只能查看歷史設定'; end if;
  effective_day := (b->>'effective_from')::date;
  if effective_day is null or not isfinite(effective_day) or effective_day < local_day then
    raise exception '生效日期須為今天或未來日期';
  end if;

  if action_name = 'save_policy' then
    select * into latest from public.student_billing_policies
    where owner=workspace and student=student_row.id order by effective_from desc limit 1;
    if latest.id is distinct from (b->>'expected_policy')::uuid then
      raise exception '設定已由其他操作更新，請重新載入';
    end if;
    if latest.id is not null and effective_day <= latest.effective_from then
      raise exception '新設定的生效日期須晚於最後一筆設定';
    end if;
    requested_schedule := b->>'schedule_mode';
    requested_billing := b->>'billing_mode';
    if requested_schedule is null or requested_billing is null
      or requested_schedule not in ('fixed','appointment')
      or requested_billing not in ('monthly','per_lesson')
      or (requested_schedule='appointment' and requested_billing<>'per_lesson') then
      raise exception '請選擇有效的排課及收費組合';
    end if;

    if requested_billing <> coalesce(latest.billing_mode,'monthly') then
      if effective_day < next_month or extract(day from effective_day) <> 1 then
        raise exception '切換收費方式須從未來月份的首日生效';
      end if;
      if exists (
        select 1 from public.billing_invoices i where i.owner=workspace
        and i.student=student_row.id and i.state='issued' and i.month>=effective_day
      ) then raise exception '生效日期涉及已開立的學費袋，請先核對帳務'; end if;
      if exists (
        select 1 from public.billing_items i
        join public.class_sessions s on s.id=i.source_session
        where i.owner=workspace and s.student=student_row.id and i.posted
        and greatest(s.original_day,s.day)>=effective_day
      ) then raise exception '生效日期涉及已列帳的調課，請先核對帳務'; end if;
    end if;

    insert into public.student_billing_policies
      (owner,student,effective_from,schedule_mode,billing_mode,default_duration,notes,actor)
    values (workspace,student_row.id,effective_day,requested_schedule,requested_billing,
      (b->>'default_duration')::integer,coalesce(b->>'notes',''),actor_id)
    returning * into saved_policy;
    insert into public.billing_audit(owner,actor,action,entity,before_data,after_data)
    values(workspace,actor_id,'student_policy_set',saved_policy.id,
      case when latest.id is not null then to_jsonb(latest) end,to_jsonb(saved_policy));

    if requested_billing = 'per_lesson' and coalesce(latest.billing_mode,'monthly') = 'monthly' then
      insert into public.student_per_lesson_rates(owner,student,effective_from,amount,actor)
      values(workspace,student_row.id,effective_day,student_row.fee,actor_id)
      returning * into saved_rate;
      insert into public.billing_audit(owner,actor,action,entity,after_data)
      values(workspace,actor_id,'student_per_lesson_rate_set',saved_rate.id,to_jsonb(saved_rate));
    end if;
    return to_jsonb(saved_policy);
  end if;

  select * into applicable from public.student_billing_policies
  where owner=workspace and student=student_row.id and effective_from<=effective_day
  order by effective_from desc limit 1;
  if applicable.billing_mode is distinct from 'per_lesson' then
    raise exception '該生效日期沒有單堂收費政策';
  end if;
  select * into previous_rate from public.student_per_lesson_rates
  where owner=workspace and student=student_row.id and effective_from<=effective_day
  order by effective_from desc, created_at desc, id desc limit 1;
  if previous_rate.id is distinct from (b->>'expected_rate')::uuid then
    raise exception '費率已由其他操作更新，請重新載入';
  end if;
  insert into public.student_per_lesson_rates(owner,student,effective_from,amount,actor)
  values(workspace,student_row.id,effective_day,(b->>'amount')::integer,actor_id)
  returning * into saved_rate;
  insert into public.billing_audit(owner,actor,action,entity,before_data,after_data)
  values(workspace,actor_id,'student_per_lesson_rate_set',saved_rate.id,
    case when previous_rate.id is not null then to_jsonb(previous_rate) end,to_jsonb(saved_rate));
  return to_jsonb(saved_rate);
end $$;

create function public.student_policy_action(b jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select studio_private.student_policy_action(b);
$$;
revoke all on function studio_private.student_policy_action(jsonb) from public, anon, authenticated;
revoke all on function public.student_policy_action(jsonb) from public, anon, authenticated;
grant execute on function studio_private.student_policy_action(jsonb) to authenticated;
grant execute on function public.student_policy_action(jsonb) to authenticated;

commit;
