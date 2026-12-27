/** Credential artwork colours: keep dark modules, light quiet zone and a readable contrast. */
export type CredentialQrColors={qrForegroundColor?:string;qrBackgroundColor?:string};
export const DEFAULT_QR_COLORS={qrForegroundColor:"#111827",qrBackgroundColor:"#FFFFFF"};
const hex=(v:unknown):v is string=>typeof v==="string"&&/^#[0-9a-f]{6}$/i.test(v);
function luminance(color:string){const c=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return .2126*c[0]+.7152*c[1]+.0722*c[2];}
export function qrColorError(colors:CredentialQrColors):string{
 const fg=colors.qrForegroundColor??DEFAULT_QR_COLORS.qrForegroundColor,bg=colors.qrBackgroundColor??DEFAULT_QR_COLORS.qrBackgroundColor;
 if(!hex(fg)||!hex(bg))return "Choose valid QR colours.";
 const dark=luminance(fg),light=luminance(bg);
 return light<.45||dark>=light||(light+.05)/(dark+.05)<4.5?"Use a light QR background and dark modules with strong contrast.":"";
}
/** Old or invalid records always render a high-contrast QR, without changing its payload. */
export function credentialQrColors(colors:CredentialQrColors={}){const c={...DEFAULT_QR_COLORS,...colors};return qrColorError(c)?DEFAULT_QR_COLORS:{qrForegroundColor:c.qrForegroundColor??DEFAULT_QR_COLORS.qrForegroundColor,qrBackgroundColor:c.qrBackgroundColor??DEFAULT_QR_COLORS.qrBackgroundColor};}

export const CERTIFICATE_QR_DEFAULTS={qrForegroundColor:"#000000",qrBackgroundColor:"#FFFFFF"};
export function certificateQrColors(colors:CredentialQrColors={}){return credentialQrColors({...CERTIFICATE_QR_DEFAULTS,...colors});}
