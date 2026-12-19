import { mathIsComplete, richImageCount,richFromPlain,richPlainText,richRunText,validateRichDocument,MAX_RICH_IMAGES,type RichDocument} from "./rich-document";

/** Shared, optional, versioned lesson payload. Academic year/term, class and
 * subject remain the existing document group and academic-period relation. */
export const LESSON_FORMAT_VERSION=1;
export const MAX_LESSON_SECTIONS=16;
export const MAX_LESSON_BYTES=72000;
const MAX_LESSON_TEXT=32000;
export const LESSON_SECTION_PRESETS=[
 ["Curriculum references","Strand, sub-strand, content standard, indicators and competencies"],
 ["Learning objectives","What learners should be able to do"],
 ["Prior knowledge","What learners already know"],
 ["Teaching and learning resources","Materials, illustrations and references"],
 ["Starter / introduction","Activate prior knowledge and introduce the lesson"],
 ["Main lesson / activities","Teacher and learner activities, examples and practice"],
 ["Assessment","Questions, tasks and checks for understanding"],
 ["Plenary / closure","Summarise learning and address misconceptions"],
 ["Homework / extension","Independent practice or follow-up"],
 ["Teacher reflection","What worked and what to improve"],
] as const;
const DEFAULT_SECTIONS=[0,1,3,4,5,6,7,9];
export type LessonSection={id:string;title:string;minutes:number|null;content:RichDocument};
export type LessonPlan={version:1;week:number|null;date:string;durationMinutes:number|null;sections:LessonSection[]};
const encoder=new TextEncoder();
function record(value:unknown):Record<string,unknown>{
 if(!value||typeof value!=="object"||Array.isArray(value))throw Error("Invalid lesson plan.");
 return value as Record<string,unknown>;
}
function optionalInt(value:unknown,min:number,max:number,label:string):number|null{
 if(value===null)return null;
 if(typeof value!=="number"||!Number.isInteger(value)||value<min||value>max)throw Error(label);
 return value;
}
function dateFor(value:unknown):string{
 if(typeof value!=="string"||value.length>10)throw Error("Choose a valid lesson date.");
 if(value){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))throw Error("Choose a valid lesson date.");
  const d=new Date(value+"T00:00:00Z");
  if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==value)throw Error("Choose a valid lesson date.");
 }
 return value;
}
export function emptyLessonSection(id:string,title:string):LessonSection{
 return {id,title,minutes:null,content:richFromPlain("")};
}
export function emptyLessonPlan(id:()=>string):LessonPlan{
 return {version:LESSON_FORMAT_VERSION,week:null,date:"",durationMinutes:null,sections:DEFAULT_SECTIONS.map(i=>emptyLessonSection(id(),LESSON_SECTION_PRESETS[i][0]))};
}
export function lessonSectionHasContent(s:LessonSection):boolean{
 return s.content.blocks.some(b=>b.type==="text"?!!richRunText(b.runs).trim():b.type==="image"?true:b.type==="drawing"?!!b.objects.length:b.type==="math"?mathIsComplete(b.formula):b.type==="table"?b.rows.some(r=>r.some(c=>c.trim())):b.type==="layout_break"?false:b.mode==="fraction"?!!(b.numerator.trim()||b.denominator.trim()):!!b.expression.trim());
}
export function lessonHasWork(plan:LessonPlan):boolean{
 return plan.week!==null||!!plan.date||plan.durationMinutes!==null||plan.sections.some(s=>s.minutes!==null||lessonSectionHasContent(s));
}
export function lessonScheduledMinutes(plan:LessonPlan):number{
 return plan.sections.reduce((n,s)=>n+(s.minutes??0),0);
}
export function lessonMetadata(plan:LessonPlan):string[]{
 return [plan.week===null?"":"Week "+plan.week,plan.date?"Date: "+plan.date:"",plan.durationMinutes===null?"":"Duration: "+plan.durationMinutes+" min"].filter(Boolean);
}
export function lessonSectionTitle(s:LessonSection):string{
 return (s.title.trim()||"Lesson section")+(s.minutes===null?"":" · "+s.minutes+" min");
}
function line(text:string,heading=false):RichDocument{
 return {version:1,blocks:[{id:"line",type:"text",style:heading?"heading2":"paragraph",align:"left",runs:[{text,marks:heading?["bold"]:[]}]}]};
}
/** Retain authored text, native tables, equations, and illustrations. Empty
 * sections stay editable but do not waste exported paper. */
export function lessonExportParts(plan:LessonPlan):{kind:"intro"|"section";parts:RichDocument[];pageBreakBefore:false;answerLines:0}[]{
 const metadata=lessonMetadata(plan);
 const groups:{kind:"intro"|"section";parts:RichDocument[];pageBreakBefore:false;answerLines:0}[]=[];
 if(metadata.length)groups.push({kind:"intro",parts:[line(metadata.join(" · "))],pageBreakBefore:false,answerLines:0});
 for(const section of plan.sections){
  if(!lessonSectionHasContent(section)&&section.minutes===null)continue;
  groups.push({kind:"section",parts:[line(lessonSectionTitle(section),true),...(lessonSectionHasContent(section)?[section.content]:[])],pageBreakBefore:false,answerLines:0});
 }
 return groups;
}
export function lessonPlanPlainText(plan:LessonPlan):string{
 return lessonExportParts(plan).flatMap(g=>g.parts).map(richPlainText).join("\n");
}
export function validateLessonPlan(raw:unknown):LessonPlan{
 const root=record(raw);
 if(root.version!==LESSON_FORMAT_VERSION||!Array.isArray(root.sections)||!root.sections.length||root.sections.length>MAX_LESSON_SECTIONS)throw Error("Choose a valid lesson plan with up to "+MAX_LESSON_SECTIONS+" sections.");
 const ids=new Set<string>();let images=0;
 const sections=root.sections.map(value=>{
  const s=record(value);
  if(typeof s.id!=="string"||!/^[a-zA-Z0-9_-]{1,80}$/.test(s.id)||ids.has(s.id))throw Error("Invalid or duplicate lesson section.");
  ids.add(s.id);
  if(typeof s.title!=="string"||s.title.length>160)throw Error("Use a section title of up to 160 characters.");
  const content=validateRichDocument(s.content);
  images+=richImageCount(content);
  if(images>MAX_RICH_IMAGES)throw Error("Use up to three small illustrations across the lesson plan.");
  return {id:s.id,title:s.title,minutes:optionalInt(s.minutes,0,1440,"Set section time from 0 to 1440 minutes."),content};
 });
 const plan:LessonPlan={version:LESSON_FORMAT_VERSION,week:optionalInt(root.week,1,53,"Choose a week from 1 to 53."),date:dateFor(root.date),durationMinutes:optionalInt(root.durationMinutes,1,1440,"Choose a lesson duration from 1 to 1440 minutes."),sections};
 if(encoder.encode(JSON.stringify(plan)).length>MAX_LESSON_BYTES||lessonPlanPlainText(plan).length>MAX_LESSON_TEXT)throw Error("Lesson plan is too large. Split it into smaller documents or reduce the illustrations.");
 return plan;
}
/** A legacy rich lesson is moved intact into the main section. Nothing is
 * inferred from headings or discarded. This is explicitly triggered in UI. */
export function organizeLesson(content:RichDocument,id:()=>string):LessonPlan{
 const plan=emptyLessonPlan(id);
 const index=plan.sections.findIndex(s=>s.title===LESSON_SECTION_PRESETS[5][0]);
 plan.sections[index]={...plan.sections[index],content:validateRichDocument(content)};
 return validateLessonPlan(plan);
}
/** Separate snapshot for reuse. Clear the scheduled date because the copy
 * is a different teaching session; keep the content, timings and week. */
export function reuseLessonPlan(plan:LessonPlan):LessonPlan{
 return validateLessonPlan({...plan,date:""});
}
