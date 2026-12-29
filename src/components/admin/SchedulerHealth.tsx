import React,{useEffect,useState} from 'react';
import {privateApi} from '../../lib/passkey-client';
export function SchedulerHealth(){
  const [health,setHealth]=useState<any>(null),[error,setError]=useState('');
  const refresh=async()=>{try{setHealth(await privateApi('/admin/scheduler-health'));setError('')}catch(e:any){setError(e.message)}};
  useEffect(()=>{void refresh();const timer=setInterval(()=>void refresh(),60000);return()=>clearInterval(timer)},[]);
  const date=(v?:string)=>v?new Date(v).toLocaleString():'Not recorded';
  return <section className="bg-white border border-[#eae4da] p-5 space-y-3"><div className="flex gap-3 justify-between items-center"><h2 className="font-serif text-xl text-teal-950">Delivery scheduler health</h2><button className="px-3 py-2 border text-sm text-teal-900" onClick={()=>void refresh()}>Refresh</button></div>
    {error?<p role="alert" className="text-red-800 text-sm">{error}</p>:health?<><p role="status" className={'text-sm font-semibold '+(health.status==='healthy'?'text-teal-800':'text-amber-800')}>{health.status==='healthy'?'Recent successful run':health.status==='late'?'Warning: no successful tick in the last hour':health.status==='error'?'Warning: latest tick failed':'Waiting for first recorded tick'}</p><div className="grid sm:grid-cols-2 gap-3 text-sm"><p>Last success: {date(health.lastSuccessAt)}</p><p>Last failure: {date(health.lastFailureAt)}</p><p>Due letters: {health.dueLetters}</p><p>Pending arrival emails: {health.pendingArrivalEmails}</p><p>Delivered last tick: {health.deliveredLastTick}</p><p>Last attempt: {date(health.lastAttemptAt)}</p></div></>:<p className="text-sm">Checking scheduler…</p>}
    <p className="text-xs text-stone-600">GitHub Actions requests a tick every 15 minutes; schedules can be delayed. Workflow failures generate GitHub notifications. No letter details are included here.</p><a className="text-sm underline text-teal-900" href="https://github.com/Lokesh-81/Old-Letters/actions/workflows/delivery-scheduler.yml" target="_blank" rel="noreferrer">View delivery workflow</a></section>
}
