export type FlexTerms={cashPrice:number;agreementPrice:number;depositAmount:number;balanceRemaining:number;installments:number[];frequency:string;graceDays:number};
export type FlexRow={id:string;installmentNumber:number;amountDue:number;amountPaid:number;dueAt:Date;graceEndsAt:Date|null;status:string};
export function flexSchedule(terms:FlexTerms,start:Date){
 const {agreementPrice,depositAmount,installments,frequency,graceDays}=terms;
 if(!Number.isSafeInteger(agreementPrice)||agreementPrice<=0||!Number.isSafeInteger(depositAmount)||depositAmount<0||!Number.isSafeInteger(graceDays)||graceDays<0||graceDays>365||!installments.length||installments.length>60||installments.some(x=>!Number.isSafeInteger(x)||x<=0)||depositAmount+installments.reduce((a,b)=>a+b,0)!==agreementPrice||!['monthly','termly','yearly'].includes(frequency))throw Error('Invalid installment schedule');
 const row=(installmentNumber:number,amountDue:number,dueAt:Date)=>({installmentNumber,amountDue,amountPaid:0,dueAt,graceEndsAt:new Date(dueAt.getTime()+graceDays*86400000),status:'pending'});
 // Anchor each date to the original agreement date, preserving month-end behaviour.
 const months=frequency==='monthly'?1:frequency==='termly'?4:12;
 return [...(depositAmount?[row(0,depositAmount,new Date(start))]:[]),...installments.map((amount,i)=>{const d=new Date(start);const day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+months*(i+1));const last=new Date(d);last.setUTCMonth(last.getUTCMonth()+1,0);d.setUTCDate(Math.min(day,last.getUTCDate()));return row(i+1,amount,d);})];
}
export function flexBalance(rows:FlexRow[],total:number,paid:number){
 if(!Number.isSafeInteger(total)||!Number.isSafeInteger(paid)||total<=0||paid<0||paid>total||!rows.length||rows.some(r=>!Number.isSafeInteger(r.amountDue)||r.amountDue<=0||!Number.isSafeInteger(r.amountPaid)||r.amountPaid<0||r.amountPaid>r.amountDue)||rows.reduce((s,r)=>s+r.amountDue,0)!==total||rows.reduce((s,r)=>s+r.amountPaid,0)!==paid)throw Error('Agreement ledger requires reconciliation');
 return total-paid;
}
export function flexAllocate(rows:FlexRow[],total:number,paid:number,amount:number){
 const balance=flexBalance(rows,total,paid);if(!Number.isSafeInteger(amount)||amount<=0||amount>balance)throw Error('Payment exceeds outstanding balance');
 let left=amount;const result=[...rows].sort((a,b)=>a.installmentNumber-b.installmentNumber).map(r=>{const applied=Math.min(left,r.amountDue-r.amountPaid);left-=applied;return {...r,amountPaid:r.amountPaid+applied,status:r.amountPaid+applied===r.amountDue?'paid':r.amountPaid+applied>0?'partial':'pending'};});
 if(left)throw Error('Unallocated payment');return {rows:result,amountPaid:paid+amount,balanceRemaining:balance-amount,installmentsPaid:result.filter(r=>r.installmentNumber>0&&r.status==='paid').length,nextPaymentDueAt:result.find(r=>r.status!=='paid')?.dueAt??null};
}
export function flexDueState(row:FlexRow,now:Date){return row.amountPaid===row.amountDue?'paid':now.getTime()>(row.graceEndsAt??row.dueAt).getTime()?'overdue':now>row.dueAt?'grace':'pending';}
export function verifyFlexProof(value:any,payment:{id:string;accountId:string;amount:number;currency:string;purchaseAgreementId:string|null},mode:string){
 const m=value?.metadata;if(value?.status!=='success'||value.reference!==payment.id||value.domain!==mode||value.currency!==payment.currency||value.amount!==payment.amount*100||m?.purchaseType!=='independent_flex'||m?.paymentId!==payment.id||m?.accountId!==payment.accountId||m?.agreementId!==payment.purchaseAgreementId||m?.mode!==mode)throw Error('Paystack proof does not match the Flex payment');
 const date=new Date(value.paid_at);if(typeof value.paid_at!=='string'||!Number.isFinite(date.getTime())||+date>Date.now())throw Error('Invalid settlement date');return date;
}
