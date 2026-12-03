begin;

-- Authorized studio_action detail remains the reader for signature images.
-- The invoker views and ordinary table reads only need attendance metadata.
revoke select on public.lessons from public,anon,authenticated;
revoke select (teacher,learner) on public.lessons from public,anon,authenticated;
grant select (id,student,owner,day,fee,created,reason,voided,session)
  on public.lessons to authenticated;

commit;
