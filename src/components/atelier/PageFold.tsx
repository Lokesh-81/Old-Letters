import { useEffect, useRef } from 'react';
import { useReducedMotion } from 'framer-motion';
import './PageFold.css';

interface FoldRenderer { start(): void; stop(): void; dispose(): void }

/** Lightweight WebGL paper surface; CSS is a complete fallback on unsupported GPUs. */
export function PageFold({ view, enabled }: { view: string; enabled: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<FoldRenderer | null>(null);
  const previousView = useRef(view);
  const reduced = useReducedMotion();

  useEffect(() => {
    if (reduced || !enabled || !canvas.current) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      import('./fold-scene.js').then(({ createFoldRenderer }) => {
        if (cancelled || !canvas.current) return;
        renderer.current = createFoldRenderer(canvas.current);
      }).catch(() => {});
    }, 1800);
    return () => { cancelled = true; clearTimeout(timer); renderer.current?.dispose(); renderer.current = null; };
  }, [enabled, reduced]);

  useEffect(() => {
    const changed = previousView.current !== view;
    previousView.current = view;
    if (!enabled || !changed || reduced || !root.current || !sheet.current || !sheet.current.animate) return;
    const element = root.current;
    element.classList.add('is-folding');
    renderer.current?.start();
    const anim = sheet.current.animate([
      { transform: 'translateX(-105%) rotateY(-12deg)', clipPath: 'polygon(0 0,100% 0,91% 100%,0 100%)', offset: 0 },
      { transform: 'translateX(0) rotateY(0deg)', clipPath: 'polygon(0 0,100% 0,100% 100%,0 100%)', offset: .42 },
      { transform: 'translateX(107%) rotateY(12deg)', clipPath: 'polygon(0 0,100% 0,100% 100%,8% 100%)', offset: 1 },
    ], { duration: 740, easing: 'cubic-bezier(.76,0,.24,1)', fill: 'both' });
    const stop = () => { element.classList.remove('is-folding'); renderer.current?.stop(); };
    anim.finished.then(stop, stop);
    return () => { anim.cancel(); stop(); };
  }, [view, enabled, reduced]);

  return <div className="ol-page-fold" ref={root} aria-hidden="true"><div className="ol-fold-sheet" ref={sheet}><canvas ref={canvas}/><div className="ol-fold-crease"/></div></div>;
}
