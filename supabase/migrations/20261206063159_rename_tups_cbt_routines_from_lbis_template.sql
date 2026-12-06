
alter function public.lbis_claim_forms_submission(integer) rename to tups_claim_forms_submission;
alter function public.lbis_complete_forms_submission(uuid, text) rename to tups_complete_forms_submission;
alter function public.lbis_fail_forms_submission(uuid, text, timestamptz) rename to tups_fail_forms_submission;
alter function public.lbis_teacher_delete_unused_examination(uuid, uuid) rename to tups_teacher_delete_unused_examination;
alter function public.queue_lb_is_google_form_submission() rename to queue_tups_google_form_submission;
alter trigger trg_queue_lb_is_google_form_submission on public.exam_sessions rename to trg_queue_tups_google_form_submission;
