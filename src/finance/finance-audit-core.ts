// Shared, read-only finance diagnostics. Mirrors frontend/app/lib/finance/financeAuditCore.ts.
// Amounts are checked in integer minor units; nothing here adjusts the ledger.
export const FINANCE_AUDIT_TABLES = [
  "feeStructures", "studentFeeInvoices", "studentFeeInvoiceItems", "studentFeePayments",
  "incomes", "expenses", "schoolCurrencySettings", "requirementTemplates",
  "requirementTemplateItems", "requirementAssignments", "requirementAssignmentRecipients",
  "studentRequirements", "studentRequirementReceipts", "termNoticeSnapshots",
] as const;
export const RECONCILIATION_TABLES = ["studentFeeInvoices","studentFeeInvoiceItems","studentFeePayments","incomes","expenses"] as const;
export const FINANCE_TABLE_LABELS: Record<string,string> = {
  feeStructures:"Fee structures",studentFeeInvoices:"Fee invoices",studentFeeInvoiceItems:"Invoice items",
  studentFeePayments:"Fee payments",incomes:"Income",expenses:"Expenses",schoolCurrencySettings:"Currency settings",
  requirementTemplates:"Requirement templates",requirementTemplateItems:"Template items",requirementAssignments:"Assignments",
  requirementAssignmentRecipients:"Assignment recipients",studentRequirements:"Student requirements",
  studentRequirementReceipts:"Item receipts",termNoticeSnapshots:"Term notices",
};
export type AuditRow = Record<string,unknown>;
export type FinanceIssue = {severity:"review"|"warning";code:string;table:string;recordId:string;reference:string;message:string};
export type Reconciliation = {counts:Record<string,number>;issues:FinanceIssue[];issueCount:number;pending:number;totals:CurrencyTotal[];cashbook:CashbookRow[]};
export type CurrencyTotal = {currency:string;billed:number;recordedPaid:number;receipts:number;outstanding:number;income:number;expense:number};
export type CashbookRow = {date:string;currency:string;method:string;fees:number;income:number;expense:number};
const str=(v:unknown)=>String(v??"").trim();
const norm=(v:unknown)=>str(v).toLowerCase();
const active=(r:AuditRow)=>r.isDeleted!==true&&r.active!==false;
const issued=(r:AuditRow)=>active(r)&&!["draft","cancelled","canceled","void","voided"].includes(norm(r.status));
const settled=(r:AuditRow)=>["paid","part_paid","success","succeeded"].includes(norm(r.status??"paid"));
const currency=(r:AuditRow)=>str(r.currencyCode).toUpperCase()||"UNSPECIFIED";
const cents=(v:unknown):number|null=>{
  if(v===null||v===undefined||v===""||typeof v==="boolean"||typeof v==="object")return null;
  const n=Number(v),rounded=Math.round(n*100);
  return Number.isFinite(n)&&n>=0&&Number.isSafeInteger(rounded)&&Math.abs(n*100-rounded)<0.00001?rounded:null;
};
const validDate=(v:unknown)=>{const d=str(v).slice(0,10);return /^\d{4}-\d{2}-\d{2}$/.test(d)&&Number.isFinite(Date.parse(d))&&new Date(d).toISOString().slice(0,10)===d?d:"";};
const ref=(r:AuditRow)=>str(r.invoiceNumber||r.receiptNumber||r.referenceNumber||r.title||r.id);
export function financeReconciliation(data:Record<string,AuditRow[]>):Reconciliation{
  const issues:FinanceIssue[]=[], counts:Record<string,number>={}, totals=new Map<string,CurrencyTotal>(), cashbook=new Map<string,CashbookRow>();
  let issueCount=0,pending=0;
  const flag=(table:string,r:AuditRow,code:string,message:string,severity:FinanceIssue["severity"]="warning")=>{
    issueCount++;if(issues.length<3000)issues.push({severity,code,table,recordId:str(r.id),reference:ref(r),message});
  };
  const rows=(name:string)=>{const list=(data[name]||[]).filter(active);counts[name]=list.length;pending+=list.filter(r=>["pending","failed","conflict","error"].includes(norm(r.synced))).length;return list;};
  const total=(c:string)=>{let x=totals.get(c);if(!x){x={currency:c,billed:0,recordedPaid:0,receipts:0,outstanding:0,income:0,expense:0};totals.set(c,x);}return x;};
  const book=(table:string,r:AuditRow,c:string,amount:number,field:"fees"|"income"|"expense")=>{
    const date=validDate(r.date||r.paidAt);if(!date)flag(table,r,"invalid_date","Missing or invalid transaction date.");
    const method=str(r.method||r.paymentMethod)||"unspecified";
    const k=JSON.stringify([date||"Unspecified",c,method]);let x=cashbook.get(k);
    if(!x){x={date:date||"Unspecified",currency:c,method,fees:0,income:0,expense:0};cashbook.set(k,x);}
    x[field]+=amount;
  };
  const dup=(table:string,list:AuditRow[],field:string,key:(r:AuditRow)=>string)=>{
    const groups=new Map<string,AuditRow[]>();for(const r of list){const k=key(r);if(!k)continue;const g=groups.get(k)||[];g.push(r);groups.set(k,g);}
    for(const g of groups.values())if(g.length>1)for(const r of g)flag(table,r,"duplicate_"+field,`Repeated ${field.replace(/_/g," ")} (${g.length} records); verify before making corrections.`);
  };
  const invoices=rows("studentFeeInvoices"),items=rows("studentFeeInvoiceItems"),payments=rows("studentFeePayments"),income=rows("incomes"),expenses=rows("expenses");
  const invoiceMap=new Map<string,AuditRow[]>(),itemsMap=new Map<string,AuditRow[]>(),paymentMap=new Map<string,AuditRow[]>();
  const add=(m:Map<string,AuditRow[]>,k:string,r:AuditRow)=>{if(k)m.set(k,[...(m.get(k)||[]),r]);};
  for(const [table,list] of [["studentFeeInvoices",invoices],["studentFeeInvoiceItems",items],["studentFeePayments",payments],["incomes",income],["expenses",expenses]] as const)dup(table,list,"record_id",r=>str(r.id));
  for(const r of invoices)add(invoiceMap,str(r.id),r);
  for(const r of items){add(itemsMap,str(r.invoiceId),r);if(!invoiceMap.has(str(r.invoiceId)))flag("studentFeeInvoiceItems",r,"orphan_item","Invoice item has no matching active invoice.");if(cents(r.amount)===null)flag("studentFeeInvoiceItems",r,"invalid_amount","Item amount is not a valid nonnegative amount.");}
  for(const r of payments){const table="studentFeePayments",c=currency(r),a=cents(r.amount),linked=invoiceMap.get(str(r.invoiceId));
    if(!linked||linked.length!==1)flag(table,r,"unmatched_payment","Payment does not resolve to one active invoice.");
    else{const inv=linked[0];if(str(inv.studentId)!==str(r.studentId))flag(table,r,"student_mismatch","Receipt and invoice identify different students.");
      if(currency(inv)!==c&&c!=="UNSPECIFIED"&&currency(inv)!=="UNSPECIFIED")flag(table,r,"currency_mismatch","Receipt currency differs from invoice currency.");
      if(!issued(inv)&&settled(r))flag(table,r,"inactive_invoice_payment","Settled receipt is linked to a draft or cancelled invoice.");
    }
    if(c==="UNSPECIFIED")flag(table,r,"unknown_currency","Receipt currency is not recorded.","review");
    if(a===null||a===0){flag(table,r,"invalid_amount","Payment amount must be positive and use at most two decimals.");continue;}
    if(settled(r)){total(c).receipts+=a;book(table,r,c,a,"fees");add(paymentMap,str(r.invoiceId),r);}
  }
  dup("studentFeeInvoices",invoices.filter(issued),"invoice_number",r=>norm(r.invoiceNumber));
  dup("studentFeeInvoices",invoices.filter(issued),"student_term",r=>str(r.studentId)&&str(r.academicPeriodId)?JSON.stringify([r.studentId,r.academicStructureId??"",r.academicPeriodId]):"");
  for(const [table,list] of [["studentFeePayments",payments],["incomes",income],["expenses",expenses]] as const){
    dup(table,list,"receipt_number",r=>norm(r.receiptNumber));dup(table,list,"reference",r=>norm(r.referenceNumber));
  }
  // A receipt can be posted to both fee receipts and other income. Never
  // automatically assume duplication (e.g. shared references); flag for review.
  const feeRefs=new Set(payments.filter(settled).flatMap(r=>[norm(r.receiptNumber),norm(r.referenceNumber)]).filter(Boolean));
  for(const r of income)if([norm(r.receiptNumber),norm(r.referenceNumber)].some(v=>v&&feeRefs.has(v)))flag("incomes",r,"possible_double_posting","This income shares a receipt/reference with a settled fee payment. Verify it was not counted twice.","review");
  for(const r of invoices.filter(issued)){
    const table="studentFeeInvoices",c=currency(r),b=cents(r.total),p=cents(r.amountPaid??0),balance=cents(r.balance),subtotal=cents(r.subtotal),discount=cents(r.discount??0),tax=cents(r.tax??0);
    if(c==="UNSPECIFIED")flag(table,r,"unknown_currency","Invoice currency is not recorded.","review");
    if(b===null||p===null){flag(table,r,"invalid_amount","Invoice total or paid amount is invalid.");continue;}
    const t=total(c);t.billed+=b;t.recordedPaid+=p;t.outstanding+=Math.max(0,b-p);
    if(balance===null||balance!==Math.max(0,b-p))flag(table,r,"balance_mismatch","Stored balance does not equal total less recorded payments.");
    if(p>b)flag(table,r,"overpayment","Recorded payment exceeds billed amount.");
    const linked=paymentMap.get(str(r.id))||[];
    const same=linked.filter(x=>str(x.studentId)===str(r.studentId)&&(currency(x)===c||currency(x)==="UNSPECIFIED"||c==="UNSPECIFIED"));
    const sum=same.reduce((s,x)=>s+(cents(x.amount)||0),0);
    if(sum!==p)flag(table,r,"receipt_mismatch",`Recorded paid: ${(p/100).toFixed(2)}; matching receipts: ${(sum/100).toFixed(2)}.${p>sum?" Historical/imported balances may explain the difference.":""}`,p>sum?"review":"warning");
    if(sum>b)flag(table,r,"receipt_overpayment","Matching receipts exceed billed amount.");
    if((norm(r.status)==="paid"&&p<b)||(norm(r.status)==="part_paid"&&(p===0||p>=b)))flag(table,r,"status_mismatch","Invoice payment status disagrees with the recorded amounts.");
    if(subtotal!==null&&discount!==null&&tax!==null&&subtotal-discount+tax!==b)flag(table,r,"total_mismatch","Subtotal less discount plus tax disagrees with total.");
    const lines=itemsMap.get(str(r.id))||[];
    if(subtotal!==null&&lines.reduce((s,x)=>s+(cents(x.amount)||0),0)!==subtotal)flag(table,r,"item_mismatch","Invoice item amounts do not match subtotal.","review");
  }
  for(const [table,list,field] of [["incomes",income,"income"],["expenses",expenses,"expense"]] as const)for(const r of list){
    const c=currency(r),a=cents(r.amount);if(c==="UNSPECIFIED")flag(table,r,"unknown_currency","Currency is not recorded; no default currency was assumed.","review");
    if(a===null||a===0){flag(table,r,"invalid_amount","Amount must be positive and use at most two decimals.");continue;}
    total(c)[field]+=a;book(table,r,c,a,field);
  }
  // Fee receipts are intentionally separate from other income: no assumption that they are independent.
  const money=<T extends Record<string,unknown>>(r:T)=>Object.fromEntries(Object.entries(r).map(([k,v])=>[k,typeof v==="number"?v/100:v])) as T;
  return {counts,issues,issueCount,pending,totals:[...totals.values()].sort((a,b)=>a.currency.localeCompare(b.currency)).map(x=>money(x)),cashbook:[...cashbook.values()].sort((a,b)=>b.date.localeCompare(a.date)||a.currency.localeCompare(b.currency)||a.method.localeCompare(b.method)).map(x=>money(x))};
}
export function safeFinanceCsv(rows:readonly (readonly unknown[])[]):string{
 return rows.map(row=>row.map(v=>{let s=String(v??"");if(typeof v==="string"&&/^\s*[=+\-@\t\r\n]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';}).join(",")).join("\r\n");
}
