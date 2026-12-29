import {syncDrafts,type SyncBaseline} from './draft-sync';
import {isPrivateKey} from './client-envelope';
export type AutoSyncStatus={enabled:boolean;busy:boolean;message:string};
let current:{uid:string;key:string;baseline?:SyncBaseline;timer?:ReturnType<typeof setInterval>;busy:boolean;message:string}|null=null;
let signedInUser:string|null=null;
const listeners=new Set<()=>void>();
const emit=()=>{for(const listener of listeners)listener();};
export function subscribeDraftSync(listener:()=>void){listeners.add(listener);return()=>{listeners.delete(listener)}}
export function getDraftSyncStatus(uid:string):AutoSyncStatus{
  return current?.uid===uid?{enabled:true,busy:current.busy,message:current.message}:{enabled:false,busy:false,message:''};
}
export function stopDraftAutoSync(){if(current){clearInterval(current.timer);current.key='';current=null;emit()}}
export function setDraftSyncAccount(uid:string|null){if(uid!==signedInUser){stopDraftAutoSync();signedInUser=uid;}}
export async function runDraftAutoSync(){
  const run=current;
  if(!run||run.busy||run.uid!==signedInUser||typeof navigator==='undefined'||!navigator.onLine)return;
  const active=()=>current===run&&signedInUser===run.uid;
  run.busy=true;run.message='Synchronizing encrypted drafts…';emit();
  try{
    const result=await syncDrafts(localStorage,run.uid,run.key,true,run.baseline,active);
    if(active()){run.baseline=result.baseline;run.message=result.imported+' drafts imported · '+(result.uploaded?'Encrypted changes saved.':'Up to date.');}
  }catch(error:any){if(active()){run.message='Sync paused for this attempt: '+(error?.message||'Try again.');}}
  finally{if(active()){run.busy=false;emit();}}
}
export function startDraftAutoSync(uid:string,key:string){
  if(!isPrivateKey(key)||signedInUser!==uid)throw Error('Unlock with the correct account and draft key.');
  stopDraftAutoSync();
  current={uid,key,busy:false,message:'Automatic sync enabled for this signed-in tab.'};
  current.timer=setInterval(()=>void runDraftAutoSync(),120000);
  emit();void runDraftAutoSync();
}
