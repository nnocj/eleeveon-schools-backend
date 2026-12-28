import {isTemplateFont,validateTemplateStyle,type TemplateStyle} from "../template-art/design-style";
import {validateBarcodeStyle,validateBarcodeBounds,type BarcodeStyle} from "../identity/barcode-design";
import {qrColorError,CERTIFICATE_QR_DEFAULTS} from "./credential-qr-colors";
/** Strict, bounded certificate design contract. Only embedded raster images are accepted. */
export const CERTIFICATE_FIELDS = ["Recipient name","School name","Award","Date","Admission number","Class","Certificate number","Certificate QR","Certificate barcode","School logo","Branch name"] as const;
export type CertificateElement = BarcodeStyle & TemplateStyle & {id:string;text:string;field:string;x:number;y:number;w:number;h:number;size:number;color:string;bold:boolean;image?:string;kind?:"text"|"shape";fill?:string;border?:number;borderColor?:string;align?:"left"|"center"|"right";font?:string;italic?:boolean;locked?:boolean;qrForegroundColor?:string;qrBackgroundColor?:string};
export type CertificateDesign = {id:string;name:string;kind:"Certificate";width:number;height:number;background:string;elements:CertificateElement[]};
export const MAX_DESIGN_BYTES=1_450_000;
export function cleanText(v:unknown,max:number,label:string,allowEmpty=false):string{
 if(typeof v!=="string")throw Error("Invalid "+label+".");
 const t=v.trim();if((!allowEmpty&&!t)||t.length>max||/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(t))throw Error("Invalid "+label+".");
 return t;
}
const obj=(v:unknown)=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid certificate design.");return v as Record<string,unknown>;};
const number=(v:unknown,min:number,max:number)=>{if(typeof v!=="number"||!Number.isFinite(v)||v<min||v>max)throw Error("Invalid certificate dimensions.");return v;};
const hex=(v:unknown)=>{if(typeof v!=="string"||!/^#[0-9a-f]{6}$/i.test(v))throw Error("Invalid colour.");return v.toUpperCase();};
const bool=(v:unknown)=>{if(typeof v!=="boolean")throw Error("Invalid formatting.");return v;};
function image(v:unknown):string{
 if(v==="")return "";
 if(typeof v!=="string"||v.length>MAX_DESIGN_BYTES||!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v))throw Error("Use an embedded PNG, JPEG or WebP image.");
 // Validate image signatures, not just the supplied MIME label.
 const [head,encoded]=v.split(","),prefix=encoded.slice(0,24);
 const raw=typeof atob==="function"?atob(prefix):"";
 const valid=head.includes("png")?raw.startsWith("\x89PNG\r\n\x1a\n"):head.includes("jpeg")?raw.startsWith("\xff\xd8\xff"):raw.startsWith("RIFF")&&raw.slice(8,12)==="WEBP";
 if(!valid)throw Error("Invalid raster image.");
 return v;
}
export function validateCertificateDesign(value:unknown,forIssue=true):CertificateDesign{
 const d=obj(value);
 if(d.kind!=="Certificate"||!Array.isArray(d.elements)||d.elements.length>100)throw Error("Choose a certificate design with no more than 100 layers.");
 const width=number(d.width,100,500),height=number(d.height,100,500),seen=new Set<string>();
 const elements=d.elements.map(raw=>{
  const e=obj(raw),id=cleanText(e.id,128,"layer ID"),field=cleanText(e.field,60,"field",true);
  if(seen.has(id)||field&&!CERTIFICATE_FIELDS.includes(field as typeof CERTIFICATE_FIELDS[number]))throw Error("Invalid or duplicate certificate field.");
  seen.add(id);
  const kind=e.kind===undefined?"text":e.kind;if(kind!=="text"&&kind!=="shape")throw Error("Certificates support text, shape and image layers.");
  const min=kind==="shape"?0.3:1;
  const x=number(e.x,0,100),y=number(e.y,0,100),w=number(e.w,min,100),h=number(e.h,min,100);
  if(x+w>100.001||y+h>100.001)throw Error("A certificate layer extends beyond the paper.");
  const align=e.align===undefined?"left":e.align;if(align!=="left"&&align!=="center"&&align!=="right")throw Error("Invalid alignment.");
  const font=e.font===undefined?"Arial":e.font;if(typeof font!=="string"||!isTemplateFont(font))throw Error("Invalid font.");
  if(field==="Certificate QR"&&(w*width/100<25||h*height/100<25))throw Error("The verification QR must be at least 25 mm square.");
  if(kind==="shape"&&field)throw Error("Use a text or image layer for dynamic fields.");
  if(e.image&&field&&field!=="School logo")throw Error("A dynamic field cannot be replaced by an image.");
  const qr=field==="Certificate QR"?{...(e.qrForegroundColor!==undefined?{qrForegroundColor:hex(e.qrForegroundColor)}:{}),...(e.qrBackgroundColor!==undefined?{qrBackgroundColor:hex(e.qrBackgroundColor)}:{})}:{};
  if(qrColorError({...CERTIFICATE_QR_DEFAULTS,...qr}))throw Error(qrColorError({...CERTIFICATE_QR_DEFAULTS,...qr}));
  const bars=field==="Certificate barcode"?validateBarcodeStyle(e):{};if(field==="Certificate barcode")validateBarcodeBounds(w*width/100,h*height/100,bars);
  return {...bars,...qr,...validateTemplateStyle(e,kind,field),id,text:cleanText(e.text,600,"layer text",true),field,x,y,w,h,size:number(e.size,6,100),color:hex(e.color),bold:bool(e.bold),kind,align,font,...(e.image?{image:image(e.image)}:{}),...(e.fill?{fill:hex(e.fill)}:{}),...(e.border!==undefined?{border:number(e.border,0,12)}:{}),...(e.borderColor?{borderColor:hex(e.borderColor)}:{}),...(e.italic!==undefined?{italic:bool(e.italic)}:{}),...(e.locked!==undefined?{locked:bool(e.locked)}:{})} as CertificateElement;
 });
 if(forIssue)for(const field of ["Recipient name","School name","Award","Date","Certificate number","Certificate QR"])if(!elements.some(e=>e.field===field))throw Error("Add the "+field+" field before issuing.");
 const result:CertificateDesign={id:cleanText(d.id,128,"design ID"),name:cleanText(d.name,200,"template name"),kind:"Certificate",width,height,background:image(d.background),elements};
 if(new TextEncoder().encode(JSON.stringify(result)).length>MAX_DESIGN_BYTES)throw Error("Certificate design is too large. Use compressed images (up to 1.4 MB total).");
 return result;
}
