
create or replace function public.validate_exam_session_question_school()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $function$
begin
  if exists (
    select 1
    from unnest(coalesce(new.question_order, '{}'::uuid[])) as ordered(question_id)
    left join public.questions q
      on q.id = ordered.question_id
     and q.exam_id = new.exam_id
     and q.school_id = new.school_id
    where q.id is null
  ) then
    raise exception 'QUESTION_ORDER_SCHOOL_MISMATCH';
  end if;
  return new;
end;
$function$;

create trigger exam_sessions_validate_question_school
before insert or update of school_id, exam_id, question_order
on public.exam_sessions
for each row execute function public.validate_exam_session_question_school();
