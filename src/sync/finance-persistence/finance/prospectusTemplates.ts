/** Portable, requirements-only templates. No pupil identifiers, invoice balances,
 * receipt state, or fee lines are read from or written to a template file. */
export const PROSPECTUS_FORMAT = 'eleeveon.requirements-template';
export const MAX_TEMPLATE_BYTES = 256 * 1024;
export interface ProspectusItem { name:string; unit:string; quantity:number; required:boolean; instructions?:string }
export interface ProspectusTemplate { format:typeof PROSPECTUS_FORMAT; version:1; name:string; items:ProspectusItem[] }
type SourceItem = {kind?:unknown; name?:unknown; unit?:unknown; quantity?:unknown; required?:unknown; instructions?:unknown};
const isRecord=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
function text(v:unknown,max:number,field:string,optional=false):string {
 if(typeof v!=='string'||v.length>max||(!optional&&!v.trim())||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v))throw Error(`Invalid ${field}`);
 return v.trim();
}
function normalizeItem(v:unknown):ProspectusItem {
 if(!isRecord(v))throw Error('Invalid requirement item');
 const name=text(v.name,200,'item name'); const unit=text(v.unit,60,'unit');
 if(typeof v.quantity!=='number'||!Number.isSafeInteger(v.quantity)||v.quantity<=0||v.quantity>1_000_000)throw Error('Invalid item quantity');
 if(typeof v.required!=='boolean')throw Error('Invalid required setting');
 const instructions=v.instructions===undefined?'':text(v.instructions,1000,'instructions',true);
 return {name,unit,quantity:v.quantity,required:v.required,...(instructions?{instructions}:{})};
}
function normalizeTemplate(name:unknown,items:unknown):ProspectusTemplate {
 if(!Array.isArray(items)||items.length<1||items.length>200)throw Error('A template needs 1–200 items');
 return {format:PROSPECTUS_FORMAT,version:1,name:text(name,120,'template name'),items:items.map(normalizeItem)};
}
/** Only class-level physical requirements are copied; callers must verify branch scope. */
export function createProspectusTemplate(name:string,source:readonly SourceItem[]):ProspectusTemplate {
 return normalizeTemplate(name,source.filter(row=>row.kind==='requirement'&&typeof row.name==='string'&&!!row.name.trim()).map(row=>({name:row.name,unit:row.unit===undefined||row.unit===''?'pcs':row.unit,quantity:row.quantity,required:row.required??true,instructions:row.instructions})));
}
export function parseProspectusTemplate(raw:string):ProspectusTemplate {
 if(typeof raw!=='string'||new TextEncoder().encode(raw).length>MAX_TEMPLATE_BYTES)throw Error('Template file is too large');
 const parsed:unknown=JSON.parse(raw);
 if(!isRecord(parsed)||parsed.format!==PROSPECTUS_FORMAT||parsed.version!==1||Object.keys(parsed).some(k=>!['format','version','name','items'].includes(k)))throw Error('Unsupported requirements template');
 if(!Array.isArray(parsed.items)||parsed.items.some(r=>!isRecord(r)||Object.keys(r).some(k=>!['name','unit','quantity','required','instructions'].includes(k))))throw Error('Unexpected template fields');
 return normalizeTemplate(parsed.name,parsed.items);
}
export function serializeProspectusTemplate(template:ProspectusTemplate):string {
 const clean=normalizeTemplate(template.name,template.items);
 const raw=JSON.stringify(clean,null,2)+'\n';
 if(new TextEncoder().encode(raw).length>MAX_TEMPLATE_BYTES)throw Error('Template file is too large');
 return raw;
}
/** Generate fresh draft identities so old issued records are not referenced. */
export function templateDraftItems(template:ProspectusTemplate,makeKey:()=>string) {
 const seen=new Set<string>();
 return normalizeTemplate(template.name,template.items).items.map(item=>{
  const key=makeKey(); if(!key||seen.has(key))throw Error('Duplicate draft identity'); seen.add(key);
  return {...item,key,kind:'requirement' as const,amount:0};
 });
}
export function prospectusFileName(name:string) {
 return (name.trim().replace(/[^\p{L}\p{N}_-]+/gu,'-').replace(/^-+|-+$/g,'').slice(0,80)||'requirements')+'.eleeveon-prospectus.json';
}
