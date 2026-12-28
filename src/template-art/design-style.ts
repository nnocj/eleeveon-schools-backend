/** Bounded, data-only design properties. Shared with server validators. */
export const TEMPLATE_FONTS=["Arial","Georgia","Times New Roman","Verdana","Courier New","Palatino Linotype","Garamond","Book Antiqua","Cambria","Baskerville","Trebuchet MS","Tahoma","Calibri","Segoe UI","Century Gothic","Brush Script MT","Segoe Script","Lucida Calligraphy","Edwardian Script ITC","Copperplate Gothic Light","Old English Text MT","Playfair Display","Cormorant Garamond","Caveat","Bodoni Moda","Raleway"] as const;
export const ART_IDS=["none","adinkrahene","akoma","sankofa-bird","sankofa-heart","aya","dwennimmen","ananse-ntontan","gye-nyame","nkyinkyim","akoma-ntoso","mpatapo","mate-masie","nyansapo","nsoromma","hwemudua","duafe","eban","fihankra","denkyem","ese-ne-tekrema","bese-saka","boa-me","nyame-biribi","wawa-aba","nea-onnim","akoben","sepow","akofena","mpuannum","odo-nnyew","mmusuyidee","funtunfunefu","adire-moon-fruit","adire-tops","adire-star","adire-triangles","adire-branch","bogolan-person","bogolan-paths","bogolan-cushion","bogolan-diamonds","bogolan-zigzag","ndebele-house","ndebele-arch","ndebele-diamond","ndebele-triangle","ndebele-bands","rwanda-wing","rwanda-radiance","rwanda-support","rwanda-river","amazigh-diamond","amazigh-chevron","amazigh-lattice","amazigh-square","amazigh-medallion","royal-scroll","victorian-flourish","baroque-corner","vine","laurel","rosette","filigree","guilloche","art-deco","geometric","academic","minimal"] as const;
export type ArtId=typeof ART_IDS[number];
export const ART_PLACEMENTS=["single","all","horizontal","vertical","top","bottom","left","right","corners","top-left","top-right","bottom-left","bottom-right","watermark"] as const;
export const FRAME_STYLES=["none","single","double","triple","dotted","dashed"] as const;
export type ArtPlacement=typeof ART_PLACEMENTS[number];
export type FrameStyle=typeof FRAME_STYLES[number];
export type Decoration={motif:ArtId;alternate:ArtId;placement:ArtPlacement;colour:string;secondColour:string;opacity:number;rotation:number;flipX:boolean;flipY:boolean;size:number;gap:number;inset:number;frame:FrameStyle;thickness:number;frameGap:number;radius:number};
export type TemplateStyle={decoration?:Decoration;strokeStyle?:"solid"|"dashed"|"dotted"|"double";cornerRadius?:number;letterSpacing?:number;lineHeight?:number;textCase?:"none"|"uppercase"|"lowercase"|"small-caps";underline?:boolean;textShadow?:boolean;opacity?:number;rotation?:number};
export const DEFAULT_DECORATION:Decoration={motif:"royal-scroll",alternate:"none",placement:"all",colour:"#B69451",secondColour:"#245B9B",opacity:1,rotation:0,flipX:false,flipY:false,size:9,gap:4,inset:4,frame:"double",thickness:.45,frameGap:1.4,radius:0};
const record=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=="object"||Array.isArray(v))throw Error("Invalid decoration.");return v as Record<string,unknown>;};
const num=(v:unknown,a:number,b:number)=>{if(typeof v!=="number"||!Number.isFinite(v)||v<a||v>b)throw Error("Invalid design style measurement.");return v;};
const colour=(v:unknown)=>{if(typeof v!=="string"||!/^#[0-9a-f]{6}$/i.test(v))throw Error("Invalid ornament colour.");return v.toUpperCase();};
const one=<T extends string>(v:unknown,values:readonly T[]):T=>{if(typeof v!=="string"||!values.includes(v as T))throw Error("Unknown design style.");return v as T;};
const bool=(v:unknown)=>{if(typeof v!=="boolean")throw Error("Invalid design option.");return v;};
export const isTemplateFont=(font:unknown)=>typeof font==="string"&&TEMPLATE_FONTS.includes(font as typeof TEMPLATE_FONTS[number]);
export function validateDecoration(raw:unknown):Decoration{
 const d=record(raw);
 return {motif:one(d.motif,ART_IDS),alternate:one(d.alternate,ART_IDS),placement:one(d.placement,ART_PLACEMENTS),colour:colour(d.colour),secondColour:colour(d.secondColour),opacity:num(d.opacity,.02,1),rotation:num(d.rotation,-180,180),flipX:bool(d.flipX),flipY:bool(d.flipY),size:num(d.size,2,80),gap:num(d.gap,0,100),inset:num(d.inset,0,60),frame:one(d.frame,FRAME_STYLES),thickness:num(d.thickness,.15,5),frameGap:num(d.frameGap,.2,12),radius:num(d.radius,0,50)};
}
/** No arbitrary markup or style strings. Verification layers cannot be faded or transformed. */
export function validateTemplateStyle(e:Record<string,unknown>,kind:string,field:string,exam=false):TemplateStyle{
 const code=/\b(?:QR|barcode)$/.test(field);
 const out:TemplateStyle={};
 if(e.decoration!==undefined){if(kind!=="shape"||field||e.image)throw Error("Decorations require a static shape layer.");out.decoration=validateDecoration(e.decoration);}
 if(!exam){if(e.strokeStyle!==undefined)out.strokeStyle=one(e.strokeStyle,["solid","dashed","dotted","double"] as const);if(e.cornerRadius!==undefined)out.cornerRadius=num(e.cornerRadius,0,30);}
 if(code){if(e.opacity!==undefined&&e.opacity!==1||e.rotation!==undefined&&e.rotation!==0)throw Error("Keep verification codes fully opaque; use the code's own rotation tool.");return out;}
 if(!exam){
  if(e.opacity!==undefined)out.opacity=num(e.opacity,.02,1);
  if(e.rotation!==undefined)out.rotation=num(e.rotation,-180,180);
  if(kind==="text"&&!e.image){
   if(e.letterSpacing!==undefined)out.letterSpacing=num(e.letterSpacing,-.05,.3);
   if(e.lineHeight!==undefined)out.lineHeight=num(e.lineHeight,.85,2.5);
   if(e.textCase!==undefined)out.textCase=one(e.textCase,["none","uppercase","lowercase","small-caps"] as const);
   if(e.underline!==undefined)out.underline=bool(e.underline);
   if(e.textShadow!==undefined)out.textShadow=bool(e.textShadow);
  }
 }
 return out;
}
