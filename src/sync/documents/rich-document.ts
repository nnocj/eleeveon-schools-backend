/** Canonical school document content v1. Identical in frontend and backend.
 * No HTML, executable content, remote images or arbitrary style strings.
 * Bounded to fit the existing SyncRecord JSON transport.
 */
export const RICH_FORMAT_VERSION=1;
export const MAX_RICH_TEXT=32000;
export const MAX_RICH_BLOCKS=80;
export const MAX_RICH_BYTES=72000;
export const MAX_RICH_COMBINED_BYTES=85000;
export const MAX_RICH_IMAGE_DATA=28000;
export const MAX_RICH_IMAGES=3;
export const MAX_TABLE_ROWS=12;
export const MAX_TABLE_COLS=8;
export const MARKS=["bold","italic","underline","strike","sup","sub"] as const;
export type RichMark=typeof MARKS[number];
export const TEXT_STYLES=["paragraph","heading1","heading2","heading3","bullet","numbered"] as const;
export type TextStyle=typeof TEXT_STYLES[number];
export const ALIGNMENTS=["left","center","right","justify"] as const;
export type RichAlign=typeof ALIGNMENTS[number];
export type RichRun={text:string;marks:RichMark[]};
export type RichTextBlock={id:string;type:"text";style:TextStyle;align:RichAlign;runs:RichRun[]};
export type RichTableBlock={id:string;type:"table";header:boolean;rows:string[][]};
export type RichEquationBlock={id:string;type:"equation";mode:"linear"|"fraction";expression:string;numerator:string;denominator:string};
export type RichImageBlock={id:string;type:"image";data:string;width:number;height:number;caption:string};
export type RichBlock=RichTextBlock|RichTableBlock|RichEquationBlock|RichImageBlock;
export type RichDocument={version:1;blocks:RichBlock[]};
const encoder=new TextEncoder();
const rec=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid formatted content.");return v as Record<string,unknown>;};
const text=(v:unknown,max:number)=>{if(typeof v!=="string"||v.length>max)throw Error("Document text is too long or invalid.");return v;};
const idFor=(v:unknown)=>{if(typeof v!=="string"||!/^[a-zA-Z0-9_-]{1,80}$/.test(v))throw Error("Invalid document block.");return v;};
const int=(v:unknown,min:number,max:number)=>{if(typeof v!=="number"||!Number.isInteger(v)||v<min||v>max)throw Error("Invalid image dimensions.");return v;};
const choice=<T extends string>(v:unknown,options:readonly T[]):T=>{if(typeof v!=="string"||!options.includes(v as T))throw Error("Invalid document formatting.");return v as T;};
export const richRunText=(runs:readonly RichRun[])=>runs.map(r=>r.text).join("");
export function normalizeMarks(marks:readonly RichMark[]):RichMark[]{
 const result=MARKS.filter(m=>marks.includes(m));return result.includes("sup")&&result.includes("sub")?result.filter(m=>m!=="sub"):result;
}
export function compactRuns(runs:readonly RichRun[]):RichRun[]{
 const result:RichRun[]=[];
 for(const run of runs){
  if(!run.text)continue;
  const marks=normalizeMarks(run.marks),last=result[result.length-1];
  if(last&&last.marks.join(",")===marks.join(","))last.text+=run.text;
  else result.push({text:run.text,marks});
 }
 return result.length?result:[{text:"",marks:[]}];
}
function parseRuns(raw:unknown):RichRun[]{
 if(!Array.isArray(raw)||raw.length>1024)throw Error("Too many text styles in one paragraph.");
 return compactRuns(raw.map(item=>{
  const r=rec(item);
  if(!Array.isArray(r.marks)||r.marks.length>MARKS.length)throw Error("Invalid text style.");
  const marks=r.marks.map(m=>choice(m,MARKS));
  return {text:text(r.text,MAX_RICH_TEXT),marks};
 }));
}
/** Only bounded raster JPEGs produced by the local canvas importer. Validate
 * magic bytes and frame dimensions before accepting an inline image.
 */
export function jpegBytes(data:string):Uint8Array{
 if(typeof data!=="string"||data.length>MAX_RICH_IMAGE_DATA||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(data))throw Error("Choose a small JPEG-compatible image.");
 let raw:string;try{raw=atob(data.slice(23));}catch{throw Error("Invalid image encoding.");}
 const out=Uint8Array.from(raw,c=>c.charCodeAt(0));
 if(out.length<12||out[0]!==255||out[1]!==216||out[out.length-2]!==255||out[out.length-1]!==217)throw Error("Invalid JPEG image.");
 return out;
}
export function jpegDimensions(bytes:Uint8Array):{width:number;height:number}{
 let i=2;
 while(i+4<bytes.length){
  if(bytes[i++]!==255)throw Error("Invalid JPEG header.");
  while(i<bytes.length&&bytes[i]===255)i++;
  const marker=bytes[i++];if(marker===0xda||marker===0xd9)break;
  if(marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;
  const n=bytes[i]*256+bytes[i+1];if(n<2||i+n>bytes.length)throw Error("Invalid JPEG segment.");
  if([0xc0,0xc1,0xc2].includes(marker)){
   if(n<8)throw Error("Invalid JPEG frame.");
   const height=bytes[i+3]*256+bytes[i+4],width=bytes[i+5]*256+bytes[i+6];
   if(!width||!height||width>1024||height>1024)throw Error("Image is too large.");
   return {width,height};
  }
  i+=n;
 }
 throw Error("Invalid JPEG frame.");
}
export function richPlainText(doc:RichDocument):string{
 let number=0;
 return doc.blocks.map(b=>{
  if(b.type==="text"){
   if(b.style==="numbered")return (++number)+". "+richRunText(b.runs);
   number=0;return (b.style==="bullet"?"• ":"")+richRunText(b.runs);
  }
  number=0;
  if(b.type==="table")return b.rows.map(r=>r.join("\t")).join("\n");
  if(b.type==="equation")return b.mode==="fraction"?"("+b.numerator+") / ("+b.denominator+")":b.expression;
  return "[Image"+(b.caption?": "+b.caption:"")+"]";
 }).join("\n");
}
export function validateRichDocument(raw:unknown):RichDocument{
 const root=rec(raw);if(root.version!==RICH_FORMAT_VERSION||!Array.isArray(root.blocks)||!root.blocks.length||root.blocks.length>MAX_RICH_BLOCKS)throw Error("Invalid document structure.");
 const ids=new Set<string>();let images=0;
 const blocks:RichBlock[]=root.blocks.map(item=>{
  const b=rec(item),id=idFor(b.id);if(ids.has(id))throw Error("Duplicate document block.");ids.add(id);
  switch(b.type){
   case "text":return {id,type:"text",style:choice(b.style,TEXT_STYLES),align:choice(b.align,ALIGNMENTS),runs:parseRuns(b.runs)};
   case "table":{
    if(!Array.isArray(b.rows)||!b.rows.length||b.rows.length>MAX_TABLE_ROWS||typeof b.header!=="boolean")throw Error("Invalid table.");
    let cols=0;const rows=b.rows.map(r=>{if(!Array.isArray(r)||!r.length||r.length>MAX_TABLE_COLS||cols&&r.length!==cols)throw Error("Invalid table cells.");cols=r.length;return r.map(c=>text(c,2000));});
    return {id,type:"table",header:b.header,rows};
   }
   case "equation":return {id,type:"equation",mode:choice(b.mode,["linear","fraction"] as const),expression:text(b.expression,1000),numerator:text(b.numerator,1000),denominator:text(b.denominator,1000)};
   case "image":{
    if(++images>MAX_RICH_IMAGES)throw Error("Use up to three small illustrations per document.");
    const data=text(b.data,MAX_RICH_IMAGE_DATA),actual=jpegDimensions(jpegBytes(data));
    const width=int(b.width,1,1024),height=int(b.height,1,1024);
    if(actual.width!==width||actual.height!==height)throw Error("Invalid image dimensions.");
    return {id,type:"image",data,width,height,caption:text(b.caption,500)};
   }
   default:throw Error("Unsupported document block.");
  }
 });
 const doc:RichDocument={version:1,blocks};
 const body=richPlainText(doc),size=encoder.encode(JSON.stringify(doc)).length;
 if(body.length>MAX_RICH_TEXT||size>MAX_RICH_BYTES||size+encoder.encode(JSON.stringify(body)).length>MAX_RICH_COMBINED_BYTES)throw Error("Document is too large. Split it or use smaller images.");
 return doc;
}
export function richFromPlain(body:string):RichDocument{
 return {version:1,blocks:[{id:"legacy-text",type:"text",style:"paragraph",align:"left",runs:[{text:body,marks:[]}]}]};
}
const clamp=(n:number,len:number)=>Math.max(0,Math.min(len,Number.isFinite(n)?Math.trunc(n):len));
/** Split by UTF-16 caret offsets, exactly as a native textarea does. */
export function sliceRuns(runs:readonly RichRun[],start:number,end:number):RichRun[]{
 let offset=0;const result:RichRun[]=[];
 for(const r of runs){const a=Math.max(0,start-offset),b=Math.min(r.text.length,end-offset);if(b>a)result.push({text:r.text.slice(a,b),marks:[...r.marks]});offset+=r.text.length;}
 return result;
}
export function marksAt(runs:readonly RichRun[],offset:number):RichMark[]{
 let n=0;for(const r of runs){n+=r.text.length;if(offset<=n)return [...r.marks];}return [...(runs[runs.length-1]?.marks??[])];
}
export function formatRichSelection(runs:readonly RichRun[],start:number,end:number,mark:RichMark):RichRun[]{
 const len=richRunText(runs).length,a=clamp(Math.min(start,end),len),b=clamp(Math.max(start,end),len);
 if(a===b)return compactRuns(runs);
 const middle=sliceRuns(runs,a,b),remove=middle.every(r=>r.marks.includes(mark));
 return compactRuns([...sliceRuns(runs,0,a),...middle.map(r=>({text:r.text,marks:normalizeMarks(remove?r.marks.filter(m=>m!==mark):[...r.marks.filter(m=>!(mark==="sup"&&m==="sub")&&!(mark==="sub"&&m==="sup")),mark])})),...sliceRuns(runs,b,len)]);
}
/** Native input and WAK report whole updated text. Find the changed middle
 * and preserve styles on unchanged ranges. Retain surrogate pairs.
 */
export function replaceRichRunText(runs:readonly RichRun[],value:string,typingMarks?:readonly RichMark[],selection?:{start:number;end:number}):RichRun[]{
 const old=richRunText(runs);
 if(old===value)return compactRuns(runs);
 let a=0,oldEnd=old.length,newEnd=value.length;
 // When native selection is known, prefer that precise replacement
 // (important for repeated letters); fall back to common prefix/suffix.
 const sel=selection&&{start:clamp(Math.min(selection.start,selection.end),old.length),end:clamp(Math.max(selection.start,selection.end),old.length)};
 if(sel&&value.startsWith(old.slice(0,sel.start))&&value.endsWith(old.slice(sel.end))&&value.length>=sel.start+old.length-sel.end){a=sel.start;oldEnd=sel.end;newEnd=value.length-(old.length-sel.end);}
 else{
  while(a<oldEnd&&a<newEnd&&old[a]===value[a])a++;
  while(oldEnd>a&&newEnd>a&&old[oldEnd-1]===value[newEnd-1]){oldEnd--;newEnd--;}
 }
 if(a>0&&/^[\uDC00-\uDFFF]$/.test(old[a]??value[a]??""))a--;
 if(oldEnd<old.length&&/^[\uDC00-\uDFFF]$/.test(old[oldEnd])){oldEnd++;newEnd=Math.min(value.length,newEnd+1);}
 const inserted=value.slice(a,newEnd);
 return compactRuns([...sliceRuns(runs,0,a),...(inserted?[{text:inserted,marks:normalizeMarks(typingMarks??marksAt(runs,a))}]:[]),...sliceRuns(runs,oldEnd,old.length)]);
}
export function moveRichBlock(doc:RichDocument,id:string,step:-1|1):RichDocument{
 const index=doc.blocks.findIndex(b=>b.id===id),next=index+step;if(index<0||next<0||next>=doc.blocks.length)return doc;
 const blocks=[...doc.blocks];[blocks[index],blocks[next]]=[blocks[next],blocks[index]];return {...doc,blocks};
}
