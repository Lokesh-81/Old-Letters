import {getStoredConsent} from './lib/cookieConsent';
import {setDraftSyncAccount} from './lib/draft-sync-session';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { flushSync } from 'react-dom';
import { Letter, LetterType, LetterTemplate, RecipientMetadata } from './types/letter';
import { Navigation, AppView } from './components/Navigation';
import { LandingHero } from './components/landing/LandingHero';
import { LandingScenes } from './components/landing/LandingScenes';
import { PageFold } from './components/atelier/PageFold';
import { ComposerFlow } from './components/composer/ComposerFlow';
import { SenderArchive } from './components/archive/SenderArchive';
import { RecipientExperience } from './components/recipient/RecipientExperience';
import { HowItWorksView } from './components/HowItWorksView';
import { LoadingScreen } from './components/common/LoadingScreen';
import { CookiePolicyView } from './components/legal/CookiePolicyView';
import { PrivacyPolicyView } from './components/legal/PrivacyPolicyView';
import { TermsOfServiceView } from './components/legal/TermsOfServiceView';
import { CookieConsentBanner } from './components/legal/CookieConsentBanner';
import { CookiePreferencesModal } from './components/legal/CookiePreferencesModal';
import { UnsubscribeView } from './components/legal/UnsubscribeView';
import { NotFoundView } from './components/common/NotFoundView';
import { applySEO } from './lib/seo';
import { fetchLetters, getDeliveryMeta, getCurrentUser, logoutUser, normalizeApiError } from './lib/api';
import { AdminPaymentModal } from './components/admin/AdminPaymentModal';
import { AdminDashboardView } from './components/admin/AdminDashboardView';
import { AuthModal } from './components/auth/AuthModal';
import { ProfileModal } from './components/auth/ProfileModal';
import { type ComposerSeed } from './lib/correspondence';
import { preparePenPalReply } from './lib/api';
import type { BureauTab } from './components/bureau/BureauDashboard';
const BureauDashboard = lazy(() => import('./components/bureau/BureauDashboard').then(m=>({default:m.BureauDashboard})));

export default function App() {
  const [showLoading, setShowLoading] = useState(true);
  const [showAdminModal, setShowAdminModal] = useState(false);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [bureauTab, setBureauTab] = useState<BureauTab>('overview');
  const [showCookiePreferencesModal, setShowCookiePreferencesModal] = useState(false);
  const [authInitialMode, setAuthInitialMode] = useState<'login' | 'signup'>('login');
  const [intendedDestination, setIntendedDestination] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [isOffline, setIsOffline] = useState<boolean>(typeof navigator !== 'undefined' ? !navigator.onLine : false);

  // Initialize currentUser synchronously from URL payload (post-OAuth redirect) or local cache so authenticated state is preserved across redirects/refreshes
  const [currentUser, setCurrentUser] = useState<any | null>(null);

  const setAndPersistUser = (user: any | null) => {
    setDraftSyncAccount(user?.id?String(user.id):null);
    setCurrentUser(user);
    try {
      if (user) {
        localStorage.setItem('old_letters_user', JSON.stringify(user));
      } else {
        localStorage.removeItem('old_letters_user');
      }
    } catch {
      // Safe fallback
    }
  };

  const [recipientDeliveryToken, setRecipientDeliveryToken] = useState<string | undefined>(undefined);
  const [currentView, setCurrentView] = useState<AppView>('landing');

  // Stored correspondence letters (real database records only; no mock letters in production)
  const [letters, setLetters] = useState<Letter[]>([]);

  // Current active letter and metadata for recipient experience (STRICTLY null by default to prevent leakage)
  const [activeRecipientLetter, setActiveRecipientLetter] = useState<Letter | null>(null);
  const [recipientMetadata, setRecipientMetadata] = useState<RecipientMetadata | null>(null);
  const [recipientLoading, setRecipientLoading] = useState<boolean>(false);
  const recipientRequest = useRef(0);

  // Initial letter type passed to composer
  const [composerInitialType, setComposerInitialType] = useState<LetterType>('LOVE');
  const [composerInitialTemplate, setComposerInitialTemplate] = useState<string | undefined>();
  const [composerSeed, setComposerSeed] = useState<ComposerSeed | undefined>();
  const [composerKey, setComposerKey] = useState(0);

  // Animate explicit UI route changes without replacing authentication or token resolution.
  // Do not keep a real letter or admin page in the outgoing snapshot.
  const navigateWithMotion = (view: AppView) => {
    const change = () => { setCurrentView(view); window.scrollTo({top:0,behavior:'instant'}); };
    const publicFrom = ['landing','how-it-works','terms','privacy','cookies'].includes(currentView);
    const locationAtNavigation=window.location.href;
    if (currentView===view || !publicFrom || view==='recipient' || view==='admin' || showLoading ||
        matchMedia('(prefers-reduced-motion: reduce)').matches || typeof document.startViewTransition!=='function') {
      change();return;
    }
    const root=document.documentElement;
    root.classList.add('romance-route-camera');
    try {
      const transition=document.startViewTransition(()=>{if(window.location.href===locationAtNavigation)flushSync(change);});
      void transition.finished.then(()=>root.classList.remove('romance-route-camera'),()=>root.classList.remove('romance-route-camera'));
    } catch { root.classList.remove('romance-route-camera');change(); }
  };
  const scrollToJourney = () => {
    const track=document.querySelector<HTMLElement>('.r-film-enabled');
    if(track){
      const start=window.scrollY+track.getBoundingClientRect().top-(document.querySelector<HTMLElement>('.ol-nav')?.offsetHeight||0),travel=Number(track.dataset.filmTravel);
      if(Number.isFinite(start)&&travel>0){window.scrollTo({top:start+travel*3/8,behavior:'smooth'});return;}
    }
    const el=document.getElementById('how-it-works-section');
    if(el)el.scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
    else handleNavigate('how-it-works');
  };

  // Unified navigation handler with browser history updates
  const handleNavigate = (view: AppView) => {
    if(view!=='recipient'){recipientRequest.current++;setRecipientLoading(false);setActiveRecipientLetter(null);setRecipientMetadata(null);setRecipientDeliveryToken(undefined);}
    if (view === 'landing') {
      window.history.pushState(null, '', '/');
    } else if (view === 'how-it-works') {
      window.history.pushState(null, '', '/how-it-works');
    } else if (view === 'cookies' || view === 'privacy' || view === 'terms') {
      window.history.pushState(null, '', `/${view}`);
    } else if (view === 'profile') {
      window.history.pushState(null, '', '/profile');
    } else if (view === 'admin') {
      window.history.pushState(null, '', '/admin');
    } else if (view === 'composer') {
      window.history.pushState(null, '', '/composer');
    } else if (view === 'archive') {
      window.history.pushState(null, '', '/archive');
    } else if (view === 'unsubscribe') {
      window.history.pushState(null, '', '/unsubscribe');
    }
    navigateWithMotion(view);
  };

  // On mount & popstate: check for routes, tokens, and sessions
  useEffect(() => {
    const handleLocationChange = () => {
      const requestId = ++recipientRequest.current;
      const path = window.location.pathname;
      const searchParams = new URLSearchParams(window.location.search);
      const authParam = searchParams.get('auth');

      // Canonical Public & Administrative Route Resolution
      if (path === '/' || path === '') {
        setCurrentView('landing');
      } else if (path === '/how-it-works') {
        setCurrentView('how-it-works');
      } else if (path === '/cookies') {
        setCurrentView('cookies');
      } else if (path === '/privacy') {
        setCurrentView('privacy');
      } else if (path === '/terms') {
        setCurrentView('terms');
      } else if (path === '/profile' || path === '/account' || path === '/bureau') {
        setCurrentView('profile');
      } else if (path === '/admin' || path === '/admin/dashboard') {
        setCurrentView('admin');
      } else if (path === '/composer') {
        const slot = searchParams.get('draft');
        setComposerSeed(slot && /^[0-9a-f-]{36}$/i.test(slot)?{slot}:undefined);
        setComposerKey(k=>k+1);
        setCurrentView('composer');
      } else if (path === '/archive') {
        setCurrentView('archive');
      } else if (path === '/unsubscribe') {
        setCurrentView('unsubscribe');
      } else if (path.startsWith('/letter/') || path.startsWith('/recipient/')) {
        // Token will be resolved below
      } else if (path === '/login' || path === '/signup') {
        setCurrentView('landing');
      } else {
        // Unknown route -> 404
        setCurrentView('not-found');
      }

      // Google OAuth redirection feedback
      if (authParam === 'google_not_configured') {
        setAuthNotice('Google sign-in is not configured yet. Please use email and password.');
        setAuthInitialMode('login');
        setShowAuthModal(true);
        window.history.replaceState({}, document.title, window.location.pathname);
      } else if (authParam === 'consent_required') {
        setAuthNotice('You must agree to the Terms of Service and Privacy Policy before continuing with Google.');
        setAuthInitialMode('login');
        setShowAuthModal(true);
        window.history.replaceState({}, document.title, window.location.pathname);
      } else if (authParam === 'mfa_required') {
        setAuthInitialMode('login');setShowAuthModal(true);
        window.history.replaceState({},document.title,window.location.pathname);
      } else if (authParam === 'google_success') {
        setAuthNotice('Signed in with Google successfully.');
        window.history.replaceState({}, document.title, window.location.pathname);
        setTimeout(() => setAuthNotice(null), 5000);

        // Fetch authoritative session from /api/auth/me using credentials: 'include'
        getCurrentUser().then((user) => {
          if (user) {
            setAndPersistUser(user);
            fetchLetters().then((l) => {
              if (l && l.length > 0) setLetters(l);
            });
          } else {
            setAndPersistUser(null);
          }
          setAuthChecking(false);
        }).catch(() => {
          setAuthChecking(false);
        });
      } else if (authParam === 'error') {
        setAuthNotice('Authentication could not be completed. Please try again.');
        setAuthInitialMode('login');
        setShowAuthModal(true);
        window.history.replaceState({}, document.title, window.location.pathname);
        setTimeout(() => setAuthNotice(null), 5000);
      }

      const match = path.match(/\/(?:letter|recipient)\/([a-zA-Z0-9_-]+)/);
      const tokenFromUrl = match ? match[1] : (searchParams.get('letter') || searchParams.get('token'));

      if (tokenFromUrl) {
        setRecipientDeliveryToken(tokenFromUrl);
        setRecipientLoading(true);
        setRecipientMetadata(null);
        setActiveRecipientLetter(null);
        setShowLoading(false);
        setCurrentView('recipient');
        getDeliveryMeta(tokenFromUrl)
          .then((res) => {
            if (requestId !== recipientRequest.current) return;
            setRecipientMetadata(res.metadata);
            if (res.letter) {
              setActiveRecipientLetter(res.letter);
            } else {
              setActiveRecipientLetter(null);
            }
          })
          .catch((err) => {
            if (requestId !== recipientRequest.current) return;
            const errNotice = normalizeApiError(err, 'The letter reference could not be found or has expired.');
            setRecipientMetadata({
              trackingCode: tokenFromUrl.startsWith('OL-') ? tokenFromUrl : 'UNRESOLVED',
              senderName: 'Central Postal Bureau',
              recipientName: 'Recipient',
              recipientEmailMasked: '',
              verificationMethod: 'open',
              status: 'NOT_FOUND',
              isDelivered: false,
              isArrived: false,
              canUnseal: false,
              deliveryDate: new Date().toISOString(),
              scheduledDeliveryAt: new Date().toISOString(),
              waitingHours: 48,
              remainingMs: 0,
              remainingSeconds: 0,
              remainingHours: 0,
              templateId: 'ivory',
              postmarkCity: 'Central Postal Archive',
              errorNotice: errNotice,
            } as any);
            setActiveRecipientLetter(null);
          })
          .finally(() => {
            if (requestId === recipientRequest.current) setRecipientLoading(false);
          });
      }

      if (searchParams.get('admin') === 'true') {
        setShowAdminModal(true);
      }

      if (path === '/login' || authParam === 'login') {
        setAuthInitialMode('login');
        setShowAuthModal(true);
      } else if (path === '/signup' || authParam === 'signup') {
        setAuthInitialMode('signup');
        setShowAuthModal(true);
      }
    };

    handleLocationChange();
    window.addEventListener('popstate', handleLocationChange);

    // Load user session from backend
    getCurrentUser()
      .then((user) => {
        if (user) {
          setAndPersistUser(user);
          // Fetch authenticated letters
          fetchLetters().then((data) => {
            setLetters(data || []);
          }).catch(() => {});
        } else {
          setAndPersistUser(null);
          setLetters([]);
        }
        setAuthChecking(false);
      })
      .catch(() => {
        setAuthChecking(false);
      });

    // Offline / Online network listeners
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('popstate', handleLocationChange);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Synchronize document metadata, canonical URLs, robots, and JSON-LD
  useEffect(()=>{
    if(!['landing','how-it-works','privacy','terms','cookies'].includes(currentView))return;
    let recorded=false;
    const count=()=>{if(recorded||!getStoredConsent()?.analytics)return;recorded=true;
      void fetch('/api/analytics/public-view',{method:'POST',credentials:'omit',referrerPolicy:'no-referrer',headers:{'Content-Type':'application/json'},body:JSON.stringify({page:currentView})}).catch(()=>{});
    };
    count();window.addEventListener('oldletters_cookie_consent_updated',count);
    return()=>window.removeEventListener('oldletters_cookie_consent_updated',count);
  },[currentView]);
  useEffect(() => {
    applySEO(currentView);
  }, [currentView]);

  // Helper to save posted letter to archive
  const handleLetterPosted = (newLetter: Letter) => {
    setLetters((prev) => {
      const updated = [newLetter, ...prev.filter((l) => l.id !== newLetter.id)];

      return updated;
    });
  };

  // The recipient experience always resolves the actual server-side delivery token.
  const handleOpenRecipientView = (letterToOpen?: Letter) => {
    const target = letterToOpen || letters[0];
    const token = target?.deliveryToken || target?.id;
    if (!token) {setAuthNotice('There is no delivered correspondence to open yet.');return;}
    window.history.pushState(null,'','/letter/'+encodeURIComponent(token));
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.scrollTo({top:0});
  };

  // Intercept writing action: prompt auth if unauthenticated without losing destination
  const handleStartWriting = (type: LetterType = 'LOVE', templateId?: string, seed?: ComposerSeed) => {
    setComposerSeed(seed);
    setComposerKey(k => k+1);
    setComposerInitialType(type);
    setComposerInitialTemplate(templateId);

    const activeUser=currentUser;
    if (activeUser) {
      if (!currentUser) setAndPersistUser(activeUser);
      window.history.pushState(null,'','/composer'+(seed?.slot?'?draft='+encodeURIComponent(seed.slot):''));
      navigateWithMotion('composer');
      return;
    }

    // Await authoritative session check before proceeding or popping auth modal
    getCurrentUser().then((user) => {
      if (user) {
        setAndPersistUser(user);
        window.history.pushState(null,'','/composer'+(seed?.slot?'?draft='+encodeURIComponent(seed.slot):''));
      navigateWithMotion('composer');
      } else {
        setIntendedDestination('composer');
        setAuthInitialMode('signup');
        setShowAuthModal(true);
      }
    }).catch(() => {
      setIntendedDestination('composer');
      setAuthInitialMode('signup');
      setShowAuthModal(true);
    });
  };

  // Intercept archive action
  const handleOpenArchive = () => {
    const activeUser=currentUser;
    if (activeUser) {
      navigateWithMotion('archive');
      return;
    }

    if (authChecking) {
      getCurrentUser().then((user) => {
        if (user) {
          setAndPersistUser(user);
          navigateWithMotion('archive');
        } else {
          setIntendedDestination('archive');
          setAuthInitialMode('login');
          setShowAuthModal(true);
        }
      });
      return;
    }

    setIntendedDestination('archive');
    setAuthInitialMode('login');
    setShowAuthModal(true);
  };

  // Reply only after the server confirms the signed-in recipient and sender opt-in.
  const handleReplyToLetter = async (receivedLetter: Letter) => {
    if (!currentUser) {
      setAuthInitialMode('login');
      setShowAuthModal(true);
      setAuthNotice('Sign in to your verified recipient account, then choose Write a Reply again.');
      return;
    }
    if (!recipientDeliveryToken) {setAuthNotice('Open the delivered letter from its delivery link first.');return;}
    try {
      const target = await preparePenPalReply(recipientDeliveryToken);
      handleStartWriting('JUST BECAUSE', receivedLetter.templateId, {...target,slot:crypto.randomUUID(),allowReply:true});
    } catch(err) {setAuthNotice(normalizeApiError(err,'Reply unavailable.'));}
  };

  // Auth success handler: restores intended flow seamlessly
  const handleAuthSuccess = (user: any) => {
    setAndPersistUser(user);
    setShowAuthModal(false);
    fetchLetters().then(setLetters).catch(() => {});

    if (intendedDestination === 'composer' || intendedDestination === 'seal-and-send') {
      window.history.pushState(null,'','/composer'+(composerSeed?.slot?'?draft='+encodeURIComponent(composerSeed.slot):''));
      setCurrentView('composer');
      setIntendedDestination(null);
    } else if (intendedDestination === 'archive') {
      setCurrentView('archive');
      setIntendedDestination(null);
    } else if (intendedDestination === 'profile') {
      setCurrentView('profile');
      window.history.pushState(null, '', '/profile');
      setIntendedDestination(null);
    }
  };

  const isRecipientMode = currentView === 'recipient';

  return (
    <div className="min-h-screen bg-[#faf9f7] text-teal-900 flex flex-col font-sans selection:bg-stone-300/50 selection:text-stone-900">
      {/* Accessible skip link for keyboard navigation */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:px-4 focus:py-2.5 focus:bg-teal-900 focus:text-white focus:rounded-xs focus:shadow-paper-md focus:text-xs focus:font-mono focus:uppercase focus:tracking-wider focus:outline-none"
      >
        Skip to main correspondence desk
      </a>

      {/* 3-Second Loading Screen with Signature Animation */}
      {showLoading && (
        <LoadingScreen durationMs={3000} onComplete={() => setShowLoading(false)} />
      )}

      <PageFold view={currentView} enabled={!showLoading && typeof document.startViewTransition!=='function'} />

      {/* Offline Status Banner */}
      {isOffline && (
        <div
          role="status"
          aria-live="polite"
          className="bg-stone-900 text-stone-100 border-b border-stone-800 px-6 py-2.5 text-xs font-sans flex items-center justify-between z-50 shadow-xs"
        >
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" aria-hidden="true" />
            <span>You are currently working offline. Correspondence drafts are preserved locally and will sync when reconnected.</span>
          </div>
          <span className="text-stone-400 font-mono text-[11px] uppercase tracking-wider">[OFFLINE MODE]</span>
        </div>
      )}

      {/* Auth / Configuration Notification Banner */}
      {authNotice && (
        <div className="bg-amber-100/90 border-b border-amber-300/80 px-6 py-3 text-xs font-sans text-amber-950 flex items-center justify-between z-50">
          <span>{authNotice}</span>
          <button
            type="button"
            onClick={() => setAuthNotice(null)}
            className="text-amber-800 hover:text-amber-950 font-mono text-xs uppercase cursor-pointer ml-4"
          >
            [Dismiss]
          </button>
        </div>
      )}

      {/* Top Navigation Bar (Always rendered across all views, replacing public write button with account menu when authenticated) */}
      <Navigation
        currentView={currentView}
        onNavigate={handleNavigate}
        currentUser={currentUser}
        onOpenAuth={() => {
          setAuthInitialMode('login');
          setShowAuthModal(true);
        }}
        onOpenProfile={() => {
          setBureauTab('overview');
          handleNavigate('profile');
        }}
        onNavigateBureauTab={(tab) => setBureauTab(tab)}
        onOpenAdmin={() => handleNavigate('admin')}
        onLogout={() => {
          void logoutUser().catch(()=>setAuthNotice('Could not revoke the session. Please reconnect and sign out again.'));
          setAndPersistUser(null);
          setLetters([]);
          setActiveRecipientLetter(null);
          setRecipientMetadata(null);
          setRecipientDeliveryToken(undefined);
          handleNavigate('landing');
        }}
        onWriteClick={() => handleStartWriting()}
        isRecipientMode={isRecipientMode}
      />

      {/* Main View Router */}
      <main id="main-content" tabIndex={-1} className={`flex-1 flex flex-col focus:outline-none${currentView!=='landing'&&currentView!=='admin'?' romance':''}`}>
        {currentView === 'profile' && (
          <Suspense fallback={<p role="status" className="p-12 text-center text-teal-950">Opening your writing desk…</p>}>
          <BureauDashboard
            initialTab={bureauTab}
            currentUser={currentUser}
            onOpenAuth={() => {
              setAuthInitialMode('login');
              setShowAuthModal(true);
            }}
            onNavigateHome={() => handleNavigate('landing')}
            onNavigateWrite={() => handleStartWriting('LOVE')}
            onComposeSpecial={(seed) => handleStartWriting(seed.type || 'LOVE', seed.templateId, seed)}
            onNavigateTerms={() => handleNavigate('terms')}
            onNavigatePrivacy={() => handleNavigate('privacy')}
            onOpenRecipientMode={(letter, token) => {
              if (token) setRecipientDeliveryToken(token);
              handleOpenRecipientView(token ? {...letter,deliveryToken:token} : letter);
            }}
            onLogout={() => {
              void logoutUser().catch(()=>setAuthNotice('Could not revoke the session. Please reconnect and sign out again.'));
              setAndPersistUser(null);
              setLetters([]);
          setActiveRecipientLetter(null);
          setRecipientMetadata(null);
          setRecipientDeliveryToken(undefined);
              handleNavigate('landing');
            }}
          />
          </Suspense>
        )}

        {currentView === 'landing' && (
          <div className="space-y-0">
            <LandingHero
              onStartWriting={() => handleStartWriting('LOVE')}
              onExploreHowItWorks={scrollToJourney}
              onNavigate={(view) => {
                if (view === 'recipient') {
                  handleOpenRecipientView();
                } else if (view === 'archive') {
                  handleOpenArchive();
                } else {
                  handleNavigate(view);
                }
              }}
            />
            <LandingScenes
              onSelectLetterType={(type) => handleStartWriting(type)}
              onSelectStationery={(template: LetterTemplate) => {
                const byId: Record<string, LetterType> = { 'love-letter':'LOVE', 'birthday':'BIRTHDAY', 'apology':'APOLOGY', 'thank-you':'THANK YOU', 'congratulations':'CONGRATULATIONS', 'encouragement':'ENCOURAGEMENT', 'goodbye':'GOODBYE', 'future-letter':'FUTURE LETTER', 'time-capsule':'TIME CAPSULE', 'secret-letter':'SECRET LETTER' };
                handleStartWriting(byId[template.id] || 'CUSTOM', template.id);
              }}
              onOpenBureau={() => handleNavigate('profile')}
              onStartWriting={() => handleStartWriting('LOVE')}
              onExploreHowItWorks={scrollToJourney}
              onNavigateLegal={handleNavigate}
              onNavigateArchive={handleOpenArchive}
              onOpenCookiePreferences={() => setShowCookiePreferencesModal(true)}
            />
          </div>
        )}

        {currentView === 'cookies' && (
          <CookiePolicyView
            onBack={() => handleNavigate('landing')}
            onOpenPreferences={() => setShowCookiePreferencesModal(true)}
          />
        )}

        {currentView === 'privacy' && (
          <PrivacyPolicyView onBack={() => handleNavigate('landing')} />
        )}

        {currentView === 'terms' && (
          <TermsOfServiceView onBack={() => handleNavigate('landing')} />
        )}

        {currentView === 'composer' && !currentUser && <section className="max-w-xl mx-auto py-20 px-6 text-center"><h1 className="font-serif text-3xl text-teal-950">Your private writing desk</h1><p className="mt-3 text-stone-600">{authChecking?'Checking your session…':'Sign in to access and preserve your correspondence.'}</p>{!authChecking&&<button className="mt-5 px-5 py-3 bg-teal-900 text-white rounded-sm" onClick={()=>{setIntendedDestination('composer');setAuthInitialMode('login');setShowAuthModal(true)}}>Sign in</button>}</section>}
        {currentView === 'composer' && currentUser && (
          <ComposerFlow
            key={composerKey}
            seed={composerSeed}
            onWriteAnother={() => handleStartWriting('LOVE',undefined,{slot:crypto.randomUUID()})}
            initialType={composerInitialType}
            initialTemplateId={composerInitialTemplate}
            initialStep={intendedDestination === 'seal-and-send' ? 'review' : 'compose'}
            currentUser={currentUser}
            onRequestAuth={(action) => {
              if (action === 'post') {
                setIntendedDestination('seal-and-send');
                setAuthInitialMode('signup');
                setShowAuthModal(true);
              } else {
                setIntendedDestination('composer');
                setAuthInitialMode('signup');
                setShowAuthModal(true);
              }
            }}
            onLetterPosted={handleLetterPosted}
            onPreviewRecipient={handleOpenRecipientView}
            onViewArchive={handleOpenArchive}
            onCancel={() => handleNavigate('profile')}
          />
        )}

        {currentView === 'archive' && (
          <SenderArchive
            letters={letters}
            onOpenLetter={handleOpenRecipientView}
            onWriteNew={() => handleStartWriting('LOVE')}
          />
        )}

        {currentView === 'how-it-works' && (
          <HowItWorksView
            onStartWriting={() => handleStartWriting('LOVE')}
            onBack={() => handleNavigate('landing')}
            onNavigate={handleNavigate}
          />
        )}

        {currentView === 'not-found' && (
          <NotFoundView
            onBackToHome={() => handleNavigate('landing')}
            onNavigate={handleNavigate}
          />
        )}

        {currentView === 'unsubscribe' && (
          <UnsubscribeView
            initialEmail={new URLSearchParams(window.location.search).get('email') || ''}
            initialToken={new URLSearchParams(window.location.search).get('token') || ''}
            initialStatus={new URLSearchParams(window.location.search).get('status') || ''}
            initialMessage={new URLSearchParams(window.location.search).get('message') || ''}
            onBack={() => handleNavigate('landing')}
          />
        )}

        {currentView === 'recipient' && (
          <RecipientExperience
            key={recipientDeliveryToken || 'recipient'}
            letter={activeRecipientLetter}
            metadata={recipientMetadata}
            deliveryToken={recipientDeliveryToken}
            isLoading={recipientLoading}
            onExit={() => {
              handleNavigate('landing');
            }}
            onReply={handleReplyToLetter}
          />
        )}

        {currentView === 'admin' && (
          <AdminDashboardView
            currentUser={currentUser}
            onNavigateHome={() => handleNavigate('landing')}
            onOpenAuth={() => {
              setAuthInitialMode('login');
              setShowAuthModal(true);
            }}
          />
        )}
      </main>

      {/* Post Office Bureau Admin Verification Desk */}
      <AdminPaymentModal
        isOpen={showAdminModal}
        onClose={() => setShowAdminModal(false)}
        onPaymentUpdated={() => {
          fetchLetters().then(setLetters).catch(() => {});
        }}
      />

      {/* User Authentication Modal (Login / Signup / Google) */}
      <AuthModal
        isOpen={showAuthModal}
        initialMode={authInitialMode}
        initialError={authNotice}
        promptTitle={
          intendedDestination === 'seal-and-send'
            ? 'Before a letter can leave your desk,\nwe need to know who is sending it.'
            : intendedDestination === 'composer'
            ? 'Before a letter can leave your desk,\nwe need to know who is sending it.'
            : undefined
        }
        promptSubtitle={
          intendedDestination === 'seal-and-send'
            ? 'Create your correspondence account before sealing and sending your letter.'
            : intendedDestination === 'composer'
            ? 'Create your correspondence account before sending your first letter.'
            : undefined
        }
        onClose={() => {
          setShowAuthModal(false);
          setIntendedDestination(null);
        }}
        onSuccess={handleAuthSuccess}
      />

      {/* Profile Modal */}
      <ProfileModal
        isOpen={showProfileModal}
        onClose={() => setShowProfileModal(false)}
        user={currentUser}
        lettersCount={letters.length}
        onOpenArchive={handleOpenArchive}
        onLogout={() => {
          void logoutUser().catch(()=>setAuthNotice('Could not revoke the session. Please reconnect and sign out again.'));
          setAndPersistUser(null);
          setLetters([]);
          setActiveRecipientLetter(null);
          setRecipientMetadata(null);
          setRecipientDeliveryToken(undefined);
          setCurrentView('landing');
        }}
      />

      {/* First-Visit Cookie Consent Banner */}
      <CookieConsentBanner
        onOpenPreferences={() => setShowCookiePreferencesModal(true)}
        onViewPolicy={() => handleNavigate('cookies')}
      />

      {/* Cookie Preferences Modal */}
      <CookiePreferencesModal
        isOpen={showCookiePreferencesModal}
        onClose={() => setShowCookiePreferencesModal(false)}
        onViewPolicy={() => handleNavigate('cookies')}
      />
    </div>
  );
}
