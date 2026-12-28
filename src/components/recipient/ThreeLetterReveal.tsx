import React, { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'framer-motion';
import { PaperRevealAnimation } from './PaperRevealAnimation';

export function ThreeLetterReveal(props:React.ComponentProps<typeof PaperRevealAnimation>){
  const canvas=useRef<HTMLCanvasElement>(null);
  const [ready,setReady]=useState(false);
  const reduced=useReducedMotion();
  useEffect(()=>{
    if(reduced || !canvas.current)return;
    let cancelled=false;let dispose:(()=>void)|undefined;
    const target=canvas.current;
    const lost=()=>setReady(false);
    target.addEventListener('webglcontextlost',lost);
    // Lazy loading keeps first-screen and public assets unchanged.
    import('./reveal-scene.js').then(({createRecipientReveal})=>{
      if(!cancelled&&canvas.current)dispose=createRecipientReveal(canvas.current,()=>setReady(true));
    }).catch(()=>{});
    return()=>{cancelled=true;target.removeEventListener('webglcontextlost',lost);dispose?.()};
  },[reduced]);
  return <div className="relative">
    <PaperRevealAnimation {...props}/>
    {!reduced&&<canvas ref={canvas} aria-hidden="true" className="absolute inset-0 w-full h-full pointer-events-none" style={{opacity:ready?1:0,background:ready?'#faf9f7':'transparent',transition:'opacity 120ms'}}/>}
  </div>
}
