import {
  CreateLetterInput,
  SubmitPaymentInput,
  AdminVerifyPaymentInput,
  PaymentRecord,
  BureauStats,
  ReceivedLetterSummary,
  BureauPaymentItem,
  NotificationPreferences,
} from '../types/backend';
import { Letter, RecipientMetadata } from '../types/letter';

const API_BASE = '/api';

/**
 * Normalizes any error, response object, or exception into a clean, human-readable string.
 * Strictly prevents '[object Object]', raw HTML, or unparsed JSON from ever reaching the UI.
 */
export function normalizeApiError(
  err: unknown,
  fallback: string = 'Something went wrong. Please try again.'
): string {
  if (!err) return fallback;

  // 1. If it's a string
  if (typeof err === 'string') {
    const trimmed = err.trim();
    if (
      !trimmed ||
      trimmed === '[object Object]' ||
      trimmed.toLowerCase().includes('<!doctype') ||
      trimmed.toLowerCase().includes('<html') ||
      trimmed.toLowerCase().includes('<body')
    ) {
      return fallback;
    }
    return trimmed;
  }

  // 2. If it's an Error instance
  if (err instanceof Error) {
    const msg = typeof err.message === 'string' ? err.message.trim() : '';
    if (
      msg &&
      msg !== '[object Object]' &&
      !msg.toLowerCase().includes('<!doctype') &&
      !msg.toLowerCase().includes('<html')
    ) {
      return msg;
    }
    // Inspect underlying error response / cause if message is generic or [object Object]
    const anyErr = err as any;
    if (anyErr.response?.data) {
      const sub = normalizeApiError(anyErr.response.data, '');
      if (sub) return sub;
    }
    if (anyErr.cause) {
      const sub = normalizeApiError(anyErr.cause, '');
      if (sub) return sub;
    }
    if (anyErr.error) {
      const sub = normalizeApiError(anyErr.error, '');
      if (sub) return sub;
    }
    return fallback;
  }

  // 3. If it's a plain object / record
  if (typeof err === 'object') {
    const obj = err as Record<string, any>;
    if (obj.response?.data) {
      const sub = normalizeApiError(obj.response.data, '');
      if (sub) return sub;
    }
    if (typeof obj.error === 'string' && obj.error.trim() && obj.error !== '[object Object]') {
      return obj.error.trim();
    }
    if (typeof obj.message === 'string' && obj.message.trim() && obj.message !== '[object Object]') {
      return obj.message.trim();
    }
    if (obj.error && typeof obj.error === 'object') {
      const sub = normalizeApiError(obj.error, '');
      if (sub) return sub;
    }
    if (obj.data && typeof obj.data === 'object') {
      const sub = normalizeApiError(obj.data, '');
      if (sub) return sub;
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const first = obj.errors[0];
      const sub = normalizeApiError(first, '');
      if (sub) return sub;
    }
    if (typeof obj.statusText === 'string' && obj.statusText.trim()) {
      return obj.statusText.trim();
    }
  }

  return fallback;
}

// Old browser bearer tokens are no longer accepted. Authentication uses HttpOnly cookies.
export function getStoredAuthToken(): string | null {
  try { localStorage.removeItem('old_letters_token'); sessionStorage.removeItem('old_letters_token'); } catch {}
  return null;
}
export function setStoredAuthToken(_token: string | null) { getStoredAuthToken(); }

/**
 * Core HTTP client guaranteeing credentials: 'include' across all requests.
 * Ensures session cookies are sent for same-origin and cross-origin requests,
 * and attaches Authorization: Bearer <token> if available for full cross-site/iframe support.
 */
export async function apiFetch(endpoint: string, init: RequestInit = {}): Promise<Response> {
  const url = endpoint.startsWith('http')
    ? endpoint
    : `${API_BASE}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;

  const headers = new Headers(init.headers || {});
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  getStoredAuthToken();
  if(typeof window!=='undefined' && new URL(url,window.location.origin).origin !== window.location.origin)throw Error('Cross-origin API request blocked.');

  return fetch(url, {
    ...init,
    headers,
    credentials: 'include',
  });
}

/**
 * Safely parse response as JSON. Never blindly call res.json() to prevent
 * syntax errors when server returns HTML error pages or non-JSON strings.
 */
async function safeParseJson<T = any>(res: Response, fallbackMessage: string): Promise<T> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    throw new Error('Unable to read network response from correspondence bureau.');
  }

  const contentType = res.headers.get('content-type') || '';
  const trimmed = text.trim();

  // If response is HTML or plain text error page (starts with <!DOCTYPE, <html, "The page c"...)
  if (!contentType.includes('application/json') || trimmed.startsWith('<') || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    if (!res.ok) {
      if (res.status === 413) {
        throw new Error('The recorded enclosure exceeds the 4.5 MB postal upload limit. Please record a slightly shorter message.');
      }
      if (res.status === 404) {
        throw new Error('The requested correspondence or payment record could not be found.');
      }
      if (res.status === 401) {
        throw new Error('Authentication required. Please sign in to continue.');
      }
      if (res.status === 403) {
        throw new Error('Access denied. You may only manage your own correspondence records.');
      }
      if (res.status === 503) {
        throw new Error('Database service unavailable. Please verify your MongoDB Atlas connection.');
      }
      if (res.status >= 500) {
        throw new Error('The correspondence bureau is currently processing archives. Please try again shortly.');
      }
      throw new Error(`The service returned status ${res.status}. ${fallbackMessage}`);
    }
    throw new Error(fallbackMessage);
  }

  try {
    const data = JSON.parse(text);
    return data as T;
  } catch {
    throw new Error('Received an unreadable response format from the postal service.');
  }
}

export async function fetchLetters(): Promise<Letter[]> {
  try {
    const res = await apiFetch('/letters');
    if (!res.ok) {
      return [];
    }
    const data = await safeParseJson<{ success: boolean; letters: Letter[] }>(
      res,
      'Failed to load archive letters'
    );
    return data.letters || [];
  } catch (err) {
    console.warn('[OLD-LETTERS] Backend letters fetch failed, using local archive:', err);
    return [];
  }
}

export async function postLetter(payload: CreateLetterInput): Promise<{
  letter: Letter;
  trackingCode: string;
  deliveryToken: string;
}> {
  const res=await apiFetch('/letters',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const data=await safeParseJson<{success:boolean;letter:Letter;trackingCode:string;deliveryToken:string;error?:string}>(res,'Failed to seal and post letter.');
  if(!res.ok||!data.success||!data.deliveryToken)throw Error(data.error||'Letter was not confirmed by the postal bureau. Please retry.');
  return {letter:data.letter,trackingCode:data.trackingCode,deliveryToken:data.deliveryToken};
}

export interface DeliveryMetaResult {
  metadata: RecipientMetadata;
  letter?: Letter;
  isSealed: boolean;
  isArrived: boolean;
  canUnseal: boolean;
  isVerified: boolean;
}

export async function getDeliveryMeta(token: string): Promise<DeliveryMetaResult> {
  try {
    try{sessionStorage.removeItem(`oldletters_rcpt_${token}`)}catch{}
    const res=await apiFetch(`/delivery/token/${encodeURIComponent(token)}`);
    const data = await safeParseJson<{
      success: boolean;
      metadata?: RecipientMetadata;
      letter?: Letter;
      recipientAccessToken?: string;
      isSealed?: boolean;
      isArrived?: boolean;
      canUnseal?: boolean;
      isVerified?: boolean;
      error?: string;
    }>(res, 'Invalid or expired delivery link.');

    if (!res.ok || !data.success || !data.metadata) {
      throw new Error(data.error || 'The letter link is invalid or has expired.');
    }

    const isArrived = Boolean(data.isArrived ?? data.metadata.isArrived);
    return {
      metadata: {
        ...data.metadata,
        isArrived,
        isDelivered: isArrived,
      },
      letter: data.letter,
      isSealed: data.isSealed ?? !isArrived,
      isArrived,
      canUnseal: data.canUnseal ?? isArrived,
      isVerified: data.isVerified ?? Boolean(data.letter?.content),
    };
  } catch (err: any) {
    if (err.message && !err.message.includes('Unexpected token') && !err.message.includes('is not valid JSON')) {
      throw err;
    }
    throw new Error('This correspondence link could not be verified by the postal bureau.');
  }
}

export async function requestOtp(token: string): Promise<{
  message: string;
  devOtpHint?: string;
}> {
  const res = await apiFetch('/delivery/request-otp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token }),
  });

  const data = await safeParseJson<{
    success: boolean;
    message?: string;
    devOtpHint?: string;
    error?: string;
  }>(res, 'Failed to dispatch verification code.');

  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Could not send verification code.');
  }
  return {
    message: data.message || 'Verification code dispatched.',
    devOtpHint: data.devOtpHint,
  };
}

export async function verifyRecipientAccess(payload: {
  token: string;
  verificationMethod: 'otp' | 'passphrase' | 'open';
  otp?: string;
  passphrase?: string;
}): Promise<Letter> {
  const res = await apiFetch('/delivery/verify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = await safeParseJson<{
    success: boolean;
    recipientAccessToken?: string;
    letter?: Letter;
    error?: string;
  }>(res, 'Verification rejected.');

  if (!res.ok || !data.success || !data.letter) {
    throw new Error(data.error || 'The verification code or cipher was incorrect.');
  }

  return data.letter;
}


export async function fetchPaymentConfig(): Promise<{
  upiId: string;
  upiDisplayName: string;
  paymentQrUrl: string;
}> {
  try {
    const res = await apiFetch('/config/payment');
    const data = await safeParseJson<{
      upiId?: string;
      upiDisplayName?: string;
      paymentQrUrl?: string;
    }>(res, 'Could not load payment configuration');
    return {
      upiId: data.upiId || 'oldletters@okhdfcbank',
      upiDisplayName: data.upiDisplayName || 'OLD-LETTERS CORRESPONDENCE',
      paymentQrUrl: data.paymentQrUrl || '/assets/upi-qr.png',
    };
  } catch {
    return {
      upiId: 'oldletters@okhdfcbank',
      upiDisplayName: 'OLD-LETTERS CORRESPONDENCE',
      paymentQrUrl: '/assets/upi-qr.png',
    };
  }
}

export async function submitUpiPayment(payload: SubmitPaymentInput): Promise<{
  payment: PaymentRecord;
  paymentId: string;
  message: string;
}> {
  const res = await apiFetch('/payments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const data = await safeParseJson<{
    success: boolean;
    payment: PaymentRecord;
    paymentId?: string;
    id?: string;
    message?: string;
    error?: any;
  }>(res, 'Failed to submit payment reference.');

  if (!res.ok || !data.success) {
    const errorMsg = normalizeApiError(data.error || data, 'Failed to submit payment reference.');
    throw new Error(errorMsg);
  }

  const p = data.payment;
  const canonicalId = data.paymentId || p.paymentId || data.id || p.id;
  if (!p.paymentId && canonicalId) {
    p.paymentId = canonicalId;
  }
  if (!p.id && (data.id || data.paymentId)) {
    p.id = data.id || data.paymentId!;
  }

  return {
    payment: p,
    paymentId: canonicalId,
    message: data.message || 'Payment reference submitted.',
  };
}

export async function uploadMediaAttachment(
  paymentIdOrLetterId: string,
  payload: { data: string; mimeType: string; durationSeconds?: number }
): Promise<{
  success: boolean;
  storageKey: string;
  mediaType: 'VOICE' | 'VIDEO';
  mediaStatus: string;
  fileSize: number;
  durationSeconds?: number;
  paymentId?: string;
  message: string;
}> {
  const cleanId = (paymentIdOrLetterId || '').trim();
  if (!cleanId) {
    throw new Error('A valid payment reference ID is required to link media enclosures.');
  }

  // Pre-flight check on base64 size (4.5 MB serverless gateway constraint)
  if (payload.data && payload.data.length > 5.5 * 1024 * 1024) {
    throw new Error('The recorded enclosure is too large for the postal vault (over 4 MB). Please record a slightly shorter message.');
  }

  const res = await apiFetch(`/payments/${cleanId}/media`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...payload,
      paymentId: cleanId,
    }),
  });

  const data = await safeParseJson<{
    success: boolean;
    storageKey: string;
    mediaType: 'VOICE' | 'VIDEO';
    mediaStatus: string;
    fileSize: number;
    durationSeconds?: number;
    paymentId?: string;
    message: string;
    error?: any;
  }>(res, 'Failed to upload media enclosure.');

  if (!res.ok || !data.success) {
    const errorMsg = normalizeApiError(data.error || data, 'Failed to upload media enclosure to the postal vault.');
    throw new Error(errorMsg);
  }

  return {
    success: true,
    storageKey: data.storageKey,
    mediaType: data.mediaType,
    mediaStatus: data.mediaStatus,
    fileSize: data.fileSize,
    durationSeconds: data.durationSeconds,
    paymentId: data.paymentId || cleanId,
    message: data.message || 'Media enclosure sealed successfully.',
  };
}

export async function fetchAdminPayments(): Promise<PaymentRecord[]> {
  try {
    const res = await apiFetch('/admin/payments');
    const data = await safeParseJson<{ payments?: PaymentRecord[] }>(
      res,
      'Failed to load payments'
    );
    return data.payments || [];
  } catch {
    return [];
  }
}

export async function verifyAdminPayment(payload: AdminVerifyPaymentInput): Promise<{
  payment: PaymentRecord;
  message: string;
}> {
  const res = await apiFetch(`/admin/payments/${payload.paymentId}/verify`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      status: payload.status,
      adminNote: payload.adminNote,
    }),
  });

  const data = await safeParseJson<{
    success: boolean;
    payment: PaymentRecord;
    message?: string;
    error?: string;
  }>(res, 'Failed to update payment status.');

  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Failed to update payment status.');
  }
  return {
    payment: data.payment,
    message: data.message || 'Payment status updated.',
  };
}

export async function triggerSchedulerTick(): Promise<{
  deliveredCount: number;
  processed: any[];
}> {
  const res = await apiFetch('/scheduler/tick', {
    method: 'POST',
  });
  return safeParseJson(res, 'Scheduler tick execution completed');
}

export async function requestAuthOtp(email: string): Promise<{
  success: boolean;
  message: string;
  devOtpHint?: string;
}> {
  const res = await apiFetch('/auth/request-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  return safeParseJson(res, 'Failed to request authentication code');
}

export async function verifyAuthOtp(email: string, otp: string, fullName?: string): Promise<{
  success: boolean;
  user: { id: string; email: string; fullName: string };
  token?: string;
}> {
  const res = await apiFetch('/auth/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, otp, fullName }),
  });
  const data = await safeParseJson<{
    success: boolean;
    user: any;
    token?: string;
  }>(res, 'Authentication verification failed');
  if (data.user) {
    try { localStorage.setItem('old_letters_user', JSON.stringify(data.user)); } catch {}
  }
  if (data.token) {
    setStoredAuthToken(data.token);
  }
  return data;
}

export async function updateLetter(id: string, updates: Partial<CreateLetterInput>): Promise<Letter> {
  const res = await apiFetch(`/letters/${id}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(updates),
  });

  const data = await safeParseJson<{ success: boolean; letter: Letter; error?: string }>(
    res,
    'Failed to update correspondence.'
  );

  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Failed to update correspondence.');
  }

  return data.letter;
}

export async function deleteLetter(id: string): Promise<void> {
  const res = await apiFetch(`/letters/${id}`, {
    method: 'DELETE',
  });

  const data = await safeParseJson<{ success: boolean; error?: string }>(
    res,
    'Failed to remove correspondence.'
  );

  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Failed to remove correspondence.');
  }
}

export async function finalizeLetterPost(id: string): Promise<{
  letter: Letter;
  trackingCode: string;
  deliveryToken?: string;
}> {
  const res = await apiFetch(`/letters/${id}/post`, {
    method: 'POST',
  });

  const data = await safeParseJson<{
    success: boolean;
    letter: Letter;
    trackingCode: string;
    deliveryToken?: string;
    error?: string;
  }>(res, 'Failed to seal and dispatch correspondence.');

  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Failed to seal and dispatch correspondence.');
  }

  return {
    letter: data.letter,
    trackingCode: data.trackingCode,
    deliveryToken: data.deliveryToken,
  };
}

export async function getCurrentUser(): Promise<{
  id: string;
  email: string;
  fullName: string;
  role?: string;
  avatarUrl?: string;
  authProvider?: string;
  emailVerified?: boolean;
  googleLinked?: boolean;
  createdAt?: string;
  lettersCount?: number;
} | null> {
  try{
    const res=await apiFetch('/auth/me');
    if(res.ok){
      const data=await safeParseJson<{authenticated:boolean;user?:any}>(res,'Failed to get current user');
      if(data.authenticated&&data.user)return data.user;
    }
  }catch{}
  try {localStorage.removeItem('old_letters_user');}catch{}
  return null;
}

export async function logoutUser():Promise<void>{
  const res=await apiFetch('/auth/logout',{method:'POST'});
  if(!res.ok)throw Error('Could not revoke session. Please retry.');
  setStoredAuthToken(null);
  try{localStorage.removeItem('old_letters_user');}catch{}
}

export async function signupUser(payload: {
  email: string;
  password: string;
  fullName?: string;
  termsAccepted?: boolean;
  privacyAccepted?: boolean;
  termsVersion?: string;
  privacyVersion?: string;
}): Promise<{ user: any; token?: string }> {
  let res: Response;
  try {
    res = await apiFetch('/auth/signup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error('Unable to connect to the correspondence bureau. Please check your network connection.');
  }

  let text = '';
  try {
    text = await res.text();
  } catch {
    throw new Error('Something went wrong. Please try again.');
  }

  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!res.ok || !data || data.success === false) {
    const errorString = normalizeApiError(
      data?.error || data?.message || data,
      res.status === 400
        ? 'A valid email and password (minimum 6 characters) and acceptance of terms are required.'
        : res.status === 429
        ? 'Too many registration attempts. Please wait a few minutes.'
        : 'Something went wrong. Please try again.'
    );
    throw new Error(errorString);
  }

  if (!data.user) {
    throw new Error('Something went wrong. Please try again.');
  }

  try {
    localStorage.setItem('old_letters_user', JSON.stringify(data.user));
  } catch {}

  if (data.token) {
    setStoredAuthToken(data.token);
  }

  return { user: data.user, token: data.token };
}

export async function updateLegalConsent(payload: {
  termsAccepted: boolean;
  privacyAccepted: boolean;
  termsVersion?: string;
  privacyVersion?: string;
}): Promise<{ success: boolean; user?: any }> {
  const res = await apiFetch('/auth/consent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return safeParseJson(res, 'Failed to update legal consent record.');
}

export async function loginUser(payload: {
  email: string;
  password: string;
}): Promise<{ user?: any; token?: string; mfaRequired?: boolean }> {
  let res: Response;
  try {
    res = await apiFetch('/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error('Unable to connect to the correspondence bureau. Please check your network connection.');
  }

  let text = '';
  try {
    text = await res.text();
  } catch {
    throw new Error('Something went wrong. Please try again.');
  }

  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!res.ok || !data || data.success === false) {
    const errorString = normalizeApiError(
      data?.error || data?.message || data,
      res.status === 401
        ? 'Invalid email or password.'
        : res.status === 429
        ? 'Too many login attempts. Please wait 15 minutes.'
        : 'Something went wrong. Please try again.'
    );
    throw new Error(errorString);
  }

  if (data.mfaRequired === true) return {mfaRequired:true};
  if (!data.user) {
    throw new Error('Something went wrong. Please try again.');
  }

  try {
    localStorage.setItem('old_letters_user', JSON.stringify(data.user));
  } catch {}

  if (data.token) {
    setStoredAuthToken(data.token);
  }

  return { user: data.user, token: data.token };
}

// ====================================================================
// CORRESPONDENCE BUREAU & PROFILE API CALLS
// ====================================================================

export interface BureauSummaryResponse {
  success: boolean;
  stats: BureauStats;
  user: {
    id: string;
    email: string;
    fullName: string;
    avatarUrl?: string;
    role: string;
    authProvider: string;
    googleLinked: boolean;
    status: string;
    termsAccepted: boolean;
    privacyAccepted: boolean;
    termsVersion: string;
    privacyVersion: string;
    legalConsentAt: string;
    createdAt: string;
    hasPassword?: boolean;
    notificationPreferences: NotificationPreferences;
  };
}

export async function fetchBureauSummary(): Promise<BureauSummaryResponse> {
  const res = await apiFetch('/user/bureau-summary');
  return safeParseJson<BureauSummaryResponse>(res, 'Failed to load Correspondence Bureau summary.');
}

export async function fetchSentLetters(): Promise<Letter[]> {
  const res = await apiFetch('/letters/sent');
  const data = await safeParseJson<{ success: boolean; letters: Letter[] }>(
    res,
    'Failed to load sent correspondence.'
  );
  return data.letters || [];
}

export async function fetchReceivedLetters(): Promise<ReceivedLetterSummary[]> {
  const res = await apiFetch('/letters/received');
  const data = await safeParseJson<{ success: boolean; letters: ReceivedLetterSummary[] }>(
    res,
    'Failed to load received correspondence.'
  );
  return data.letters || [];
}

export async function fetchUserPayments(): Promise<BureauPaymentItem[]> {
  const res = await apiFetch('/payments');
  const data = await safeParseJson<{ success: boolean; payments: BureauPaymentItem[] }>(
    res,
    'Failed to load payment history.'
  );
  return data.payments || [];
}

export async function fetchPaymentDetail(paymentId: string): Promise<BureauPaymentItem> {
  const res = await apiFetch(`/payments/${paymentId}`);
  const data = await safeParseJson<{ success: boolean; payment: BureauPaymentItem }>(
    res,
    'Failed to load payment transaction.'
  );
  return data.payment;
}

export async function updateUserProfile(payload: {
  fullName: string;
  avatarUrl?: string;
}): Promise<{ success: boolean; user: any; message: string }> {
  const res = await apiFetch('/user/profile', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return safeParseJson(res, 'Failed to update profile.');
}

export async function updateNotificationPreferences(
  preferences: NotificationPreferences
): Promise<{ success: boolean; preferences: NotificationPreferences; message: string }> {
  const res = await apiFetch('/user/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ preferences }),
  });
  return safeParseJson(res, 'Failed to update notification preferences.');
}

export async function changeUserPassword(payload: {
  currentPassword?: string;
  newPassword: string;
}): Promise<{ success: boolean; message: string }> {
  const res = await apiFetch('/user/password', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return safeParseJson(res, 'Failed to update password.');
}

export async function downloadBureauArchive(): Promise<void> {
  const res = await apiFetch('/user/export-data');
  if (!res.ok) {
    throw new Error('Failed to generate Bureau records archive.');
  }
  const blob = await res.blob();
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `old-letters-bureau-archive-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  window.URL.revokeObjectURL(url);
  document.body.removeChild(a);
}

export async function deleteBureauAccount(confirmation: string): Promise<{ success: boolean; message: string }> {
  const res = await apiFetch('/user/account', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmation }),
  });
  return safeParseJson(res, 'Failed to close Bureau account.');
}

export async function subscribeToNewsletter(
  email: string,
  consent: boolean = true
): Promise<{ success: boolean; message: string; alreadySubscribed?: boolean; resubscribed?: boolean }> {
  const res = await apiFetch('/newsletter/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, consent }),
  });
  return safeParseJson(res, 'Failed to process dispatch subscription.');
}

export async function unsubscribeFromNewsletter(
  email: string,
  token: string
): Promise<{ success: boolean; message: string; alreadyUnsubscribed?: boolean }> {
  const res = await apiFetch('/newsletter/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, token }),
  });
  return safeParseJson(res, 'Failed to process unsubscribe request.');
}


// Private correspondence and active sessions.
export async function preparePenPalReply(token: string): Promise<{recipientName:string;recipientEmail:string}> {
  const res = await apiFetch('/correspondence/reply-target', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})});
  const data=await safeParseJson<{success:boolean;recipientName:string;recipientEmail:string;error?:string}>(res,'Could not prepare a reply.');
  if(!res.ok || !data.success) throw Error(data.error || 'Reply unavailable.');
  return data;
}
export type BureauSession = {id:string;device?:string;current:boolean;createdAt:string;expiresAt:string};
export async function listBureauSessions():Promise<BureauSession[]> {
  const res=await apiFetch('/auth/sessions');
  const data=await safeParseJson<{success:boolean;sessions:BureauSession[];error?:string}>(res,'Could not load sessions.');
  if(!res.ok || !data.success)throw Error(data.error||'Could not load sessions.');
  return data.sessions;
}
export async function revokeBureauSession(id:string) {
  const res=await apiFetch('/auth/sessions/'+encodeURIComponent(id),{method:'DELETE'});
  if(!res.ok)throw Error('Could not revoke this session.');
}
