
create or replace function public.validate_exam_session_question_school()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $function$
declare
  v_exam_class_id uuid;
  v_student_class_id uuid;
begin
  select class_id into v_exam_class_id
  from public.examinations
  where id = new.exam_id and school_id = new.school_id;

  select class_id into v_student_class_id
  from public.students
  where id = new.student_id and school_id = new.school_id;

  if v_exam_class_id is null or v_student_class_id is null or v_exam_class_id <> v_student_class_id then
    raise exception 'EXAM_SESSION_SCHOOL_OR_CLASS_MISMATCH';
  end if;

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

create or replace function public.validate_answer_exam_school()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $function$
declare
  v_session_exam_id uuid;
  v_question_exam_id uuid;
begin
  select exam_id into v_session_exam_id
  from public.exam_sessions
  where id = new.session_id and school_id = new.school_id;

  select exam_id into v_question_exam_id
  from public.questions
  where id = new.question_id and school_id = new.school_id;

  if v_session_exam_id is null or v_question_exam_id is null or v_session_exam_id <> v_question_exam_id then
    raise exception 'ANSWER_EXAM_OR_SCHOOL_MISMATCH';
  end if;
  return new;
end;
$function$;

create trigger answers_validate_exam_school
before insert or update of school_id, session_id, question_id
on public.answers
for each row execute function public.validate_answer_exam_school();
