import {useEffect,useRef,useState} from 'react';
import {X,MailOpen,RotateCcw} from 'lucide-react';
import {TEMPLATES} from '../../data/mockData';
import {AtelierPaper} from '../atelier/AtelierPaper';
import {ThreeLetterReveal} from '../recipient/ThreeLetterReveal';

const sample={
  greeting:'My dearest,',
  content:'Some words deserve to travel slowly. When this reaches you, I hope it feels like a little piece of home. Thank you for making ordinary days feel extraordinary.',
  signoff:'Always yours,',
  senderName:'Alex',
};
/** A self-contained stationery demonstration. No authenticated account, delivery
 * token, API requests, database writes, or real recipient data are involved. */
export function SampleLetterDialog({onClose}:{onClose:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [phase,setPhase]=useState<'sealed'|'opening'|'open'>('sealed');
  useEffect(()=>{const el=dialog.current;el?.showModal();const previous=document.body.style.overflow;document.body.style.overflow='hidden';return()=>{el?.close();document.body.style.overflow=previous}},[]);
  useEffect(()=>{if(phase!=='opening')return;const timer=window.setTimeout(()=>setPhase('open'),2200);return()=>clearTimeout(timer)},[phase]);
  const template=TEMPLATES.find(t=>t.id==='love-letter')||TEMPLATES[0];
  return <dialog ref={dialog} className="r-sample-dialog romance-landing" aria-labelledby="r-sample-title" onCancel={onClose} onClose={onClose}>
    <div className="r-sample-top"><div><p className="r-kicker">Sample correspondence</p><h2 id="r-sample-title">A letter, finally delivered.</h2></div><button aria-label="Close sample letter" className="r-close-collection" onClick={onClose}><X size={22}/></button></div>
    <p className="r-sample-note">Try the opening experience. This example does not send or store a letter.</p>
    <div className="r-sample-paper">
      {phase==='sealed'?<img src="/stationery/romance-still.webp" alt="A sealed example letter on a writing desk"/>:phase==='opening'?<ThreeLetterReveal greeting={sample.greeting} content={sample.content} senderName={sample.senderName}/>:<AtelierPaper template={template} {...sample}/>}
    </div>
    <div className="r-sample-actions">{phase==='sealed'?<button className="r-button" onClick={()=>setPhase(matchMedia('(prefers-reduced-motion: reduce)').matches?'open':'opening')}><MailOpen size={18}/> Unseal sample letter</button>:phase==='open'?<button className="r-link" onClick={()=>setPhase('sealed')}><RotateCcw size={17}/> Replay opening</button>:<span role="status">Unfolding the sample letter…</span>}</div>
  </dialog>
}
