/** School teaching resource files live in a dedicated PRIVATE storage bucket.
 * The catalogue contains only bounded metadata; no public media routes or stored signed URLs.
 * Caller MUST authorize the current document and class subject before using these helpers.
 */
import { BadRequestException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { MATERIAL_MAX_BYTES, validMaterialHeader, materialStorageKey, type MaterialAttachment } from "./material-model";
import type { SchoolDocument } from "./document-model";

export type MaterialUploadFile={buffer?:Buffer;size?:number;originalname?:string;mimetype?:string};
const BUCKET="eleeveon-school-documents";
let client:SupabaseClient|undefined;
function storage(){
 const url=process.env.SUPABASE_URL?.trim(),secret=process.env.SUPABASE_SECRET_KEY?.trim();
 if(!url||!secret)throw new ServiceUnavailableException("School file storage is unavailable.");
 return client??=createClient(url,secret,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
}
async function privateBucket(create:boolean){
 const s=storage();
 let result=await s.storage.getBucket(BUCKET);
 if(result.error&&create){
  // Concurrent initial uploads can both attempt creation; always re-read the actual bucket.
  await s.storage.createBucket(BUCKET,{public:false,fileSizeLimit:MATERIAL_MAX_BYTES,allowedMimeTypes:["application/octet-stream"]});
  result=await s.storage.getBucket(BUCKET);
 }
 if(result.error||!result.data||result.data.public!==false)throw new ServiceUnavailableException("Private school file storage is unavailable.");
 return s.storage.from(BUCKET);
}
function key(record:SchoolDocument,a:MaterialAttachment){return materialStorageKey(record,record.id,a);}
export async function uploadMaterialBytes(record:SchoolDocument,a:MaterialAttachment,file:MaterialUploadFile|undefined){
 const bytes=file?.buffer;
 if(!Buffer.isBuffer(bytes)||bytes.length!==a.sizeBytes||bytes.length>MATERIAL_MAX_BYTES||createHash("sha256").update(bytes).digest("hex")!==a.sha256||!validMaterialHeader(a.name,bytes))throw new BadRequestException("The file does not match the saved resource.");
 const bucket=await privateBucket(true),path=key(record,a);
 // Immutable hash-addressed path. A retry after loss of the HTTP response must not create another file.
 const prior=await bucket.info(path);
 if(!prior.error&&Number(prior.data?.size)===a.sizeBytes)return;
 const uploaded=await bucket.upload(path,bytes,{contentType:"application/octet-stream",upsert:false,cacheControl:"300"});
 if(uploaded.error){
  const retry=await bucket.info(path);
  if(retry.error||Number(retry.data?.size)!==a.sizeBytes)throw new ServiceUnavailableException("Could not upload the school file. Your local copy is retained.");
 }
}
export async function materialDownloadUrl(record:SchoolDocument,a:MaterialAttachment){
 const bucket=await privateBucket(false),path=key(record,a);
 const info=await bucket.info(path);
 if(info.error||Number(info.data?.size)!==a.sizeBytes)throw new NotFoundException("This file is not yet available on the school server.");
 const {data,error}=await bucket.createSignedUrl(path,90,{download:a.name});
 if(error||!data?.signedUrl)throw new ServiceUnavailableException("Could not prepare the school file download.");
 return data.signedUrl;
}
export async function removeMaterialBytes(record:SchoolDocument,a:MaterialAttachment){
 const bucket=await privateBucket(false);
 const {error}=await bucket.remove([key(record,a)]);
 if(error)throw new ServiceUnavailableException("Could not remove the superseded school file.");
}
