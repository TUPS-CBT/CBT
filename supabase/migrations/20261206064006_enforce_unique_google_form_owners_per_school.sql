
create index schools_google_form_owner_emails_gin
  on public.schools using gin (google_form_owner_emails);

create or replace function public.ensure_school_form_owner_emails_unique()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $function$
begin
  if exists (
    select 1
    from public.schools other_school
    where other_school.id <> new.id
      and other_school.google_form_owner_emails && new.google_form_owner_emails
  ) then
    raise exception 'GOOGLE_FORM_OWNER_ALREADY_ASSIGNED_TO_ANOTHER_SCHOOL';
  end if;
  return new;
end;
$function$;

create trigger schools_unique_google_form_owners
before insert or update of google_form_owner_emails
on public.schools
for each row execute function public.ensure_school_form_owner_emails_unique();
