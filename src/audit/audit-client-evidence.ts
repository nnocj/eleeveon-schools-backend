type Row = Record<string, any>;
// Device clocks and local session identifiers are reported evidence, never server authorization.
export const validDeviceTime=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0&&v<=8640000000000000?v:null;
export function reportedLocalAudit(value: unknown, syncingUserId: string) {
  const p=value&&typeof value==="object"?value as Row:{};
  const localUserId=typeof p.userId==="string"&&p.userId.length<=100?p.userId:null;
  const localMembershipId=typeof p.membershipId==="string"&&p.membershipId.length<=100?p.membershipId:null;
  const localAction=["create","update","delete","restore"].includes(p.action)?String(p.action):null;
  return {reportedLocalUserId:localUserId,reportedLocalMembershipId:localMembershipId,reportedLocalAction:localAction,reportedSameUser:localUserId?localUserId===syncingUserId:null};
}
