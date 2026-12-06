create table if not exists public.student_login_rate_limits (
  key_hash text primary key,
  failure_count integer not null default 0 check (failure_count >= 0),
  window_started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint student_login_rate_limits_hash_check check (key_hash ~ '^[0-9a-f]{64}$')
);
alter table public.student_login_rate_limits enable row level security;
revoke all on table public.student_login_rate_limits from public, anon, authenticated;
grant all on table public.student_login_rate_limits to service_role;

create or replace function public.tups_student_login_rate_limit(
  p_key_hash text,
  p_operation text,
  p_max_failures integer default 8,
  p_window_seconds integer default 900
) returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  current_count integer;
  current_window timestamptz;
  window_expired boolean;
begin
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$'
     or p_operation not in ('check', 'failure', 'reset')
     or p_max_failures < 1 or p_max_failures > 100
     or p_window_seconds < 60 or p_window_seconds > 86400 then
    raise exception 'Invalid student login rate-limit request';
  end if;
  if p_operation = 'reset' then
    delete from public.student_login_rate_limits where key_hash = p_key_hash;
    return true;
  end if;
  if p_operation = 'failure' then
    insert into public.student_login_rate_limits (key_hash, failure_count, window_started_at, updated_at)
    values (p_key_hash, 1, now(), now())
    on conflict (key_hash) do update
      set failure_count = case
            when public.student_login_rate_limits.window_started_at <= now() - make_interval(secs => p_window_seconds) then 1
            else public.student_login_rate_limits.failure_count + 1
          end,
          window_started_at = case
            when public.student_login_rate_limits.window_started_at <= now() - make_interval(secs => p_window_seconds) then now()
            else public.student_login_rate_limits.window_started_at
          end,
          updated_at = now()
    returning failure_count into current_count;
    return current_count < p_max_failures;
  end if;
  select failure_count, window_started_at into current_count, current_window
  from public.student_login_rate_limits where key_hash = p_key_hash;
  if not found then return true; end if;
  window_expired := current_window <= now() - make_interval(secs => p_window_seconds);
  return window_expired or current_count < p_max_failures;
end;
$$;
revoke all on function public.tups_student_login_rate_limit(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.tups_student_login_rate_limit(text, text, integer, integer) to service_role;
