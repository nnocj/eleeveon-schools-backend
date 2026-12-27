/** Phase 14 record identifiers. No names, scores, payment data or verification secrets.
 * UUIDs are represented as fixed-width decimal for compact Code 128 subset C.
 * Prefix 90 is reserved for a non-resolving design preview. */
export const recordKinds={identity:"11",certificate:"12",document:"13",student:"14",invoice:"15",payment:"16",teacher:"17",independent:"18",preview:"90"} as const;
export type RecordKind=keyof typeof recordKinds;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const BARCODE_PREVIEW=recordKinds.preview+"0".repeat(40);
export function recordBarcode(kind:RecordKind,id:unknown):string{
 if(typeof id!=="string"||!uuid.test(id))return "";
 return recordKinds[kind]+BigInt("0x"+id.replaceAll("-","")).toString().padStart(40,"0");
}
export function parseRecordBarcode(value:string):{kind:RecordKind;id:string}|null{
 const raw=value.trim();if(!/^\d{42}$/.test(raw))return null;
 const kind=(Object.keys(recordKinds) as RecordKind[]).find(k=>recordKinds[k]===raw.slice(0,2));
 if(!kind)return null;
 const number=BigInt(raw.slice(2));if(number>=BigInt("340282366920938463463374607431768211456"))return null;
 const hex=number.toString(16).padStart(32,"0");
 return {kind,id:[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-")};
}
export function scanInput(raw:string){
 const value=raw.trim();const record=parseRecordBarcode(value);if(record)return record;
 // Accept only the application's known signed verification URL paths; never follow a scanned URL.
 try{const u=new URL(value);if(u.protocol!=="https:"||!["schools.eleeveon.com","eleeveon.com","www.eleeveon.com"].includes(u.hostname)||u.port||u.username||u.password)return null;
 const m=u.pathname.match(/^\/verify\/([0-9a-f-]{36})\.([0-9a-f]{64})\/?$/i);if(m&&uuid.test(m[1]))return {kind:"identity" as const,id:m[1].toLowerCase(),token:m[1]+"."+m[2]};
 const c=u.pathname.match(/^\/certificate\/verify\/([0-9a-f]{64})\/?$/);if(c)return {kind:"certificate" as const,id:"",token:c[1]};
 }catch{}
 return null;
}
export function verificationIdentityId(url:string){const p=scanInput(url);return p?.kind==="identity"?p.id:"";}
