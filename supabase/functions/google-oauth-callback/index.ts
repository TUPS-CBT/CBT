
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — GOOGLE OAUTH CALLBACK
   Version 1.1

   PURPOSE:
   - Receive Google's OAuth callback.
   - Validate and consume the single-use OAuth state.
   - Exchange Google's authorization code for tokens.
   - Verify the connected Google account.
   - Encrypt Google access and refresh tokens.
   - Store encrypted tokens in Supabase.
   - Redirect the teacher to the LBIS Teacher Dashboard.

   SECURITY:
   - Google OAuth state is validated using SHA-256 Base64URL.
   - OAuth states are single-use and expire after 10 minutes.
   - Google tokens are encrypted using AES-256-GCM.
   - Raw Google tokens are never returned to the frontend.
   - Supabase service-role credentials remain server-side.

   DEPLOYMENT:
   - Verify JWT: OFF
   ========================================================= */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";

const DASHBOARD_URL =
  "https://lbis-cbt.github.io/PRI-LBIS-CBT/teacher-dashboard.html";

/* =========================================================
   SECRET HANDLING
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
    // The secret is already a plain string.
  }

  if (!value || typeof value !== "string") {
    throw new Error(`Invalid server secret: ${name}`);
  }

  return value.trim();
}

/* =========================================================
   BASE64URL ENCODING
   ========================================================= */

function base64Url(bytes: Uint8Array): string {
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
   BASE64 DECODING
   ========================================================= */

function base64ToBytes(value: string): Uint8Array {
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

/* =========================================================
   SHA-256 OAUTH STATE HASH

   IMPORTANT:
   This MUST match google-oauth-start.

   Both functions use SHA-256 followed by Base64URL.
   ========================================================= */

async function hashState(state: string): Promise<string> {
  const encoded = new TextEncoder().encode(state);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoded
  );

  return base64Url(new Uint8Array(digest));
}

/* =========================================================
   TOKEN ENCRYPTION KEY

   Expected key:
   - 32 bytes
   - Normally supplied as 64 hexadecimal characters.

   Base64/Base64URL encoded 32-byte keys are also accepted.
   ========================================================= */

function getEncryptionKeyBytes(value: string): Uint8Array {
  const trimmed = value.trim();

  let bytes: Uint8Array;

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    bytes = new Uint8Array(32);

    for (let i = 0; i < 32; i++) {
      bytes[i] = parseInt(
        trimmed.substring(i * 2, i * 2 + 2),
        16
      );
    }
  } else {
    bytes = base64ToBytes(trimmed);
  }

  if (bytes.length !== 32) {
    throw new Error(
      "GOOGLE_TOKEN_ENCRYPTION_KEY must represent exactly 32 bytes."
    );
  }

  return bytes;
}

/* =========================================================
   AES-256-GCM ENCRYPTION
   ========================================================= */

async function encryptToken(
  token: string,
  encryptionKey: CryptoKey
): Promise<{
  ciphertext: string;
  nonce: string;
}> {
  const nonce = crypto.getRandomValues(
    new Uint8Array(12)
  );

  const plaintext = new TextEncoder().encode(token);

  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce,
    },
    encryptionKey,
    plaintext
  );

  return {
    ciphertext: base64Url(
      new Uint8Array(encrypted)
    ),
    nonce: base64Url(nonce),
  };
}

/* =========================================================
   DASHBOARD REDIRECT
   ========================================================= */

function redirectToDashboard(
  status: "success" | "error",
  reason?: string
): Response {
  const url = new URL(DASHBOARD_URL);

  url.searchParams.set(
    "google_connection",
    status
  );

  if (reason) {
    url.searchParams.set(
      "reason",
      reason
    );
  }

  return Response.redirect(url.toString(), 302);
}

/* =========================================================
   MAIN CALLBACK
   ========================================================= */

Deno.serve(async (req: Request) => {

  /* Only Google GET callbacks are accepted. */

  if (req.method !== "GET") {
    return new Response(
      "Method not allowed.",
      { status: 405 }
    );
  }

  try {

    /* =====================================================
       1. LOAD SERVER CONFIGURATION
       ===================================================== */

    if (!SUPABASE_URL) {
      throw new Error("Supabase URL is not configured.");
    }

    const serviceRoleKey = getSecret(
      "SUPABASE_SECRET_KEYS"
    );

    const googleClientId = getSecret(
      "GOOGLE_CLIENT_ID"
    );

    const googleClientSecret = getSecret(
      "GOOGLE_CLIENT_SECRET"
    );

    const googleRedirectUri = getSecret(
      "GOOGLE_REDIRECT_URI"
    );

    const encryptionKeyValue = getSecret(
      "GOOGLE_TOKEN_ENCRYPTION_KEY"
    );

    const encryptionKeyBytes =
      getEncryptionKeyBytes(encryptionKeyValue);

    const encryptionKey = await crypto.subtle.importKey(
      "raw",
      encryptionKeyBytes,
      {
        name: "AES-GCM",
      },
      false,
      ["encrypt"]
    );

    /* =====================================================
       2. READ GOOGLE CALLBACK PARAMETERS
       ===================================================== */

    const callbackUrl = new URL(req.url);

    const authorizationCode =
      callbackUrl.searchParams.get("code");

    const rawState =
      callbackUrl.searchParams.get("state");

    const googleError =
      callbackUrl.searchParams.get("error");

    if (googleError) {
      console.error(
        "GOOGLE AUTHORIZATION ERROR:",
        googleError
      );

      return redirectToDashboard(
        "error",
        "google_authorization_denied"
      );
    }

    if (!authorizationCode || !rawState) {
      return redirectToDashboard(
        "error",
        "missing_oauth_parameters"
      );
    }

    /* =====================================================
       3. CREATE PRIVILEGED SUPABASE CLIENT
       ===================================================== */

    const adminClient = createClient(
      SUPABASE_URL,
      serviceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    /* =====================================================
       4. HASH AND VALIDATE OAUTH STATE

       This encoding now matches google-oauth-start.
       ===================================================== */

    const stateHash = await hashState(rawState);

    const {
      data: stateRecord,
      error: stateLookupError,
    } = await adminClient
      .from("google_oauth_states")
      .select("id, user_id, state_hash, expires_at")
      .eq("state_hash", stateHash)
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();

    if (stateLookupError) {
      console.error(
        "OAUTH STATE LOOKUP ERROR:",
        stateLookupError
      );

      return redirectToDashboard(
        "error",
        "state_validation_failed"
      );
    }

    if (!stateRecord) {
      return redirectToDashboard(
        "error",
        "invalid_or_expired_state"
      );
    }

    /* =====================================================
       5. CONSUME OAUTH STATE

       The state must not be reusable.
       ===================================================== */

    const {
      error: stateDeleteError,
    } = await adminClient
      .from("google_oauth_states")
      .delete()
      .eq("id", stateRecord.id);

    if (stateDeleteError) {
      console.error(
        "OAUTH STATE CONSUMPTION ERROR:",
        stateDeleteError
      );

      return redirectToDashboard(
        "error",
        "state_consumption_failed"
      );
    }

    const userId = stateRecord.user_id;

    /* =====================================================
       6. EXCHANGE AUTHORIZATION CODE FOR GOOGLE TOKENS
       ===================================================== */

    const tokenResponse = await fetch(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: {
          "Content-Type":
            "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          code: authorizationCode,
          client_id: googleClientId,
          client_secret: googleClientSecret,
          redirect_uri: googleRedirectUri,
          grant_type: "authorization_code",
        }),
      }
    );

    const tokenData = await tokenResponse.json();

    if (
      !tokenResponse.ok ||
      !tokenData.access_token
    ) {
      console.error(
        "GOOGLE TOKEN EXCHANGE FAILED:",
        tokenData.error || "Unknown token exchange error"
      );

      return redirectToDashboard(
        "error",
        "google_token_exchange_failed"
      );
    }

    const googleAccessToken =
      tokenData.access_token as string;

    const googleRefreshToken =
      typeof tokenData.refresh_token === "string"
        ? tokenData.refresh_token
        : null;

    /* =====================================================
       7. VERIFY GOOGLE ACCOUNT IDENTITY
       ===================================================== */

    const userInfoResponse = await fetch(
      "https://openidconnect.googleapis.com/v1/userinfo",
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${googleAccessToken}`,
        },
      }
    );

    const userInfo = await userInfoResponse.json();

    if (
      !userInfoResponse.ok ||
      !userInfo.sub ||
      !userInfo.email ||
      userInfo.email_verified !== true
    ) {
      console.error(
        "GOOGLE USER IDENTITY VERIFICATION FAILED:",
        userInfo.error || "Invalid Google identity response"
      );

      return redirectToDashboard(
        "error",
        "google_identity_verification_failed"
      );
    }

    const googleSub = userInfo.sub as string;

    const googleEmail =
      userInfo.email as string;

    /* =====================================================
       8. CHECK EXISTING CONNECTION

       Google may not return a new refresh token every time.
       Preserve an existing refresh token only when the
       Google account subject is the same.
       ===================================================== */

    const {
      data: existingConnection,
      error: existingConnectionError,
    } = await adminClient
      .from("user_google_connections")
      .select(
        "google_sub, refresh_token_ciphertext, refresh_token_nonce"
      )
      .eq("user_id", userId)
      .maybeSingle();

    if (existingConnectionError) {
      console.error(
        "EXISTING GOOGLE CONNECTION LOOKUP ERROR:",
        existingConnectionError
      );

      return redirectToDashboard(
        "error",
        "connection_lookup_failed"
      );
    }

    /* =====================================================
       9. ENCRYPT GOOGLE ACCESS TOKEN
       ===================================================== */

    const encryptedAccessToken = await encryptToken(
      googleAccessToken,
      encryptionKey
    );

    /* =====================================================
       10. ENCRYPT OR PRESERVE REFRESH TOKEN
       ===================================================== */

    let refreshCiphertext: string | null = null;

    let refreshNonce: string | null = null;

    if (googleRefreshToken) {

      const encryptedRefreshToken = await encryptToken(
        googleRefreshToken,
        encryptionKey
      );

      refreshCiphertext =
        encryptedRefreshToken.ciphertext;

      refreshNonce =
        encryptedRefreshToken.nonce;

    } else if (
      existingConnection &&
      existingConnection.google_sub === googleSub
    ) {

      refreshCiphertext =
        existingConnection.refresh_token_ciphertext;

      refreshNonce =
        existingConnection.refresh_token_nonce;
    }

    /* =====================================================
       11. CALCULATE TOKEN EXPIRY
       ===================================================== */

    const expiresIn = Number(tokenData.expires_in);

    const tokenExpiresAt =
      Number.isFinite(expiresIn) && expiresIn > 0
        ? new Date(
            Date.now() + expiresIn * 1000
          ).toISOString()
        : null;

    /* =====================================================
       12. STORE ENCRYPTED CONNECTION

       No raw Google tokens are stored.
       ===================================================== */

    const grantedScopes =
      typeof tokenData.scope === "string"
        ? tokenData.scope
        : null;

    const {
      error: upsertError,
    } = await adminClient
      .from("user_google_connections")
      .upsert(
        {
          user_id: userId,

          google_sub: googleSub,

          google_email: googleEmail,

          access_token_ciphertext:
            encryptedAccessToken.ciphertext,

          access_token_nonce:
            encryptedAccessToken.nonce,

          refresh_token_ciphertext:
            refreshCiphertext,

          refresh_token_nonce:
            refreshNonce,

          token_expires_at: tokenExpiresAt,

          granted_scopes: grantedScopes,

          connected_at: new Date().toISOString(),

          updated_at: new Date().toISOString(),
        },
        {
          onConflict: "user_id",
        }
      );

    if (upsertError) {
      console.error(
        "GOOGLE CONNECTION STORAGE ERROR:",
        upsertError
      );

      return redirectToDashboard(
        "error",
        "connection_storage_failed"
      );
    }

    /* =====================================================
       13. SUCCESS
       ===================================================== */

    console.log(
      "GOOGLE ACCOUNT CONNECTED SUCCESSFULLY:",
      {
        user_id: userId,
        google_email: googleEmail,
      }
    );

    return redirectToDashboard("success");

  } catch (error) {

    /* =====================================================
       14. GENERAL ERROR HANDLING
       ===================================================== */

    console.error(
      "GOOGLE OAUTH CALLBACK ERROR:",
      error instanceof Error
        ? error.message
        : "Unknown server error"
    );

    return redirectToDashboard(
      "error",
      "callback_processing_failed"
    );
  }
});
