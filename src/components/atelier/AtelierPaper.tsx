import React from 'react';
import { LetterAttachment, LetterTemplate } from '../../types/letter';
import { atelierDesigns } from './designs';
import './atelier.css';

interface Props {
  template: LetterTemplate;
  mini?: boolean;
  date?: string;
  greeting?: string;
  content?: string;
  signoff?: string;
  senderName?: string;
  signature?: string;
  recipientName?: string;
  attachments?: LetterAttachment[];
  className?: string;
  isEditing?: boolean;
  onDateChange?: (date: string) => void;
  onGreetingChange?: (greeting: string) => void;
  onContentChange?: (content: string) => void;
  onSignoffChange?: (signoff: string) => void;
  onSenderChange?: (sender: string) => void;
  onUploadPhoto?: () => void;
}

/** A print composition shared by the gallery, real composer and received letter.
 *  User-provided words are normal React text nodes, never interpreted as HTML.
 */
export function AtelierPaper({ template, mini = false, date = '', greeting = '', content = '', signoff = '', senderName = '', signature, recipientName = '', attachments = [], className = '', isEditing = false, onDateChange, onGreetingChange, onContentChange, onSignoffChange, onSenderChange, onUploadPhoto }: Props) {
  const [layout, opening, sample, closing, title] = atelierDesigns[template.id] || atelierDesigns['ivory-classic'];
  const actualGreeting = mini ? opening : greeting || (recipientName ? `Dear ${recipientName},` : 'Dear Recipient,');
  const actualSender = mini ? 'Alex' : senderName || 'Your Name';
  const actualSignoff = mini ? closing : signoff;
  const actualBody = mini ? sample : content;

  const message = <div className="ap-message">
    {!mini && date && !isEditing && <div className="ap-letter-date">{date}</div>}
    {isEditing && <input className="ap-edit" aria-label="Letter date" value={date} onChange={e => onDateChange?.(e.target.value)} />}
    {isEditing ? <input className="greeting ap-edit" aria-label="Greeting" value={greeting} placeholder={actualGreeting} onChange={e => onGreetingChange?.(e.target.value)} /> : <div className="greeting">{actualGreeting}</div>}
    {isEditing ? <textarea aria-label="Your letter" className="letter-copy ap-edit" rows={7} value={content} placeholder="Write your letter…" onChange={e => onContentChange?.(e.target.value)} /> : <div className="letter-copy">{actualBody || <span className="ap-placeholder">Your words will appear here.</span>}</div>}
    {!mini && attachments.length > 0 && <div className="ap-attachments">{attachments.map(att => <figure key={att.id}><img src={att.url} alt={att.caption || 'Attached keepsake'} referrerPolicy="no-referrer" loading="lazy" decoding="async" />{att.caption && <figcaption>{att.caption}</figcaption>}</figure>)}</div>}
    {isEditing && onUploadPhoto && <button type="button" className="ap-upload" onClick={onUploadPhoto}>Enclose photo</button>}
    <div className="signoff">{isEditing ? <><input className="ap-edit" aria-label="Signoff" value={signoff} onChange={e => onSignoffChange?.(e.target.value)} placeholder="With affection," /><input className="ap-edit" aria-label="Sender name" value={senderName} onChange={e => onSenderChange?.(e.target.value)} placeholder="Your name" /></> : <>{actualSignoff && <>{actualSignoff}<br /></>}<i style={signature?{fontFamily:'cursive',fontSize:'1.35em'}:undefined}>{!mini&&signature?signature:actualSender}</i></>}</div>
  </div>;
  const h = (v = title, cl = 'ap-title') => <div className={cl}>{v}</div>;
  const art = (n: number, cl = '') => <div className={`ap-art art-${n} ${cl}`} aria-hidden="true" />;
  const meta = (v: string) => <div className="ap-meta">{v}</div>;
  const panel = (v: React.ReactNode) => <div className="ap-content">{v}</div>;
  const line = <span className="ap-rule" aria-hidden="true" />;
  let print: React.ReactNode;
  switch (layout) {
    case 'monogram': print = <>{art(1,'ap-marble')}{panel(<><div className="ap-formal-head"><div className="ap-monogram" aria-hidden="true">OL<span>✦</span></div>{meta('PERSONAL CORRESPONDENCE')}</div>{line}{message}<div className="ap-formal-foot">OLD LETTERS</div></>)}</>; break;
    case 'celestial': print = <>{art(2,'ap-sky')}{panel(<>{meta('A LETTER IN THE NIGHT')}{h()}{message}</>)}</>; break;
    case 'manuscript': print = <>{art(3,'ap-parchment')}{panel(<>{meta('CORRESPONDENCE')}{h()}{line}{message}<span className="ap-seal" aria-hidden="true">OL</span></>)}</>; break;
    case 'rose-card': print = <><div className="ap-rose-cover">{art(4)}{h('With love','ap-cover-title')}</div>{panel(message)}</>; break;
    case 'love-folio': print = <>{art(5,'ap-damask')}<div className="ap-love-inset"><div className="ap-love-frame"><div className="ap-love-heart" aria-hidden="true">♥</div>{h()}{message}</div></div></>; break;
    case 'quiet-note': print = <><div className="ap-quiet-art">{art(6)}</div>{panel(<>{h()}{line}{message}</>)}</>; break;
    case 'gratitude': print = <><div className="ap-thanks-cover">{art(7)}{h('Thank\nyou.','ap-cover-title')}</div>{panel(message)}</>; break;
    case 'celebration': print = <><div className="ap-birthday-cover">{art(8)}{h('Happy\nbirthday!','ap-cover-title')}</div>{panel(message)}</>; break;
    case 'honours': print = <div className="ap-certificate-frame">{art(9,'ap-laurel')}{h()}{meta('A MOMENT TO BE PROUD OF')}{message}</div>; break;
    case 'growth': print = <>{art(10,'ap-growth-art')}{panel(<>{h()}{message}</>)}</>; break;
    case 'farewell': print = <><div className="ap-farewell-art">{art(11)}{h()}</div>{panel(message)}</>; break;
    case 'editorial': print = <><div className="ap-editorial-spine">{art(12)}{meta('OLD LETTERS')}</div>{panel(<>{h()}{line}{message}</>)}</>; break;
    case 'aerogram': print = <><div className="ap-air-border"/><div className="ap-air-head">{meta('PAR AVION / AIR MAIL')}{art(13,'ap-air-stamp')}</div>{panel(<>{message}<div className="ap-air-foot">Across the miles <span>✈</span></div></>)}</>; break;
    case 'typed': print = <><div className="ap-type-top">{art(14)}{meta('DICTATED BY THE HEART')}</div>{panel(<>{h('To: '+(mini?'Maya':recipientName || 'a friend'))}{message}<div className="ap-typed-end">— END —</div></>)}</>; break;
    case 'notebook': print = <><div className="ap-notebook-cover">{art(16)}{h('Small\nmoments','ap-cover-title')}{meta('A PERSONAL DIARY')}</div><span className="ap-spine" />{panel(<>{meta('TODAY')}{message}</>)}</>; break;
    case 'postcard': print = <><div className="ap-postcard-face">{art(15)}{h()}</div>{panel(<><div className="ap-postcard-top">{meta('POST CARD')}{art(13,'ap-postage')}</div>{message}</>)}</>; break;
    case 'memory-print': print = <><div className="ap-memory-image">{art(11)}<span>One day, somewhere.</span></div>{panel(<>{h()}{message}</>)}</>; break;
    case 'specimen': print = <><div className="ap-specimen-art">{art(16)}{meta('BOTANICAL ARCHIVE')}</div>{panel(<>{h()}{line}{message}</>)}</>; break;
    case 'ticket': print = <><div className="ap-ticket-side">{meta('TIME CAPSULE')}{h('Open\nlater')}<div className="ap-perf" aria-hidden="true"/><div className="ap-barcode" aria-hidden="true"/></div>{panel(<>{h('For another day','ap-subject')}{message}</>)}</>; break;
    case 'wildflower': print = <>{art(16,'ap-wildflower-margin')}{panel(<>{h()}{line}{message}</>)}</>; break;
    case 'classified': print = <><div className="ap-classified-tab">SEALED CORRESPONDENCE</div>{panel(<><div className="ap-private-mark"><span aria-hidden="true">◈</span>{meta('PRIVATE & CONFIDENTIAL')}</div>{h()}{message}<div className="ap-private-foot">FOR THE RECIPIENT ONLY</div></>)}</>; break;
    case 'future': print = <><div className="ap-future-head">{art(11)}{meta('A MESSAGE THROUGH TIME')}{h()}</div>{panel(message)}<div className="ap-future-foot"><span>WRITTEN TODAY</span><span>OPENED LATER</span></div></>; break;
    default: print = panel(message);
  }
  return <div className={`paper atelier-paper ${mini ? 'mini' : 'large'} ap-${layout} ${className}`} data-layout={layout}>{print}</div>;
}
