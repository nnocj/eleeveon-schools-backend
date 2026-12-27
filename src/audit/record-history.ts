// Read-only projection of retained record metadata, not reconstructed audit events.
// Kept identical to backend/src/audit/record-history.ts.
type Row=Record<string,unknown>;
export type RecordHistoryRow={
  key:string;table:string;recordId:string;name:string;reference:string|null;state:string;revision:number|null;
  reportedCreatedAt:string|null;reportedUpdatedAt:string|null;createdByDeviceId:string|null;updatedByDeviceId:string|null;
  recordDeviceId:string|null;serverFirstStoredAt:string|null;serverRevisionTime:string|null;syncStatus:string|null;
  linkedStudentId:string|null;linkedTeacherId:string|null;linkedClassId:string|null;linkedSubjectId:string|null;
};
const str=(v:unknown)=>typeof v==="string"&&v.trim()?v.trim().slice(0,200):null;
export function recordTime(v:unknown):string|null{
  if(v==null||v==="")return null;
  if(v instanceof Date)return Number.isFinite(v.getTime())?v.toISOString():null;
  const n=typeof v==="bigint"?Number(v):typeof v==="number"?v:typeof v==="string"&&/^\d{1,16}$/.test(v)?Number(v):typeof v==="string"&&/^\d{4}-\d{2}-\d{2}T/.test(v)?Date.parse(v):NaN;
  return Number.isSafeInteger(n)&&n>0&&n<=8640000000000000?new Date(n).toISOString():null;
}
function syncState(v:unknown){const k=String(v??"").toLowerCase();return ({0:"pending",1:"synced",2:"failed",3:"conflict",pending:"pending",synced:"synced",failed:"failed",error:"failed",conflict:"conflict"} as Record<string,string>)[k]||null;}
export function recordHistoryProjection(table:string,recordId:string,p:Row,server?:{id:string;version:number;isDeleted:boolean;createdAt:Date|string;updatedAt:bigint|number|string;deviceId?:string|null}):RecordHistoryRow{
  const version=server?.version??p.version;
  const deleted=server?server.isDeleted:p.isDeleted===true;
  const state=deleted?"deleted":p.active===false?"inactive":str(p.status)|| (p.active===true?"active":"retained");
  const reference=str(p.admissionNumber)||str(p.invoiceNumber)||str(p.receiptNumber)||str(p.referenceNumber);
  return {key:server?.id||"local:"+table+":"+recordId,table,recordId,name:str(p.fullName)||str(p.title)||str(p.name)||reference||str(p.studentId)||str(p.teacherId)||recordId,reference,state,revision:typeof version==="number"&&Number.isSafeInteger(version)&&version>0?version:null,
    reportedCreatedAt:recordTime(p.createdAt),reportedUpdatedAt:recordTime(p.updatedAt),
    createdByDeviceId:str(p.createdByDeviceId),updatedByDeviceId:str(p.updatedByDeviceId),recordDeviceId:str(server?.deviceId)||str(p.deviceId),
    serverFirstStoredAt:server?recordTime(server.createdAt):null,serverRevisionTime:server?recordTime(server.updatedAt):null,
    syncStatus:server?null:syncState(p.synced),linkedStudentId:str(p.studentId),linkedTeacherId:str(p.teacherId),linkedClassId:str(p.currentClassId)||str(p.classId),linkedSubjectId:str(p.subjectId)};
}
