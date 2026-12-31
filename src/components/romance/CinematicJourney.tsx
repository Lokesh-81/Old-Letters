import React,{useEffect,useRef,useState} from 'react';
import {LetterScene} from './LetterScene';
import {JOURNEY_STOPS} from './journeyMotion';
import {ArrowUpRight,ChevronRight,PenLine,LockKeyhole,MailOpen} from 'lucide-react';
const chapters=[
 {name:'Write',title:'Put your heart on paper.',copy:'Write what you really mean on a design that feels like you.',icon:PenLine},
 {name:'Seal',title:'Let the moment wait.',copy:'Choose when your digital letter arrives, at least 48 hours from now. Seal it and send it into the future.',icon:LockKeyhole},
 {name:'Arrive',title:'Make a moment last.',copy:'When the day comes, they receive a private link and open the letter at their own pace.',icon:MailOpen}
];
export function CinematicJourney({onSampleDelivery}:{onSampleDelivery:()=>void}){
 const section=useRef<HTMLElement>(null),pin=useRef<HTMLDivElement>(null),progress=useRef(0);
 const [chapter,setChapter]=useState(0);
 useEffect(()=>{
 let frame=0;
 const apply=(p:number)=>{progress.current=p;pin.current?.style.setProperty('--journey-progress',String(p));setChapter(p<.34?0:p<.67?1:2);};
 const calculate=()=>{frame=0;const el=section.current,sticky=pin.current;if(!el||!sticky||el.closest('[data-film-active="true"]'))return;const top=parseFloat(getComputedStyle(sticky).top)||0;const travel=Math.max(1,el.offsetHeight-sticky.offsetHeight);apply(Math.max(0,Math.min(1,(top-el.getBoundingClientRect().top)/travel)));};
 const film=(e:Event)=>apply((e as CustomEvent<number>).detail);
 const handle=()=>{if(!frame)frame=requestAnimationFrame(calculate)};
 addEventListener('scroll',handle,{passive:true});addEventListener('resize',handle);
 const el=section.current;el?.addEventListener('r-film-frame',film);const ro=new ResizeObserver(handle);if(el)ro.observe(el);
 calculate();return()=>{cancelAnimationFrame(frame);removeEventListener('scroll',handle);removeEventListener('resize',handle);el?.removeEventListener('r-film-frame',film);ro.disconnect()};
 },[]);
 const jump=(i:number)=>{
 const el=section.current,sticky=pin.current;if(!el||!sticky)return;
 const film=el.closest<HTMLElement>('[data-film-active="true"]');
 if(film){const nav=document.querySelector<HTMLElement>('.ol-nav')?.offsetHeight||0;const start=window.scrollY+film.getBoundingClientRect().top-nav;const travel=Number(film.dataset.filmTravel)||1;window.scrollTo({top:start+travel*(2+JOURNEY_STOPS[i]*2)/8,behavior:'smooth'});return;}
 const top=parseFloat(getComputedStyle(sticky).top)||0;const start=window.scrollY+el.getBoundingClientRect().top-top;const to=start+(el.offsetHeight-sticky.offsetHeight)*JOURNEY_STOPS[i];if(matchMedia('(prefers-reduced-motion: reduce)').matches){progress.current=JOURNEY_STOPS[i];setChapter(i);sticky.style.setProperty('--journey-progress',String(progress.current));}else window.scrollTo({top:to,behavior:'smooth'});
 };
 return <section className="r-cinema-section" ref={section} aria-label="The journey of a letter">
 <div className="r-cinema-pin" data-chapter={chapter} ref={pin}>
 <div className="r-cinema-scene"><LetterScene progressRef={progress}/></div>
 <div className="r-cinema-vignette" aria-hidden="true"/>
 <div className="r-cinema-content">
 <p className="r-cinema-overline">The journey of a letter</p>
 <div className="r-chapter-text" key={chapter}><h2>{chapters[chapter].title}</h2><p>{chapters[chapter].copy}</p></div>
 <button className="r-button r-cinema-cta" onClick={onSampleDelivery}>Open a sample letter <ArrowUpRight size={18}/></button>
 </div>
 <div className="r-cinema-bottom"><div className="r-cinema-tabs" role="group" aria-label="Letter journey chapters">{chapters.map((c,i)=>{const Icon=c.icon;return <button key={c.name} type="button" className={chapter===i?'active':''} aria-pressed={chapter===i} onClick={()=>jump(i)}><Icon size={17}/><span>{c.name}</span>{chapter===i&&<ChevronRight size={16}/>}</button>})}</div><div className="r-cinema-progress" aria-hidden="true"><span/></div><span className="r-cinema-hint">Scroll to unfold the story</span></div>
 </div>
 </section>;
}
