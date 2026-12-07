import { createClient } from "npm:@supabase/supabase-js@2";
const cors={ "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods":"POST, OPTIONS" };
const response=(body:any,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store"}});
function secret(n:string){const raw=Deno.env.get(n);if(!raw)throw new Error("Missing secret "+n);const p=JSON.parse(raw);if(typeof p.default!=="string"||!p.default)throw new Error("Invalid secret "+n);return p.default;}
async function fetchAllRows(queryFactory: () => any, pageSize = 1000): Promise<any[]> {
  const rows: any[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await queryFactory().range(offset, offset + pageSize - 1);
    if (error) throw error;
    const page = data || [];
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

Deno.serve(async req=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});if(req.method!=="POST")return response({success:false,message:"Method not allowed."},405);
 try{
  const url=Deno.env.get("SUPABASE_URL");if(!url)throw new Error("Supabase URL missing");
  const auth=createClient(url,secret("TUPS_PUBLISHABLE_KEYS"),{auth:{persistSession:false,autoRefreshToken:false}});
  const token=(req.headers.get("Authorization")||"").replace(/^Bearer\s+/,"");
  if(!token)return response({success:false,message:"Sign in required."},401);
  const {data:userData,error:userErr}=await auth.auth.getUser(token);if(userErr||!userData.user)return response({success:false,message:"Session invalid or expired."},401);
  const db=createClient(url,secret("TUPS_SECRET_KEYS"),{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:profile,error:profileErr}=await db.from("user_profiles").select("id,role,admin_level,active,school_id").eq("id",userData.user.id).single();
  if(profileErr||!profile||!profile.active||!(["admin","super_admin"].includes(profile.role)||["admin","super_admin"].includes(profile.admin_level)))return response({success:false,message:"Administrator access required."},403);
  const body=await req.json().catch(()=>({}));const action=body.action;
  const isPlatformSuperAdmin=profile.role==="super_admin"&&profile.school_id===null;
  const isSchoolAdmin=!!profile.school_id&&(profile.role==="admin"||profile.admin_level==="admin");
  if(!isPlatformSuperAdmin&&!isSchoolAdmin)return response({success:false,message:"School administrator access is required."},403);
  const requestedSchoolId=typeof body.school_id==="string"?body.school_id.trim():"";
  if(profile.school_id&&requestedSchoolId&&requestedSchoolId!==profile.school_id)return response({success:false,message:"You cannot access another school's results."},403);
  const schoolId=profile.school_id||(isPlatformSuperAdmin?requestedSchoolId:"");
  if(!schoolId)return response({success:false,message:"Select a school context before viewing results."},400);
  const {data:school,error:schoolError}=await db.from("schools").select("id,name,status").eq("id",schoolId).maybeSingle();
  if(schoolError)throw schoolError;
  if(!school||school.status!=="active")return response({success:false,message:"The selected school is unavailable or suspended."},403);
  if(action==="list_exams"){
   const {data:exams,error}=await db.from("examinations").select("id,title,subject,class_id,status,created_at,results_released").eq("school_id",schoolId).order("created_at",{ascending:false}).limit(300);if(error)throw error;
   const classIds=[...new Set((exams||[]).map((x:any)=>x.class_id).filter(Boolean))];let classMap=new Map();
   if(classIds.length){const {data:classes,error:ce}=await db.from("classes").select("id,name,level").eq("school_id",schoolId).in("id",classIds);if(ce)throw ce;classMap=new Map((classes||[]).map((c:any)=>[c.id,c]));}
   return response({success:true,examinations:(exams||[]).map((e:any)=>({...e,class_name:classMap.get(e.class_id)?.name||"—",school_name:school.name}))});
  }
  if(action==="set_results_release"){
   const examId=body.exam_id;const released=body.results_released;
   if(typeof examId!=="string"||typeof released!=="boolean")return response({success:false,message:"A valid examination and release setting are required."},400);
   const {data:updated,error}=await db.from("examinations").update({results_released:released,updated_at:new Date().toISOString()}).eq("id",examId).eq("school_id",schoolId).select("id,results_released").single();
   if(error)throw error;
   return response({success:true,message:released?"Results released to students and parents.":"Results viewing has been locked.",examination:updated});
  }
  if(action==="list_results"){
   const examId=body.exam_id;if(typeof examId!=="string")return response({success:false,message:"Select an examination."},400);
   const {data:exam,error:ee}=await db.from("examinations").select("id,title,subject,class_id,total_marks").eq("id",examId).eq("school_id",schoolId).single();if(ee)throw ee;
   const [sessions,studentRows,classResult,allQuestions]=await Promise.all([
    fetchAllRows(()=>db.from("exam_sessions").select("id,student_id,status,score,answered_count,attempt_number,started_at,submitted_at,deadline_at").eq("exam_id",examId).eq("school_id",schoolId).order("attempt_number",{ascending:false}).order("id",{ascending:true})),
    fetchAllRows(()=>db.from("students").select("id,full_name,admission_number,class_id").eq("class_id",exam.class_id).eq("school_id",schoolId).order("id",{ascending:true})),
    db.from("classes").select("id,name,level").eq("id",exam.class_id).eq("school_id",schoolId).maybeSingle(),
    fetchAllRows(()=>db.from("questions").select("id,question_text,options,correct_option_index,marks,display_order").eq("exam_id",examId).eq("school_id",schoolId).order("display_order",{ascending:true}).order("id",{ascending:true}))
   ]);if(classResult.error)throw classResult.error;
   const students=new Map((studentRows||[]).map((s:any)=>[s.id,s]));const className=classResult.data?.name||"—";
   const latestByStudent=new Map();
   sessions.forEach((s:any)=>{if(!latestByStudent.has(s.student_id)||s.attempt_number>latestByStudent.get(s.student_id).attempt_number)latestByStudent.set(s.student_id,s);});
   const questionMap=new Map((allQuestions||[]).map((q:any)=>[q.id,q]));
   const answerRows=[];
   if(sessions.length){
    const fetched=await fetchAllRows(
     ()=>db.from("answers").select("session_id,question_id,selected_option_index,answer_text,is_correct,marks_awarded,saved_at")
       .eq("school_id",schoolId).in("session_id",sessions.map((s:any)=>s.id))
       .order("session_id",{ascending:true}).order("question_id",{ascending:true})
    );
    answerRows.push(...fetched);
   }
   const answersBySession=new Map();answerRows.forEach((a:any)=>{if(!answersBySession.has(a.session_id))answersBySession.set(a.session_id,[]);answersBySession.get(a.session_id).push(a);});
   const mcqQuestions=allQuestions.filter((q:any)=>Array.isArray(q.options)&&q.options.length>1);
   const theoryQuestions=allQuestions.filter((q:any)=>!Array.isArray(q.options)||q.options.length<=1);
   const mcqTotalMarks=mcqQuestions.reduce((sum:number,q:any)=>sum+Number(q.marks||0),0);
   const mapped=(sessions).map((s:any)=>{
    const student=students.get(s.student_id)||{full_name:"Unknown candidate",admission_number:"—"};const latest=latestByStudent.get(s.student_id)?.id===s.id;
    const sessionAnswers=answersBySession.get(s.id)||[];let correctCount=0,incorrectCount=0,unansweredMcqCount=0,score=0;
    const answers=allQuestions.map((q:any)=>{
     const options=Array.isArray(q.options)?q.options:[],isTheory=options.length<=1;
     if(isTheory){const theory=sessionAnswers.find((x:any)=>x.question_id===q.id);return {question_text:q.question_text,question_type:"theory",selected_answer:theory?.answer_text??null,answer_text:theory?.answer_text??null,correct_answer:null,is_correct:null,marks_awarded:0,marks:0};}
     const a=sessionAnswers.find((x:any)=>x.question_id===q.id);const selectedIndex=a?.selected_option_index??null;const correctIndex=q.correct_option_index;
     const selected=selectedIndex===null?null:options[selectedIndex]??String(selectedIndex);
     const correct=options[correctIndex]??"Not available";const isCorrect=selectedIndex!==null&&(a?.is_correct??(Number(selectedIndex)===Number(correctIndex)));
     const awarded=a?.marks_awarded??(isCorrect?Number(q.marks||0):0);
     if(selectedIndex===null)unansweredMcqCount++;else if(isCorrect)correctCount++;else incorrectCount++;
     score+=Number(awarded||0);
     return {question_text:q.question_text,question_type:"mcq",selected_answer:selected,correct_answer:correct,is_correct:!!isCorrect,marks_awarded:awarded,marks:Number(q.marks||0)};
    });
    // Use the persisted session score as the authoritative score across all dashboards.
    score=s.score===null||s.score===undefined?score:Number(s.score);
    const pct=mcqTotalMarks>0?score/mcqTotalMarks*100:null;
    const timedOut=!!(s.deadline_at&&s.submitted_at&&new Date(s.submitted_at).getTime()>=new Date(s.deadline_at).getTime());
    return {id:s.id,student,class_name:className,examination:{...exam,school_name:school.name},status:s.status,attempt_number:s.attempt_number,started_at:s.started_at,submitted_at:s.submitted_at,deadline_at:s.deadline_at,timed_out:timedOut,answered_count:s.answered_count,score,total_marks:mcqTotalMarks,percentage:pct,correct_count:correctCount,incorrect_count:incorrectCount,unanswered_mcq_count:unansweredMcqCount,unanswered_due_to_timeout_count:timedOut?unansweredMcqCount:0,mcq_question_count:mcqQuestions.length,theory_question_count:theoryQuestions.length,is_latest:latest,answers};
   });
   return response({success:true,examination:exam,results:mapped});
  }
  return response({success:false,message:"Unknown action."},400);
 }catch(e){console.error("admin-results error",e);return response({success:false,message:"Results could not be loaded. Please try again."},500);}
});
function questionsTotal(q:any[]){return q.reduce((sum,x)=>sum+Number(x.marks||0),0);}
