import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptBackup,decryptBackup } from './encrypted-backup.mjs';
const dir=await fs.mkdtemp(join(tmpdir(),'olbk-test-'));
const archive=join(dir,'backup.olbk'),restored=join(dir,'restored'),key=randomBytes(32),sample=randomBytes(300000);
try{
  await encryptBackup(Readable.from(sample),archive,key);
  await decryptBackup(archive,restored,key);
  assert.deepEqual(await fs.readFile(restored),sample);
  await assert.rejects(decryptBackup(archive,join(dir,'invalid'),randomBytes(32)));
  await assert.rejects(fs.access(join(dir,'invalid')));
  const damage=await fs.readFile(archive);damage[Math.floor(damage.length/2)]^=1;const tampered=join(dir,'tampered');await fs.writeFile(tampered,damage);
  await assert.rejects(decryptBackup(tampered,join(dir,'tampered-output'),key));
  await assert.rejects(fs.access(join(dir,'tampered-output')));
  await assert.rejects(encryptBackup(Readable.from(sample),archive,key));
  console.log('PASS: encrypted backup round trip, wrong key, tamper rejection, no overwrite');
}finally{key.fill(0);await fs.rm(dir,{recursive:true,force:true});}
