import React, { useState, useRef, useEffect } from 'react';
import './NavigationMotion.css';
import { PenLine } from 'lucide-react';
import { isAdminEmail, isUserAdminRole } from '../lib/admin';

export type AppView = 'landing' | 'composer' | 'archive' | 'how-it-works' | 'recipient' | 'cookies' | 'privacy' | 'terms' | 'profile' | 'admin' | 'not-found' | 'unsubscribe';

interface NavigationProps {
  currentView: AppView;
  onNavigate: (view: AppView) => void;
  onOpenAdmin?: () => void;
  onOpenAuth?: () => void;
  onOpenProfile?: () => void;
  onNavigateBureauTab?: (tab: 'overview' | 'sent' | 'received' | 'payments' | 'settings' | 'legal') => void;
  currentUser?: { id: string; email: string; fullName: string; role?: string } | null;
  onLogout?: () => void;
  onWriteClick?: () => void;
  isRecipientMode?: boolean;
}

export const Navigation: React.FC<NavigationProps> = ({
  currentView,
  onNavigate,
  onOpenAdmin,
  onOpenAuth,
  onOpenProfile,
  onNavigateBureauTab,
  currentUser,
  onLogout,
  onWriteClick,
  isRecipientMode = false,
}) => {
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const desktopNavRef = useRef<HTMLElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const [scrolled,setScrolled] = useState(false);
  const moveIndicator = (target?: HTMLElement | null) => {
    const nav=desktopNavRef.current, indicator=indicatorRef.current;
    if(!nav||!indicator)return;
    const link=target||nav.querySelector<HTMLElement>('[aria-current="page"]');
    if(!link){indicator.style.opacity='0';return;}
    indicator.style.width=link.offsetWidth+'px';
    indicator.style.transform='translate3d('+link.offsetLeft+'px,0,0)';
    indicator.style.opacity='1';
  };
  useEffect(()=>{
    if(isRecipientMode)return;
    let frame=0;
    const sync=()=>{frame=0;setScrolled(window.scrollY>72);};
    const onScroll=()=>{if(!frame)frame=requestAnimationFrame(sync)};
    const resize=()=>{moveIndicator();onScroll()};
    const navResize=new ResizeObserver(()=>moveIndicator());if(desktopNavRef.current)navResize.observe(desktopNavRef.current);
    addEventListener('scroll',onScroll,{passive:true});
    addEventListener('resize',resize);
    sync();
    return()=>{cancelAnimationFrame(frame);navResize.disconnect();removeEventListener('scroll',onScroll);removeEventListener('resize',resize)};
  },[isRecipientMode]);
  useEffect(()=>{
    moveIndicator();setMobileMenuOpen(false);setDropdownOpen(false);
  },[currentView,isRecipientMode]);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){if(mobileMenuOpen){setMobileMenuOpen(false);menuButtonRef.current?.focus();}if(dropdownOpen){setDropdownOpen(false);dropdownRef.current?.querySelector('button')?.focus();}}};
    document.addEventListener('keydown',key);
    return()=>document.removeEventListener('keydown',key);
  },[mobileMenuOpen,dropdownOpen]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  if (isRecipientMode) {
    return null;
  }

  const firstName = currentUser?.fullName?.split(' ')[0] || currentUser?.email.split('@')[0] || 'Correspondent';
  const isUserAdmin = Boolean(currentUser && (isAdminEmail(currentUser.email) || isUserAdminRole(currentUser.role)));

  const handleSelectMenu = (action: () => void) => {
    setDropdownOpen(false);
    action();
  };

  return (
    <header ref={headerRef} className="ol-nav sticky top-0 z-40 w-full" data-scrolled={scrolled} data-menu-open={mobileMenuOpen || dropdownOpen}>
      <div className="ol-nav-row mx-auto flex items-center justify-between">
        {/* Official Brand Logo */}
        <button
          type="button"
          onClick={() => onNavigate('landing')}
          className="ol-nav-logo transition-opacity hover:opacity-90 cursor-pointer select-none text-left py-1 flex items-center bg-transparent border-0 p-0"
          aria-label="OLD-LETTERS Home"
        >
          <img
            src="/logo.png"
            alt="OLD-LETTERS — Digital Correspondence Desk"
            width={240}
            height={80}
            style={{
              maxHeight: '44px',
              maxWidth: '240px',
              width: 'auto',
              height: 'auto',
              objectFit: 'contain',
              display: 'block',
            }}
            className="brand-logo-nav h-9 sm:h-11 w-auto max-w-[200px] sm:max-w-[240px] object-contain block shrink-0"
          />
        </button>

        {/* Clean nav links */}
        <nav
          ref={desktopNavRef} className="ol-nav-links hidden lg:flex items-center" aria-label="Main navigation"
          onPointerLeave={()=>moveIndicator()} onBlur={(e)=>{if(!e.currentTarget.contains(e.relatedTarget))moveIndicator()}}
          style={{ fontFamily: 'sans-serif' }}
        >
          {[
            { label: 'Write', view: 'composer' as const },
            { label: 'Archive', view: 'archive' as const },
            { label: 'How It Works', view: 'how-it-works' as const },
            { label: 'Delivery', view: 'recipient' as const },
          ].map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                if (item.view === 'composer' && onWriteClick) {
                  onWriteClick();
                } else {
                  onNavigate(item.view);
                }
              }}
              aria-current={currentView===item.view?'page':undefined}
              onPointerEnter={e=>moveIndicator(e.currentTarget)}
              onFocus={e=>moveIndicator(e.currentTarget)}
              className={`ol-nav-link flex min-h-10 items-center text-sm font-normal cursor-pointer ${currentView === item.view ? 'text-teal-900' : 'text-stone-700 hover:text-stone-900'}`}
            >
              {item.label}
            </button>
          ))}
          <span ref={indicatorRef} className="ol-nav-indicator" aria-hidden="true"/>
        </nav>

        {/* Primary CTA & User Auth */}
        <div className="flex items-center gap-2 sm:gap-3">
          {currentUser ? (
            <div className="relative" ref={dropdownRef}>
              <button
                type="button"
                onClick={() => setDropdownOpen(!dropdownOpen)}
                className="flex items-center gap-2 text-xs font-sans text-stone-800 bg-[#f4efe8] hover:bg-[#ede5da] px-3 sm:px-3.5 py-2 rounded-full border border-[#eae4da] transition-all cursor-pointer shadow-xs select-none max-w-[160px] sm:max-w-[220px]"
                aria-label={`Account menu for ${currentUser.fullName || currentUser.email}`}
                aria-expanded={dropdownOpen}
                aria-haspopup="true"
              >
                <span className="w-2 h-2 rounded-full bg-emerald-600 inline-block shrink-0"></span>
                <span className="font-serif tracking-wide text-stone-900 font-medium truncate">
                  Hi, {firstName}
                </span>
                <span className="text-[10px] text-stone-400 shrink-0">▾</span>
              </button>

              {/* Editorial Account Dropdown */}
              <div inert={!dropdownOpen} aria-hidden={!dropdownOpen} data-open={dropdownOpen} className="ol-account-menu absolute right-0 mt-2 w-56 max-w-[calc(100vw-2rem)] rounded-md bg-[#faf9f7] shadow-xl border border-[#eae4da] py-1.5 z-50 font-sans text-xs">
                  <div className="px-3.5 py-2.5 border-b border-stone-200/60 mb-1 bg-stone-50/50">
                    <p className="font-serif text-sm font-medium text-stone-900 truncate">{currentUser.fullName}</p>
                    <p className="text-[10px] text-stone-500 font-mono truncate">{currentUser.email}</p>
                  </div>

                  {/* 1. My Bureau */}
                  <button
                    type="button"
                    onClick={() =>
                      handleSelectMenu(() => {
                        onNavigateBureauTab?.('overview');
                        onNavigate('profile');
                      })
                    }
                    className="w-full text-left px-3.5 py-2 text-stone-800 hover:bg-stone-100/80 transition-colors flex items-center justify-between cursor-pointer font-medium"
                  >
                    <span>My Bureau</span>
                    <span className="text-[10px] font-mono text-stone-400">Overview</span>
                  </button>

                  {/* 2. My Letters */}
                  <button
                    type="button"
                    onClick={() =>
                      handleSelectMenu(() => {
                        onNavigateBureauTab?.('sent');
                        onNavigate('profile');
                      })
                    }
                    className="w-full text-left px-3.5 py-2 text-stone-700 hover:bg-stone-100/80 transition-colors flex items-center justify-between cursor-pointer"
                  >
                    <span>My Letters</span>
                    <span className="text-[10px] font-mono text-stone-400">Sent & Rcvd</span>
                  </button>

                  {/* 3. Payment History */}
                  <button
                    type="button"
                    onClick={() =>
                      handleSelectMenu(() => {
                        onNavigateBureauTab?.('payments');
                        onNavigate('profile');
                      })
                    }
                    className="w-full text-left px-3.5 py-2 text-stone-700 hover:bg-stone-100/80 transition-colors flex items-center justify-between cursor-pointer"
                  >
                    <span>Payment History</span>
                    <span className="text-[10px] font-mono text-stone-400">UPI</span>
                  </button>

                  {/* 4. Settings */}
                  <button
                    type="button"
                    onClick={() =>
                      handleSelectMenu(() => {
                        onNavigateBureauTab?.('settings');
                        onNavigate('profile');
                      })
                    }
                    className="w-full text-left px-3.5 py-2 text-stone-700 hover:bg-stone-100/80 transition-colors flex items-center justify-between cursor-pointer"
                  >
                    <span>Settings</span>
                  </button>

                  {/* 5. Privacy & Security */}
                  <button
                    type="button"
                    onClick={() =>
                      handleSelectMenu(() => {
                        onNavigateBureauTab?.('legal');
                        onNavigate('profile');
                      })
                    }
                    className="w-full text-left px-3.5 py-2 text-stone-700 hover:bg-stone-100/80 transition-colors flex items-center justify-between cursor-pointer"
                  >
                    <span>Privacy & Security</span>
                  </button>

                  {/* 6. Terms & Privacy */}
                  <button
                    type="button"
                    onClick={() =>
                      handleSelectMenu(() => {
                        onNavigate('terms');
                      })
                    }
                    className="w-full text-left px-3.5 py-2 text-stone-600 hover:bg-stone-100/80 transition-colors flex items-center justify-between cursor-pointer text-[11px]"
                  >
                    <span>Terms & Privacy</span>
                  </button>

                  {/* ADMIN BUREAU Desk for authenticated administrators only */}
                  {isUserAdmin && (
                    <button
                      type="button"
                      onClick={() =>
                        handleSelectMenu(() => {
                          if (onOpenAdmin) onOpenAdmin();
                          onNavigate('admin');
                        })
                      }
                      className="w-full text-left px-3.5 py-2 text-teal-950 hover:bg-teal-50 transition-colors cursor-pointer font-medium flex items-center justify-between border-t border-teal-100/60"
                    >
                      <span className="font-semibold text-teal-900">ADMIN BUREAU</span>
                      <span className="text-[10px] font-mono text-teal-800 bg-teal-100/80 px-1.5 py-0.5 rounded-xs">
                        Admin Desk
                      </span>
                    </button>
                  )}

                  <div className="border-t border-stone-200/60 my-1"></div>

                  {/* 7. Sign Out */}
                  {onLogout && (
                    <button
                      type="button"
                      onClick={() =>
                        handleSelectMenu(() => {
                          onLogout();
                        })
                      }
                      className="w-full text-left px-3.5 py-2 text-red-700 hover:bg-red-50/80 transition-colors cursor-pointer font-medium"
                    >
                      Sign Out
                    </button>
                  )}
                </div>
            </div>
          ) : (
            /* Public navigation when logged out */
            <>
              {onOpenAuth && (
                <button
                  type="button"
                  onClick={onOpenAuth}
                  className="ol-nav-signin flex min-h-10 items-center text-xs font-medium px-2.5 sm:px-3 py-1.5 cursor-pointer"
                >
                  Sign In
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (onWriteClick) {
                    onWriteClick();
                  } else {
                    onNavigate('composer');
                  }
                }}
                className="ol-nav-cta flex min-h-10 items-center rounded-sm bg-teal-900 px-4 sm:px-6 py-2 sm:py-2.5 text-xs sm:text-sm font-medium text-white shadow-[inset_0_1px_0_2px_rgba(255,255,255,0.10),inset_0_-1px_0_2px_rgba(0,0,0,0.12)] transition-[transform,background-color,box-shadow] duration-150 ease-out hover:bg-teal-800 hover:shadow-[0_2px_4px_rgba(20,83,45,0.25),0_6px_18px_rgba(20,83,45,0.22)] active:scale-[0.96] cursor-pointer"
                style={{ fontFamily: 'sans-serif' }}
              >
                <PenLine size={16} strokeWidth={1.7} aria-hidden="true"/><span>Write a Letter</span>
              </button>
            </>
          )}

          {/* Mobile hamburger menu toggle */}
          <button
            type="button"
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            ref={menuButtonRef}
            aria-controls="ol-mobile-menu"
            className="ol-menu-toggle lg:hidden flex min-h-10 min-w-10 items-center justify-center p-2 text-stone-700 hover:text-teal-900 rounded-md border border-[#eae4da] bg-[#faf9f7] transition-colors cursor-pointer select-none"
            aria-label="Toggle mobile navigation menu"
            aria-expanded={mobileMenuOpen}
          >
            <span className="ol-menu-glyph" aria-hidden="true"><i/><i/><i/></span>
          </button>
        </div>
      </div>

      {/* Mobile Navigation Drawer */}
      <div id="ol-mobile-menu" className="ol-mobile-drawer lg:hidden" data-open={mobileMenuOpen} inert={!mobileMenuOpen} aria-hidden={!mobileMenuOpen}>
        <div className="ol-mobile-drawer-clip"><div className="ol-mobile-drawer-content border-t border-[#eae4da] bg-[#faf9f7] px-6 py-4 space-y-3 font-sans shadow-lg">
          <div className="flex flex-col space-y-1">
            <span className="text-[10px] font-mono uppercase tracking-widest text-stone-400 mb-1">Navigation</span>
            {[
              { label: 'Write a Letter', view: 'composer' as const, isWrite: true },
              { label: 'Public Archive', view: 'archive' as const },
              { label: 'How It Works', view: 'how-it-works' as const },
              { label: 'Delivery Tracking', view: 'recipient' as const },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  if (item.isWrite && onWriteClick) {
                    onWriteClick();
                  } else {
                    onNavigate(item.view);
                  }
                }}
                className={`flex min-h-10 items-center justify-between text-left text-sm py-2 px-3 rounded-md transition-colors ${
                  currentView === item.view
                    ? 'bg-teal-900/10 text-teal-950 font-medium'
                    : 'text-stone-700 hover:bg-stone-200/50'
                }`}
              >
                <span>{item.label}</span>
                <span className="text-xs text-stone-400">→</span>
              </button>
            ))}
          </div>

          {currentUser ? (
            <div className="pt-2 border-t border-stone-200/60 flex flex-col space-y-1">
              <span className="text-[10px] font-mono uppercase tracking-widest text-stone-400 mb-1">
                Correspondent Account ({currentUser.fullName || currentUser.email})
              </span>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onNavigateBureauTab?.('overview');
                  onNavigate('profile');
                }}
                className="flex min-h-10 items-center justify-between text-left text-sm py-2 px-3 rounded-md text-stone-900 font-medium hover:bg-stone-200/50 cursor-pointer"
              >
                <span>My Bureau</span>
                <span className="text-[10px] font-mono text-stone-400">Overview</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onNavigateBureauTab?.('sent');
                  onNavigate('profile');
                }}
                className="flex min-h-10 items-center justify-between text-left text-sm py-2 px-3 rounded-md text-stone-800 hover:bg-stone-200/50 cursor-pointer"
              >
                <span>My Letters</span>
                <span className="text-[10px] font-mono text-stone-400">Sent & Rcvd</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onNavigateBureauTab?.('payments');
                  onNavigate('profile');
                }}
                className="flex min-h-10 items-center justify-between text-left text-sm py-2 px-3 rounded-md text-stone-800 hover:bg-stone-200/50 cursor-pointer"
              >
                <span>Payment History</span>
                <span className="text-[10px] font-mono text-stone-400">UPI</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onNavigateBureauTab?.('settings');
                  onNavigate('profile');
                }}
                className="flex min-h-10 items-center text-left text-sm py-2 px-3 rounded-md text-stone-800 hover:bg-stone-200/50 cursor-pointer"
              >
                Settings
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onNavigateBureauTab?.('legal');
                  onNavigate('profile');
                }}
                className="flex min-h-10 items-center text-left text-sm py-2 px-3 rounded-md text-stone-800 hover:bg-stone-200/50 cursor-pointer"
              >
                Privacy & Security
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  onNavigate('terms');
                }}
                className="flex min-h-10 items-center text-left text-xs py-2 px-3 rounded-md text-stone-600 hover:bg-stone-200/50 cursor-pointer"
              >
                Terms & Privacy
              </button>
              {isUserAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    if (onOpenAdmin) onOpenAdmin();
                    onNavigate('admin');
                  }}
                  className="flex min-h-10 items-center justify-between text-left text-sm py-2 px-3 rounded-md text-teal-950 bg-teal-50 border border-teal-200/70 font-semibold hover:bg-teal-100/60 cursor-pointer"
                >
                  <span>ADMIN BUREAU</span>
                  <span className="text-[10px] font-mono text-teal-800">Admin Dashboard →</span>
                </button>
              )}
              {onLogout && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onLogout();
                  }}
                  className="flex min-h-10 items-center text-left text-sm py-2 px-3 rounded-md text-red-700 hover:bg-red-50 font-medium cursor-pointer"
                >
                  Sign Out
                </button>
              )}
            </div>
          ) : (
            <div className="pt-2 border-t border-stone-200/60 flex items-center gap-3">
              {onOpenAuth && (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    onOpenAuth();
                  }}
                  className="flex-1 py-2 text-center text-xs font-medium text-stone-800 bg-[#ede6dc] hover:bg-[#e4dbce] rounded-sm transition-colors cursor-pointer"
                >
                  Sign In
                </button>
              )}
            </div>
          )}
        </div></div>
      </div>
    </header>
  );
};
