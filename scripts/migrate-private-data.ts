/**
 * Dry-run by default, no production execution by CI. Run after a verified Atlas snapshot
 * and immutable keyring backup. Update individual documents with compare-and-set.
 * Existing data stays readable with the new version before/after migration.
 */
import dotenv from 'dotenv';
import {getDb,getMongoClient,setupDatabaseIndexes} from '../src/lib/mongodb';
import {encryptionReady,isProtectedField,protectLetterFields,readLetterFields,protectDeliveryToken,readDeliveryToken,protectValue,readValue} from '../src/lib/private-data';
import assert from 'node:assert/strict';
dotenv.config();
const apply=process.argv.includes('--apply');
const verifiedBackup=process.env.VERIFIED_BACKUP_REFERENCE;
if(apply && (!verifiedBackup || !process.env.MONGODB_DB_NAME))throw Error('Explicit database name and verified backup reference required');
if(!encryptionReady())throw Error('Configure the independent letter encryption keyring before migration');
if(apply && process.env.LETTER_ENCRYPTION_WRITE_ENABLED!=='1')throw Error('Enable encryption writes explicitly after verifying backup and keyring');
// Dry run exercises the real encryption path in this maintenance process only.
process.env.LETTER_ENCRYPTION_WRITE_ENABLED='1';
const db=await getDb();
const counts={letters:0,tokens:0,receipts:0,mediaPending:0,changed:0,conflicts:0};
async function update(collection:any,id:any,before:Record<string,any>,after:Record<string,any>){
  if(!apply)return;
  const r=await collection.updateOne({_id:id,...before},{$set:after});
  if(r.modifiedCount)counts.changed++;else counts.conflicts++;
}
try{
  for await(const row of db.collection('letters').find({})){
    const fields:Record<string,any>={}; const before:Record<string,any>={};
    for(const k of ['body','salutation','signoff','attachments','signature']){
      if(Object.hasOwn(row,k)&&row[k]!=null&&!isProtectedField(row[k]))fields[k]=before[k]=row[k];
    }
    if(!Object.keys(fields).length){readLetterFields(row);continue;}
    counts.letters++;
    const after=protectLetterFields(row._id.toString(),fields);
    const restored=readLetterFields({_id:row._id,...after});
    for(const k of Object.keys(fields))assert.deepEqual((restored as Record<string,any>)[k],fields[k]);
    await update(db.collection('letters'),row._id,before,after);
  }
  for await(const row of db.collection('deliveryTokens').find({rawToken:{$exists:true}})){
    if(row.rawToken==null||isProtectedField(row.rawToken)){readDeliveryToken(row);continue;}
    const raw=readDeliveryToken(row); if(!raw)continue;
    counts.tokens++;
    const protectedToken=protectDeliveryToken(raw,row.letterId.toString());
    assert.equal(readDeliveryToken({...row,rawToken:protectedToken}),raw);
    await update(db.collection('deliveryTokens'),row._id,{rawToken:row.rawToken},{rawToken:protectedToken});
  }
  for await(const row of db.collection('payments').find({paymentScreenshotId:{$exists:true}})){
    const field=row.paymentScreenshotId;
    if(field==null||isProtectedField(field))continue;
    counts.receipts++;
    const id=`payment-receipt:${row._id}`;
    const updated=protectValue(field,id); assert.deepEqual(readValue(updated,id),field);
    await update(db.collection('payments'),row._id,{paymentScreenshotId:field},{paymentScreenshotId:updated});
  }
  // File copies must be migrated with their separate retention workflow; never delete a user's
  // original GridFS file as part of the field migration. Make pending media visible to operators.
  counts.mediaPending=await db.collection('letterMedia.files').countDocuments({'metadata.encrypted':{$ne:true}});
  if(apply)await setupDatabaseIndexes();
  console.log(JSON.stringify({mode:apply?'applied':'dry-run',...counts},null,2));
  if(counts.conflicts)process.exitCode=2;
}finally{await (await getMongoClient()).close();}
