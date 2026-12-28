import {isTemplateFont,validateTemplateStyle,type TemplateStyle} from "../template-art/design-style";
import {validateBarcodeStyle,validateBarcodeBounds,type BarcodeStyle} from "../identity/barcode-design";
/** Shared contract for school-authored academic documents. No HTML/SVG or external image URLs. */
export const ACADEMIC_KINDS=["Student report","Class broadsheet","Subject broadsheet"] as const;
export type AcademicKind=typeof ACADEMIC_KINDS[number];
export type AcademicElement=BarcodeStyle&TemplateStyle&{id:string;text:string;field:string;x:number;y:number;w:number;h:number;size:number;color:string;bold:boolean;image?:string;kind?:"text"|"shape"|"table";fill?:string;border?:number;borderColor?:string;align?:"left"|"center"|"right";font?:string;italic?:boolean;columns?:string;locked?:boolean;labelFor?:string};
export type AcademicDesign={id:string;name:string;kind:AcademicKind;width:number;height:number;background:string;elements:AcademicElement[]};
export const MAX_ACADEMIC_DESIGN_BYTES=1_450_000;
const common=["School name","School logo","School motto","School address","School phone","Branch name","Class","Academic period","Academic structure","Report title","Assessment status","Date","Page"] as const;
const student=["Recipient name","Admission number","Student barcode","Student photo","Gender","Total","Average","GPA","Position","Number on roll","Attendance","Attendance percent","Teacher remark","Headteacher remark","Class teacher","Headteacher","Current period ends","Next period begins","Promotion status","Assessment summary","School signature","Parent signature","GPA maximum"] as const;
const group=["Average","Highest score","Lowest score","Number on roll"] as const;
export const academicFields=(kind:AcademicKind):string[]=>[...common,...(kind==="Student report"?student:group),...(kind==="Subject broadsheet"?["Subject","Subject teacher"]:[])];
export const academicColumns=(kind:AcademicKind):string[]=>kind==="Student report"?["Subject","Score","Grade","Remark","Position","Teacher","GPA","Assessment details","Outcome"]:kind==="Class broadsheet"?["Student","Admission number","Subjects","Subject grades","Total","Average","GPA","Position","Attendance","Aggregate"]:["Student","Admission number","Score","Weighted total","Grade","Remark","Position","GPA","Assessment details","Outcome"];
const imageFields=new Set(["School logo","Student photo","School signature"]);
const requiredFields=(kind:AcademicKind)=>["School name","Report title","Academic period","Class","Assessment status",...(kind==="Student report"?["Recipient name","Admission number"]:kind==="Subject broadsheet"?["Subject"]:[])];
const obj=(v:unknown)=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid academic template.");return v as Record<string,unknown>;};
function txt(v:unknown,max:number,label:string,empty=false){if(typeof v!=="string"||v.length>max||(!empty&&!v.trim())||/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v))throw Error("Invalid "+label+".");return v.trim();}
function num(v:unknown,min:number,max:number){if(typeof v!=="number"||!Number.isFinite(v)||v<min||v>max)throw Error("Invalid academic template dimensions.");return v;}
function hex(v:unknown){if(typeof v!=="string"||!/^#[0-9a-f]{6}$/i.test(v))throw Error("Use a six-digit hex colour.");return v.toUpperCase();}
function bool(v:unknown){if(typeof v!=="boolean")throw Error("Invalid academic template formatting.");return v;}
function raster(v:unknown){if(v==="")return "";if(typeof v!=="string"||v.length>MAX_ACADEMIC_DESIGN_BYTES||!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v))throw Error("Use an embedded PNG, JPEG or WebP image.");const [head,body]=v.split(","),prefix=atob(body.slice(0,24));if(!(head.includes("png")?prefix.startsWith("\x89PNG\r\n\x1a\n"):head.includes("jpeg")?prefix.startsWith("\xff\xd8\xff"):prefix.startsWith("RIFF")&&prefix.slice(8,12)==="WEBP"))throw Error("Invalid raster image.");return v;}
export function isAcademicKind(v:unknown):v is AcademicKind{return ACADEMIC_KINDS.includes(v as AcademicKind);}
export function validateAcademicDesign(value:unknown,forUse=true):AcademicDesign{
 const d=obj(value);if(!isAcademicKind(d.kind)||!Array.isArray(d.elements)||d.elements.length>100)throw Error("Choose an academic template with no more than 100 layers.");
 const kind=d.kind, width=num(d.width,100,500),height=num(d.height,100,500),ids=new Set<string>();
 // Match the existing report printer's exact A4 paper dimensions.
 if(forUse&&(kind==="Student report"?(width!==210||height!==297):(width!==297||height!==210)))throw Error("Use A4 portrait for student reports or A4 landscape for broadsheets.");
 let tables=0;const fields=academicFields(kind);
 const elements=d.elements.map(raw=>{
  const e=obj(raw),id=txt(e.id,128,"layer ID"),field=txt(e.field,80,"field",true),type=e.kind??"text";
  if(ids.has(id)||!["text","shape","table"].includes(String(type))||field&&!fields.includes(field))throw Error("Invalid or duplicate template layer.");ids.add(id);
  if(type!=="text"&&field)throw Error("Use a text layer for dynamic fields.");
  const labelFor=typeof e.labelFor==="string"&&e.labelFor?txt(e.labelFor,80,"label field"):undefined;
  if(labelFor&&(field||type!=="text"||!fields.includes(labelFor)))throw Error("A conditional label must reference a supported field.");
  const x=num(e.x,0,100),y=num(e.y,0,100),w=num(e.w,type==="shape"?.3:1,100),h=num(e.h,type==="shape"?.3:1,100);
  if(x+w>100.001||y+h>100.001)throw Error("A template layer extends beyond the paper.");
  const align=e.align??"left",font=e.font??"Arial";
  if(!["left","center","right"].includes(String(align))||!isTemplateFont(font))throw Error("Invalid academic template font or alignment.");
  let columns:string|undefined;
  if(type==="table"){
   tables++;const names=txt(e.columns,500,"table columns").split(",").map(c=>c.trim());
   const canonical=academicColumns(kind);
   const normalized=names.map(c=>canonical.find(n=>n.toLowerCase()===c.toLowerCase()));
   if(normalized.some(c=>!c)||new Set(normalized).size!==normalized.length||normalized.length>12)throw Error("Select unique supported table columns for this report type.");
   if(forUse){const essentials=kind==="Student report"?["Subject","Score"]:kind==="Class broadsheet"?["Student","Subjects"]:["Student","Score"];if(essentials.some(c=>!normalized.includes(c)))throw Error("Include "+essentials.join(" and ")+" in the results table.");if(w<50||h<20||Number(e.size)<8||Number(e.size)>16)throw Error("Use a results table at least 50% wide and 20% high, with an 8–16 pt font.");}
   columns=normalized.join(", ");
  }
  if(e.image&&field&&!imageFields.has(field)||e.image&&type!=="text")throw Error("A dynamic text or table layer cannot be replaced with an image.");
  // A dynamic image field always uses the school or recipient's real image.
  const image=e.image&&!field?raster(e.image):undefined;
  const bars=field==="Student barcode"?validateBarcodeStyle(e):{};if(field==="Student barcode")validateBarcodeBounds(w*width/100,h*height/100,bars);
  return {...bars,...validateTemplateStyle(e,String(type),field),id,text:txt(e.text,1500,"layer text",true),field,x,y,w,h,size:num(e.size,6,100),color:hex(e.color),bold:bool(e.bold),kind:type as AcademicElement["kind"],align:align as AcademicElement["align"],font:String(font),...(image?{image}:{}),...(columns?{columns}:{}),...(e.fill?{fill:hex(e.fill)}:{}),...(e.border!==undefined?{border:num(e.border,0,12)}:{}),...(e.borderColor?{borderColor:hex(e.borderColor)}:{}),...(e.italic!==undefined?{italic:bool(e.italic)}:{}),...(e.locked!==undefined?{locked:bool(e.locked)}:{}),...(labelFor?{labelFor}:{})};
 });
 if(forUse){if(tables!==1)throw Error("Include exactly one repeating results table.");for(const field of requiredFields(kind))if(!elements.some(e=>e.field===field))throw Error("Add the "+field+" field before using the design.");}
 const result:AcademicDesign={id:txt(d.id,128,"design ID"),name:txt(d.name,200,"template name"),kind,width,height,background:raster(d.background),elements};
 if(new TextEncoder().encode(JSON.stringify(result)).length>MAX_ACADEMIC_DESIGN_BYTES)throw Error("Template exceeds 1.45 MB. Use compressed images.");
 return result;
}
