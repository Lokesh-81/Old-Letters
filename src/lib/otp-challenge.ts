import crypto from 'node:crypto';
import {otpDigest,otpMatches} from './server-security';
// Separate challenge collections from historical OTP records, avoiding cross-purpose reuse.
// A stable hashed identifier gives concurrent sends one authoritative code and one atomic consume.
export async function issueOtp(db:any,purpose:'auth'|'delivery',identifier:string,email:string,expiresAt:Date,letterId?:any):Promise<string> {
  const code=crypto.randomInt(100000,1000000).toString();
  const key=crypto.createHash('sha256').update(purpose+'\0'+identifier).digest('hex');
  const now=new Date();
  const record={purpose,identifier,email,letterId:letterId??null,otpHash:otpDigest(purpose,identifier,code),used:false,attempts:0,createdAt:now,expiresAt};
  await db.collection('otpChallenges').updateOne({_id:key},{$set:record},{upsert:true});
  return code;
}
export async function consumeOtp(db:any,purpose:'auth'|'delivery',identifier:string,code:string,legacyFilter?:any):Promise<boolean>{
  const key=crypto.createHash('sha256').update(purpose+'\0'+identifier).digest('hex');
  let coll=db.collection('otpChallenges');
  let record=await coll.findOne({_id:key});
  if(!record&&legacyFilter){
    coll=db.collection('otpCodes');
    // Only the newest legacy challenge is eligible, even after successful consumption.
    record=await coll.findOne(legacyFilter,{sort:{createdAt:-1}});
  }
  if(!record || record.used || record.attempts>=5 || new Date(record.expiresAt)<=new Date())return false;
  const filter={_id:record._id,otpHash:record.otpHash,used:false,attempts:{$lt:5},expiresAt:{$gt:new Date()}};
  if(!otpMatches(record.otpHash,purpose,identifier,code)){
    await coll.updateOne(filter,{$inc:{attempts:1}});
    return false;
  }
  const result=await coll.updateOne(filter,{$set:{used:true,usedAt:new Date()}});
  return result.modifiedCount===1;
}
