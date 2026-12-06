
alter table public.user_profiles
  add constraint user_profiles_id_school_unique unique (id, school_id);

alter table public.exam_sessions
  add constraint exam_sessions_current_question_school_fkey
  foreign key (current_question_id, school_id)
  references public.questions(id, school_id)
  on delete restrict;

alter table public.examinations
  add constraint examinations_creator_school_fkey
  foreign key (created_by, school_id)
  references public.user_profiles(id, school_id)
  on delete restrict;

create index answers_school_session_idx on public.answers (school_id, session_id);
create index answers_school_question_idx on public.answers (school_id, question_id);
create index exam_retake_school_exam_student_idx
  on public.exam_retake_authorizations (school_id, exam_id, student_id, status);
create index schools_status_created_idx on public.schools (status, created_at desc);
