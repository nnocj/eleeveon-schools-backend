/** Count already-authorized projection rows only. Never accept arbitrary
 * client-supplied data, and never return record contents or credentials. */
export function summarizeRenewableStaffProjection(snapshot:{tables:{name:string;rows:unknown[]}[]},features:{reports:boolean;attendance:boolean}){
 const counts=new Map<string,number>();let total=0;
 for(const t of snapshot.tables){if(counts.has(t.name)||!Array.isArray(t.rows)||(total+=t.rows.length)>100000)throw Error('Invalid staff projection');counts.set(t.name,t.rows.length);}
 const count=(name:string)=>{const n=counts.get(name);if(n===undefined)throw Error('Incomplete staff projection');return n;};
 return {schools:count('schools'),branches:count('branches'),classes:count('classes'),students:count('students'),subjects:count('subjects'),attendance:features.attendance?count('attendance'):null,results:features.reports?count('computedResults'):null};
}

/** Return only the existing staff projector's allowlisted records. Omit report
 * results and attendance when unlicensed, and forward scoped mutation evidence only for the explicit proposal pilot. */
export function prepareRenewableStaffRestore<T extends {name:string;keyPath:string;autoIncrement:boolean;rows:unknown[]}>(snapshot:{createdAt:string;indexedDBVersion:number;tables:T[];mutationRevisions?:{table:string;id:string;revision:string}[]},features:{reports:boolean;attendance:boolean},includeRevisions=false){
 summarizeRenewableStaffProjection(snapshot,features);
 const tables=snapshot.tables.map(t=>({name:t.name,keyPath:t.keyPath,autoIncrement:t.autoIncrement,rows:(!features.attendance&&t.name==='attendance'||!features.reports&&t.name==='computedResults')?[]:t.rows}));
 const mutationRevisions=includeRevisions&&snapshot.mutationRevisions? snapshot.mutationRevisions.filter(r=>r.table!=='attendance'||features.attendance):undefined;
 const result={createdAt:snapshot.createdAt,indexedDBVersion:snapshot.indexedDBVersion,tables,...(mutationRevisions?{mutationRevisions}:{})};
 if(Buffer.byteLength(JSON.stringify(result),'utf8')>8*1024*1024)throw Error('Staff restore response exceeds limit');
 return result;
}
