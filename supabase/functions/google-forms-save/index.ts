import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function getSecret(name: string): string {
  const raw = Deno.env.get(name);
  if (!raw) throw new Error(`Missing server secret: ${name}`);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.default === "string" && parsed.default) return parsed.default.trim();
  } catch { /* plain secret */ }
  return raw.trim();
}

function extractFormId(value: string): string | null {
  const input = value.trim();
  if (/^[A-Za-z0-9_-]{10,}$/.test(input)) return input;
  try {
    const url = new URL(input);
    const match = url.pathname.match(/\/forms\/d\/([A-Za-z0-9_-]+)/);
    if (match?.[1]) return match[1];
    const id = url.searchParams.get("id");
    return id && /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
  } catch { return null; }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return respond({ success: false, message: "Method not allowed." }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    if (!supabaseUrl) throw new Error("Supabase URL is not configured.");
    const publishableKey = getSecret("TUPS_PUBLISHABLE_KEYS");
    const serviceRoleKey = getSecret("TUPS_SECRET_KEYS");

    const authorization = req.headers.get("Authorization") || "";
    if (!authorization.startsWith("Bearer ")) return respond({ success: false, message: "Teacher sign-in is required." }, 401);

    const authClient = createClient(supabaseUrl, publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await authClient.auth.getUser(authorization.slice(7));
    if (authError || !authData.user) return respond({ success: false, message: "Your teacher session is invalid or has expired." }, 401);

    const db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: teacher, error: teacherError } = await db.from("user_profiles")
      .select("id, role, active, school_id")
      .eq("id", authData.user.id)
      .maybeSingle();

    if (teacherError) throw teacherError;
    if (!teacher || teacher.active !== true || teacher.role !== "teacher" || !teacher.school_id) {
      return respond({ success: false, message: "An active school teacher account is required." }, 403);
    }
    const { data: school, error: schoolError } = await db.from("schools").select("id,status,google_form_owner_emails").eq("id", teacher.school_id).maybeSingle();
    if (schoolError) throw schoolError;
    if (!school || school.status !== "active") return respond({ success: false, message: "Your school workspace is unavailable or suspended." }, 403);

    const body = await req.json().catch(() => ({}));
    const examId = typeof body.exam_id === "string" ? body.exam_id.trim() : "";
    const formReference = typeof body.form_url === "string" ? body.form_url.trim() : "";
    const formId = extractFormId(formReference);
    if (!examId || !formId) return respond({ success: false, message: "Choose an examination and provide a valid Google Form link or Form ID." }, 400);

    const { data: exam, error: examError } = await db.from("examinations")
      .select("id, title, school_id, created_by, status, accepts_new_candidates")
      .eq("id", examId)
      .eq("school_id", teacher.school_id)
      .eq("created_by", teacher.id)
      .maybeSingle();

    if (examError) throw examError;
    if (!exam) return respond({ success: false, message: "Examination not found or it does not belong to your school and teacher account." }, 404);
    if (!["ready", "draft"].includes(String(exam.status)) || exam.accepts_new_candidates === true) {
      return respond({ success: false, message: "This examination is not in a closed preparation state. Ask the school administrator to close it before changing its questions." }, 409);
    }

    const { count: attemptCount, error: attemptError } = await db.from("exam_sessions")
      .select("id", { count: "exact", head: true })
      .eq("exam_id", exam.id)
      .eq("school_id", teacher.school_id);
    if (attemptError) throw attemptError;
    if ((attemptCount || 0) > 0) {
      return respond({ success: false, message: "Questions cannot be changed after candidates have started this examination. Candidate attempts and results are protected." }, 409);
    }

    const bridgeUrl = (Deno.env.get("TUPS_FORMS_BRIDGE_URL") || "").trim();
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(bridgeUrl)) {
      return respond({ success: false, message: "The central TUPS Google Forms bridge has not been configured yet." }, 503);
    }
    const bridgeSecret = getSecret("TUPS_FORMS_BRIDGE_SECRET");

    const bridgeResponse = await fetch(bridgeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "extract_questions",
        secret: bridgeSecret,
        formUrl: formReference,
        formId,
        schoolId: teacher.school_id,
        examId: exam.id,
        expectedOwnerEmails: school.google_form_owner_emails,
      }),
    });

    const bridgeData = await bridgeResponse.json().catch(() => null);
    if (!bridgeResponse.ok || !bridgeData || bridgeData.success !== true) {
      const reason = typeof bridgeData?.message === "string" ? bridgeData.message : "The central Google Forms bridge could not read this Form.";
      return respond({ success: false, message: reason }, 502);
    }
    const approvedOwners = Array.isArray(school.google_form_owner_emails)
      ? school.google_form_owner_emails.map((email: string) => String(email).trim().toLowerCase())
      : [];
    const actualOwner = typeof bridgeData.ownerEmail === "string" ? bridgeData.ownerEmail.trim().toLowerCase() : "";
    if (!approvedOwners.length || !actualOwner || !approvedOwners.includes(actualOwner)) {
      return respond({
        success: false,
        message: "This Google Form is not owned by an account approved for your school. Ask TUPS support to register the correct Form owner Google account for your school."
      }, 403);
    }

    const sourceQuestions = Array.isArray(bridgeData.questions) ? bridgeData.questions : [];
    const unsupportedItems = Array.isArray(bridgeData.unsupportedItems) ? bridgeData.unsupportedItems : [];
    const questions: any[] = [];

    for (const source of sourceQuestions) {
      const options = Array.isArray(source.options)
        ? source.options.map((option: any) => typeof option?.value === "string" ? option.value.trim() : "").filter(Boolean)
        : [];
      const questionText = typeof source.question === "string" ? source.question.trim() : "";
      const sourceItemId = String(source.itemId || "");
      if (!sourceItemId || !questionText || !options.length) {
        unsupportedItems.push({ itemId: sourceItemId, title: questionText, reason: "Question text, item ID or options are missing." });
        continue;
      }

      const isTheory = options.length === 1;
      const correctOptionIndex = isTheory ? 0 : source.options.findIndex((option: any) => option?.isCorrect === true);
      if (!isTheory && correctOptionIndex < 0) {
        unsupportedItems.push({ itemId: sourceItemId, title: questionText, reason: "No correct answer key was found. Confirm the Form is configured as a quiz." });
        continue;
      }

      const imagePath = typeof source.questionImagePath === "string" ? source.questionImagePath.trim() : "";
      if (imagePath && !imagePath.startsWith(`${teacher.school_id}/${exam.id}/`)) {
        return respond({ success: false, message: "The central bridge returned an invalid school image reference." }, 502);
      }

      const points = Number(source.points);
      questions.push({
        source_item_id: sourceItemId,
        question_text: questionText,
        question_image_url: imagePath || null,
        options,
        correct_option_index: correctOptionIndex,
        marks: isTheory ? 0 : (Number.isFinite(points) && points >= 0 ? points : 1),
        display_order: questions.length + 1,
        question_type: "mcq_single",
        is_required: isTheory ? false : true,
      });
    }

    if (!questions.length) return respond({ success: false, message: "No supported multiple-choice questions were found in this Form. Check the question types and answer keys." }, 422);

    const totalFormItems = Number(bridgeData.totalFormItems ?? bridgeData.total_form_items ?? sourceQuestions.length);
    const { data: saveResult, error: saveError } = await db.rpc("save_google_form_questions", {
      p_exam_id: exam.id,
      p_google_form_id: bridgeData.formId || formId,
      p_questions: questions,
      p_total_form_items: Number.isFinite(totalFormItems) ? totalFormItems : sourceQuestions.length,
      p_unsupported_question_count: unsupportedItems.length,
    });

    if (saveError) {
      console.error("Question save RPC failed:", saveError);
      return respond({ success: false, message: "Questions were extracted, but the database save operation failed." }, 500);
    }

    const result = Array.isArray(saveResult) ? saveResult[0] : saveResult;
    if (!result || result.success !== true || Number(result.saved_count) !== questions.length) {
      return respond({ success: false, message: "The database did not confirm that all extracted questions were saved.", save_result: result || null }, 500);
    }

    const { count: verifiedCount, error: verifyError } = await db.from("questions")
      .select("id", { count: "exact", head: true })
      .eq("exam_id", exam.id)
      .eq("school_id", teacher.school_id)
      .eq("source_type", "google_forms");

    if (verifyError) throw verifyError;
    if (verifiedCount !== questions.length) {
      return respond({ success: false, message: "The saved Google Forms question count could not be verified. The examination remains closed.", expected_count: questions.length, saved_count: verifiedCount }, 500);
    }

    return respond({
      success: true,
      message: "Google Forms questions saved successfully. The examination remains closed and Ready for administrator review and activation.",
      exam_id: exam.id,
      google_form_id: bridgeData.formId || formId,
      saved_count: verifiedCount,
      removed_obsolete_count: Number(result.removed_obsolete_count || 0),
      total_form_items: Number.isFinite(totalFormItems) ? totalFormItems : sourceQuestions.length,
      extracted_question_count: questions.length,
      unsupported_question_count: unsupportedItems.length,
      total_marks: result.total_marks ?? questions.reduce((sum, question) => sum + Number(question.marks || 0), 0),
      status: exam.status,
      accepts_new_candidates: false,
    });
  } catch (error) {
    console.error("google-forms-save error:", error);
    return respond({ success: false, message: "An unexpected error occurred while saving Google Forms questions." }, 500);
  }
});
