import crypto from 'node:crypto';

// Only opaque record IDs, event kinds, timestamps and attempts are persisted.
// SMTP transport does not provide exactly-once delivery; a crash after acceptance
// can still cause a duplicate. Leases prevent simultaneous normal dispatches.
export type DispatchState = 'sent' | 'pending' | 'failed' | 'expired';
export async function dispatchWithRetry(
  db:any, letterId:string, kind:string, expiresAt:Date,
  send:()=>Promise<{success:boolean}>, now=new Date()
):Promise<DispatchState>{
  const _id=crypto.createHash('sha256').update(letterId+'\0'+kind).digest('hex');
  const jobs=db.collection('mailOutbox');
  if(expiresAt<=now)return 'expired';
  try{
    await jobs.updateOne({_id},{$setOnInsert:{
      letterId,kind,state:'pending',attempts:0,nextAt:now,leaseUntil:new Date(0),
      expiresAt,createdAt:now,updatedAt:now
    }},{upsert:true});
  }catch(err:any){if(err?.code!==11000)throw err;}
  const lease=crypto.randomUUID();
  const claim=await jobs.updateOne({
    _id,state:{$in:['pending','sending']},attempts:{$lt:5},nextAt:{$lte:now},
    leaseUntil:{$lte:now},expiresAt:{$gt:now}
  },{$set:{state:'sending',lease,leaseUntil:new Date(+now+300000),updatedAt:now},$inc:{attempts:1}});
  if(claim.modifiedCount!==1){
    const existing=await jobs.findOne({_id});
    if(existing?.state==='sent')return 'sent';
    if(existing?.state==='failed'||(existing?.attempts>=5&&existing.leaseUntil<=now))return 'failed';
    if(existing?.expiresAt<=now)return 'expired';
    return 'pending';
  }
  const claimed=await jobs.findOne({_id,lease});
  if(!claimed)return 'pending';
  let sent=false;
  try{sent=(await send()).success===true;}catch{}
  const state=sent?'sent':claimed.attempts>=5?'failed':'pending';
  const finishedAt=new Date();
  await jobs.updateOne({_id,lease,state:'sending'},{
    $set:{state,updatedAt:finishedAt,leaseUntil:new Date(0),
      nextAt:new Date(+now+Math.min(60,5*2**(claimed.attempts-1))*60000)},
    $unset:{lease:''}
  });
  return state;
}
