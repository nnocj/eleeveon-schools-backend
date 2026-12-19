/** Canonical school document content v1/v2/v3/v4. Identical in frontend and backend.
 * No HTML, executable content, remote images or arbitrary style strings.
 * Bounded to fit the existing SyncRecord JSON transport.
 */
// Handshake capability; v1 documents remain valid and are not migrated on read.
export const RICH_FORMAT_VERSION=5;
export const RICH_FONTS=["Arial","Calibri","Cambria","Georgia","Times New Roman","Verdana","Courier New","Noto Sans","Noto Serif"] as const;
export type RichFont=typeof RICH_FONTS[number];
export type RichRunFormat={font?:RichFont;size?:number;color?:string;highlight?:string};
export type RichParagraphFormat={before?:number;after?:number;line?:number;indent?:number;firstLine?:number};
export const RICH_LINE_SPACINGS=[1,1.15,1.25,1.5,2] as const;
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
export type RichRun={text:string;marks:RichMark[];format?:RichRunFormat};
export type RichTextBlock={id:string;type:"text";style:TextStyle;align:RichAlign;runs:RichRun[];paragraph?:RichParagraphFormat};
export type RichTableBlock={id:string;type:"table";header:boolean;rows:string[][]};
export type RichEquationBlock={id:string;type:"equation";mode:"linear"|"fraction";expression:string;numerator:string;denominator:string};
export type RichImageBlock={id:string;type:"image";data:string;width:number;height:number;caption:string;layout?:RichImageLayout};
export type RichLayoutBreak={id:string;type:"layout_break";kind:"page"|"column"|"section";columns:1|2|3;start:"continuous"|"next_page"};
export type RichBlock=RichTextBlock|RichTableBlock|RichEquationBlock|RichImageBlock|RichDrawingBlock|RichMathBlock|RichLayoutBreak;
export type RichDocument={version:1|2|3|4|5;blocks:RichBlock[]};
const encoder=new TextEncoder();
const rec=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid formatted content.");return v as Record<string,unknown>;};
const text=(v:unknown,max:number)=>{if(typeof v!=="string"||v.length>max)throw Error("Document text is too long or invalid.");return v;};
const idFor=(v:unknown)=>{if(typeof v!=="string"||!/^[a-zA-Z0-9_-]{1,80}$/.test(v))throw Error("Invalid document block.");return v;};
const int=(v:unknown,min:number,max:number)=>{if(typeof v!=="number"||!Number.isInteger(v)||v<min||v>max)throw Error("Invalid image dimensions.");return v;};
const choice=<T extends string>(v:unknown,options:readonly T[]):T=>{if(typeof v!=="string"||!options.includes(v as T))throw Error("Invalid document formatting.");return v as T;};
function boundedNumber(value:unknown,min:number,max:number,step=1):number{
 if(typeof value!=="number"||!Number.isFinite(value)||value<min||value>max||Math.abs(value/step-Math.round(value/step))>1e-8)throw Error("Invalid document formatting value.");
 return value;
}
function colorValue(value:unknown):string{
 if(typeof value!=="string"||!/^#[0-9a-f]{6}$/i.test(value))throw Error("Invalid document colour.");
 return value.toUpperCase();
}
export function normalizeRunFormat(value:unknown):RichRunFormat|undefined{
 if(value===undefined)return undefined;
 const raw=rec(value),out:RichRunFormat={};
 if(raw.font!==undefined)out.font=choice(raw.font,RICH_FONTS);
 if(raw.size!==undefined)out.size=boundedNumber(raw.size,8,72,.5);
 if(raw.color!==undefined)out.color=colorValue(raw.color);
 if(raw.highlight!==undefined)out.highlight=colorValue(raw.highlight);
 return Object.keys(out).length?out:undefined;
}
export function normalizeParagraphFormat(value:unknown):RichParagraphFormat|undefined{
 if(value===undefined)return undefined;
 const raw=rec(value),out:RichParagraphFormat={};
 if(raw.before!==undefined)out.before=boundedNumber(raw.before,0,72);
 if(raw.after!==undefined)out.after=boundedNumber(raw.after,0,72);
 if(raw.line!==undefined){if(typeof raw.line!=="number"||!RICH_LINE_SPACINGS.some(v=>v===raw.line))throw Error("Invalid line spacing.");out.line=raw.line;}
 if(raw.indent!==undefined)out.indent=boundedNumber(raw.indent,0,144);
 if(raw.firstLine!==undefined)out.firstLine=boundedNumber(raw.firstLine,0,72);
 return Object.keys(out).length?out:undefined;
}
function styledRun(text:string,marks:readonly RichMark[],format?:RichRunFormat):RichRun{
 const f=normalizeRunFormat(format);
 return {text,marks:normalizeMarks(marks),...(f?{format:f}:{})};
}
export const runFormatAt=(runs:readonly RichRun[],offset:number):RichRunFormat=>{
 let n=0;for(const r of runs){n+=r.text.length;if(offset<=n)return {...r.format};}return {...runs[runs.length-1]?.format};
};
export const richRunText=(runs:readonly RichRun[])=>runs.map(r=>r.text).join("");
export function normalizeMarks(marks:readonly RichMark[]):RichMark[]{
 const result=MARKS.filter(m=>marks.includes(m));return result.includes("sup")&&result.includes("sub")?result.filter(m=>m!=="sub"):result;
}
export function compactRuns(runs:readonly RichRun[]):RichRun[]{
 const result:RichRun[]=[];
 for(const run of runs){
  if(!run.text)continue;
  const normalized=styledRun(run.text,run.marks,run.format),last=result[result.length-1];
  if(last&&last.marks.join(",")===normalized.marks.join(",")&&JSON.stringify(last.format)===JSON.stringify(normalized.format))last.text+=run.text;
  else result.push(normalized);
 }
 return result.length?result:[{text:"",marks:[]}];
}
function parseRuns(raw:unknown):RichRun[]{
 if(!Array.isArray(raw)||raw.length>1024)throw Error("Too many text styles in one paragraph.");
 return compactRuns(raw.map(item=>{
  const r=rec(item);
  if(!Array.isArray(r.marks)||r.marks.length>MARKS.length)throw Error("Invalid text style.");
  const marks=r.marks.map(m=>choice(m,MARKS));
  return styledRun(text(r.text,MAX_RICH_TEXT),marks,normalizeRunFormat(r.format));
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
  if(b.type==="drawing")return drawingPlainText(b);
  if(b.type==="math")return mathPlainText(b.formula);
  if(b.type==="layout_break")return "";
  return "[Image"+(b.caption?": "+b.caption:"")+"]";
 }).join("\n");
}
export function validateRichDocument(raw:unknown):RichDocument{
 const root=rec(raw);if((root.version!==1&&root.version!==2&&root.version!==3&&root.version!==4&&root.version!==RICH_FORMAT_VERSION)||!Array.isArray(root.blocks)||!root.blocks.length||root.blocks.length>MAX_RICH_BLOCKS)throw Error("Invalid document structure.");
 const ids=new Set<string>();let images=0;
 const blocks:RichBlock[]=root.blocks.map(item=>{
  const b=rec(item),id=idFor(b.id);if(ids.has(id))throw Error("Duplicate document block.");ids.add(id);
  switch(b.type){
   case "text":{
    const paragraph=normalizeParagraphFormat(b.paragraph);
    return {id,type:"text",style:choice(b.style,TEXT_STYLES),align:choice(b.align,ALIGNMENTS),runs:parseRuns(b.runs),...(paragraph?{paragraph}:{})};
   }
   case "table":{
    if(!Array.isArray(b.rows)||!b.rows.length||b.rows.length>MAX_TABLE_ROWS||typeof b.header!=="boolean")throw Error("Invalid table.");
    let cols=0;const rows=b.rows.map(r=>{if(!Array.isArray(r)||!r.length||r.length>MAX_TABLE_COLS||cols&&r.length!==cols)throw Error("Invalid table cells.");cols=r.length;return r.map(c=>text(c,2000));});
    return {id,type:"table",header:b.header,rows};
   }
   case "layout_break":return {id,type:"layout_break",kind:choice(b.kind,["page","column","section"] as const),columns:int(b.columns,1,3) as 1|2|3,start:choice(b.start,["continuous","next_page"] as const)};
   case "math":return {id,type:"math",formula:validateMath(b.formula)};
   case "equation":return {id,type:"equation",mode:choice(b.mode,["linear","fraction"] as const),expression:text(b.expression,1000),numerator:text(b.numerator,1000),denominator:text(b.denominator,1000)};
   case "image":{
    if(++images>MAX_RICH_IMAGES)throw Error("Use up to three small illustrations per document.");
    const data=text(b.data,MAX_RICH_IMAGE_DATA),actual=jpegDimensions(jpegBytes(data));
    const width=int(b.width,1,1024),height=int(b.height,1,1024);
    if(actual.width!==width||actual.height!==height)throw Error("Invalid image dimensions.");
    const layout=normalizeImageLayout(b.layout);
    return {id,type:"image",data,width,height,caption:text(b.caption,500),...(layout?{layout}:{})};
   }
   case "drawing":{const drawing=validateDrawing(b,id);images+=drawing.objects.filter(o=>o.kind==="image").length;if(images>MAX_RICH_IMAGES)throw Error("Use up to three small illustrations per document.");return drawing;}
   default:throw Error("Unsupported document block.");
  }
 });
 const doc:RichDocument={version:root.version===5||blocks.some(b=>b.type==="layout_break")?5:root.version===4||blocks.some(b=>b.type==="math")?4:root.version===3||blocks.some(b=>b.type==="drawing"||b.type==="image"&&b.layout)?3:root.version===2||blocks.some(b=>b.type==="text"&&(b.paragraph||b.runs.some(r=>r.format)))?2:1,blocks};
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
 for(const r of runs){const a=Math.max(0,start-offset),b=Math.min(r.text.length,end-offset);if(b>a)result.push(styledRun(r.text.slice(a,b),r.marks,r.format));offset+=r.text.length;}
 return result;
}
export function marksAt(runs:readonly RichRun[],offset:number):RichMark[]{
 let n=0;for(const r of runs){n+=r.text.length;if(offset<=n)return [...r.marks];}return [...(runs[runs.length-1]?.marks??[])];
}
export function formatRichSelection(runs:readonly RichRun[],start:number,end:number,mark:RichMark):RichRun[]{
 const len=richRunText(runs).length,a=clamp(Math.min(start,end),len),b=clamp(Math.max(start,end),len);
 if(a===b)return compactRuns(runs);
 const middle=sliceRuns(runs,a,b),remove=middle.every(r=>r.marks.includes(mark));
 return compactRuns([...sliceRuns(runs,0,a),...middle.map(r=>({...r,marks:normalizeMarks(remove?r.marks.filter(m=>m!==mark):[...r.marks.filter(m=>!(mark==="sup"&&m==="sub")&&!(mark==="sub"&&m==="sup")),mark])})),...sliceRuns(runs,b,len)]);
}
/** Native input and WAK report whole updated text. Find the changed middle
 * and preserve styles on unchanged ranges. Retain surrogate pairs.
 */
export function replaceRichRunText(runs:readonly RichRun[],value:string,typingMarks?:readonly RichMark[],selection?:{start:number;end:number},typingFormat?:RichRunFormat):RichRun[]{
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
 const inserted=value.slice(a,newEnd),replaced=oldEnd>a?sliceRuns(runs,a,oldEnd)[0]:undefined;
 return compactRuns([...sliceRuns(runs,0,a),...(inserted?[styledRun(inserted,typingMarks??replaced?.marks??marksAt(runs,a),typingFormat??(replaced?replaced.format:runFormatAt(runs,a)))]:[]),...sliceRuns(runs,oldEnd,old.length)]);
}
export function moveRichBlock(doc:RichDocument,id:string,step:-1|1):RichDocument{
 const index=doc.blocks.findIndex(b=>b.id===id),next=index+step;if(index<0||next<0||next>=doc.blocks.length)return doc;
 const blocks=[...doc.blocks];[blocks[index],blocks[next]]=[blocks[next],blocks[index]];return {...doc,blocks};
}


// Patch only the selected runs; an explicit undefined removes that property.
// Untouched marks and typography remain intact on both sides of the selection.
export function patchRichSelection(runs:readonly RichRun[],start:number,end:number,patch:Partial<RichRunFormat>|null):RichRun[]{
 const len=richRunText(runs).length,a=clamp(Math.min(start,end),len),b=clamp(Math.max(start,end),len);
 if(a===b)return compactRuns(runs);
 const middle=sliceRuns(runs,a,b).map(r=>styledRun(r.text,r.marks,patch===null?undefined:{...r.format,...patch}));
 return compactRuns([...sliceRuns(runs,0,a),...middle,...sliceRuns(runs,b,len)]);
}
export type RichMatch={id:string;start:number;end:number};
export function findRichText(doc:RichDocument,query:string,matchCase=false):RichMatch[]{
 if(!query||query.length>160)return [];
 const escaped=query.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
 const pattern=new RegExp(escaped,matchCase?"gu":"giu"),matches:RichMatch[]=[];
 for(const block of doc.blocks){
  if(block.type!=="text")continue;
  for(const m of richRunText(block.runs).matchAll(pattern))matches.push({id:block.id,start:m.index!,end:m.index!+m[0].length});
 }
 return matches;
}
/** Literal replacement, keeping the first matched character's formatting
 * and preserving every untouched run. All replacements in one history step.
 * Ranges come from findRichText on this exact document. */
export function replaceRichMatches(doc:RichDocument,matches:readonly RichMatch[],replacement:string):RichDocument{
 if(replacement.length>MAX_RICH_TEXT)throw Error("Replacement text is too long.");
 const grouped=new Map<string,RichMatch[]>();
 for(const m of matches){const list=grouped.get(m.id)??[];list.push(m);grouped.set(m.id,list);}
 const blocks=doc.blocks.map(block=>{
  if(block.type!=="text"||!grouped.has(block.id))return block;
  const runs=block.runs,original=richRunText(runs),pieces:RichRun[]=[];let cursor=0,length=original.length;
  for(const m of grouped.get(block.id)!.sort((a,b)=>a.start-b.start)){
   if(!Number.isInteger(m.start)||!Number.isInteger(m.end)||m.start<cursor||m.end<=m.start||m.end>original.length)throw Error("Invalid replacement selection.");
   const selected=sliceRuns(runs,m.start,m.end);
   const first=selected[0];
   length+=replacement.length-(m.end-m.start);
   if(length>MAX_RICH_TEXT)throw Error("Replacement text is too long.");
   pieces.push(...sliceRuns(runs,cursor,m.start));
   if(replacement)pieces.push(styledRun(replacement,first?.marks??[],first?.format));
   cursor=m.end;
  }
  return {...block,runs:compactRuns([...pieces,...sliceRuns(runs,cursor,original.length)])};
 });
 return validateRichDocument({...doc,blocks});
}

/** A small bounded visual-object scene. Shared by frontend/backend via
 * rich-document.ts; never accept HTML, SVG markup, remote URLs or CSS. */
export const DRAWING_WIDTH=800,DRAWING_HEIGHT=460,MAX_DRAWING_OBJECTS=40,MAX_DRAWING_POINTS=180;
export const DRAWING_KINDS=["rect","ellipse","triangle","line","arrow","text","pen","image"] as const;
export type DrawingKind=typeof DRAWING_KINDS[number];
export type DrawingPoint={x:number;y:number};
export type DrawingObjectBase={id:string;kind:DrawingKind;x:number;y:number;width:number;height:number;rotation:number;fill:string;stroke:string;strokeWidth:number;group?:string};
export type DrawingObject=DrawingObjectBase&(
 {kind:"rect"|"ellipse"|"triangle"|"line"|"arrow"}|
 {kind:"text";text:string;fontSize:number;bold:boolean}|
 {kind:"pen";points:DrawingPoint[]}|
 {kind:"image";data:string;naturalWidth:number;naturalHeight:number}
);
export type RichDrawingBlock={id:string;type:"drawing";width:number;height:number;caption:string;objects:DrawingObject[]};
export type RichImageLayout={widthPercent:number;align:"left"|"center"|"right";rotation:0|90|180|270};
const drawingInk=(value:unknown)=>value==="none"?"none":colorValue(value);
const drawingInt=(v:unknown,min:number,max:number)=>boundedNumber(v,min,max);
export function normalizeImageLayout(raw:unknown):RichImageLayout|undefined{
 if(raw===undefined)return undefined;
 const r=rec(raw);
 if(![0,90,180,270].includes(Number(r.rotation))||typeof r.rotation!=="number")throw Error("Invalid image rotation.");
 return {widthPercent:drawingInt(r.widthPercent,15,100),align:choice(r.align,["left","center","right"] as const),rotation:r.rotation as RichImageLayout["rotation"]};
}
export function drawingBounds(objects:readonly DrawingObject[]){
 if(!objects.length)return {x:0,y:0,width:0,height:0};
 let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
 for(const o of objects){
  const radians=o.rotation*Math.PI/180,c=Math.abs(Math.cos(radians)),s=Math.abs(Math.sin(radians));
  const w=o.width*c+o.height*s,h=o.width*s+o.height*c,cx=o.x+o.width/2,cy=o.y+o.height/2;
  left=Math.min(left,cx-w/2);top=Math.min(top,cy-h/2);right=Math.max(right,cx+w/2);bottom=Math.max(bottom,cy+h/2);
 }
 return {x:left,y:top,width:right-left,height:bottom-top};
}
function validateDrawing(raw:Record<string,unknown>,id:string):RichDrawingBlock{
 const width=drawingInt(raw.width,240,1000),height=drawingInt(raw.height,120,800);
 if(!Array.isArray(raw.objects)||raw.objects.length>MAX_DRAWING_OBJECTS)throw Error("Too many drawing objects.");
 const ids=new Set<string>(),groups=new Map<string,number>();
 const objects:DrawingObject[]=raw.objects.map(v=>{
  const o=rec(v),objectId=idFor(o.id);if(ids.has(objectId))throw Error("Duplicate drawing object.");ids.add(objectId);
  const kind=choice(o.kind,DRAWING_KINDS),group=o.group===undefined?undefined:idFor(o.group);
  if(group)groups.set(group,(groups.get(group)??0)+1);
  const base={id:objectId,kind,x:drawingInt(o.x,-1000,2000),y:drawingInt(o.y,-1000,2000),width:drawingInt(o.width,4,1000),height:drawingInt(o.height,4,800),rotation:drawingInt(o.rotation,0,359),fill:drawingInk(o.fill),stroke:drawingInk(o.stroke),strokeWidth:drawingInt(o.strokeWidth,0,16),...(group?{group}:{})};
  const bounds=drawingBounds([base as DrawingObject]);
  // Allow at most rounding error, not a giant off-canvas object.
  if(bounds.x< -1.5||bounds.y< -1.5||bounds.x+bounds.width>width+1.5||bounds.y+bounds.height>height+1.5)throw Error("Keep drawing objects inside the canvas.");
  if(kind==="text")return {...base,kind,text:text(o.text,500),fontSize:drawingInt(o.fontSize,8,72),bold:typeof o.bold==="boolean"?o.bold:false};
  if(kind==="pen"){
   if(!Array.isArray(o.points)||o.points.length<2||o.points.length>MAX_DRAWING_POINTS)throw Error("Invalid or oversized freehand stroke.");
   return {...base,kind,points:o.points.map(p=>{const point=rec(p);return {x:drawingInt(point.x,0,1000),y:drawingInt(point.y,0,1000)};})};
  }
  if(kind==="image"){
   const data=text(o.data,MAX_RICH_IMAGE_DATA),actual=jpegDimensions(jpegBytes(data));
   if(actual.width!==o.naturalWidth||actual.height!==o.naturalHeight)throw Error("Invalid drawing image dimensions.");
   return {...base,kind,data,naturalWidth:actual.width,naturalHeight:actual.height};
  }
  return {...base,kind};
 });
 // Empty/singleton groups have no meaning; normalize after deletion.
 return {id,type:"drawing",width,height,caption:text(raw.caption,500),objects:objects.map(o=>o.group&&(groups.get(o.group)??0)<2?({...o,group:undefined}):o)};
}
export function richImageCount(doc:RichDocument):number{
 return doc.blocks.reduce((n,b)=>n+(b.type==="image"?1:b.type==="drawing"?b.objects.filter(o=>o.kind==="image").length:0),0);
}
export function drawingPlainText(b:RichDrawingBlock):string{
 const labels=b.objects.filter((o):o is Extract<DrawingObject,{kind:"text"}>=>o.kind==="text").map(o=>o.text.trim()).filter(Boolean);
 return "[Drawing"+(b.caption?": "+b.caption:"")+"]"+(labels.length?"\n"+labels.join("\n"):"");
}
export function newDrawing(id:string):RichDrawingBlock{return {id,type:"drawing",width:DRAWING_WIDTH,height:DRAWING_HEIGHT,caption:"",objects:[]};}
export function makeDrawingObject(id:string,kind:Exclude<DrawingKind,"pen"|"image">,scene:RichDrawingBlock):DrawingObject{
 const w=kind==="text"?180:kind==="line"||kind==="arrow"?140:120,h=kind==="text"?56:kind==="line"||kind==="arrow"?20:90;
 const base={id,x:Math.round((scene.width-w)/2),y:Math.round((scene.height-h)/2),width:w,height:h,rotation:0,fill:kind==="text"?"none":"#E9E0F7",stroke:"#283548",strokeWidth:2};
 return kind==="text"?{...base,kind,text:"Label",fontSize:20,bold:false}:{...base,kind};
}
/** Keep the rotated bounding box within the scene. Resizes and rotations
 * never alter stroke samples, image bytes, labels or the group's identity. */
export function fitDrawingObject(object:DrawingObject,scene:Pick<RichDrawingBlock,"width"|"height">):DrawingObject{
 let o={...object,width:Math.max(4,Math.min(scene.width,Math.round(object.width))),height:Math.max(4,Math.min(scene.height,Math.round(object.height))),rotation:((Math.round(object.rotation)%360)+360)%360};
 let b=drawingBounds([o]);
 const scale=Math.min(1,scene.width/b.width,scene.height/b.height);
 if(scale<1){o={...o,width:Math.max(4,Math.floor(o.width*scale)),height:Math.max(4,Math.floor(o.height*scale))};b=drawingBounds([o]);}
 return {...o,x:Math.round(o.x+Math.max(-b.x,Math.min(0,scene.width-b.x-b.width))),y:Math.round(o.y+Math.max(-b.y,Math.min(0,scene.height-b.y-b.height)))};
}
export function drawingSelection(scene:RichDrawingBlock,ids:readonly string[]):string[]{
 const selected=new Set(ids),groups=new Set(scene.objects.filter(o=>selected.has(o.id)&&o.group).map(o=>o.group));
 return scene.objects.filter(o=>selected.has(o.id)||o.group&&groups.has(o.group)).map(o=>o.id);
}
export function moveDrawingObjects(scene:RichDrawingBlock,ids:readonly string[],dx:number,dy:number):RichDrawingBlock{
 const picked=new Set(drawingSelection(scene,ids)),b=drawingBounds(scene.objects.filter(o=>picked.has(o.id)));
 if(!picked.size)return scene;
 const x=Math.round(Math.max(-b.x,Math.min(scene.width-b.x-b.width,dx))),y=Math.round(Math.max(-b.y,Math.min(scene.height-b.y-b.height,dy)));
 return {...scene,objects:scene.objects.map(o=>picked.has(o.id)?{...o,x:o.x+x,y:o.y+y}:o)};
}
export function resizeDrawingObjects(scene:RichDrawingBlock,ids:readonly string[],scale:number):RichDrawingBlock{
 const picked=new Set(drawingSelection(scene,ids)),selected=scene.objects.filter(o=>picked.has(o.id)),b=drawingBounds(selected);
 if(!selected.length||!Number.isFinite(scale))return scene;
 const max=Math.min((scene.width-b.x)/Math.max(1,b.width),(scene.height-b.y)/Math.max(1,b.height),4);
 const factor=Math.max(Math.max(...selected.map(o=>Math.max(4/o.width,4/o.height))),Math.min(max,scale));
 const objects=scene.objects.map(o=>picked.has(o.id)?{...o,x:Math.round(b.x+(o.x-b.x)*factor),y:Math.round(b.y+(o.y-b.y)*factor),width:Math.max(4,Math.round(o.width*factor)),height:Math.max(4,Math.round(o.height*factor)),...(o.kind==="text"?{fontSize:Math.max(8,Math.min(72,Math.round(o.fontSize*factor)))}:{})} as DrawingObject:o);
 const bounds=drawingBounds(objects.filter(o=>picked.has(o.id)));
 return bounds.x< -1.5||bounds.y< -1.5||bounds.x+bounds.width>scene.width+1.5||bounds.y+bounds.height>scene.height+1.5?scene:{...scene,objects};
}
export function rotateDrawingObjects(scene:RichDrawingBlock,ids:readonly string[],degrees:number):RichDrawingBlock{
 const picked=new Set(drawingSelection(scene,ids)),selected=scene.objects.filter(o=>picked.has(o.id)),b=drawingBounds(selected);
 if(!selected.length||!Number.isFinite(degrees))return scene;
 const r=degrees*Math.PI/180,c=Math.cos(r),s=Math.sin(r),cx=b.x+b.width/2,cy=b.y+b.height/2;
 const objects=scene.objects.map(o=>{
  if(!picked.has(o.id))return o;
  const x=o.x+o.width/2-cx,y=o.y+o.height/2-cy;
  return {...o,x:Math.round(cx+x*c-y*s-o.width/2),y:Math.round(cy+x*s+y*c-o.height/2),rotation:((Math.round(o.rotation+degrees)%360)+360)%360};
 });
 const next={...scene,objects},bounds=drawingBounds(objects.filter(o=>picked.has(o.id)));
 if(bounds.width>scene.width+1||bounds.height>scene.height+1)return scene;
 return moveDrawingObjects(next,[...picked],0,0);
}
export function groupDrawingObjects(scene:RichDrawingBlock,ids:readonly string[],group?:string):RichDrawingBlock{
 const picked=new Set(drawingSelection(scene,ids));if(!picked.size||group&&picked.size<2)return scene;
 return {...scene,objects:scene.objects.map(o=>picked.has(o.id)?{...o,group}:o)};
}
export function layerDrawingObjects(scene:RichDrawingBlock,ids:readonly string[],direction:"front"|"back"):RichDrawingBlock{
 const picked=new Set(drawingSelection(scene,ids)),selected=scene.objects.filter(o=>picked.has(o.id)),rest=scene.objects.filter(o=>!picked.has(o.id));
 return {...scene,objects:direction==="front"?[...rest,...selected]:[...selected,...rest]};
}
export function alignDrawingObjects(scene:RichDrawingBlock,ids:readonly string[],align:"left"|"center"|"right"|"top"|"middle"|"bottom"):RichDrawingBlock{
 const picked=new Set(drawingSelection(scene,ids)),bounds=drawingBounds(scene.objects.filter(o=>picked.has(o.id)));if(!picked.size)return scene;
 const dx=align==="left"?-bounds.x:align==="center"?(scene.width-bounds.width)/2-bounds.x:align==="right"?scene.width-bounds.x-bounds.width:0;
 const dy=align==="top"?-bounds.y:align==="middle"?(scene.height-bounds.height)/2-bounds.y:align==="bottom"?scene.height-bounds.y-bounds.height:0;
 return moveDrawingObjects(scene,[...picked],dx,dy);
}
export function penDrawingObject(id:string,points:readonly DrawingPoint[],scene:RichDrawingBlock,stroke:string,strokeWidth:number):DrawingObject|undefined{
 if(points.length<2)return undefined;
 // Thin a long gesture to the bounded number of samples, retaining endpoints.
 const source=points.length>MAX_DRAWING_POINTS?Array.from({length:MAX_DRAWING_POINTS},(_,i)=>points[Math.round(i*(points.length-1)/(MAX_DRAWING_POINTS-1))]):points;
 const x=Math.round(Math.min(...source.map(p=>p.x))),y=Math.round(Math.min(...source.map(p=>p.y))),width=Math.max(4,Math.round(Math.max(...source.map(p=>p.x))-x)),height=Math.max(4,Math.round(Math.max(...source.map(p=>p.y))-y));
 return fitDrawingObject({id,kind:"pen",x,y,width,height,rotation:0,fill:"none",stroke,strokeWidth,points:source.map(p=>({x:Math.max(0,Math.min(1000,Math.round((p.x-x)*1000/width))),y:Math.max(0,Math.min(1000,Math.round((p.y-y)*1000/height)))}))},scene);
}

/** Bounded structural math, rather than executable LaTeX or HTML. */
export const MATH_KINDS=["text","row","fraction","root","power","subscript","subsup","scientific","matrix","sum","integral","brackets"] as const;
export type MathKind=typeof MATH_KINDS[number];
export type MathStructure=Exclude<MathKind,"text">;
export type MathNode={kind:"text";value:string}|{kind:MathStructure;children:MathNode[];columns?:number};
export type RichMathBlock={id:string;type:"math";formula:MathNode};
export const MAX_MATH_DEPTH=7,MAX_MATH_NODES=100,MAX_MATH_TEXT=300,MAX_MATH_MATRIX=5;
const mathArity:Record<Exclude<MathStructure,"row"|"matrix">,number>={fraction:2,root:2,power:2,subscript:2,subsup:3,scientific:2,sum:3,integral:3,brackets:1};
export const mathText=(value=""):MathNode=>({kind:"text",value});
export function validateMath(raw:unknown):MathNode{
 let count=0;
 function visit(v:unknown,depth:number):MathNode{
  if(depth>MAX_MATH_DEPTH||++count>MAX_MATH_NODES)throw Error("Equation is too complex. Split it into smaller equations.");
  const n=rec(v),kind=choice(n.kind,MATH_KINDS);
  if(kind==="text")return {kind,value:text(n.value,MAX_MATH_TEXT)};
  if(!Array.isArray(n.children))throw Error("Invalid equation parts.");
  if(kind==="matrix"){
   const columns=boundedNumber(n.columns,1,MAX_MATH_MATRIX);
   if(!n.children.length||n.children.length%columns!==0||n.children.length/columns>MAX_MATH_MATRIX)throw Error("Invalid matrix dimensions.");
   return {kind,columns,children:n.children.map(c=>visit(c,depth+1))};
  }
  if(kind==="row"?n.children.length<2||n.children.length>12:n.children.length!==mathArity[kind])throw Error("Invalid equation parts.");
  return {kind,children:n.children.map(c=>visit(c,depth+1))};
 }
 return visit(raw,0);
}
export function mathPlainText(n:MathNode):string{
 if(n.kind==="text")return n.value;
 const p=n.children.map(mathPlainText),a=p[0]??"",b=p[1]??"",c=p[2]??"";
 switch(n.kind){
  case "row":return p.join("");
  case "fraction":return "("+a+")/("+b+")";
  case "root":return (b?"root["+b+"]":"√")+"("+a+")";
  case "power":return "("+a+")^("+b+")";
  case "subscript":return a+"_("+b+")";
  case "subsup":return a+"_("+b+")^("+c+")";
  case "scientific":return a+" × 10^("+b+")";
  case "matrix":{const columns=n.columns??1;return "["+Array.from({length:p.length/columns},(_,r)=>p.slice(r*columns,(r+1)*columns).join(", ")).join("; ")+"]";}
  case "sum":return "Σ["+b+" to "+c+"] ("+a+")";
  case "integral":return "∫"+(b||c?"["+b+" to "+c+"]":"")+" ("+a+")";
  case "brackets":return "("+a+")";
 }
}
export function mathIsComplete(n:MathNode):boolean{
 if(n.kind==="text")return !!n.value.trim();
 if(n.kind==="root")return mathIsComplete(n.children[0])&&(mathIsEmpty(n.children[1])||mathIsComplete(n.children[1]));
 if(n.kind==="integral")return mathIsComplete(n.children[0])&&((mathIsEmpty(n.children[1])&&mathIsEmpty(n.children[2]))||(mathIsComplete(n.children[1])&&mathIsComplete(n.children[2])));
 return n.children.every(mathIsComplete);
}
export function mathIsEmpty(n:MathNode):boolean{return n.kind==="text"?!n.value.trim():n.children.every(mathIsEmpty);}
export function newMath(id:string):RichMathBlock{return {id,type:"math",formula:mathText()};}
export function mathPartLabel(n:MathNode,index:number):string{
 if(n.kind==="text")return "Text";
 if(n.kind==="matrix")return "Row "+(Math.floor(index/(n.columns??1))+1)+", column "+(index%(n.columns??1)+1);
 const names:Partial<Record<MathStructure,string[]>>={fraction:["Numerator","Denominator"],root:["Radicand","Root index (blank = square root)"],power:["Base","Exponent"],subscript:["Base","Subscript"],subsup:["Base","Subscript","Superscript"],scientific:["Coefficient","Power of ten"],sum:["Summand","Lower limit","Upper limit"],integral:["Integrand (include differential)","Lower limit (optional)","Upper limit (optional)"],brackets:["Contents"]};
 return names[n.kind]?.[index]??"Part "+(index+1);
}
export function mathAt(n:MathNode,path:readonly number[]):MathNode|undefined{
 let node=n;for(const i of path){if(node.kind==="text"||!Number.isInteger(i)||i<0||!node.children[i])return undefined;node=node.children[i];}return node;
}
export function replaceMathAt(n:MathNode,path:readonly number[],replacement:MathNode):MathNode{
 function update(node:MathNode,index:number):MathNode{
  if(index===path.length)return replacement;
  if(node.kind==="text"||!node.children[path[index]])throw Error("Equation selection is no longer available.");
  return {...node,children:node.children.map((c,i)=>i===path[index]?update(c,index+1):c)};
 }
 return validateMath(update(n,0));
}
export function wrapMath(n:MathNode,kind:MathStructure):MathNode{
 const size=kind==="matrix"?4:kind==="row"?2:mathArity[kind];
 return validateMath({kind,children:[n,...Array.from({length:size-1},()=>mathText())],...(kind==="matrix"?{columns:2}:{})});
}
export function resizeMathMatrix(n:MathNode,rows:number,columns:number):MathNode{
 if(n.kind!=="matrix")throw Error("Select a matrix.");
 boundedNumber(rows,1,MAX_MATH_MATRIX);boundedNumber(columns,1,MAX_MATH_MATRIX);
 const oldCols=n.columns??1,oldRows=n.children.length/oldCols;
 for(let r=0;r<oldRows;r++)for(let c=0;c<oldCols;c++)if((r>=rows||c>=columns)&&!mathIsEmpty(n.children[r*oldCols+c]))throw Error("Clear the cells before removing their row or column.");
 return validateMath({kind:"matrix",columns,children:Array.from({length:rows*columns},(_,i)=>{const r=Math.floor(i/columns),c=i%columns;return r<oldRows&&c<oldCols?n.children[r*oldCols+c]:mathText();})});
}
