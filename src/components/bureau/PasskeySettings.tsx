import React,{useEffect,useState} from 'react';
import {passkeyAction,privateApi} from '../../lib/passkey-client';
export function PasskeySettings(){
  const [state,setState]=useState<any>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[codes,setCodes]=useState<string[]>([]);
  const refresh=()=>privateApi('/auth/passkeys').then(setState).catch(e=>setError(e.message));
  useEffect(()=>{void refresh()},[]);
  const run=async(mode:'register'|'enable'|'disable'|'revoke',id?:string)=>{setBusy(true);setError('');try{
    const r=mode==='register'?await passkeyAction('/auth/passkeys/register',{},true):await passkeyAction('/auth/mfa/settings',{mode,id});
    if(r.recoveryCodes)setCodes(r.recoveryCodes);await refresh()
  }catch(e:any){setError(e.message||'Verification failed.')}finally{setBusy(false)}};
  const style='border border-teal-900 rounded-sm px-3 py-2 text-sm text-teal-900 disabled:opacity-50';
  return <section className="rounded-md border border-[#eae4da] bg-white p-5 sm:p-6 space-y-4">
    <h3 className="font-serif text-xl text-teal-950">Passkeys & two-step sign-in</h3>
    <p className="text-sm text-stone-600">Use device verification to sign in. Two-step sign-in requires your existing sign-in method followed by a passkey or a single-use recovery code.</p>
    {error&&<p role="alert" className="text-sm text-red-800">{error} <button className="underline" onClick={refresh}>Retry</button></p>}
    {state&&<><p className="text-sm">Two-step sign-in: <strong>{state.mfaEnabled?'Enabled':'Off'}</strong></p>
      {!state.canEnroll&&<p className="text-xs text-stone-600">Changes require a verified email and a new sign-in within 15 minutes.</p>}
      <ul className="divide-y divide-stone-100">{state.passkeys.map((key:any)=><li key={key.id} className="py-2 flex justify-between items-center gap-2"><span className="text-sm">{key.label} · {new Date(key.createdAt).toLocaleDateString()}</span>{!state.mfaEnabled&&<button className={style} disabled={busy||!state.canEnroll} onClick={()=>{if(confirm('Remove this passkey?'))void run('revoke',key.id)}}>Remove</button>}</li>)}</ul>
      <div className="flex flex-wrap gap-2"><button className={style} disabled={busy||!state.canEnroll} onClick={()=>void run('register')}>Add passkey</button><button className={style} disabled={busy||!state.canEnroll||!state.passkeys.length||!!codes.length} onClick={()=>void run(state.mfaEnabled?'disable':'enable')}>{state.mfaEnabled?'Disable':'Enable'} two-step sign-in</button></div></>}
    {codes.length>0&&<div className="border border-teal-900 p-4 space-y-3"><p className="font-medium text-sm">Save these one-time recovery codes somewhere safe. They will not be shown again.</p><ul className="font-mono text-xs break-all space-y-1">{codes.map(c=><li key={c}>{c}</li>)}</ul><button className={style} onClick={()=>setCodes([])}>I saved my codes</button></div>}
  </section>
}
