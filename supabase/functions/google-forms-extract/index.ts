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
  } catch {
    return null;
  }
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
      return respond({ success: false, message: "This examination is not in a closed preparation state. Close candidate entry before extracting or previewing questions." }, 409);
    }

    const { count: attemptCount, error: attemptError } = await db.from("exam_sessions")
      .select("id", { count: "exact", head: true })
      .eq("exam_id", exam.id)
      .eq("school_id", teacher.school_id);

    if (attemptError) throw attemptError;
    if ((attemptCount || 0) > 0) {
      return respond({ success: false, message: "Questions and question images cannot be re-extracted after a candidate has started this examination. Existing attempts and results are protected." }, 409);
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
    const questions: any[] = [];
    const unsupportedItems = Array.isArray(bridgeData.unsupportedItems) ? [...bridgeData.unsupportedItems] : [];

    for (const source of sourceQuestions) {
      const options = Array.isArray(source.options)
        ? source.options.map((option: any) => typeof option?.value === "string" ? option.value.trim() : "").filter(Boolean)
        : [];
      const questionText = typeof source.question === "string" ? source.question.trim() : "";
      const sourceItemId = String(source.itemId || "");
      if (!sourceItemId || !questionText || !options.length) {
        unsupportedItems.push({ itemId: sourceItemId, title: questionText, type: source.type || "UNKNOWN", reason: "Question text, source item ID or answer options are missing." });
        continue;
      }

      const isTheory = options.length === 1;
      const correctOptionIndex = isTheory ? 0 : source.options.findIndex((option: any) => option?.isCorrect === true);
      if (!isTheory && correctOptionIndex < 0) {
        unsupportedItems.push({ itemId: sourceItemId, title: questionText, type: "MULTIPLE_CHOICE", reason: "Google Forms did not expose a correct answer. Confirm the Form is configured as a quiz and has an answer key." });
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

    // Storage objects are private. Return short-lived signed URLs for the teacher preview only;
    // the save endpoint independently re-extracts and persists the school-scoped object paths.
    for (const question of questions) {
      const imagePath = question.question_image_url;
      if (!imagePath) continue;
      const { data: signed, error: signedError } = await db.storage
        .from("question-images")
        .createSignedUrl(imagePath, 60 * 60);
      if (signedError || !signed?.signedUrl) {
        console.error("Question image preview signing failed:", signedError?.message || "No signed URL returned.");
        return respond({ success: false, message: "A question image could not be prepared for preview. Please try extracting the Form again." }, 500);
      }
      question.question_image_url = signed.signedUrl;
    }

    const candidateFields = Array.isArray(bridgeData.candidate_fields) ? bridgeData.candidate_fields : [];
    const textFields = Array.isArray(bridgeData.text_fields) ? bridgeData.text_fields : [];
    const form = { title: bridgeData.formTitle || "", id: bridgeData.formId || formId };
    const totalFormItems = Number(bridgeData.totalFormItems ?? bridgeData.total_form_items ?? sourceQuestions.length);
    const totalMarks = questions.reduce((sum, question) => sum + Number(question.marks || 0), 0);

    return respond({
      success: true,
      message: "Google Form questions extracted through the central TUPS account.",
      exam_id: exam.id,
      questions,
      form,
      google_form: form,
      candidate_fields: candidateFields,
      text_fields: textFields,
      unsupportedItems,
      stats: {
        total_form_items: Number.isFinite(totalFormItems) ? totalFormItems : sourceQuestions.length,
        extracted_question_count: questions.length,
        unsupported_question_count: unsupportedItems.length,
        total_marks: totalMarks,
        candidate_identity_field_count: candidateFields.length,
      },
      extracted_at: bridgeData.extractedAt || new Date().toISOString(),
    });
  } catch (error) {
    console.error("google-forms-extract error:", error);
    return respond({ success: false, message: "An unexpected error occurred while extracting Google Form questions." }, 500);
  }
});
