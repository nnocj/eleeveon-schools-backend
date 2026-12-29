import {BadRequestException} from "@nestjs/common";
export type TutorialDevice = "universal"|"desktop"|"mobile";
export type TutorialTrack = {resourceId:string;label:string;language:string};
export type TutorialEdition = {device:TutorialDevice;videoId:string;narrations:TutorialTrack[];captions:TutorialTrack[];defaultNarrationId:string};
export type TutorialMedia = {version:1;editions:TutorialEdition[]};
type Resource = {id:string;mimeType:string;status:string};
const bad=(message:string):never=>{throw new BadRequestException(message);};
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:bad("Invalid tutorial media configuration.");
const text=(value:unknown,max:number)=>typeof value==="string"&&value.trim().length<=max?value.trim():bad("Invalid tutorial media field.");
export function normalizeTutorialMedia(input:unknown,resources:Resource[]):TutorialMedia {
 if(input==null)return {version:1,editions:[]};
 const root=object(input);
 if(Object.keys(root).length===0)return {version:1,editions:[]};
 if(root.version!==1||!Array.isArray(root.editions)||root.editions.length>3)bad("Choose up to three tutorial versions.");
 const ready=new Map(resources.filter(r=>r.status==="ready").map(r=>[r.id,r]));
 const used=new Set<string>();
 function resourceId(value:unknown,kind:"video"|"audio"|"captions"){
  const id=text(value,80),resource=ready.get(id);
  if(!resource||(kind==="captions"?resource.mimeType!=="text/vtt":!resource.mimeType.startsWith(kind+"/")))bad("Select a completed "+kind+" upload belonging to this tutorial.");
  return id;
 }
 function tracks(input:unknown,kind:"audio"|"captions"):TutorialTrack[]{
  if(!Array.isArray(input)||input.length>8)return bad("Choose up to eight "+kind+" tracks.");
  const ids=new Set<string>(),labels=new Set<string>();
  return input.map(value=>{
   const row=object(value),id=resourceId(row.resourceId,kind),label=text(row.label,100),language=text(row.language,35);
   if(!label||!/^[a-zA-Z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(language)||ids.has(id)||labels.has(label.toLowerCase()))bad("Each track needs a unique name, file and valid language code (e.g. en-GH).");
   ids.add(id);labels.add(label.toLowerCase());return {resourceId:id,label,language};
  });
 }
 const editions=(root.editions as unknown[]).map(value=>{
  const row=object(value),device=row.device as TutorialDevice;
  if(!["universal","desktop","mobile"].includes(device)||used.has(device))bad("Choose only one video version for each device type.");
  used.add(device);
  const videoId=resourceId(row.videoId,"video"),narrations=tracks(row.narrations,"audio"),captions=tracks(row.captions,"captions");
  const defaultNarrationId=text(row.defaultNarrationId??"",80);
  if(defaultNarrationId&&!narrations.some(n=>n.resourceId===defaultNarrationId))bad("Choose a narration from this video version.");
  return {device,videoId,narrations,captions,defaultNarrationId};
 });
 return {version:1,editions};
}
export function mediaReferences(media:unknown,id:string):boolean{
 if(!media||typeof media!=="object"||!Array.isArray((media as TutorialMedia).editions))return false;
 return (media as TutorialMedia).editions.some(e=>e.videoId===id||e.narrations?.some(t=>t.resourceId===id)||e.captions?.some(t=>t.resourceId===id));
}
