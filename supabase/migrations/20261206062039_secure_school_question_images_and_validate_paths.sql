
update storage.buckets set public = false where id = 'question-images';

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
  v_image_path text;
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

    v_image_path := nullif(trim(v_question->>'question_image_url'),'');
    if v_image_path is not null and v_image_path !~ ('^' || v_school_id::text || '/' || p_exam_id::text || '/[A-Za-z0-9_-]+\.(jpg|png|gif|webp)$') then
      raise exception 'A question image must be stored in this school and examination folder.';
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
