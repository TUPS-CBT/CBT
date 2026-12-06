
-- TUPS CBT multi-school foundation.
-- This migration is additive to the empty CBT schema; it does not touch
-- the separate submit-website-application function or website data.

create table public.schools (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 2 and 160),
  code text not null,
  status text not null default 'active' check (status in ('active','suspended','pending')),
  contact_email text,
  contact_phone text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint schools_code_format check (code = upper(trim(code)) and code ~ '^[A-Z0-9][A-Z0-9_-]{2,19}$'),
  constraint schools_code_key unique (code)
);
create trigger schools_set_updated_at before update on public.schools
for each row execute function public.set_updated_at();

alter table public.user_profiles add column school_id uuid references public.schools(id) on delete restrict;
alter table public.user_profiles drop constraint if exists user_profiles_staff_code_key;
create unique index user_profiles_school_staff_code_uidx on public.user_profiles (school_id, upper(staff_code))
  where school_id is not null and staff_code is not null;
create unique index user_profiles_platform_staff_code_uidx on public.user_profiles (upper(staff_code))
  where school_id is null and staff_code is not null;
alter table public.user_profiles add constraint user_profiles_school_assignment_check
  check ((role = 'super_admin' and school_id is null) or (role <> 'super_admin' and school_id is not null));

alter table public.classes add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.students add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.examinations add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.questions add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.exam_sessions add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.answers add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.exam_retake_authorizations add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.forms_submission_queue add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.activity_logs add column school_id uuid references public.schools(id) on delete restrict;
alter table public.app_settings add column school_id uuid not null references public.schools(id) on delete restrict;
alter table public.exam_access_settings add column school_id uuid not null references public.schools(id) on delete restrict;

alter table public.classes add constraint classes_id_school_unique unique (id, school_id);
create unique index classes_school_name_uidx on public.classes (school_id, lower(name));
alter table public.students add constraint students_id_school_unique unique (id, school_id);
alter table public.students add constraint students_class_school_fkey
  foreign key (class_id, school_id) references public.classes(id, school_id) on delete restrict;
create unique index students_school_admission_uidx on public.students (school_id, upper(admission_number));

alter table public.examinations add constraint examinations_id_school_unique unique (id, school_id);
alter table public.examinations add constraint examinations_class_school_fkey
  foreign key (class_id, school_id) references public.classes(id, school_id) on delete restrict;
create index examinations_school_created_idx on public.examinations (school_id, created_at desc);

alter table public.questions add constraint questions_id_school_unique unique (id, school_id);
alter table public.questions add constraint questions_exam_school_fkey
  foreign key (exam_id, school_id) references public.examinations(id, school_id) on delete cascade;
create index questions_school_exam_idx on public.questions (school_id, exam_id);

alter table public.exam_sessions add constraint exam_sessions_id_school_unique unique (id, school_id);
alter table public.exam_sessions add constraint exam_sessions_exam_school_fkey
  foreign key (exam_id, school_id) references public.examinations(id, school_id) on delete restrict;
alter table public.exam_sessions add constraint exam_sessions_student_school_fkey
  foreign key (student_id, school_id) references public.students(id, school_id) on delete restrict;
create index exam_sessions_school_exam_idx on public.exam_sessions (school_id, exam_id);
create index exam_sessions_school_student_idx on public.exam_sessions (school_id, student_id);

alter table public.answers add constraint answers_session_school_fkey
  foreign key (session_id, school_id) references public.exam_sessions(id, school_id) on delete cascade;
alter table public.answers add constraint answers_question_school_fkey
  foreign key (question_id, school_id) references public.questions(id, school_id) on delete restrict;

alter table public.exam_retake_authorizations add constraint retake_exam_school_fkey
  foreign key (exam_id, school_id) references public.examinations(id, school_id) on delete cascade;
alter table public.exam_retake_authorizations add constraint retake_student_school_fkey
  foreign key (student_id, school_id) references public.students(id, school_id) on delete cascade;
alter table public.exam_retake_authorizations add constraint retake_session_school_fkey
  foreign key (consumed_session_id, school_id) references public.exam_sessions(id, school_id) on delete restrict;

alter table public.forms_submission_queue add constraint forms_queue_session_school_fkey
  foreign key (session_id, school_id) references public.exam_sessions(id, school_id) on delete restrict;
create index forms_queue_school_status_idx on public.forms_submission_queue (school_id, status, next_retry_at);

alter table public.app_settings drop constraint app_settings_pkey;
alter table public.app_settings add constraint app_settings_pkey primary key (school_id, key);
alter table public.exam_access_settings drop constraint exam_access_settings_pkey;
alter table public.exam_access_settings drop constraint exam_access_settings_id_check;
alter table public.exam_access_settings add constraint exam_access_settings_pkey primary key (school_id);
alter table public.exam_access_settings add constraint exam_access_settings_id_check check (id = 1);

create index activity_logs_school_created_idx on public.activity_logs (school_id, created_at desc);
create index user_profiles_school_role_idx on public.user_profiles (school_id, role, active);
alter table public.schools enable row level security;
