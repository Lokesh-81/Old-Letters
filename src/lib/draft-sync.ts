import {readLocalDrafts,workingDraftKey} from './correspondence';
import {encryptClientEnvelope,decryptClientEnvelope,type ClientEnvelope} from './client-envelope';
import {privateApi} from './passkey-client';
import type {Letter} from '../types/letter';
const fields=['id','trackingCode','type','templateId','senderName','senderEmail','recipientName','recipientEmail','letterDate','greeting','content','signoff','signature','verificationMethod','postedAt','scheduledDeliveryAt','selectedTempoId','postmarkCity','openWhen','sealStyle','stampStyle'] as const;
export function textDraft(raw:unknown):Letter|null {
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
export type SyncBaseline={local:Set<string>;remote:Set<string>};
const canonical=(d:Letter)=>JSON.stringify(d);
function validatedSnapshot(items:unknown):Letter[]{
  if(!Array.isArray(items)||items.length>100)throw Error('Unsupported draft snapshot.');
  const decoded=items.map(textDraft);if(decoded.some(d=>!d))throw Error('Invalid draft snapshot; nothing imported.');
  return decoded as Letter[];
}
const dedupe=(drafts:Letter[])=>Array.from(new Map(drafts.map(d=>[canonical(d),d])).values());
export function planDraftMerge(local:Letter[],remote:Letter[],previous?:SyncBaseline){
  const localSet=new Set(local.map(canonical));
  // Supersede only a single shared base revision when there is exactly one
  // local revision of the same draft and no competing remote revision.
  // Any ambiguity preserves the versions. Missing local copies are never deleted remotely.
  const priorCounts=(set:Set<string>|undefined)=>{const counts=new Map<string,number>();for(const value of set??[]){try{const id=JSON.parse(value).id;counts.set(id,(counts.get(id)||0)+1)}catch{}}return counts;};
  const localCounts=priorCounts(previous?.local),remoteCounts=priorCounts(previous?.remote);
  const superseded=(d:Letter)=>!!previous&&previous.local.has(canonical(d))&&previous.remote.has(canonical(d))&&!localSet.has(canonical(d))&&local.filter(x=>x.id===d.id).length===1&&remote.filter(x=>x.id===d.id).length===1&&localCounts.get(d.id)===1&&remoteCounts.get(d.id)===1;
  const imports=remote.filter(d=>!localSet.has(canonical(d))&&!superseded(d)&&!previous?.remote.has(canonical(d)));
  const combined=dedupe([...local,...remote.filter(d=>!superseded(d))]);
  return {imports,combined};
}
export async function syncDrafts(storage:Storage,uid:string,key:string,upload:boolean,previous?:SyncBaseline,active:()=>boolean=()=>true){
  const guard=()=>{if(!active())throw Error('Draft sync stopped.')};
  guard();
  const remote=await privateApi<{success:boolean;ownerId?:string;version:number;envelope?:ClientEnvelope}>('/user/draft-vault');
  guard();if(remote.ownerId!==uid)throw Error('Account changed. Sign in again before synchronizing.');
  const context='draft-vault:'+uid;
  const snapshot=remote.envelope?validatedSnapshot(await decryptClientEnvelope<unknown>(remote.envelope,key,context)):[];
  guard();
  const plan=planDraftMerge(getSyncDrafts(storage,uid),snapshot,previous);
  const imported=mergeDrafts(storage,uid,plan.imports);
  const localAfterMerge=getSyncDrafts(storage,uid);
  let uploaded=false;
  const same=new Set(snapshot.map(canonical));
  if(upload&&(same.size!==plan.combined.length||plan.combined.some(d=>!same.has(canonical(d))))){
    if(plan.combined.length>100)throw Error('Maximum 100 text drafts per encrypted snapshot. No remote drafts were overwritten.');
    const envelope=await encryptClientEnvelope(plan.combined,key,context);guard();
    await privateApi('/user/draft-vault',{ownerId:uid,version:remote.version,envelope},'PUT');uploaded=true;
  }
  guard();
  const baseline:SyncBaseline={local:new Set(localAfterMerge.map(canonical)),remote:new Set((upload?plan.combined:snapshot).map(canonical))};
  return {imported,uploaded,baseline};
}
