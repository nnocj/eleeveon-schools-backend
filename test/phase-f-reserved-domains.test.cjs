const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ts=require('typescript');
const root=path.resolve(__dirname,'..');
function load(file,deps={}){
 const code=fs.readFileSync(path.join(root,file),'utf8');
 const compiled=ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,experimentalDecorators:true},reportDiagnostics:true});
 assert.equal(compiled.diagnostics.filter(d=>d.category===ts.DiagnosticCategory.Error).length,0);
 const module={exports:{}};
 vm.runInNewContext(compiled.outputText,{module,exports:module.exports,require:(n)=>{if(n in deps)return deps[n];throw Error(n)},process:{env:{}}});
 return module.exports;
}
const policy=load('src/public-websites/reserved-hosts.ts');
const {PublicWebsitesService}=load('src/public-websites/public-websites.service.ts',{'@nestjs/common':{Injectable:()=>c=>c},'../prisma/prisma.service':{},'./reserved-hosts':policy});
test('all protected names and malformed labels rejected before any DB lookup',async()=>{
 let reads=0;
 const service=new PublicWebsitesService({syncRecord:{findMany:async()=>{reads++;return []}}});
 for(const name of [...policy.RESERVED_SUBDOMAINS,'API',' api ','api.eleeveon.com','-foo','foo.bar',''])assert.equal(await service.findPublishedBySlug(name),null);
 assert.equal(reads,0);
});
test('normal school lookup still reaches original database query',async()=>{
 let where;
 const service=new PublicWebsitesService({syncRecord:{findMany:async(q)=>{where=q.where;return []}}});
 assert.equal(await service.findPublishedBySlug('joeracle'),null);
 assert.equal(where.tableName,'websiteSettings');assert.equal(where.isDeleted,false);
});
test('SQL migration contains exactly the same reserved labels',()=>{
 const sql=fs.readFileSync(path.join(root,'prisma/migrations/20261212214500_reserved_website_domains/migration.sql'),'utf8');
 const list=sql.match(/NOT IN \(([^)]+)\), false\)/)[1].match(/'([^']+)'/g).map(x=>x.slice(1,-1));
 assert.deepEqual(list,Array.from(policy.RESERVED_SUBDOMAINS));
 assert.match(sql,/BEFORE INSERT OR UPDATE ON "SyncRecord"/);
 assert.match(sql,/ERRCODE = '23514'/);
 assert.match(sql,/NEW\.payload->'active' = 'false'::jsonb/);
});
