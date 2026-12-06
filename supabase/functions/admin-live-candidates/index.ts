import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
});
function secret(name: string): string {
  const raw = Deno.env.get(name);
  if (!raw) throw new Error("Missing secret " + name);
  const parsed = JSON.parse(raw);
  if (typeof parsed.default !== "string" || !parsed.default) throw new Error("Invalid secret " + name);
  return parsed.default;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return respond({ success: false, message: "Method not allowed." }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    if (!url) throw new Error("Supabase URL is not configured.");
    const publishable = secret("TUPS_PUBLISHABLE_KEYS");
    const serviceRole = secret("TUPS_SECRET_KEYS");
    const authorization = (req.headers.get("Authorization") || "").trim();
    const token = authorization.toLowerCase().startsWith("bearer ")
      ? authorization.slice(7).trim()
      : authorization;
    if (!token) return respond({ success: false, message: "Administrator sign-in is required." }, 401);

    const auth = createClient(url, publishable, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: userData, error: authError } = await auth.auth.getUser(token);
    if (authError || !userData.user) return respond({ success: false, message: "Your administrator session is invalid or has expired." }, 401);

    const db = createClient(url, serviceRole, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: profile, error: profileError } = await db
      .from("user_profiles").select("id, role, admin_level, active, school_id").eq("id", userData.user.id).maybeSingle();
    if (profileError) throw profileError;
    if (!profile || profile.active !== true || !((["admin", "super_admin"].includes(profile.role)) || (["admin", "super_admin"].includes(profile.admin_level)))) {
      return respond({ success: false, message: "Administrator access required." }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const isPlatformSuperAdmin = profile.role === "super_admin" && profile.school_id === null;
    const isSchoolAdmin = !!profile.school_id && (profile.role === "admin" || profile.admin_level === "admin");
    if (!isPlatformSuperAdmin && !isSchoolAdmin) return respond({ success: false, message: "School administrator access is required." }, 403);
    const requestedSchoolId = typeof body.school_id === "string" ? body.school_id.trim() : "";
    if (profile.school_id && requestedSchoolId && requestedSchoolId !== profile.school_id) return respond({ success: false, message: "You cannot access another school's records." }, 403);
    const schoolId = profile.school_id || (isPlatformSuperAdmin ? requestedSchoolId : "");
    if (!schoolId) return respond({ success: false, message: "Select a school context before continuing." }, 400);
    const { data: school, error: schoolError } = await db.from("schools").select("id,status").eq("id", schoolId).maybeSingle();
    if (schoolError) throw schoolError;
    if (!school || school.status !== "active") return respond({ success: false, message: "The selected school is unavailable or suspended." }, 403);
    if (body.action !== "list_live_candidates") {
      return respond({ success: false, message: "Unknown live-candidate action." }, 400);
    }

    const now = Date.now();
    const { data: sessions, error: sessionError } = await db
      .from("exam_sessions")
      .select("id, exam_id, student_id, status, started_at, deadline_at, last_seen_at, answered_count, question_order, current_question_id, attempt_number")
      .eq("school_id", schoolId)
      .eq("status", "in_progress")
      .order("started_at", { ascending: false })
      .limit(1000);
    if (sessionError) throw sessionError;

    const activeSessions = sessions || [];
    const studentIds = [...new Set(activeSessions.map((s: any) => s.student_id).filter(Boolean))];
    const examIds = [...new Set(activeSessions.map((s: any) => s.exam_id).filter(Boolean))];

    const [studentsResult, examsResult] = await Promise.all([
      studentIds.length
        ? db.from("students").select("id, full_name, admission_number, class_id").eq("school_id", schoolId).in("id", studentIds)
        : Promise.resolve({ data: [], error: null } as any),
      examIds.length
        ? db.from("examinations").select("id, title, subject, class_id, duration_minutes, total_marks").eq("school_id", schoolId).in("id", examIds)
        : Promise.resolve({ data: [], error: null } as any),
    ]);
    if (studentsResult.error) throw studentsResult.error;
    if (examsResult.error) throw examsResult.error;

    const students = new Map((studentsResult.data || []).map((s: any) => [s.id, s]));
    const exams = new Map((examsResult.data || []).map((e: any) => [e.id, e]));
    const classIds = [...new Set((examsResult.data || []).map((e: any) => e.class_id).filter(Boolean))];
    const { data: classes, error: classError } = classIds.length
      ? await db.from("classes").select("id, name, level").eq("school_id", schoolId).in("id", classIds)
      : { data: [], error: null };
    if (classError) throw classError;
    const classMap = new Map((classes || []).map((c: any) => [c.id, c]));

    const candidates = activeSessions.map((session: any) => {
      const student: any = students.get(session.student_id) || {};
      const exam: any = exams.get(session.exam_id) || {};
      const klass: any = classMap.get(exam.class_id) || {};
      const order: string[] = Array.isArray(session.question_order) ? session.question_order : [];
      const currentIndex = session.current_question_id ? order.indexOf(session.current_question_id) : -1;
      const lastSeen = session.last_seen_at ? Date.parse(session.last_seen_at) : 0;
      const deadline = session.deadline_at ? Date.parse(session.deadline_at) : 0;
      const connectionStatus = deadline && deadline <= now
        ? "Time expired"
        : lastSeen && now - lastSeen <= 90000
          ? "Online"
          : "Disconnected";
      return {
        id: session.id,
        started_at: session.started_at,
        deadline_at: session.deadline_at,
        last_seen_at: session.last_seen_at,
        answered_count: Number(session.answered_count || 0),
        total_questions: order.length,
        current_question_id: session.current_question_id,
        current_question_number: currentIndex >= 0 ? currentIndex + 1 : null,
        attempt_number: session.attempt_number,
        connection_status: connectionStatus,
        student: {
          id: student.id || session.student_id,
          full_name: student.full_name || "Unknown candidate",
          admission_number: student.admission_number || "—",
        },
        examination: {
          id: exam.id || session.exam_id,
          title: exam.title || "Examination",
          subject: exam.subject || exam.title || "Examination",
          class_name: klass.name || "—",
          class_level: klass.level || "",
          duration_minutes: exam.duration_minutes,
          total_marks: exam.total_marks,
        },
      };
    });

    return respond({
      success: true,
      total: candidates.length,
      candidates,
      truncated: activeSessions.length === 1000,
      generated_at: new Date(now).toISOString(),
      refresh_after_seconds: 15,
    });
  } catch (error) {
    console.error("admin-live-candidates error:", error);
    return respond({ success: false, message: "Live candidate records could not be loaded. Please try again." }, 500);
  }
});