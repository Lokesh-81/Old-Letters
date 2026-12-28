import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const ISSUER = 'oldletters-bureau-v2';
const localSecret = crypto.randomBytes(32).toString('hex');
export const isProduction = () => process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
export const testOnly = () => process.env.NODE_ENV === 'test' && !process.env.VERCEL && process.env.ENABLE_TEST_ROUTES === '1';

// No fixed or public production secret. Local process-only keys are never accepted in production.
export function sessionKey(): string {
  const key = process.env.SESSION_SECRET || process.env.JWT_SECRET;
  if (key && key.length >= 32 && !/old-letters-(?:super-confidential|cron-secure)/i.test(key)) return key;
  if (isProduction()) throw new Error('Session signing key is not configured securely');
  return localSecret;
}
export function secureEqual(a: string, b: string): boolean {
  const ah = crypto.createHash('sha256').update(a).digest();
  const bh = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ah, bh);
}
export function keyedDigest(purpose: string, value: string): string {
  const key = crypto.createHmac('sha256', sessionKey()).update('oldletters:' + purpose).digest();
  return crypto.createHmac('sha256', key).update(value).digest('hex');
}
export function otpDigest(purpose: string, recipient: string, code: string): string {
  return 'hmac:v1:' + keyedDigest('otp:' + purpose, recipient + '\0' + code);
}
export function otpMatches(stored: string, purpose: string, recipient: string, code: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  // Legacy outstanding OTPs expire naturally. They are purpose-isolated by the lookup.
  const actual = stored.startsWith('hmac:v1:') ? otpDigest(purpose, recipient, code) :
    crypto.createHash('sha256').update(code).digest('hex');
  return secureEqual(stored, actual);
}
export function signUserSession(user: {id:string; email:string}, method: 'password'|'google'|'otp'|'test'|'passkey', sid: string): string {
  return jwt.sign({id:user.id,email:user.email,scope:'user_session',method,sid}, sessionKey(), {
    algorithm:'HS256', issuer:ISSUER, audience:'user', expiresIn:'7d', jwtid:sid,
  });
}
export function verifyUserSession(token: string): any {
  const decoded = jwt.verify(token,sessionKey(),{algorithms:['HS256'],issuer:ISSUER,audience:'user'}) as any;
  if (decoded.scope !== 'user_session' || typeof decoded.id !== 'string' || typeof decoded.sid !== 'string' || decoded.jti !== decoded.sid) throw Error('Invalid session');
  return decoded;
}
export function signRecipientSession(letterId:string, tokenHash:string): string {
  return jwt.sign({letterId, tokenHash, verified:true,scope:'recipient_read'},sessionKey(), {
    algorithm:'HS256', issuer:ISSUER, audience:'recipient', expiresIn:'2h',
  });
}
export function verifyRecipientSession(token:string,letterId:string,tokenHash?:string): boolean {
  try {
    const decoded=jwt.verify(token.startsWith('rcpt_')?token.slice(5):token,sessionKey(),{algorithms:['HS256'],issuer:ISSUER,audience:'recipient'}) as any;
    return decoded.scope==='recipient_read' && decoded.verified===true && decoded.letterId===letterId &&
      (tokenHash === undefined || secureEqual(String(decoded.tokenHash),tokenHash));
  } catch {return false;}
}
export function allowedOrigin(origin:string|undefined, appUrl:string): boolean {
  if (!origin) return false;
  const allowed = new Set([appUrl, 'https://oldletters.vercel.app','https://old-letters.vercel.app',
    ...(process.env.VERCEL_URL ? ['https://'+process.env.VERCEL_URL] : []),
    ...(process.env.TRUSTED_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean)]);
  if (allowed.has(origin)) return true;
  return !isProduction() && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
export function deliveryArrived(letter:any, deliveryTimeMs:number, now=Date.now()):boolean {
  return !['DRAFT','CANCELLED','RECALLED'].includes(String(letter.status).toUpperCase()) &&
    Number.isFinite(deliveryTimeMs) && now>=deliveryTimeMs;
}
export function requiredVerification(letter:any, recipient?:any, legacyAlias=false): 'otp'|'passphrase'|'open' {
  const method=letter.recipientVerificationMethod || recipient?.verificationMethod;
  if (method === 'passphrase') return 'passphrase';
  if (method === 'otp') return 'otp';
  // Old weak links may still recover through verified recipient email, never open access.
  return method==='open' && !legacyAlias ? 'open':'otp';
}
export function parseCanonicalDelivery(value:unknown, hours:unknown, now=Date.now()):Date {
  const h = typeof hours === 'number' && Number.isFinite(hours) ? Math.max(48,hours):48;
  const earliest = now + h*3600000;
  const parsed = typeof value==='string' || value instanceof Date ? new Date(value).getTime():NaN;
  // Preserve requested later dates; always enforce the actual minimum on the server.
  return new Date(Math.max(earliest, Number.isFinite(parsed)?parsed:earliest));
}
export function paymentPrice(feature:string):number {
  if (['VIDEO','VIDEO_NOTE','VIDEO_MESSAGE'].includes(feature)) return 149;
  if (feature==='LIVE_MEETING') return 299;
  if (['VOICE','VOICE_NOTE','VOICE_MESSAGE'].includes(feature)) return 99;
  throw Error('Unsupported paid feature');
}
