import crypto from 'node:crypto';
import type { Express, Request, Response, RequestHandler } from 'express';
import { ObjectId } from 'mongodb';
import { generateRegistrationOptions,verifyRegistrationResponse,generateAuthenticationOptions,verifyAuthenticationResponse } from '@simplewebauthn/server';
import { isProduction } from './server-security';
import {getDb} from './mongodb';

type Method='password'|'google'|'otp'|'test'|'passkey';
type AuthReq=Request&{user?:any;sessionId?:string;sessionMethod?:string;sessionCreatedAt?:Date};
type Issue=(req:Request,res:Response,user:any,method:Method,mfaVerified?:boolean)=>Promise<string|null>;
type Dependencies={requireAuth:RequestHandler;issueSession:Issue;rateLimit:(req:Request,res:Response,key:string,limit:number,ms:number)=>Promise<boolean>;clientIp:(req:Request)=>string;secureCookie:(req:Request)=>boolean};
const DAY=86400000;
const PENDING='oldletters_mfa_pending';
const LOGIN='oldletters_passkey_login';
const random=()=>crypto.randomBytes(32).toString('hex');
const userId=(id:string)=>ObjectId.isValid(id)?new ObjectId(id):id;
const credentialFilter=(id:string)=>({_id:id as any});
const digest=(uid:string,code:string)=>crypto.createHash('sha256').update('oldletters:recovery:v1:'+uid+':'+code.toUpperCase().replace(/-/g,'')).digest('hex');
export function generateRecoveryCodes(uid:string){
  const codes=Array.from({length:10},()=>crypto.randomBytes(16).toString('hex').toUpperCase().match(/.{1,8}/g)!.join('-'));
  return {codes,digests:codes.map(code=>digest(uid,code))};
}
export function recoveryDigest(uid:string,code:string){return /^[0-9a-f]{8}(?:-?[0-9a-f]{8}){3}$/i.test(code)?digest(uid,code):null;}
function rp(req:Request){
  // Never derive a production RP ID from an untrusted Host or forwarded header.
  const value=isProduction()?(process.env.PASSKEY_ORIGIN||'https://oldletters.vercel.app'):(req.get('origin')||'http://localhost:3000');
  const url=new URL(value);
  if(isProduction() && (url.protocol!=='https:'||url.origin!==value))throw Error('Passkey origin is not configured.');
  if(!isProduction()&&!['localhost','127.0.0.1'].includes(url.hostname))throw Error('Passkey origin unavailable.');
  return {origin:url.origin,rpID:url.hostname};
}
const fresh=(req:AuthReq)=>Boolean(req.user?.emailVerified&&req.sessionId&&req.sessionCreatedAt&&Date.now()-new Date(req.sessionCreatedAt).getTime()<15*60000);
export async function pendingFirstFactor(req:Request,res:Response,uid:string,method:Method,secure:boolean){
  const db=await getDb();const id=random();
  await db.collection('authChallenges').insertOne({_id:id as any,purpose:'mfa-pending',userId:uid,method,expiresAt:new Date(Date.now()+5*60000)});
  res.cookie(PENDING,id,{httpOnly:true,secure,sameSite:'strict',maxAge:5*60000,path:'/'});
}
export function clearPending(res:Response,secure:boolean){
  res.clearCookie(PENDING,{httpOnly:true,secure,sameSite:'strict',path:'/'});
  res.clearCookie(LOGIN,{httpOnly:true,secure,sameSite:'strict',path:'/'});
}
async function challenge(req:Request,purpose:string,options:{challenge:string},binding:Record<string,any>={}){
  const db=await getDb();const id=random();const {origin,rpID}=rp(req);
  await db.collection('authChallenges').insertOne({_id:id as any,purpose,origin,rpID,challenge:options.challenge,expiresAt:new Date(Date.now()+5*60000),...binding});
  return id;
}
async function take(id:unknown,purpose:string,binding:Record<string,any>={}){
  if(typeof id!=='string'||!(/^[a-f0-9]{64}$/.test(id)))return null;
  const db=await getDb();
  // Read then atomically burn: the same challenge cannot be verified by two requests.
  const filter={_id:id as any,purpose,expiresAt:{$gt:new Date()},usedAt:{$exists:false},...binding};
  const row=await db.collection('authChallenges').findOne(filter);
  if(!row)return null;
  const claim=await db.collection('authChallenges').updateOne(filter,{$set:{usedAt:new Date()}});
  return claim.modifiedCount===1?row:null;
}
async function pending(req:Request){
  const id=req.cookies?.[PENDING];if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))return null;
  return (await getDb()).collection('authChallenges').findOne({_id:id as any,purpose:'mfa-pending',usedAt:{$exists:false},expiresAt:{$gt:new Date()}});
}
async function authOptions(req:Request,purpose:string,binding:Record<string,any>={},keys?:any[]){
  const opts=await generateAuthenticationOptions({rpID:rp(req).rpID,userVerification:'required',...(keys?{allowCredentials:keys.map(k=>({id:k._id,transports:k.transports||[]}))}:{})});
  return {options:opts,challengeId:await challenge(req,purpose,opts,binding)};
}
async function verifyAssertion(row:any,response:any,expectedUser?:string){
  if(!row||typeof response?.id!=='string'||response.id.length>2048)return null;
  const db=await getDb();const key=await db.collection('passkeys').findOne(credentialFilter(response.id));
  if(!key||key.revokedAt||key.rpID!==row.rpID||(expectedUser&&key.userId!==expectedUser))return null;
  const handle=response?.response?.userHandle;
  if((!expectedUser&&!handle)||(handle&&handle!==Buffer.from(key.userId).toString('base64url')))return null;
  const result=await verifyAuthenticationResponse({response,expectedChallenge:row.challenge,expectedOrigin:row.origin,expectedRPID:row.rpID,requireUserVerification:true,credential:{id:key._id as any,publicKey:new Uint8Array(Buffer.from(key.publicKey,'base64url')),counter:key.counter,transports:key.transports}});
  if(!result.verified||!result.authenticationInfo.userVerified)return null;
  const changed=await db.collection('passkeys').updateOne({_id:key._id,counter:key.counter,revokedAt:{$exists:false}},{$set:{counter:result.authenticationInfo.newCounter,lastUsedAt:new Date(),lastUseNonce:random()}});
  if(changed.matchedCount===0||changed.modifiedCount!==1)return null;
  return key;
}
const cleanUser=(u:any)=>({id:u._id.toString(),email:u.email,fullName:u.fullName,role:u.role||'USER',emailVerified:u.emailVerified===true,authProvider:u.authProvider});
export function registerPasskeyRoutes(app:Express,deps:Dependencies){
  const {requireAuth,issueSession,secureCookie}=deps;
  const fail=(res:Response,status=400,message='Passkey verification could not be completed.')=>res.status(status).json({success:false,error:message});
  const limited=async(req:Request,res:Response,bucket:string,uid?:string)=>await deps.rateLimit(req,res,'pk:'+bucket+':'+deps.clientIp(req),30,15*60000)&&(!uid||await deps.rateLimit(req,res,'pk:'+bucket+':user:'+uid,12,15*60000));
  app.get('/api/auth/passkeys',requireAuth,async(req:AuthReq,res)=>{
    try{const db=await getDb();const u=await db.collection('users').findOne({_id:userId(req.user.id) as any});const keys=await db.collection('passkeys').find({userId:req.user.id,revokedAt:{$exists:false}}).toArray();res.json({success:true,mfaEnabled:u?.mfaEnabled===true,canEnroll:fresh(req),passkeys:keys.map(k=>({id:k._id,label:k.label,createdAt:k.createdAt,lastUsedAt:k.lastUsedAt}))});}catch{fail(res,503,'Passkey settings unavailable.');}
  });
  app.post('/api/auth/passkeys/register/options',requireAuth,async(req:AuthReq,res)=>{
    try{if(!fresh(req))return fail(res,403,'Sign in again with a verified account before enrolling a passkey.');if(!await limited(req,res,'register',req.user.id))return fail(res,429,'Too many attempts.');
      const db=await getDb(),keys=await db.collection('passkeys').find({userId:req.user.id,revokedAt:{$exists:false}}).toArray();
      if(keys.length>=10)return fail(res,400,'Passkey limit reached.');
      const options=await generateRegistrationOptions({rpName:'Old Letters',rpID:rp(req).rpID,userID:new Uint8Array(Buffer.from(req.user.id)),userName:req.user.email,userDisplayName:req.user.fullName,attestationType:'none',authenticatorSelection:{residentKey:'required',userVerification:'required'},excludeCredentials:keys.map(k=>({id:k._id as any,transports:k.transports||[]}))});
      res.json({success:true,options,challengeId:await challenge(req,'register',options,{userId:req.user.id,sid:req.sessionId})});
    }catch{fail(res);}
  });
  app.post('/api/auth/passkeys/register/verify',requireAuth,async(req:AuthReq,res)=>{
    try{if(!fresh(req))return fail(res,403,'Fresh verified sign-in required.');if(!await limited(req,res,'register-verify',req.user.id))return fail(res,429,'Too many attempts.');
      const row=await take(req.body?.challengeId,'register',{userId:req.user.id,sid:req.sessionId});if(!row)return fail(res,403,'Registration challenge expired.');
      const result=await verifyRegistrationResponse({response:req.body.response,expectedChallenge:row.challenge,expectedOrigin:row.origin,expectedRPID:row.rpID,requireUserVerification:true});
      if(!result.verified||!result.registrationInfo)return fail(res);
      const {credential}=result.registrationInfo;
      await (await getDb()).collection('passkeys').insertOne({_id:credential.id as any,userId:req.user.id,rpID:row.rpID,publicKey:Buffer.from(credential.publicKey).toString('base64url'),counter:credential.counter,transports:credential.transports||[],label:'Passkey',createdAt:new Date()});
      res.json({success:true});
    }catch{fail(res);}
  });
  app.post('/api/auth/passkeys/login/options',async(req,res)=>{
    try{if(!await limited(req,res,'login'))return fail(res,429,'Too many attempts.');const payload=await authOptions(req,'login');res.cookie(LOGIN,payload.challengeId,{httpOnly:true,secure:secureCookie(req),sameSite:'strict',maxAge:5*60000,path:'/'});res.json({success:true,...payload});}catch{fail(res);}
  });
  app.post('/api/auth/passkeys/login/verify',async(req,res)=>{
    try{if(!await limited(req,res,'login-verify'))return fail(res,429,'Too many attempts.');if(req.cookies?.[LOGIN]!==req.body?.challengeId)return fail(res,403,'Challenge missing.');
      const row=await take(req.body.challengeId,'login');const key=await verifyAssertion(row,req.body.response);if(!key)return fail(res,401);
      const user=await (await getDb()).collection('users').findOne({_id:userId(key.userId) as any});if(!user||user.emailVerified!==true||['DELETED','SUSPENDED'].includes(user.status))return fail(res,401);
      if(user.mfaEnabled)return fail(res,403,'Two-step sign-in enabled. Sign in with password, Google or email code first.');
      if(!await issueSession(req,res,cleanUser(user),'passkey'))return fail(res,403,'Sign in with your first factor.');clearPending(res,secureCookie(req));res.json({success:true,user:cleanUser(user)});
    }catch{fail(res,401);}
  });
  app.post('/api/auth/mfa/cancel',async(req,res)=>{try{const p=await pending(req);if(p)await take(p._id,'mfa-pending',{userId:p.userId});clearPending(res,secureCookie(req));res.json({success:true});}catch{fail(res,503);}});
  app.get('/api/auth/mfa/status',async(req,res)=>{try{res.json({success:true,pending:Boolean(await pending(req))});}catch{fail(res,503);}});
  app.post('/api/auth/mfa/options',async(req,res)=>{
    try{const p=await pending(req);if(!p)return fail(res,401,'Sign in again to continue.');if(!await limited(req,res,'mfa',p.userId))return fail(res,429,'Too many attempts.');
      const keys=await (await getDb()).collection('passkeys').find({userId:p.userId,revokedAt:{$exists:false}}).toArray();
      if(!keys.length)return fail(res,403,'Use a recovery code.');
      res.json({success:true,...await authOptions(req,'mfa',{pendingId:p._id,userId:p.userId},keys)});
    }catch{fail(res);}
  });
  async function finishMfa(req:Request,res:Response,p:any){
    const db=await getDb();const claimed=await take(p._id,'mfa-pending',{userId:p.userId});if(!claimed)return fail(res,401,'Sign-in challenge expired.');
    const user=await db.collection('users').findOne({_id:userId(p.userId) as any});
    if(!['password','google','otp'].includes(p.method)||!user||!user.mfaEnabled||!user.emailVerified||['DELETED','SUSPENDED'].includes(user.status))return fail(res,401);
    await issueSession(req,res,cleanUser(user),p.method,true);clearPending(res,secureCookie(req));return res.json({success:true,user:cleanUser(user)});
  }
  app.post('/api/auth/mfa/verify',async(req,res)=>{
    try{const p=await pending(req);if(!p)return fail(res,401,'Sign in again.');if(!await limited(req,res,'mfa-verify',p.userId))return fail(res,429,'Too many attempts.');
      const row=await take(req.body?.challengeId,'mfa',{pendingId:p._id,userId:p.userId});
      if(!await verifyAssertion(row,req.body.response,p.userId))return fail(res,401);
      return await finishMfa(req,res,p);
    }catch{fail(res,401);}
  });
  app.post('/api/auth/mfa/recover',async(req,res)=>{
    try{const p=await pending(req);if(!p)return fail(res,401,'Sign in again.');if(!await limited(req,res,'mfa-recover',p.userId))return fail(res,429,'Too many attempts.');
      const hash=recoveryDigest(p.userId,String(req.body?.code||'').trim());if(!hash)return fail(res,401,'Invalid recovery code.');
      const db=await getDb();
      const changed=await db.collection('users').updateOne({_id:userId(p.userId) as any,mfaEnabled:true,mfaRecoveryHashes:hash},{$pull:{mfaRecoveryHashes:hash} as any});
      if(changed.modifiedCount!==1)return fail(res,401,'Invalid or used recovery code.');
      return await finishMfa(req,res,p);
    }catch{fail(res,401);}
  });
  // Enabling and disabling require a fresh verified first-factor session and a real passkey assertion.
  app.post('/api/auth/mfa/settings/options',requireAuth,async(req:AuthReq,res)=>{
    try{if(!fresh(req))return fail(res,403,'Sign in again before changing two-step authentication.');if(!await limited(req,res,'settings',req.user.id))return fail(res,429,'Too many attempts.');
      const mode=req.body?.mode;if(!['enable','disable','revoke'].includes(mode))return fail(res);const keys=await (await getDb()).collection('passkeys').find({userId:req.user.id,revokedAt:{$exists:false}}).toArray();if(!keys.length)return fail(res,400,'Enroll a passkey first.');
      const target=mode==='revoke'?keys.find(k=>k._id===req.body.id):undefined;if(mode==='revoke'&&!target)return fail(res,400,'Unknown passkey.');
      res.json({success:true,...await authOptions(req,'settings',{userId:req.user.id,sid:req.sessionId,mode,...(target?{target:target._id}:{})},keys)});
    }catch{fail(res);}
  });
  app.post('/api/auth/mfa/settings/verify',requireAuth,async(req:AuthReq,res)=>{
    try{if(!fresh(req))return fail(res,403,'Fresh verified sign-in required.');if(!await limited(req,res,'settings-verify',req.user.id))return fail(res,429,'Too many attempts.');
      const row=await take(req.body?.challengeId,'settings',{userId:req.user.id,sid:req.sessionId});if(!row||!await verifyAssertion(row,req.body.response,req.user.id))return fail(res,403);
      const db=await getDb();
      if(row.mode==='revoke'){const u=await db.collection('users').findOne({_id:userId(req.user.id) as any});if(!u||u.mfaEnabled)return fail(res,403,'Disable two-step sign-in before removing passkeys.');const result=await db.collection('passkeys').updateOne({_id:row.target,userId:req.user.id,revokedAt:{$exists:false}},{$set:{revokedAt:new Date()}});return result.modifiedCount===1?res.json({success:true}):fail(res,409,'Passkey already removed.');}
      const enabling=row.mode==='enable';
      const recovery=enabling?generateRecoveryCodes(req.user.id):undefined;
      // Current session has just proved possession; every other pre-MFA session is invalidated by the auth middleware.
      if(enabling)await db.collection('userSessions').updateOne({sid:req.sessionId,userId:req.user.id},{$set:{mfaVerified:true}});
      const changed=await db.collection('users').updateOne({_id:userId(req.user.id) as any, ...(enabling?{mfaEnabled:{$ne:true}}:{mfaEnabled:true})},{$set:{mfaEnabled:enabling,mfaRecoveryHashes:recovery?.digests||[],updatedAt:new Date()}});
      if(changed.modifiedCount!==1)return fail(res,409,'Security settings already changed. Reload.');
      await db.collection('userSessions').updateMany({userId:req.user.id,sid:{$ne:req.sessionId},revoked:{$ne:true}},{$set:{revoked:true,revokedAt:new Date()}});
      res.json({success:true,mfaEnabled:enabling,recoveryCodes:recovery?.codes});
    }catch{fail(res);}
  });
}
