// Server-owned period review metadata. Kept out of the generic editable record kinds.
import {METRICS,validDate,type Kind,type MetricActual,type OpsData,type OpsRecord} from "./operations-core";
export const REVIEW_KIND="kpi_review";
export const REVIEW_PERIODS=["year","quarter","month","week","custom"] as const;
export type ReviewOutcome="met"|"not met"|"unmeasured";
export type ReviewData={
 goalId:string;goalVersion:number;revision:number;previousReviewId:string|null;title:string;
 metric:string;metricKey:string;period:string;start:string;end:string;direction:"higher"|"lower";
 target:number;actual:number|null;unit:string;count:number;outcome:ReviewOutcome;reason:string;
 notes:string;departmentName:string;teamName:string;assigneeName:string;reviewerName:string;searchKey:string;
};
export type KpiReview=ReviewData&{id:string;createdAt:string;departmentId:string|null;teamId:string|null;assigneeId:string|null;reviewerId:string};
const SOURCES:Partial<Record<string,Kind>>={
 prospects:"school",visits:"encounter","schools contacted":"encounter",demonstrations:"encounter",
 "follow-ups completed":"task","tasks completed":"task","support resolved":"support",
 "onboarding completed":"onboarding","training completed":"training","technical resolved":"technical",
 "marketing expense GHS":"expense","manual sum":"actual","manual ratio":"actual",
};
export const reviewSource=(metric:string)=>SOURCES[metric];
export function reviewOutcome(target:number,actual:number|null,direction:"higher"|"lower"):ReviewOutcome{
 return actual===null?"unmeasured":(direction==="lower"?actual<=target:actual>=target)?"met":"not met";
}
export function checkReviewGoal(goal:OpsRecord,day:string){
 const d=goal.data;
 if(goal.kind!=="goal"||!METRICS.includes(d.metric as typeof METRICS[number])||!REVIEW_PERIODS.includes(d.period as typeof REVIEW_PERIODS[number])||!validDate(d.start)||!validDate(d.end)||d.start>d.end||typeof d.target!=="number"||!Number.isFinite(d.target)||d.target<0||!["higher","lower"].includes(String(d.direction)))throw Error("The goal has invalid review settings.");
 if(!validDate(day)||d.end>=day)throw Error("Review this goal after its period has ended.");
}
export function makeReview(goal:OpsRecord,actual:MetricActual,previous:{id:string;revision:number}|null,notes:string,labels:{departmentName:string;teamName:string;assigneeName:string;reviewerName:string}):ReviewData{
 const d=goal.data, direction=d.direction==="lower"?"lower":"higher",target=Number(d.target);
 if(actual.value!==null&&!Number.isFinite(actual.value)||!Number.isSafeInteger(actual.count)||actual.count<0)throw Error("The calculated result is not valid.");
 const result:ReviewData={goalId:goal.id,goalVersion:goal.version,revision:previous?previous.revision+1:1,previousReviewId:previous?.id??null,title:String(d.title),metric:String(d.metric),metricKey:String(d.metricKey||""),period:String(d.period),start:String(d.start),end:String(d.end),direction,target,actual:actual.value,unit:actual.unit,count:actual.count,outcome:reviewOutcome(target,actual.value,direction),reason:actual.reason||"",notes,...labels,searchKey:""};
 result.searchKey=[result.title,result.metric,result.metricKey,result.teamName,result.departmentName,result.assigneeName].join(" ").toLowerCase();
 return result;
}
export function toReview(r:{id:string;data:unknown;createdAt:Date;departmentId:string|null;teamId:string|null;assigneeId:string|null;ownerUserId:string}):KpiReview{
 const data=r.data as unknown as ReviewData;
 return {...data,id:r.id,createdAt:r.createdAt.toISOString(),departmentId:r.departmentId,teamId:r.teamId,assigneeId:r.assigneeId,reviewerId:r.ownerUserId};
}
