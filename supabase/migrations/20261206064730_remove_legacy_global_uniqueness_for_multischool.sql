DROP INDEX IF EXISTS public.classes_name_unique;
DROP INDEX IF EXISTS public.students_admission_number_unique;
DROP INDEX IF EXISTS public.students_school_admission_uidx;

CREATE UNIQUE INDEX students_school_admission_uidx
ON public.students (school_id, lower(btrim(admission_number)));
