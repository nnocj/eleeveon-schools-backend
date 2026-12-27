import {qrColorError} from "./credential-qr-colors";
export type BarcodeStyle={barcodeForegroundColor?:string;barcodeBackgroundColor?:string;barcodeRotation?:0|90|180|270;barcodeShowText?:boolean};
export const DEFAULT_BARCODE_STYLE={barcodeForegroundColor:"#111827",barcodeBackgroundColor:"#FFFFFF",barcodeRotation:0 as 0|90|180|270,barcodeShowText:false};
export const BARCODE_MIN_WIDTH_MM=60,BARCODE_MIN_HEIGHT_MM=12;
export function validateBarcodeStyle(raw:Record<string,unknown>):BarcodeStyle{
 const fg=raw.barcodeForegroundColor??DEFAULT_BARCODE_STYLE.barcodeForegroundColor,bg=raw.barcodeBackgroundColor??DEFAULT_BARCODE_STYLE.barcodeBackgroundColor;
 if(typeof fg!=="string"||typeof bg!=="string"||qrColorError({qrForegroundColor:fg,qrBackgroundColor:bg}))throw Error("Choose dark barcode bars on a light, high-contrast background.");
 const rotation=raw.barcodeRotation??0;if(![0,90,180,270].includes(rotation as number))throw Error("Choose a supported barcode rotation.");
 const text=raw.barcodeShowText??false;if(typeof text!=="boolean")throw Error("Invalid barcode reference setting.");
 return {...(raw.barcodeForegroundColor!==undefined?{barcodeForegroundColor:fg.toUpperCase()}:{}),...(raw.barcodeBackgroundColor!==undefined?{barcodeBackgroundColor:bg.toUpperCase()}:{}),...(raw.barcodeRotation!==undefined?{barcodeRotation:rotation as 0|90|180|270}:{}),...(raw.barcodeShowText!==undefined?{barcodeShowText:text}:{})};
}
export function barcodeStyle(style:BarcodeStyle={}){try{return {...DEFAULT_BARCODE_STYLE,...validateBarcodeStyle(style as Record<string,unknown>)};}catch{return DEFAULT_BARCODE_STYLE;}}
export function validateBarcodeBounds(w:number,h:number,style:BarcodeStyle){
 const s=barcodeStyle(style),rotated=s.barcodeRotation===90||s.barcodeRotation===270;
 if((rotated?h:w)<BARCODE_MIN_WIDTH_MM||(rotated?w:h)<BARCODE_MIN_HEIGHT_MM+(s.barcodeShowText?3:0))throw Error("Use at least 60 × "+(s.barcodeShowText?15:12)+" mm for a barcode (after rotation).");
}
