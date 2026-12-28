import {isTemplateFont,validateTemplateStyle,type TemplateStyle} from "../../template-art/design-style";
import {validateBarcodeStyle,validateBarcodeBounds,type BarcodeStyle} from "../../identity/barcode-design";
/** Shared contract for branch examination formats. No executable/remote artwork. */
export const EXAM_DESIGN_KIND="Examination paper" as const;
export const EXAM_FIELDS=["School logo","School name","School motto","Branch name","School contact","Academic period","Class","Subject","Exam type","Paper title","Paper code","Paper number","Exam date","Duration","Total marks","Candidate name","Candidate number","Candidate class","Centre number","Candidate signature","Instructions","Document title","Page label","Document barcode"] as const;
export type ExamField=typeof EXAM_FIELDS[number];
export type ExamCellMerge={row:number;column:number;rows:number;columns:number};
export type ExamElement=BarcodeStyle&TemplateStyle&{id:string;text:string;field:string;x:number;y:number;w:number;h:number;size:number;color:string;bold:boolean;image?:string;kind?:"text"|"shape"|"table"|"line";strokeStyle?:"solid"|"dashed"|"dotted"|"double";inputStyle?:"line"|"dots"|"boxes"|"none";digitCount?:number;inputLabel?:string;cells?:string[][];columnWeights?:number[];rowWeights?:number[];merges?:ExamCellMerge[];cornerRadius?:number;tableMode?:"manual"|"sections"|"questions";fill?:string;border?:number;borderColor?:string;align?:"left"|"center"|"right";font?:string;italic?:boolean;locked?:boolean};
export type ExamDesign={id:string;name:string;kind:typeof EXAM_DESIGN_KIND;width:number;height:number;background:string;elements:ExamElement[];purpose?:"exam"|"header"|"cover"|"footer"|"lesson";placement?:"compact"|"cover"};
export const EXAM_PRESETS=["school_heading","school_cover","bece","bece_combined","bece_objective","wassce","wassce_combined","wassce_objective","bece_compact","wassce_compact","international","international_edexcel","international_compact","school_letterhead","lesson_heading","school_footer"] as const;
export type ExamPreset=typeof EXAM_PRESETS[number];
export const EXAM_PRESET_LABELS:Record<ExamPreset,string>={school_heading:"School examination · first-page heading",school_cover:"School examination · cover page",bece:"BECE-style · essay cover",bece_combined:"BECE-style · combined papers",bece_objective:"BECE-style · objective cover",wassce:"WASSCE-style · essay cover",wassce_combined:"WASSCE-style · combined papers",wassce_objective:"WASSCE-style · objective cover",bece_compact:"BECE-style · compact heading",wassce_compact:"WASSCE-style · compact heading",international:"Cambridge-style · practice cover",international_edexcel:"Edexcel-style · practice cover",international_compact:"International-style · compact heading",school_letterhead:"School letterhead",lesson_heading:"Lesson note heading",school_footer:"School footer"};
const obj=(v:unknown)=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid examination format.");return v as Record<string,unknown>;};
const str=(v:unknown,max:number,empty=true)=>{if(typeof v!=="string"||v.length>max||(!empty&&!v.trim())||/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v))throw Error("Invalid examination format text.");return v;};
const n=(v:unknown,min:number,max:number)=>{if(typeof v!=="number"||!Number.isFinite(v)||v<min||v>max)throw Error("Invalid examination format dimensions.");return v;};
const color=(v:unknown)=>{if(typeof v!=="string"||!/^#[0-9a-f]{6}$/i.test(v))throw Error("Use a six-digit hex colour.");return v;};
function raster(v:unknown){
 if(v==="")return "";
 if(typeof v!=="string"||v.length>1_450_000||!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v))throw Error("Use an embedded PNG, JPEG or WebP image.");
 const [head,body]=v.split(","),prefix=atob(body.slice(0,24));
 if(!(head.includes("png")?prefix.startsWith("\x89PNG\r\n\x1a\n"):head.includes("jpeg")?prefix.startsWith("\xff\xd8\xff"):prefix.startsWith("RIFF")&&prefix.slice(8,12)==="WEBP"))throw Error("Invalid image.");
 return v;
}
export function validateExamDesign(raw:unknown,forUse=true):ExamDesign{
 const d=obj(raw); if(d.kind!==EXAM_DESIGN_KIND||!Array.isArray(d.elements)||d.elements.length>100)throw Error("Choose an examination design with up to 100 layers.");
 const width=n(d.width,100,400),height=n(d.height,10,500),ids=new Set<string>();
 const purpose=d.purpose??"exam",placement=d.placement??(height/width>=.8?"cover":"compact");
 if(!["exam","header","cover","footer","lesson"].includes(String(purpose))||!["compact","cover"].includes(String(placement)))throw Error("Invalid template placement.");
 if(forUse&&(height/width>1.7||purpose==="exam"&&height/width<.18))throw Error("Use a compact heading or a portrait cover.");
 const elements:ExamElement[]=d.elements.map(raw=>{
  const e=obj(raw),id=str(e.id,128,false),field=str(e.field,80),kind=e.kind??"text";
  if(ids.has(id)||!["text","shape","line","table"].includes(String(kind))||field&&!EXAM_FIELDS.includes(field as ExamField)||field&&kind!=="text"||field&&e.image)throw Error("Invalid examination layer.");
  ids.add(id);const x=n(e.x,0,100),y=n(e.y,0,100),w=n(e.w,kind==="shape"||kind==="line"?.3:1,100),h=n(e.h,kind==="shape"||kind==="line"?.3:1,100);
  if(x+w>100.001||y+h>100.001)throw Error("A layer extends outside the design.");
  const font=String(e.font??"Arial"),align=String(e.align??"left");
  if(!isTemplateFont(font)||!["left","center","right"].includes(align)||typeof e.bold!=="boolean")throw Error("Invalid layer formatting.");
  const strokeStyle=e.strokeStyle??"solid",inputStyle=e.inputStyle??"none",tableMode=e.tableMode??"manual";
  if(!["solid","dashed","dotted","double"].includes(String(strokeStyle))||!["line","dots","boxes","none"].includes(String(inputStyle))||!["manual","sections","questions"].includes(String(tableMode)))throw Error("Invalid design style.");
  const digitCount=e.digitCount===undefined?undefined:n(e.digitCount,1,24);
  if(digitCount!==undefined&&!Number.isInteger(digitCount))throw Error("Enter a whole number of boxes.");
  let cells:string[][]|undefined,columnWeights:number[]|undefined,rowWeights:number[]|undefined,merges:ExamCellMerge[]|undefined;
  if(kind==="table"){
   if(!Array.isArray(e.cells)||e.cells.length<1||e.cells.length>40||!Array.isArray(e.cells[0])||e.cells[0].length<1||e.cells[0].length>12)throw Error("Use a table with 1–40 rows and 1–12 columns.");
   const count=e.cells[0].length;cells=e.cells.map(row=>{if(!Array.isArray(row)||row.length!==count)throw Error("Each table row must have the same number of cells.");return row.map(v=>str(v,160));});
   if(e.columnWeights!==undefined){if(!Array.isArray(e.columnWeights)||e.columnWeights.length!==count)throw Error("Provide one width per column.");columnWeights=e.columnWeights.map(v=>n(v,1,1000));}
   if(e.rowWeights!==undefined){if(tableMode!=="manual"||!Array.isArray(e.rowWeights)||e.rowWeights.length!==cells.length)throw Error("Provide one height per manual table row.");rowWeights=e.rowWeights.map(v=>n(v,1,1000));}
   if(e.merges!==undefined){
    if(tableMode!=="manual"||!Array.isArray(e.merges)||e.merges.length>100)throw Error("Merged cells require a manual table.");
    const occupied=new Set<string>();merges=e.merges.map(raw=>{const m=obj(raw),row=n(m.row,0,cells!.length-1),column=n(m.column,0,count-1),rows=n(m.rows,1,cells!.length-row),columns=n(m.columns,1,count-column);
     if(![row,column,rows,columns].every(Number.isInteger))throw Error("Use whole cell coordinates.");
     for(let r=row;r<row+rows;r++)for(let c=column;c<column+columns;c++){const key=r+":"+c;if(occupied.has(key))throw Error("Merged cells cannot overlap.");occupied.add(key);}
     return {row,column,rows,columns};});
   }
   if(tableMode!=="manual"&&count!==2)throw Error("Examiner tables need two columns.");
  }
  if(inputStyle!=="none"&&kind!=="text")throw Error("Candidate entry styles apply to text fields.");
  const bars=field==="Document barcode"?validateBarcodeStyle(e):{};if(field==="Document barcode"){if(inputStyle!=="none")throw Error("Barcode fields cannot be entry boxes.");validateBarcodeBounds(w*width/100,h*height/100,bars);}
  return {...bars,...validateTemplateStyle(e,String(kind),field,true),id,text:str(e.text,1500),field,x,y,w,h,size:n(e.size,6,100),color:color(e.color),bold:e.bold,kind:kind as ExamElement["kind"],font,align:align as ExamElement["align"],...(e.image?{image:raster(e.image)}:{}),...(e.fill?{fill:color(e.fill)}:{}),...(e.border!==undefined?{border:n(e.border,0,12)}:{}),...(e.borderColor?{borderColor:color(e.borderColor)}:{}),...(e.italic===true?{italic:true}:{}),...(e.locked===true?{locked:true}:{}),strokeStyle:strokeStyle as ExamElement["strokeStyle"],...(inputStyle!=="none"?{inputStyle:inputStyle as ExamElement["inputStyle"],digitCount:digitCount??10,inputLabel:str(e.inputLabel??"",100)}:{}),...(e.cornerRadius!==undefined?{cornerRadius:n(e.cornerRadius,0,30)}:{}),...(cells?{cells,columnWeights,rowWeights,merges,tableMode:tableMode as ExamElement["tableMode"]}:{})};
 });
 if(forUse&&purpose==="exam")for(const field of ["School name","Paper title"])if(!elements.some(e=>e.field===field))throw Error("Add the "+field+" dynamic field before publishing.");
 const result:ExamDesign={id:str(d.id,128,false),name:str(d.name,200,false),kind:EXAM_DESIGN_KIND,width,height,background:raster(d.background),elements,purpose:purpose as ExamDesign["purpose"],placement:placement as ExamDesign["placement"]};
 if(new TextEncoder().encode(JSON.stringify(result)).length>1_450_000)throw Error("Use smaller artwork (1.45 MB per design).");
 return result;
}
export const DEFAULT_EXAM_PUBLICATION:ExamPublication={version:1,format:"original",templateId:"",templateRevision:"",paperCode:"",paperNumber:"",centreNumber:"",date:"",duration:"",totalMarks:"",instructions:"",candidateName:true,candidateNumber:true,candidateClass:true,showLogo:true};
export type ExamPublication={version:1;format:"original"|ExamPreset|"custom";templateId:string;templateRevision:string;paperCode:string;paperNumber:string;centreNumber:string;date:string;duration:string;totalMarks:string;instructions:string;candidateName:boolean;candidateNumber:boolean;candidateClass:boolean;showLogo:boolean;design?:ExamDesign};
export function validateExamPublication(raw:unknown):ExamPublication{
 const d=obj(raw);if(d.version!==1||!["original",...EXAM_PRESETS,"custom"].includes(String(d.format)))throw Error("Choose an examination format.");
 const format=d.format as ExamPublication["format"],templateId=str(d.templateId,128),templateRevision=str(d.templateRevision,80);
 if(format==="custom"&&(!/^[-\w]+$/.test(templateId)||!templateRevision))throw Error("Select a published or saved examination design.");
 const date=str(d.date,10);if(date&&(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date))throw Error("Choose a valid examination date.");
 for(const k of ["candidateName","candidateNumber","candidateClass","showLogo"])if(typeof d[k]!=="boolean")throw Error("Invalid candidate field option.");
 return {version:1,format,templateId:format==="custom"?templateId:"",templateRevision:format==="custom"?templateRevision:"",paperCode:str(d.paperCode,80),paperNumber:str(d.paperNumber,80),centreNumber:str(d.centreNumber??"",80),date,duration:str(d.duration,80),totalMarks:str(d.totalMarks,40),instructions:str(d.instructions,1500),candidateName:!!d.candidateName,candidateNumber:!!d.candidateNumber,candidateClass:!!d.candidateClass,showLogo:!!d.showLogo,...(format!=="original"&&d.design!==undefined?{design:validateExamDesign(d.design,true)}:{})};
}
