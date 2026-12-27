import React, { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { TEMPLATES } from '../../data/mockData';
import { LetterTemplate, LetterType, TemplateCategory } from '../../types/letter';
import { AtelierPaper } from '../atelier/AtelierPaper';
import { atelierDesigns } from '../atelier/designs';
import Footer23 from '../ui/index';
import { KineticTextReveal } from '../ui/kinetic-text-reveal';
import './LandingV2.css';

interface LandingScenesProps {
  onSelectLetterType: (type: LetterType) => void;
  onSelectStationery?: (template: LetterTemplate) => void;
  onStartWriting: () => void;
  onExploreHowItWorks?: () => void;
  onNavigateLegal?: (view: 'cookies' | 'privacy' | 'terms') => void;
  onNavigateArchive?: () => void;
  onOpenBureau?: () => void;
  onOpenCookiePreferences?: () => void;
}
const collection = TEMPLATES.filter(t => !!atelierDesigns[t.id]);
const featured = ['love-letter', 'vintage-postcard', 'personal-diary', 'midnight-archive', 'pressed-flowers'];
const screens = [
  { name: 'Your bureau', file: 'bureau-shot.jpg', desc: 'See upcoming deliveries, past letters and drafts at a glance.', action: 'Explore the bureau' },
  { name: 'Writing desk', file: 'composer-shot.jpg', desc: 'Write on beautiful stationery and preview your letter before sealing it.', action: 'Open the writing desk' },
  { name: 'Delivery tracking', file: 'tracking-shot.jpg', desc: 'Follow the scheduled arrival and recipient verification details.', action: 'View your archive' },
];
const occasions: { id: string; title: string; detail: string; type: LetterType }[] = [
  { id: 'love-letter', title: 'For someone you love', detail: 'Anniversaries, long-distance love, and the words you haven’t said.', type: 'LOVE' },
  { id: 'birthday', title: 'For a day that matters', detail: 'Birthdays, graduations, milestones and congratulations.', type: 'BIRTHDAY' },
  { id: 'future-letter', title: 'For your future self', detail: 'Time capsules, memories and promises to keep.', type: 'FUTURE LETTER' },
];
const workflow = [
  { title: 'Write something personal', copy: 'Choose stationery, write your letter and optionally include a voice or video message.', symbol: '✎' },
  { title: 'Choose the moment', copy: 'Enter the recipient’s email, set your delivery date, and choose their verification method.', symbol: '48h' },
  { title: 'Let it travel', copy: 'Seal your letter and let the scheduled delivery do the waiting for you.', symbol: '✉' },
  { title: 'Open at the right time', copy: 'After the waiting period, your recipient can open their letter from the delivery link.', symbol: '✓' },
];
const security = [
  ['Held until delivery', 'The letter is scheduled with a minimum 48-hour wait. Recipient access is governed by the delivery time.'],
  ['Recipient verification', 'Choose a delivery link, one-time passcode or secret passphrase for unsealing.'],
  ['Account and media controls', 'Email or Google sign-in, hashed passwords, access controls, rate limits and private media handling.'],
  ['Your data, your choice', 'Manage notification preferences, export correspondence or request account deletion.'],
];

function Reveal({ children, index = 0, className = '' }: { children: React.ReactNode; index?: number; className?: string }) {
  const reduced = useReducedMotion();
  return <motion.div className={className} initial={reduced ? false : { opacity: 0, y: 26, filter: 'blur(4px)' }} whileInView={{ opacity: 1, y: 0, filter: 'blur(0px)' }} viewport={{ once: true, amount: 0.12 }} transition={{ duration: reduced ? 0 : .65, delay: reduced ? 0 : Math.min(index, 4) * .08 }}>{children}</motion.div>;
}

export function LandingScenes({ onSelectLetterType, onSelectStationery, onStartWriting, onExploreHowItWorks, onNavigateLegal, onNavigateArchive, onOpenBureau, onOpenCookiePreferences }: LandingScenesProps) {
  const [screen, setScreen] = useState(0);
  const [all, setAll] = useState(false);
  const [filter, setFilter] = useState<'ALL' | TemplateCategory>('ALL');
  const productRef = useRef<HTMLElement>(null);
  const pinRef = useRef<HTMLDivElement>(null);
  const manualY = useRef<number | null>(null);
  const reduced = useReducedMotion();
  const gallery = all ? collection.filter(t => filter === 'ALL' || t.category === filter) : featured.map(id => collection.find(t => t.id === id)!).filter(Boolean);
  const select = (template: LetterTemplate) => onSelectStationery ? onSelectStationery(template) : onStartWriting();

  useEffect(() => {
    if (reduced) return;
    let raf = 0;
    const tick = () => {
      raf = 0;
      const el = productRef.current, pin = pinRef.current;
      if (!el || !pin || innerWidth < 900 || innerHeight < 650) return;
      const rect = el.getBoundingClientRect();
      const travel = Math.max(1, el.offsetHeight - pin.offsetHeight);
      const progress = Math.max(0, Math.min(1, (105 - rect.top) / travel));
      pin.style.setProperty('--chapter-progress', String(progress));
      if (manualY.current !== null && Math.abs(scrollY - manualY.current) > 180) manualY.current = null;
      if (manualY.current === null && rect.top < innerHeight / 2 && rect.bottom > 120) setScreen(Math.min(2, Math.floor(progress * 3.00001)));
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(tick); };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll); onScroll();
    return () => { cancelAnimationFrame(raf); window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onScroll); };
  }, [reduced]);

  return <>
    <div className="ol-v2">
      <section id="how-it-works-section" className="ol-section">
        <div className="ol-container ol-split ol-head">
          <h2><KineticTextReveal text="For the things a text message can't say." /></h2>
          <Reveal><p className="ol-lead">Old Letters is a digital correspondence desk. Write a personal letter, choose when it arrives, and let someone open it at exactly the right moment.</p><div className="ol-actions"><button className="ol-primary" onClick={onStartWriting}>Write your first letter</button><button className="ol-text" onClick={() => productRef.current?.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth' })}>See the writing desk</button></div></Reveal>
        </div>
        <div id="letter-types" className="ol-container ol-occasion-grid">
          {occasions.map((o,i) => <Reveal key={o.id} index={i}><button className={'ol-occasion style-'+o.id} onClick={() => { const t = collection.find(t=>t.id===o.id); t && onSelectStationery ? select(t) : onSelectLetterType(o.type); }}><div className="stationery-art"><AtelierPaper template={collection.find(t=>t.id===o.id)!} mini /></div><strong>{o.title}</strong><span>{o.detail}</span></button></Reveal>)}
        </div>
      </section>
      <section className="ol-section ol-product" ref={productRef}>
        <div className="ol-container ol-product-pin" ref={pinRef}>
          <div className="ol-split ol-head"><h2><KineticTextReveal text="Your correspondence, beautifully organized." /></h2><p className="ol-lead">Explore your bureau, writing desk and delivery tracking.</p></div>
          <div className="ol-tabs" role="tablist" aria-label="Product preview">{screens.map((s,index) => <button key={s.name} role="tab" aria-selected={index===screen} onClick={() => { manualY.current = scrollY; setScreen(index); }} className={index===screen?'active':''}>{s.name}</button>)}</div>
          <div className="ol-preview-stage"><div className="ol-preview-frame"><div className="ol-browser-bar"><span>● ● ●</span><span>Interface design preview</span><span>Old Letters</span></div><motion.img key={screen} src={'/stationery/'+screens[screen].file} alt={screens[screen].name+' design preview with sample data'} loading="lazy" decoding="async" initial={reduced?false:{opacity:.4,x:20}} animate={{opacity:1,x:0}} transition={{duration:reduced?0:.55}} /></div></div>
          <div className="ol-preview-caption"><p>{screens[screen].desc}</p><button className="ol-primary" onClick={screen===0?onOpenBureau||onNavigateArchive:screen===1?onStartWriting:onNavigateArchive}>{screens[screen].action}</button></div>
        </div>
      </section>
      <section className="ol-section ol-workflow"><div className="ol-container">
        <div className="ol-split ol-head"><h2><KineticTextReveal text="From your desk. To their inbox." /></h2><p className="ol-lead">No physical postage or address required. Send a digital letter to an email address. Old Letters takes care of the wait.</p></div>
        <div className="ol-workflow-grid">{workflow.map((step,i)=><Reveal key={step.title} index={i}><article><div className="ol-workflow-art" aria-hidden="true"><span>{step.symbol}</span></div><h3>{step.title}</h3><p>{step.copy}</p></article></Reveal>)}</div>
      </div></section>
      <section id="stationery" className="ol-section"><div className="ol-container"><div className="ol-split ol-head"><div><h2><KineticTextReveal text="A letter should feel like yours." /></h2><p className="ol-lead">22 distinct stationery styles. Find the right one for your story.</p></div><button className="ol-outline ol-end" onClick={()=>{setAll(!all);setFilter('ALL');}}>{all?'Show curated collection':'Browse all stationery'}</button></div>
        {all && <div className="ol-tabs ol-filters" aria-label="Filter stationery">{(['ALL',...new Set(collection.map(t=>t.category))] as ('ALL'|TemplateCategory)[]).map(c=><button key={c} className={filter===c?'active':''} aria-pressed={filter===c} onClick={()=>setFilter(c)}>{c==='ALL'?'All styles':c[0]+c.slice(1).toLowerCase()}</button>)}</div>}
        <div className={all?'gallery-grid ol-cards':'editorial-gallery ol-cards'}>{gallery.map((t,i)=><Reveal key={t.id} index={i} className="ol-gallery-reveal"><button className={'stationery-card style-'+t.id} onClick={()=>select(t)}><div className="stationery-art"><AtelierPaper template={t} mini /></div><div className="stationery-meta"><div><h3>{t.name}</h3><span>{t.category.toLowerCase()}</span></div></div></button></Reveal>)}</div>
      </div></section>
      <section className="ol-section ol-security"><div className="ol-container ol-split"><div><h2><KineticTextReveal text="Private by design. Clear by choice." /></h2><p className="ol-lead">A letter is personal. Understand how account access, recipient verification and scheduled delivery work before you send.</p><button className="ol-text" onClick={()=>onNavigateLegal?.('privacy')}>Read privacy and security details</button></div><div className="ol-security-list">{security.map(([title,copy],i)=><Reveal key={title} index={i}><article><h3>{title}</h3><p>{copy}</p></article></Reveal>)}</div></div></section>
      <section className="ol-section"><div className="ol-container ol-split"><h2><KineticTextReveal text="Before you write." /></h2><div className="ol-faq">{[['Is this a physical letter or a digital letter?','It is digital. Your recipient receives an email and opens the letter in their browser.'],['Do I have to wait 48 hours?','Yes. Choose a scheduled delivery at least 48 hours away.'],['Can I send a voice or video message?','Optional voice and video enclosures are available on the real writing desk.'],['Can the recipient read it early?','Recipient access is controlled by the scheduled delivery time and your chosen verification method.']].map(([q,a])=><details key={q}><summary>{q}</summary><p>{a}</p></details>)}</div></div></section>
    </div>
    <Footer23 brandName="OLD-LETTERS" ctaHeading="Some things are easier to write than say." ctaSubtitle="A digital correspondence service restoring intentional tempo, physical wax unsealing, and meaningful connection." getDemoLabel="HOW IT WORKS" signInLabel="WRITE A LETTER" onWriteClick={onStartWriting} onHowItWorksClick={onExploreHowItWorks} onNavigateLegal={onNavigateLegal} onNavigateArchive={onNavigateArchive} onSelectStationery={(id)=>{const t=collection.find(x=>x.id===id);if(t)select(t);}} onOpenCookiePreferences={onOpenCookiePreferences} />
  </>;
}
