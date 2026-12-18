/** Persisted paper options. Keep identical on both sides of document sync. */
export const EXAM_FORMAT_VERSION=1;
export const EXAM_TEMPLATES=["classic_formal","modern_clean","compact_print","letterhead_premium"] as const;
export type ExamTemplate=typeof EXAM_TEMPLATES[number];
export const EXAM_TEMPLATE_LABELS:Record<ExamTemplate,string>={classic_formal:"Classic Formal",modern_clean:"Modern Clean",compact_print:"Compact Print",letterhead_premium:"Letterhead Premium"};
export type ExamLayout={version:1;template:ExamTemplate;paperSize:"A4"|"Letter";fontSize:10|11|12;inkSaving:boolean;showLogo:boolean;showMotto:boolean;showContact:boolean;showCandidateName:boolean;showCandidateNumber:boolean;showCandidateClass:boolean;date:string;paperCode:string;sectionPageBreaks:boolean;pageNumbers:boolean;answerLines:number;showMarks:boolean};
export type MarkingCriterion={id:string;description:string;marks:number};
export const DEFAULT_EXAM_LAYOUT:ExamLayout={version:1,template:"classic_formal",paperSize:"A4",fontSize:11,inkSaving:false,showLogo:true,showMotto:true,showContact:false,showCandidateName:true,showCandidateNumber:true,showCandidateClass:false,date:"",paperCode:"",sectionPageBreaks:false,pageNumbers:true,answerLines:0,showMarks:true};
const booleanKeys=["inkSaving","showLogo","showMotto","showContact","showCandidateName","showCandidateNumber","showCandidateClass","sectionPageBreaks","pageNumbers","showMarks"] as const;
const record=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid paper layout.");return v as Record<string,unknown>;};
export function normalizeExamColor(color:unknown):string{
 if(typeof color!=="string")return "#25364C";
 const c=color.trim();
 if(/^#[0-9a-f]{6}$/i.test(c))return c.toUpperCase();
 if(/^#[0-9a-f]{3}$/i.test(c))return "#"+[...c.slice(1)].map(v=>v+v).join("").toUpperCase();
 return "#25364C";
}
export function examAccent(layout:ExamLayout,color:unknown){return layout.inkSaving||layout.template==="compact_print"?"#202020":normalizeExamColor(color);}
export function examDimensions(layout:ExamLayout){
 const compact=layout.template==="compact_print";
 const width=layout.paperSize==="A4"?11906:12240,height=layout.paperSize==="A4"?16838:15840,margin=compact?850:1021;
 return {width,height,margin,contentWidth:width-2*margin,marginMm:compact?15:18};
}
export function validateExamLayout(raw:unknown):ExamLayout{
 const v=record(raw);
 if(v.version!==EXAM_FORMAT_VERSION||!EXAM_TEMPLATES.includes(v.template as ExamTemplate)||!["A4","Letter"].includes(String(v.paperSize))||![10,11,12].includes(v.fontSize as number))throw Error("Choose a valid examination template, paper size and font size.");
 for(const key of booleanKeys)if(typeof v[key]!=="boolean")throw Error("Invalid paper layout option.");
 if(typeof v.answerLines!=="number"||!Number.isInteger(v.answerLines)||v.answerLines<0||v.answerLines>12)throw Error("Use 0 to 12 answer lines per written question.");
 if(typeof v.paperCode!=="string"||v.paperCode.length>60||typeof v.date!=="string"||v.date.length>10)throw Error("Invalid paper code or date.");
 if(v.date){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(v.date))throw Error("Choose a valid examination date.");
  const date=new Date(v.date+"T00:00:00Z");
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==v.date)throw Error("Choose a valid examination date.");
 }
 return {version:1,template:v.template as ExamTemplate,paperSize:v.paperSize as ExamLayout["paperSize"],fontSize:v.fontSize as ExamLayout["fontSize"],inkSaving:v.inkSaving as boolean,showLogo:v.showLogo as boolean,showMotto:v.showMotto as boolean,showContact:v.showContact as boolean,showCandidateName:v.showCandidateName as boolean,showCandidateNumber:v.showCandidateNumber as boolean,showCandidateClass:v.showCandidateClass as boolean,date:v.date,paperCode:v.paperCode,sectionPageBreaks:v.sectionPageBreaks as boolean,pageNumbers:v.pageNumbers as boolean,answerLines:v.answerLines,showMarks:v.showMarks as boolean};
}
export function validateMarkingCriteria(raw:unknown):MarkingCriterion[]{
 if(!Array.isArray(raw)||raw.length>20)throw Error("Use up to 20 marking criteria per question.");
 const ids=new Set<string>();
 return raw.map(item=>{
  const v=record(item);
  if(typeof v.id!=="string"||!/^[a-zA-Z0-9_-]{1,80}$/.test(v.id)||ids.has(v.id))throw Error("Invalid marking criterion.");
  ids.add(v.id);
  if(typeof v.description!=="string"||v.description.length>2000)throw Error("Marking criterion is too long.");
  if(typeof v.marks!=="number"||!Number.isFinite(v.marks)||v.marks<0||v.marks>1000||!Number.isInteger(v.marks*4))throw Error("Use quarter-mark increments.");
  return {id:v.id,description:v.description,marks:v.marks};
 });
}
export const criterionTotal=(rows:readonly MarkingCriterion[])=>rows.reduce((n,r)=>n+r.marks,0);
export function formatExamDate(value:string){
 if(!value)return "";
 const [year,month,day]=value.split("-");
 const names=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
 return day+" "+(names[Number(month)-1]??month)+" "+year;
}
export function candidateFields(layout:ExamLayout):string[]{
 return [...(layout.showCandidateName?["Candidate name"]:[]),...(layout.showCandidateNumber?["Candidate / admission number"]:[]),...(layout.showCandidateClass?["Class / stream"]:[])];
}
