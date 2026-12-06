
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — GOOGLE FORMS SAVE
   VERSION 1.8

   NEW IN VERSION 1.8:
   - Automatically activates an examination after a
     successful Google Forms question save.
   - Sets accepts_new_candidates = true.
   - Verifies the saved Google Forms question count.
   - Verifies the database RPC success response.
   - Does not activate if extraction or validation fails.
   - Does not reactivate completed or cancelled exams.

   PRESERVED:
   - Teacher authentication and profile verification.
   - Examination ownership verification.
   - Google Forms extraction.
   - Question validation.
   - Existing save_google_form_questions RPC.
   - Manually uploaded questions.
   ========================================================= */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(
  status: number,
  body: Record<string, unknown>,
) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function failure(
  status: number,
  stage: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return respond(status, {
    success: false,
    stage,
    message,
    ...extra,
  });
}

function extractGoogleFormId(formUrl: string): string | null {
  try {
    const url = new URL(formUrl);

    if (
      url.hostname !== "docs.google.com" &&
      url.hostname !== "forms.google.com"
    ) {
      return null;
    }

    const match = url.pathname.match(
      /\/forms\/d\/(?:e\/)?([a-zA-Z0-9_-]+)/,
    );

    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : String(error);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return failure(
      405,
      "METHOD_CHECK",
      "Only POST requests are accepted.",
    );
  }

  try {
    /* =====================================================
       STAGE 1 — ENVIRONMENT CONFIGURATION
       ===================================================== */

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");

    if (!supabaseUrl || !secretKeysRaw) {
      return failure(
        500,
        "ENVIRONMENT_CHECK",
        "Required Supabase environment variables are missing.",
        {
          supabase_url_present: Boolean(supabaseUrl),
          secret_keys_present: Boolean(secretKeysRaw),
        },
      );
    }

    /* =====================================================
       STAGE 2 — EXTRACT ACTUAL SECRET KEY
       ===================================================== */

    let secretKeys: Record<string, string>;

    try {
      secretKeys = JSON.parse(secretKeysRaw);
    } catch {
      return failure(
        500,
        "SECRET_KEY_PARSE",
        "SUPABASE_SECRET_KEYS is not valid JSON.",
      );
    }

    const secretKey = secretKeys?.default;

    if (
      typeof secretKey !== "string" ||
      !secretKey.startsWith("sb_secret_")
    ) {
      return failure(
        500,
        "SECRET_KEY_PARSE",
        "The default Supabase secret key could not be found.",
        {
          default_key_present: Boolean(secretKey),
          available_key_names: Object.keys(secretKeys ?? {}),
        },
      );
    }

    /* =====================================================
       STAGE 3 — INCOMING BROWSER API KEY
       ===================================================== */

    const incomingApiKey = req.headers.get("apikey");

    if (!incomingApiKey) {
      return failure(
        401,
        "API_KEY_CHECK",
        "Incoming browser API key was not received.",
      );
    }

    const authorization = req.headers.get("Authorization");

    if (
      !authorization ||
      !authorization.startsWith("Bearer ")
    ) {
      return failure(
        401,
        "TOKEN_CHECK",
        "Teacher authorization token was not received.",
      );
    }

    const accessToken = authorization.substring(7).trim();

    if (!accessToken) {
      return failure(
        401,
        "TOKEN_CHECK",
        "Teacher authorization token is empty.",
      );
    }

    /* =====================================================
       STAGE 4 — AUTHENTICATE TEACHER
       ===================================================== */

    const authClient = createClient(
      supabaseUrl,
      incomingApiKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );

    const {
      data: userData,
      error: userError,
    } = await authClient.auth.getUser(accessToken);

    if (userError || !userData?.user) {
      console.error(
        "GOOGLE FORMS SAVE — AUTHENTICATION FAILURE:",
        {
          message: userError?.message,
          status: userError?.status,
          code: userError?.code,
        },
      );

      return failure(
        401,
        "USER_NOT_VERIFIED",
        "Teacher authentication verification failed.",
        {
          error: userError
            ? {
                message: userError.message,
                status: userError.status,
                code: userError.code,
              }
            : null,
        },
      );
    }

    const teacher = userData.user;

    /* =====================================================
       STAGE 5 — CREATE PRIVILEGED DATABASE CLIENT
       ===================================================== */

    const adminClient = createClient(
      supabaseUrl,
      secretKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );

    /* =====================================================
       STAGE 6 — VERIFY TEACHER PROFILE
       ===================================================== */

    const {
      data: profile,
      error: profileError,
    } = await adminClient
      .from("user_profiles")
      .select("id, role, active")
      .eq("id", teacher.id)
      .maybeSingle();

    if (profileError) {
      console.error(
        "GOOGLE FORMS SAVE — PROFILE QUERY ERROR:",
        {
          message: profileError.message,
          code: profileError.code,
        },
      );

      return failure(
        500,
        "PROFILE_CHECK",
        "Unable to verify the teacher profile.",
        {
          error: profileError.message,
          code: profileError.code,
        },
      );
    }

    if (!profile) {
      return failure(
        403,
        "PROFILE_CHECK",
        "No teacher profile was found for this account.",
      );
    }

    if (profile.role !== "teacher") {
      return failure(
        403,
        "ROLE_CHECK",
        "Only teacher accounts can import Google Forms questions.",
      );
    }

    if (profile.active !== true) {
      return failure(
        403,
        "ACTIVE_CHECK",
        "This teacher account is not active.",
      );
    }

    /* =====================================================
       STAGE 7 — VALIDATE REQUEST
       ===================================================== */

    let body: Record<string, unknown>;

    try {
      body = await req.json();
    } catch {
      return failure(
        400,
        "REQUEST_CHECK",
        "Request body must contain valid JSON.",
      );
    }

    const examId = String(body.exam_id ?? "").trim();
    const formUrl = String(body.form_url ?? "").trim();

    if (!examId || !isValidUuid(examId)) {
      return failure(
        400,
        "EXAM_ID_CHECK",
        "A valid examination UUID is required.",
      );
    }

    if (!formUrl) {
      return failure(
        400,
        "FORM_URL_CHECK",
        "Google Form URL is required.",
      );
    }

    const googleFormId = extractGoogleFormId(formUrl);

    if (!googleFormId) {
      return failure(
        400,
        "FORM_URL_CHECK",
        "The supplied URL is not a valid Google Forms URL.",
      );
    }

    /* =====================================================
       STAGE 8 — VERIFY EXAMINATION OWNERSHIP
       ===================================================== */

    const {
      data: examination,
      error: examinationError,
    } = await adminClient
      .from("examinations")
      .select(
        "id, created_by, google_form_id, status, accepts_new_candidates",
      )
      .eq("id", examId)
      .maybeSingle();

    if (examinationError) {
      console.error(
        "GOOGLE FORMS SAVE — EXAMINATION QUERY ERROR:",
        {
          message: examinationError.message,
          code: examinationError.code,
        },
      );

      return failure(
        500,
        "EXAMINATION_CHECK",
        "Unable to verify the examination.",
        {
          error: examinationError.message,
          code: examinationError.code,
        },
      );
    }

    if (!examination) {
      return failure(
        404,
        "EXAMINATION_CHECK",
        "Examination was not found.",
      );
    }

    if (examination.created_by !== teacher.id) {
      return failure(
        403,
        "OWNERSHIP_CHECK",
        "You are not authorized to modify this examination.",
      );
    }

    if (
      examination.status !== "draft" &&
      examination.status !== "ready" &&
      examination.status !== "active"
    ) {
      return failure(
        409,
        "EXAMINATION_STATUS_CHECK",
        "This examination cannot be activated because it is already completed or cancelled.",
        {
          current_status: examination.status,
        },
      );
    }

    if (
      examination.google_form_id &&
      examination.google_form_id !== googleFormId
    ) {
      return failure(
        409,
        "FORM_CONFLICT",
        "A different Google Form is already linked to this examination.",
        {
          existing_google_form_id:
            examination.google_form_id,
          supplied_google_form_id: googleFormId,
        },
      );
    }

    /* =====================================================
       STAGE 9 — EXTRACT GOOGLE FORMS QUESTIONS
       ===================================================== */

    const extractionResponse = await fetch(
      `${supabaseUrl}/functions/v1/google-forms-extract`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": incomingApiKey,
          "Authorization": `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          exam_id: examId,
          form_url: formUrl,
        }),
      },
    );

    let extractionResult: any;

    try {
      extractionResult = await extractionResponse.json();
    } catch {
      return failure(
        502,
        "EXTRACTION_RESPONSE",
        "The extraction function returned an unreadable response.",
        {
          extraction_http_status: extractionResponse.status,
        },
      );
    }

    if (
      !extractionResponse.ok ||
      extractionResult?.success !== true
    ) {
      console.error(
        "GOOGLE FORMS SAVE — EXTRACTION FAILED:",
        {
          status: extractionResponse.status,
          message: extractionResult?.message,
          stage: extractionResult?.stage,
        },
      );

      return failure(
        502,
        "EXTRACTION_FAILED",
        extractionResult?.message ||
          "Google Forms question extraction failed.",
        {
          extraction_http_status: extractionResponse.status,
          extraction_error:
            extractionResult?.error ?? null,
          extraction_stage:
            extractionResult?.stage ?? null,
        },
      );
    }

    /* =====================================================
       STAGE 10 — READ EXTRACTION RESULTS
       ===================================================== */

    const extractedData =
      extractionResult.data ?? extractionResult;

    const questions =
      extractedData.questions ??
      extractionResult.questions;

    const stats =
      extractedData.extraction ??
      extractedData.stats ??
      extractedData.summary ??
      extractionResult.extraction ??
      extractionResult.stats ??
      extractionResult.summary ??
      {};

    if (!Array.isArray(questions)) {
      return failure(
        502,
        "QUESTION_DATA_CHECK",
        "Extraction response did not contain a valid questions array.",
      );
    }

    const totalFormItems = Number(
      stats.total_form_items ??
      extractedData.total_form_items ??
      extractionResult.total_form_items ??
      questions.length,
    );

    const unsupportedQuestionCount = Number(
      stats.unsupported_question_count ??
      extractedData.unsupported_question_count ??
      extractionResult.unsupported_question_count ??
      0,
    );

    const extractedQuestionCount = Number(
      stats.extracted_question_count ??
      extractedData.extracted_question_count ??
      extractionResult.extracted_question_count ??
      questions.length,
    );

    const totalMarks = Number(
      stats.total_marks ??
      extractedData.total_marks ??
      extractionResult.total_marks ??
      questions.reduce(
        (sum: number, question: any) =>
          sum + Number(question.marks ?? 0),
        0,
      ),
    );

    if (
      !Number.isInteger(totalFormItems) ||
      totalFormItems < 0 ||
      !Number.isInteger(unsupportedQuestionCount) ||
      unsupportedQuestionCount < 0 ||
      !Number.isInteger(extractedQuestionCount) ||
      extractedQuestionCount < 0 ||
      !Number.isFinite(totalMarks) ||
      totalMarks < 0
    ) {
      return failure(
        502,
        "STATISTICS_CHECK",
        "Extraction returned invalid question statistics.",
      );
    }

    if (questions.length !== extractedQuestionCount) {
      return failure(
        502,
        "QUESTION_COUNT_CHECK",
        "Extracted question count does not match the returned questions.",
        {
          returned_question_count: questions.length,
          extracted_question_count: extractedQuestionCount,
        },
      );
    }

    if (questions.length === 0) {
      return failure(
        422,
        "EMPTY_QUESTIONS_CHECK",
        "No supported questions were extracted. Existing saved questions have not been changed.",
        {
          total_form_items: totalFormItems,
          unsupported_question_count:
            unsupportedQuestionCount,
        },
      );
    }

    /* =====================================================
       STAGE 11 — VALIDATE EACH QUESTION
       ===================================================== */

    const seenSourceIds = new Set<string>();

    for (let i = 0; i < questions.length; i++) {
      const question = questions[i];

      if (
        !question ||
        typeof question !== "object"
      ) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} is invalid.`,
        );
      }

      const sourceItemId = String(
        question.source_item_id ?? "",
      ).trim();

      const questionText = String(
        question.question_text ?? "",
      ).trim();

      const options = question.options;

      const correctOptionIndex = Number(
        question.correct_option_index,
      );

      const marks = Number(question.marks);

      const displayOrder = Number(
        question.display_order,
      );

      if (!sourceItemId || !questionText) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} is missing its source ID or question text.`,
        );
      }

      if (seenSourceIds.has(sourceItemId)) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Duplicate Google Forms question ID: ${sourceItemId}`,
        );
      }

      seenSourceIds.add(sourceItemId);

      if (
        !Array.isArray(options) ||
        options.length < 1 ||
        options.some(
          (option: unknown) =>
            typeof option !== "string" ||
            !option.trim(),
        )
      ) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} has invalid answer options.`,
        );
      }

      const isTheoryMcq = options.length === 1;

      if (
        !Number.isInteger(correctOptionIndex) ||
        correctOptionIndex < 0 ||
        correctOptionIndex >= options.length
      ) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} has an invalid correct answer index.`,
        );
      }

      if (!Number.isFinite(marks) || marks < 0) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} has invalid marks.`,
        );
      }

      if (isTheoryMcq && (marks !== 0 || question.is_required !== false || correctOptionIndex !== 0)) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} is a single-option theory MCQ and must have zero marks, no required answer, and option index zero.`,
        );
      }

      if (
        !Number.isInteger(displayOrder) ||
        displayOrder < 1
      ) {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} has an invalid display order.`,
        );
      }

      if (question.question_type !== "mcq_single") {
        return failure(
          422,
          "QUESTION_VALIDATION",
          `Question ${i + 1} has an unsupported question type.`,
        );
      }
    }

    /* =====================================================
       STAGE 12 — SAVE QUESTIONS THROUGH DATABASE RPC

       The existing RPC remains unchanged.
       It validates and saves questions transactionally.
       ===================================================== */

    const {
      data: saveResult,
      error: saveError,
    } = await adminClient.rpc(
      "save_google_form_questions",
      {
        p_exam_id: examId,
        p_google_form_id: googleFormId,
        p_questions: questions,
        p_total_form_items: totalFormItems,
        p_unsupported_question_count:
          unsupportedQuestionCount,
      },
    );

    if (saveError) {
      console.error(
        "GOOGLE FORMS SAVE — DATABASE RPC ERROR:",
        {
          message: saveError.message,
          code: saveError.code,
          details: saveError.details,
          hint: saveError.hint,
        },
      );

      return failure(
        500,
        "DATABASE_SAVE_FAILED",
        "Questions were extracted, but the database save operation failed.",
        {
          error: saveError.message,
          code: saveError.code,
          details: saveError.details,
          hint: saveError.hint,
        },
      );
    }

    /* =====================================================
       STAGE 13 — VERIFY DATABASE SAVE RESULT
       ===================================================== */

    const result = Array.isArray(saveResult)
      ? saveResult[0]
      : saveResult;

    if (
      !result ||
      result.success !== true
    ) {
      return failure(
        500,
        "DATABASE_RESULT_CHECK",
        "The database did not confirm a successful question save.",
        {
          database_result: result ?? null,
        },
      );
    }

    const savedQuestionCount = Number(
      result.saved_count ??
      result.saved_questions ??
      -1,
    );

    if (
      !Number.isInteger(savedQuestionCount) ||
      savedQuestionCount !== questions.length
    ) {
      return failure(
        500,
        "SAVED_COUNT_CHECK",
        "The database saved question count does not match the extracted question count. The examination has not been activated.",
        {
          expected_count: questions.length,
          saved_count: savedQuestionCount,
        },
      );
    }

    /* =====================================================
       STAGE 14 — VERIFY ACTUAL SAVED QUESTION RECORDS

       Count only Google Forms questions.
       Manually uploaded questions are not included.
       ===================================================== */

    const {
      count: verifiedQuestionCount,
      error: verificationError,
    } = await adminClient
      .from("questions")
      .select("id", {
        count: "exact",
        head: true,
      })
      .eq("exam_id", examId)
      .eq("source_type", "google_forms");

    if (verificationError) {
      console.error(
        "GOOGLE FORMS SAVE — QUESTION VERIFICATION ERROR:",
        verificationError,
      );

      return failure(
        500,
        "QUESTION_SAVE_VERIFICATION",
        "The question save operation completed, but the saved questions could not be verified. The examination has not been activated.",
        {
          error: verificationError.message,
        },
      );
    }

    if (verifiedQuestionCount !== questions.length) {
      return failure(
        500,
        "QUESTION_COUNT_VERIFICATION",
        "The saved Google Forms question count does not match the extracted question count. The examination has not been activated.",
        {
          expected_count: questions.length,
          verified_count: verifiedQuestionCount,
        },
      );
    }

    /* =====================================================
       STAGE 15 — AUTOMATIC EXAMINATION ACTIVATION

       Only reached after:
       - Teacher authentication.
       - Ownership verification.
       - Successful extraction.
       - Successful question validation.
       - Successful database RPC.
       - Verified saved question count.

       Schedule fields are deliberately untouched.
       Completed/cancelled exams cannot be reactivated.
       ===================================================== */

    const {
      data: activatedExam,
      error: activationError,
    } = await adminClient
      .from("examinations")
      .update({
        status: "active",
        accepts_new_candidates: true,
        updated_at: new Date().toISOString(),
      })
      .eq("id", examId)
      .eq("created_by", teacher.id)
      .in("status", ["draft", "ready", "active"])
      .select("id, status, accepts_new_candidates")
      .maybeSingle();

    if (activationError) {
      console.error(
        "GOOGLE FORMS SAVE — ACTIVATION ERROR:",
        {
          message: activationError.message,
          code: activationError.code,
        },
      );

      return failure(
        500,
        "EXAMINATION_ACTIVATION_FAILED",
        "Questions were saved successfully, but the examination could not be activated. It may be activated by retrying the question-save operation.",
        {
          error: activationError.message,
          code: activationError.code,
          saved_questions: verifiedQuestionCount,
        },
      );
    }

    if (
      !activatedExam ||
      activatedExam.status !== "active" ||
      activatedExam.accepts_new_candidates !== true
    ) {
      return failure(
        409,
        "EXAMINATION_ACTIVATION_CHECK",
        "Questions were saved, but the examination could not be confirmed as active. Please check its current status.",
        {
          saved_questions: verifiedQuestionCount,
        },
      );
    }

    /* =====================================================
       STAGE 16 — SUCCESS RESPONSE
       ===================================================== */

    return respond(200, {
      success: true,
      message:
        "Google Forms questions saved successfully. The examination has been activated and is accepting new candidates.",
      exam_id: examId,
      google_form_id: googleFormId,
      saved_questions: verifiedQuestionCount,
      deleted_questions:
        result.removed_obsolete_count ??
        result.deleted_questions ??
        result.deleted_count ??
        0,
      total_form_items: totalFormItems,
      extracted_question_count:
        extractedQuestionCount,
      unsupported_question_count:
        unsupportedQuestionCount,
      total_marks:
        result.total_marks ?? totalMarks,
      published: true,
      status: activatedExam.status,
      accepts_new_candidates:
        activatedExam.accepts_new_candidates,
    });

  } catch (error) {
    console.error(
      "GOOGLE FORMS SAVE — UNEXPECTED ERROR:",
      error,
    );

    return failure(
      500,
      "UNEXPECTED_ERROR",
      "An unexpected error occurred while saving Google Forms questions.",
      {
        error: getErrorMessage(error),
      },
    );
  }
});
