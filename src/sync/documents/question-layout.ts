/** Shared JSON contract. A section format affects only its own questions. */
export type SectionLayout={columns:1|2|3;gap:number;firstWidth:number;divider:"none"|"solid"|"dashed"|"dotted";dividerColor:string;dividerWidth:number;fontSize:number;questionGap:number;choiceGap:number;choiceLayout:"vertical"|"paired"|"horizontal";numberStyle:"dot"|"parentheses";start:number|null;showMarks:boolean;keepTogether:boolean};
export const DEFAULT_SECTION:SectionLayout={columns:1,gap:8,firstWidth:50,divider:"none",dividerColor:"#242424",dividerWidth:.5,fontSize:11,questionGap:6,choiceGap:2,choiceLayout:"vertical",numberStyle:"dot",start:null,showMarks:false,keepTogether:true};
export const QUESTION_LAYOUT_KIND="Question layout";
export const ANSWER_SHAPES=["ellipse","circle","square","rectangle","brackets","lines"] as const;
export type AnswerSheetLayout={showStudentBarcode?:boolean;showDocumentBarcode?:boolean;shape:typeof ANSWER_SHAPES[number];width:number;height:number;stroke:number;borderColor:string;letterColor:string;fontSize:number;numberSize:number;columns:1|2|3|4;columnGap:number;rowGap:number;choiceGap:number;divider:boolean;dividerColor:string;showLogo:boolean;showName:boolean;showAdmission:boolean;showClass:boolean;showIndex:boolean;showCentre:boolean;showPaper:boolean;showSupervisor:boolean;indexDigits:number;centreDigits:number;paperDigits:number;instructions:string;title:string;inkColor:string};
export const DEFAULT_ANSWER_SHEET:AnswerSheetLayout={shape:"ellipse",width:6,height:3.6,stroke:.25,borderColor:"#333333",letterColor:"#222222",fontSize:8,numberSize:9,columns:3,columnGap:3,rowGap:1.4,choiceGap:1,divider:true,dividerColor:"#777777",showLogo:true,showName:true,showAdmission:true,showClass:true,showIndex:true,showCentre:true,showPaper:true,showSupervisor:true,indexDigits:9,centreDigits:5,paperDigits:4,instructions:"Use a pencil. Shade one answer for each question. Erase unwanted marks completely.",title:"OBJECTIVE ANSWER SHEET",inkColor:"#202020"};
export type QuestionLayoutDesign={id:string;name:string;kind:typeof QUESTION_LAYOUT_KIND;section:SectionLayout;answerSheet:AnswerSheetLayout;questionType:string;count:number;options:number;marks:number;heading:string;instructions:string};
const obj=(v:unknown)=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid examination layout.");return v as Record<string,unknown>;};
const n=(v:unknown,min:number,max:number,int=false)=>{if(typeof v!=="number"||!Number.isFinite(v)||v<min||v>max||int&&!Number.isInteger(v))throw Error("Choose a value within the layout limits.");return v;};
const b=(v:unknown)=>{if(typeof v!=="boolean")throw Error("Invalid layout switch.");return v;};
const s=(v:unknown,max:number)=>{if(typeof v!=="string"||v.length>max)throw Error("Invalid layout text.");return v;};
const e=<T extends string>(v:unknown,values:readonly T[]):T=>{if(!values.includes(v as T))throw Error("Invalid layout option.");return v as T;};
const hex=(v:unknown)=>{if(typeof v!=="string"||!/^#[0-9a-f]{6}$/i.test(v))throw Error("Choose a valid colour.");return v.toUpperCase();};
export function validateSectionLayout(raw:unknown):SectionLayout{
 const v=obj(raw);return {columns:n(v.columns,1,3,true) as SectionLayout["columns"],gap:n(v.gap,4,15),firstWidth:n(v.firstWidth,35,65),divider:e(v.divider,["none","solid","dashed","dotted"]),dividerColor:hex(v.dividerColor),dividerWidth:n(v.dividerWidth,.2,3),fontSize:n(v.fontSize,8,18),questionGap:n(v.questionGap,0,20),choiceGap:n(v.choiceGap,0,12),choiceLayout:e(v.choiceLayout,["vertical","paired","horizontal"]),numberStyle:e(v.numberStyle,["dot","parentheses"]),start:v.start===null?null:n(v.start,1,999,true),showMarks:b(v.showMarks),keepTogether:b(v.keepTogether)};
}
export function validateAnswerSheet(raw:unknown):AnswerSheetLayout{
 const v=obj(raw);return {...(v.showStudentBarcode!==undefined?{showStudentBarcode:b(v.showStudentBarcode)}:{}),...(v.showDocumentBarcode!==undefined?{showDocumentBarcode:b(v.showDocumentBarcode)}:{}),shape:e(v.shape,ANSWER_SHAPES),width:n(v.width,3,12),height:n(v.height,2,8),stroke:n(v.stroke,.1,1),borderColor:hex(v.borderColor),letterColor:hex(v.letterColor),fontSize:n(v.fontSize,5,12),numberSize:n(v.numberSize,6,14),columns:n(v.columns,1,4,true) as AnswerSheetLayout["columns"],columnGap:n(v.columnGap,1,8),rowGap:n(v.rowGap,.5,5),choiceGap:n(v.choiceGap,.5,4),divider:b(v.divider),dividerColor:hex(v.dividerColor),showLogo:b(v.showLogo),showName:b(v.showName),showAdmission:b(v.showAdmission),showClass:b(v.showClass),showIndex:b(v.showIndex),showCentre:b(v.showCentre),showPaper:b(v.showPaper),showSupervisor:b(v.showSupervisor),indexDigits:n(v.indexDigits,1,12,true),centreDigits:n(v.centreDigits,1,8,true),paperDigits:n(v.paperDigits,1,8,true),instructions:s(v.instructions,800),title:s(v.title,100),inkColor:hex(v.inkColor)};
}
export function validateQuestionLayoutDesign(raw:unknown):QuestionLayoutDesign{
 const v=obj(raw),id=s(v.id,128),name=s(v.name,160);if(!/^[\w-]+$/.test(id)||!name.trim()||v.kind!==QUESTION_LAYOUT_KIND)throw Error("Enter a template name.");
 const marks=n(v.marks,0,1000);if(!Number.isInteger(marks*4))throw Error("Use quarter marks.");
 return {id,name:name.trim(),kind:QUESTION_LAYOUT_KIND,section:validateSectionLayout(v.section),answerSheet:validateAnswerSheet(v.answerSheet),questionType:e(v.questionType,["multiple_choice","true_false","short_answer","fill_blank","theory","practical","matching"]),count:n(v.count,1,100,true),options:n(v.options,2,6,true),marks,heading:s(v.heading,160),instructions:s(v.instructions,2000)};
}
export const bodyPresets=[
 ["bece","BECE-style objectives","multiple_choice",40,4,2],
 ["wassce","WASSCE-style objectives","multiple_choice",50,4,2],
 ["international","International multiple choice","multiple_choice",40,4,1],
 ["compact","Compact objectives","multiple_choice",30,4,2],
 ["true_false","True / false","true_false",10,2,2],
 ["theory","Theory / essay","theory",5,4,1],
 ["comprehension","Comprehension","short_answer",10,4,1],
 ["fill","Fill in the blanks","fill_blank",10,4,1],
 ["matching","Matching","matching",10,4,1],
 ["practical","Practical / calculation","practical",5,4,1],
] as const;
export function questionLayoutPreset(key:string):QuestionLayoutDesign{
 const p=bodyPresets.find(p=>p[0]===key)??bodyPresets[0],objective=p[2]==="multiple_choice"||p[2]==="true_false";
 return {id:"preset-"+p[0],kind:QUESTION_LAYOUT_KIND,name:p[1],section:{...DEFAULT_SECTION,columns:p[5],divider:["bece","wassce"].includes(p[0])?"solid":"none",choiceLayout:p[0]==="compact"?"paired":"vertical",showMarks:!objective},answerSheet:{...DEFAULT_ANSWER_SHEET},questionType:p[2],count:p[3],options:p[4],marks:objective?1:5,heading:objective?"Paper 1 — Objective Test":p[1],instructions:objective?"Answer all questions. Choose one answer for each question.":""};
}
export function sectionLabel(n:number,layout?:SectionLayout){return layout?.numberStyle==="parentheses"?"("+n+")":n+".";}
export function sectionWidths(layout:SectionLayout){return layout.columns===2?[layout.firstWidth,100-layout.firstWidth]:Array.from({length:layout.columns},()=>100/layout.columns);}
export function sectionFits(contentMm:number,layout:SectionLayout){return sectionWidths(layout).every(w=>(contentMm-(layout.columns-1)*layout.gap)*w/100>=40);}
export function optionColumns(layout:SectionLayout,count:number){return layout.choiceLayout==="horizontal"?count:layout.choiceLayout==="paired"?Math.min(2,count):1;}
