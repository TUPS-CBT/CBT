import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function response(body: unknown, status = 200) {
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
    if (parsed && typeof parsed.default === "string" && parsed.default) return parsed.default;
  } catch { /* accept a plain value */ }
  return raw;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return response({ success: false, message: "Method not allowed." }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    if (!url) throw new Error("Supabase URL is not configured.");
    const publishableKey = getSecret("TUPS_PUBLISHABLE_KEYS");
    const secretKey = getSecret("TUPS_SECRET_KEYS");

    const authorization = req.headers.get("Authorization") || "";
    if (!authorization.startsWith("Bearer ")) return response({ success: false, message: "Sign in as TUPS Super Admin." }, 401);

    const authClient = createClient(url, publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await authClient.auth.getUser(authorization.slice(7));
    if (authError || !authData.user) return response({ success: false, message: "Your session is invalid or expired." }, 401);

    const db = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: profile, error: profileError } = await db.from("user_profiles")
      .select("id, role, active, school_id")
      .eq("id", authData.user.id)
      .maybeSingle();

    if (profileError) throw profileError;
    if (!profile || profile.active !== true || profile.role !== "super_admin" || profile.school_id !== null) {
      return response({ success: false, message: "Only the active TUPS platform Super Admin can manage schools." }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const action = clean(body.action);

    if (action === "list_schools") {
      const page = Math.max(1, Math.min(10000, Number.isInteger(Number(body.page)) ? Number(body.page) : 1));
      const limit = Math.max(1, Math.min(100, Number.isInteger(Number(body.limit)) ? Number(body.limit) : 50));
      const from = (page - 1) * limit;
      const { data, error, count } = await db.from("schools")
        .select("id, name, code, status, contact_email, contact_phone, google_form_owner_emails, created_at, updated_at", { count: "exact" })
        .order("created_at", { ascending: false })
        .range(from, from + limit - 1);
      if (error) throw error;
      return response({ success: true, schools: data || [], page, limit, total: count || 0 });
    }

    if (action === "get_school_settings") {
      const schoolId = clean(body.school_id);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(schoolId)) {
        return response({ success: false, message: "Choose a valid school." }, 400);
      }
      const { data: school, error: schoolError } = await db.from("schools").select("id,name,code,status").eq("id", schoolId).maybeSingle();
      if (schoolError) throw schoolError;
      if (!school) return response({ success: false, message: "School not found." }, 404);
      const { data: rows, error } = await db.from("app_settings").select("key,value,updated_at").eq("school_id", schoolId);
      if (error) throw error;
      const settings: Record<string, unknown> = {};
      for (const row of rows || []) settings[row.key] = row.value;
      return response({ success: true, school, settings });
    }

    if (action === "save_school_settings") {
      const schoolId = clean(body.school_id);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(schoolId)) {
        return response({ success: false, message: "Choose a valid school." }, 400);
      }
      const { data: school, error: schoolError } = await db.from("schools").select("id").eq("id", schoolId).maybeSingle();
      if (schoolError) throw schoolError;
      if (!school) return response({ success: false, message: "School not found." }, 404);
      const input = body.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? body.settings as Record<string, unknown> : {};
      const academicYear = clean(input.academic_year);
      const currentTerm = clean(input.current_term);
      const timezone = clean(input.timezone);
      const duration = Number(input.default_exam_duration_minutes);
      const resultsVisibility = input.results_visibility === true;
      if (academicYear.length > 20) return response({ success: false, message: "Academic year must not exceed 20 characters." }, 400);
      if (currentTerm.length > 40) return response({ success: false, message: "Current term must not exceed 40 characters." }, 400);
      if (timezone.length > 80) return response({ success: false, message: "Timezone must not exceed 80 characters." }, 400);
      if (!Number.isInteger(duration) || duration < 0 || duration > 600) return response({ success: false, message: "Default examination duration must be between 0 and 600 minutes. Use 0 for untimed examinations." }, 400);
      const updatedBy = authData.user.id;
      const rows = [
        { school_id: schoolId, key: "academic_year", value: academicYear, updated_by: updatedBy, updated_at: new Date().toISOString() },
        { school_id: schoolId, key: "current_term", value: currentTerm, updated_by: updatedBy, updated_at: new Date().toISOString() },
        { school_id: schoolId, key: "timezone", value: timezone || "Africa/Lagos", updated_by: updatedBy, updated_at: new Date().toISOString() },
        { school_id: schoolId, key: "default_exam_duration_minutes", value: duration, updated_by: updatedBy, updated_at: new Date().toISOString() },
        { school_id: schoolId, key: "results_visibility", value: resultsVisibility, updated_by: updatedBy, updated_at: new Date().toISOString() },
      ];
      const { error } = await db.from("app_settings").upsert(rows, { onConflict: "school_id,key" });
      if (error) throw error;
      return response({ success: true, message: "School settings saved successfully." });
    }

    if (action === "create_school") {
      const name = clean(body.name);
      const code = clean(body.code).toUpperCase();
      const contactEmail = clean(body.contact_email).toLowerCase();
      const contactPhone = clean(body.contact_phone);
      const rawOwners = Array.isArray(body.google_form_owner_emails)
        ? body.google_form_owner_emails
        : clean(body.google_form_owner_emails).split(",");
      const ownerEmails = [...new Set(rawOwners.map((value: unknown) => clean(value).toLowerCase()).filter(Boolean))];

      if (!ownerEmails.length || ownerEmails.some((email: string) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return response({ success: false, message: "Enter at least one valid Google account email address that owns this school's Google Forms." }, 400);
      }
      if (name.length < 2 || name.length > 160) return response({ success: false, message: "Enter a school name between 2 and 160 characters." }, 400);
      if (!/^[A-Z0-9][A-Z0-9_-]{2,19}$/.test(code)) return response({ success: false, message: "School Code must be 3–20 letters or numbers. Hyphens and underscores are allowed." }, 400);
      if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) return response({ success: false, message: "Enter a valid contact email." }, 400);

      const { data: created, error } = await db.from("schools").insert({
        name, code, status: "active",
        contact_email: contactEmail || null,
        contact_phone: contactPhone || null,
        google_form_owner_emails: ownerEmails,
      }).select("id, name, code, status, contact_email, contact_phone, google_form_owner_emails, created_at").single();

      if (error) {
        if (error.code === "23505") return response({ success: false, message: "That School Code is already in use." }, 409);
        if (String(error.message || "").includes("GOOGLE_FORM_OWNER_ALREADY_ASSIGNED_TO_ANOTHER_SCHOOL")) return response({ success: false, message: "One of these Google Form owner accounts is already registered to another school. Each school must use its own approved Google Form owner account." }, 409);
        throw error;
      }
      return response({ success: true, message: "School created. Create its first School Admin account next.", school: created });
    }

    if (action === "set_school_google_form_owners") {
      const schoolId = clean(body.school_id);
      const rawOwners = Array.isArray(body.google_form_owner_emails)
        ? body.google_form_owner_emails
        : clean(body.google_form_owner_emails).split(",");
      const ownerEmails = [...new Set(rawOwners.map((value: unknown) => clean(value).toLowerCase()).filter(Boolean))];
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(schoolId)) {
        return response({ success: false, message: "A valid school is required." }, 400);
      }
      if (!ownerEmails.length || ownerEmails.some((email: string) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return response({ success: false, message: "Enter at least one valid Google account email address that owns this school's Google Forms." }, 400);
      }
      const { data: updated, error } = await db.from("schools")
        .update({ google_form_owner_emails: ownerEmails, updated_at: new Date().toISOString() })
        .eq("id", schoolId)
        .select("id, name, code, google_form_owner_emails, updated_at")
        .maybeSingle();
      if (error) {
        if (String(error.message || "").includes("GOOGLE_FORM_OWNER_ALREADY_ASSIGNED_TO_ANOTHER_SCHOOL")) {
          return response({ success: false, message: "One of these Google Form owner accounts is already registered to another school. Each school must use its own approved Google Form owner account." }, 409);
        }
        throw error;
      }
      if (!updated) return response({ success: false, message: "School not found." }, 404);
      return response({ success: true, school: updated, message: "Approved Google Form owner accounts updated." });
    }

    if (action === "set_school_status") {
      const schoolId = clean(body.school_id);
      const status = clean(body.status);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(schoolId)) {
        return response({ success: false, message: "A valid school is required." }, 400);
      }
      if (!["active", "suspended", "pending"].includes(status)) return response({ success: false, message: "Invalid school status." }, 400);
      const { data: updated, error } = await db.from("schools").update({ status, updated_at: new Date().toISOString() })
        .eq("id", schoolId)
        .select("id, name, code, status, updated_at")
        .maybeSingle();
      if (error) throw error;
      if (!updated) return response({ success: false, message: "School not found." }, 404);
      return response({ success: true, school: updated, message: "School status updated." });
    }

    return response({ success: false, message: "Unknown school-management action." }, 400);
  } catch (error) {
    console.error("platform-schools error:", error);
    return response({ success: false, message: "The school management service encountered an error." }, 500);
  }
});
