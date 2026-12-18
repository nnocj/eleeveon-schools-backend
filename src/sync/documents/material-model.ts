/** Versioned resource metadata. File bytes never belong to the catalogue. */
export const MATERIAL_FORMAT_VERSION=1;
export const MATERIAL_MAX_BYTES=8*1024*1024;
export const MATERIAL_TYPES=["Worksheet","Handout","Presentation","Reading","Video","Audio","Image","Reference","Other"] as const;
export type MaterialType=typeof MATERIAL_TYPES[number];
export const MATERIAL_FILE_TYPES={
 ".pdf":"application/pdf",".docx":"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
 ".xlsx":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",".pptx":"application/vnd.openxmlformats-officedocument.presentationml.presentation",
 ".txt":"text/plain",".csv":"text/csv",".jpg":"image/jpeg",".jpeg":"image/jpeg",".png":"image/png",".webp":"image/webp",".gif":"image/gif",
 ".mp4":"video/mp4",".webm":"video/webm",".mp3":"audio/mpeg",".wav":"audio/wav",".m4a":"audio/mp4"
} as const;
export const MATERIAL_ACCEPT=Object.keys(MATERIAL_FILE_TYPES).join(",");
export type MaterialAttachment={id:string;name:string;mimeType:string;sizeBytes:number;sha256:string};
export type MaterialInfo={version:1;type:MaterialType;topic:string;tags:string[];attachment?:MaterialAttachment};
const fileUUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function safeMaterialName(name:string){
 const clean=Array.from(name.normalize("NFC").replace(/[\\/<>:"|?*\x00-\x1f\x7f]/g,"_").trim()).join("");
 if(!clean||clean.length>160||clean==="."||clean===".."||/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])\./i.test(clean))throw Error("Rename the file to a supported name of up to 160 characters.");
 return clean;
}
export function materialMime(name:string):string{
 const ext=name.slice(name.lastIndexOf(".")).toLowerCase();
 const mime=MATERIAL_FILE_TYPES[ext as keyof typeof MATERIAL_FILE_TYPES];
 if(!mime)throw Error("Choose a PDF, Office document, text, image, audio or MP4/WebM file.");
 return mime;
}
export function validateMaterialAttachment(raw:unknown):MaterialAttachment{
 const a=raw as Partial<MaterialAttachment>|null;
 if(!a||typeof a.id!=="string"||!fileUUID.test(a.id)||typeof a.name!=="string"||safeMaterialName(a.name)!==a.name||typeof a.mimeType!=="string"||a.mimeType!==materialMime(a.name)||typeof a.sizeBytes!=="number"||!Number.isSafeInteger(a.sizeBytes)||a.sizeBytes<1||a.sizeBytes>MATERIAL_MAX_BYTES||typeof a.sha256!=="string"||!/^[0-9a-f]{64}$/.test(a.sha256))throw Error("Invalid resource file.");
 return {id:a.id,name:a.name,mimeType:a.mimeType,sizeBytes:a.sizeBytes,sha256:a.sha256};
}
export function emptyMaterialInfo():MaterialInfo{return {version:1,type:"Other",topic:"",tags:[]};}
export function validateMaterialInfo(raw:unknown):MaterialInfo{
 const m=raw as Partial<MaterialInfo>|null;
 if(!m||m.version!==MATERIAL_FORMAT_VERSION||!MATERIAL_TYPES.includes(m.type as MaterialType)||typeof m.topic!=="string"||m.topic.trim().length>120||!Array.isArray(m.tags)||m.tags.length>8||m.tags.some(t=>typeof t!=="string"||!t.trim()||t.trim().length>40))throw Error("Choose a material type, topic and up to eight short tags.");
 const tags=Array.from(new Set(m.tags.map(t=>t.trim())));
 const attachment=m.attachment===undefined?undefined:validateMaterialAttachment(m.attachment);
 return {version:1,type:m.type as MaterialType,topic:m.topic.trim(),tags,...(attachment?{attachment}:{})};
}
export function sameMaterialFile(a:MaterialAttachment|undefined,b:MaterialAttachment|undefined){
 return a===undefined&&b===undefined||!!a&&!!b&&a.id===b.id&&a.sha256===b.sha256&&a.name===b.name&&a.mimeType===b.mimeType&&a.sizeBytes===b.sizeBytes;
}
export function materialFileSize(bytes:number){return bytes>=1024*1024?(bytes/(1024*1024)).toFixed(1)+" MB":Math.max(1,Math.ceil(bytes/1024))+" KB";}
export function materialSearchText(info:MaterialInfo|undefined,url:string){
 return [info?.type??"Other",info?.topic??"",...(info?.tags??[]),info?.attachment?.name??"",url].join(" ");
}
export function materialSummary(info:MaterialInfo|undefined):string[]{
 if(!info)return [];
 return [info.type,info.topic,...(info.tags.length?["Tags: "+info.tags.join(", ")]:[]),...(info.attachment?["Original file: "+info.attachment.name+" ("+materialFileSize(info.attachment.sizeBytes)+")"]:[])].filter(Boolean);
}
/** Lightweight signature checks, not a malware scan. Files are served as downloads, never executable or inline HTML. */
export function validMaterialHeader(name:string,bytes:Uint8Array):boolean{
 const ext=name.slice(name.lastIndexOf(".")).toLowerCase();
 const ascii=(start:number,count:number)=>String.fromCharCode(...bytes.slice(start,start+count));
 if(!bytes.length)return false;
 if(ext===".pdf")return ascii(0,5)==="%PDF-";
 if([".docx",".pptx",".xlsx"].includes(ext))return bytes[0]===80&&bytes[1]===75&&bytes[2]===3&&bytes[3]===4;
 if(ext===".jpg"||ext===".jpeg")return bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
 if(ext===".png")return [137,80,78,71,13,10,26,10].every((v,i)=>bytes[i]===v);
 if(ext===".gif")return ["GIF87a","GIF89a"].includes(ascii(0,6));
 if(ext===".webp")return ascii(0,4)==="RIFF"&&ascii(8,4)==="WEBP";
 if(ext===".wav")return ascii(0,4)==="RIFF"&&ascii(8,4)==="WAVE";
 if(ext===".mp4"||ext===".m4a")return ascii(4,4)==="ftyp";
 if(ext===".webm")return [26,69,223,163].every((v,i)=>bytes[i]===v);
 if(ext===".mp3")return ascii(0,3)==="ID3"||bytes[0]===255&&(bytes[1]&224)===224;
 if(ext===".txt"||ext===".csv"){try{new TextDecoder("utf-8",{fatal:true}).decode(bytes);return !bytes.includes(0);}catch{return false;}}
 return false;
}
export function materialStorageKey(tenant:{accountId:string;schoolId:string;branchId:string},documentId:string,attachment:MaterialAttachment){
 const fields=[tenant.accountId,tenant.schoolId,tenant.branchId];
 if(fields.some(v=>!/^[a-zA-Z0-9_-]{1,128}$/.test(v))||!fileUUID.test(documentId))throw Error("Invalid resource location.");
 const a=validateMaterialAttachment(attachment);
 return [...fields,documentId,a.id+"-"+a.sha256].join("/");
}
