import React from 'react';

interface PaperRevealAnimationProps {
  greeting?: string;
  content?: string;
  senderName?: string;
  recipientName?: string;
}

/**
 * A lightweight CSS 3D paper reveal inspired by the folded-paper reference.
 * Keeps the reveal local to the recipient experience without shipping WebGL.
 */
export const PaperRevealAnimation: React.FC<PaperRevealAnimationProps> = ({
  greeting,
  content,
  senderName,
  recipientName,
}) => {
  const excerpt = (content || '').replace(/\s+/g, ' ').trim().slice(0, 150);

  return (
    <div className="ol-paper-reveal" role="status" aria-label="Unfolding your letter">
      <style>{`
        .ol-paper-reveal { width: min(78vw, 340px); aspect-ratio: 0.76; position: relative; perspective: 1500px; isolation: isolate; }
        .ol-paper-reveal__sheet { position: absolute; inset: 0; overflow: hidden; background: linear-gradient(112deg,#fffefa 0%,#f8f4e9 48%,#fffdf7 100%); border: 1px solid #e7dfcf; box-shadow: 0 30px 70px -28px rgba(40,35,24,.32), 0 8px 20px rgba(40,35,24,.10); color: #33413b; }
        .ol-paper-reveal__grain { position:absolute; inset:0; opacity:.24; pointer-events:none; background-image: repeating-linear-gradient(0deg,rgba(124,105,73,.035) 0,rgba(124,105,73,.035) 1px,transparent 1px,transparent 4px); }
        .ol-paper-reveal__copy { position:absolute; inset: 18% 11%; display:flex; flex-direction:column; justify-content:center; gap:14px; text-align:left; opacity:0; animation:ol-paper-copy 420ms ease 1.45s forwards; font-family:Georgia,serif; }
        .ol-paper-reveal__eyebrow { font: 9px/1.4 ui-monospace,monospace; letter-spacing:.22em; text-transform:uppercase; color:#8b887b; }
        .ol-paper-reveal__greeting { font: italic 20px/1.25 Georgia,serif; color:#244f48; }
        .ol-paper-reveal__excerpt { font: 12px/1.7 Georgia,serif; color:#65675e; max-height:76px; overflow:hidden; }
        .ol-paper-reveal__signature { font: italic 13px Georgia,serif; color:#244f48; }
        .ol-paper-reveal__fold { position:absolute; left:0; width:100%; height:33.333%; background:linear-gradient(110deg,#fffefa,#f5f0e5); border:1px solid rgba(180,166,139,.34); backface-visibility:visible; transform-style:preserve-3d; }
        .ol-paper-reveal__fold--top { top:0; z-index:3; transform-origin:50% 100%; transform:rotateX(-180deg); animation:ol-paper-top 900ms cubic-bezier(.2,.75,.25,1) 120ms forwards; box-shadow:0 10px 22px rgba(52,44,29,.10); }
        .ol-paper-reveal__fold--bottom { bottom:0; z-index:2; transform-origin:50% 0%; transform:rotateX(180deg); animation:ol-paper-bottom 950ms cubic-bezier(.2,.75,.25,1) 650ms forwards; box-shadow:0 -10px 22px rgba(52,44,29,.08); }
        .ol-paper-reveal__crease { position:absolute; left:0; right:0; height:1px; background:rgba(150,132,99,.42); box-shadow:0 2px 7px rgba(88,72,46,.12); z-index:4; }
        .ol-paper-reveal__crease--top { top:33.333%; } .ol-paper-reveal__crease--bottom { top:66.666%; }
        @keyframes ol-paper-copy { to { opacity:1; } }\n        @keyframes ol-paper-top { to { transform:rotateX(0deg); } }
        @keyframes ol-paper-bottom { to { transform:rotateX(0deg); } }
        @media (prefers-reduced-motion:reduce) { .ol-paper-reveal__fold--top,.ol-paper-reveal__fold--bottom { animation:none; transform:none; } }
      `}</style>
      <div className="ol-paper-reveal__sheet">
        <div className="ol-paper-reveal__grain" />
        <div className="ol-paper-reveal__copy">
          <span className="ol-paper-reveal__eyebrow">A letter, finally delivered</span>
          <span className="ol-paper-reveal__greeting">{greeting || `Dear ${recipientName || 'you'},`}</span>
          <span className="ol-paper-reveal__excerpt">{excerpt || 'Some words are worth waiting for. Your correspondence is ready to be read.'}</span>
          <span className="ol-paper-reveal__signature">With care, {senderName || 'Your correspondent'}</span>
        </div>
        <div className="ol-paper-reveal__fold ol-paper-reveal__fold--top"><div className="ol-paper-reveal__grain" /></div>
        <div className="ol-paper-reveal__fold ol-paper-reveal__fold--bottom"><div className="ol-paper-reveal__grain" /></div>
        <div className="ol-paper-reveal__crease ol-paper-reveal__crease--top" />
        <div className="ol-paper-reveal__crease ol-paper-reveal__crease--bottom" />
      </div>
    </div>
  );
};

export default PaperRevealAnimation;
