import {validateExamPublication,type ExamPublication} from "./exam-publication-design";
/** Document-level page geometry shared by the editor, sync and exports. */
export const PAPER_SIZES=["A4","A5","Letter","Legal"] as const;
export type PaperSize=typeof PAPER_SIZES[number];
export type ColumnCount=1|2|3;
export type PageLayout={version:1;paperSize:PaperSize;orientation:"portrait"|"landscape";top:number;right:number;bottom:number;left:number;columns:ColumnCount;gapMm:number;header:"none"|"school"|"school_title";footerText:string;showWatermark?:boolean;firstPageHeading?:boolean;paperColor?:string;textColor?:string;pageNumbers:"none"|"number"|"number_total";publication?:ExamPublication;footerPublication?:ExamPublication;numbering?:PageNumbering};
export type PageNumbering={style:"decimal"|"roman_upper"|"roman_lower";start:number;align:"left"|"center"|"right";hideFirst:boolean;excludeCover?:boolean};
export const DEFAULT_NUMBERING:PageNumbering={style:"decimal",start:1,align:"center",hideFirst:false};
export function pageNumberValue(value:number,style:PageNumbering["style"]){if(style==="decimal")return String(value);let v=value,out="";for(const [n,letter] of [[1000,"M"],[900,"CM"],[500,"D"],[400,"CD"],[100,"C"],[90,"XC"],[50,"L"],[40,"XL"],[10,"X"],[9,"IX"],[5,"V"],[4,"IV"],[1,"I"]] as const){while(v>=n){out+=letter;v-=n;}}return style==="roman_lower"?out.toLowerCase():out;}
export function pageNumberText(layout:PageLayout,index:number,total?:number,hasCover=false){const n=layout.numbering??DEFAULT_NUMBERING,excluded=hasCover&&n.excludeCover===true?1:0;if(layout.pageNumbers==="none"||index<excluded||!excluded&&n.hideFirst&&index===0)return "";return "Page "+pageNumberValue(n.start+index-excluded,n.style)+(layout.pageNumbers==="number_total"&&total!==undefined?" of "+pageNumberValue(Math.max(1,total-excluded),n.style):"");}
export const DEFAULT_PAGE_LAYOUT:PageLayout={version:1,paperSize:"A4",orientation:"portrait",top:18,right:18,bottom:18,left:18,columns:1,gapMm:8,header:"none",footerText:"",showWatermark:false,firstPageHeading:false,paperColor:"#FFFFFF",textColor:"#18212D",pageNumbers:"none"};
const SIZES:Record<PaperSize,readonly [number,number]>={A4:[210,297],A5:[148,210],Letter:[215.9,279.4],Legal:[215.9,355.6]};
export function pageDimensions(l:PageLayout,columns=l.columns){
 const [a,b]=SIZES[l.paperSize],widthMm=l.orientation==="landscape"?b:a,heightMm=l.orientation==="landscape"?a:b;
 const contentMm=widthMm-l.left-l.right,bottomMm=heightMm-l.top-l.bottom;
 const columnMm=(contentMm-(columns-1)*l.gapMm)/columns;
 const tw=(mm:number)=>Math.round(mm*1440/25.4);
 return {widthMm,heightMm,contentMm,bodyHeightMm:bottomMm,columnMm,width:tw(widthMm),height:tw(heightMm),contentWidth:tw(contentMm),columnWidth:tw(columnMm),top:tw(l.top),right:tw(l.right),bottom:tw(l.bottom),left:tw(l.left),gap:tw(l.gapMm),runningDistance:tw(6)};
}
export function columnsFit(l:PageLayout,columns:ColumnCount){return pageDimensions(l,columns).columnMm>=48;}
export function validatePageLayout(raw:unknown):PageLayout{
 if(!raw||typeof raw!=="object"||Array.isArray(raw))throw Error("Invalid page layout.");
 const v=raw as PageLayout;
 if(v.version!==1||!PAPER_SIZES.includes(v.paperSize)||!["portrait","landscape"].includes(v.orientation)||![1,2,3].includes(v.columns)||!["none","school","school_title"].includes(v.header)||!["none","number","number_total"].includes(v.pageNumbers))throw Error("Choose a valid page layout.");
 if(![v.top,v.right,v.bottom,v.left].every(n=>Number.isInteger(n)&&n>=10&&n<=40)||!Number.isInteger(v.gapMm)||v.gapMm<6||v.gapMm>15)throw Error("Margins must be 10–40 mm and column spacing 6–15 mm.");
 if(typeof v.footerText!=="string"||v.footerText.length>120||/[\u0000-\u001f\u007f]/.test(v.footerText))throw Error("Enter a single-line footer of up to 120 characters.");
 if(v.header!=="none"&&v.top<18||((v.footerText.trim()||v.pageNumbers!=="none")&&v.bottom<15))throw Error("Allow at least 18 mm above a running header and 15 mm below a footer.");
 if(v.showWatermark!==undefined&&typeof v.showWatermark!=="boolean")throw Error("Invalid watermark option.");
 if(v.firstPageHeading!==undefined&&typeof v.firstPageHeading!=="boolean")throw Error("Invalid first-page heading option.");
 for(const color of [v.paperColor,v.textColor])if(color!==undefined&&(typeof color!=="string"||!/^#[0-9a-fA-F]{6}$/.test(color)))throw Error("Choose a valid paper or text colour.");
 if(v.numbering!==undefined){const n=v.numbering;if(!n||!["decimal","roman_upper","roman_lower"].includes(n.style)||!Number.isInteger(n.start)||n.start<1||n.start>999||!["left","center","right"].includes(n.align)||typeof n.hideFirst!=="boolean"||n.excludeCover!==undefined&&typeof n.excludeCover!=="boolean")throw Error("Choose valid page numbering.");}
 const publication=v.publication===undefined?undefined:validateExamPublication(v.publication),footerPublication=v.footerPublication===undefined?undefined:validateExamPublication(v.footerPublication);
 if(publication?.format==="school_footer"||publication?.design?.purpose==="footer")throw Error("Insert footer artwork using the footer tool.");
 if(footerPublication&&footerPublication.format!=="original"&&(footerPublication.design?.purpose!=="footer"&&footerPublication.format!=="school_footer"||v.bottom<24))throw Error("Choose a footer design and allow at least 24 mm bottom margin.");
 if(new TextEncoder().encode(JSON.stringify([publication?.design,footerPublication?.design])).length>450000)throw Error("Use smaller template artwork for the document (450 KB combined).");
 if(!columnsFit(v,v.columns))throw Error("Columns are too narrow. Use fewer columns, wider paper or smaller margins.");
 return {version:1,paperSize:v.paperSize,orientation:v.orientation,top:v.top,right:v.right,bottom:v.bottom,left:v.left,columns:v.columns,gapMm:v.gapMm,header:v.header,footerText:v.footerText.trim(),pageNumbers:v.pageNumbers,...(publication===undefined?{}:{publication}),...(footerPublication===undefined?{}:{footerPublication}),...(v.numbering?{numbering:{style:v.numbering.style,start:v.numbering.start,align:v.numbering.align,hideFirst:v.numbering.hideFirst,...(v.numbering.excludeCover!==undefined?{excludeCover:v.numbering.excludeCover}:{})}}:{}),...(v.showWatermark===undefined?{}:{showWatermark:v.showWatermark}),...(v.firstPageHeading===undefined?{}:{firstPageHeading:v.firstPageHeading}),...(v.paperColor===undefined?{}:{paperColor:v.paperColor.toUpperCase()}),...(v.textColor===undefined?{}:{textColor:v.textColor.toUpperCase()})};
}
/** Preserve the legacy exam template's geometry until the user explicitly chooses a layout. */
export function legacyPageLayout(exam?:{paperSize:"A4"|"Letter";template:string;pageNumbers:boolean}):PageLayout{
 const m=exam?.template==="compact_print"?15:18;
 return {...DEFAULT_PAGE_LAYOUT,firstPageHeading:true,paperSize:exam?.paperSize??"A4",top:m,right:m,bottom:m,left:m,pageNumbers:exam?.pageNumbers?"number_total":"none"};
}
