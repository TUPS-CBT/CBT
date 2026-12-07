
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function getSecret(name: string): string {
  const raw = Deno.env.get(name);
  if (!raw) throw new Error(`Missing server secret: ${name}`);

  const parsed = JSON.parse(raw);
  const value = parsed.default;

  if (typeof value !== "string" || !value) {
    throw new Error(`Invalid server secret: ${name}`);
  }

  return value;
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);

  return Uint8Array.from(
    binary,
    (character) => character.charCodeAt(0),
  );
}

function decodeJsonPart(value: string): Record<string, unknown> {
  return JSON.parse(
    new TextDecoder().decode(decodeBase64Url(value)),
  );
}

async function verifyStudentToken(
  token: string,
  secret: string,
): Promise<Record<string, unknown> | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  try {
    const header = decodeJsonPart(parts[0]);

    if (header.alg !== "HS256" || header.typ !== "JWT") {
      return null;
    }

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );

    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );

    if (!valid) return null;

    const payload = decodeJsonPart(parts[1]);
    const now = Math.floor(Date.now() / 1000);

    if (
      payload.iss !== "tups-cbt" ||
      payload.aud !== "tups-student" ||
      payload.role !== "student" ||
      typeof payload.sub !== "string" ||
      typeof payload.class_id !== "string" ||
      typeof payload.school_id !== "string" ||
      typeof payload.exp !== "number" ||
      payload.exp <= now
    ) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

function shuffle<T>(items: T[]): T[] {
  const result = [...items];

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value);
}

async function getStudentAndClass(
  db: any,
  claims: Record<string, unknown>,
) {
  const { data: student, error: studentError } = await db
    .from("students")
    .select("id, school_id, admission_number, full_name, class_id, active")
    .eq("id", claims.sub)
    .eq("school_id", claims.school_id)
    .maybeSingle();

  if (studentError) throw studentError;

  if (
    !student ||
    student.active !== true ||
    student.class_id !== claims.class_id ||
    student.school_id !== claims.school_id
  ) {
    return {
      error: "Your student record is no longer active. Please contact the school administrator.",
      status: 403,
    };
  }

  const { data: assignedClass, error: classError } = await db
    .from("classes")
    .select("id, name, level, active")
    .eq("id", student.class_id)
    .eq("school_id", student.school_id)
    .maybeSingle();

  if (classError) throw classError;

  if (!assignedClass || assignedClass.active !== true) {
    return {
      error: "Your registered class is not currently active.",
      status: 403,
    };
  }

  return { student, assignedClass };
}

async function getSession(
  db: any,
  sessionId: string,
  studentId: string,
  schoolId: string,
) {
  const { data, error } = await db
    .from("exam_sessions")
    .select(
      "id, exam_id, student_id, school_id, status, started_at, deadline_at, submitted_at, question_order, current_question_id, answered_count, score, attempt_number",
    )
    .eq("id", sessionId)
    .eq("student_id", studentId)
    .eq("school_id", schoolId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function getStudentAttempt(
  db: any,
  examId: string,
  studentId: string,
  schoolId: string,
) {
  const { data, error } = await db
    .from("exam_sessions")
    .select(
      "id, exam_id, student_id, school_id, status, started_at, deadline_at, submitted_at, question_order, current_question_id, answered_count, score, attempt_number",
    )
    .eq("exam_id", examId)
    .eq("student_id", studentId)
    .eq("school_id", schoolId)
    .order("attempt_number", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function finalizeSession(
  db: any,
  session: any,
  finalStatus: "submitted" | "expired",
) {
  const { data: questions, error: questionError } = await db
    .from("questions")
    .select("id, correct_option_index, marks, options")
    .eq("exam_id", session.exam_id)
    .eq("school_id", session.school_id);

  if (questionError) throw questionError;

  const { data: answers, error: answerError } = await db
    .from("answers")
    .select("id, question_id, selected_option_index, answer_text")
    .eq("session_id", session.id)
    .eq("school_id", session.school_id);

  if (answerError) throw answerError;

  const questionMap = new Map(
    (questions || []).map((question: any) => [
      question.id,
      question,
    ]),
  );

  let totalScore = 0;

  for (const answer of answers || []) {
    const question: any = questionMap.get(answer.question_id);

    if (!question) continue;
    // Written theory responses are preserved but never automatically scored.
    if (Array.isArray(question.options) && question.options.length <= 1) continue;
    if (answer.selected_option_index === null || answer.selected_option_index === undefined) continue;

    const correct =
      Number(answer.selected_option_index) ===
      Number(question.correct_option_index);

    const marksAwarded = correct ? Number(question.marks || 0) : 0;
    totalScore += marksAwarded;

    const { error } = await db
      .from("answers")
      .update({
        is_correct: correct,
        marks_awarded: marksAwarded,
      })
      .eq("id", answer.id)
      .eq("session_id", session.id)
      .eq("school_id", session.school_id);

    if (error) throw error;
  }

  const now = new Date().toISOString();

  const { data: updated, error: updateError } = await db
    .from("exam_sessions")
    .update({
      status: finalStatus,
      submitted_at: now,
      score: totalScore,
      answered_count: (answers || []).filter((answer: any) => answer.selected_option_index !== null && answer.selected_option_index !== undefined).length,
      last_seen_at: now,
      updated_at: now,
    })
    .eq("id", session.id)
    .eq("school_id", session.school_id)
    .eq("status", "in_progress")
    .select("id, status, submitted_at, score, answered_count, attempt_number")
    .maybeSingle();

  if (updateError) throw updateError;

  if (updated) return updated;

  // Another request may have completed the same session at the same time.
  const { data: current, error: currentError } = await db
    .from("exam_sessions")
    .select("id, status, submitted_at, score, answered_count, attempt_number")
    .eq("id", session.id)
    .eq("school_id", session.school_id)
    .maybeSingle();

  if (currentError) throw currentError;
  return current;
}

async function loadSessionData(
  db: any,
  session: any,
  studentId: string,
) {
  const order: string[] = Array.isArray(session.question_order)
    ? session.question_order
    : [];

  if (!order.length) {
    throw new Error("This examination session has no questions.");
  }

  const { data: questions, error: questionError } = await db
    .from("questions")
    .select("id, question_text, question_image_url, options, marks, question_type, is_required")
    .eq("exam_id", session.exam_id)
    .eq("school_id", session.school_id)
    .in("id", order);

  if (questionError) throw questionError;

  // Question images are stored privately under school/exam paths.
  // Only the authenticated candidate's exam session receives signed URLs.
  const questionsWithSignedImages = await Promise.all((questions || []).map(async (question: any) => {
    const imagePath = typeof question.question_image_url === "string"
      ? question.question_image_url
      : "";
    if (!imagePath) return question;

    const expectedPrefix = `${session.school_id}/${session.exam_id}/`;
    if (!imagePath.startsWith(expectedPrefix)) {
      throw new Error("A question image is outside this school's examination storage.");
    }

    const { data: signedImage, error: signedImageError } = await db.storage
      .from("question-images")
      .createSignedUrl(imagePath, 8 * 60 * 60);
    if (signedImageError || !signedImage?.signedUrl) {
      throw new Error("A question image could not be prepared for the examination.");
    }
    return { ...question, question_image_url: signedImage.signedUrl };
  }));

  const questionMap = new Map(
    questionsWithSignedImages.map((question: any) => [
      question.id,
      question,
    ]),
  );

  const orderedQuestions = order
    .map((id) => questionMap.get(id))
    .filter(Boolean)
    .map((question: any, index: number) => ({
      id: question.id,
      question_number: index + 1,
      question_text: question.question_text,
      question_image_url: question.question_image_url || null,
      options: question.options,
      marks: question.marks,
      question_type: question.question_type,
      is_required: question.is_required,
    }));

  const { data: answers, error: answerError } = await db
    .from("answers")
    .select("question_id, selected_option_index, answer_text, saved_at")
    .eq("session_id", session.id)
      .eq("school_id", session.school_id);

  if (answerError) throw answerError;

  const { data: candidate, error: candidateError } = await db
    .from("students")
    .select("full_name, admission_number")
    .eq("id", studentId)
    .eq("school_id", session.school_id)
    .single();

  if (candidateError) throw candidateError;

  const { data: exam, error: examError } = await db
    .from("examinations")
    .select("id, title, subject, duration_minutes, total_marks")
    .eq("id", session.exam_id)
    .eq("school_id", session.school_id)
    .single();

  if (examError) throw examError;

  return {
    success: true,
    session: {
      id: session.id,
      status: session.status,
      attempt_number: session.attempt_number || 1,
      started_at: session.started_at,
      deadline_at: session.deadline_at,
      current_question_id: session.current_question_id,
      answered_count: session.answered_count,
    },
    examination: exam,
    candidate: {
      full_name: candidate.full_name || "",
      admission_number: candidate.admission_number || "",
    },
    questions: orderedQuestions,
    answers: answers || [],
    server_time: new Date().toISOString(),
  };
}

function getRpcErrorMessage(error: any): string {
  return String(error?.message || error?.details || error?.hint || "");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return respond({
      success: false,
      message: "Method not allowed.",
    }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    if (!supabaseUrl) throw new Error("Supabase URL is not configured.");

    const serviceRoleKey = getSecret("TUPS_SECRET_KEYS");

    const authorization = req.headers.get("Authorization") || "";
    if (!authorization.startsWith("Bearer ")) {
      return respond({
        success: false,
        message: "Student sign-in is required.",
      }, 401);
    }

    const claims = await verifyStudentToken(
      authorization.slice(7),
      serviceRoleKey,
    );

    if (!claims) {
      return respond({
        success: false,
        message: "Your student session is invalid or has expired. Please sign in again.",
      }, 401);
    }

    const db = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const identity = await getStudentAndClass(db, claims);

    if ("error" in identity) {
      return respond({
        success: false,
        message: identity.error,
      }, identity.status);
    }

    const { student } = identity;
    const body = await req.json().catch(() => ({}));
    const action = body.action;

    // START OR RESUME AN EXAMINATION
    if (action === "start_or_resume") {
      const examId = body.exam_id;

      if (!isUuid(examId)) {
        return respond({
          success: false,
          message: "A valid examination ID is required.",
        }, 400);
      }

      let existing = await getStudentAttempt(db, examId, student.id, student.school_id);

      // Resume an existing live attempt.
      if (existing && existing.status === "in_progress") {
        if (Date.parse(existing.deadline_at) <= Date.now()) {
          await finalizeSession(db, existing, "submitted");

          // The expired attempt remains recorded. The candidate will
          // need an individual retake authorisation to start again.
          existing = await getStudentAttempt(db, examId, student.id, student.school_id);
        } else {
          return respond(await loadSessionData(db, existing, student.id));
        }
      }

      const { data: exam, error: examError } = await db
        .from("examinations")
        .select(
          "id, title, subject, class_id, status, accepts_new_candidates, duration_minutes, starts_at, ends_at, total_marks",
        )
        .eq("id", examId)
        .eq("school_id", student.school_id)
        .maybeSingle();

      if (examError) throw examError;

      if (!exam || exam.class_id !== student.class_id) {
        return respond({
          success: false,
          message: "This examination is not assigned to your registered class.",
        }, 404);
      }

      if (exam.status !== "active" || exam.accepts_new_candidates !== true) {
        return respond({
          success: false,
          message: "This examination is not currently accepting candidates.",
        }, 403);
      }

      const nowMs = Date.now();

      if (exam.starts_at && nowMs < Date.parse(exam.starts_at)) {
        return respond({
          success: false,
          message: "This examination has not started yet.",
        }, 403);
      }

      if (exam.ends_at && nowMs >= Date.parse(exam.ends_at)) {
        return respond({
          success: false,
          message: "The examination entry window has ended.",
        }, 403);
      }

      const { data: sourceQuestions, error: sourceError } = await db
        .from("questions")
        .select("id")
        .eq("exam_id", exam.id)
        .eq("school_id", student.school_id);

      if (sourceError) throw sourceError;

      if (!sourceQuestions || sourceQuestions.length === 0) {
        return respond({
          success: false,
          message: "This examination has no available questions.",
        }, 400);
      }

      const duration = Number(exam.duration_minutes);

      if (!Number.isInteger(duration) || duration < 0 || duration > 300) {
        throw new Error("The examination duration is invalid.");
      }

      const startTime = new Date();

      // Duration 0 means unlimited time. If the administrator has
      // configured an examination end time, that remains the hard cutoff.
      let deadlineMs: number | null = duration === 0
        ? null
        : startTime.getTime() + duration * 60 * 1000;

      if (exam.ends_at) {
        const examEndMs = Date.parse(exam.ends_at);
        deadlineMs = deadlineMs === null
          ? examEndMs
          : Math.min(deadlineMs, examEndMs);
      }

      if (deadlineMs !== null && deadlineMs <= startTime.getTime()) {
        return respond({
          success: false,
          message: "There is no examination time remaining.",
        }, 403);
      }

      const questionOrder = shuffle(
        sourceQuestions.map((question: any) => question.id),
      );

      // Atomic session creation:
      // - first attempt is allowed without a retake authorisation;
      // - later attempts require a pending individual authorisation;
      // - authorisation consumption and session creation happen together.
      const { data: newSession, error: createError } = await db.rpc(
        "create_candidate_exam_session",
        {
          p_exam_id: exam.id,
          p_student_id: student.id,
          p_deadline_at: deadlineMs === null
            ? null
            : new Date(deadlineMs).toISOString(),
          p_question_order: questionOrder,
        },
      );

      if (createError) {
        const rpcMessage = getRpcErrorMessage(createError);

        if (rpcMessage.includes("RETAKE_NOT_AUTHORIZED")) {
          return respond({
            success: false,
            message: "You have already used your attempt for this examination. A school administrator must authorise an individual retake before you can take it again.",
            attempt_status: existing?.status || "completed",
          }, 409);
        }

        if (
          rpcMessage.includes("EXAM_NOT_ACCEPTING_CANDIDATES") ||
          rpcMessage.includes("EXAM_NOT_FOUND")
        ) {
          return respond({
            success: false,
            message: "This examination is not currently accepting candidates.",
          }, 403);
        }

        if (
          rpcMessage.includes("STUDENT_NOT_ACTIVE") ||
          rpcMessage.includes("STUDENT_SCHOOL_MISMATCH") ||
          rpcMessage.includes("STUDENT_CLASS_MISMATCH")
        ) {
          return respond({
            success: false,
            message: "Your student record is not eligible for this examination. Please contact the school administrator.",
          }, 403);
        }

        console.error("Session creation RPC error:", createError);
        throw createError;
      }

      if (!newSession) {
        throw new Error("The examination session could not be created.");
      }

      return respond(await loadSessionData(db, newSession, student.id));
    }

    // ALL OTHER ACTIONS REQUIRE AN OWNED SESSION
    const sessionId = body.session_id;

    if (!isUuid(sessionId)) {
      return respond({
        success: false,
        message: "A valid examination session ID is required.",
      }, 400);
    }

    const session = await getSession(db, sessionId, student.id, student.school_id);

    if (!session) {
      return respond({
        success: false,
        message: "Examination session not found.",
      }, 404);
    }

    if (session.status !== "in_progress") {
      return respond({
        success: false,
        message: "This examination session is no longer active.",
        attempt_status: session.status,
      }, 409);
    }

    // An automatic submission is accepted only after the server deadline.
    const deadlinePassed = Boolean(
      session.deadline_at && Date.parse(session.deadline_at) <= Date.now()
    );
    if (body.automatic === true && !deadlinePassed) {
      return respond({
        success: false,
        message: "Automatic submission is only accepted when the examination time has ended.",
      }, 400);
    }

    // At the deadline, finalize the attempt as submitted even when the
    // candidate has left questions unanswered. Unanswered items remain blank.
    // The automatic submit action is allowed through so its latest browser
    // selections can be persisted before marking.
    if (deadlinePassed && !(action === "submit" && body.automatic === true)) {
      const completed = await finalizeSession(db, session, "submitted");

      return respond({
        success: false,
        message: "Your examination time has ended. Your saved answers have been submitted automatically.",
        attempt_status: completed?.status || "submitted",
      }, 409);
    }

    // SAVE OR CHANGE A WRITTEN THEORY RESPONSE
    if (action === "save_theory_answer") {
      const questionId = body.question_id;
      const answerText = typeof body.answer_text === "string" ? body.answer_text : "";
      if (!isUuid(questionId) || answerText.length > 10000) {
        return respond({ success: false, message: "A valid theory question and answer (maximum 10,000 characters) are required." }, 400);
      }
      const order: string[] = session.question_order || [];
      if (!order.includes(questionId)) return respond({ success: false, message: "That question does not belong to your examination session." }, 403);
      const { data: question, error: questionError } = await db.from("questions").select("id, options")
        .eq("id", questionId).eq("exam_id", session.exam_id).eq("school_id", session.school_id).maybeSingle();
      if (questionError) throw questionError;
      if (!question || !Array.isArray(question.options) || question.options.length !== 1) {
        return respond({ success: false, message: "Written answers are only accepted for theory questions." }, 400);
      }
      const now = new Date().toISOString();
      if (!answerText.trim()) {
        const { error: deleteError } = await db.from("answers").delete()
          .eq("session_id", session.id).eq("question_id", questionId).eq("school_id", session.school_id);
        if (deleteError) throw deleteError;
      } else {
        const { error: saveError } = await db.from("answers").upsert({
          school_id: session.school_id, session_id: session.id, question_id: questionId,
          selected_option_index: null, answer_text: answerText, saved_at: now,
        }, { onConflict: "session_id,question_id" });
        if (saveError) throw saveError;
      }
      const { error: heartbeatError } = await db.from("exam_sessions").update({ last_seen_at: now, updated_at: now })
        .eq("id", session.id).eq("school_id", session.school_id).eq("status", "in_progress");
      if (heartbeatError) throw heartbeatError;
      return respond({ success: true, message: "Theory response saved.", question_id: questionId, saved_at: now });
    }

    // SAVE OR CHANGE AN ANSWER
    if (action === "save_answer") {
      const questionId = body.question_id;
      const selectedIndex = body.selected_option_index;

      if (
        !isUuid(questionId) ||
        !Number.isInteger(selectedIndex) ||
        selectedIndex < 0
      ) {
        return respond({
          success: false,
          message: "A valid question and answer selection are required.",
        }, 400);
      }

      const order: string[] = session.question_order || [];

      if (!order.includes(questionId)) {
        return respond({
          success: false,
          message: "That question does not belong to your examination session.",
        }, 403);
      }

      const { data: question, error: questionError } = await db
        .from("questions")
        .select("id, options")
        .eq("id", questionId)
        .eq("exam_id", session.exam_id)
        .eq("school_id", session.school_id)
        .maybeSingle();

      if (questionError) throw questionError;

      if (
        !question ||
        !Array.isArray(question.options) ||
        question.options.length <= 1 ||
        selectedIndex >= question.options.length
      ) {
        return respond({
          success: false,
          message: "This question is theory-only or the selected answer is invalid.",
        }, 400);
      }

      const now = new Date().toISOString();

      const { error: saveError } = await db
        .from("answers")
        .upsert({
          school_id: session.school_id,
          session_id: session.id,
          question_id: questionId,
          selected_option_index: selectedIndex,
          answer_text: null,
          saved_at: now,
        }, {
          onConflict: "session_id,question_id",
        });

      if (saveError) throw saveError;

      const { count, error: countError } = await db
        .from("answers")
        .select("id", { count: "exact", head: true })
        .eq("session_id", session.id)
        .eq("school_id", session.school_id)
        .not("selected_option_index", "is", null);

      if (countError) throw countError;

      const { error: updateError } = await db
        .from("exam_sessions")
        .update({
          answered_count: count || 0,
          last_seen_at: now,
          updated_at: now,
        })
        .eq("id", session.id)
        .eq("school_id", session.school_id)
        .eq("status", "in_progress");

      if (updateError) throw updateError;

      return respond({
        success: true,
        message: "Answer saved.",
        question_id: questionId,
        answered_count: count || 0,
        saved_at: now,
        deadline_at: session.deadline_at,
      });
    }

    // UPDATE CURRENT QUESTION
    if (action === "set_current_question") {
      const questionId = body.question_id;
      const order: string[] = session.question_order || [];

      if (!isUuid(questionId) || !order.includes(questionId)) {
        return respond({
          success: false,
          message: "Invalid question for this examination session.",
        }, 400);
      }

      const now = new Date().toISOString();

      const { error } = await db
        .from("exam_sessions")
        .update({
          current_question_id: questionId,
          last_seen_at: now,
          updated_at: now,
        })
        .eq("id", session.id)
        .eq("school_id", session.school_id)
        .eq("status", "in_progress");

      if (error) throw error;

      return respond({
        success: true,
        current_question_id: questionId,
        deadline_at: session.deadline_at,
        server_time: now,
      });
    }

    // HEARTBEAT / CHECK TIME REMAINING
    if (action === "heartbeat") {
      const now = new Date().toISOString();

      const { error } = await db
        .from("exam_sessions")
        .update({
          last_seen_at: now,
          updated_at: now,
        })
        .eq("id", session.id)
        .eq("school_id", session.school_id)
        .eq("status", "in_progress");

      if (error) throw error;

      const { count, error: countError } = await db
        .from("answers")
        .select("id", { count: "exact", head: true })
        .eq("session_id", session.id)
        .eq("school_id", session.school_id)
        .not("selected_option_index", "is", null);

      if (countError) throw countError;

      return respond({
        success: true,
        status: "in_progress",
        deadline_at: session.deadline_at,
        server_time: now,
        answered_count: count || 0,
      });
    }

    // FINAL SUBMISSION. Manual submission requires all objective MCQs.
    // Deadline submission bypasses that completion requirement and preserves
    // the candidate's latest answers supplied by the examination page.
    if (action === "submit") {
      if (body.automatic === true) {
        const suppliedAnswers = Array.isArray(body.answers) ? body.answers : [];
        const order: string[] = session.question_order || [];
        const { data: sessionQuestions, error: sessionQuestionsError } = await db
          .from("questions")
          .select("id, options")
          .eq("exam_id", session.exam_id)
          .eq("school_id", session.school_id)
          .in("id", order);
        if (sessionQuestionsError) throw sessionQuestionsError;

        const questionMap = new Map((sessionQuestions || []).map((question: any) => [question.id, question]));
        for (const supplied of suppliedAnswers) {
          if (!supplied || !isUuid(supplied.question_id) || !order.includes(supplied.question_id)) continue;
          const question: any = questionMap.get(supplied.question_id);
          if (!question || !Array.isArray(question.options)) continue;

          if (Number.isInteger(supplied.selected_option_index) &&
              question.options.length > 1 &&
              supplied.selected_option_index >= 0 &&
              supplied.selected_option_index < question.options.length) {
            const { error: saveError } = await db.from("answers").upsert({
              school_id: session.school_id,
              session_id: session.id,
              question_id: supplied.question_id,
              selected_option_index: supplied.selected_option_index,
              answer_text: null,
              saved_at: new Date().toISOString(),
            }, {onConflict:"session_id,question_id"});
            if (saveError) throw saveError;
          } else if (typeof supplied.answer_text === "string" &&
                     supplied.answer_text.length <= 10000 &&
                     question.options.length === 1 &&
                     supplied.answer_text.trim()) {
            const { error: saveError } = await db.from("answers").upsert({
              school_id: session.school_id,
              session_id: session.id,
              question_id: supplied.question_id,
              selected_option_index: null,
              answer_text: supplied.answer_text,
              saved_at: new Date().toISOString(),
            }, {onConflict:"session_id,question_id"});
            if (saveError) throw saveError;
          }
        }
      } else {
      const { data: objectiveQuestions, error: objectiveError } = await db
        .from("questions")
        .select("id, options")
        .eq("exam_id", session.exam_id)
        .eq("school_id", session.school_id);

      if (objectiveError) throw objectiveError;

      const objectiveIds = (objectiveQuestions || [])
        .filter((question: any) => Array.isArray(question.options) && question.options.length > 1)
        .map((question: any) => question.id);

      const { data: savedAnswers, error: savedAnswersError } = await db
        .from("answers")
        .select("question_id")
        .eq("session_id", session.id)
        .eq("school_id", session.school_id);

      if (savedAnswersError) throw savedAnswersError;

      const answeredIds = new Set((savedAnswers || []).map((answer: any) => answer.question_id));
      const unansweredCount = objectiveIds.filter((id: string) => !answeredIds.has(id)).length;

      if (unansweredCount > 0) {
        return respond({
          success: false,
          message: `Please complete all objective MCQs before submitting. ${unansweredCount} question(s) remain unanswered.`,
          unanswered_count: unansweredCount,
        }, 409);
      }
      }

      const result = await finalizeSession(
        db,
        session,
        "submitted",
      );

      return respond({
        success: true,
        message: "Your examination has been submitted successfully.",
        result: {
          session_id: result?.id || session.id,
          attempt_number: result?.attempt_number || session.attempt_number || 1,
          status: result?.status || "submitted",
          submitted_at: result?.submitted_at,
          answered_count: result?.answered_count,
          score: result?.score,
        },
      });
    }

    return respond({
      success: false,
      message: "Unknown examination-room action.",
    }, 400);
  } catch (error) {
    console.error("student-exam-room error:", error);

    return respond({
      success: false,
      message: "The examination service encountered an error. Please try again.",
    }, 500);
  }
});
