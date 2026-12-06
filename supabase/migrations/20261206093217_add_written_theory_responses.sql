alter table public.answers
  alter column selected_option_index drop not null;

alter table public.answers
  add column if not exists answer_text text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid='public.answers'::regclass
      and conname='answers_has_response_check'
  ) then
    alter table public.answers
      add constraint answers_has_response_check
      check (
        selected_option_index is not null
        or (answer_text is not null and length(btrim(answer_text)) > 0)
      );
  end if;
end
$$;

comment on column public.answers.answer_text is
  'Candidate written response for single-option theory questions. Theory marking is intentionally not performed automatically.';
