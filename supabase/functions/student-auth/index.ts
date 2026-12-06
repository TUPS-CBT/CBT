
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — STUDENT AUTHENTICATION
   Version 1.0

   PURPOSE
   - Verify school code and student Admission Number.
   - Verify that school's examination password.
   - Confirm that the student is active.
   - Retrieve the student's registered class.
   - Issue a signed, time-limited student token.

   SECURITY
   - Never exposes student records before password verification.
   - Uses PBKDF2 SHA-256 to verify the school password.
   - Uses service-role access only on the server.
   - Does not expose the password hash or salt.
   - Does not create Supabase Auth accounts for students.
   ========================================================= */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const TOKEN_LIFETIME_SECONDS = 8 * 60 * 60;
const PBKDF2_MIN_ITERATIONS = 100000;
const PBKDF2_MAX_ITERATIONS = 1000000;

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 8;

function jsonResponse(body: unknown, status = 200): Response {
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

  if (!raw) {
    throw new Error(`Missing server secret: ${name}`);
  }

  const parsed = JSON.parse(raw);
  const value = parsed.default;

  if (typeof value !== "string" || !value) {
    throw new Error(`Invalid server secret: ${name}`);
  }

  return value;
}

function fromHex(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) {
    throw new Error("Invalid stored password hash.");
  }

  return new Uint8Array(
    value.match(/.{2}/g)!.map((part) => parseInt(part, 16)),
  );
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function derivePasswordHash(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations,
    },
    material,
    256,
  );

  return new Uint8Array(bits);
}

function constantTimeEqual(
  a: Uint8Array,
  b: Uint8Array,
): boolean {
  if (a.length !== b.length) return false;

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |= a[i] ^ b[i];
  }

  return difference === 0;
}

async function signStudentToken(
  payload: Record<string, unknown>,
  signingSecret: string,
): Promise<string> {
  const header = base64Url(
    new TextEncoder().encode(
      JSON.stringify({
        alg: "HS256",
        typ: "JWT",
      }),
    ),
  );

  const body = base64Url(
    new TextEncoder().encode(JSON.stringify(payload)),
  );

  const signingInput = `${header}.${body}`;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingSecret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );

  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(signingInput),
    ),
  );

  return `${signingInput}.${base64Url(signature)}`;
}

/* =========================================================
   PERSISTENT FAILED-LOGIN RATE LIMITING

   The database RPC stores only a SHA-256 hash of the
   school-code/admission-number key. Attempts are shared
   across Edge Function instances and reset after success
   or when the 15-minute failure window expires.
   ========================================================= */

async function hashRateKey(value: string, pepper: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function updatePersistentRateLimit(
  db: ReturnType<typeof createClient>,
  keyHash: string,
  operation: "check" | "failure" | "reset",
): Promise<boolean> {
  const { data, error } = await db.rpc("tups_student_login_rate_limit", {
    p_key_hash: keyHash,
    p_operation: operation,
    p_max_failures: MAX_FAILURES,
    p_window_seconds: Math.floor(WINDOW_MS / 1000),
  });

  if (error) {
    console.error("Persistent student login rate limiter failed:", error);
    throw new Error("Student login security checks are temporarily unavailable. Please try again shortly.");
  }

  return data === true;
}

/* =========================================================
   MAIN EDGE FUNCTION
   ========================================================= */

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      {
        success: false,
        message: "Method not allowed.",
      },
      405,
    );
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");

    if (!supabaseUrl) {
      throw new Error("Supabase URL is not configured.");
    }

    const serviceRoleKey = getSecret("TUPS_SECRET_KEYS");

    const body = await req.json();

    const schoolCode =
      typeof body.school_code === "string" ? body.school_code.trim().toUpperCase() : "";

    const admissionNumber =
      typeof body.admission_number === "string"
        ? body.admission_number.trim()
        : "";

    const password =
      typeof body.exam_password === "string"
        ? body.exam_password
        : "";

    if (
      !/^[A-Z0-9][A-Z0-9_-]{2,19}$/.test(schoolCode) ||
      !/^[a-z0-9][a-z0-9/.-]{0,59}$/i.test(admissionNumber) ||
      password.length < 1 ||
      password.length > 128
    ) {
      return jsonResponse(
        {
          success: false,
          message:
            "School Code, Admission Number or Examination Password is incorrect.",
        },
        401,
      );
    }

    const rateKey = schoolCode + ":" + admissionNumber.toUpperCase();
    const rateKeyHash = await hashRateKey(rateKey, serviceRoleKey);

    const db = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    if (!(await updatePersistentRateLimit(db, rateKeyHash, "check"))) {
      return jsonResponse(
        {
          success: false,
          message:
            "Too many unsuccessful attempts. Please wait 15 minutes before trying again.",
        },
        429,
      );
    }

    /* -----------------------------------------------
       STEP 1: RESOLVE ACTIVE SCHOOL, THEN FIND STUDENT
       ----------------------------------------------- */

    const { data: school, error: schoolError } = await db
      .from("schools")
      .select("id, name, code, status")
      .eq("code", schoolCode)
      .maybeSingle();

    if (schoolError) throw schoolError;
    if (!school || school.status !== "active") {
      await updatePersistentRateLimit(db, rateKeyHash, "failure");
      return jsonResponse({
        success: false,
        message: "School Code, Admission Number or Examination Password is incorrect.",
      }, 401);
    }

    const { data: student, error: studentError } = await db
      .from("students")
      .select(
        "id, school_id, admission_number, full_name, class_id, active",
      )
      .eq("school_id", school.id)
      .ilike("admission_number", admissionNumber)
      .maybeSingle();

    if (
      studentError ||
      !student ||
      student.active !== true ||
      !student.class_id
    ) {
      await updatePersistentRateLimit(db, rateKeyHash, "failure");

      return jsonResponse(
        {
          success: false,
          message:
            "Admission Number or Examination Password is incorrect.",
        },
        401,
      );
    }

    /* -----------------------------------------------
       STEP 2: LOAD GLOBAL EXAMINATION PASSWORD HASH
       ----------------------------------------------- */

    const { data: settings, error: settingsError } = await db
      .from("exam_access_settings")
      .select(
        "password_hash, password_salt, hash_iterations",
      )
      .eq("school_id", school.id)
      .maybeSingle();

    if (
      settingsError ||
      !settings?.password_hash ||
      !settings?.password_salt
    ) {
      console.error(
        "Global examination password is not configured.",
        settingsError,
      );

      return jsonResponse(
        {
          success: false,
          message:
            "Student sign-in is temporarily unavailable. Please contact the school administrator.",
        },
        503,
      );
    }

    /* -----------------------------------------------
       STEP 3: VERIFY GLOBAL PASSWORD
       ----------------------------------------------- */

    const iterations = Number(settings.hash_iterations);

    if (
      !Number.isInteger(iterations) ||
      iterations < PBKDF2_MIN_ITERATIONS ||
      iterations > PBKDF2_MAX_ITERATIONS
    ) {
      throw new Error(
        "Stored examination password settings are invalid.",
      );
    }

    const suppliedHash = await derivePasswordHash(
      password,
      fromHex(settings.password_salt),
      iterations,
    );

    const storedHash = fromHex(settings.password_hash);

    if (!constantTimeEqual(suppliedHash, storedHash)) {
      await updatePersistentRateLimit(db, rateKeyHash, "failure");

      return jsonResponse(
        {
          success: false,
          message:
            "Admission Number or Examination Password is incorrect.",
        },
        401,
      );
    }

    /* -----------------------------------------------
       STEP 4: RETRIEVE REGISTERED CLASS
       ----------------------------------------------- */

    const { data: assignedClass, error: classError } =
      await db
        .from("classes")
        .select("id, name, level, active")
        .eq("id", student.class_id)
        .eq("school_id", school.id)
        .maybeSingle();

    if (
      classError ||
      !assignedClass ||
      assignedClass.active !== true
    ) {
      await updatePersistentRateLimit(db, rateKeyHash, "failure");

      return jsonResponse(
        {
          success: false,
          message:
            "Your student record does not have an active class. Please contact the school administrator.",
        },
        403,
      );
    }

    /* -----------------------------------------------
       STEP 5: ISSUE SIGNED STUDENT TOKEN
       ----------------------------------------------- */

    const now = Math.floor(Date.now() / 1000);

    const tokenPayload = {
      iss: "tups-cbt",
      aud: "tups-student",
      sub: student.id,
      role: "student",
      school_id: school.id,
      class_id: assignedClass.id,
      iat: now,
      exp: now + TOKEN_LIFETIME_SECONDS,
    };

    const studentToken = await signStudentToken(
      tokenPayload,
      serviceRoleKey,
    );

    await updatePersistentRateLimit(db, rateKeyHash, "reset");

    /* -----------------------------------------------
       STEP 6: RETURN VERIFIED STUDENT PROFILE
       ----------------------------------------------- */

    return jsonResponse({
      success: true,
      message: "Student identity verified successfully.",

      student_token: studentToken,

      expires_at: new Date(
        (now + TOKEN_LIFETIME_SECONDS) * 1000,
      ).toISOString(),

      student: {
        id: student.id,
        school_id: school.id,
        school_code: school.code,
        school_name: school.name,
        admission_number: student.admission_number,
        full_name: student.full_name,
        class_id: assignedClass.id,
        class_name: assignedClass.name,
        class_level: assignedClass.level,
      },
    });

  } catch (error) {
    console.error("student-auth error:", error);

    return jsonResponse(
      {
        success: false,
        message:
          "Student sign-in is temporarily unavailable. Please try again.",
      },
      500,
    );
  }
});
