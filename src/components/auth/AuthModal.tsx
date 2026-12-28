import React, { useEffect, useState } from 'react';
import Auth7 from '../../../components/ui';
import {passkeyAction,privateApi} from '../../lib/passkey-client';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (user: { id: string; email: string; fullName: string }) => void;
  initialMode?: 'login' | 'signup';
  initialError?: string | null;
  promptTitle?: string;
  promptSubtitle?: string;
  onGuestPreview?: () => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  initialMode = 'login',
  initialError,
  promptTitle,
  promptSubtitle,
  onGuestPreview,
}) => {
  const [pending,setPending]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[code,setCode]=useState('');
  useEffect(()=>{if(!isOpen){setPending(false);setCode('');setError('');return;}let active=true;privateApi('/auth/mfa/status').then(result=>{if(active&&result.pending)setPending(true)}).catch(()=>{});return()=>{active=false}},[isOpen]);
  const complete=async(kind:'login'|'mfa'|'recover')=>{setBusy(true);setError('');try{const result=kind==='recover'?await privateApi('/auth/mfa/recover',{code}):await passkeyAction(kind==='login'?'/auth/passkeys/login':'/auth/mfa');if(!result.user)throw Error('Sign-in did not complete.');onSuccess(result.user);onClose()}catch(e:any){setError(e.message||'Sign-in could not be completed.')}finally{setBusy(false)}};
  // Close on Escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-stone-900/60 backdrop-blur-sm flex items-center justify-center p-0 md:p-6 animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="relative w-full max-w-5xl bg-[#faf9f7] rounded-none md:rounded-2xl shadow-2xl overflow-hidden border border-stone-200">
        {/* Visible, high-contrast Close [X] Button at top right */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close sign-in modal"
          title="Close sign-in modal"
          className="absolute top-3.5 right-3.5 z-50 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white hover:bg-stone-100 text-stone-700 hover:text-stone-950 font-sans text-xs font-semibold uppercase tracking-wider transition-all shadow-md cursor-pointer border border-stone-300 focus:outline-none focus:ring-2 focus:ring-teal-800"
        >
          <span>Close</span>
          <svg className="w-3.5 h-3.5 text-stone-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>

        {pending?<div className="max-w-lg mx-auto p-8 sm:p-14 space-y-4"><h2 className="text-3xl font-serif text-teal-950">Verify your identity</h2><p className="text-sm text-stone-600">Your account requires a second sign-in step.</p><button disabled={busy} onClick={()=>void complete('mfa')} className="w-full bg-teal-900 text-white rounded-md p-3">Verify with passkey</button><label className="block text-sm">Or enter a saved recovery code<input className="block w-full border border-stone-300 rounded-md p-3 mt-2" autoComplete="off" value={code} onChange={e=>setCode(e.target.value)}/></label><button disabled={busy||!code} className="w-full border border-teal-900 rounded-md p-3 text-teal-900 disabled:opacity-50" onClick={()=>void complete('recover')}>Use recovery code</button><button className="text-sm underline" onClick={async()=>{await privateApi('/auth/mfa/cancel',{}).catch(()=>{});setPending(false);setError('');setCode('')}}>Start again</button></div>:<><Auth7
          initialMode={initialMode}
          initialError={initialError}
          promptTitle={promptTitle}
          promptSubtitle={promptSubtitle}
          onGuestPreview={onGuestPreview}
          onSuccess={(u) => {
            onSuccess(u);
            onClose();
          }}
          onCancel={onClose}
          onMfaRequired={()=>setPending(true)}
        /><div className="border-t border-stone-200 px-6 py-4 text-center"><button className="text-sm font-medium text-teal-900 underline underline-offset-4 disabled:opacity-50" disabled={busy} onClick={()=>void complete('login')}>Sign in with a passkey</button></div></>}
        {error&&<p className="p-4 text-center text-sm text-red-800" role="alert">{error}</p>}
      </div>
    </div>
  );
};
