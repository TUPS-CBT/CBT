
begin;

do $$ begin
  create type public.exam_status as enum ('draft','ready','active','completed','cancelled');
exception when duplicate_object then null; end $$;
do $$ begin
  create type public.forms_submission_status as enum ('pending','processing','submitted','failed');
exception when duplicate_object then null; end $$;
do $$ begin
  create type public.session_status as enum ('in_progress','submitted','expired');
exception when duplicate_object then null; end $$;
do $$ begin
  create type public.staff_role as enum ('teacher','admin','super_admin');
exception when duplicate_object then null; end $$;

create table public.classes (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  level text,
  sort_order integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.user_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null,
  staff_code text unique,
  role public.staff_role not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  admin_level text not null default 'none',
  constraint user_profiles_admin_level_check check (admin_level in ('none','admin','super_admin'))
);

create table public.students (
  id uuid primary key default gen_random_uuid(),
  admission_number text not null,
  full_name text not null,
  class_id uuid references public.classes(id) on delete restrict,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.examinations (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  subject text not null,
  class_id uuid not null references public.classes(id) on delete restrict,
  created_by uuid references auth.users(id) on delete set null,
  google_form_id text,
  status public.exam_status not null default 'ready',
  accepts_new_candidates boolean not null default false,
  duration_minutes integer not null check (duration_minutes >= 0),
  starts_at timestamptz,
  ends_at timestamptz,
  total_form_items integer not null default 0,
  extracted_question_count integer not null default 0,
  unsupported_question_count integer not null default 0,
  total_marks numeric not null default 0,
  extraction_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  results_released boolean not null default false
);

create table public.questions (
  id uuid primary key default gen_random_uuid(),
  exam_id uuid not null references public.examinations(id) on delete cascade,
  source_item_id text,
  question_text text not null,
  options jsonb not null,
  correct_option_index integer not null,
  marks numeric not null default 1,
  display_order integer not null default 0,
  question_type text not null default 'mcq_single',
  is_required boolean not null default true,
  created_at timestamptz not null default now(),
  source_type text not null default 'manual',
  question_image_url text,
  constraint questions_options_check check (jsonb_typeof(options) = 'array'),
  constraint questions_options_check1 check (jsonb_array_length(options) >= 1),
  constraint questions_check check (correct_option_index >= 0 and correct_option_index < jsonb_array_length(options)),
  constraint questions_marks_check check (marks >= 0),
  constraint questions_question_type_check check (question_type = 'mcq_single'),
  constraint questions_source_type_check check (source_type in ('manual','google_forms'))
);

create table public.exam_sessions (
  id uuid primary key default gen_random_uuid(),
  exam_id uuid not null references public.examinations(id) on delete restrict,
  student_id uuid not null references public.students(id) on delete restrict,
  status public.session_status not null default 'in_progress',
  started_at timestamptz not null default now(),
  deadline_at timestamptz,
  submitted_at timestamptz,
  question_order uuid[] not null default '{}'::uuid[],
  current_question_id uuid references public.questions(id) on delete set null,
  last_seen_at timestamptz,
  answered_count integer not null default 0,
  score numeric,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  attempt_number integer not null default 1,
  constraint exam_sessions_attempt_number_positive check (attempt_number >= 1)
);

create table public.answers (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.exam_sessions(id) on delete cascade,
  question_id uuid not null references public.questions(id) on delete restrict,
  selected_option_index integer not null check (selected_option_index >= 0),
  is_correct boolean,
  marks_awarded numeric,
  saved_at timestamptz not null default now(),
  constraint one_answer_per_question_session unique (session_id,question_id)
);

create table public.exam_retake_authorizations (
  id uuid primary key default gen_random_uuid(),
  exam_id uuid not null references public.examinations(id) on delete cascade,
  student_id uuid not null references public.students(id) on delete cascade,
  authorized_by uuid not null references auth.users(id) on delete restrict,
  reason text not null,
  status text not null default 'pending',
  authorized_at timestamptz not null default now(),
  consumed_at timestamptz,
  consumed_session_id uuid references public.exam_sessions(id) on delete set null,
  revoked_at timestamptz,
  revoked_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint exam_retake_authorizations_status_check check (status in ('pending','consumed','revoked')),
  constraint exam_retake_reason_not_empty check (length(trim(reason)) > 0)
);

create table public.forms_submission_queue (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null unique references public.exam_sessions(id) on delete restrict,
  status public.forms_submission_status not null default 'pending',
  attempt_count integer not null default 0,
  response_id text unique,
  payload jsonb not null default '{}'::jsonb,
  last_error text,
  next_retry_at timestamptz,
  submitted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.google_oauth_states (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.user_profiles(id) on delete cascade,
  state_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table public.user_google_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references public.user_profiles(id) on delete cascade,
  google_sub text not null,
  google_email text not null,
  access_token_ciphertext text,
  access_token_nonce text,
  refresh_token_ciphertext text,
  refresh_token_nonce text,
  token_expires_at timestamptz,
  granted_scopes text,
  connected_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.app_settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create table public.exam_access_settings (
  id smallint primary key default 1 check (id = 1),
  password_hash text not null,
  password_salt text not null,
  hash_iterations integer not null default 310000 check (hash_iterations >= 200000),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);

create table public.activity_logs (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid references auth.users(id) on delete set null,
  actor_student_id uuid references public.students(id) on delete set null,
  action text not null,
  entity_type text,
  entity_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create unique index classes_name_unique on public.classes (lower(name));
create unique index students_admission_number_unique on public.students (lower(trim(admission_number)));
create index students_class_idx on public.students (class_id);
create index examinations_class_status_idx on public.examinations (class_id,status);
create index questions_exam_order_idx on public.questions (exam_id,display_order);
create unique index questions_exam_source_unique on public.questions (exam_id,source_type,source_item_id) where source_item_id is not null;
create unique index questions_source_item_unique on public.questions (exam_id,source_item_id) where source_item_id is not null;
create index answers_session_idx on public.answers (session_id);
create index exam_sessions_student_idx on public.exam_sessions (student_id);
create index exam_sessions_exam_status_idx on public.exam_sessions (exam_id,status);
create unique index exam_sessions_student_exam_attempt_uidx on public.exam_sessions (student_id,exam_id,attempt_number);
create index exam_retake_exam_student_idx on public.exam_retake_authorizations (exam_id,student_id);
create unique index exam_retake_one_pending_uidx on public.exam_retake_authorizations (exam_id,student_id) where status='pending';
create index exam_retake_status_idx on public.exam_retake_authorizations (status,authorized_at);
create index forms_queue_retry_idx on public.forms_submission_queue (status,next_retry_at);
create index google_oauth_states_expires_idx on public.google_oauth_states (expires_at);
create index user_google_connections_google_sub_idx on public.user_google_connections (google_sub);
create index activity_logs_created_idx on public.activity_logs (created_at desc);

alter table public.activity_logs enable row level security;
alter table public.answers enable row level security;
alter table public.app_settings enable row level security;
alter table public.classes enable row level security;
alter table public.exam_access_settings enable row level security;
alter table public.exam_retake_authorizations enable row level security;
alter table public.exam_sessions enable row level security;
alter table public.examinations enable row level security;
alter table public.forms_submission_queue enable row level security;
alter table public.google_oauth_states enable row level security;
alter table public.questions enable row level security;
alter table public.students enable row level security;
alter table public.user_google_connections enable row level security;
alter table public.user_profiles enable row level security;

revoke all on all tables in schema public from anon, authenticated;
grant all on all tables in schema public to service_role;
grant select on public.user_profiles to authenticated;
create policy staff_read_own_profile on public.user_profiles
  for select to authenticated using (id = (select auth.uid()));

commit;
