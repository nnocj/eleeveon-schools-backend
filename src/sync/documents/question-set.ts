import {validateSectionLayout,validateAnswerSheet,sectionLabel,type SectionLayout,type AnswerSheetLayout} from "./question-layout";
import {DEFAULT_EXAM_LAYOUT,validateExamLayout,validateMarkingCriteria,criterionTotal,type ExamLayout,type MarkingCriterion} from "./exam-layout";
import { mathIsComplete, richImageCount,richFromPlain,richPlainText,richRunText,validateRichDocument,type RichDocument,type RichMark,type TextStyle} from "./rich-document";

/** School-owned structured papers and reusable collections. Versioned and
 * deliberately bounded for the current offline JSON sync transport. */
export const QUESTION_FORMAT_VERSION=1;
export const MAX_QUESTIONS=100;
export const MAX_SECTIONS=12;
export const MAX_QUESTION_SET_BYTES=65000;
export const QUESTION_TYPES=["multiple_choice","true_false","short_answer","fill_blank","theory","practical","matching"] as const;
export type QuestionType=typeof QUESTION_TYPES[number];
export const QUESTION_LABELS:Record<QuestionType,string>={multiple_choice:"Multiple choice",true_false:"True / false",short_answer:"Short answer",fill_blank:"Fill in the blank",theory:"Theory / essay",practical:"Practical / calculation",matching:"Matching"};
export type Question={id:string;type:QuestionType;prompt:RichDocument;marks:number;topic:string;options:string[];correctIndex:number|null;answer:string;rubric?:MarkingCriterion[]};
export type QuestionSection={id:string;title:string;instructions:string;questions:Question[];answerCount?:number|null;bodyLayout?:SectionLayout};
export type QuestionSet={version:1;instructions:string;durationMinutes:number|null;sections:QuestionSection[];layout?:ExamLayout;answerSheet?:AnswerSheetLayout};
export type QuestionAudience="student"|"key";
const encoder=new TextEncoder();
function object(v:unknown):Record<string,unknown>{
 if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid question details.");
 return v as Record<string,unknown>;
}
function string(v:unknown,max:number,name:string){
 if(typeof v!=="string"||v.length>max)throw Error(name+" is too long or invalid.");
 return v;
}
function identity(v:unknown){
 if(typeof v!=="string"||!/^[a-zA-Z0-9_-]{1,80}$/.test(v))throw Error("Invalid question identity.");
 return v;
}
export function questionCount(s:QuestionSet){return s.sections.reduce((n,section)=>n+section.questions.length,0);}
export function sectionMarks(s:QuestionSection){return s.questions.reduce((n,q)=>n+q.marks,0);}
/** Optional sections have an exact awarded total only when all alternatives
 * carry the same marks. A draft can remain incomplete; exports are gated. */
export function optionalSectionIssue(s:QuestionSection):string|null {
 if(s.answerCount==null)return null;
 if(s.answerCount<1||s.answerCount>s.questions.length)return "Choose a valid number of questions to answer.";
 if(s.answerCount<s.questions.length&&s.questions.some(q=>q.marks!==s.questions[0]?.marks))return "Optional questions must carry equal marks.";
 return null;
}
export function sectionAwardedMarks(s:QuestionSection):number {
 if(s.answerCount==null||optionalSectionIssue(s)||s.answerCount===s.questions.length)return sectionMarks(s);
 return s.answerCount*(s.questions[0]?.marks??0);
}
export function questionSetMarks(s:QuestionSet){return s.sections.reduce((n,section)=>n+sectionAwardedMarks(section),0);}
export function usesExamFormat(s:QuestionSet|undefined){return !!s?.layout;}
export const optionLabel=(i:number)=>String.fromCharCode(65+i);
export const choicesFor=(q:Question)=>q.type==="true_false"?["True","False"]:q.type==="multiple_choice"?q.options:[];
export function emptyQuestion(id:string,type:QuestionType="multiple_choice"):Question{
 return {id,type,prompt:richFromPlain(""),marks:1,topic:"",options:type==="multiple_choice"?["","","",""]:[],correctIndex:null,answer:""};
}
export function emptyQuestionSet(sectionId:string):QuestionSet{
 return {version:QUESTION_FORMAT_VERSION,instructions:"",durationMinutes:null,sections:[{id:sectionId,title:"",instructions:"",questions:[]}]};
}
/** Changing a question type retains its prompt, marks, topic and free marking
 * notes. Options are reset only where the new type cannot use them. */
export function changeQuestionType(q:Question,type:QuestionType):Question{
 if(q.type===type)return q;
 return {...q,type,options:type==="multiple_choice"?["","","",""]:[],correctIndex:null};
}
export function copyQuestion(q:Question,id:string):Question{
 return {...q,id,prompt:validateRichDocument(q.prompt),options:[...q.options],...(q.rubric?{rubric:validateMarkingCriteria(q.rubric)}:{})};
}
export function moveInList<T>(items:readonly T[],index:number,direction:-1|1):T[]{
 const to=index+direction;if(index<0||index>=items.length||to<0||to>=items.length)return [...items];
 const next=[...items];[next[index],next[to]]=[next[to],next[index]];return next;
}
export function appendQuestion(set:QuestionSet,sectionId:string,q:Question):QuestionSet{
 if(!set.sections.some(s=>s.id===sectionId))throw Error("Choose a section first.");
 return validateQuestionSet({...set,sections:set.sections.map(s=>s.id===sectionId?{...s,questions:[...s.questions,q]}:s)});
}
/** Incomplete saved papers are permitted so teachers can prepare over time.
 * Printable readiness is separate. Never accept arbitrary HTML or cross-record
 * question links; imports are independent copies of validated content. */
export function validateQuestionSet(raw:unknown):QuestionSet{
 const root=object(raw);
 if(root.version!==QUESTION_FORMAT_VERSION||!Array.isArray(root.sections)||!root.sections.length||root.sections.length>MAX_SECTIONS)throw Error("Invalid test sections.");
 const duration=root.durationMinutes;
 if(duration!==null&&(typeof duration!=="number"||!Number.isInteger(duration)||duration<1||duration>1440))throw Error("Enter a duration from 1 to 1440 minutes.");
 const ids=new Set<string>();let count=0,images=0;
 const unique=(v:unknown)=>{const id=identity(v);if(ids.has(id))throw Error("Duplicate section or question.");ids.add(id);return id;};
 const sections:QuestionSection[]=root.sections.map(rawSection=>{
  const s=object(rawSection),id=unique(s.id);
  if(!Array.isArray(s.questions))throw Error("Invalid question list.");
  const questions:Question[]=s.questions.map(rawQuestion=>{
   if(++count>MAX_QUESTIONS)throw Error("Use up to "+MAX_QUESTIONS+" questions in one document.");
   const q=object(rawQuestion),id=unique(q.id),type=q.type as QuestionType;
   if(!QUESTION_TYPES.includes(type))throw Error("Choose a question type.");
   const marks=q.marks;if(typeof marks!=="number"||!Number.isFinite(marks)||marks<0||marks>1000||!Number.isInteger(marks*4))throw Error("Use marks from 0 to 1000, in quarter-mark increments.");
   const prompt=validateRichDocument(q.prompt);
   images+=richImageCount(prompt);
   if(images>3)throw Error("Use up to three small illustrations in a test or question collection.");
   if(!Array.isArray(q.options))throw Error("Invalid answer options.");
   let options:string[]=[];
   if(type==="multiple_choice"){
    if(q.options.length<2||q.options.length>6)throw Error("Multiple-choice questions need 2 to 6 options.");
    options=q.options.map(v=>string(v,1000,"Answer option"));
   }else if(q.options.length)throw Error("Unexpected answer options.");
   const correctIndex=q.correctIndex,max=type==="multiple_choice"?options.length:type==="true_false"?2:0;
   if(correctIndex!==null&&(typeof correctIndex!=="number"||!Number.isInteger(correctIndex)||correctIndex<0||correctIndex>=max))throw Error("Choose a valid correct option.");
   return {id,type,prompt,marks,topic:string(q.topic,120,"Topic"),options,correctIndex,answer:string(q.answer,4000,"Answer or marking notes"),...(q.rubric!==undefined?{rubric:validateMarkingCriteria(q.rubric)}:{})};
  });
  const answerCount=s.answerCount;
  if(answerCount!==undefined&&answerCount!==null&&(typeof answerCount!=="number"||!Number.isInteger(answerCount)||answerCount<1||answerCount>MAX_QUESTIONS))throw Error("Invalid optional question count.");
  return {id,title:string(s.title,160,"Section title"),instructions:string(s.instructions,2000,"Section instructions"),questions,...(s.bodyLayout!==undefined?{bodyLayout:validateSectionLayout(s.bodyLayout)}:{}),...(answerCount!==undefined?{answerCount:answerCount as number|null}:{})};
 });
 // A persistent layout marker ensures older clients cannot silently remove
 // selection rules or marking criteria even when questions are copied.
 const enhanced=root.layout!==undefined||root.answerSheet!==undefined||sections.some(s=>s.bodyLayout!==undefined)||sections.some(s=>s.answerCount!==undefined||s.questions.some(q=>q.rubric!==undefined));
 const set:QuestionSet={version:QUESTION_FORMAT_VERSION,instructions:string(root.instructions,4000,"Instructions"),durationMinutes:duration as number|null,sections,...(root.answerSheet!==undefined?{answerSheet:validateAnswerSheet(root.answerSheet)}:{}),...(enhanced?{layout:root.layout!==undefined?validateExamLayout(root.layout):{...DEFAULT_EXAM_LAYOUT}}:{})};
 if(encoder.encode(JSON.stringify(set)).length>MAX_QUESTION_SET_BYTES)throw Error("Test is too large. Split it or use smaller illustrations.");
 if(questionSetPlainText(set).length>32000)throw Error("Test text is too long. Split it into smaller documents.");
 return set;
}
export function questionReadiness(q:Question):string|null{
 if(q.prompt.blocks.some(b=>b.type==="math"&&!mathIsComplete(b.formula)))return "Complete every equation part.";
 if(!q.prompt.blocks.some(b=>b.type==="image"||b.type==="drawing"&&b.objects.length>0||b.type==="text"&&!!richRunText(b.runs).trim()||b.type==="table"&&b.rows.some(r=>r.some(v=>v.trim()))||b.type==="math"&&mathIsComplete(b.formula)||b.type==="equation"&&(b.mode==="linear"?!!b.expression.trim():!!b.numerator.trim()&&!!b.denominator.trim())))return "Enter the question.";
 if(q.type==="multiple_choice"){
  const values=q.options.map(v=>v.trim());
  if(values.some(v=>!v))return "Complete every answer option.";
  if(new Set(values.map(v=>v.normalize("NFC").toLowerCase())).size!==values.length)return "Use different answer options.";
 }
 return null;
}
export function paperReadiness(s:QuestionSet):string|null{
 if(!questionCount(s))return "Add at least one question.";
 let n=0;
 for(const section of s.sections){if(section.bodyLayout?.start!=null)n=section.bodyLayout.start-1;const optionalIssue=optionalSectionIssue(section);if(optionalIssue)return (section.title||"Section")+": "+optionalIssue;for(const q of section.questions){n++;const issue=questionReadiness(q);if(issue)return "Question "+n+": "+issue;}}
 return null;
}
function line(text:string,style:TextStyle="paragraph",marks:RichMark[]=[]):RichDocument {
 return {version:1,blocks:[{id:"line",type:"text",style,align:"left",runs:[{text,marks}]}]};
}
export function markingSchemeReadiness(set:QuestionSet):string|null{
 let n=0;
 for(const section of set.sections){if(section.bodyLayout?.start!=null)n=section.bodyLayout.start-1;for(const q of section.questions){
  n++;
  if(q.rubric?.length&&(q.rubric.some(r=>!r.description.trim())||criterionTotal(q.rubric)!==q.marks))return "Question "+n+": complete the criteria and match their marks to the question total.";
 }}
 return null;
}
export type ExamPrintGroup={kind:"intro"|"section"|"question";parts:RichDocument[];pageBreakBefore:boolean;answerLines:number;bodyLayout?:SectionLayout;choices?:string[];sectionStart?:boolean};
/** Student groups never contain answer flags, topics, rubrics or answer notes.
 * Keep question and section grouping so renderers can apply pagination. */
function projectGroups(set:QuestionSet,audience:QuestionAudience):ExamPrintGroup[]{
 const sections=set.sections,groups:ExamPrintGroup[]=[],layout=set.layout;
 const add=(kind:ExamPrintGroup["kind"],parts:RichDocument[],pageBreakBefore=false,answerLines=0,bodyLayout?:SectionLayout,choices?:string[],sectionStart=false)=>groups.push({kind,parts,pageBreakBefore,answerLines,...(bodyLayout?{bodyLayout}:{}),...(choices?{choices}:{}),...(sectionStart?{sectionStart}: {})});
 if(audience==="student"){
  const parts=[line([set.durationMinutes===null?"":"Duration: "+set.durationMinutes+" minutes","Total marks: "+questionSetMarks(set)].filter(Boolean).join(" · "),"paragraph",["bold"])];
  if(set.instructions.trim())parts.push(line(set.instructions));add("intro",parts);
 }else add("intro",[line((layout?"CONFIDENTIAL — Marking scheme":"Teacher copy — answer key")+" · Total marks: "+questionSetMarks(set),"paragraph",["bold"])]);
 let n=0;
 sections.forEach((s,i)=>{
  const parts:RichDocument[]=[];
  if(s.title.trim()||sections.length>1)parts.push(line((s.title.trim()||"Section "+(i+1))+" · "+sectionAwardedMarks(s)+" marks","heading2"));
  if(s.answerCount!=null&&s.answerCount<s.questions.length)parts.push(line("Answer "+s.answerCount+" of the "+s.questions.length+" questions in this section.","paragraph",["bold"]));
  if(audience==="student"&&s.instructions.trim())parts.push(line(s.instructions));
  if(parts.length||layout?.sectionPageBreaks&&i>0||sections.some(x=>x.bodyLayout))add("section",parts,!!layout?.sectionPageBreaks&&i>0,0,undefined,undefined,true);
  if(s.bodyLayout?.start!=null)n=s.bodyLayout.start-1;
  for(const q of s.questions){
   n++;
   const questionParts=[line((s.bodyLayout?sectionLabel(n,s.bodyLayout):"Question "+n)+(audience==="key"||(s.bodyLayout?s.bodyLayout.showMarks:layout?.showMarks!==false)?" · "+q.marks+(q.marks===1?" mark":" marks"):""),"paragraph",["bold"])];
   const choices=choicesFor(q);
   if(audience==="student"){
    const first=q.prompt.blocks[0];
    if(s.bodyLayout&&first?.type==="text"&&first.style==="paragraph"){
     const prefix=sectionLabel(n,s.bodyLayout)+(s.bodyLayout.showMarks?" ("+q.marks+(q.marks===1?" mark":" marks")+")":"")+" ";
     questionParts.splice(0,1,{...q.prompt,blocks:[{...first,runs:[{text:prefix,marks:["bold"]},...first.runs]},...q.prompt.blocks.slice(1)]});
    }else questionParts.push(q.prompt);
    if(choices.length)questionParts.push(line(choices.map((v,j)=>optionLabel(j)+". "+v).join("\n")));
   }else{
    const choice=q.correctIndex===null?"":optionLabel(q.correctIndex)+". "+(choices[q.correctIndex]??"");
    const value=[choice,q.answer.trim()].filter(Boolean).join("\n");
    if(value)questionParts.push(line(value));
    else if(!q.rubric?.length)questionParts.push(line(choices.length?"Correct option not set.":"Answer notes not set."));
    if(q.rubric?.length){
     // Native editable table, chunked to respect the existing rich table limits.
     for(let first=0;first<q.rubric.length;first+=11){
      const rows=[["Marking criterion","Marks"],...q.rubric.slice(first,first+11).map(r=>[r.description,String(r.marks)])];
      questionParts.push({version:1,blocks:[{id:"rubric",type:"table",header:true,rows}]});
     }
     questionParts.push(line("Allocated: "+criterionTotal(q.rubric)+" / "+q.marks+" marks","paragraph",["bold"]));
    }
   }
   add("question",questionParts,false,audience==="student"&&!choices.length?(layout?.answerLines??0):0,audience==="student"?s.bodyLayout:undefined,audience==="student"&&s.bodyLayout&&choices.length?choices:undefined);
  }
 });
 return groups;
}
export function questionSetPlainText(set:QuestionSet):string{
 return projectGroups(set,"student").flatMap(g=>g.parts).map(richPlainText).join("\n");
}
export function questionExportGroups(raw:QuestionSet,audience:QuestionAudience="student"):ExamPrintGroup[]{
 const set=validateQuestionSet(raw),issue=paperReadiness(set);
 if(issue)throw Error(issue);
 if(audience!=="student"&&audience!=="key")throw Error("Invalid test export.");
 if(audience==="key"){const markingIssue=markingSchemeReadiness(set);if(markingIssue)throw Error(markingIssue);}
 return projectGroups(set,audience);
}
export function questionExportParts(raw:QuestionSet,audience:QuestionAudience="student"):RichDocument[]{
 return questionExportGroups(raw,audience).flatMap(g=>g.parts);
}
