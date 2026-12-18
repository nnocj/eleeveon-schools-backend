import { validateQuestionSet, questionSetPlainText, usesExamFormat, type QuestionSet } from "./question-set";
import { validateRichDocument, richPlainText, type RichDocument } from "./rich-document";
/** School-owned document foundation. Keep protocol helpers identical on both sides. */
export const DOCUMENT_KINDS = ["test","lesson_note","material","question_bank"] as const;
export type DocumentKind = typeof DOCUMENT_KINDS[number];
export const TEST_TYPES = ["Class exercise","Speed test","Entrance examination","Midterm examination","Mock examination","End of term examination","Other"] as const;
export const MAX_DOCUMENT_TEXT = 32_000;
export const DOCUMENT_PAGE_SIZE = 25;
export const DOCUMENT_TABLE = "schoolDocuments";
export type DocumentGroup = {classId:string;subjectId:string;kind:DocumentKind};
export type DocumentScope = {accountId:string;schoolId:string;branchId:string;membershipId:string;role:"branch_admin"|"teacher";teacherId:string};
export type DocumentFields = {title:string;academicPeriodId:string;category:string;body:string;url:string;archived:boolean;richContent?:RichDocument;questionSet?:QuestionSet};
export type SchoolDocument = DocumentGroup & DocumentFields & {id:string;accountId:string;schoolId:string;branchId:string;createdByUserId:string;createdByTeacherId:string;updatedByUserId:string;createdAt:number;updatedAt:number;version:number;isDeleted:boolean};
export type DocumentCommand = {id:string;mutationId:string;expectedVersion:number;group:DocumentGroup;operation:"save"|"delete";fields:DocumentFields};
export type DocumentReadResponse = {identity:DocumentScope;group:DocumentGroup;records:SchoolDocument[];nextCursor:string|null;unchangedIds?:string[]};
export type DocumentWriteResponse = {identity:DocumentScope;record:SchoolDocument};
export const str=(v:unknown)=>typeof v==="string"?v.trim():"";
export const uid=(v:unknown):v is string=>typeof v==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(v);
export const uuid=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
function fail(message:string):never {throw Error(message);}
export function parseGroup(raw:unknown):DocumentGroup {
 const r=raw as Partial<DocumentGroup>|null;
 if(!r||!uid(r.classId)||!uid(r.subjectId)||!DOCUMENT_KINDS.includes(r.kind as DocumentKind))fail("Choose a class, subject and document type.");
 return {classId:r.classId,subjectId:r.subjectId,kind:r.kind as DocumentKind};
}
export const sameGroup=(a:DocumentGroup,b:DocumentGroup)=>a.classId===b.classId&&a.subjectId===b.subjectId&&a.kind===b.kind;
export const sameTenant=(a:{accountId?:unknown;schoolId?:unknown;branchId?:unknown},b:{accountId:string;schoolId:string;branchId:string})=>a.accountId===b.accountId&&a.schoolId===b.schoolId&&a.branchId===b.branchId;
export const scopeKey=(scope:DocumentScope)=>JSON.stringify([scope.accountId,scope.schoolId,scope.branchId,scope.membershipId,scope.role,scope.teacherId]);
export const groupKey=(group:DocumentGroup)=>JSON.stringify([group.classId,group.subjectId,group.kind]);
export function fieldsFor(kind:DocumentKind,raw:unknown):DocumentFields {
 const v=raw as Partial<DocumentFields>|null;
 if(!v||typeof v.title!=="string"||typeof v.body!=="string"||typeof v.academicPeriodId!=="string"||typeof v.category!=="string"||typeof v.url!=="string"||typeof v.archived!=="boolean")fail("Invalid document details.");
 const title=v.title.trim();
 if(!title||title.length>160)fail("Enter a title of up to 160 characters.");
 if(v.body.length>MAX_DOCUMENT_TEXT)fail("Document text is too long.");
 if(v.academicPeriodId&&!uid(v.academicPeriodId))fail("Choose a valid academic period.");
 const category=kind==="test"?v.category:"";
 if(kind==="test"&&!TEST_TYPES.includes(category as typeof TEST_TYPES[number]))fail("Choose the examination type.");
 const url=kind==="material"?v.url.trim():"";
 if(url){
  if(url.length>2048)fail("Resource link is too long.");
  let parsed:URL;try{parsed=new URL(url);}catch{return fail("Enter a valid https or http link.");}
  if(!["https:","http:"].includes(parsed.protocol)||parsed.username||parsed.password)fail("Enter a valid https or http link.");
 }
 const richContent=v.richContent===undefined?undefined:validateRichDocument(v.richContent);
 const questionSet=v.questionSet===undefined?undefined:validateQuestionSet(v.questionSet);
 if(questionSet&&(kind!=="test"&&kind!=="question_bank"||richContent))fail("Invalid structured test content.");
 if(kind==="question_bank"&&!questionSet)fail("Add a question collection.");
 const body=questionSet?questionSetPlainText(questionSet):richContent?richPlainText(richContent):v.body;
 const fields:DocumentFields={title,academicPeriodId:v.academicPeriodId,category,body,url,archived:v.archived,...(richContent?{richContent}:{}),...(questionSet?{questionSet}:{})};
 if((richContent||questionSet)&&new TextEncoder().encode(JSON.stringify(fields)).length>90000)fail("Document is too large. Split it or use smaller images.");
 return fields;
}
export function parseCommand(raw:unknown):DocumentCommand {
 const c=raw as Partial<DocumentCommand>|null;
 if(!c||!uuid(c.id)||!uuid(c.mutationId)||!Number.isSafeInteger(c.expectedVersion)||Number(c.expectedVersion)<0||Number(c.expectedVersion)>2147483645||!["save","delete"].includes(String(c.operation)))fail("Invalid document action.");
 const group=parseGroup(c.group);
 return {id:c.id,mutationId:c.mutationId,expectedVersion:Number(c.expectedVersion),group,operation:c.operation as DocumentCommand["operation"],fields:fieldsFor(group.kind,c.fields)};
}
export function emptyFields(kind:DocumentKind,academicPeriodId=""):DocumentFields{
 return {title:"",academicPeriodId,category:kind==="test"?TEST_TYPES[0]:"",body:"",url:"",archived:false};
}
export function documentFields(record:DocumentFields):DocumentFields {
 return {title:record.title,academicPeriodId:record.academicPeriodId,category:record.category,body:record.body,url:record.url,archived:record.archived,...(record.richContent?{richContent:record.richContent}:{}),...(record.questionSet?{questionSet:record.questionSet}:{})};
}
export type Relation = Record<string,unknown>;
export const live=(row:Relation)=>row.isDeleted!==true&&row.active!==false&&!["inactive","deleted","archived","suspended","revoked","ended"].includes(str(row.status).toLowerCase());
export type Relations={classes:Relation[];subjects:Relation[];classSubjects:Relation[];academicPeriods:Relation[];academicStructures?:Relation[];schoolBranchSettings?:Relation[]};
/** Match existing class-subject permissions, not the original author's identity.
 * If a current period is configured, past assignments cannot retain access.
 * Whole-class teachers are not granted a colleague's confidential exam papers. */
export function canAccessGroup(scope:DocumentScope,group:DocumentGroup,relations:Relations):boolean {
 const inBranch=(row:Relation)=>sameTenant(row,scope);
 const klass=relations.classes.filter(r=>inBranch(r)&&live(r)&&r.id===group.classId);
 const subject=relations.subjects.filter(r=>inBranch(r)&&live(r)&&r.id===group.subjectId);
 if(klass.length!==1||subject.length!==1)return false;
 if(scope.role==="branch_admin")return relations.classSubjects.some(r=>inBranch(r)&&r.classId===group.classId&&r.subjectId===group.subjectId);
 if(scope.role!=="teacher"||!scope.teacherId)return false;
 const settings=(relations.schoolBranchSettings??[]).filter(r=>inBranch(r)&&live(r)).sort((a,b)=>Number(b.updatedAt||0)-Number(a.updatedAt||0));
 const currentPeriod=str(settings[0]?.currentAcademicPeriodId);
 const currentStructure=str(settings[0]?.currentAcademicStructureId);
 return relations.classSubjects.some(r=>inBranch(r)&&live(r)&&r.classId===group.classId&&r.subjectId===group.subjectId&&r.teacherId===scope.teacherId&&
  (!currentPeriod||!str(r.academicPeriodId)||r.academicPeriodId===currentPeriod)&&
  (!currentStructure||!str(r.academicStructureId)||r.academicStructureId===currentStructure));
}
export function validPeriod(scope:DocumentScope,id:string,relations:Relations):boolean{
 if(!id)return true;
 return relations.academicPeriods.filter(r=>sameTenant(r,scope)&&r.isDeleted!==true&&r.id===id).length===1;
}
export function prepareDocument(scope:DocumentScope,actorId:string,command:DocumentCommand,previous:SchoolDocument|undefined,now:number):SchoolDocument {
 if(!actorId||!Number.isFinite(now))fail("Document session unavailable.");
 if(previous&&(!sameTenant(previous,scope)||!sameGroup(previous,command.group)||previous.id!==command.id))fail("Document is outside this workspace.");
 if(previous?.isDeleted||command.expectedVersion!==(previous?.version??0))fail("This document changed elsewhere.");
 if(!previous&&command.operation==="delete")fail("Document no longer exists.");
 if(usesExamFormat(previous?.questionSet)&&command.operation==="save"&&!usesExamFormat(command.fields.questionSet))fail("Update the app before editing this formatted examination.");
 if(previous?.questionSet&&command.operation==="save"&&!command.fields.questionSet)fail("Update the app before editing this structured test.");
 if(previous?.richContent&&command.operation==="save"&&!command.fields.richContent&&!command.fields.questionSet)fail("Update the app before editing this formatted document.");
 // Deletes retain source content server-side as a tombstone; no hard delete.
 const details=command.operation==="delete"&&previous?documentFields(previous):command.fields;
 return {...command.group,...details,id:command.id,accountId:scope.accountId,schoolId:scope.schoolId,branchId:scope.branchId,
  createdByUserId:previous?.createdByUserId??actorId,createdByTeacherId:previous?.createdByTeacherId??scope.teacherId,
  updatedByUserId:actorId,createdAt:previous?.createdAt??now,updatedAt:now,version:command.expectedVersion+1,isDeleted:command.operation==="delete"};
}
