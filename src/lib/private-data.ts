import crypto from 'node:crypto';

// Versioned envelope encryption. Data keys are independent per value; the key-encryption key
// is provisioned separately from the database and the session signing key.
const PREFIX='olenc:v1:';
const LETTER_FIELDS=['salutation','body','signoff','attachments','signature'] as const;
function getKeys():Map<string,Buffer> {
  const keys=new Map<string,Buffer>();
  const raw=process.env.LETTER_ENCRYPTION_KEYS;
  if (!raw) return keys;
  // Accept a strict raw 256-bit key as k1, or the versioned JSON keyring.
  // Only unwrap one common clipboard/.env formatting layer; every decoded
  // value still has to pass the exact 64-hex validation below.
  let input=raw.trim().replace(/^LETTER_ENCRYPTION_KEYS\s*=\s*/,'');
  let parsed:unknown;
  if(/^[0-9a-f]{64}$/i.test(input))parsed={k1:input};
  else {
    try{parsed=JSON.parse(input);}
    catch{
      if(input.length<2||!((input.startsWith("'")&&input.endsWith("'"))||(input.startsWith('"')&&input.endsWith('"'))))throw Error('Invalid encryption keyring');
      parsed=JSON.parse(input.slice(1,-1));
    }
    if(typeof parsed==='string'){
      const inner=parsed.trim();
      parsed=/^[0-9a-f]{64}$/i.test(inner)?{k1:inner}:JSON.parse(inner);
    }
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed!=='object') throw Error('Invalid encryption keyring');
  for (const [id,value] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)||typeof value!=='string'||!/^([0-9a-f]{64})$/i.test(value)) throw Error('Invalid encryption key');
    keys.set(id,Buffer.from(value,'hex'));
  }
  return keys;
}
// Non-sensitive configuration health: never expose the keyring, key IDs, or parser errors.
export function encryptionConfigurationStatus(): 'keyring_missing'|'keyring_invalid'|'active_key_missing'|'active_key_unknown'|'ready' {
  if(!process.env.LETTER_ENCRYPTION_KEYS)return 'keyring_missing';
  let keys:Map<string,Buffer>;
  try{keys=getKeys();}catch{return 'keyring_invalid';}
  if(!keys.size)return 'keyring_invalid';
  const active=process.env.LETTER_ENCRYPTION_ACTIVE_KEY;
  if(!active)return 'active_key_missing';
  return keys.has(active)?'ready':'active_key_unknown';
}
export function encryptionReady():boolean {
  const keys=getKeys(); const active=process.env.LETTER_ENCRYPTION_ACTIVE_KEY;
  if (!keys.size && !active) return false;
  if (!active || !keys.has(active)) throw Error('Active encryption key not configured');
  return true;
}
// Provisioning keys and enabling writes are separate steps. Do not introduce
// ciphertext until the operator has verified a recoverable database/key backup.
export function encryptionWritesEnabled():boolean {
  if(process.env.LETTER_ENCRYPTION_WRITE_ENABLED!=='1')return false;
  if(!encryptionReady())throw Error('Encryption writes require a configured keyring');
  return true;
}
type Box={iv:string;tag:string;data:string};
function encrypt(k:Buffer, v:Buffer, aad:string):Box {
  const iv=crypto.randomBytes(12); const c=crypto.createCipheriv('aes-256-gcm',k,iv);
  c.setAAD(Buffer.from(aad));const data=Buffer.concat([c.update(v),c.final()]);
  return {iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),data:data.toString('base64')};
}
function decrypt(k:Buffer, v:Box, aad:string):Buffer {
  const d=crypto.createDecipheriv('aes-256-gcm',k,Buffer.from(v.iv,'base64'));
  d.setAAD(Buffer.from(aad));d.setAuthTag(Buffer.from(v.tag,'base64'));
  return Buffer.concat([d.update(Buffer.from(v.data,'base64')),d.final()]);
}
export function isEncrypted(value:unknown):value is string {return typeof value==='string'&&value.startsWith(PREFIX)}
export function sealBytes(value:Buffer,aad:string):string {
  if (!encryptionReady()) throw Error('Encryption is not configured');
  const kid=process.env.LETTER_ENCRYPTION_ACTIVE_KEY!;
  const kek=getKeys().get(kid)!;const dek=crypto.randomBytes(32);
  try {return PREFIX+Buffer.from(JSON.stringify({kid,w:encrypt(kek,dek,'wrap:'+aad),v:encrypt(dek,value,'data:'+aad)})).toString('base64url')}
  finally {dek.fill(0)}
}
export function openBytes(value:string,aad:string):Buffer {
  if (!isEncrypted(value)) throw Error('Unsupported encrypted format');
  const {kid,w,v}=JSON.parse(Buffer.from(value.slice(PREFIX.length),'base64url').toString('utf8'));
  const kek=getKeys().get(kid); if(!kek)throw Error('Encryption key unavailable');
  const dek=decrypt(kek,w,'wrap:'+aad);
  try {return decrypt(dek,v,'data:'+aad)} finally {dek.fill(0)}
}
export function isProtectedField(value:unknown):value is {olenc:string} {return !!value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===1 && isEncrypted((value as any).olenc)}
export function protectValue<T>(value:T,aad:string):T|{olenc:string} {
  if (value === undefined || value === null || !encryptionWritesEnabled()) return value;
  return {olenc:sealBytes(Buffer.from(JSON.stringify(value)),aad)};
}
export function readValue<T>(value:T,aad:string):T {
  return isProtectedField(value)?JSON.parse(openBytes(value.olenc,aad).toString('utf8')):value;
}
export function protectLetterFields(id:string,fields:Record<string,any>):Record<string,any>{
  const out={...fields};
  for(const field of LETTER_FIELDS)if(Object.hasOwn(fields,field))out[field]=protectValue(fields[field],`letter:${id}:${field}`);
  return out;
}
export function readLetterFields<T extends Record<string,any>>(doc:T):T{
  const out={...doc};
  for(const field of LETTER_FIELDS)if(Object.hasOwn(doc,field))(out as any)[field]=readValue(doc[field],`letter:${doc._id}:${field}`);
  return out;
}
export function readDeliveryToken(doc:any):string|undefined {
  if(!doc?.rawToken)return undefined;
  return readValue(doc.rawToken,`delivery-token:${doc.letterId}`);
}
export function protectDeliveryToken(token:string,letterId:string):any {
  return protectValue(token,`delivery-token:${letterId}`);
}
