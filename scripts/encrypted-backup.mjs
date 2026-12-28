import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAGIC=Buffer.from('OLBK1');
const HEADER=MAGIC.length+12;
const TAG=16;
function validateKey(key){if(!Buffer.isBuffer(key)||key.length!==32)throw Error('Backup key must be 32 bytes');}
async function readKey(path){const raw=(await fs.readFile(path,'utf8')).trim();if(!/^[a-f0-9]{64}$/i.test(raw))throw Error('Invalid backup key file');return Buffer.from(raw,'hex');}
export async function encryptBackup(readable,destination,key){
  validateKey(key);
  const iv=randomBytes(12),header=Buffer.concat([MAGIC,iv]);
  const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(header);
  // Never overwrite an existing backup.
  const out=await fs.open(destination,'wx',0o600);
  try{
    await out.writeFile(header);await out.close();
    await pipeline(readable,cipher,createWriteStream(destination,{flags:'a',mode:0o600}));
    await fs.appendFile(destination,cipher.getAuthTag());
    const synced=await fs.open(destination,'r+');try{await synced.sync()}finally{await synced.close()}
  }catch(e){await out.close().catch(()=>{});await fs.unlink(destination).catch(()=>{});throw e;}
}

export async function decryptBackup(source,destination,key){
  validateKey(key);
  const input=await fs.open(source,'r');
  let created=false;
  try{
    const {size}=await input.stat();if(size<=HEADER+TAG)throw Error('Backup is incomplete');
    const header=Buffer.alloc(HEADER),tag=Buffer.alloc(TAG);await input.read(header,0,HEADER,0);await input.read(tag,0,TAG,size-TAG);
    if(!header.subarray(0,MAGIC.length).equals(MAGIC))throw Error('Unsupported backup format');
    const decipher=createDecipheriv('aes-256-gcm',key,header.subarray(MAGIC.length));decipher.setAAD(header);decipher.setAuthTag(tag);
    const out=await fs.open(destination,'wx',0o600);created=true;await out.close();
    // A verified output is usable only after the complete authentication tag succeeds.
    await pipeline(createReadStream(source,{start:HEADER,end:size-TAG-1}),decipher,createWriteStream(destination,{flags:'w',mode:0o600}));
  }catch(e){if(created)await fs.unlink(destination).catch(()=>{});throw e;}
  finally{await input.close().catch(()=>{});}
}

function childSuccess(child){return new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>code===0?resolve():reject(Error('Database tool exited unsuccessfully; check the local tool configuration.')));});}
function database(value){if(!/^[A-Za-z0-9_-]{1,60}$/.test(value||''))throw Error('Explicit valid database name required');return value;}
function localRestoreUri(){const value=process.env.OLD_LETTERS_RESTORE_URI||'mongodb://127.0.0.1:27017';if(!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?\/?$/.test(value))throw Error('Restore check is restricted to a local MongoDB instance.');return value;}
async function main(){
  const [mode,...args]=process.argv.slice(2);
  if(mode==='keygen'){
    if(args.length!==1)throw Error('Usage: keygen /secure/path/backup.key');
    await fs.writeFile(resolve(args[0]),randomBytes(32).toString('hex')+'\n',{flag:'wx',mode:0o600});
    console.log('Independent backup key written. Keep it somewhere separate from the encrypted backups.');return;
  }
  if(mode==='backup'){
    const [config,sourceDb,output,keyfile]=args;if(args.length!==4)throw Error('Usage: backup <private MongoDB tools config> <source-db> <output.olbk> <keyfile>');
    const key=await readKey(keyfile);
    const child=spawn('mongodump',['--config',resolve(config),'--db',database(sourceDb),'--archive','--gzip'],{stdio:['ignore','pipe','ignore'],shell:false});
    const done=childSuccess(child);done.catch(()=>{});
    let completed=false;
    const encryption=encryptBackup(child.stdout,resolve(output),key).then(()=>{completed=true});
    try{await Promise.all([encryption,done]);}
    catch(e){child.kill();await encryption.catch(()=>{});if(completed)await fs.unlink(resolve(output)).catch(()=>{});throw e;}finally{key.fill(0);}
    console.log('Encrypted archive created. A restore check is still required.');return;
  }
  if(mode==='verify-restore'){
    const [archive,sourceDb,targetDb,keyfile]=args;if(args.length!==4)throw Error('Usage: verify-restore <archive.olbk> <source-db> <oldletters_restore_unique-name> <keyfile>');
    const source=database(sourceDb),target=database(targetDb);
    if(!target.startsWith('oldletters_restore_')||target===source)throw Error('Destination must be a separate oldletters_restore_* database.');
    const uri=localRestoreUri();
    const key=await readKey(keyfile);
    const work=await fs.mkdtemp(join(tmpdir(),'oldletters-restore-'));
    await fs.chmod(work,0o700);
    const plaintext=join(work,'verified.archive');
    try{
      const {MongoClient}=await import('mongodb');const client=new MongoClient(uri);
      try{await client.connect();if((await client.db(target).listCollections().toArray()).length)throw Error('Destination database is not empty. Choose a new one.');}finally{await client.close();}
      await decryptBackup(resolve(archive),plaintext,key);
      const child=spawn('mongorestore',['--uri',uri,'--archive='+plaintext,'--gzip','--nsFrom='+source+'.*','--nsTo='+target+'.*','--stopOnError'],{stdio:['ignore','ignore','ignore'],shell:false});await childSuccess(child);
      const verify=new MongoClient(uri);try{await verify.connect();const db=verify.db(target);const names=(await db.listCollections().toArray()).map(c=>c.name).sort();if(!names.includes('users')||!names.includes('letters'))throw Error('Restore missing required collections');for(const name of names){console.log(name,await db.collection(name).countDocuments());}}finally{await verify.close();}
      console.log('Archive authenticated and restored to isolated local database. Compare counts and test decryptability with the separately stored letter keyring.');
    }finally{key.fill(0);await fs.rm(work,{recursive:true,force:true});}
    return;
  }
  throw Error('Use keygen, backup, or verify-restore. See SECURITY-OPERATIONS.md.');
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)main().catch(error=>{console.error(error.message);process.exitCode=1;});
