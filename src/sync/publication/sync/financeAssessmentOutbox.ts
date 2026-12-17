// Type-only scope shared by the mirrored pure result computation. No client outbox runs on the server.
export type Scope = {accountId:string;membershipId:string;schoolId:string;branchId:string;role:'branch_admin'|'teacher'};
