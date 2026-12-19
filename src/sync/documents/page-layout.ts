/** Document-level page geometry shared by the editor, sync and exports. */
export const PAPER_SIZES=["A4","A5","Letter","Legal"] as const;
export type PaperSize=typeof PAPER_SIZES[number];
export type ColumnCount=1|2|3;
export type PageLayout={version:1;paperSize:PaperSize;orientation:"portrait"|"landscape";top:number;right:number;bottom:number;left:number;columns:ColumnCount;gapMm:number;header:"none"|"school"|"school_title";footerText:string;showWatermark?:boolean;pageNumbers:"none"|"number"|"number_total"};
export const DEFAULT_PAGE_LAYOUT:PageLayout={version:1,paperSize:"A4",orientation:"portrait",top:18,right:18,bottom:18,left:18,columns:1,gapMm:8,header:"none",footerText:"",pageNumbers:"none"};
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
 if(!columnsFit(v,v.columns))throw Error("Columns are too narrow. Use fewer columns, wider paper or smaller margins.");
 return {version:1,paperSize:v.paperSize,orientation:v.orientation,top:v.top,right:v.right,bottom:v.bottom,left:v.left,columns:v.columns,gapMm:v.gapMm,header:v.header,footerText:v.footerText.trim(),pageNumbers:v.pageNumbers,...(v.showWatermark===undefined?{}:{showWatermark:v.showWatermark})};
}
/** Preserve the legacy exam template's geometry until the user explicitly chooses a layout. */
export function legacyPageLayout(exam?:{paperSize:"A4"|"Letter";template:string;pageNumbers:boolean}):PageLayout{
 const m=exam?.template==="compact_print"?15:18;
 return {...DEFAULT_PAGE_LAYOUT,paperSize:exam?.paperSize??"A4",top:m,right:m,bottom:m,left:m,pageNumbers:exam?.pageNumbers?"number_total":"none"};
}
