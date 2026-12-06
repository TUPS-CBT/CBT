(() => {
  "use strict";

  const SUPABASE_URL = "https://lbeogliqawtqigipwjuh.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_04oCQYdqSglFJLnMIHaNHQ_ENKeZyii";

  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    console.error("Supabase JS library did not load.");
    return;
  }

  window.supabaseClient = window.supabase.createClient(
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY,
    {
      auth: {
        storage: window.sessionStorage,
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: false
      }
    }
  );


  // Staff dashboards auto sign out after five minutes without activity.
  function installStaffIdleLogout(){
    const page=location.pathname.split("/").pop();
    if(!["admin-dashboard.html","staff-dashboard.html","teacher-dashboard.html"].includes(page))return;
    const limit=300000;let last=Date.now(),timer=null,done=false;
    const logout=()=>{if(done)return;done=true;clearTimeout(timer);sessionStorage.removeItem("tups_staff_profile");sessionStorage.removeItem("tups_last_dashboard");Promise.resolve(window.supabaseClient?.auth?.signOut()).finally(()=>location.replace("admin-login.html"));};
    const reset=()=>{if(done)return;last=Date.now();clearTimeout(timer);timer=setTimeout(logout,limit);};
    ["pointerdown","pointermove","keydown","scroll","touchstart","click"].forEach(e=>window.addEventListener(e,reset,{passive:true}));
    document.addEventListener("visibilitychange",()=>{if(!document.hidden&&Date.now()-last>=limit)logout();});
    reset();
  }
  installStaffIdleLogout();

  const STAFF_LOGIN_URL = `${SUPABASE_URL}/functions/v1/staff-login`;

  // Restore the previous workspace when an authenticated staff member
  // reaches the login page through browser Back navigation.
  async function restoreStaffDashboard() {
    const page = window.location.pathname.split("/").pop();
    if (page !== "admin-login.html") return;
    try {
      const { data, error } = await window.supabaseClient.auth.getSession();
      if (error || !data?.session) return;
      const { data: profile, error: profileError } = await window.supabaseClient
        .from("user_profiles")
        .select("role, admin_level, active")
        .eq("id", data.session.user.id)
        .single();
      if (profileError || !profile || profile.active !== true) {
        await window.supabaseClient.auth.signOut();
        sessionStorage.removeItem("tups_staff_profile");
        sessionStorage.removeItem("tups_last_dashboard");
        return;
      }
      const canAdmin = ["admin", "super_admin"].includes(profile.role) ||
        ["admin", "super_admin"].includes(profile.admin_level || "none");
      const canTeach = profile.role === "teacher";
      const last = sessionStorage.getItem("tups_last_dashboard");
      const destination = last === "staff-dashboard.html" && canTeach
        ? "staff-dashboard.html"
        : last === "admin-dashboard.html" && canAdmin
          ? "admin-dashboard.html"
          : canTeach ? "staff-dashboard.html" : canAdmin ? "admin-dashboard.html" : null;
      if (destination) window.location.replace(destination);
    } catch (error) {
      console.warn("Unable to restore the previous staff dashboard:", error);
    }
  }

  restoreStaffDashboard();
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) restoreStaffDashboard();
  });


  async function callStaffLogin(payload) {
    const response = await fetch(STAFF_LOGIN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": SUPABASE_PUBLISHABLE_KEY
      },
      body: JSON.stringify(payload)
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      throw new Error(data.message || data.error || "Authentication failed.");
    }
    return data;
  }

  async function verifyAdminCode({ adminCode, role, schoolCode }) {
    try {
      const data = await callStaffLogin({
        action: "verify_staff_code",
        staff_code: adminCode,
        school_code: schoolCode || "",
        role
      });
      return {
        success: true,
        staff: data.staff || null,
        message: data.message || "Access code verified."
      };
    } catch (error) {
      return { success: false, message: error.message };
    }
  }

  async function adminLogin({ adminCode, role, password, schoolCode }) {
    try {
      const data = await callStaffLogin({
        action: "login",
        staff_code: adminCode,
        school_code: schoolCode || "",
        role,
        password
      });

      const session = data.session;
      if (!session?.access_token || !session?.refresh_token) {
        throw new Error("The authentication session was not returned.");
      }

      const { error } = await window.supabaseClient.auth.setSession({
        access_token: session.access_token,
        refresh_token: session.refresh_token
      });
      if (error) throw error;

      const staff = data.staff || {};
      sessionStorage.setItem("tups_staff_profile", JSON.stringify({
        id: staff.id,
        full_name: staff.full_name,
        staff_code: staff.staff_code,
        role: staff.role,
        admin_level: staff.admin_level || "none",
        school_id: staff.school_id || null,
        school_code: staff.school_code || null,
        school_name: staff.school_name || null,
        is_platform_super_admin: staff.is_platform_super_admin === true
      }));

      return {
        success: true,
        staff,
        redirectUrl: staff.role === "teacher" && role !== "admin" ? "teacher-dashboard.html" : "admin-dashboard.html"
      };
    } catch (error) {
      return {
        success: false,
        message: error.message || "Unable to sign in."
      };
    }
  }

  window.LBISAuth = { verifyAdminCode, adminLogin };
})();