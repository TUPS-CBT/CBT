
create or replace function public.create_candidate_exam_session(
  p_exam_id uuid,
  p_student_id uuid,
  p_deadline_at timestamptz,
  p_question_order uuid[]
) returns public.exam_sessions
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_exam public.examinations%rowtype;
  v_student public.students%rowtype;
  v_session public.exam_sessions%rowtype;
  v_authorization_id uuid;
  v_attempt_count integer;
  v_next_attempt integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_student_id::text || ':' || p_exam_id::text, 0));

  select * into v_exam from public.examinations where id = p_exam_id;
  if not found then raise exception 'EXAM_NOT_FOUND'; end if;

  if v_exam.status::text <> 'active' or v_exam.accepts_new_candidates is not true then
    raise exception 'EXAM_NOT_ACCEPTING_CANDIDATES';
  end if;

  select * into v_student from public.students where id = p_student_id;
  if not found or v_student.active is not true then raise exception 'STUDENT_NOT_ACTIVE'; end if;

  if v_student.school_id <> v_exam.school_id then raise exception 'STUDENT_SCHOOL_MISMATCH'; end if;
  if v_student.class_id <> v_exam.class_id then raise exception 'STUDENT_CLASS_MISMATCH'; end if;

  select * into v_session
  from public.exam_sessions
  where exam_id = p_exam_id and student_id = p_student_id
    and school_id = v_exam.school_id and status::text = 'in_progress'
  order by attempt_number desc limit 1;
  if found then return v_session; end if;

  select count(*), coalesce(max(attempt_number),0)
  into v_attempt_count, v_next_attempt
  from public.exam_sessions
  where exam_id = p_exam_id and student_id = p_student_id and school_id = v_exam.school_id;
  v_next_attempt := v_next_attempt + 1;

  if v_attempt_count > 0 then
    select id into v_authorization_id
    from public.exam_retake_authorizations
    where exam_id = p_exam_id and student_id = p_student_id
      and school_id = v_exam.school_id and status = 'pending'
    for update;
    if v_authorization_id is null then raise exception 'RETAKE_NOT_AUTHORIZED'; end if;
  end if;

  insert into public.exam_sessions (
    school_id, exam_id, student_id, status, started_at, deadline_at,
    question_order, current_question_id, attempt_number, last_seen_at, created_at, updated_at
  )
  values (
    v_exam.school_id, p_exam_id, p_student_id, 'in_progress', now(), p_deadline_at,
    coalesce(p_question_order, '{}'::uuid[]), (p_question_order)[1], v_next_attempt, now(), now(), now()
  )
  returning * into v_session;

  if v_authorization_id is not null then
    update public.exam_retake_authorizations
    set status='consumed', consumed_at=now(), consumed_session_id=v_session.id, updated_at=now()
    where id=v_authorization_id and school_id=v_exam.school_id and status='pending';
    if not found then raise exception 'RETAKE_AUTHORIZATION_ALREADY_USED'; end if;
  end if;

  return v_session;
end;
$function$;

create or replace function public.queue_lb_is_google_form_submission()
returns trigger
language plpgsql
security definer
set search_path = public
as $function$
declare v_payload jsonb;
begin
  if old.status::text = new.status::text
     or new.status::text not in ('submitted','expired') then
    return new;
  end if;

  select jsonb_build_object(
    'formId', e.google_form_id,
    'schoolId', new.school_id,
    'idempotencyKey', new.id::text,
    'sessionId', new.id::text,
    'sessionStatus', new.status::text,
    'candidate', jsonb_build_object('fullName', s.full_name, 'admissionNo', s.admission_number),
    'answers', coalesce((
      select jsonb_agg(jsonb_build_object(
        'sourceItemId', q.source_item_id,
        'questionText', q.question_text,
        'options', q.options,
        'required', q.is_required,
        'selectedAnswer',
        case when a.selected_option_index is null then null
          else regexp_replace(btrim(q.options ->> a.selected_option_index), '[[:space:]]+',' ','g')
        end
      ) order by q.display_order)
      from public.questions q
      left join public.answers a
        on a.question_id=q.id and a.session_id=new.id and a.school_id=new.school_id
      where q.exam_id=new.exam_id and q.school_id=new.school_id
        and jsonb_typeof(q.options)='array' and jsonb_array_length(q.options)>1
    ), '[]'::jsonb)
  )
  into v_payload
  from public.examinations e
  join public.students s on s.id=new.student_id and s.school_id=new.school_id
  where e.id=new.exam_id and e.school_id=new.school_id;

  if v_payload is null then
    raise exception 'Could not build Google Forms payload for exam session %', new.id;
  end if;

  insert into public.forms_submission_queue(school_id,session_id,status,payload,created_at,updated_at)
  values(new.school_id,new.id,'pending',v_payload,now(),now())
  on conflict(session_id) do nothing;

  return new;
end;
$function$;

create or replace function public.save_google_form_questions(
  p_exam_id uuid,
  p_google_form_id text,
  p_questions jsonb,
  p_total_form_items integer,
  p_unsupported_question_count integer
) returns jsonb
language plpgsql
set search_path = public
as $function$
declare
  v_question jsonb;
  v_saved_count integer;
  v_deleted_count integer;
  v_total_marks numeric;
  v_exam_updated integer;
  v_school_id uuid;
begin
  if p_exam_id is null then raise exception 'Examination ID is required.'; end if;
  if coalesce(trim(p_google_form_id),'')='' then raise exception 'Google Form ID is required.'; end if;
  if jsonb_typeof(p_questions)<>'array' or jsonb_array_length(p_questions)<1 then
    raise exception 'At least one valid question is required.';
  end if;
  if p_total_form_items<0 or p_unsupported_question_count<0 then raise exception 'Invalid extraction statistics.'; end if;

  select school_id into v_school_id from public.examinations where id=p_exam_id;
  if v_school_id is null then raise exception 'The examination could not be found.'; end if;

  for v_question in select value from jsonb_array_elements(p_questions) loop
    if coalesce(trim(v_question->>'source_item_id'),'')='' then raise exception 'A question is missing its source item ID.'; end if;
    if coalesce(trim(v_question->>'question_text'),'')='' then raise exception 'A question is missing its question text.'; end if;
    if jsonb_typeof(v_question->'options')<>'array' or jsonb_array_length(v_question->'options')<1 then
      raise exception 'Every question must have at least one option.';
    end if;
    if coalesce(v_question->>'question_type','')<>'mcq_single' then raise exception 'Unsupported question type.'; end if;
    if coalesce((v_question->>'correct_option_index')::integer,-1)<0
       or (v_question->>'correct_option_index')::integer>=jsonb_array_length(v_question->'options') then
      raise exception 'A question has an invalid correct answer.';
    end if;
    if coalesce((v_question->>'marks')::numeric,-1)<0 then raise exception 'Question marks cannot be negative.'; end if;
    if jsonb_array_length(v_question->'options')=1 and (
      coalesce((v_question->>'marks')::numeric,-1)<>0
      or coalesce((v_question->>'is_required')::boolean,true)<>false
      or coalesce((v_question->>'correct_option_index')::integer,-1)<>0
    ) then
      raise exception 'Single-option theory MCQs must have zero marks, be optional, and use option index zero.';
    end if;
    if coalesce((v_question->>'display_order')::integer,0)<1 then raise exception 'Invalid question display order.'; end if;
    if nullif(trim(v_question->>'question_image_url'),'') is not null
       and v_question->>'question_image_url' !~ '^https://[^[:space:]]+$' then
      raise exception 'A question image URL is invalid.';
    end if;
  end loop;

  delete from public.questions q
  where q.exam_id=p_exam_id and q.school_id=v_school_id and q.source_type='google_forms'
    and not exists (
      select 1 from jsonb_array_elements(p_questions) incoming(item)
      where incoming.item->>'source_item_id'=q.source_item_id
    );
  get diagnostics v_deleted_count=row_count;

  insert into public.questions(
    school_id,exam_id,source_item_id,source_type,question_text,options,
    correct_option_index,marks,display_order,question_type,is_required,question_image_url
  )
  select
    v_school_id,p_exam_id,item->>'source_item_id','google_forms',item->>'question_text',
    item->'options',(item->>'correct_option_index')::integer,
    (item->>'marks')::numeric,(item->>'display_order')::integer,
    item->>'question_type',coalesce((item->>'is_required')::boolean,true),
    nullif(item->>'question_image_url','')
  from jsonb_array_elements(p_questions) incoming(item)
  on conflict (exam_id,source_type,source_item_id)
  where source_item_id is not null
  do update set
    question_text=excluded.question_text, options=excluded.options,
    correct_option_index=excluded.correct_option_index, marks=excluded.marks,
    display_order=excluded.display_order, question_type=excluded.question_type,
    is_required=excluded.is_required, question_image_url=excluded.question_image_url;

  v_saved_count:=jsonb_array_length(p_questions);
  select coalesce(sum((item->>'marks')::numeric),0) into v_total_marks
  from jsonb_array_elements(p_questions) incoming(item);

  update public.examinations
  set google_form_id=p_google_form_id,total_form_items=p_total_form_items,
      extracted_question_count=v_saved_count,unsupported_question_count=p_unsupported_question_count,
      total_marks=v_total_marks,extraction_checked_at=now(),updated_at=now()
  where id=p_exam_id and school_id=v_school_id;
  get diagnostics v_exam_updated=row_count;
  if v_exam_updated=0 then raise exception 'The examination could not be found.'; end if;

  return jsonb_build_object('success',true,'saved_count',v_saved_count,
    'removed_obsolete_count',v_deleted_count,'total_marks',v_total_marks,
    'total_form_items',p_total_form_items,'unsupported_question_count',p_unsupported_question_count);
end;
$function$;

create or replace function public.lbis_teacher_delete_unused_examination(p_exam_id uuid,p_teacher_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $function$
declare
  v_title text;
  v_attempt_count bigint;
  v_school_id uuid;
begin
  select school_id into v_school_id
  from public.user_profiles
  where id=p_teacher_id and active=true and school_id is not null;

  if v_school_id is null then
    return jsonb_build_object('success',false,'code','NOT_AUTHORIZED','message','An active school staff account is required.');
  end if;

  select e.title into v_title
  from public.examinations e
  where e.id=p_exam_id and e.school_id=v_school_id and e.created_by=p_teacher_id
  for update;

  if not found then
    return jsonb_build_object('success',false,'code','NOT_FOUND','message','Examination not found or it does not belong to your school and teacher account.');
  end if;

  select count(*) into v_attempt_count
  from public.exam_sessions s where s.exam_id=p_exam_id and s.school_id=v_school_id;

  if v_attempt_count>0 then
    return jsonb_build_object('success',false,'code','HAS_ATTEMPTS','message','This examination has candidate sessions or attempt history and cannot be deleted. Student attempts and results have been preserved.');
  end if;

  delete from public.examinations e
  where e.id=p_exam_id and e.school_id=v_school_id and e.created_by=p_teacher_id;

  return jsonb_build_object('success',true,'title',v_title);
exception when foreign_key_violation then
  raise exception 'This examination has dependent records that prevent safe deletion. No records were deleted.';
end;
$function$;
