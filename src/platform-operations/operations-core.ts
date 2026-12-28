// Shared, dependency-free definitions for internal platform operations.
export const KINDS=["department","team","member","school","encounter","task","campaign","proposal","expense","support","onboarding","training","technical","goal","actual","report"] as const;
export type Kind=typeof KINDS[number];
export type OpsData=Record<string,string|number|boolean|null>;
export type OpsRecord={id:string;kind:Kind;departmentId:string|null;teamId:string|null;assigneeId:string|null;schoolRecordId:string|null;ownerUserId:string;data:OpsData;version:number;isDeleted:boolean;createdAt:string;updatedAt:string};
export type Staff={id:string;fullName:string;email:string;role:string};
export const RESTRICTED_OPERATIONS_ROLES=["marketing_manager","marketing_staff","customer_service"] as const;
export type OperationsRole="developer"|"platform_team"|typeof RESTRICTED_OPERATIONS_ROLES[number];
export const isRestrictedOperations=(role:unknown)=>RESTRICTED_OPERATIONS_ROLES.includes(role as typeof RESTRICTED_OPERATIONS_ROLES[number]);
export const workspaceForRole=(role:unknown)=>role==="customer_service"?"customer":role==="marketing_manager"||role==="marketing_staff"?"outreach":null;
export const roleCanReadKind=(role:OperationsRole,kind:Kind)=>!isRestrictedOperations(role)||(["team","department","member","school","task","goal","actual","report",...(role==="customer_service"?["support","onboarding","training"]:["encounter","campaign","proposal","expense"])].includes(kind));
export const roleCanWriteKind=(role:OperationsRole,kind:Kind)=>role==="developer"||roleCanReadKind(role,kind)&&(!["department","team","member","goal"].includes(kind)||role==="marketing_manager"&&kind==="goal")&&!(role==="customer_service"&&kind==="school");
const OUTREACH_METRICS=["prospects","visits","schools contacted","demonstrations","follow-ups completed","tasks completed","marketing expense GHS","manual sum","manual ratio"];
const CUSTOMER_METRICS=["tasks completed","support resolved","onboarding completed","training completed","manual sum","manual ratio"];
export const roleCanMetric=(role:OperationsRole,metric:unknown)=>role==="developer"||(!FINANCIAL_METRICS.includes(metric as typeof FINANCIAL_METRICS[number])&&(!isRestrictedOperations(role)||(role==="customer_service"?CUSTOMER_METRICS:OUTREACH_METRICS).includes(String(metric))));
export const roleCanTask=(role:OperationsRole,type:unknown)=>!isRestrictedOperations(role)||(role==="customer_service"?["follow-up","appointment","internal task","onboarding","support"]:["follow-up","appointment","internal task"]).includes(String(type));
export type Scope={accountId:string;userId:string;role:OperationsRole;teamIds:string[];departmentIds:string[]};
export type Field={key:string;label:string;type?:"text"|"textarea"|"date"|"number"|"select"|"email"|"tel";options?:readonly string[];required?:boolean;max?:number;min?:number;step?:number};
const text=(key:string,label:string,required=false):Field=>({key,label,required,max:200});
const notes=(key="notes",label="Notes"):Field=>({key,label,type:"textarea",max:6000});
const date=(key:string,label:string,required=false):Field=>({key,label,type:"date",required});
const choice=(key:string,label:string,options:readonly string[],required=true):Field=>({key,label,type:"select",options,required});
const num=(key:string,label:string,min=0,max=1e9,required=false):Field=>({key,label,type:"number",min,max,required});
export const SCHOOL_STAGES=["prospect","contacted","interested","demonstration scheduled","trial","customer","not interested","inactive"] as const;
export const WORK_STATUS=["open","in progress","waiting","completed","cancelled"] as const;
export const TICKET_STATUS=["open","in progress","waiting","escalated","resolved","closed"] as const;
export const METRICS=["prospects","visits","schools contacted","demonstrations","follow-ups completed","tasks completed","support resolved","onboarding completed","training completed","technical resolved","marketing expense GHS","manual sum","manual ratio","new paying accounts","subscription revenue GHS"] as const;
export const FINANCIAL_METRICS=["new paying accounts","subscription revenue GHS"] as const;
export const LABEL:Record<Kind,string>={department:"Departments",team:"Teams",member:"Team members",school:"Schools",encounter:"Encounters",task:"Tasks & follow-ups",campaign:"Campaigns",proposal:"Proposals",expense:"Outreach expenses",support:"Support requests",onboarding:"Onboarding",training:"Training",technical:"Technical work",goal:"Goals",actual:"Manual actuals",report:"Reports"};
const workFields=[text("title","Title",true),choice("status","Status",WORK_STATUS),choice("priority","Priority",["low","normal","high","urgent"]),date("dueDate","Due date"),date("completedDate","Completed date"),notes()];
export const FIELDS:Record<Kind,readonly Field[]>={
 department:[text("name","Department name",true),notes("notes","Responsibilities")],
 team:[text("name","Team name",true),choice("workspace","Work area",["general","outreach","customer","platform"],false),text("region","Region / area"),notes("notes","Responsibilities")],
 member:[text("userId","Team member",true),choice("responsibility","Responsibility",["member","team lead","manager"])],
 school:[text("name","School name",true),choice("status","Relationship",SCHOOL_STAGES),text("region","Region"),text("district","District"),text("locality","Locality"),text("address","Address"),text("schoolType","School type"),num("population","Estimated student population",0,1000000),text("contactName","Contact name"),text("contactRole","Contact role"),{...text("phone","Phone"),type:"tel"},{...text("email","Email"),type:"email"},text("linkedAccountId","Existing customer account ID"),text("supportTeamId","Customer service team"),num("latitude","Latitude",-90,90),num("longitude","Longitude",-180,180),num("accuracy","GPS accuracy (m)",0,100000),notes()],
 encounter:[text("title","Subject",true),choice("type","Encounter type",["physical visit","telephone","WhatsApp","email","online meeting","demonstration","referral","training","other"]),date("date","Encounter date",true),text("contact","Contact person"),text("outcome","Outcome"),date("followUp","Follow-up date"),choice("followUpStatus","Follow-up status",["pending","completed","cancelled"],false),date("followUpCompletedDate","Follow-up completed date"),notes("notes","Conversation / observations")],
 task:[...workFields,choice("type","Task type",["follow-up","appointment","internal task","onboarding","support","technical"])],
 campaign:[text("title","Campaign name",true),choice("status","Status",WORK_STATUS),date("start","Start date"),date("end","End date"),notes("notes","Campaign plan")],
 proposal:[text("title","Proposal title",true),choice("status","Status",["draft","sent","accepted","declined"]),num("amount","Proposed amount (GHS)"),date("date","Date",true),notes("notes","Proposal details")],
 expense:[text("title","Expense description",true),num("amount","Amount (GHS)",0,100000000,true),date("date","Date",true),text("reference","Reference"),notes()],
 support:[text("title","Issue",true),choice("status","Status",TICKET_STATUS),choice("priority","Priority",["low","normal","high","urgent"]),date("date","Received date",true),date("dueDate","Follow-up date"),date("completedDate","Resolved date"),notes("notes","Issue / resolution")],
 onboarding:[...workFields],
 training:[...workFields,date("date","Training date")],
 technical:[text("title","Issue / task",true),choice("type","Type",["bug","feature request","technical support","release","QA","infrastructure"]),choice("status","Status",TICKET_STATUS),choice("priority","Priority",["low","normal","high","urgent"]),date("dueDate","Due date"),date("completedDate","Resolved date"),notes("notes","Investigation / resolution")],
 goal:[text("title","Goal name",true),choice("metric","KPI",METRICS),text("metricKey","Custom KPI key"),choice("period","Period",["year","quarter","month","week","custom"]),date("start","From",true),date("end","To",true),num("target","Target",0,1000000000,true),choice("direction","Preferred direction",["higher","lower"]),text("unit","Custom unit"),text("parentGoalId","Parent goal ID"),notes("notes","Objective / measurement definition")],
 actual:[text("metricKey","Custom KPI key",true),date("date","Activity date",true),num("value","Value / numerator",0,1000000000,true),num("denominator","Denominator (ratio only)",0,1000000000),notes("notes","Evidence / observations")],
 report:[text("title","Report title",true),choice("period","Period",["daily","weekly","monthly","quarterly","annual","custom"]),date("start","From",true),date("end","To",true),notes("notes","Observations, challenges and recommendations")],
};
export const titleOf=(r:OpsRecord)=>String(r.data.name||r.data.title||r.data.metricKey||r.data.userId||r.id);
export function validDate(s:unknown):s is string{return typeof s==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s&&s>="2000-01-01"&&s<="2200-12-31";}
export function validateData(kind:Kind,value:unknown):OpsData{
 if(!value||typeof value!=="object"||Array.isArray(value))throw Error("Invalid record data.");
 const raw=value as Record<string,unknown>,result:OpsData={};
 for(const f of FIELDS[kind]){
  const v=raw[f.key];
  if(v===undefined||v===null||v===""){if(f.required)throw Error(f.label+" is required.");continue;}
  if(f.type==="number"){if(typeof v!=="number"||!Number.isFinite(v)||v<(f.min??0)||v>(f.max??1e9))throw Error("Invalid "+f.label+".");result[f.key]=v;continue;}
  if(typeof v!=="string"||!v.trim()||v.length>(f.max??200))throw Error("Invalid "+f.label+".");
  if(f.type==="date"&&!validDate(v))throw Error("Invalid "+f.label+".");
  if(f.options&&!f.options.includes(v))throw Error("Invalid "+f.label+".");
  if(f.type==="email"&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))throw Error("Invalid email.");
  result[f.key]=v.trim();
 }
 if(Object.keys(raw).some(k=>!FIELDS[kind].some(f=>f.key===k)))throw Error("Unexpected record field.");
 if(result.start&&result.end&&String(result.start)>String(result.end))throw Error("End date must follow the start date.");
 if(kind==="school"&&((result.latitude==null)!==(result.longitude==null)))throw Error("Enter both coordinates.");
 if(["task","support","onboarding","training","technical"].includes(kind)&&["completed","resolved","closed"].includes(String(result.status))&&!result.completedDate)throw Error("Enter the completion date.");
 if(kind==="encounter"){
  if(!result.followUp&&(result.followUpStatus||result.followUpCompletedDate))throw Error("Enter a follow-up date.");
  if(result.followUpStatus==="completed"&&!result.followUpCompletedDate)throw Error("Enter the follow-up completion date.");
  if(result.followUpStatus!=="completed"&&result.followUpCompletedDate)throw Error("Completion date requires a completed follow-up.");
 }
 if(kind==="actual"&&result.denominator!==undefined&&(Number(result.denominator)<=0||Number(result.value)>Number(result.denominator)))throw Error("Ratio actuals require a positive denominator at least as large as the numerator.");
 if(kind==="goal"){
  if(String(result.metric).startsWith("manual ")&&!result.metricKey)throw Error("A custom KPI key is required.");
  if(result.metric==="manual ratio"&&Number(result.target)>100)throw Error("Ratio target must be 0–100%.");
  if(FINANCIAL_METRICS.includes(result.metric as typeof FINANCIAL_METRICS[number])&&result.metricKey)throw Error("Financial KPIs are automatically measured.");
 }
 return result;
}
export function goalScopeMatches(goal:OpsRecord,r:OpsRecord){
 if(goal.departmentId&&r.departmentId!==goal.departmentId)return false;
 if(goal.teamId&&r.teamId!==goal.teamId)return false;
 if(goal.assigneeId&&r.assigneeId!==goal.assigneeId)return false;
 return true;
}
export type MetricActual={value:number|null;count:number;unit:string;reason?:string};
export function metricActual(goal:OpsRecord,records:OpsRecord[]):MetricActual{
 const m=String(goal.data.metric),start=String(goal.data.start),end=String(goal.data.end),key=String(goal.data.metricKey||"").trim().toLowerCase();
 const inPeriod=(date:unknown)=>typeof date==="string"&&date.slice(0,10)>=start&&date.slice(0,10)<=end;
 const source=records.filter(r=>!r.isDeleted&&goalScopeMatches(goal,r));
 const matched=(kind:Kind,p:(r:OpsRecord)=>boolean)=>source.filter(r=>r.kind===kind&&p(r));
 const base=(count:number,unit="count"):MetricActual=>({value:count,count,unit});
 if(m==="prospects")return base(matched("school",r=>inPeriod(r.createdAt)).length);
 if(m==="visits"||m==="demonstrations")return base(matched("encounter",r=>inPeriod(r.data.date)&&r.data.type===(m==="visits"?"physical visit":"demonstration")).length);
 if(m==="schools contacted")return base(new Set(matched("encounter",r=>inPeriod(r.data.date)&&!!r.schoolRecordId).map(r=>r.schoolRecordId)).size);
 if(m==="follow-ups completed"||m==="tasks completed")return base(matched("task",r=>r.data.status==="completed"&&inPeriod(r.data.completedDate)&&(m!=="follow-ups completed"||r.data.type==="follow-up")).length);
 if(m==="support resolved"||m==="technical resolved")return base(matched(m==="support resolved"?"support":"technical",r=>["resolved","closed"].includes(String(r.data.status))&&inPeriod(r.data.completedDate)).length);
 if(m==="onboarding completed"||m==="training completed")return base(matched(m==="onboarding completed"?"onboarding":"training",r=>r.data.status==="completed"&&inPeriod(r.data.completedDate)).length);
 if(m==="marketing expense GHS"){const rows=matched("expense",r=>inPeriod(r.data.date));return {value:rows.reduce((v,r)=>v+Math.round(Number(r.data.amount||0)*100),0)/100,count:rows.length,unit:"GHS"};}
 if(m==="manual sum"||m==="manual ratio"){
  const rows=matched("actual",r=>String(r.data.metricKey||"").trim().toLowerCase()===key&&inPeriod(r.data.date)&&(m!=="manual ratio"||Number(r.data.denominator)>0));const numerator=rows.reduce((v,r)=>v+Number(r.data.value||0),0),denominator=rows.reduce((v,r)=>v+Number(r.data.denominator||0),0);
  return {value:m==="manual ratio"?(denominator>0?100*numerator/denominator:null):numerator,count:rows.length,unit:m==="manual ratio"?"%":String(goal.data.unit||"count"),...(m==="manual ratio"&&!denominator?{reason:"No denominator recorded"}:{})};
 }
 return {value:null,count:0,unit:m==="subscription revenue GHS"?"GHS":"count",reason:"Load verified billing actuals"};
}
export function periodBounds(period:string,anchor:string){if(!validDate(anchor))return null;const d=new Date(anchor+"T00:00:00Z"),year=d.getUTCFullYear(),month=d.getUTCMonth();let start:Date,end:Date;
 if(period==="year"){start=new Date(Date.UTC(year,0,1));end=new Date(Date.UTC(year+1,0,0));}
 else if(period==="quarter"){const q=Math.floor(month/3)*3;start=new Date(Date.UTC(year,q,1));end=new Date(Date.UTC(year,q+3,0));}
 else if(period==="month"){start=new Date(Date.UTC(year,month,1));end=new Date(Date.UTC(year,month+1,0));}
 else if(period==="week"){start=new Date(d);start.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);end=new Date(start);end.setUTCDate(start.getUTCDate()+6);}
 else return null;return {start:start.toISOString().slice(0,10),end:end.toISOString().slice(0,10)};}
