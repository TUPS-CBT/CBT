(() => {
"use strict";
const $=id=>document.getElementById(id);
const layout=$("admin-layout"), notice=$("dashboard-message");
let context=null, activeSchoolId=null, registeredSchools=[];
let schoolsPage=1;const schoolsPageSize=20;
if(!layout)return;
if(window.matchMedia("(max-width:600px)").matches){$("unsupported-device").hidden=false;return;}
const setNotice=(s)=>{notice.textContent=s||""};
const label=p=>p.role==="teacher"?(p.admin_level==="super_admin"?"Teacher + Super Admin":p.admin_level==="admin"?"Teacher + Admin":"Teacher"):p.role==="super_admin"?"Super Administrator":p.role==="admin"?"Administrator":"Staff";
function showPanel(name){
 const pp=["platform-overview","school-management","school-administrators","platform-staff","school-settings"],pa=context?.profile?.role==="super_admin"&&!context.profile.school_id;
 if(pp.includes(name)&&!pa){setNotice("Only the TUPS platform Super Admin can open this section.");return;}
 if(name==="admin-password"&&!((context?.profile?.role==="admin"&&!!context.profile.school_id)||(context?.profile?.role==="super_admin"&&!context.profile.school_id))){setNotice("Only an authorised School Admin or Platform Super Admin can change their own account password here.");return;}
 if(pa&&!pp.includes(name)&&name!=="admin-password"&&!activeSchoolId){setNotice("Open a school workspace before managing school resources.");return;}
 document.querySelectorAll(".panel-view").forEach(p=>p.classList.toggle("active",p.id==="panel-"+name));
 document.querySelectorAll(".nav-button").forEach(b=>b.classList.toggle("active",b.dataset.panel===name));
 const active=document.querySelector('[data-panel="'+name+'"]');$("page-title").textContent=active?active.textContent.trim():(name==="platform-overview"?"Platform Overview":"Dashboard");setNotice("");
 if(name==="platform-overview")loadPlatformOverview();if(name==="school-management")loadSchools();if(name==="school-administrators")loadSchoolAdministrators();if(name==="platform-staff")loadPlatformStaff();if(name==="school-settings")loadSchoolSettings();
 if(name==="add-class")loadClasses();if(name==="add-student")loadStudentClasses();if(name==="manage-students")loadManageStudents();if(name==="teachers")loadTeachers();if(name==="live-candidates")loadLiveCandidates();if(name==="examinations")loadExamManagement();if(name==="results")loadResultsExams();
}
document.querySelectorAll("[data-panel]").forEach(b=>b.addEventListener("click",()=>showPanel(b.dataset.panel)));
async function session(){
 if(!window.supabaseClient){setNotice("Secure connection unavailable. Reload this page.");return null;}
 const timeout=(promise,ms,message)=>Promise.race([promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error(message)),ms))]);
 const paintProfile=p=>{
  $("staff-name").textContent=p.full_name||"Administrator";$("staff-code").textContent=p.staff_code||"—";
  $("staff-role").textContent=label(p);$("profile-role").textContent=label(p);
  $("top-user").textContent=p.full_name||p.staff_code||"Administrator";
  $("user-initials").textContent=(p.full_name||"LB").split(/\s+/).slice(0,2).map(x=>x[0]).join("").toUpperCase();
 };
 const cached=(()=>{try{return JSON.parse(sessionStorage.getItem("tups_staff_profile")||"null");}catch(_){return null;}})();
 try{
  const {data,error}=await timeout(window.supabaseClient.auth.getSession(),10000,"Authentication session check timed out.");
  if(error)throw error;
  if(!data?.session){location.replace("admin-login.html");return null;}
  let p=null;
  try{
   const result=await timeout(window.supabaseClient.from("user_profiles").select("id,full_name,staff_code,role,admin_level,active,school_id").eq("id",data.session.user.id).single(),10000,"Account profile check timed out.");
   if(result.error)throw result.error;
   p=result.data;
  }catch(profileError){
   if(cached?.id===data.session.user.id&&(["admin","super_admin"].includes(cached.role)||["admin","super_admin"].includes(cached.admin_level))){
    console.warn("LBIS profile refresh unavailable; using the signed-in profile for display. Protected actions remain server-authorized.",profileError);
    p={...cached,active:true};
    setNotice("Account details could not be refreshed right now. Protected actions will still be checked securely.");
   }else throw profileError;
  }
  if(!p||p.active===false){await window.supabaseClient.auth.signOut();sessionStorage.removeItem("tups_staff_profile");location.replace("admin-login.html");return null;}
  if(!(["admin","super_admin"].includes(p.role)||["admin","super_admin"].includes(p.admin_level||"none"))){location.replace("staff-dashboard.html");return null;}
  paintProfile(p);
  if(p.role==="teacher"){$("switch-teacher-dashboard").hidden=false;$("switch-teacher-dashboard").addEventListener("click",()=>location.assign("staff-dashboard.html"));}
  return {profile:p,session:data.session};
 }catch(error){
  console.error("LBIS dashboard account initialization failed:",error);
  setNotice((error?.message||"Account verification failed.")+" Please sign in again. If this continues, open the browser console and share the first red error.");
  $("top-user").textContent="Account verification failed";
  $("staff-role").textContent="Access not verified";
  return null;
 }
}
async function invokeAdminExaminations(body){
 const {data:sessionData,error:sessionError}=await window.supabaseClient.auth.getSession();
 if(sessionError)throw sessionError;
 const accessToken=sessionData?.session?.access_token;
 if(!accessToken)throw new Error("Your administrator session has expired. Please sign in again.");
 return invokeTenantFunction("admin-examinations",{
  body,
  headers:{Authorization:"Bearer "+accessToken}
 });
}
const tenantFunctionNames=new Set(["admin-students","admin-classes","admin-examinations","admin-live-candidates","admin-results","admin-exam-access","staff-management"]);
function invokeTenantFunction(name,options={}){
 if(tenantFunctionNames.has(name)&&context?.profile?.role==="super_admin"&&!context.profile.school_id){
  const selectedSchoolId=activeSchoolId||$("active-school-selector")?.value||sessionStorage.getItem("tups_active_school_id");
  if(selectedSchoolId){
   const body=options.body&&typeof options.body==="object"?options.body:{};
   options={...options,body:{...body,school_id:body.school_id||selectedSchoolId}};
  }
 }
 return window.supabaseClient.functions.invoke(name,options);
}
function updateSchoolWorkspaceLabel(){
 const school=registeredSchools.find(x=>x.id===activeSchoolId);
 const label=$("school-context-name");
 if(label)label.textContent=school?school.name.toUpperCase():(context?.profile?.school_id?"SCHOOL WORKSPACE":"TUPS CBT PLATFORM");
}
function selectSchoolWorkspace(schoolId){
 const school=registeredSchools.find(x=>x.id===schoolId&&x.status==="active");
 if(!school){setNotice("Select an active school workspace.");return;}
 activeSchoolId=school.id;
 sessionStorage.setItem("tups_active_school_id",school.id);
 const selector=$("active-school-selector");if(selector)selector.value=school.id;
 updateSchoolWorkspaceLabel();
 setPlatformMode(false);
 const ownersField=$("update-school-form-owners");if(ownersField)ownersField.value=(school.google_form_owner_emails||[]).join(", ");
 setNotice("Workspace switched to "+school.name+".");
 showPanel("overview");
 loadExaminations();
}
async function setSchoolStatus(schoolId,status,button){
 if(!schoolId)return;
 button.disabled=true;
 try{
  const {data,error}=await window.supabaseClient.functions.invoke("platform-schools",{body:{action:"set_school_status",school_id:schoolId,status}});
  if(error)throw error;
  if(!data?.success)throw new Error(data?.message||"School status could not be updated.");
  setNotice(data.message||"School status updated.");
  await loadSchools();
 }catch(error){setNotice(error.message||"Unable to update school status.");}
 finally{button.disabled=false;}
}
function renderSchoolsTable(){const body=$("schools-table-body");if(!body)return;body.replaceChildren();const totalPages=Math.max(1,Math.ceil(registeredSchools.length/schoolsPageSize));schoolsPage=Math.min(Math.max(1,schoolsPage),totalPages);const pageRows=registeredSchools.slice((schoolsPage-1)*schoolsPageSize,schoolsPage*schoolsPageSize);if(!registeredSchools.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=6;td.className="table-empty";td.textContent="No schools have been registered. Use the form above to create the first school.";tr.appendChild(td);body.appendChild(tr);}else pageRows.forEach(school=>{const tr=document.createElement("tr");[school.name,school.code,school.status,(school.google_form_owner_emails||[]).join(", ")||"Not configured",String(school.created_at?new Date(school.created_at).toLocaleDateString():"—")].forEach(value=>{const td=document.createElement("td");td.textContent=value;tr.appendChild(td);});const action=document.createElement("td");if(school.status==="active"){const use=document.createElement("button");use.type="button";use.className="secondary-button";use.textContent="Open Workspace";use.addEventListener("click",()=>selectSchoolWorkspace(school.id));action.appendChild(use);}const status=document.createElement("button");status.type="button";status.className="secondary-button";status.textContent=school.status==="suspended"?"Activate":"Suspend";status.addEventListener("click",()=>setSchoolStatus(school.id,school.status==="suspended"?"active":"suspended",status));action.appendChild(status);tr.appendChild(action);body.appendChild(tr);});const info=$("schools-page-info");if(info)info.textContent="Page "+schoolsPage+" of "+totalPages+" · "+registeredSchools.length+" schools";const prev=$("schools-prev"),next=$("schools-next");if(prev)prev.disabled=schoolsPage<=1;if(next)next.disabled=schoolsPage>=totalPages;}
async function loadSchools(){const body=$("schools-table-body"),selector=$("active-school-selector"),refresh=$("refresh-schools");if(!body)return;if(refresh){refresh.disabled=true;refresh.textContent="Loading…";}body.innerHTML='<tr><td colspan="6" class="table-empty">Loading registered schools…</td></tr>';try{let all=[],page=1,total=0;do{const {data,error}=await window.supabaseClient.functions.invoke("platform-schools",{body:{action:"list_schools",page,limit:100}});if(error)throw error;if(!data?.success)throw new Error(data?.message||"Schools could not be loaded.");const rows=data.schools||[];all=all.concat(rows);total=Number(data.total||0);page++;if(!rows.length)break;}while(all.length<total);registeredSchools=all;populateSchoolAdminSelect();const settingsSelect=$("school-settings-school-select");if(settingsSelect){const old=settingsSelect.value;settingsSelect.replaceChildren(new Option("Choose a school",""));registeredSchools.forEach(school=>settingsSelect.add(new Option(school.name+" ("+school.code+")",school.id)));if(registeredSchools.some(school=>school.id===old))settingsSelect.value=old;}if(selector){const previous=activeSchoolId||sessionStorage.getItem("tups_active_school_id")||"";selector.replaceChildren(new Option("Select school workspace",""));registeredSchools.filter(school=>school.status==="active").forEach(school=>selector.add(new Option(school.name+" ("+school.code+")",school.id)));if(registeredSchools.some(school=>school.id===previous&&school.status==="active"))activeSchoolId=previous;else{activeSchoolId=null;sessionStorage.removeItem("tups_active_school_id");}selector.value=activeSchoolId||"";selector.hidden=false;}updateSchoolWorkspaceLabel();const selectedSchool=registeredSchools.find(school=>school.id===activeSchoolId),ownersField=$("update-school-form-owners");if(ownersField)ownersField.value=(selectedSchool?.google_form_owner_emails||[]).join(", ");renderSchoolsTable();}catch(error){body.innerHTML='<tr><td colspan="6" class="table-empty"></td></tr>';body.querySelector("td").textContent=error.message||"Unable to load schools.";setNotice(error.message||"School management could not be loaded.");}finally{if(refresh){refresh.disabled=false;refresh.textContent="Refresh Schools";}}}
$("schools-prev")?.addEventListener("click",()=>{schoolsPage--;renderSchoolsTable();});
$("schools-next")?.addEventListener("click",()=>{schoolsPage++;renderSchoolsTable();});

$("create-school-form")?.addEventListener("submit",async event=>{
 event.preventDefault();
 const form=event.currentTarget,button=$("create-school-button"),values=Object.fromEntries(new FormData(form).entries());
 button.disabled=true;button.textContent="Creating School…";
 try{
  const {data,error}=await window.supabaseClient.functions.invoke("platform-schools",{body:{action:"create_school",name:values.name,code:String(values.code||"").trim().toUpperCase(),contact_email:values.contact_email,contact_phone:values.contact_phone,google_form_owner_emails:values.google_form_owner_emails}});
  if(error)throw error;
  if(!data?.success)throw new Error(data?.message||"School could not be created.");
  form.reset();setNotice(data.message||"School created.");
  await loadSchools();
  if(data.school?.id)selectSchoolWorkspace(data.school.id);
 }catch(error){setNotice(error.message||"Unable to create school.");}
 finally{button.disabled=false;button.textContent="Create School";}
});
$("refresh-schools")?.addEventListener("click",loadSchools);
$("update-school-form-owners-form")?.addEventListener("submit",async event=>{
 event.preventDefault();
 if(!activeSchoolId){setNotice("Select an active school workspace first.");return;}
 const button=$("update-school-form-owners-button"),owners=$("update-school-form-owners").value;
 button.disabled=true;button.textContent="Saving…";
 try{
  const {data,error}=await window.supabaseClient.functions.invoke("platform-schools",{body:{action:"set_school_google_form_owners",school_id:activeSchoolId,google_form_owner_emails:owners}});
  if(error)throw error;
  if(!data?.success)throw new Error(data?.message||"Google Form owner allowlist could not be updated.");
  setNotice(data.message||"Approved Google Form owners updated.");
  await loadSchools();
  const selected=registeredSchools.find(s=>s.id===activeSchoolId);
  if(selected)$("update-school-form-owners").value=(selected.google_form_owner_emails||[]).join(", ");
 }catch(error){setNotice(error.message||"Unable to update Google Form owners.");}
 finally{button.disabled=false;button.textContent="Save Form Owner Allowlist";}
});
$("create-school-admin-form")?.addEventListener("submit",async event=>{
 event.preventDefault();
 if(!activeSchoolId){setNotice("Select an active school workspace before creating its administrator.");return;}
 const form=event.currentTarget,button=$("create-school-admin-button"),values=Object.fromEntries(new FormData(form).entries());
 button.disabled=true;button.textContent="Creating Administrator…";
 try{
  const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"create_staff",full_name:values.full_name,staff_code:values.staff_code,email:values.email,password:values.password,role:"admin",school_id:activeSchoolId}});
  if(error)throw error;
  if(!data||data.success===false)throw new Error(data?.message||data?.error||"School administrator account could not be created.");
  form.reset();setNotice(data.message||"School administrator account created. Share the School Code and temporary login details securely.");await loadSchoolAdministrators();
 }catch(error){setNotice(error.message||"Unable to create the school administrator account.");}
 finally{button.disabled=false;button.textContent="Create School Admin Account";}
});
$("active-school-selector")?.addEventListener("change",event=>{if(event.target.value){selectSchoolWorkspace(event.target.value);setPlatformMode(false);}else{activeSchoolId=null;sessionStorage.removeItem("tups_active_school_id");setPlatformMode(true);showPanel("platform-overview");}});

function setPlatformMode(on){layout.classList.toggle("platform-mode",on);layout.classList.toggle("workspace-mode",!on);$("return-platform-top").hidden=on;$("return-platform-control").hidden=on;["school-management-nav","school-administrators-nav","platform-staff-nav","school-settings-nav","platform-overview-nav","platform-admin-password-nav"].forEach(id=>$(id).hidden=!on);$("active-school-selector").hidden=false;document.querySelectorAll(".platform-only").forEach(x=>x.hidden=!on);document.querySelectorAll(".workspace-only").forEach(x=>x.hidden=on);if(on){$("school-context-name").textContent="TUPS CBT PLATFORM";$("active-school-selector").value="";const e=document.querySelector(".welcome-row .eyebrow"),p=document.querySelector(".welcome-row p:not(.eyebrow)");if(e)e.textContent="TUPS PLATFORM ADMINISTRATION";if(p)p.textContent="Manage schools, school administrators and platform access from one central control centre.";}else{updateSchoolWorkspaceLabel();const e=document.querySelector(".welcome-row .eyebrow"),p=document.querySelector(".welcome-row p:not(.eyebrow)");if(e)e.textContent="SCHOOL ADMINISTRATION WORKSPACE";if(p)p.textContent="Manage this school’s staff, examinations and candidate activity."; }}
function platformCell(row,v){const td=document.createElement("td");td.textContent=v??"—";row.appendChild(td);}
function renderPlatformPreview(){const body=$("platform-schools-preview");if(!body)return;body.replaceChildren();if(!registeredSchools.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=5;td.className="table-empty";td.textContent="No schools registered yet.";tr.appendChild(td);body.appendChild(tr);return;}registeredSchools.slice(0,8).forEach(s=>{const tr=document.createElement("tr");platformCell(tr,s.name);platformCell(tr,s.code);platformCell(tr,s.status);platformCell(tr,s.created_at?new Date(s.created_at).toLocaleDateString():"—");const td=document.createElement("td"),b=document.createElement("button");b.type="button";b.className="secondary-button";b.textContent=s.status==="active"?"Open Workspace":"Unavailable";b.disabled=s.status!=="active";b.onclick=()=>selectSchoolWorkspace(s.id);td.appendChild(b);tr.appendChild(td);body.appendChild(tr);});}
async function loadPlatformOverview(){try{if(!registeredSchools.length)await loadSchools();const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"list_staff",page:1,limit:100}});if(error)throw error;if(!data||data.success===false)throw Error(data?.error||data?.message||"Unable to load platform staff.");$("platform-school-total").textContent=String(registeredSchools.length);$("platform-school-active").textContent=String(registeredSchools.filter(s=>s.status==="active").length);$("platform-school-suspended").textContent=String(registeredSchools.filter(s=>s.status==="suspended").length);$("platform-admin-total").textContent=String((data.staff||[]).filter(s=>s.role==="super_admin"&&!s.school_id).length);renderPlatformPreview();}catch(e){setNotice(e.message||"Unable to load platform overview.");}}
async function managePlatformStaffAction(action,staffId,extra={}){const {data,error}=await invokeTenantFunction("staff-management",{body:{action,staff_id:staffId,...extra}});if(error)throw error;if(!data||data.success===false)throw new Error(data?.error||data?.message||"The account action could not be completed.");return data;}
async function platformStaffAction(staff,action){try{
 if(action==="edit"){const full_name=prompt("Update full name:",staff.full_name||"");if(full_name===null)return;const staff_code=prompt("Update staff code:",staff.staff_code||"");if(staff_code===null)return;const email=prompt("Update email address:",staff.email||"");if(email===null)return;if(!full_name.trim()||!staff_code.trim()||!email.trim())throw new Error("All profile fields are required.");await managePlatformStaffAction("update_staff_profile",staff.id,{full_name:full_name.trim(),staff_code:staff_code.trim().toUpperCase(),email:email.trim()});setNotice("Staff profile updated.");}
 else if(action==="password"){const password=prompt("Enter a new temporary password (at least 12 characters):");if(password===null)return;if(password.length<12)throw new Error("Password must be at least 12 characters.");const confirmation=prompt("Re-enter the new temporary password to confirm:");if(confirmation===null)return;if(confirmation!==password)throw new Error("The password confirmation does not match.");if(!confirm("Reset this staff account password now?"))return;await managePlatformStaffAction("reset_staff_password",staff.id,{new_password:password,school_id:staff.school_id||null});setNotice("Password reset successfully. Share the new credential securely.");}
 else if(action==="status"){const next=staff.active?"deactivate_staff":"reactivate_staff";const verb=staff.active?"deactivate":"reactivate";if(!confirm("Are you sure you want to "+verb+" "+staff.full_name+"'s account?"))return;const result=await managePlatformStaffAction(next,staff.id);setNotice(result.message||"Account status updated.");}
 if(staff.school_id){await loadSchoolAdministrators();}else{await loadPlatformStaff();await loadPlatformOverview();}
 }catch(error){setNotice(error.message||"Unable to manage staff account.");}}
function renderPlatformStaffRows(id,rows,empty){const body=$(id);if(!body)return;body.replaceChildren();if(!rows.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=7;td.className="table-empty";td.textContent=empty;tr.appendChild(td);body.appendChild(tr);return;}rows.forEach(staff=>{const tr=document.createElement("tr");platformCell(tr,staff.full_name);platformCell(tr,staff.staff_code);platformCell(tr,staff.email||"—");platformCell(tr,staff.role==="super_admin"?"Platform Super Admin":staff.admin_level==="admin"?"Teacher + Admin":"School Admin");platformCell(tr,staff.active?"Active":"Inactive");platformCell(tr,staff.created_at?new Date(staff.created_at).toLocaleDateString():"—");const actions=document.createElement("td"),isProtectedTupsAdmin=String(staff.staff_code||"").trim().toUpperCase()==="TUPSADMIN"&&staff.role==="super_admin"&&!staff.school_id,isPlatformStaffTarget=staff.role==="super_admin"&&!staff.school_id,isTupsAdminActor=String(context?.profile?.staff_code||"").trim().toUpperCase()==="TUPSADMIN"&&context?.profile?.role==="super_admin"&&!context.profile.school_id,isOwnAccount=staff.id===context?.user?.id||staff.id===context?.profile?.id;for(const [action,label] of [["edit","Edit"],...(!isProtectedTupsAdmin&&(!isPlatformStaffTarget||isTupsAdminActor)?[["password","Reset Password"]]:[]),...(!isProtectedTupsAdmin?[["status",staff.active?"Deactivate":"Reactivate"]]:[])]){const button=document.createElement("button");button.type="button";button.className="secondary-button";button.textContent=label;button.addEventListener("click",()=>platformStaffAction(staff,action));actions.appendChild(button);actions.appendChild(document.createTextNode(" "));}if(isProtectedTupsAdmin){const note=document.createElement("small");note.textContent="Protected account — use Change My Password.";actions.appendChild(note);}if(isOwnAccount){const note=document.createElement("small");note.textContent="Your account";actions.appendChild(note);const statusButton=[...actions.querySelectorAll("button")].find(b=>b.textContent==="Deactivate"||b.textContent==="Reactivate");if(statusButton)statusButton.disabled=true;}tr.appendChild(actions);body.appendChild(tr);});}
function populateSchoolAdminSelect(){const sel=$("school-admin-school-select");if(!sel)return;const prev=sel.value;sel.replaceChildren(new Option("Choose a school",""));registeredSchools.forEach(s=>sel.add(new Option(s.name+" ("+s.code+")",s.id)));if(registeredSchools.some(s=>s.id===prev))sel.value=prev;}
async function loadSchoolAdministrators(){const id=$("school-admin-school-select")?.value||"";if(!id){$("school-admin-create-wrap").hidden=true;renderPlatformStaffRows("school-admins-table-body",[],"Choose a school to view its administrators.");return;}activeSchoolId=id;$("school-admin-create-wrap").hidden=false;const school=registeredSchools.find(s=>s.id===id);$("school-admin-list-caption").textContent="Administrator accounts assigned to "+(school?.name||"the selected school")+".";try{const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"list_staff",school_id:id,page:1,limit:100}});if(error)throw error;if(!data||data.success===false)throw Error(data?.error||data?.message||"Unable to list school staff.");renderPlatformStaffRows("school-admins-table-body",(data.staff||[]).filter(staff=>staff.role==="admin"||staff.admin_level==="admin"),"No school administrators registered.");}catch(e){renderPlatformStaffRows("school-admins-table-body",[],e.message||"Unable to load administrators.");}}
async function loadSchoolSettings(){if(!registeredSchools.length)await loadSchools();const select=$("school-settings-school-select"),form=$("school-settings-form"),status=$("school-settings-status");if(!select||!form)return;const previous=select.value;select.replaceChildren(new Option("Choose a school",""));registeredSchools.forEach(school=>select.add(new Option(school.name+" ("+school.code+")",school.id)));if(previous&&registeredSchools.some(s=>s.id===previous))select.value=previous;else if(registeredSchools.length===1)select.value=registeredSchools[0].id;if(!select.value){status.textContent="Choose a school to load its saved settings.";return;}await fetchSchoolSettings();}
async function fetchSchoolSettings(){const select=$("school-settings-school-select"),form=$("school-settings-form"),status=$("school-settings-status"),schoolId=select?.value;if(!schoolId){status.textContent="Choose a school first.";return;}status.textContent="Loading school settings…";try{const {data,error}=await window.supabaseClient.functions.invoke("platform-schools",{body:{action:"get_school_settings",school_id:schoolId}});if(error)throw error;if(!data?.success)throw new Error(data?.message||"Unable to load school settings.");const settings=data.settings||{},value=k=>settings[k]&&typeof settings[k]==="object"&&"value" in settings[k]?settings[k].value:settings[k];form.elements.academic_year.value=value("academic_year")||"";form.elements.current_term.value=value("current_term")||"";form.elements.timezone.value=value("timezone")||"Africa/Lagos";form.elements.default_exam_duration_minutes.value=value("default_exam_duration_minutes")??0;form.elements.results_visibility.value=String(value("results_visibility")===true);status.textContent="Settings loaded for "+data.school.name+" ("+data.school.code+").";}catch(error){status.textContent=error.message||"Unable to load school settings.";}}
$("school-settings-school-select")?.addEventListener("change",fetchSchoolSettings);
$("school-settings-form")?.addEventListener("submit",async event=>{event.preventDefault();const form=event.currentTarget,schoolId=$("school-settings-school-select").value,button=$("save-school-settings-button");if(!schoolId){setNotice("Choose a school before saving settings.");return;}const settings={academic_year:form.elements.academic_year.value.trim(),current_term:form.elements.current_term.value,timezone:form.elements.timezone.value.trim()||"Africa/Lagos",default_exam_duration_minutes:Number(form.elements.default_exam_duration_minutes.value),results_visibility:form.elements.results_visibility.value==="true"};button.disabled=true;button.textContent="Saving…";try{const {data,error}=await window.supabaseClient.functions.invoke("platform-schools",{body:{action:"save_school_settings",school_id:schoolId,settings}});if(error)throw error;if(!data?.success)throw new Error(data?.message||"School settings could not be saved.");$("school-settings-status").textContent=data.message||"School settings saved.";setNotice(data.message||"School settings saved.");}catch(error){$("school-settings-status").textContent=error.message||"Unable to save school settings.";}finally{button.disabled=false;button.textContent="Save School Settings";}});
async function loadPlatformStaff(){activeSchoolId=null;try{const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"list_staff",page:1,limit:100}});if(error)throw error;if(!data||data.success===false)throw Error(data?.error||data?.message||"Unable to list platform staff.");renderPlatformStaffRows("platform-staff-table-body",(data.staff||[]).filter(staff=>staff.role==="super_admin"&&!staff.school_id),"No platform Super Admin accounts found.");}catch(e){renderPlatformStaffRows("platform-staff-table-body",[],e.message||"Unable to load platform staff.");}}
$("school-admin-school-select")?.addEventListener("change",loadSchoolAdministrators);$("refresh-school-admins")?.addEventListener("click",loadSchoolAdministrators);$("refresh-platform-staff")?.addEventListener("click",loadPlatformStaff);$("platform-refresh")?.addEventListener("click",async()=>{await loadSchools();await loadPlatformOverview();});
const backToPlatform=()=>{activeSchoolId=null;sessionStorage.removeItem("tups_active_school_id");setPlatformMode(true);showPanel("platform-overview");};$("return-platform-top")?.addEventListener("click",backToPlatform);$("return-platform-control")?.addEventListener("click",backToPlatform);
$("create-platform-admin-form")?.addEventListener("submit",async e=>{e.preventDefault();const form=e.currentTarget,button=$("create-platform-admin-button"),v=Object.fromEntries(new FormData(form).entries());button.disabled=true;button.textContent="Creating…";try{const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"create_staff",full_name:v.full_name,staff_code:v.staff_code,email:v.email,password:v.password,role:"super_admin"}});if(error)throw error;if(!data||data.success===false)throw Error(data?.error||data?.message||"Platform Super Admin creation failed.");form.reset();setNotice(data.message||"Platform Super Admin created.");await loadPlatformStaff();await loadPlatformOverview();}catch(e){setNotice(e.message||"Unable to create platform Super Admin.");}finally{button.disabled=false;button.textContent="Create Platform Super Admin";}});

const examBody=$("exam-table-body");
function renderExamRows(rows){
 examBody.replaceChildren();
 if(!Array.isArray(rows)||rows.length===0){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=6;td.className="table-empty";td.textContent="No examinations are currently available.";tr.appendChild(td);examBody.appendChild(tr);return;}
 rows.forEach(exam=>{
  const tr=document.createElement("tr"),subject=document.createElement("td"),klass=document.createElement("td"),controls=document.createElement("td"),status=document.createElement("td"),questions=document.createElement("td"),count=document.createElement("td");
  subject.textContent=exam.subject||exam.title||"—";klass.textContent=exam.class_name||exam.class_label||"—";
  const accepting=exam.accepts_new_candidates===true,canStart=["ready","active","completed"].includes(String(exam.status||"").toLowerCase()),questionCount=Number(exam.extracted_question_count||0);
  const wrap=document.createElement("div");wrap.className="exam-controls";const action=document.createElement("button");action.type="button";action.className="exam-action "+(accepting?"close":"start");action.textContent=accepting?"Close to New Candidates":questionCount>0?"Start Exam":"Questions Required";action.disabled=!canStart||(!accepting&&questionCount<1);if(!accepting&&questionCount<1)action.title="Import and save questions before opening this examination.";action.addEventListener("click",()=>setExamEntry(exam.id,!accepting,action));wrap.appendChild(action);controls.appendChild(wrap);
  const pill=document.createElement("span");pill.className="exam-status "+String(exam.status||"draft").toLowerCase();pill.textContent=String(exam.status||"draft").replaceAll("_"," ");status.appendChild(pill);
  questions.textContent=questionCount.toLocaleString();count.textContent=Number(exam.candidate_count??exam.candidates_count??0).toLocaleString();
  [subject,klass,controls,status,questions,count].forEach(td=>tr.appendChild(td));examBody.appendChild(tr);
 });
}
async function loadExaminations(){
 if(!context)return;const btn=$("refresh-examinations");btn.disabled=true;btn.textContent="Refreshing…";
 const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=5;td.className="table-empty";td.textContent="Loading examination records…";tr.appendChild(td);examBody.replaceChildren(tr);
 try{const {data,error}=await invokeAdminExaminations({action:"list_examinations"});if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||"Examination records could not be loaded.");renderExamRows(data.examinations||data.data||[]);}
 catch(err){const row=document.createElement("tr"),cell=document.createElement("td");cell.colSpan=5;cell.className="table-empty";cell.textContent="The examination table is ready, but its secure data service has not yet been deployed. Records and controls will become available after that service is connected.";row.appendChild(cell);examBody.replaceChildren(row);console.warn("LBIS examinations could not be loaded:",err);}
 finally{btn.disabled=false;btn.textContent="Refresh Examinations";}
}
async function setExamEntry(examId,accepting,button){
 button.disabled=true;const original=button.textContent;button.textContent="Saving…";
 try{const {data,error}=await invokeAdminExaminations({action:"set_candidate_entry",exam_id:examId,accepts_new_candidates:accepting});if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||"Exam setting was not updated.");setNotice(data.message||"Examination entry setting updated.");await loadExaminations();if($("panel-examinations")?.classList.contains("active"))await loadExamManagement();}
 catch(err){setNotice(err.message||"Unable to update examination entry.");button.disabled=false;button.textContent=original;}
}


let managementExams=[],managementCandidates=[],selectedManagementExam=null;
function safeCell(value){const td=document.createElement("td");td.textContent=value??"—";return td;}
function renderManagementExams(){
 const body=$("management-exam-body");body.replaceChildren();
 if(!managementExams.length){const tr=document.createElement("tr"),td=safeCell("No examinations found.");td.colSpan=8;td.className="table-empty";tr.appendChild(td);body.appendChild(tr);return;}
 managementExams.forEach(exam=>{
  const tr=document.createElement("tr"),title=safeCell(exam.subject||exam.title||"—"),klass=safeCell(exam.class_label||exam.class_name||"—"),status=safeCell(String(exam.status||"—").replaceAll("_"," ")),questions=safeCell(String(Number(exam.extracted_question_count||0))),entry=safeCell(exam.accepts_new_candidates?"Open":"Closed"),count=safeCell(String(exam.candidate_count??0)),attempted=safeCell(String(exam.attempted_count??0)),action=safeCell("");
  const questionCount=Number(exam.extracted_question_count||0),btn=document.createElement("button");btn.type="button";btn.className="exam-action "+(exam.accepts_new_candidates?"close":"start");btn.textContent=exam.accepts_new_candidates?"Close Entry":questionCount>0?"Open / Reopen":"Questions Required";btn.disabled=!["ready","active","completed"].includes(String(exam.status||"").toLowerCase())||(!exam.accepts_new_candidates&&questionCount<1);if(!exam.accepts_new_candidates&&questionCount<1)btn.title="Import and save questions before opening this examination.";btn.addEventListener("click",()=>setExamEntry(exam.id,!exam.accepts_new_candidates,btn));action.appendChild(btn);
  [title,klass,status,questions,entry,count,attempted,action].forEach(x=>tr.appendChild(x));body.appendChild(tr);
 });
 const select=$("exam-candidate-select"),previous=select.value;select.replaceChildren(new Option("Choose an examination",""));
 managementExams.forEach(e=>select.add(new Option((e.subject||e.title||"Examination")+" — "+(e.class_label||e.class_name||"Class"),e.id)));
 if(managementExams.some(e=>e.id===previous))select.value=previous;
}
async function loadExamManagement(){
 if(!context)return;
 const body=$("management-exam-body"),btn=$("refresh-exam-management");
 if(btn){btn.disabled=true;btn.textContent="Loading…";}
 body.innerHTML='<tr><td colspan="8" class="table-empty">Loading examination records…</td></tr>';
 try{
  const {data,error}=await invokeAdminExaminations({action:"list_examinations"});
  if(error)throw error;if(!data||data.success!==true)throw new Error(data?.message||"Examination records could not be loaded.");
  managementExams=data.examinations||[];renderManagementExams();
  if($("exam-candidate-select").value)await loadExamCandidates($("exam-candidate-select").value);
 }catch(err){body.innerHTML='<tr><td colspan="8" class="table-empty"></td></tr>';body.querySelector("td").textContent=err.message||"Unable to load examinations.";setNotice(err.message||"Examination management could not be loaded.");}
 finally{if(btn){btn.disabled=false;btn.textContent="Refresh Examinations";}}
}
async function loadExamCandidates(examId){
 const body=$("exam-candidates-body");selectedManagementExam=examId;managementCandidates=[];
 if(!examId){body.innerHTML='<tr><td colspan="7" class="table-empty">Choose an examination above.</td></tr>';return;}
 body.innerHTML='<tr><td colspan="7" class="table-empty">Loading candidate attempts…</td></tr>';
 try{
  const {data,error}=await invokeAdminExaminations({action:"list_exam_candidates",exam_id:examId});
  if(error)throw error;if(!data||data.success!==true)throw new Error(data?.message||"Candidate histories could not be loaded.");
  managementCandidates=data.candidates||[];renderExamCandidates();
 }catch(err){body.innerHTML='<tr><td colspan="7" class="table-empty"></td></tr>';body.querySelector("td").textContent=err.message||"Unable to load candidate histories.";}
}
function renderExamCandidates(){
 const body=$("exam-candidates-body");body.replaceChildren();
 if(!managementCandidates.length){body.innerHTML='<tr><td colspan="8" class="table-empty">No candidates are registered in this examination class.</td></tr>';return;}
 managementCandidates.forEach(record=>{
  const s=record.student||{},attempts=record.attempts||[],auths=record.authorizations||[],pending=auths.find(a=>a.status==="pending"),latest=[...attempts].sort((a,b)=>Number(b.attempt_number)-Number(a.attempt_number))[0];
  const tr=document.createElement("tr"),name=s.full_name||"—",admission=s.admission_number||"—",active=s.active===false?"Inactive":"Active";
  const attemptsText=attempts.length?attempts.length+" attempt(s)":"No attempt";
  const result=latest?(String(latest.status||"").replaceAll("_"," ")+" • "+(latest.score===null||latest.score===undefined?"Score pending":Number(latest.score).toFixed(2))):"Not attempted";
  const approval=pending?"Approved — pending use":auths.length?String(auths[0].status||"").replaceAll("_"," "):"None";
  const action=safeCell("");
  const view=document.createElement("button");view.type="button";view.className="secondary-button";view.textContent="History";view.addEventListener("click",()=>showCandidateHistory(record));
  action.appendChild(view);
  if(pending){const revoke=document.createElement("button");revoke.type="button";revoke.className="secondary-button";revoke.textContent="Revoke";revoke.addEventListener("click",()=>revokeCandidateRetake(pending));action.appendChild(revoke);}
  else if(attempts.length&&s.active!==false&&!attempts.some(a=>a.status==="in_progress")){const authorize=document.createElement("button");authorize.type="button";authorize.className="exam-action start";authorize.textContent="Authorise Retake";authorize.addEventListener("click",()=>authorizeCandidateRetake(s));action.appendChild(authorize);}
  [safeCell(name),safeCell(admission),safeCell(active),safeCell(attemptsText),safeCell(result),safeCell(approval),action].forEach(x=>tr.appendChild(x));body.appendChild(tr);
 });
}
function showCandidateHistory(record){
 const s=record.student||{},attempts=record.attempts||[],auths=record.authorizations||[];
 $("exam-history-title").textContent=s.full_name||"Candidate Attempt History";
 $("exam-history-subtitle").textContent=(s.admission_number||"")+" • "+attempts.length+" recorded attempt(s)";
 const area=$("exam-history-content");area.replaceChildren();
 const table=document.createElement("table");table.className="staff-table";
 const head=document.createElement("tr");["Attempt","Status","Started","Submitted","Answered","Score"].forEach(x=>{const th=document.createElement("th");th.textContent=x;head.appendChild(th);});table.appendChild(head);
 attempts.forEach(a=>{const tr=document.createElement("tr");[String(a.attempt_number??"—"),String(a.status||"—").replaceAll("_"," "),a.started_at?new Date(a.started_at).toLocaleString():"—",a.submitted_at?new Date(a.submitted_at).toLocaleString():"—",String(a.answered_count??0),a.score===null||a.score===undefined?"—":Number(a.score).toFixed(2)].forEach(v=>tr.appendChild(safeCell(v)));table.appendChild(tr);});
 area.appendChild(table);
 const heading=document.createElement("h4");heading.textContent="Retake authorisation history";area.appendChild(heading);
 if(!auths.length){const p=document.createElement("p");p.className="form-help";p.textContent="No retake approvals have been recorded.";area.appendChild(p);}
 auths.forEach(a=>{const p=document.createElement("p");p.className="exam-auth-history";p.textContent=(a.status||"").toUpperCase()+" • "+(a.reason||"No reason supplied")+" • "+(a.authorized_at?new Date(a.authorized_at).toLocaleString():"");area.appendChild(p);});
 $("exam-candidate-history").hidden=false;
}
async function authorizeCandidateRetake(student){
 if(!selectedManagementExam)return;
 const reason=window.prompt("Enter the reason for authorising this candidate to retake the examination:");
 if(reason===null)return;if(!reason.trim()){setNotice("A reason is required before a retake can be authorised.");return;}
 try{
  const {data,error}=await invokeAdminExaminations({action:"authorize_retake",exam_id:selectedManagementExam,student_id:student.id,reason:reason.trim()});
  if(error)throw error;if(!data||data.success!==true)throw new Error(data?.message||"Retake authorisation failed.");
  setNotice(data.message||"Retake authorised.");await loadExamCandidates(selectedManagementExam);
 }catch(err){setNotice(err.message||"Unable to authorise this retake.");}
}
async function revokeCandidateRetake(authorization){
 if(!window.confirm("Revoke this pending retake approval? The candidate will remain locked out."))return;
 try{
  const {data,error}=await invokeAdminExaminations({action:"revoke_retake",authorization_id:authorization.id});
  if(error)throw error;if(!data||data.success!==true)throw new Error(data?.message||"Retake approval could not be revoked.");
  setNotice(data.message||"Retake approval revoked.");await loadExamCandidates(selectedManagementExam);
 }catch(err){setNotice(err.message||"Unable to revoke this approval.");}
}
$("refresh-exam-management").addEventListener("click",loadExamManagement);
$("exam-candidate-select").addEventListener("change",ev=>loadExamCandidates(ev.target.value));
$("exam-history-close").addEventListener("click",()=>$("exam-candidate-history").hidden=true);

$("add-teacher-form").addEventListener("submit",async ev=>{
 ev.preventDefault();if(!context)return;
 const form=ev.currentTarget,btn=$("create-teacher-button"),v=Object.fromEntries(new FormData(form).entries());
 btn.disabled=true;btn.textContent="Creating account…";setNotice("");
 try{
  const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"create_staff",full_name:v.full_name,staff_code:v.staff_code,email:v.email,password:v.password,role:"teacher"}});
  if(error)throw error;
  if(!data||data.success===false)throw new Error(data?.message||data?.error||"Teacher account creation failed.");
  form.reset();setNotice(data.message||"Teacher account created successfully.");
 }catch(err){setNotice(err.message||"Unable to create teacher account. Please try again.");}
 finally{btn.disabled=false;btn.textContent="Create Teacher Account";}
});
$("admin-self-password-form")?.addEventListener("submit",async event=>{
  event.preventDefault();
  const form=event.currentTarget;
  const button=$("change-admin-password-button");
  if(!context||!((context.profile?.role==="admin"&&!!context.profile.school_id)||(context.profile?.role==="super_admin"&&!context.profile.school_id))){
   setNotice("Only an authorised School Admin or Platform Super Admin can change their own account password here.");
   return;
  }
  const currentPassword=form.elements.current_password.value;
  const newPassword=form.elements.new_password.value;
  const confirmation=form.elements.confirm_password.value;
  if(newPassword.length<12){setNotice("Your new password must contain at least 12 characters.");return;}
  if(newPassword.length>128){setNotice("Your new password is too long. Use no more than 128 characters.");return;}
  if(newPassword!==confirmation){setNotice("The new password and confirmation do not match.");return;}
  if(newPassword===currentPassword){setNotice("Choose a new password that is different from your current password.");return;}
  if(!window.confirm("Change the password for your own School Admin account?"))return;
  button.disabled=true;
  button.textContent="Verifying…";
  setNotice("");
  try{
   const {data:userData,error:userError}=await window.supabaseClient.auth.getUser();
   if(userError)throw userError;
   const user=userData?.user;
   if(!user||user.id!==context.profile.id||!user.email){
    throw new Error("Your signed-in account could not be verified. Please sign in again.");
   }
   const {data:reauthData,error:reauthError}=await window.supabaseClient.auth.signInWithPassword({
    email:user.email,
    password:currentPassword
   });
   if(reauthError)throw new Error("The current password is incorrect. Your password has not been changed.");
   if(reauthData?.user?.id!==user.id){
    throw new Error("Account verification failed. Your password has not been changed.");
   }
   button.textContent="Changing password…";
   const {error:updateError}=await window.supabaseClient.auth.updateUser({password:newPassword});
   if(updateError)throw updateError;
   form.reset();
   setNotice("Your School Admin login password has been changed successfully.");
  }catch(error){
   console.error("School Admin self-service password change failed:",error);
   setNotice(error?.message||"Unable to change your password. Please try again.");
  }finally{
   button.disabled=false;
   button.textContent="Change My Password";
  }
 });
 $("global-exam-password-form").addEventListener("submit", async (event) => {
 event.preventDefault();
 if (!context) { setNotice("Administrator access has not been verified."); return; }
 const form = event.currentTarget;
 const password = form.elements.new_password.value;
 const confirmation = form.elements.confirm_password.value;
 const button = $("reset-global-exam-password");
 if (password.length < 8) { setNotice("The new password must contain at least 8 characters."); return; }
 if (password !== confirmation) { setNotice("The two password entries do not match."); return; }
 if (!window.confirm("Reset the one school examination password for every subject and examination?")) return;
 button.disabled = true; button.textContent = "Resetting…"; setNotice("");
 try {
  const { data, error } = await invokeTenantFunction("admin-exam-access", {
   body: { action: "reset_global_password", new_password: password }
  });
  if (error) throw error;
  if (!data || data.success !== true) throw new Error(data?.message || "The school examination password could not be reset.");
  form.reset(); setNotice(data.message || "Global examination password reset successfully.");
 } catch (error) {
  setNotice(error?.message || "Unable to reset the school examination password.");
 } finally {
  button.disabled = false; button.textContent = "Reset Global Password";
 }
});
async function loadClasses(){
 if(!context)return;
 const area=$("classes-content");
 if(area)area.textContent="Loading classes…";
 try{
  const {data,error}=await invokeTenantFunction("admin-classes",{body:{action:"list_classes"}});
  if(error)throw error;
  if(!data||data.success===false)throw new Error(data?.message||"Could not load classes.");
  const classes=data.classes||[];
  if(!classes.length){area.textContent="No classes have been created yet. Use the form above to add the first class.";return;}
  const table=document.createElement("table");table.className="staff-table";
  const head=document.createElement("tr");
  ["Class Name","Level / Section","Display Order","Status"].forEach(t=>{const th=document.createElement("th");th.textContent=t;head.appendChild(th);});
  table.appendChild(head);
  classes.forEach(c=>{
   const tr=document.createElement("tr");
   [c.name||"—",c.level||"—",String(c.sort_order??0),c.active===false?"Inactive":"Active"].forEach(v=>{const td=document.createElement("td");td.textContent=v;tr.appendChild(td);});
   table.appendChild(tr);
  });
  area.replaceChildren(table);
 }catch(err){area.textContent=err.message||"Class list could not be loaded.";}
}
$("add-class-form").addEventListener("submit",async ev=>{
 ev.preventDefault();if(!context)return;
 const form=ev.currentTarget,btn=$("create-class-button"),v=Object.fromEntries(new FormData(form).entries());
 btn.disabled=true;btn.textContent="Creating class…";setNotice("");
 try{
  const {data,error}=await invokeTenantFunction("admin-classes",{body:{
   action:"create_class",name:v.name,level:v.level,sort_order:v.sort_order
  }});
  if(error)throw error;
  if(!data||data.success===false)throw new Error(data?.message||"Class creation failed.");
  form.reset();form.elements.sort_order.value="0";
  setNotice(data.message||"Class created successfully.");
  await loadClasses();
 }catch(err){setNotice(err.message||"Unable to create class. Please try again.");}
 finally{btn.disabled=false;btn.textContent="Create Class";}
}
);
$("refresh-classes").addEventListener("click",loadClasses);
async function loadStudentClasses(){
 const select=$("student-class");
 if(!context||!select)return;
 select.disabled=true;select.replaceChildren(new Option("Loading classes…",""));
 try{
  const {data,error}=await invokeTenantFunction("admin-classes",{body:{action:"list_classes"}});
  if(error)throw error;
  if(!data||data.success===false)throw new Error(data?.message||"Could not load classes.");
  select.replaceChildren(new Option("Select a class",""));
  (data.classes||[]).forEach(c=>{
   const label=c.level?c.name+" — "+c.level:c.name;
   select.add(new Option(label,c.id));
  });
  if(!(data.classes||[]).length)select.replaceChildren(new Option("No active classes available",""));
 }catch(err){
  select.replaceChildren(new Option("Unable to load classes — retry by reopening this section",""));
  setNotice(err.message||"Class list could not be loaded.");
 }finally{select.disabled=false;}
}
$("add-student-form").addEventListener("submit",async ev=>{
 ev.preventDefault();if(!context)return;
 const form=ev.currentTarget,btn=$("create-student-button"),v=Object.fromEntries(new FormData(form).entries());
 btn.disabled=true;btn.textContent="Saving student…";setNotice("");
 try{
  const {data,error}=await invokeTenantFunction("admin-students",{body:{
   action:"create_student",
   full_name:v.full_name,
   admission_number:v.admission_number,
   class_id:v.class_id||null
  }});
  if(error)throw error;
  if(!data||data.success===false)throw new Error(data?.message||"Student registration failed.");
  form.reset();
  setNotice(data.message||"Student added successfully.");
 }catch(err){setNotice(err.message||"Unable to add student. Please try again.");}
 finally{btn.disabled=false;btn.textContent="Add Student";}
});
let studentRecords=[],studentPage=1,studentPageSize=10,studentClasses=[];
function classLabel(id){const c=studentClasses.find(x=>x.id===id);return c?c.name+(c.level?" — "+c.level:""):"—";}

function exportCsv(filename,headers,rows){
 const quote=value=>'"'+String(value??"").replace(/"/g,'""')+'"';
 const csv=String.fromCharCode(65279)+[headers,...rows].map(row=>row.map(quote).join(",")).join(String.fromCharCode(13,10));
 const blob=new Blob([csv],{type:"text/csv;charset=utf-8"});
 const url=URL.createObjectURL(blob),a=document.createElement("a");
 a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();
 setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function exportFilteredStudents(){
 const q=$("student-search").value.trim().toLowerCase(),classId=$("manage-student-class").value;
 const rows=studentRecords.filter(s=>(!q||String(s.full_name||"").toLowerCase().includes(q)||String(s.admission_number||"").toLowerCase().includes(q))&&(!classId||s.class_id===classId));
 exportCsv("LBIS-Filtered-Students.csv",["Name","Admission Number","Class"],rows.map(s=>[s.full_name,s.admission_number,classLabel(s.class_id)]));
}
function exportFilteredTeachers(){
 const q=$("teacher-search").value.trim().toLowerCase(),status=$("teacher-status-filter").value;
 const rows=teacherRecords.filter(s=>{const active=s.active!==false;return s.role==="teacher"&&(!q||String(s.full_name||"").toLowerCase().includes(q)||String(s.staff_code||"").toLowerCase().includes(q))&&(!status||(status==="active"?active:!active));});
 exportCsv("LBIS-Filtered-Teachers.csv",["Name","Admin Code"],rows.map(s=>[s.full_name,s.staff_code]));
}

function renderManageStudents(){
 const tbody=$("manage-students-body");tbody.replaceChildren();
 const q=$("student-search").value.trim().toLowerCase(),classId=$("manage-student-class").value;
 const rows=studentRecords.filter(s=>(!q||String(s.full_name||"").toLowerCase().includes(q)||String(s.admission_number||"").toLowerCase().includes(q))&&(!classId||s.class_id===classId));
 const pages=Math.max(1,Math.ceil(rows.length/studentPageSize));studentPage=Math.min(studentPage,pages);
 const visible=rows.slice((studentPage-1)*studentPageSize,studentPage*studentPageSize);
 if(!visible.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=5;td.className="table-empty";td.textContent="No matching students found.";tr.appendChild(td);tbody.appendChild(tr);}
 visible.forEach(s=>{
  const tr=document.createElement("tr");
  [s.admission_number||"—",s.full_name||"—",classLabel(s.class_id),s.active===false?"Inactive":"Active"].forEach(v=>{const td=document.createElement("td");td.textContent=v;tr.appendChild(td);});
  const td=document.createElement("td"),view=document.createElement("button"),edit=document.createElement("button"),toggle=document.createElement("button"),remove=document.createElement("button");
  [view,edit,toggle,remove].forEach(b=>{b.className="secondary-button";b.type="button";});
  view.textContent="View";edit.textContent="Edit";toggle.textContent=s.active===false?"Activate":"Deactivate";remove.textContent="Delete";
  remove.classList.add("delete-record-button");
  view.addEventListener("click",()=>openStudentModal(s,false));edit.addEventListener("click",()=>openStudentModal(s,true));toggle.addEventListener("click",()=>toggleStudentActive(s,toggle));remove.addEventListener("click",()=>deleteStudentRecord(s,remove));
  td.append(view,edit,toggle,remove);tr.appendChild(td);tbody.appendChild(tr);
 });
 $("student-page-info").textContent="Page "+studentPage+" of "+pages+" • "+rows.length+" student(s)";
 $("student-prev").disabled=studentPage<=1;$("student-next").disabled=studentPage>=pages;
}
async function deleteStudentRecord(student,button){
 const label=student.full_name+" ("+student.admission_number+")";
 if(!window.confirm("Permanently delete "+label+"?\n\nThis is allowed only when the student has no examination history. Records with examination history must be deactivated to preserve results."))return;
 button.disabled=true;button.textContent="Deleting…";
 try{
  const {data,error}=await invokeTenantFunction("admin-students",{body:{action:"delete_student",student_id:student.id}});
  if(error)throw error;if(!data||data.success!==true)throw new Error(data?.message||"Student could not be deleted.");
  setNotice(data.message||"Student deleted.");await loadManageStudents();
 }catch(err){setNotice(err.message||"Unable to delete student.");button.disabled=false;button.textContent="Delete";}
}
async function loadManageStudents(){
 if(!context)return;const body=$("manage-students-body");body.innerHTML='<tr><td colspan="5" class="table-empty">Loading student records…</td></tr>';
 try{
  const [studentRes,classRes]=await Promise.all([
   invokeTenantFunction("admin-students",{body:{action:"list_students"}}),
   invokeTenantFunction("admin-classes",{body:{action:"list_classes"}})
  ]);
  if(studentRes.error)throw studentRes.error;if(studentRes.data?.success===false)throw new Error(studentRes.data.message||"Unable to retrieve students.");
  if(classRes.error)throw classRes.error;if(classRes.data?.success===false)throw new Error(classRes.data.message||"Unable to retrieve classes.");
  studentRecords=studentRes.data.students||[];studentClasses=classRes.data.classes||[];
  const filter=$("manage-student-class"),editSelect=$("edit-student-class");
  const selected=filter.value;filter.replaceChildren(new Option("All classes",""));
  studentClasses.forEach(c=>filter.add(new Option(c.name+(c.level?" — "+c.level:""),c.id)));
  if(studentClasses.some(c=>c.id===selected))filter.value=selected;
  editSelect.replaceChildren();studentClasses.forEach(c=>editSelect.add(new Option(c.name+(c.level?" — "+c.level:""),c.id)));
  studentPage=1;renderManageStudents();
 }catch(err){body.replaceChildren();const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=5;td.className="table-empty";td.textContent=err.message||"Student records could not be loaded.";tr.appendChild(td);body.appendChild(tr);}
}
function openStudentModal(s,editing){
 const modal=$("student-edit-modal"),form=$("manage-student-edit-form");form.elements.id.value=s.id;form.elements.full_name.value=s.full_name||"";form.elements.admission_number.value=s.admission_number||"";form.elements.class_id.value=s.class_id||"";
 $("student-modal-title").textContent=editing?"Edit Student":"Student Details";form.querySelectorAll("input:not([type=hidden]),select").forEach(el=>el.disabled=!editing);
 $("save-student-edit").hidden=!editing;
 const details=$("student-view-details");details.textContent=editing?"":"Status: "+(s.active===false?"Inactive":"Active");
 modal.hidden=false;form.dataset.editing=editing?"true":"false";
}
async function toggleStudentActive(s,button){
 const next=s.active===false,old=button.textContent;button.disabled=true;button.textContent="Updating…";
 try{const {data,error}=await invokeTenantFunction("admin-students",{body:{action:"set_student_active",student_id:s.id,active:next}});if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||"Student status could not be changed.");setNotice(data.message||"Student status updated.");await loadManageStudents();}
 catch(err){setNotice(err.message||"Unable to update student status.");button.disabled=false;button.textContent=old;}
}
$("refresh-students").addEventListener("click",loadManageStudents);
$("student-search").addEventListener("input",()=>{studentPage=1;renderManageStudents();});
$("manage-student-class").addEventListener("change",()=>{studentPage=1;renderManageStudents();});
$("student-prev").addEventListener("click",()=>{if(studentPage>1){studentPage--;renderManageStudents();}});
$("student-next").addEventListener("click",()=>{studentPage++;renderManageStudents();});
$("student-modal-close").addEventListener("click",()=>{$("student-edit-modal").hidden=true;});
$("manage-student-edit-form").addEventListener("submit",async ev=>{
 ev.preventDefault();const form=ev.currentTarget;if(form.dataset.editing!=="true")return;
 const v=Object.fromEntries(new FormData(form).entries()),btn=$("save-student-edit");btn.disabled=true;btn.textContent="Saving…";
 try{const {data,error}=await invokeTenantFunction("admin-students",{body:{action:"update_student",student_id:v.id,full_name:v.full_name,admission_number:v.admission_number,class_id:v.class_id}});if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||"Student update failed.");$("student-edit-modal").hidden=true;setNotice(data.message||"Student updated.");await loadManageStudents();}
 catch(err){setNotice(err.message||"Unable to save student changes.");}
 finally{btn.disabled=false;btn.textContent="Save Changes";}
});
let teacherRecords=[],teacherPage=1,teacherPageSize=10,selectedTeacher=null;
function renderTeachers(){
 const body=$("teachers-table-body");body.replaceChildren();
 const q=$("teacher-search").value.trim().toLowerCase(),status=$("teacher-status-filter").value;
 const rows=teacherRecords.filter(s=>{
  const active=s.active!==false;
  return (s.role==="teacher")&&(!q||String(s.full_name||"").toLowerCase().includes(q)||String(s.staff_code||"").toLowerCase().includes(q))&&(!status||(status==="active"?active:!active));
 });
 const pages=Math.max(1,Math.ceil(rows.length/teacherPageSize));teacherPage=Math.min(teacherPage,pages);
 const visible=rows.slice((teacherPage-1)*teacherPageSize,teacherPage*teacherPageSize);
 if(!visible.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=5;td.className="table-empty";td.textContent="No matching teacher accounts found.";tr.appendChild(td);body.appendChild(tr);}
 visible.forEach(s=>{
  const tr=document.createElement("tr");
  [s.full_name||"—",s.staff_code||"—",s.email||"—",s.active===false?"Inactive":"Active"].forEach(v=>{const td=document.createElement("td");td.textContent=v;tr.appendChild(td);});
  const td=document.createElement("td"),view=document.createElement("button"),edit=document.createElement("button"),reset=document.createElement("button"),toggle=document.createElement("button"),remove=document.createElement("button");
  [view,edit,reset,toggle,remove].forEach(b=>{b.type="button";b.className="secondary-button";});
  view.textContent="View";edit.textContent="Edit";reset.textContent="Reset Password";toggle.textContent=s.active===false?"Reactivate":"Deactivate";remove.textContent="Delete";
  remove.classList.add("delete-record-button");
  view.addEventListener("click",()=>openTeacherModal(s,false));edit.addEventListener("click",()=>openTeacherModal(s,true));
  reset.addEventListener("click",()=>openTeacherModal(s,true,true));toggle.addEventListener("click",()=>toggleTeacherActive(s,toggle));remove.addEventListener("click",()=>deleteTeacherRecord(s,remove));
  if(context?.profile?.role==="super_admin"||context?.profile?.admin_level==="super_admin"){
   const promote=document.createElement("button");promote.type="button";promote.className="secondary-button role-change-button";promote.textContent="Admin Access";
   promote.addEventListener("click",()=>openTeacherRoleModal(s));td.append(promote);
  }
  td.append(view,edit,reset,toggle,remove);tr.appendChild(td);body.appendChild(tr);
 });
 $("teacher-page-info").textContent="Page "+teacherPage+" of "+pages+" • "+rows.length+" teacher(s)";
 $("teacher-prev").disabled=teacherPage<=1;$("teacher-next").disabled=teacherPage>=pages;
}
async function deleteTeacherRecord(teacher,button){
 if(!window.confirm("Permanently delete teacher account for "+teacher.full_name+" ("+teacher.staff_code+")?\n\nTeachers who created examinations cannot be deleted; deactivate those accounts instead to preserve ownership and audit history."))return;
 button.disabled=true;button.textContent="Deleting…";
 try{
  const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"delete_staff",staff_id:teacher.id}});
  if(error)throw error;if(!data||data.success!==true)throw new Error(data?.error||data?.message||"Teacher could not be deleted.");
  setNotice(data.message||"Teacher account deleted.");await loadTeachers();
 }catch(err){setNotice(err.message||"Unable to delete teacher account.");button.disabled=false;button.textContent="Delete";}
}
async function loadTeachers(){
 if(!context)return;const btn=$("reload-teachers"),body=$("teachers-table-body");btn.disabled=true;btn.textContent="Loading…";
 body.innerHTML='<tr><td colspan="5" class="table-empty">Loading teacher accounts…</td></tr>';
 try{
  const all=[];let page=1,total=0;
  do{
   const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"list_staff",page,limit:100}});
   if(error)throw error;
   if(!data||data.success===false)throw new Error(data?.error||data?.message||"Unable to retrieve staff.");
   all.push(...(data.staff||[]));total=Number(data.total??all.length);page++;
   if(page>10000)throw new Error("The staff list exceeded the supported page limit.");
  }while(all.length<total);
  teacherRecords=all.filter(s=>s.role==="teacher");teacherPage=1;renderTeachers();
 }catch(err){body.replaceChildren();const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=5;td.className="table-empty";td.textContent=err.message||"Teacher accounts could not be loaded.";tr.appendChild(td);body.appendChild(tr);}
 finally{btn.disabled=false;btn.textContent="Refresh Teachers";}
}
function openTeacherModal(s,editing,resetOnly=false){
 selectedTeacher=s;const form=$("teacher-edit-form");
 form.elements.id.value=s.id;form.elements.full_name.value=s.full_name||"";form.elements.staff_code.value=s.staff_code||"";form.elements.email.value=s.email||"";
 $("teacher-modal-title").textContent=resetOnly?"Reset Teacher Password":editing?"Edit Teacher":"Teacher Details";
 form.querySelectorAll("input:not([type=hidden])").forEach(el=>el.disabled=!editing||resetOnly);
 $("save-teacher-edit").hidden=!editing||resetOnly;
 $("teacher-modal-status").textContent="Account status: "+(s.active===false?"Inactive":"Active")+" • Role: "+label(s);
 $("teacher-reset-form").hidden=!resetOnly;
 $("teacher-role-form").hidden=true;
 $("teacher-modal").hidden=false;
}
function openTeacherRoleModal(s){
 if(!(context?.profile?.role==="super_admin"||context?.profile?.admin_level==="super_admin")){setNotice("Only an active Super Admin can change staff roles.");return;}
 selectedTeacher=s;
 const form=$("teacher-role-form");form.elements.admin_level.value=s.admin_level||"none";
 $("teacher-modal-title").textContent="Administrative Access";
 $("teacher-modal-status").textContent="Account: "+(s.full_name||"Staff member")+" • Primary role: Teacher • Administrative access: "+(s.admin_level||"none").replace("_"," ");
 $("teacher-edit-form").querySelectorAll("input:not([type=hidden])").forEach(el=>el.disabled=true);
 $("save-teacher-edit").hidden=true;
 $("teacher-reset-form").hidden=true;
 form.hidden=false;
 $("teacher-modal").hidden=false;
}
async function toggleTeacherActive(s,button){
 const next=s.active===false,old=button.textContent;button.disabled=true;button.textContent="Updating…";
 try{
  const action=next?"reactivate_staff":"deactivate_staff";
  const {data,error}=await invokeTenantFunction("staff-management",{body:{action,staff_id:s.id}});
  if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||data?.error||"Teacher status could not be changed.");
  setNotice(data.message||(next?"Teacher reactivated.":"Teacher deactivated."));await loadTeachers();
 }catch(err){setNotice(err.message||"Unable to update teacher status.");button.disabled=false;button.textContent=old;}
}
$("reload-teachers").addEventListener("click",loadTeachers);
$("teacher-search").addEventListener("input",()=>{teacherPage=1;renderTeachers();});
$("teacher-status-filter").addEventListener("change",()=>{teacherPage=1;renderTeachers();});
$("teacher-prev").addEventListener("click",()=>{if(teacherPage>1){teacherPage--;renderTeachers();}});
$("teacher-next").addEventListener("click",()=>{teacherPage++;renderTeachers();});
$("teacher-modal-close").addEventListener("click",()=>{$("teacher-modal").hidden=true;});
$("teacher-edit-form").addEventListener("submit",async ev=>{
 ev.preventDefault();const form=ev.currentTarget,v=Object.fromEntries(new FormData(form).entries()),btn=$("save-teacher-edit");
 if(!selectedTeacher)return;btn.disabled=true;btn.textContent="Saving…";
 try{
  const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"update_staff_profile",staff_id:v.id,full_name:v.full_name,staff_code:v.staff_code,email:v.email}});
  if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||data?.error||"Teacher profile update failed.");
  $("teacher-modal").hidden=true;setNotice(data.message||"Teacher profile updated.");await loadTeachers();
 }catch(err){setNotice(err.message||"Unable to update teacher profile.");}
 finally{btn.disabled=false;btn.textContent="Save Changes";}
});
$("teacher-role-form").addEventListener("submit",async ev=>{
 ev.preventDefault();
 if(!selectedTeacher||!(context?.profile?.role==="super_admin"||context?.profile?.admin_level==="super_admin")){setNotice("Only an active Super Admin can change staff roles.");return;}
 const form=ev.currentTarget,btn=$("save-teacher-role"),newLevel=form.elements.admin_level.value;
 if(!["none","admin","super_admin"].includes(newLevel)){setNotice("Select a valid administrative access level.");return;}
 const roleName=newLevel==="super_admin"?"Super Admin":newLevel==="admin"?"Admin":"No administrative access";
 if(!window.confirm("Set "+(selectedTeacher.full_name||"this teacher")+" to "+roleName+"?\n\nTheir Teacher role, assignments, login, password and examination history will remain unchanged."))return;
 btn.disabled=true;btn.textContent="Updating Role…";
 try{
  const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"set_staff_admin_level",staff_id:selectedTeacher.id,admin_level:newLevel}});
  if(error)throw error;
  if(!data||data.success!==true)throw new Error(data?.error||data?.message||"Staff role could not be changed.");
  $("teacher-modal").hidden=true;
  setNotice((data.message||"Staff role updated.")+" "+(selectedTeacher.full_name||"The staff member")+" now has "+roleName+" access. Teacher access is unchanged.");
  await loadTeachers();
 }catch(err){setNotice(err.message||"Unable to change staff role.");}
 finally{btn.disabled=false;btn.textContent="Save Administrative Access";}
});
$("teacher-reset-form").addEventListener("submit",async ev=>{
 ev.preventDefault();if(!selectedTeacher)return;const form=ev.currentTarget,btn=$("reset-teacher-password"),password=form.elements.password.value;
 if(password.length<12){setNotice("The new password must contain at least 12 characters.");return;}
 btn.disabled=true;btn.textContent="Resetting…";
 try{
  const {data,error}=await invokeTenantFunction("staff-management",{body:{action:"reset_staff_password",staff_id:selectedTeacher.id,new_password:password}});
  if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||data?.error||"Password reset failed.");
  form.reset();$("teacher-modal").hidden=true;setNotice(data.message||"Teacher password reset successfully.");
 }catch(err){setNotice(err.message||"Unable to reset teacher password.");}
 finally{btn.disabled=false;btn.textContent="Reset Password";}
});
let liveCandidateRecords=[];
function formatClock(value){if(!value)return "—";const d=new Date(value);return Number.isNaN(d.getTime())?"—":d.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});}
function renderLiveCandidates(){
 const body=$("live-candidates-body");body.replaceChildren();
 const q=$("live-search").value.trim().toLowerCase(),examId=$("live-exam-filter").value;
 const rows=liveCandidateRecords.filter(c=>{
  const s=c.student||{},e=c.examination||{};
  return (!q||String(s.full_name||"").toLowerCase().includes(q)||String(s.admission_number||"").toLowerCase().includes(q))&&(!examId||e.id===examId);
 });
 if(!rows.length){const tr=document.createElement("tr"),td=document.createElement("td");td.colSpan=10;td.className="table-empty";td.textContent=liveCandidateRecords.length?"No candidates match these filters.":"There are currently no candidates taking an examination.";tr.appendChild(td);body.appendChild(tr);}
 rows.forEach(c=>{
  const s=c.student||{},e=c.examination||{},tr=document.createElement("tr");
  const remaining=c.deadline_at?Math.max(0,Math.ceil((new Date(c.deadline_at).getTime()-Date.now())/60000)):null;
  const total=Number(c.total_questions||0),answered=Number(c.answered_count||0),pct=total?Math.min(100,Math.round(answered/total*100)):0;
  const values=[s.full_name||"—",s.admission_number||"—",(e.class_name||"—")+(e.class_level?" — "+e.class_level:""),e.subject||e.title||"—",formatClock(c.started_at),remaining===null?"—":remaining+" min",answered+" / "+(total||"—"),c.current_question_number&&total?"Q"+c.current_question_number+" of "+total:"—",c.last_seen_at?formatClock(c.last_seen_at):"—",c.connection_status||"Unknown"];
  values.forEach((v,i)=>{const td=document.createElement("td");td.textContent=v;if(i===9){const pill=document.createElement("span");pill.className="exam-status "+(v==="Online"?"active":v==="Time expired"?"failed":"pending");pill.textContent=v;td.replaceChildren(pill);}if(i===6){const wrap=document.createElement("div"),bar=document.createElement("div"),fill=document.createElement("div"),label=document.createElement("small");wrap.className="live-progress";bar.className="live-progress__bar";fill.className="live-progress__fill";fill.style.width=pct+"%";label.textContent=pct+"%";bar.appendChild(fill);wrap.append(bar,label);td.replaceChildren(wrap);}tr.appendChild(td);});body.appendChild(tr);
 });
 $("live-page-info").textContent=rows.length+" candidate(s) shown • "+liveCandidateRecords.length+" active sessions";
}
async function loadLiveCandidates(){
 if(!context)return;const btn=$("refresh-live"),body=$("live-candidates-body");btn.disabled=true;btn.textContent="Refreshing…";$("live-status").textContent="Checking";
 body.innerHTML='<tr><td colspan="10" class="table-empty">Retrieving active candidate sessions…</td></tr>';
 try{
  const {data,error}=await invokeTenantFunction("admin-live-candidates",{body:{action:"list_live_candidates"}});
  if(error)throw error;if(!data||data.success===false)throw new Error(data?.message||"Live candidate records could not be loaded.");
  liveCandidateRecords=data.candidates||[];$("live-total").textContent=String(data.total??liveCandidateRecords.length);$("live-status").textContent="Connected";
  $("live-updated").textContent=new Date(data.generated_at||Date.now()).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
  const filter=$("live-exam-filter"),selected=filter.value;filter.replaceChildren(new Option("All examinations",""));
  const exams=new Map();liveCandidateRecords.forEach(c=>{if(c.examination?.id)exams.set(c.examination.id,c.examination);});
  [...exams.values()].forEach(e=>filter.add(new Option(e.subject||e.title||"Examination",e.id)));
  if(exams.has(selected))filter.value=selected;
  renderLiveCandidates();setNotice(data.truncated?"Showing the latest 500 active sessions.":"");
 }catch(err){liveCandidateRecords=[];$("live-total").textContent="—";$("live-status").textContent="Unavailable";body.innerHTML='<tr><td colspan="10" class="table-empty"></td></tr>';body.querySelector("td").textContent=err.message||"Unable to load live candidates.";setNotice(err.message||"Live monitoring could not be loaded.");console.error("Live candidates:",err);}
 finally{btn.disabled=false;btn.textContent="Refresh Candidates";}
}
$("refresh-live").addEventListener("click",loadLiveCandidates);
$("live-search").addEventListener("input",renderLiveCandidates);
$("live-exam-filter").addEventListener("change",renderLiveCandidates);
setInterval(()=>{if(context&&$("panel-live-candidates").classList.contains("active"))loadLiveCandidates();},15000);
$("sign-out-button").addEventListener("click",async()=>{
 const b=$("sign-out-button");b.disabled=true;b.textContent="Signing out…";
 try{
  const {error}=await window.supabaseClient.auth.signOut({scope:"global"});
  if(error)throw error;
  sessionStorage.removeItem("tups_staff_profile");
  sessionStorage.removeItem("tups_last_dashboard");
  location.replace("admin-login.html");
 }catch(error){
  console.error("LBIS administrator sign-out failed:",error);
  b.disabled=false;b.textContent="↪  Sign Out";
  setNotice("Unable to sign out. Please retry.");
 }
});
// Results Centre
let resultsExams=[],resultsRows=[];const rb=$("results-body"),rs=$("results-exam-select");
function updateResultsReleaseControl(){const exam=resultsExams.find(x=>x.id===rs.value),status=$("results-release-status"),button=$("results-release-toggle");if(!exam){status.textContent="Select an examination to manage parent/student viewing.";button.disabled=true;button.textContent="Release Results";return;}status.textContent=exam.results_released?"Results are RELEASED. Students and parents can view submitted results.":"Results are LOCKED. Students and parents cannot view results yet.";button.disabled=false;button.textContent=exam.results_released?"Lock Results":"Release Results";}
async function toggleResultsRelease(){const exam=resultsExams.find(x=>x.id===rs.value);if(!exam)return;const next=!exam.results_released;if(!window.confirm((next?"Release":"Lock")+" results for "+(exam.title||exam.subject)+"?"))return;const button=$("results-release-toggle");button.disabled=true;button.textContent="Saving…";try{const {data,error}=await invokeTenantFunction("admin-results",{body:{action:"set_results_release",exam_id:exam.id,results_released:next}});if(error)throw error;if(!data?.success)throw Error(data?.message||"Release setting could not be saved.");exam.results_released=next;updateResultsReleaseControl();setNotice(data.message||"Result viewing setting updated.");}catch(e){setNotice(e.message||"Unable to update result release.");button.disabled=false;updateResultsReleaseControl();}}
function scoreFmt(v){return v==null?"—":Number(v).toLocaleString(undefined,{maximumFractionDigits:2});}
function resultsEmpty(t){rb.innerHTML='<tr><td colspan="8" class="table-empty"></td></tr>';rb.querySelector("td").textContent=t;}
async function loadResultsExams(){if(!context)return;const old=rs.value;$("results-refresh").disabled=true;try{const {data,error}=await invokeTenantFunction("admin-results",{body:{action:"list_exams"}});if(error)throw error;if(!data?.success)throw Error(data?.message||"Examinations unavailable");resultsExams=data.examinations||[];rs.replaceChildren(new Option("Select an examination",""));resultsExams.forEach(x=>rs.add(new Option([x.title,x.subject,x.class_name].filter(Boolean).join(" • "),x.id)));if(resultsExams.some(x=>x.id===old))rs.value=old;if(rs.value){updateResultsReleaseControl();await loadResultRows(rs.value);}else{resultsEmpty("Select an examination to load results.");updateResultsReleaseControl();}}catch(e){resultsEmpty(e.message||"Results unavailable");setNotice(e.message||"Results could not be loaded.");}finally{$("results-refresh").disabled=false;}}
async function loadResultRows(id){if(!id)return;resultsEmpty("Loading results…");try{const {data,error}=await invokeTenantFunction("admin-results",{body:{action:"list_results",exam_id:id}});if(error)throw error;if(!data?.success)throw Error(data?.message||"Results unavailable");resultsRows=data.results||[];renderResults();}catch(e){resultsRows=[];resultsEmpty(e.message||"Could not load results");setNotice(e.message||"Results could not be loaded.");}}
function renderResults(){let q=$("results-search").value.trim().toLowerCase(),mode=$("results-attempt-filter").value;let rows=resultsRows.filter(r=>!q||[r.student?.full_name,r.student?.admission_number].some(x=>String(x||"").toLowerCase().includes(q)));if(mode==="latest")rows=rows.filter(r=>r.is_latest);let submitted=rows.filter(r=>r.status==="submitted"),scores=submitted.map(r=>Number(r.score||0));$("results-total").textContent=rows.length;$("results-submitted").textContent=submitted.length;$("results-average").textContent=scores.length?(scores.reduce((a,b)=>a+b,0)/scores.length).toFixed(1):"—";$("results-highest").textContent=scores.length?Math.max(...scores).toLocaleString(undefined,{maximumFractionDigits:2}):"—";$("results-count").textContent=rows.length+" record(s)";rb.replaceChildren();if(!rows.length){resultsEmpty(resultsRows.length?"No matches.":"No attempts recorded.");return;}rows.forEach(r=>{let tr=document.createElement("tr");[r.student?.full_name||"—",r.student?.admission_number||"—",r.class_name||"—","Attempt "+r.attempt_number,scoreFmt(r.score),r.status,r.submitted_at?new Date(r.submitted_at).toLocaleString():"—"].forEach((v,i)=>{let td=document.createElement("td");td.textContent=v;if(i===5){let p=document.createElement("span");p.className="exam-status "+v;p.textContent=String(v).replaceAll("_"," ");td.replaceChildren(p);}tr.appendChild(td);});let td=document.createElement("td"),b=document.createElement("button");b.type="button";b.className="secondary-button";b.textContent="View";b.onclick=()=>showResult(r);td.appendChild(b);tr.appendChild(td);rb.appendChild(tr);});}
function currentAdminExportRows(){let q=$("results-search").value.trim().toLowerCase(),mode=$("results-attempt-filter").value;let rows=resultsRows.filter(r=>!q||[r.student?.full_name,r.student?.admission_number].some(x=>String(x||"").toLowerCase().includes(q)));if(mode==="latest")rows=rows.filter(r=>r.is_latest);return rows;}
function exportResultsCSV(){const rows=currentAdminExportRows();if(!rows.length){setNotice("There are no result records to export.");return;}const header=["Student Name","Admission Number","Class","Examination","Subject","Attempt","Status","Score","Total Marks","Percentage","Correct","Incorrect","Unanswered MCQs","Unanswered Due to Time Out","Submitted At"];const csv=[header,...rows.map(r=>[r.student?.full_name,r.student?.admission_number,r.class_name,r.examination?.title,r.examination?.subject,r.attempt_number,r.status,r.score,r.total_marks,r.percentage==null?"":Number(r.percentage).toFixed(2),r.correct_count,r.incorrect_count,r.unanswered_mcq_count,r.unanswered_due_to_timeout_count,r.submitted_at])].map(row=>row.map(csvEscape).join(",")).join("\r\n");const blob=new Blob(["\uFEFF"+csv],{type:"text/csv;charset=utf-8"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="Results-"+(rs.selectedOptions[0]?.textContent||"Examination").replace(/[^a-z0-9-]+/gi,"-")+".csv";document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);}
function printAdminResults(){const rows=currentAdminExportRows();if(!rows.length){setNotice("There are no result records to print.");return;}const exam=resultsExams.find(e=>e.id===rs.value);const html=buildResultPrintHTML({schoolName:exam?.school_name,title:"Examination Results",subtitle:[exam?.title,exam?.subject,exam?.class_name].filter(Boolean).join(" • "),headers:["Candidate","Admission Number","Class","Attempt","Score","Status","Unanswered MCQs","Unanswered Due to Time Out","Submitted"],rows:rows.map(r=>[r.student?.full_name,r.student?.admission_number,r.class_name,r.attempt_number,r.score,r.status,r.unanswered_mcq_count??0,r.unanswered_due_to_timeout_count??0,r.submitted_at?new Date(r.submitted_at).toLocaleString():"—"])});openResultPrint(html);}
function printAdminIndividualResult(r){const answerRows=(r.answers||[]).map((a,i)=>{const theory=a.question_type==="theory";return [i+1,a.question_text,theory?(a.selected_answer??"No response submitted"):(a.selected_answer??"Missing MCQ response"),theory?"Not applicable":a.correct_answer??"Unavailable",theory?"Theory – Manual marking required":a.is_correct?"Correct":a.selected_answer==null?"Missing MCQ response":"Incorrect",theory?"Not auto-scored":scoreFmt(a.marks_awarded)+" / "+scoreFmt(a.marks)];});const html=buildResultPrintHTML({schoolName:r.examination?.school_name,title:"Student Examination Result",identity:[["Student Name",r.student?.full_name],["Admission Number",r.student?.admission_number],["Class",r.class_name],["Examination",r.examination?.title],["Subject",r.examination?.subject],["Attempt",r.attempt_number],["Status",r.status],["Submitted",r.submitted_at?new Date(r.submitted_at).toLocaleString():"—"]],tableTitle:"Question-by-Question Review",summary:[["Score",r.score],["Total MCQ Marks",r.total_marks],["Percentage",r.percentage==null?"—":Number(r.percentage).toFixed(1)+"%"],["Correct",r.correct_count],["Incorrect",r.incorrect_count],["Unanswered MCQs",r.unanswered_mcq_count??0],["Unanswered due to time out",r.timed_out?(r.unanswered_due_to_timeout_count??r.unanswered_mcq_count??0):0]],headers:["#","Question","Student Answer","Correct Answer","Outcome","Marks"],rows:answerRows});openResultPrint(html);}
function buildResultPrintHTML(o){const esc=v=>String(v??"—").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));const identity=(o.identity||[]).map(x=>'<div class="identity-item"><span class="label">'+esc(x[0])+'</span><span class="value">'+esc(x[1])+'</span></div>').join("");const summary=(o.summary||[]).map((x,i)=>'<div class="summary-card '+(i===0?'primary':'')+'"><span class="label">'+esc(x[0])+'</span><b>'+esc(x[1])+'</b></div>').join("");const rows=(o.rows||[]).map(row=>"<tr>"+row.map(x=>"<td>"+esc(x)+"</td>").join("")+"</tr>").join("");const table='<div class="table-wrap"><table><thead><tr>'+o.headers.map(x=>"<th>"+esc(x)+"</th>").join("")+"</tr></thead><tbody>"+rows+"</tbody></table></div>";return "<!doctype html><html><head><meta charset=utf-8><title>"+esc(o.title)+"</title><style>*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#182433;margin:0;padding:24px;font-size:11px;line-height:1.45}.page{max-width:100%;margin:auto}.brand{background:#102c54;color:#fff;padding:22px 24px;text-align:center}.brand h1{font-size:21px;letter-spacing:.4px;margin:0 0 5px}.subtitle{font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#d7e5f6}.report{margin-top:12px;padding-top:10px;border-top:1px solid #6c83a3;font-size:12px;font-weight:bold;letter-spacing:1px}.section{margin:16px 0;border:1px solid #d6dee8;border-radius:7px;overflow:hidden}.section-title{background:#f1f5f9;padding:9px 12px;font-size:10px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:#304b6b;border-bottom:1px solid #d6dee8}.identity{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}.identity-item{padding:10px 12px;border-bottom:1px solid #edf1f5}.identity-item .label{display:block;font-size:9px;color:#68778a;text-transform:uppercase;letter-spacing:.6px;margin-bottom:3px}.identity-item .value{font-size:12px;font-weight:bold;overflow-wrap:anywhere}.summary{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;padding:12px}.summary-card{border:1px solid #d6dee8;border-radius:6px;padding:10px;text-align:center}.summary-card .label{font-size:9px;text-transform:uppercase;letter-spacing:.4px;color:#637388}.summary-card b{display:block;font-size:17px;color:#102c54;margin-top:4px}.summary-card.primary{background:#eff6ff;border-color:#b8cde6}.table-wrap{padding:0 10px 10px}table{width:100%;border-collapse:collapse;table-layout:fixed;margin:0;font-size:10px}th,td{border:1px solid #cbd5e1;padding:7px;text-align:left;vertical-align:top;overflow-wrap:anywhere}th{background:#102c54;color:white;font-size:9px;text-transform:uppercase;letter-spacing:.4px}tbody tr:nth-child(even){background:#f8fafc}tr{break-inside:avoid}.footer{margin-top:18px;padding-top:10px;border-top:1px solid #d6dee8;color:#64748b;display:flex;justify-content:space-between;font-size:9px}.note{padding:10px 12px;color:#526274;font-size:10px}@page{size:A4;margin:14mm 12mm}@media print{body{padding:0}.section{break-inside:avoid}.table-wrap{padding:0 8px 8px}thead{display:table-header-group}tfoot{display:table-footer-group}}</style></head><body><div class=page><header class=brand><h1>"+esc(o.schoolName||"School")+"</h1><div class=subtitle>Student Examination Report</div><div class=report>"+esc(o.title)+"</div></header>"+(identity?'<section class=section><div class=section-title>Candidate & Examination Information</div><div class=identity>'+identity+'</div></section>':'')+(summary?'<section class=section><div class=section-title>Performance Summary</div><div class=summary>'+summary+'</div></section>':'')+'<section class=section><div class=section-title>'+esc(o.tableTitle||"Detailed Result")+'</div>'+table+'</section>'+(o.note?'<div class=note>'+esc(o.note)+'</div>':'')+'<footer class=footer><span>Confidential Student Record</span><span>Designed by TUPS Technologies</span></footer></div></body></html>';}
function openResultPrint(html){const w=window.open("","_blank");if(!w){setNotice("Allow pop-ups to print results.");return;}w.document.open();w.document.write(html);w.document.close();w.focus();w.addEventListener("load",()=>w.print(),{once:true});setTimeout(()=>{try{w.print();}catch(_){}},700);}
$("results-download").addEventListener("click",exportResultsCSV);$("results-print").addEventListener("click",printAdminResults);$("results-detail-print").addEventListener("click",()=>printAdminIndividualResult(resultsRows.find(r=>r.id===$("results-detail-modal").dataset.resultId)));
function showResult(r){$("results-detail-modal").dataset.resultId=r.id;let s=r.student||{},e=r.examination||{};$("results-detail-title").textContent=s.full_name||"Candidate";$("results-detail-subtitle").textContent=[s.admission_number,e.title,e.subject,r.class_name,"Attempt "+r.attempt_number].filter(Boolean).join(" • ");let out=$("results-detail-content");out.replaceChildren();let strip=document.createElement("div");strip.className="results-score-strip";[["Score",scoreFmt(r.score)],["Percentage",r.percentage==null?"—":Number(r.percentage).toFixed(1)+"%"],["Correct",r.correct_count??"—"],["Incorrect",r.incorrect_count??"—"],[r.timed_out?"Unanswered due to time out":"Unanswered",r.timed_out?(r.unanswered_due_to_timeout_count??r.unanswered_mcq_count??0):(r.unanswered_mcq_count??0)]].forEach(([k,v])=>{let card=document.createElement("div"),a=document.createElement("span"),b=document.createElement("strong");a.textContent=k;b.textContent=v;card.append(a,b);strip.appendChild(card);});out.appendChild(strip);if(!r.answers?.length){let p=document.createElement("p");p.className="empty-state";p.textContent="Answer review unavailable for this attempt.";out.appendChild(p);}else r.answers.forEach((a,i)=>{let theory=a.question_type==="theory",card=document.createElement("article");card.className="result-question-card";let q=document.createElement("h4");q.textContent=(i+1)+". "+(a.question_text||"Question");card.appendChild(q);let st=document.createElement("p");st.textContent="Student answer: "+(theory?(a.selected_answer??"No response submitted"):(a.selected_answer??"Missing MCQ response"));card.appendChild(st);if(!theory){let ca=document.createElement("p");ca.className="result-correct";ca.textContent="Correct answer: "+(a.correct_answer??"Unavailable");card.appendChild(ca);}let state=document.createElement("span");state.className="exam-status "+(theory?"draft":a.is_correct?"submitted":"failed");state.textContent=theory?"Theory – Manual marking required":a.is_correct?"Correct":a.selected_answer==null?(r.timed_out?"Unanswered – time expired":"Unanswered"):"Incorrect";card.appendChild(state);let marks=document.createElement("p");marks.className="form-help";marks.textContent=theory?"Marks: Not auto-scored":"Marks: "+scoreFmt(a.marks_awarded)+" / "+scoreFmt(a.marks);card.appendChild(marks);out.appendChild(card);});$("results-detail-modal").hidden=false;}
rs.addEventListener("change",e=>{updateResultsReleaseControl();loadResultRows(e.target.value);});$("results-release-toggle").addEventListener("click",toggleResultsRelease);$("results-search").addEventListener("input",renderResults);$("results-attempt-filter").addEventListener("change",renderResults);$("results-refresh").addEventListener("click",loadResultsExams);$("results-detail-close").addEventListener("click",()=>$("results-detail-modal").hidden=true);$("results-detail-modal").addEventListener("click",e=>{if(e.target===$("results-detail-modal"))$("results-detail-modal").hidden=true;});

session().then(async v=>{
 context=v;
 if(context){
  if(context.profile.role==="super_admin"&&!context.profile.school_id){await loadSchools();if(activeSchoolId){setPlatformMode(false);updateSchoolWorkspaceLabel();showPanel("overview");loadExaminations();}else{setPlatformMode(true);showPanel("platform-overview");}}else{activeSchoolId=context.profile.school_id||null;setPlatformMode(false);$("school-management-nav").hidden=true;$("active-school-selector").hidden=true;$("return-platform-top").hidden=true;$("return-platform-control").hidden=true;updateSchoolWorkspaceLabel();loadExaminations();}
  const requestedPanel=new URLSearchParams(window.location.search).get("panel");
  const allowedPanels=["platform-overview","school-management","school-administrators","platform-staff","overview","add-teacher","add-class","add-student","manage-students","teachers","live-candidates","examinations","results","admin-password","teacher-password","exam-password","view-passwords"];
  if(requestedPanel&&allowedPanels.includes(requestedPanel)){if(["platform-overview","school-management","school-administrators","platform-staff"].includes(requestedPanel)&&context.profile.role==="super_admin"&&!context.profile.school_id){setPlatformMode(true);showPanel(requestedPanel);}else if(!["platform-overview","school-management","school-administrators","platform-staff"].includes(requestedPanel)){if(context.profile.role==="super_admin"&&!context.profile.school_id&&activeSchoolId)setPlatformMode(false);showPanel(requestedPanel);}}
 }
}).catch(e=>{console.error(e);setNotice("Dashboard initialization failed. Reload the page.");});
window.addEventListener("pageshow",event=>{
 if(event.persisted){
  session().then(v=>{context=v;if(context)loadExaminations();}).catch(()=>location.replace("admin-login.html"));
 }
});
window.addEventListener("popstate",()=>{
 window.supabaseClient?.auth.getSession().then(({data,error})=>{
  if(error||!data?.session)location.replace("admin-login.html");
 }).catch(()=>location.replace("admin-login.html"));
});
$("refresh-examinations").addEventListener("click",loadExaminations);
$("export-students-csv")?.addEventListener("click",exportFilteredStudents);
$("export-teachers-csv")?.addEventListener("click",exportFilteredTeachers);
})();