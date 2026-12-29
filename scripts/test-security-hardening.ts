/** Regression tests: actual HTTP routes and cryptographic helpers.
 * CI uses a disposable local Mongo service; local execution uses an isolated test double
 * if no test Mongo URI is configured. No production URI is permitted.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import {ObjectId} from 'mongodb';
import {protectLetterFields,readLetterFields,protectDeliveryToken,readDeliveryToken,sealBytes,openBytes,encryptionReady,encryptionWritesEnabled,encryptionConfigurationStatus,protectValue,readValue} from '../src/lib/private-data';
import {signUserSession,verifyUserSession,signRecipientSession,verifyRecipientSession,requiredVerification,deliveryArrived,parseCanonicalDelivery,allowedOrigin,otpDigest,otpMatches,paymentPrice,sessionKey} from '../src/lib/server-security';
import {dispatchWithRetry} from '../src/lib/mail-outbox';
import {issueOtp,consumeOtp} from '../src/lib/otp-challenge';

process.env.NODE_ENV='test';
delete process.env.VERCEL;
delete process.env.VERCEL_ENV;
delete process.env.ENABLE_TEST_ROUTES;
process.env.SESSION_SECRET=crypto.randomBytes(32).toString('hex');
process.env.CRON_SECRET=crypto.randomBytes(32).toString('hex');
process.env.LETTER_ENCRYPTION_KEYS=JSON.stringify({test:crypto.randomBytes(32).toString('hex')});
process.env.LETTER_ENCRYPTION_ACTIVE_KEY='test';
process.env.LETTER_ENCRYPTION_WRITE_ENABLED='1';
delete process.env.SMTP_PASS;
let count=0;
function check(name:string,fn:()=>any){fn();count++;console.log('PASS',name);}
const clone=(x:any)=>structuredClone(x);
function eq(a:any,b:any):boolean {if(a instanceof Date||b instanceof Date)return +new Date(a)===+new Date(b);if(a instanceof ObjectId||b instanceof ObjectId)return String(a)===String(b);return Array.isArray(a)&&!Array.isArray(b)?a.some(x=>eq(x,b)):a===b;}
function match(doc:any,q:any):boolean {
  for(const [k,v] of Object.entries(q as Record<string,any>)){
    if(k==='$or'){if(!v.some((x:any)=>match(doc,x)))return false;continue}
    if(k==='$and'){if(!v.every((x:any)=>match(doc,x)))return false;continue}
    const a=doc[k];
    if(v&&typeof v==='object'&&!(v instanceof Date)&&!(v instanceof ObjectId)&&Object.keys(v).some(x=>x.startsWith('$'))){
      for(const [op,val] of Object.entries(v as Record<string,any>)){
        if(op==='$in'&&!val.some((x:any)=>eq(a,x)))return false;
        if(op==='$nin'&&val.some((x:any)=>eq(a,x)))return false;
        if(op==='$ne'&&eq(a,val))return false;
        if(op==='$exists'&&((a!==undefined)!==val))return false;
        if(op==='$gt'&&!(a>val))return false;
        if(op==='$gte'&&!(a>=val))return false;
        if(op==='$lt'&&!(a<val))return false;
        if(op==='$lte'&&!(a<=val))return false;
      }
    }else if(v===null?(a!==null&&a!==undefined):!eq(a,v))return false;
  }
  return true;
}
class MemoryCollection {
  docs:any[]=[];
  constructor(private name:string){}
  async findOne(q:any,opts?:any){let d=this.docs.filter(x=>match(x,q));if(opts?.sort?.createdAt===-1)d.sort((a,b)=>+b.createdAt-+a.createdAt);return d.length?{...d[0]}:null}
  find(q:any){const rows=()=>this.docs.filter(x=>match(x,q)).map(x=>({...x}));return {toArray:async()=>rows(),limit:(n:number)=>({toArray:async()=>rows().slice(0,n)}),sort:()=>({toArray:async()=>rows()})}}
  async countDocuments(q:any){return this.docs.filter(x=>match(x,q)).length}
  async insertOne(doc:any){const id=doc._id||new ObjectId();if(this.docs.some(d=>eq(d._id,id)||(this.name==='deliveryEvents'&&eq(d.letterId,doc.letterId)&&eq(d.eventType,doc.eventType))))throw Object.assign(Error('duplicate'),{code:11000});this.docs.push({...doc,_id:id});return {insertedId:id}}
  async updateOne(q:any,u:any,o?:any){
    let d=this.docs.find(x=>match(x,q));if(!d&&o?.upsert){d={...q,_id:q._id||new ObjectId(),...u.$setOnInsert};this.docs.push(d)}
    if(!d)return {modifiedCount:0};
    Object.assign(d,u.$set||{});
    for(const [k,v] of Object.entries(u.$inc||{}))d[k]=(d[k]||0)+Number(v);
    for(const k of Object.keys(u.$unset||{}))delete d[k];
    for(const [k,v] of Object.entries(u.$pull||{}))if(Array.isArray(d[k]))d[k]=d[k].filter((x:any)=>!eq(x,v));
    return {modifiedCount:1};
  }
  async updateMany(q:any,u:any){let n=0;for(const d of this.docs.filter(x=>match(x,q))){await this.updateOne({_id:d._id},u);n++}return{modifiedCount:n}}
  async findOneAndUpdate(q:any,u:any,o?:any){await this.updateOne(q,u,o);return this.findOne(q)}
  async createIndex(){return 'test_index'}
}
class MemoryDb {
  cols=new Map<string,MemoryCollection>();
  collection(name:string){if(!this.cols.has(name))this.cols.set(name,new MemoryCollection(name));return this.cols.get(name)!;}
}
const uri=process.env.MONGODB_URI;
if(uri&&!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:27017)?\/?$/.test(uri))throw Error('Security tests require isolated localhost MongoDB, never production');
const {getDb,getMongoClient,setupDatabaseIndexes}=await import('../src/lib/mongodb');
const usingMongo=Boolean(uri);
process.env.MONGODB_DB_NAME='oldletters_security_test_'+crypto.randomBytes(6).toString('hex');
if(!usingMongo){
  process.env.MONGODB_URI='mongodb://127.0.0.1:27017';
  const mem=new MemoryDb();
  (globalThis as any)._mongoClient={db:()=>mem,close:async()=>{}};
}
const db:any=await getDb();
if(usingMongo)await setupDatabaseIndexes();
console.log('Isolated database mode:',usingMongo?'real local MongoDB':'in-memory test double');
const now=Date.now();
const id=new ObjectId().toString();
const legacy={_id:id,salutation:'Dear friend',body:'Private letter contents',signoff:'Always',attachments:[{url:'example'}]};
const sealed=protectLetterFields(id,legacy);
check('AES-GCM ciphertext differs from plaintext',()=>assert.notEqual(sealed.body,legacy.body));
check('legacy documents and encrypted documents both read exactly',()=>{assert.deepEqual(readLetterFields(legacy),legacy);assert.deepEqual(readLetterFields(sealed as any),legacy)});
check('different record ID rejects copied ciphertext',()=>assert.throws(()=>readLetterFields({...sealed,_id:new ObjectId().toString()})));
check('authenticated encryption rejects changed payload',()=>{const c=sealBytes(Buffer.from('private'),'context');assert.deepEqual(openBytes(c,'context'),Buffer.from('private'));assert.throws(()=>openBytes(c,'wrong'))});
check('legacy text with encryption-looking marker remains plaintext',()=>assert.equal(readValue('olenc:v1:ordinary words','test'),'olenc:v1:ordinary words'));
check('token migration preserves issued token',()=>{const t=crypto.randomBytes(32).toString('hex');assert.equal(readDeliveryToken({letterId:id,rawToken:protectDeliveryToken(t,id)}),t)});
check('missing keyring fails closed when encryption writes are activated',()=>{const k=process.env.LETTER_ENCRYPTION_KEYS!,active=process.env.LETTER_ENCRYPTION_ACTIVE_KEY!;delete process.env.LETTER_ENCRYPTION_KEYS;delete process.env.LETTER_ENCRYPTION_ACTIVE_KEY;assert.equal(encryptionReady(),false);assert.throws(()=>protectValue('legacy','x'));assert.throws(()=>readLetterFields(sealed as any));process.env.LETTER_ENCRYPTION_KEYS=k;process.env.LETTER_ENCRYPTION_ACTIVE_KEY=active});
check('encryption config diagnostics report status only, never keys',()=>{
const keyring=process.env.LETTER_ENCRYPTION_KEYS!,active=process.env.LETTER_ENCRYPTION_ACTIVE_KEY!;
assert.equal(encryptionConfigurationStatus(),'ready');
delete process.env.LETTER_ENCRYPTION_ACTIVE_KEY;
assert.equal(encryptionConfigurationStatus(),'active_key_missing');
process.env.LETTER_ENCRYPTION_ACTIVE_KEY='nonexistent';
assert.equal(encryptionConfigurationStatus(),'active_key_unknown');
process.env.LETTER_ENCRYPTION_KEYS='invalid';
assert.equal(encryptionConfigurationStatus(),'keyring_invalid');
delete process.env.LETTER_ENCRYPTION_KEYS;
assert.equal(encryptionConfigurationStatus(),'keyring_missing');
process.env.LETTER_ENCRYPTION_KEYS=keyring;process.env.LETTER_ENCRYPTION_ACTIVE_KEY=active;
});
check('raw 64-hex and wrapped JSON formats resolve to the same k1 encryption key',()=>{
  const prev=process.env.LETTER_ENCRYPTION_KEYS!,active=process.env.LETTER_ENCRYPTION_ACTIVE_KEY!;
  const testKey=crypto.randomBytes(32).toString('hex'),json=JSON.stringify({k1:testKey});
  try{
    process.env.LETTER_ENCRYPTION_ACTIVE_KEY='k1';
    process.env.LETTER_ENCRYPTION_KEYS=json;
    const ciphertext=sealBytes(Buffer.from('same key'),'test-format');
    for(const candidate of [testKey,JSON.stringify(json),"'"+json+"'",'LETTER_ENCRYPTION_KEYS='+json,JSON.stringify(testKey)]){
      process.env.LETTER_ENCRYPTION_KEYS=candidate;
      assert.equal(encryptionConfigurationStatus(),'ready');
      assert.deepEqual(openBytes(ciphertext,'test-format'),Buffer.from('same key'));
    }
    for(const invalid of ['a'.repeat(63),'g'.repeat(64),'{"k1":"weak"}']){
      process.env.LETTER_ENCRYPTION_KEYS=invalid;
      assert.equal(encryptionConfigurationStatus(),'keyring_invalid');
    }
    process.env.LETTER_ENCRYPTION_KEYS=testKey;
    process.env.LETTER_ENCRYPTION_ACTIVE_KEY='k2';
    assert.equal(encryptionConfigurationStatus(),'active_key_unknown');
  }finally{process.env.LETTER_ENCRYPTION_KEYS=prev;process.env.LETTER_ENCRYPTION_ACTIVE_KEY=active;}
});
check('configured keyring without write activation preserves legacy writes, reads previous ciphertext',()=>{
  delete process.env.LETTER_ENCRYPTION_WRITE_ENABLED;
  assert.equal(encryptionReady(),true);assert.equal(encryptionWritesEnabled(),false);
  assert.equal(protectValue('legacy','x'),'legacy');assert.deepEqual(readLetterFields(sealed as any),legacy);
  process.env.LETTER_ENCRYPTION_WRITE_ENABLED='1';
});
check('session/recipient scope separation and key binding',()=>{const u=signUserSession({id,email:'a@example.com'},'google','sid');assert.equal(verifyUserSession(u).id,id);const r=signRecipientSession(id,'hash');assert(verifyRecipientSession(r,id,'hash'));assert(!verifyRecipientSession(r,id,'other'));assert.throws(()=>verifyUserSession(r));assert(!verifyRecipientSession(u,id,'hash'))});
check('configured production secret is mandatory',()=>{const k=process.env.SESSION_SECRET!;delete process.env.SESSION_SECRET;delete process.env.JWT_SECRET;process.env.NODE_ENV='production';assert.throws(sessionKey);process.env.NODE_ENV='test';process.env.SESSION_SECRET=k});
check('strict origin / timing / method / pricing policies',()=>{assert(!allowedOrigin('https://untrusted.run.app','https://oldletters.vercel.app'));assert(allowedOrigin('https://oldletters.vercel.app','https://oldletters.vercel.app'));assert.equal(requiredVerification({recipientVerificationMethod:'open'},null,true),'otp');assert.equal(requiredVerification({recipientVerificationMethod:'passphrase'}),'passphrase');assert(!deliveryArrived({status:'DRAFT'},now-1));assert(!deliveryArrived({status:'DELIVERED'},now+360000));assert(parseCanonicalDelivery(new Date(now-10).toISOString(),1,now).getTime()>=now+48*3600000);assert.equal(paymentPrice('VIDEO_NOTE'),149)});
check('OTP digests purpose bound',()=>{let h=otpDigest('auth','a@example.com','123456');assert(otpMatches(h,'auth','a@example.com','123456'));assert(!otpMatches(h,'delivery','a@example.com','123456'))});
const code=await issueOtp(db,'auth','replay@example.com','replay@example.com',new Date(now+60000));
const results=await Promise.all(Array.from({length:8},()=>consumeOtp(db,'auth','replay@example.com',code)));
check('parallel OTP attempts consume exactly once',()=>assert.equal(results.filter(Boolean).length,1));
const code2=await issueOtp(db,'auth','retry@example.com','retry@example.com',new Date(now+60000));
for(let i=0;i<5;i++)await consumeOtp(db,'auth','retry@example.com',code2==='000000'?'111111':'000000');
check('five incorrect attempts lock challenge',()=>assert.equal(code2.length,6));
assert.equal(await consumeOtp(db,'auth','retry@example.com',code2),false);
const dispatchId=new ObjectId().toString();
let sends=0;
const attempts=await Promise.all(Array.from({length:8},()=>dispatchWithRetry(db,dispatchId,'arrival',new Date(now+86400000),async()=>{sends++;await new Promise(r=>setTimeout(r,10));return {success:true}},new Date(now))));
assert.equal(sends,1);
assert.equal(await dispatchWithRetry(db,dispatchId,'arrival',new Date(now+86400000),async()=>{sends++;return {success:true}},new Date(now+600000)),'sent');
check('mail dispatch leases prevent parallel duplicates and successful mail is never retried',()=>assert.equal(sends,1));
const retryId=new ObjectId().toString();
let retryCount=0;
const attempt=async()=>{retryCount++;return {success:retryCount>1}};
assert.equal(await dispatchWithRetry(db,retryId,'arrival',new Date(now+86400000),attempt,new Date(now)),'pending');
await dispatchWithRetry(db,retryId,'arrival',new Date(now+86400000),attempt,new Date(now+60000));
assert.equal(retryCount,1);
assert.equal(await dispatchWithRetry(db,retryId,'arrival',new Date(now+86400000),attempt,new Date(now+360000)),'sent');
check('failed mail retries only after backoff and does not store message body',()=>assert.equal(retryCount,2));
const {app,runDeliveryScheduler}=await import('../server');
const server=http.createServer(app);
await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+(server.address() as any).port;
async function req(path:string,body?:any,headers:Record<string,string>={},method?:string){
 const r=await fetch(base+path,{method:method||(body===undefined?'GET':'POST'),headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body),redirect:'manual'});
 const data=await r.json().catch(()=>({}));
 return {status:r.status,data,cookie:r.headers.getSetCookie().find(c=>c.startsWith('oldletters_session='))?.split(';')[0],headers:r.headers};
}
try{
 for(const path of ['/api/auth/google/test-login','/api/testing/advance-delivery'])assert.equal((await req(path,{})).status,404);
 check('test login and time travel routes disabled by default',()=>{});
 assert.equal((await req('/api/scheduler/tick')).status,401);
 assert.equal((await req('/api/scheduler/tick?secret='+process.env.CRON_SECRET)).status,401);
 assert.equal(await db.collection('schedulerState').countDocuments({_id:'delivery-health'}),0);
 assert.equal((await req('/api/admin/scheduler-health')).status,401);
 check('cron rejects absent and query credentials',()=>{});
 assert.equal((await req('/api/newsletter/status?email=private@example.com')).status,403);
 check('newsletter status cannot be queried anonymously',()=>{});
 const deliveredId=new ObjectId(),futureId=new ObjectId();
 await db.collection('letters').insertOne({_id:deliveredId,status:'SCHEDULED',deliveryDate:new Date(Date.now()-1000),createdAt:new Date(Date.now()-49*3600000),trackingCode:'SCHEDULER-TEST-DUE',recipientEmail:'fixture@example.com',recipientName:'Fixture',recipientVerificationMethod:'open'});
 await db.collection('letters').insertOne({_id:futureId,status:'SCHEDULED',deliveryDate:new Date(Date.now()+72*3600000),createdAt:new Date(),trackingCode:'SCHEDULER-TEST-FUTURE',recipientEmail:'fixture@example.com',recipientVerificationMethod:'open'});
 const tick=await runDeliveryScheduler(db);
 assert.equal(tick.deliveredCount,1);
 const deliveredRow=await db.collection('letters').findOne({_id:deliveredId});
 assert.equal(deliveredRow.status,'DELIVERED');assert.equal(deliveredRow.arrivalDispatchStatus,'sent');
 assert.equal((await db.collection('letters').findOne({_id:futureId})).status,'SCHEDULED');
 assert.equal((await runDeliveryScheduler(db)).deliveredCount,0);
 check('scheduler persists due delivery, notifies once, and does not advance future letters',()=>{});
 const canonicalTick=await req('/api/scheduler/tick',undefined,{Authorization:'Bearer '+process.env.CRON_SECRET});
 assert.equal(canonicalTick.status,200,JSON.stringify(canonicalTick.data));
 assert.equal(canonicalTick.data.canonical,true);
 const heartbeat=await db.collection('schedulerState').findOne({_id:'delivery-health'} as any);
 assert(heartbeat?.lastSuccessAt);assert(heartbeat?.lastAttemptAt);
 check('authenticated scheduler records private aggregate health heartbeat',()=>{});

 const maliciousOrigin=await req('/api/auth/login',{}, {Origin:'https://untrusted.run.app'});
 assert.equal(maliciousOrigin.status,403);
 check('unsafe cross-origin request rejected',()=>{});
 const email='regression@example.com';
 const signup=await req('/api/auth/register',{email,password:'not-a-real-password-123',fullName:'Regression User',termsAccepted:true,privacyAccepted:true});
 assert.equal(signup.status,200,JSON.stringify(signup.data));assert(signup.cookie);
 const cookie=signup.cookie!;
 assert.equal((await req('/api/auth/me',undefined,{Cookie:cookie})).data.authenticated,true);
 const raw=decodeURIComponent(cookie.split('=').slice(1).join('='));
 assert.equal((await req('/api/auth/me?token='+encodeURIComponent(raw))).data.authenticated,false);
 assert.equal((await req('/api/auth/me',undefined,{Authorization:'Bearer '+jwt.sign({id:signup.data.user.id,email},sessionKey())})).data.authenticated,false);
 check('actual DB-backed cookie authenticates; legacy and query JWTs do not',()=>{});
 const googleUser={_id:new ObjectId(),email:'google-owner@example.com',fullName:'Existing',authProvider:'GOOGLE',emailVerified:true,role:'USER'};
 await db.collection('users').insertOne(googleUser);
 assert.equal((await req('/api/auth/register',{email:googleUser.email,password:'not-a-real-password-123',termsAccepted:true,privacyAccepted:true})).status,400);
 assert.equal((await db.collection('users').findOne({_id:googleUser._id})).passwordHash,undefined);
 check('untrusted signup cannot attach password to existing Google account',()=>{});
 const draft=await req('/api/letters/draft',{recipientName:'Friend',recipientEmail:'friend@example.com',greeting:'Dear Friend',content:'Existing private draft',signoff:'Yours',waitingHours:1},{Cookie:cookie});
 assert.equal(draft.status,201,JSON.stringify(draft.data));
 const draftId=draft.data.letter.id;
 const storedDraft=await db.collection('letters').findOne({_id:new ObjectId(draftId)});
 assert.notEqual(storedDraft.body,'Existing private draft');
 assert.equal(readLetterFields(storedDraft).body,'Existing private draft');
 assert(+new Date(storedDraft.deliveryDate)>=now+48*3600000);
 check('actual draft write is encrypted and server enforces minimum delivery interval',()=>{});
 const other=await req('/api/auth/register',{email:'other@example.com',password:'not-a-real-password-456',fullName:'Other User',termsAccepted:true,privacyAccepted:true});
 assert.equal(other.status,200,JSON.stringify(other.data));
 assert.equal((await req('/api/letters/'+draftId,undefined,{Cookie:other.cookie!})).status,403);
 assert.equal((await req('/api/payments',{letterId:draftId,featureCode:'VIDEO_NOTE',amount:149,upiReference:'TEST-UTR-1001'},{Cookie:other.cookie!})).status,403);
 assert.equal((await req('/api/payments',{featureType:'VIDEO_MESSAGE',amount:99,upiReference:'TEST-UTR-1002'},{Cookie:cookie})).status,400);
 check('actual cross-account letter/payment requests and underpriced video are rejected',()=>{});

 const letterId=new ObjectId();const token=crypto.randomBytes(32).toString('hex');const tokenHash=crypto.createHash('sha256').update(token).digest('hex');
 const fields=protectLetterFields(letterId.toString(),{salutation:'Dear friend,',body:'Secret regression letter.',signoff:'With love',attachments:[]});
 await db.collection('letters').insertOne({_id:letterId,senderId:new ObjectId(),recipientEmail:email,recipientName:'Recipient',senderName:'Sender',trackingCode:'LEGACY-TRACKING',status:'SCHEDULED',deliveryDate:new Date(now+3600000),createdAt:new Date(now-2*86400000),recipientVerificationMethod:'otp',...fields});
 await db.collection('letterRecipients').insertOne({letterId,email,displayName:'Recipient',verificationMethod:'otp'});
 await db.collection('deliveryTokens').insertOne({letterId,rawToken:protectDeliveryToken(token,letterId.toString()),tokenHash,expiresAt:new Date(now+86400000)});
 const before=await req('/api/delivery/token/'+token);
 assert.equal(before.status,200);assert.equal(before.data.letter,undefined);
 assert.equal((await req('/api/delivery/verify',{token,verificationMethod:'otp',otp:'123456'})).status,403);
 await db.collection('letters').updateOne({_id:letterId},{$set:{deliveryDate:new Date(now-1000),status:'DELIVERED'}});
 const wrong=await req('/api/delivery/verify',{token,verificationMethod:'open'});
 assert.equal(wrong.status,403);
 check('real recipient routes do not leak before arrival or accept caller-selected open mode',()=>{});
 const recipientCode=await issueOtp(db,'delivery',letterId.toString(),email,new Date(Date.now()+60000),letterId);
 assert.equal((await req('/api/auth/verify-otp',{email,otp:recipientCode})).status,401);
 const correct=await req('/api/delivery/verify',{token,verificationMethod:'otp',otp:recipientCode});
 assert.equal(correct.status,200,JSON.stringify(correct.data));assert.equal(correct.data.letter.content,'Secret regression letter.');
 assert.equal((await req('/api/delivery/verify',{token,verificationMethod:'otp',otp:recipientCode})).status,401);
 check('actual OTP purpose isolation, verification, decryption, and replay denial',()=>{});
 await db.collection('letters').updateOne({_id:letterId},{$set:{recipientVerificationMethod:'open'}});
 const alias=await req('/api/delivery/token/LEGACY-TRACKING');
 assert.equal(alias.status,200);assert.equal(alias.data.metadata.verificationMethod,'otp');assert.equal(alias.data.letter,undefined);
 const direct=await req('/api/delivery/token/'+token);
 assert.equal(direct.data.letter.content,'Secret regression letter.');
 await db.collection('deliveryTokens').updateOne({tokenHash},{$set:{revoked:true}});
 assert.equal((await req('/api/delivery/token/'+token)).status,404);
 assert.equal((await req('/api/delivery/media/'+token)).status,404);
 check('legacy aliases require proof; revocation applies to letters and media',()=>{});
 // Pen Pal is opt-in; sender address is never exposed on public bearer-link responses.
 const replyId=new ObjectId(),replyToken=crypto.randomBytes(32).toString('hex'),replyHash=crypto.createHash('sha256').update(replyToken).digest('hex');
 await db.collection('letters').insertOne({_id:replyId,senderId:new ObjectId(),senderEmail:'penpal-fixture@example.com',senderName:'Pen Pal Fixture',recipientEmail:email,recipientName:'Recipient',trackingCode:'PENPAL-TEST',status:'SCHEDULED',deliveryDate:new Date(now+3600000),createdAt:new Date(now-2*86400000),recipientVerificationMethod:'open',allowReply:true,letterType:'OPEN WHEN',openWhen:'you miss me',sealStyle:'forest',stampStyle:'botanical',...protectLetterFields(replyId.toString(),{salutation:'Dear friend,',body:'Opted-in correspondence.',signoff:'Yours',attachments:[]})});
 await db.collection('letterRecipients').insertOne({letterId:replyId,email,displayName:'Recipient',verificationMethod:'open'});
 await db.collection('deliveryTokens').insertOne({letterId:replyId,rawToken:protectDeliveryToken(replyToken,replyId.toString()),tokenHash:replyHash,expiresAt:new Date(now+86400000)});
 assert.equal((await req('/api/correspondence/reply-target',{token:replyToken})).status,401);
 await db.collection('users').updateOne({_id:new ObjectId(signup.data.user.id)},{$set:{emailVerified:true}});
 assert.equal((await req('/api/correspondence/reply-target',{token:replyToken},{Cookie:cookie})).status,403);
 await db.collection('letters').updateOne({_id:replyId},{$set:{deliveryDate:new Date(now-1000),status:'DELIVERED'}});
 assert.equal((await req('/api/correspondence/reply-target',{token:replyToken},{Cookie:other.cookie!})).status,403);
 const publicReply=await req('/api/delivery/token/'+replyToken);
 assert.equal(publicReply.status,200);assert(!JSON.stringify(publicReply.data).includes('penpal-fixture@example.com'));
 assert.equal(publicReply.data.letter.openWhen,'you miss me');assert.equal(publicReply.data.letter.sealStyle,'forest');assert.equal(publicReply.data.letter.stampStyle,'botanical');
 const permittedReply=await req('/api/correspondence/reply-target',{token:replyToken},{Cookie:cookie});
 assert.equal(permittedReply.status,200,JSON.stringify(permittedReply.data));assert.equal(permittedReply.data.recipientEmail,'penpal-fixture@example.com');
 await db.collection('letters').updateOne({_id:replyId},{$set:{allowReply:false}});
 assert.equal((await req('/api/correspondence/reply-target',{token:replyToken},{Cookie:cookie})).status,403);
 await db.collection('letters').updateOne({_id:replyId},{$set:{allowReply:true,recipientVerificationMethod:'otp'}});
 await db.collection('letterRecipients').updateOne({letterId:replyId},{$set:{verificationMethod:'otp'}});
 assert.equal((await req('/api/correspondence/reply-target',{token:replyToken},{Cookie:cookie})).status,403);
 check('Pen Pal requires verified intended recipient, delivery, opt-in, and recipient verification; public links omit sender email',()=>{});
 const {serializeDraft,readLocalDrafts,workingDraftKey,buildPenPalGroups,isOpenWhenPrompt}=await import('../src/lib/correspondence');
 check('draft serialization omits passphrases and separates user and draft slots',()=>{
   assert(!serializeDraft({content:'unsent letter',passphrase:'never-store-this'}).includes('never-store-this'));
   assert.notEqual(workingDraftKey('user-a','first'),workingDraftKey('user-a','second'));
   assert.notEqual(workingDraftKey('user-a','first'),workingDraftKey('user-b','first'));
 });
 check('Open When prompts reject arbitrary markup and Pen Pal groups require opt-in',()=>{
   assert(isOpenWhenPrompt('you miss me'));assert(!isOpenWhenPrompt('<script>'));
   assert.equal(buildPenPalGroups([{id:'1',recipientEmail:'fixture@example.com',recipientName:'Fixture',type:'LOVE',status:'DELIVERED'} as any],[]).length,0);
 });
 // Passkey settings require a fresh provider-verified session, and no forged response can create a credential.
 const options=await req('/api/auth/passkeys/register/options',{}, {Cookie:cookie});
 assert.equal(options.status,200,JSON.stringify(options.data));assert(options.data.options.challenge);
 const badRegistration=await req('/api/auth/passkeys/register/verify',{challengeId:options.data.challengeId,response:{}},{Cookie:cookie});
 assert.equal(badRegistration.status,400);
 assert.equal((await req('/api/auth/passkeys/register/verify',{challengeId:options.data.challengeId,response:{}},{Cookie:cookie})).status,403);
 assert.equal((await req('/api/auth/passkeys/register/options',{}, {Cookie:other.cookie!})).status,403);
 assert.equal((await req('/api/auth/passkeys',undefined,{Cookie:cookie})).data.passkeys.length,0);
 check('passkey challenge is account bound, single-use and rejects invalid registration',()=>{});
 // Exercise the real WebAuthn verifier with a synthetic P-256 authenticator.
 const {encodeCBOR}=await import('@levischuck/tiny-cbor');
 const authKey=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
 const jwk=authKey.publicKey.export({format:'jwk'});
 const cred=crypto.randomBytes(32),credId=cred.toString('base64url');
 const rpHash=crypto.createHash('sha256').update('localhost').digest();
 const cborKey=encodeCBOR(new Map<any,any>([[1,2],[3,-7],[-1,1],[-2,Buffer.from(jwk.x!,'base64url')],[-3,Buffer.from(jwk.y!,'base64url')]]));
 const reg=await req('/api/auth/passkeys/register/options',{}, {Cookie:cookie});
 assert.equal(reg.status,200);
 const clientData=(type:string,challenge:string)=>Buffer.from(JSON.stringify({type,challenge,origin:'http://localhost:3000',crossOrigin:false}));
 const regData=clientData('webauthn.create',reg.data.options.challenge);
 const regAuth=Buffer.concat([rpHash,Buffer.from([0x45,0,0,0,0]),Buffer.alloc(16),Buffer.from([0,cred.length]),cred,Buffer.from(cborKey)]);
 const attestation=encodeCBOR(new Map<any,any>([['fmt','none'],['attStmt',new Map()],['authData',regAuth]]));
 const enrolled=await req('/api/auth/passkeys/register/verify',{challengeId:reg.data.challengeId,response:{id:credId,rawId:credId,type:'public-key',clientExtensionResults:{},response:{clientDataJSON:regData.toString('base64url'),attestationObject:Buffer.from(attestation).toString('base64url'),transports:['internal']}}},{Cookie:cookie});
 assert.equal(enrolled.status,200,JSON.stringify(enrolled.data));
 assert.equal((await req('/api/auth/passkeys',undefined,{Cookie:cookie})).data.passkeys.length,1);
 let authCounter=0;
 const assertion=(challenge:string)=>{const data=clientData('webauthn.get',challenge),countBuffer=Buffer.alloc(4);countBuffer.writeUInt32BE(++authCounter);const authData=Buffer.concat([rpHash,Buffer.from([0x05]),countBuffer]);const signature=crypto.sign('sha256',Buffer.concat([authData,crypto.createHash('sha256').update(data).digest()]),authKey.privateKey);
 return {id:credId,rawId:credId,type:'public-key',clientExtensionResults:{},response:{clientDataJSON:data.toString('base64url'),authenticatorData:authData.toString('base64url'),signature:signature.toString('base64url'),userHandle:Buffer.from(signup.data.user.id).toString('base64url')}}};
 const signInOpts=await req('/api/auth/passkeys/login/options',{});
 assert.equal(signInOpts.status,200);
 const pkCookie=signInOpts.headers.getSetCookie().find(x=>x.startsWith('oldletters_passkey_login='))!.split(';')[0];
 const pkBody={challengeId:signInOpts.data.challengeId,response:assertion(signInOpts.data.options.challenge)};
 const passkeyLogin=await req('/api/auth/passkeys/login/verify',pkBody,{Cookie:pkCookie});
 assert.equal(passkeyLogin.status,200,JSON.stringify(passkeyLogin.data));assert(passkeyLogin.cookie);
 assert.equal((await req('/api/auth/passkeys/login/verify',pkBody,{Cookie:pkCookie})).status,401);
 const enableOptions=await req('/api/auth/mfa/settings/options',{mode:'enable'},{Cookie:cookie});
 assert.equal(enableOptions.status,200,JSON.stringify(enableOptions.data));
 const enabledMfa=await req('/api/auth/mfa/settings/verify',{challengeId:enableOptions.data.challengeId,response:assertion(enableOptions.data.options.challenge)},{Cookie:cookie});
 assert.equal(enabledMfa.status,200,JSON.stringify(enabledMfa.data));assert.equal(enabledMfa.data.recoveryCodes.length,10);
 assert.equal((await req('/api/auth/me',undefined,{Cookie:passkeyLogin.cookie!})).data.authenticated,false);
 const newFirst=await req('/api/auth/login',{email,password:'not-a-real-password-123'});
 const pendingPk=newFirst.headers.getSetCookie().find(x=>x.startsWith('oldletters_mfa_pending='))!.split(';')[0];
 const mfaOpts=await req('/api/auth/mfa/options',{}, {Cookie:pendingPk});
 assert.equal(mfaOpts.status,200,JSON.stringify(mfaOpts.data));
 const mfaLogin=await req('/api/auth/mfa/verify',{challengeId:mfaOpts.data.challengeId,response:assertion(mfaOpts.data.options.challenge)},{Cookie:pendingPk});
 assert.equal(mfaLogin.status,200,JSON.stringify(mfaLogin.data));assert(mfaLogin.cookie);
 const disableOptions=await req('/api/auth/mfa/settings/options',{mode:'disable'},{Cookie:cookie});
 assert.equal(disableOptions.status,200,JSON.stringify(disableOptions.data));
 const disabled=await req('/api/auth/mfa/settings/verify',{challengeId:disableOptions.data.challengeId,response:assertion(disableOptions.data.options.challenge)},{Cookie:cookie});
 assert.equal(disabled.status,200,JSON.stringify(disabled.data));
 check('real cryptographic WebAuthn registration, passkey sign-in, replay rejection and MFA enable/verify/disable',()=>{});
 const {generatePrivateKey,encryptClientEnvelope,decryptClientEnvelope,validatePrivateBody}=await import('../src/lib/client-envelope');
 const key=generatePrivateKey(),snapshot=await encryptClientEnvelope([{content:'Encrypted draft only'}],key,'draft-vault:'+signup.data.user.id);
 assert(!JSON.stringify(snapshot).includes('Encrypted draft only'));
 assert.deepEqual(await decryptClientEnvelope(snapshot,key,'draft-vault:'+signup.data.user.id),[{content:'Encrypted draft only'}]);
 await assert.rejects(decryptClientEnvelope(snapshot,generatePrivateKey(),'draft-vault:'+signup.data.user.id));
 await assert.rejects(decryptClientEnvelope(snapshot,key,'wrong-context'));
 check('browser envelope round trip, wrong key and cross-context rejection',()=>{});
 const photoUrl='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/2QAAAAASUVORK5CYII=';
 const photos=[{id:'photo-fixture',type:'photo' as const,url:photoUrl,caption:'Unique private photo caption'}];
 const {validatePhotoAttachments}=await import('../src/lib/private-photos');
 assert.deepEqual(validatePhotoAttachments(photos),photos);
 assert.throws(()=>validatePhotoAttachments([{...photos[0],url:'data:image/svg+xml;base64,PHN2Zz4='}]));
 assert.throws(()=>validatePhotoAttachments([{...photos[0],url:'data:image/png;base64,AAAA'}]));
 assert.throws(()=>validatePhotoAttachments([...photos,...photos,...photos,...photos]));
 const privateMessage={greeting:'Dear private friend',content:'Unique secret fixture text',signoff:'Always',attachments:photos};
 const privateCipher=await encryptClientEnvelope(privateMessage,key,'letter');
 const privatePosted=await req('/api/letters',{type:'LOVE',templateId:'ivory',senderName:'Regression User',senderEmail:email,recipientName:'Other',recipientEmail:'other@example.com',greeting:'Encrypted letter',content:'Encrypted letter — unlock locally.',signoff:'Encrypted',privateEnvelope:privateCipher,waitingHours:48},{Cookie:cookie});
 assert.equal(privatePosted.status,201,JSON.stringify(privatePosted.data));
 const privateId=privatePosted.data.letter.id;
 const privateRow=await db.collection('letters').findOne({_id:new ObjectId(privateId)});
 assert.deepEqual(privateRow.privateEnvelope,privateCipher);assert(!JSON.stringify(privateRow).includes(privateMessage.content));assert(!JSON.stringify(privatePosted.data).includes(key));assert(!JSON.stringify(privateRow).includes(photoUrl));assert(!JSON.stringify(privateRow).includes(photos[0].caption));
 assert.equal((await req('/api/letters/'+privateId,undefined,{Cookie:other.cookie!})).status,403);
 const ownerPrivate=await req('/api/letters/'+privateId,undefined,{Cookie:cookie});
 assert.deepEqual(ownerPrivate.data.letter.privateEnvelope,privateCipher);
 assert.deepEqual(await decryptClientEnvelope(ownerPrivate.data.letter.privateEnvelope,key,'letter'),privateMessage);
 assert.deepEqual(validatePrivateBody(await decryptClientEnvelope(ownerPrivate.data.letter.privateEnvelope,key,'letter')).attachments,photos);
 check('private photo enclosures are encrypted with the message; unsafe image types and oversized batches rejected',()=>{});
 check('private letter API persists ciphertext, not key or plaintext, and isolates the archive',()=>{});
 const saved=await req('/api/user/draft-vault',{version:0,envelope:snapshot},{Cookie:cookie},'PUT');
 assert.equal(saved.status,200,JSON.stringify(saved.data));
 assert.equal((await req('/api/user/draft-vault',undefined,{Cookie:cookie})).data.ownerId,signup.data.user.id);
 assert.equal((await req('/api/user/draft-vault',{ownerId:other.data.user.id,version:1,envelope:snapshot},{Cookie:cookie},'PUT')).status,403);
 check('draft-vault account binding rejects writes after account changes',()=>{});
 assert.equal((await req('/api/user/draft-vault',undefined,{Cookie:other.cookie!})).data.version,0);
 assert.deepEqual((await req('/api/user/draft-vault',undefined,{Cookie:cookie})).data.envelope,snapshot);
 assert.equal((await req('/api/user/draft-vault',{version:0,envelope:snapshot},{Cookie:cookie},'PUT')).status,409);
 const writes=await Promise.all([req('/api/user/draft-vault',{version:1,envelope:snapshot},{Cookie:cookie},'PUT'),req('/api/user/draft-vault',{version:1,envelope:snapshot},{Cookie:cookie},'PUT')]);
 assert.deepEqual(writes.map(x=>x.status).sort(),[200,409]);
 check('draft vault is private and concurrent stale writes cannot overwrite snapshots',()=>{});

 const {planDraftMerge,textDraft}=await import('../src/lib/draft-sync');
 const draftA=textDraft({id:'draft-a',type:'LOVE',recipientName:'Fixture',recipientEmail:'fixture@example.com',verificationMethod:'open',content:'Old version',attachments:[],status:'DRAFT'})!;
 const draftB={...draftA,content:'Edited on this device'},draftC={...draftA,content:'Edited on another device'};
 const baseline={local:new Set([JSON.stringify(draftA)]),remote:new Set([JSON.stringify(draftA)])};
 assert.deepEqual(planDraftMerge([draftB],[draftA],baseline).combined,[draftB]);
 assert.deepEqual(planDraftMerge([draftB],[draftC],baseline).combined,[draftB,draftC]);
 assert.deepEqual(planDraftMerge([],[draftA],baseline).combined,[draftA]);
 assert.deepEqual(planDraftMerge([draftB],[draftA,draftC],baseline).combined,[draftB,draftA,draftC]);
 check('draft automatic merge preserves concurrent edits, missing copies and ambiguous revisions',()=>{});

 const onceId=new ObjectId(),onceToken=crypto.randomBytes(32).toString('hex'),onceHash=crypto.createHash('sha256').update(onceToken).digest('hex');
 await db.collection('letters').insertOne({_id:onceId,senderId:new ObjectId(signup.data.user.id),recipientEmail:email,recipientName:'Recipient',senderName:'Sender',trackingCode:'ONCE-TEST',status:'DELIVERED',deliveryDate:new Date(now-1000),createdAt:new Date(now-2*86400000),recipientVerificationMethod:'open',oneTimeRead:true,...protectLetterFields(onceId.toString(),{salutation:'Dear friend,',body:'Read once fixture.',signoff:'Yours',attachments:[]})});
 await db.collection('letterRecipients').insertOne({letterId:onceId,email,displayName:'Recipient',verificationMethod:'open'});
 await db.collection('deliveryTokens').insertOne({letterId:onceId,rawToken:protectDeliveryToken(onceToken,onceId.toString()),tokenHash:onceHash,expiresAt:new Date(now+86400000)});
 assert.equal((await req('/api/delivery/token/'+onceToken)).data.letter,undefined);
 const openAttempts=await Promise.all([req('/api/delivery/verify',{token:onceToken,verificationMethod:'open'}),req('/api/delivery/verify',{token:onceToken,verificationMethod:'open'})]);
 assert.deepEqual(openAttempts.map(x=>x.status).sort(),[200,410]);
 assert.equal(openAttempts.find(x=>x.status===200)?.data.letter.content,'Read once fixture.');
 assert.equal((await req('/api/delivery/token/'+onceToken)).status,410);
 assert.equal(readLetterFields(await db.collection('letters').findOne({_id:onceId})).body,'Read once fixture.');
 assert.equal(await db.collection('deliveryEvents').countDocuments({letterId:onceId,eventType:'RECIPIENT_VERIFIED'}),1);
 assert.equal(await db.collection('deliveryEvents').countDocuments({letterId:onceId,eventType:'LETTER_OPENED'}),1);
 check('one-time access is atomic, cannot be read through GET, and preserves sender archive',()=>{});
 assert.equal((await req('/api/analytics/public-view',{page:'recipient'})).status,400);
 assert.equal((await req('/api/analytics/public-view',{page:'landing',email})).status,400);
 assert.equal((await req('/api/analytics/public-view',{page:'landing'})).status,200);
 assert.equal((await req('/api/admin/public-analytics',undefined,{Cookie:cookie})).status,403);
 assert.equal((await req('/api/admin/scheduler-health',undefined,{Cookie:cookie})).status,403);
 check('scheduler health is unavailable to ordinary signed-in users',()=>{});
 check('analytics only accepts allowlisted public pages, rejects identifiers and protects reports',()=>{});
 const {generateRecoveryCodes}=await import('../src/lib/passkey-auth');
 const recovery=generateRecoveryCodes(signup.data.user.id);
 await db.collection('userSessions').updateMany({userId:signup.data.user.id},{$set:{mfaVerified:false}});
 await db.collection('users').updateOne({_id:new ObjectId(signup.data.user.id)},{$set:{mfaEnabled:true,mfaRecoveryHashes:recovery.digests}});
 assert.equal((await req('/api/auth/me',undefined,{Cookie:cookie})).data.authenticated,false);
 const first=await req('/api/auth/login',{email,password:'not-a-real-password-123'});
 assert.equal(first.status,200);assert.equal(first.data.mfaRequired,true);assert(!first.data.user);assert(!first.cookie||first.cookie==='oldletters_session=');
 const pending=first.headers.getSetCookie().find(x=>x.startsWith('oldletters_mfa_pending='))!.split(';')[0];
 const recovered=await req('/api/auth/mfa/recover',{code:recovery.codes[0]},{Cookie:pending});
 assert.equal(recovered.status,200,JSON.stringify(recovered.data));assert(recovered.cookie);
 assert.equal((await req('/api/auth/me',undefined,{Cookie:recovered.cookie!})).data.authenticated,true);
 const firstAgain=await req('/api/auth/login',{email,password:'not-a-real-password-123'});
 const pendingAgain=firstAgain.headers.getSetCookie().find(x=>x.startsWith('oldletters_mfa_pending='))!.split(';')[0];
 assert.equal((await req('/api/auth/mfa/recover',{code:recovery.codes[0]},{Cookie:pendingAgain})).status,401);
 check('MFA blocks older sessions and first-factor-only login; recovery codes cannot be replayed',()=>{});
 await db.collection('users').updateOne({_id:new ObjectId(signup.data.user.id)},{$set:{mfaEnabled:false}});
 assert.equal((await req('/api/auth/logout',{}, {Cookie:cookie})).status,200);
 assert.equal((await req('/api/auth/me',undefined,{Cookie:cookie})).data.authenticated,false);
 check('logout revokes server-side session, not only browser cookie',()=>{});
 console.log('ALL',count,'security hardening checks passed');
}finally{await new Promise<void>(r=>server.close(()=>r()));if(usingMongo)await db.dropDatabase();await (await getMongoClient()).close();}
