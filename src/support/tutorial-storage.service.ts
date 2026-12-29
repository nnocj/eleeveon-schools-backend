import {BadRequestException,Injectable,ServiceUnavailableException} from "@nestjs/common";
import {ConfigService} from "@nestjs/config";
import {createClient} from "@supabase/supabase-js";

export const TUTORIAL_MIMES:Record<string,string>={
 "video/mp4":"mp4","video/webm":"webm","video/quicktime":"mov",
 "audio/mpeg":"mp3","audio/mp4":"m4a","audio/ogg":"ogg","audio/wav":"wav",
 "image/png":"png","image/jpeg":"jpg","image/webp":"webp",
 "application/pdf":"pdf","text/plain":"txt","text/vtt":"vtt",
 "application/msword":"doc","application/vnd.openxmlformats-officedocument.wordprocessingml.document":"docx",
 "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":"xlsx",
 "application/vnd.openxmlformats-officedocument.presentationml.presentation":"pptx","application/zip":"zip"
};
export function tutorialFile(input:Record<string,unknown>,max:number){
 const name=typeof input.name==="string"?input.name.replace(/[\\/\r\n\u0000-\u001f\u007f]/g,"_").trim().slice(0,180):"";
 const mimeType=typeof input.mimeType==="string"?input.mimeType.toLowerCase().split(";")[0].trim():"";
 const sizeBytes=input.sizeBytes;
 if(!name||!Object.hasOwn(TUTORIAL_MIMES,mimeType)||typeof sizeBytes!=="number"||!Number.isSafeInteger(sizeBytes)||sizeBytes<1||sizeBytes>max)
  throw new BadRequestException("Choose a supported non-empty video, audio, image, document or ZIP within the configured upload limit.");
 if(mimeType==="text/vtt"&&sizeBytes>2*1048576)throw new BadRequestException("WebVTT captions must be 2 MiB or smaller.");
 return {name,mimeType,sizeBytes,extension:TUTORIAL_MIMES[mimeType]};
}
@Injectable()
export class TutorialStorageService{
 constructor(private readonly config:ConfigService){}
 get maxBytes(){const n=Number(this.config.get("TUTORIAL_MAX_FILE_SIZE_BYTES")||50*1048576);return Number.isSafeInteger(n)&&n>0?Math.min(n,250*1048576):50*1048576;}
 private async bucket(file?:{sizeBytes:number;mimeType:string}){
  const url=this.config.get<string>("SUPABASE_URL")?.trim(),key=this.config.get<string>("SUPABASE_SECRET_KEY")?.trim(),bucket=this.config.get<string>("SUPABASE_TUTORIAL_BUCKET")?.trim()||"eleeveon-tutorials";
  if(!url||!key)throw new ServiceUnavailableException("Tutorial storage is not configured.");
  const storage=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}}).storage;
  const {data,error}=await storage.getBucket(bucket);
  if(error||!data)throw new ServiceUnavailableException("Tutorial file storage is unavailable. Check the private tutorial bucket in Supabase and the backend storage configuration.");
  if(data.public)throw new ServiceUnavailableException("Tutorial file storage must use a private bucket. Ask your administrator to correct its privacy settings.");
  if(file){
   if(typeof data.file_size_limit==="number"&&data.file_size_limit>0&&file.sizeBytes>data.file_size_limit)
    throw new BadRequestException("This file exceeds the tutorial bucket's configured size limit. Choose a smaller file.");
   const allowed=data.allowed_mime_types;
   if(allowed?.length&&!allowed.some(t=>t==="*/*"||t===file.mimeType||(t.endsWith("/*")&&file.mimeType.startsWith(t.slice(0,-1)))))
    throw new BadRequestException("The tutorial bucket does not allow this file type. Choose a supported type or ask your administrator to check the bucket settings.");
  }
  return storage.from(bucket);
 }
 async reserve(storageKey:string,sizeBytes:number,mimeType:string){
  const {data,error}=await (await this.bucket({sizeBytes,mimeType})).createSignedUploadUrl(storageKey,{upsert:false});
  if(error||!data?.signedUrl)throw new ServiceUnavailableException("Unable to prepare the tutorial upload.");
  return data.signedUrl;
 }
 async verify(storageKey:string,bytes:number,type:string){
  const {data,error}=await (await this.bucket()).info(storageKey);
  if(error||!data)throw new BadRequestException("The file has not been uploaded. Retry confirmation after the transfer finishes.");
  const metadata=data.metadata as Record<string,unknown>|undefined;
  if(Number(data.size??metadata?.size)!==bytes||String(data.contentType??metadata?.mimetype??"").split(";")[0].trim().toLowerCase()!==type)
   throw new BadRequestException("The stored file size or content type differs from the reserved upload.");
 }
 async url(storageKey:string,downloadName?:string){
  const {data,error}=await (await this.bucket()).createSignedUrl(storageKey,downloadName?900:3600,downloadName?{download:downloadName}:undefined);
  if(error||!data?.signedUrl)throw new ServiceUnavailableException("Unable to open this resource.");
  return data.signedUrl;
 }
 async remove(storageKey:string){
  const {error}=await (await this.bucket()).remove([storageKey]);
  if(error)throw new ServiceUnavailableException("Unable to remove the tutorial file. Retry.");
 }
}
