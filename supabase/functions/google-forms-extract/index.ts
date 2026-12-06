
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — GOOGLE FORMS QUESTION EXTRACTION
   Version 1.0

   PURPOSE:
   - Authenticate the signed-in teacher.
   - Verify the teacher is active.
   - Verify examination ownership.
   - Retrieve the teacher's encrypted Google connection.
   - Refresh Google access tokens when necessary.
   - Retrieve Google Form content using the Forms API.
   - Extract supported single-answer MCQs.
   - Return questions for teacher preview.

   CURRENT LIMITATION:
   - Does NOT save extracted questions to the database.
   - Does NOT activate or publish examinations.

   SECURITY:
   - Supabase JWT authentication required.
   - Active teachers only.
   - Examination ownership verified.
   - Google tokens remain server-side.
   - Tokens encrypted using AES-256-GCM.
   ========================================================= */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const GOOGLE_FORMS_SCOPE =
  "https://www.googleapis.com/auth/forms.body.readonly";

/* =========================================================
   RESPONSE HELPERS
   ========================================================= */

function jsonResponse(
  body: unknown,
  status = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function errorResponse(
  message: string,
  status = 400
): Response {
  return jsonResponse(
    {
      success: false,
      message,
    },
    status
  );
}

/* =========================================================
   SECRET HANDLING
   Supports plain string and JSON-wrapped secrets.
   ========================================================= */

function getSecret(name: string): string {
  const raw = Deno.env.get(name);

  if (!raw) {
    throw new Error(`Missing server secret: ${name}`);
  }

  let value = raw;

  try {
    const parsed = JSON.parse(raw);

    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.default === "string"
    ) {
      value = parsed.default;
    }
  } catch {
    // Secret is already a plain string.
  }

  if (!value || typeof value !== "string") {
    throw new Error(`Invalid server secret: ${name}`);
  }

  return value.trim();
}

/* =========================================================
   BASE64URL HELPERS
   ========================================================= */

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded =
    normalized + "=".repeat((4 - normalized.length % 4) % 4);

  const binary = atob(padded);

  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/* =========================================================
   ENCRYPTION KEY

   Supports:
   - 64-character hexadecimal key
   - Base64/Base64URL encoded 32-byte key
   ========================================================= */

function encryptionKeyBytes(value: string): Uint8Array {
  const trimmed = value.trim();

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const bytes = new Uint8Array(32);

    for (let i = 0; i < 32; i++) {
      bytes[i] = parseInt(
        trimmed.substring(i * 2, i * 2 + 2),
        16
      );
    }

    return bytes;
  }

  const decoded = base64UrlToBytes(trimmed);

  if (decoded.length !== 32) {
    throw new Error(
      "Google token encryption key must contain exactly 32 bytes."
    );
  }

  return decoded;
}

/* =========================================================
   AES-GCM DECRYPTION
   ========================================================= */

async function importEncryptionKey(): Promise<CryptoKey> {
  const rawKey = encryptionKeyBytes(
    getSecret("GOOGLE_TOKEN_ENCRYPTION_KEY")
  );

  return await crypto.subtle.importKey(
    "raw",
    rawKey,
    {
      name: "AES-GCM",
    },
    false,
    ["decrypt", "encrypt"]
  );
}

async function decryptToken(
  ciphertext: string,
  nonce: string,
  key: CryptoKey
): Promise<string> {
  const encryptedBytes = base64UrlToBytes(ciphertext);
  const nonceBytes = base64UrlToBytes(nonce);

  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: nonceBytes,
    },
    key,
    encryptedBytes
  );

  return new TextDecoder().decode(decrypted);
}

async function encryptToken(
  token: string,
  key: CryptoKey
): Promise<{
  ciphertext: string;
  nonce: string;
}> {
  const nonce = crypto.getRandomValues(
    new Uint8Array(12)
  );

  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce,
    },
    key,
    new TextEncoder().encode(token)
  );

  return {
    ciphertext: bytesToBase64Url(
      new Uint8Array(encrypted)
    ),
    nonce: bytesToBase64Url(nonce),
  };
}

/* =========================================================
   GOOGLE TOKEN REFRESH
   ========================================================= */

async function refreshGoogleToken(
  refreshToken: string
): Promise<{
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}> {
  const clientId = getSecret("GOOGLE_CLIENT_ID");
  const clientSecret = getSecret("GOOGLE_CLIENT_SECRET");

  const response = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    console.error(
      "GOOGLE TOKEN REFRESH FAILED:",
      data.error || "Unknown refresh error"
    );

    throw new Error("GOOGLE_TOKEN_REFRESH_FAILED");
  }

  return data;
}

/* =========================================================
   GOOGLE FORM ID EXTRACTION
   Accepts:
   - Raw Form ID
   - forms.google.com/d/<ID>/...
   - docs.google.com/forms/d/<ID>/...
   - forms URL containing ?id=<ID>
   ========================================================= */

function extractFormId(input: string): string | null {
  const value = input.trim();

  if (!value) {
    return null;
  }

  // Raw ID
  if (
    /^[a-zA-Z0-9_-]{10,}$/.test(value) &&
    !value.includes("/")
  ) {
    return value;
  }

  try {
    const url = new URL(value);

    const match = url.pathname.match(
      /\/forms\/d\/([a-zA-Z0-9_-]+)/
    );

    if (match?.[1]) {
      return match[1];
    }

    const queryId = url.searchParams.get("id");

    if (
      queryId &&
      /^[a-zA-Z0-9_-]{10,}$/.test(queryId)
    ) {
      return queryId;
    }
  } catch {
    // Invalid URL.
  }

  return null;
}

/* =========================================================
   TEXT EXTRACTION
   ========================================================= */

function cleanText(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }

  return value.trim();
}

function classifyCandidateField(title: string): "full_name" | "admission_number" | null {
  const normalized = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = normalized.split(/\s+/).filter(Boolean);
  const has = (phrase: string) => normalized.includes(phrase);
  if (
    has("admission number") || has("admission no") || has("admission num") ||
    has("adm number") || has("adm no") || has("registration number") ||
    has("registration no") || has("reg number") || has("reg no") ||
    has("student id") || has("student number")
  ) return "admission_number";
  if (
    has("candidate full name") || has("full name") || has("student name") ||
    has("candidate name") || (words.length === 1 && words[0] === "name") ||
    has("name of student") || has("name of candidate")
  ) return "full_name";
  return null;
}

/* =========================================================
   GOOGLE FORM QUESTION PARSER

   Initial support:
   - SINGLE answer choice questions.
   - Multiple choice.
   - Valid options.
   - Correct answer when Google API exposes quiz grading.
   - Point value.

   Unsupported:
   - Checkbox questions.
   - Dropdown questions.
   - Short answers.
   - Paragraph answers.
   - File uploads.
   - Scale/grid/date/time questions.
   ========================================================= */

interface ExtractedQuestion {
  source_item_id: string;
  question_text: string;
  question_image_url: string | null;
  options: string[];
  correct_option_index: number | null;
  marks: number;
  display_order: number;
  question_type: "mcq_single";
  is_required: boolean;
}

interface UnsupportedItem {
  source_item_id: string;
  title: string;
  item_type: string;
  reason: string;
}

function parseFormItems(items: any[]) {
  const extracted: ExtractedQuestion[] = [];
  const unsupported: UnsupportedItem[] = [];
  const candidateFields: Array<{
    key: "full_name" | "admission_number";
    source_item_id: string;
    title: string;
    question_type: string;
    is_required: boolean;
  }> = [];
  const textFields: Array<{
    key: "full_name" | "admission_number" | "other";
    source_item_id: string;
    title: string;
    question_type: string;
    is_required: boolean;
  }> = [];

  let totalItems = 0;

  for (const item of items || []) {
    const itemId =
      typeof item.itemId === "string"
        ? item.itemId
        : "";

    const title = cleanText(item.title);

    /* Ignore non-question items such as page breaks. */

    if (
      item.pageBreakItem ||
      item.textItem ||
      item.imageItem ||
      item.videoItem
    ) {
      continue;
    }

    /* =====================================================
       CHECK QUESTION TYPE
       ===================================================== */

    const questionItem = item.questionItem;

    if (!questionItem?.question) {
      continue;
    }

    totalItems++;

    const question = questionItem.question;

    // Candidate identity questions (Short Answer/TEXT) are not MCQs.
    const identityKey = classifyCandidateField(title);
    if (question.textQuestion || (identityKey && !question.choiceQuestion)) {
      const textQuestion = question.textQuestion;
      const detectedField = {
        key: identityKey || "other" as const,
        source_item_id: itemId,
        title: title || "Untitled text field",
        question_type: textQuestion?.paragraph ? "PARAGRAPH" : "TEXT",
        is_required: question.required === true,
      };
      textFields.push(detectedField);
      if (identityKey) candidateFields.push({ ...detectedField, key: identityKey });
      continue;
    }

    /* =====================================================
       ONLY SINGLE-ANSWER MULTIPLE CHOICE
       ===================================================== */

    const choiceQuestion = question.choiceQuestion;

    if (
      !choiceQuestion ||
      choiceQuestion.type !== "RADIO"
    ) {
      unsupported.push({
        source_item_id: itemId,
        title,
        item_type: choiceQuestion?.type || "UNKNOWN",
        reason:
          "Only single-answer multiple-choice questions are currently supported.",
      });

      continue;
    }

    /* =====================================================
       EXTRACT OPTIONS
       ===================================================== */

    const options = Array.isArray(choiceQuestion.options)
      ? choiceQuestion.options
          .map((option: any) => cleanText(option.value))
          .filter((value: string) => value.length > 0)
      : [];

    if (options.length === 0) {
      unsupported.push({
        source_item_id: itemId,
        title,
        item_type: "RADIO",
        reason:
          "This multiple-choice question has no valid answer options.",
      });
      continue;
    }

    // A RADIO question with one option remains an MCQ, but is
    // handled as theory: no student answer control and no CBT marks.
    if (options.length === 1) {
      extracted.push({
        source_item_id: itemId,
        question_text: title,
        question_image_url: item.__lbis_question_image_url || null,
        options,
        correct_option_index: 0,
        marks: 0,
        display_order: extracted.length + 1,
        question_type: "mcq_single",
        is_required: false,
      });
      continue;
    }

    /* =====================================================
       EXTRACT QUIZ CORRECT ANSWERS

       Google Forms API may expose correctAnswers in grading.
       If absent, the question cannot be safely used in an
       automatically marked CBT exam.
       ===================================================== */

    const correctAnswers =
      question.grading?.correctAnswers?.answers;

    let correctOptionIndex: number | null = null;

    if (Array.isArray(correctAnswers)) {
      for (const answer of correctAnswers) {
        const correctValue = cleanText(answer.value);

        const index = options.findIndex(
          (option: string) => option === correctValue
        );

        if (index >= 0) {
          correctOptionIndex = index;
          break;
        }
      }
    }

    if (correctOptionIndex === null) {
      unsupported.push({
        source_item_id: itemId,
        title,
        item_type: "RADIO",
        reason:
          "Google Forms did not provide a valid correct answer. Confirm that the Form is configured as a quiz and that answer keys are available.",
      });

      continue;
    }

    /* =====================================================
       MARKS
       ===================================================== */

    const pointValue = Number(
      question.grading?.pointValue ?? 1
    );

    const marks =
      Number.isFinite(pointValue) && pointValue >= 0
        ? pointValue
        : 1;

    /* =====================================================
       ADD SUPPORTED QUESTION
       ===================================================== */

    extracted.push({
      source_item_id: itemId,
      question_text: title,
      question_image_url: item.__lbis_question_image_url || null,
      options,
      correct_option_index: correctOptionIndex,
      marks,
      display_order: extracted.length + 1,
      question_type: "mcq_single",
      is_required: question.required === true,
    });
  }

  return {
    extracted,
    unsupported,
    candidate_fields: candidateFields,
    text_fields: textFields,
    totalItems,
  };
}


/* =========================================================
   PERSIST QUESTION IMAGES
   Google Forms contentUri values expire, so copy each image
   into LBIS Supabase Storage before returning question data.
   ========================================================= */
async function persistQuestionImages(
  items: any[],
  accessToken: string,
  adminClient: any,
  examId: string,
): Promise<void> {
  for (const item of items || []) {
    // Only persist images belonging to supported single-answer MCQs.
    if (item?.questionItem?.question?.choiceQuestion?.type !== "RADIO") continue;
    const image = item?.questionItem?.image;
    const contentUri = typeof image?.contentUri === "string"
      ? image.contentUri
      : "";
    if (!contentUri) continue;

    // Forms API contentUri is a short-lived image URL. Try it as
    // returned first; some Google image URLs reject an OAuth bearer
    // header even though the URL itself is valid. Retry with OAuth
    // only when the unauthenticated request is not successful.
    let response = await fetch(contentUri, { redirect: "follow" });
    if (!response.ok) {
      response = await fetch(contentUri, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: "follow",
      });
    }
    if (!response.ok) {
      console.error(
        "GOOGLE FORM IMAGE DOWNLOAD FAILED:",
        JSON.stringify({
          itemId: item.itemId || "unknown",
          status: response.status,
          statusText: response.statusText,
          contentType: response.headers.get("content-type"),
        }),
      );
      throw new Error(`Unable to download the image for Google Forms question ${item.itemId || "unknown"} (HTTP ${response.status}).`);
    }

    const contentType = (response.headers.get("content-type") || "")
      .split(";")[0].trim().toLowerCase();
    const allowedTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
    if (!allowedTypes.has(contentType)) {
      throw new Error(`The image attached to question ${item.itemId || "unknown"} has an unsupported format.`);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) {
      throw new Error(`The image attached to question ${item.itemId || "unknown"} is empty or exceeds the 8 MB limit.`);
    }

    const safeItemId = String(item.itemId || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, "_");
    const extension = contentType === "image/jpeg" ? "jpg" :
      contentType === "image/png" ? "png" :
      contentType === "image/gif" ? "gif" : "webp";
    const objectPath = `${examId}/${safeItemId}.${extension}`;

    const { error: uploadError } = await adminClient.storage
      .from("question-images")
      .upload(objectPath, bytes, {
        contentType,
        upsert: true,
        cacheControl: "31536000",
      });
    if (uploadError) {
      console.error("GOOGLE FORM IMAGE UPLOAD FAILED:", uploadError.message);
      throw new Error(`Unable to store the image for question ${item.itemId || "unknown"}.`);
    }

    const { data: publicUrl } = adminClient.storage
      .from("question-images")
      .getPublicUrl(objectPath);
    item.__lbis_question_image_url = publicUrl?.publicUrl || null;
    if (!item.__lbis_question_image_url) {
      throw new Error(`Unable to create an image link for question ${item.itemId || "unknown"}.`);
    }
  }
}

/* =========================================================
   MAIN EDGE FUNCTION
   ========================================================= */

Deno.serve(async (req: Request) => {

  /* =======================================================
     CORS
     ======================================================= */

  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return errorResponse(
      "Method not allowed.",
      405
    );
  }

  try {

    /* =====================================================
       1. SUPABASE CONFIGURATION
       ===================================================== */

    const supabaseUrl = getSecret("SUPABASE_URL");

    const publishableKey = getSecret(
      "SUPABASE_PUBLISHABLE_KEYS"
    );

    const serviceRoleKey = getSecret(
      "SUPABASE_SECRET_KEYS"
    );

    /* =====================================================
       2. AUTHENTICATE TEACHER
       ===================================================== */

    const authorization =
      req.headers.get("Authorization");

    if (
      !authorization ||
      !authorization.startsWith("Bearer ")
    ) {
      return errorResponse(
        "Authentication required. Please sign in.",
        401
      );
    }

    const jwt = authorization
      .slice(7)
      .trim();

    if (!jwt) {
      return errorResponse(
        "Invalid authentication token.",
        401
      );
    }

    const authClient = createClient(
      supabaseUrl,
      publishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    const {
      data: authData,
      error: authError,
    } = await authClient.auth.getUser(jwt);

    if (
      authError ||
      !authData?.user
    ) {
      return errorResponse(
        "Your login session is invalid or expired. Please sign in again.",
        401
      );
    }

    const userId = authData.user.id;

    /* =====================================================
       3. ADMIN DATABASE CLIENT
       ===================================================== */

    const adminClient = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    /* =====================================================
       4. VERIFY ACTIVE TEACHER
       ===================================================== */

    const {
      data: profile,
      error: profileError,
    } = await adminClient
      .from("user_profiles")
      .select("id, role, active")
      .eq("id", userId)
      .maybeSingle();

    if (
      profileError ||
      !profile ||
      profile.active !== true ||
      profile.role !== "teacher"
    ) {
      return errorResponse(
        "Only active teacher accounts can extract Google Forms questions.",
        403
      );
    }

    /* =====================================================
       5. READ REQUEST
       ===================================================== */

    let requestBody: any;

    try {
      requestBody = await req.json();
    } catch {
      return errorResponse(
        "Invalid JSON request body."
      );
    }

    const examId =
      typeof requestBody.exam_id === "string"
        ? requestBody.exam_id.trim()
        : "";

    const formInput =
      typeof requestBody.form_id === "string"
        ? requestBody.form_id.trim()
        : typeof requestBody.form_url === "string"
          ? requestBody.form_url.trim()
          : "";

    if (!examId) {
      return errorResponse(
        "Examination ID is required."
      );
    }

    if (!formInput) {
      return errorResponse(
        "Google Form link or ID is required."
      );
    }

    const formId = extractFormId(formInput);

    if (!formId) {
      return errorResponse(
        "The Google Form link or ID is invalid."
      );
    }

    /* =====================================================
       6. VERIFY EXAMINATION OWNERSHIP

       No examination data is changed during extraction.
       ===================================================== */

    const {
      data: examination,
      error: examinationError,
    } = await adminClient
      .from("examinations")
      .select("id, title, subject, created_by, google_form_id")
      .eq("id", examId)
      .eq("created_by", userId)
      .maybeSingle();

    if (
      examinationError ||
      !examination
    ) {
      return errorResponse(
        "Examination not found or you do not have permission to access it.",
        403
      );
    }

    /* =====================================================
       7. RETRIEVE GOOGLE CONNECTION
       ===================================================== */

    const {
      data: googleConnection,
      error: connectionError,
    } = await adminClient
      .from("user_google_connections")
      .select(
        "google_sub, google_email, access_token_ciphertext, access_token_nonce, refresh_token_ciphertext, refresh_token_nonce, token_expires_at, granted_scopes"
      )
      .eq("user_id", userId)
      .maybeSingle();

    if (
      connectionError ||
      !googleConnection
    ) {
      return errorResponse(
        "Google account is not connected. Please connect your Google account first.",
        403
      );
    }

    if (
      !googleConnection.refresh_token_ciphertext ||
      !googleConnection.refresh_token_nonce
    ) {
      return errorResponse(
        "Your Google connection does not have a refresh token. Disconnect and reconnect your Google account.",
        403
      );
    }

    /* =====================================================
       8. VERIFY FORMS SCOPE
       ===================================================== */

    const grantedScopes =
      typeof googleConnection.granted_scopes === "string"
        ? googleConnection.granted_scopes
        : "";

    if (
      !grantedScopes.includes(GOOGLE_FORMS_SCOPE)
    ) {
      return errorResponse(
        "Your Google account has not granted Google Forms read access. Please disconnect and reconnect your Google account.",
        403
      );
    }

    /* =====================================================
       9. DECRYPT GOOGLE REFRESH TOKEN
       ===================================================== */

    const encryptionKey =
      await importEncryptionKey();

    const refreshToken = await decryptToken(
      googleConnection.refresh_token_ciphertext,
      googleConnection.refresh_token_nonce,
      encryptionKey
    );

    /* =====================================================
       10. REFRESH GOOGLE ACCESS TOKEN

       We refresh for each extraction request so that we do
       not depend on the age of the stored access token.
       ===================================================== */

    const refreshed =
      await refreshGoogleToken(refreshToken);

    let accessToken =
      refreshed.access_token;

    const newExpiry =
      Number(refreshed.expires_in);

    const tokenExpiresAt =
      Number.isFinite(newExpiry) && newExpiry > 0
        ? new Date(
            Date.now() + newExpiry * 1000
          ).toISOString()
        : null;

    /* =====================================================
       11. ENCRYPT AND UPDATE ACCESS TOKEN
       ===================================================== */

    const encryptedAccessToken =
      await encryptToken(
        accessToken,
        encryptionKey
      );

    let encryptedRefreshToken:
      | {
          ciphertext: string;
          nonce: string;
        }
      | null = null;

    if (refreshed.refresh_token) {
      encryptedRefreshToken =
        await encryptToken(
          refreshed.refresh_token,
          encryptionKey
        );
    }

    const connectionUpdate: any = {
      access_token_ciphertext:
        encryptedAccessToken.ciphertext,

      access_token_nonce:
        encryptedAccessToken.nonce,

      token_expires_at:
        tokenExpiresAt,

      updated_at:
        new Date().toISOString(),
    };

    if (encryptedRefreshToken) {
      connectionUpdate.refresh_token_ciphertext =
        encryptedRefreshToken.ciphertext;

      connectionUpdate.refresh_token_nonce =
        encryptedRefreshToken.nonce;
    }

    if (refreshed.scope) {
      connectionUpdate.granted_scopes =
        refreshed.scope;
    }

    const {
      error: tokenUpdateError,
    } = await adminClient
      .from("user_google_connections")
      .update(connectionUpdate)
      .eq("user_id", userId);

    if (tokenUpdateError) {
      console.error(
        "GOOGLE TOKEN UPDATE ERROR:",
        tokenUpdateError
      );

      return errorResponse(
        "Unable to update your Google connection. Please reconnect your account.",
        500
      );
    }

    /* =====================================================
       12. FETCH GOOGLE FORM

       Google Forms API:
       GET https://forms.googleapis.com/v1/forms/{formId}
       ===================================================== */

    const formResponse = await fetch(
      `https://forms.googleapis.com/v1/forms/${encodeURIComponent(formId)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );

    const formData = await formResponse.json();

    if (!formResponse.ok) {

      if (formResponse.status === 403) {
        return errorResponse(
          "Google denied access to this Form. Ensure the connected Google account has access to the Form and the Google Forms API is enabled.",
          403
        );
      }

      if (formResponse.status === 404) {
        return errorResponse(
          "Google Form not found. Check the Form link and ensure it belongs to a Form accessible by your connected Google account.",
          404
        );
      }

      console.error(
        "GOOGLE FORMS API ERROR:",
        formData.error || formData
      );

      return errorResponse(
        "Unable to retrieve the Google Form. Please try again.",
        formResponse.status >= 400 &&
          formResponse.status < 600
          ? formResponse.status
          : 502
      );
    }

    /* =====================================================
       13. PARSE FORM ITEMS
       ===================================================== */

    const items = Array.isArray(formData.items)
      ? formData.items
      : [];

    await persistQuestionImages(items, accessToken, adminClient, examId);
    const parsed = parseFormItems(items);

    /* =====================================================
       14. CALCULATE TOTAL MARKS
       ===================================================== */

    const totalMarks = parsed.extracted.reduce(
      (sum, question) => sum + question.marks,
      0
    );

    /* =====================================================
       15. RETURN PREVIEW DATA

       Correct answers are intentionally returned here because
       this endpoint is teacher-only. Student-facing endpoints
       must never return correct_option_index.
       ===================================================== */

    return jsonResponse({
      success: true,

      message:
        "Google Form extracted successfully.",

      examination: {
        id: examination.id,
        title: examination.title,
        subject: examination.subject,
      },

      google_form: {
        id: formData.formId || formId,
        title: formData.info?.title || "Untitled Google Form",
        description:
          formData.info?.description || "",
        responder_uri:
          formData.responderUri || null,
      },

      extraction: {
        total_form_items: parsed.totalItems,
        extracted_question_count:
          parsed.extracted.length,
        candidate_identity_field_count:
          parsed.candidate_fields.length,
        unsupported_question_count:
          parsed.unsupported.length,
        total_marks: totalMarks,
      },

      candidate_fields: parsed.candidate_fields,
      text_fields: parsed.text_fields,

      questions: parsed.extracted,

      unsupported_items: parsed.unsupported,

      preview_only: true,

      saved_to_database: false,
    });

  } catch (error) {

    /* =====================================================
       GENERAL ERROR HANDLING
       ===================================================== */

    console.error(
      "GOOGLE FORMS EXTRACTION ERROR:",
      error instanceof Error
        ? error.message
        : "Unknown error"
    );

    if (
      error instanceof Error &&
      error.message === "GOOGLE_TOKEN_REFRESH_FAILED"
    ) {
      return errorResponse(
        "Unable to refresh your Google connection. Please disconnect and reconnect your Google account.",
        401
      );
    }

    return errorResponse(
      "An unexpected error occurred while extracting Google Form questions. Please try again.",
      500
    );
  }
});
