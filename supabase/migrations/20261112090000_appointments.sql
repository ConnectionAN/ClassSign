begin;

alter table public.class_sessions
  add column booking_source text check (booking_source = 'appointment'),
  add column booking_note text check (length(booking_note) <= 4000),
  add column booking_version integer,
  add constraint appointment_shape check (
    (booking_source is null and booking_note is null and booking_version is null)
    or (booking_source is not null and slot is null and original is null
        and booking_note is not null and booking_version is not null and booking_version > 0)
  );

create function studio_private.appointment_action(b jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  workspace uuid := public.studio_owner();
  actor_id uuid := auth.uid();
  operation text := b->>'action';
  target_day date := (b->>'day')::date;
  local_day date := (now() at time zone 'Asia/Taipei')::date;
  target_minute integer;
  target_duration integer;
  note text := coalesce(b->>'note','');
  student_id uuid := (b->>'student')::uuid;
  session_id uuid := (b->>'session')::uuid;
  expected_version integer := (b->>'version')::integer;
  student_row public.students%rowtype;
  policy_row public.student_billing_policies%rowtype;
  session_row public.class_sessions%rowtype;
  prior jsonb;
  saved jsonb;
  estimated integer;
begin
  if workspace is null or actor_id is null then
    raise exception '此帳號已停用或沒有工作室權限' using errcode='42501';
  end if;
  if jsonb_typeof(b) is distinct from 'object' or octet_length(b::text)>24576
     or operation is null or operation not in ('options','book','reschedule','cancel') then
    raise exception '預約要求格式錯誤';
  end if;
  if operation <> 'cancel' and (target_day is null or not isfinite(target_day) or target_day<local_day) then
    raise exception '預約日期須為今天或未來日期';
  end if;
  if operation = 'options' then
    return coalesce((
      select jsonb_agg(jsonb_build_object('id',s.id,'duration',coalesce(p.default_duration,60)) order by s.name,s.id)
      from public.students s
      join lateral (
        select schedule_mode,billing_mode,default_duration
        from public.student_billing_policies
        where owner=workspace and student=s.id and effective_from<=target_day
        order by effective_from desc limit 1
      ) p on p.schedule_mode='appointment' and p.billing_mode='per_lesson'
      where s.owner=workspace and s.active=1 and (student_id is null or s.id=student_id)
    ),'[]'::jsonb);
  end if;

  -- The existing slot, calendar, makeup, archive, and signing paths take
  -- this same transaction lock before they read or write the schedule.
  perform pg_advisory_xact_lock(hashtextextended(workspace::text,0));
  select * into student_row from public.students
    where owner=workspace and id=student_id for update;
  if not found then raise exception '找不到學生' using errcode='42501'; end if;
  if session_id is null then raise exception '缺少預約識別碼'; end if;

  if operation <> 'cancel' then
    target_minute := (b->>'minute')::integer;
    target_duration := (b->>'duration')::integer;
    if target_minute is null or target_minute not between 0 and 1439
       or target_duration is null or target_duration not between 1 and 1440
       or target_minute+target_duration>1440 or length(note)>4000 then
      raise exception '請確認上課時間、長度與備註';
    end if;
  end if;

  select * into session_row from public.class_sessions
  where id=session_id and owner=workspace and student=student_id and booking_source='appointment'
  for update;
  if operation='book' and session_row.id is not null then
    select after_data into saved from public.schedule_events
      where owner=workspace and session=session_id and action='appointment_book';
    if (saved->>'day')::date=target_day and (saved->>'minute')::integer=target_minute
       and (saved->>'duration')::integer=target_duration and saved->>'booking_note'=note then
      return to_jsonb(session_row);
    end if;
    raise exception '預約識別碼已使用，請重新開始';
  end if;
  if operation <> 'book' then
    if session_row.id is null then raise exception '找不到單堂預約' using errcode='42501'; end if;
    if operation='cancel' and session_row.status='cancelled' then return to_jsonb(session_row); end if;
    if operation='reschedule' and session_row.status='planned'
       and session_row.booking_version::bigint=expected_version::bigint+1
       and session_row.day=target_day and session_row.minute=target_minute
       and session_row.duration=target_duration and session_row.booking_note=note then
      return to_jsonb(session_row);
    end if;
    if session_row.status <> 'planned' then raise exception '只能變更待上課的預約'; end if;
    if session_row.booking_version is distinct from expected_version then
      raise exception '預約已異動，請重新整理課表';
    end if;
    prior := to_jsonb(session_row);
  end if;
  if student_row.active<>1 then raise exception '學生已封存'; end if;

  if operation <> 'cancel' then
    select * into policy_row from public.student_billing_policies
      where owner=workspace and student=student_id and effective_from<=target_day
      order by effective_from desc limit 1;
    if policy_row.schedule_mode is distinct from 'appointment' or policy_row.billing_mode is distinct from 'per_lesson' then
      raise exception '這個日期的學生設定須為每次預約及單堂課後結算';
    end if;
    perform studio_private.check_time(workspace,target_day,target_minute,target_duration,session_row.id);
    select amount into estimated from public.student_per_lesson_rates
      where owner=workspace and student=student_id and effective_from<=target_day
      order by effective_from desc,created_at desc,id desc limit 1;
  end if;

  if operation='book' then
    insert into public.class_sessions
      (id,owner,student,original_day,day,minute,duration,estimated_fee,booking_source,booking_note,booking_version)
    values (session_id,workspace,student_id,target_day,target_day,target_minute,target_duration,
      coalesce(estimated,student_row.fee),'appointment',note,1)
    returning to_jsonb(class_sessions.*) into saved;
  elsif operation='reschedule' then
    update public.class_sessions set day=target_day,minute=target_minute,duration=target_duration,
      booking_note=note,booking_version=booking_version+1,estimated_fee=coalesce(estimated,student_row.fee)
    where id=session_id returning to_jsonb(class_sessions.*) into saved;
  else
    update public.class_sessions set status='cancelled',booking_version=booking_version+1
    where id=session_id returning to_jsonb(class_sessions.*) into saved;
  end if;
  insert into public.schedule_events(owner,session,action,before_data,after_data,actor)
    values(workspace,session_id,'appointment_'||operation,prior,saved,actor_id);
  return saved;
end $$;

create function public.appointment_action(b jsonb) returns jsonb
language sql security invoker set search_path = '' as $$
  select studio_private.appointment_action(b);
$$;
revoke all on function studio_private.appointment_action(jsonb),public.appointment_action(jsonb) from public,anon,authenticated;
grant execute on function studio_private.appointment_action(jsonb),public.appointment_action(jsonb) to authenticated;

-- The next date on which an unmaterialized fixed occurrence may be expanded.
-- A NULL result means the student remains on appointment scheduling.
create function studio_private.next_fixed_day(workspace uuid, student_id uuid, candidate date)
returns date language sql stable security invoker set search_path = '' as $$
  select case when (
    select schedule_mode from public.student_billing_policies
    where owner=workspace and student=student_id and effective_from<=candidate
    order by effective_from desc limit 1
  ) = 'appointment' then (
    select min(effective_from) from public.student_billing_policies
    where owner=workspace and student=student_id and effective_from>candidate and schedule_mode='fixed'
  ) else candidate end;
$$;
revoke all on function studio_private.next_fixed_day(uuid,uuid,date) from public,anon,authenticated;
grant execute on function studio_private.next_fixed_day(uuid,uuid,date) to authenticated;

-- Extend the installed wrapper bodies at explicit anchors. Stop migration
-- if the expected baseline has changed instead of silently skipping a guard.
do $patch$
declare
  definition text;
  anchor text;
begin
  definition := pg_get_functiondef('studio_private.check_time(uuid,date,integer,integer,uuid)'::regprocedure);
  anchor := $a$and extract(isodow from d)=w.weekday$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected virtual conflict check'; end if;
  execute replace(definition,anchor,anchor || ' and studio_private.next_fixed_day(w.owner,w.student,d)=d');

  definition := pg_get_functiondef('studio_private.scheduled_action(jsonb)'::regprocedure);
  anchor := $a$and extract(isodow from d)=cw.weekday$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected calendar expansion'; end if;
  definition := replace(definition,anchor,anchor || ' and studio_private.next_fixed_day(cw.owner,cw.student,d::date)=d::date');
  anchor := $a$  if c.status='signed' then raise exception '不可變更已簽課程，請先作廢';end if;$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected schedule mutation handler'; end if;
  definition := replace(definition,anchor,
    $a$  if c.booking_source='appointment' then raise exception '請使用單堂預約的改期或取消操作';end if;
$a$ || anchor);
  anchor := $a$   if b->'feeConfirmed' is distinct from 'true'::jsonb then raise exception '請確認實際學費';end if;$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected scheduled signing handler'; end if;
  definition := replace(definition,anchor,
    $a$   if c.booking_source='appointment' and c.booking_version is distinct from (b->>'bookingVersion')::integer then
    raise exception '預約已異動，請重新整理後簽到';
   end if;
$a$ || anchor);
  -- Voiding reopens the session. Invalidate any form opened before the signing.
  anchor := $a$update public.class_sessions set status='planned' where id=l.session;$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected signing void handler'; end if;
  execute replace(definition,anchor,
    $a$update public.class_sessions set status='planned',booking_version=booking_version+1 where id=l.session;$a$);

  definition := replace(pg_get_functiondef('studio_private.pre_billing_action(jsonb)'::regprocedure),E'\r\n',E'\n');
  anchor := $a$case when c.original is not null then 'makeup'$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected student schedule handler'; end if;
  definition := replace(definition,anchor,anchor || E'\n    when c.booking_source=\'appointment\' then \'appointment\'');
  anchor := $a$effective date;vm int;$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected student schedule declarations'; end if;
  definition := replace(definition,anchor,'fixed_day date; ' || anchor);
  anchor := $a$   while (w.ends is null or candidate<=w.ends) and exists(select 1 from public.class_sessions c where c.slot=w.id and c.original_day=candidate) loop
    candidate:=candidate+7;
   end loop;
   if (w.ends is null or candidate<=w.ends) and$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected next fixed occurrence calculation'; end if;
  execute replace(definition,anchor,$a$   while candidate is not null and (w.ends is null or candidate<=w.ends) loop
    fixed_day:=studio_private.next_fixed_day(w.owner,w.student,candidate);
    if fixed_day is null then
     candidate:=null;
    elsif fixed_day>candidate then
     candidate:=fixed_day+((w.weekday-extract(isodow from fixed_day)::int+7)%7);
    elsif exists(select 1 from public.class_sessions c where c.slot=w.id and c.original_day=candidate) then
     candidate:=candidate+7;
    else
     exit;
    end if;
   end loop;
   if candidate is not null and (w.ends is null or candidate<=w.ends) and$a$);

  definition := pg_get_functiondef('public.report_snapshot(date,date)'::regprocedure);
  anchor := $a$and extract(isodow from d)=w.weekday$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected report virtual expansion'; end if;
  execute replace(definition,anchor,anchor || ' and studio_private.next_fixed_day(w.owner,w.student,d::date)=d::date');

  definition := pg_get_functiondef('studio_private.billing_prepare(uuid,uuid)'::regprocedure);
  anchor := $a$from public.class_sessions c where c.owner=u and c.student=s.id and c.original is null$a$;
  if strpos(definition,anchor)=0 then raise exception 'Unexpected monthly tuition handler'; end if;
  execute replace(definition,anchor,anchor || ' and c.booking_source is null');
end $patch$;

commit;
