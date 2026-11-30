import React, { useEffect, useRef, useState } from 'react';

interface PaperRevealProps {
  children: React.ReactNode;
}

/**
 * Scroll-controlled three-panel paper reveal inspired by the Driftime paper
 * study. The real letter stays in the DOM underneath the folding paper faces.
 */
export const PaperReveal: React.FC<PaperRevealProps> = ({ children }) => {
  const sectionRef = useRef<HTMLElement | null>(null);
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      setProgress(1);
      return;
    }

    let frame = 0;
    const updateProgress = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = section.getBoundingClientRect();
        const start = window.innerHeight * 0.18;
        const travel = Math.max(1, rect.height - window.innerHeight * 0.82);
        const next = Math.min(1, Math.max(0, (start - rect.top) / travel));
        setProgress((current) => Math.abs(current - next) > 0.004 ? next : current);
      });
    };

    updateProgress();
    window.addEventListener('scroll', updateProgress, { passive: true });
    window.addEventListener('resize', updateProgress);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', updateProgress);
      window.removeEventListener('resize', updateProgress);
    };
  }, []);

  const topAngle = -178 * progress;
  const bottomAngle = 178 * progress;
  const middleOpacity = Math.max(0, 1 - progress * 1.18);

  const paperFace: React.CSSProperties = {
    backgroundColor: '#f5f0e6',
    backgroundImage: 'linear-gradient(135deg, rgba(255,255,255,.55), rgba(226,214,192,.28)), repeating-linear-gradient(0deg, rgba(125,102,72,.035) 0px, rgba(125,102,72,.035) 1px, transparent 1px, transparent 5px)',
    borderColor: 'rgba(142, 119, 86, .26)',
    backfaceVisibility: 'hidden',
    WebkitBackfaceVisibility: 'hidden',
    transformStyle: 'preserve-3d',
  };

  return (
    <section ref={sectionRef} className="relative min-h-[155vh]">
      <div className="sticky top-[7vh]">
        <div className="relative mx-auto w-full max-w-3xl">
          <div className="relative z-0">{children}</div>

          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-20 grid grid-rows-3"
            style={{ perspective: '1400px', perspectiveOrigin: '50% 50%' }}
          >
            <div
              className="relative border border-b-0 shadow-[0_12px_24px_rgba(61,45,25,.12)]"
              style={{
                ...paperFace,
                transformOrigin: '50% 0%',
                transform: `rotateX(${topAngle}deg)`,
                boxShadow: progress > 0.02 ? '0 12px 24px rgba(61,45,25,.12)' : '0 2px 5px rgba(61,45,25,.05)',
              }}
            >
              <div className="absolute inset-x-8 bottom-5 h-px bg-[#9b8667]/20" />
              <div className="absolute right-7 top-5 h-9 w-9 rounded-full border border-[#9b8667]/25 opacity-60" />
            </div>

            <div
              className="relative border-x border-y shadow-[0_8px_18px_rgba(61,45,25,.10)]"
              style={{
                ...paperFace,
                opacity: middleOpacity,
                transform: `translateZ(2px) scaleY(${0.985 + progress * 0.015})`,
                boxShadow: 'inset 0 10px 16px -18px rgba(61,45,25,.65), inset 0 -10px 16px -18px rgba(61,45,25,.65)',
              }}
            >
              <div className="absolute inset-x-8 top-1/2 h-px -translate-y-1/2 bg-[#9b8667]/25" />
            </div>

            <div
              className="relative border border-t-0 shadow-[0_-12px_24px_rgba(61,45,25,.12)]"
              style={{
                ...paperFace,
                transformOrigin: '50% 100%',
                transform: `rotateX(${bottomAngle}deg)`,
                boxShadow: progress > 0.02 ? '0 -12px 24px rgba(61,45,25,.12)' : '0 -2px 5px rgba(61,45,25,.05)',
              }}
            >
              <div className="absolute inset-x-8 top-5 h-px bg-[#9b8667]/20" />
              <div className="absolute bottom-5 left-7 h-7 w-7 rounded-full border border-[#9b8667]/25 opacity-60" />
            </div>
          </div>

          <div className="pointer-events-none absolute -bottom-12 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap text-[9px] font-mono uppercase tracking-[0.28em] text-stone-400 transition-opacity duration-300" style={{ opacity: 1 - progress }}>
            Scroll gently to unfold
          </div>
        </div>
      </div>
    </section>
  );
};

export default PaperReveal;
