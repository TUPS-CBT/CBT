import { createClient } from "npm:@supabase/supabase-js@2";
const cors={ "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods":"POST, OPTIONS" };
const respond=(body:any,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store"}});
function secret(n:string){const raw=Deno.env.get(n);if(!raw)throw new Error("Missing secret "+n);const parsed=JSON.parse(raw);if(typeof parsed.default!=="string"||!parsed.default)throw new Error("Invalid secret "+n);return parsed.default;}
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

Deno.serve(async req=>{if(req.method==="OPTIONS")return new Response("ok",{headers:cors});if(req.method!=="POST")return respond({success:false,message:"Method not allowed"},405);try{
const url=Deno.env.get("SUPABASE_URL");if(!url)throw Error("Supabase URL missing");
const auth=createClient(url,secret("TUPS_PUBLISHABLE_KEYS"),{auth:{persistSession:false,autoRefreshToken:false}});
const token=(req.headers.get("Authorization")||"").replace(/^Bearer\s+/,"");if(!token)return respond({success:false,message:"Sign in required."},401);
const {data:user,error:userError}=await auth.auth.getUser(token);if(userError||!user.user)return respond({success:false,message:"Session invalid."},401);
const db=createClient(url,secret("TUPS_SECRET_KEYS"),{auth:{persistSession:false,autoRefreshToken:false}});
const {data:profile,error:profileError}=await db.from("user_profiles").select("id,role,active,school_id").eq("id",user.user.id).single();
if(profileError||!profile||profile.active!==true||profile.role!=="teacher")return respond({success:false,message:"Active teacher account required."},403);
const schoolId=profile.school_id;if(!schoolId)return respond({success:false,message:"A school teacher account is required."},403);
const {data:school,error:schoolError}=await db.from("schools").select("id,status").eq("id",schoolId).maybeSingle();if(schoolError)throw schoolError;if(!school||school.status!=="active")return respond({success:false,message:"Your school workspace is unavailable or suspended."},403);
const body=await req.json().catch(()=>({}));
if(body.action==="list_exams"){
 const {data:exams,error}=await db.from("examinations").select("id,title,subject,class_id,status,created_at,total_marks").eq("created_by",user.user.id).eq("school_id",schoolId).order("created_at",{ascending:false}).limit(200);if(error)throw error;
 const ids=[...new Set((exams||[]).map((e:any)=>e.class_id).filter(Boolean))];let classMap=new Map();
 if(ids.length){const {data:classes,error:ce}=await db.from("classes").select("id,name,level").eq("school_id",schoolId).in("id",ids);if(ce)throw ce;classMap=new Map((classes||[]).map((c:any)=>[c.id,c]));}
 return respond({success:true,examinations:(exams||[]).map((e:any)=>({...e,class_name:classMap.get(e.class_id)?.name||"—"}))});
}
if(body.action==="list_results"){
 const examId=body.exam_id;if(typeof examId!=="string")return respond({success:false,message:"Choose an examination."},400);
 const {data:exam,error:examError}=await db.from("examinations").select("id,title,subject,class_id,total_marks,created_by").eq("id",examId).eq("school_id",schoolId).eq("created_by",user.user.id).single();
 if(examError||!exam)return respond({success:false,message:"Examination not found or access denied."},404);
 const [sessions,students,classResult,questions]=await Promise.all([
  db.from("exam_sessions").select("id,student_id,status,score,answered_count,attempt_number,started_at,submitted_at").eq("exam_id",examId).eq("school_id",schoolId).order("attempt_number",{ascending:false}).limit(5000),
  db.from("students").select("id,full_name,admission_number,class_id").eq("class_id",exam.class_id).eq("school_id",schoolId).limit(1500),
  db.from("classes").select("id,name,level").eq("id",exam.class_id).eq("school_id",schoolId).maybeSingle(),
  db.from("questions").select("id,question_text,options,correct_option_index,marks,display_order").eq("exam_id",examId).eq("school_id",schoolId).order("display_order",{ascending:true}).limit(1000)
 ]);
 if(sessions.error)throw sessions.error;if(students.error)throw students.error;if(classResult.error)throw classResult.error;if(questions.error)throw questions.error;
 const studentMap=new Map((students.data||[]).map((s:any)=>[s.id,s])),allSessions=sessions.data||[],latest=new Map();
 allSessions.forEach((s:any)=>{if(!latest.has(s.student_id)||s.attempt_number>latest.get(s.student_id).attempt_number)latest.set(s.student_id,s);});
 let answerRows:any[]=[];
 if(allSessions.length){
  answerRows=await fetchAllRows(
   ()=>db.from("answers").select("session_id,question_id,selected_option_index,answer_text,is_correct,marks_awarded,saved_at")
    .eq("school_id",schoolId).in("session_id",allSessions.map((s:any)=>s.id))
    .order("session_id",{ascending:true}).order("question_id",{ascending:true})
  );
 }
 const answerMap=new Map();answerRows.forEach((a:any)=>{if(!answerMap.has(a.session_id))answerMap.set(a.session_id,[]);answerMap.get(a.session_id).push(a);});
 const qs=questions.data||[],mcqQuestions=qs.filter((q:any)=>Array.isArray(q.options)&&q.options.length>1),total=mcqQuestions.reduce((sum:number,q:any)=>sum+Number(q.marks||0),0);
 const results=allSessions.map((s:any)=>{
  const student=studentMap.get(s.student_id)||{full_name:"Unknown candidate",admission_number:"—"},stored=answerMap.get(s.id)||[];
  let correctCount=0,incorrectCount=0;
  const answers=qs.map((q:any)=>{
   const opts=Array.isArray(q.options)?q.options:[],isTheory=opts.length<=1;
   if(isTheory){const theory=stored.find((x:any)=>x.question_id===q.id);return{question_text:q.question_text,question_type:"theory",selected_answer:theory?.answer_text??null,answer_text:theory?.answer_text??null,correct_answer:null,is_correct:null,marks_awarded:0,marks:0};}
   const a=stored.find((x:any)=>x.question_id===q.id),selectedIndex=a?.selected_option_index??null,correctIndex=q.correct_option_index;
   const selected=selectedIndex===null?null:(opts[selectedIndex]??String(selectedIndex)),correct=opts[correctIndex]??"Not available";
   const isCorrect=selectedIndex!==null&&(a?.is_correct??(Number(selectedIndex)===Number(correctIndex)));
   if(selectedIndex!==null){if(isCorrect)correctCount++;else incorrectCount++;}
   return{question_text:q.question_text,question_type:"mcq",selected_answer:selected,correct_answer:correct,is_correct:!!isCorrect,marks_awarded:a?.marks_awarded??(isCorrect?Number(q.marks||0):0),marks:Number(q.marks||0)};
  });
  // Use the same persisted session score displayed by Admin and Student dashboards.
  const score=s.score===null||s.score===undefined?answers.reduce((sum:number,a:any)=>sum+Number(a.marks_awarded||0),0):Number(s.score);
  return{id:s.id,student,examination:exam,class_name:classResult.data?.name||"—",status:s.status,attempt_number:s.attempt_number,started_at:s.started_at,submitted_at:s.submitted_at,answered_count:s.answered_count,score,total_marks:total,percentage:total>0?score/total*100:null,correct_count:correctCount,incorrect_count:incorrectCount,is_latest:latest.get(s.student_id)?.id===s.id,answers};
 });
 return respond({success:true,results});
}
return respond({success:false,message:"Unknown action."},400);
}catch(error){console.error("teacher-results:",error);return respond({success:false,message:"Unable to retrieve results right now."},500);}});
