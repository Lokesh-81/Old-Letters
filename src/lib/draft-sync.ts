import {readLocalDrafts,workingDraftKey} from './correspondence';
import {encryptClientEnvelope,decryptClientEnvelope,type ClientEnvelope} from './client-envelope';
import {privateApi} from './passkey-client';
import type {Letter} from '../types/letter';
const fields=['id','trackingCode','type','templateId','senderName','senderEmail','recipientName','recipientEmail','letterDate','greeting','content','signoff','signature','verificationMethod','postedAt','scheduledDeliveryAt','selectedTempoId','postmarkCity','openWhen','sealStyle','stampStyle'] as const;
function textDraft(raw:unknown):Letter|null {
  if(!raw||typeof raw!=='object')return null;
  const v=raw as Record<string,any>;
  if(v.status!=='DRAFT'||!Array.isArray(v.attachments)||v.attachments.length||v.paymentId||v.mediaStorageKey||v.privateEnvelope||(v.personalMessageType&&v.personalMessageType!=='LETTER_ONLY'))return null;
  if(typeof v.content!=='string'||v.content.length>100000||typeof v.recipientName!=='string'||typeof v.recipientEmail!=='string'||!['otp','passphrase','open'].includes(v.verificationMethod)||typeof v.id!=='string'||typeof v.type!=='string')return null;
  const safe:Record<string,any>={};
  for(const field of fields){if(v[field]===undefined)continue;if(typeof v[field]!=='string'||v[field].length>(field==='content'?100000:1000))return null;safe[field]=v[field]}
  for(const field of ['allowReply','privateMode','oneTimeRead'])if(v[field]===true)safe[field]=true;
  safe.attachments=[];safe.status='DRAFT';safe.waitingHours=typeof v.waitingHours==='number'&&Number.isFinite(v.waitingHours)?v.waitingHours:48;
  return safe as Letter;
}
export function getSyncDrafts(storage:Storage,uid:string){return readLocalDrafts(storage,uid).map(d=>textDraft(d.letter)).filter((d):d is Letter=>!!d)}
export function mergeDrafts(storage:Storage,uid:string,items:unknown){
  if(!Array.isArray(items)||items.length>100)throw Error('Unsupported draft snapshot.');
  const decoded=items.map(textDraft);
  if(decoded.some(d=>!d))throw Error('Invalid draft snapshot; nothing imported.');
  const existing=new Set(getSyncDrafts(storage,uid).map(d=>JSON.stringify(d)));
  let count=0;
  for(const d of decoded as Letter[]){const canonical=JSON.stringify(d);if(existing.has(canonical))continue;storage.setItem(workingDraftKey(uid,crypto.randomUUID()),canonical);existing.add(canonical);count++}
  return count;
}
export async function syncDrafts(storage:Storage,uid:string,key:string,upload:boolean){
  const remote=await privateApi<{success:boolean;version:number;envelope?:ClientEnvelope}>('/user/draft-vault');
  const context='draft-vault:'+uid;
  let imported=0;
  if(remote.envelope){const snapshot=await decryptClientEnvelope<unknown>(remote.envelope,key,context);imported=mergeDrafts(storage,uid,snapshot);}
  if(upload){const drafts=getSyncDrafts(storage,uid);if(drafts.length>100)throw Error('Maximum 100 text drafts per encrypted snapshot.');const envelope=await encryptClientEnvelope(drafts,key,context);await privateApi('/user/draft-vault',{version:remote.version,envelope},'PUT');}
  return {imported,uploaded:upload};
}
