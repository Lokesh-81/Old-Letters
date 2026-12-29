import express from 'express';
import fs from 'fs';
import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import cookieParser from 'cookie-parser';
import { issueOtp, consumeOtp } from './src/lib/otp-challenge';
import bcrypt from 'bcryptjs';
import passport from 'passport';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import {
  sendMail,
  isEmailConfigured,
  SENDER_EMAIL,
  SENDER_NAME,
  logEmailDispatch,
  sendLetterDispatchedSenderEmail,
  sendLetterDispatchedRecipientEmail,
  sendHalfwaySenderEmail,
  sendHalfwayRecipientEmail,
  sendPreArrivalOtpRecipientEmail,
  sendArrivalRecipientEmail,
  sendPaymentSubmittedSenderEmail,
  sendPaymentApprovedEmail,
  sendPaymentIssueEmail,
  sendNewsletterWelcomeEmail,
  sendNewsletterUnsubscribedEmail,
} from './src/lib/email';
import {
  CreateLetterSchema,
  ClientEnvelopeSchema,
  SubmitPaymentSchema,
  AdminVerifyPaymentSchema,
  RecipientVerifySchema,
  CURRENT_TERMS_VERSION,
  CURRENT_PRIVACY_VERSION,
  NewsletterSubscribeSchema,
  NewsletterUnsubscribeSchema,
} from './src/types/backend';
import {
  getDb,
  setupDatabaseIndexes,
  isUsingAtlas,
  getSanitizedMongoUri,
  ObjectId,
  LetterDoc,
  UserDoc,
  SubscriberDoc,
  DeliveryTokenDoc,
  OtpCodeDoc,
  PaymentDoc,
  PaidFeatureDoc,
  AuditLogDoc,
  DeliveryEventDoc,
  LetterRecipientDoc,
  LetterTemplateDoc,
  AdminUserDoc,
  LetterMediaDoc,
  uploadGridFSBuffer,
  downloadGridFSBuffer,
  deleteGridFSFile,
  consumeDistributedRateLimit,
  RateLimitStatus,
} from './src/lib/mongodb';
import { seedDatabase } from './scripts/seed';
import { ADMIN_EMAILS, isAdminEmail, isUserAdminRole } from './src/lib/admin';
import { getClientIp, validateMediaSignature, validateScreenshotUrl } from './src/lib/security';
import { sessionKey, signUserSession, verifyUserSession, signRecipientSession, verifyRecipientSession, secureEqual, keyedDigest, otpDigest, otpMatches, allowedOrigin, deliveryArrived, requiredVerification, parseCanonicalDelivery, paymentPrice, testOnly, isProduction } from './src/lib/server-security';
import { dispatchWithRetry } from './src/lib/mail-outbox';
import {validatePhotoAttachments} from './src/lib/private-photos';
import { registerPasskeyRoutes, pendingFirstFactor, clearPending } from './src/lib/passkey-auth';
import { protectLetterFields, readLetterFields, protectDeliveryToken, readDeliveryToken, encryptionReady,encryptionWritesEnabled,encryptionConfigurationStatus,protectValue,readValue } from './src/lib/private-data';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const PORT = parseInt(process.env.PORT || '3000', 10);
const isProd = isProduction();
const getProductionAppUrl = (): string => {
  if (process.env.APP_URL) {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/\/+$/, '')}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL.replace(/\/+$/, '')}`;
  }
  if (process.env.NODE_ENV === 'production') {
    return 'https://oldletters.vercel.app';
  }
  return `http://localhost:${PORT}`;
};

const APP_URL = getProductionAppUrl();

// Security Headers, Vercel Path Normalization & Request Parsers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), interest-cohort=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');

  // Restrictive Content Security Policy allowing required fonts, assets, and Google Auth
  const cspDirectives = [
    "default-src 'self'",
    "script-src 'self' https://accounts.google.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https: https://oldletters.vercel.app https://assets.watermelon.sh",
    "media-src 'self' blob: data:",
    isProd ? "connect-src 'self' https://accounts.google.com" : "connect-src 'self' ws://localhost:* http://localhost:* https://accounts.google.com",
    "frame-src 'self' https://accounts.google.com",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self' https://accounts.google.com",
  ].join('; ');
  res.setHeader('Content-Security-Policy', cspDirectives);

  // CORS & Origin Validation: Never use Access-Control-Allow-Origin: * on authenticated APIs
  const origin = req.headers.origin;
  const isAllowedOrigin = allowedOrigin(origin, APP_URL);
  res.vary('Origin');

  if (origin && isAllowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Recipient-Token');
  }

  // Preflight check
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  // CSRF Defense: Reject state-changing requests from disallowed third-party origins
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    if ((origin && !isAllowedOrigin) || (!origin && req.headers['sec-fetch-site'] === 'cross-site')) {
      return res.status(403).json({ success: false, error: 'Forbidden: Untrusted request origin.' });
    }
  }

  // Prevent search engines from indexing private, authenticated, administrative, and tokenized routes
  const reqPathLower = (req.path || '').toLowerCase();
  if (
    reqPathLower.startsWith('/api') ||
    reqPathLower.startsWith('/letter/') ||
    reqPathLower.startsWith('/admin') ||
    reqPathLower.startsWith('/bureau') ||
    reqPathLower.startsWith('/profile') ||
    reqPathLower.startsWith('/account') ||
    reqPathLower.startsWith('/composer') ||
    reqPathLower.startsWith('/archive') ||
    reqPathLower.startsWith('/payment')
  ) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  }

  // Restore path rewritten by Vercel serverless functions
  const forwardedUri = (req.headers['x-forwarded-uri'] || req.headers['x-matched-path'] || req.headers['x-invoke-path']) as string | undefined;
  if (process.env.VERCEL && forwardedUri && forwardedUri.startsWith('/api') && !req.url.startsWith('/api')) {
    req.url = forwardedUri;
  } else if (!req.url.startsWith('/api') && (
    req.url.startsWith('/payments') ||
    req.url.startsWith('/letters') ||
    req.url.startsWith('/auth') ||
    req.url.startsWith('/admin') ||
    req.url.startsWith('/delivery') ||
    req.url.startsWith('/user') ||
    req.url.startsWith('/scheduler')
  )) {
    req.url = `/api${req.url}`;
  }

  next();
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(cookieParser());
app.use(passport.initialize());

// Ensure all /api responses default to application/json header unless redirecting or streaming
app.use('/api', (req, res, next) => {
  if (!req.path.includes('/auth/google') && !req.path.includes('/media/')) {
    res.setHeader('Content-Type', 'application/json');
  }
  next();
});

const adminEmail = process.env.ADMIN_EMAIL || 'admin@old-letters.in';

// Helpers
function hashSha256(val: string): string {
  return crypto.createHash('sha256').update(val).digest('hex');
}

// User Session Payload Interface
export interface SessionUser {
  id: string;
  email: string;
  fullName?: string;
  role?: 'USER' | 'ADMIN';
  avatarUrl?: string;
  authProvider?: 'EMAIL' | 'GOOGLE' | 'BOTH';
  emailVerified?: boolean;
}

declare global {
  namespace Express {
    interface User extends SessionUser {}
    interface Request {
      user?: SessionUser;
    }
  }
}

export type AuthenticatedRequest = express.Request;

// Helper to determine production cookie security
function getCookieSecurity(req: express.Request): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  if (req.secure) return true;
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string' && forwardedProto.toLowerCase().includes('https')) return true;
  if (req.protocol === 'https') return true;
  if (req.hostname && !req.hostname.includes('localhost') && !req.hostname.includes('127.0.0.1')) {
    return true;
  }
  return false;
}

// Session cookies carry a revocable server-side session identifier, not user roles.
function setSessionCookie(res: express.Response, req: express.Request, token: string) {
  res.cookie('oldletters_session', token, { httpOnly: true, secure: getCookieSecurity(req), sameSite: 'lax', maxAge: 7*24*3600*1000, path: '/' });
  res.cookie('oldletters_logged_in', '1', { httpOnly: false, secure: getCookieSecurity(req), sameSite: 'lax', maxAge: 7*24*3600*1000, path: '/' });
}
function clearSessionCookie(res: express.Response, req: express.Request) {
  const secure=getCookieSecurity(req);
  for(const name of ['oldletters_session','oldletters_logged_in']) {
    res.clearCookie(name,{path:'/',secure,sameSite:'lax'});
    res.clearCookie(name,{path:'/',secure,sameSite:'none'});
  }
}
type AuthRequest = express.Request & { sessionId?:string; sessionMethod?:string; sessionCreatedAt?:Date };
async function issueSession(req:express.Request,res:express.Response,user:SessionUser,method:'password'|'google'|'otp'|'test'|'passkey',mfaVerified=false) {
  const db=await getDb();
  const identity=await db.collection('users').findOne({_id:ObjectId.isValid(user.id)?new ObjectId(user.id):user.id as any});
  if(identity?.mfaEnabled===true&&!mfaVerified){clearSessionCookie(res,req);if(['password','google','otp'].includes(method))await pendingFirstFactor(req,res,user.id,method,getCookieSecurity(req));return null;}
  const sid=crypto.randomBytes(32).toString('hex');
  const token=signUserSession(user,method,sid);
  const now=new Date();
  await db.collection('userSessions').insertOne({ sid, userId:user.id, method,mfaVerified, createdAt:now, expiresAt:new Date(now.getTime()+7*86400000), revoked:false,
    device:(req.headers['user-agent']||'Unknown').slice(0,200) });
  setSessionCookie(res,req,token);
  return token;
}
const authenticateToken: express.RequestHandler = async (req:AuthRequest,res,next) => {
  const bearer = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  const token=req.cookies?.oldletters_session || bearer;
  if(!token || typeof token!=='string' || token.length>8192) return next();
  try {
    const decoded=verifyUserSession(token);
    const db=await getDb();
    const record=await db.collection('userSessions').findOne({sid:decoded.sid,userId:decoded.id,revoked:{$ne:true},expiresAt:{$gt:new Date()}});
    if(!record)return next();
    const user=await db.collection('users').findOne({_id:ObjectId.isValid(decoded.id)?new ObjectId(decoded.id):decoded.id});
    if(!user || ['SUSPENDED','DELETED'].includes(user.status) || user.email!==decoded.email || (user.mfaEnabled===true&&record.mfaVerified!==true)) return next();
    req.user={id:user._id.toString(),email:user.email,fullName:user.fullName,avatarUrl:user.avatarUrl,role:user.role||'USER',authProvider:user.authProvider,emailVerified:user.emailVerified===true};
    req.sessionId=record.sid;req.sessionMethod=record.method;req.sessionCreatedAt=record.createdAt;
  } catch { /* fail closed; never restore identity from a token alone */ }
  next();
};

app.use(authenticateToken);

// Require Authentication Middleware
const requireAuth: express.RequestHandler = (req, res, next) => {
  if (!req.user || !req.user.id) {
    return res.status(401).json({
      success: false,
      authenticated: false,
      error: 'Authentication required. Please sign in to access your correspondence.',
    });
  }
  next();
};

registerPasskeyRoutes(app,{requireAuth,issueSession,rateLimit:checkDistributedRateLimit,clientIp:getClientIp,secureCookie:getCookieSecurity});

// Admin Verification Helper (Strict Server-Side Only)
async function verifyAdminServerSide(req: AuthRequest): Promise<boolean> {
  // A fresh provider-verified email or email OTP is mandatory for privileged access;
  // never permit self-registered, unverified or stale JWT role claims.
  if (!req.user?.id || !req.user.emailVerified || !['google','otp','test'].includes(req.sessionMethod || '')) return false;
  if(req.sessionMethod==='test'&&!testOnly())return false;
  try {
    const db=await getDb();
    const user=await db.collection('users').findOne({_id:(ObjectId.isValid(req.user.id)?new ObjectId(req.user.id):req.user.id) as any});
    if(!user || user.emailVerified!==true || ['SUSPENDED','DELETED'].includes(user.status))return false;
    const registry=await db.collection('adminUsers').findOne({email:user.email,role:'ADMIN',revoked:{$ne:true}});
    return (isAdminEmail(user.email) || !!registry) && isUserAdminRole(user.role);
  } catch {return false;}
}

// Require Admin Middleware
const requireAdmin: express.RequestHandler = async (req, res, next) => {
  // 1. Verify normal authenticated session. Return 401 for unauthenticated users.
  if (!req.user || !req.user.id || !req.user.email) {
    return res.status(401).json({
      success: false,
      authenticated: false,
      error: 'Authentication required. Please sign in to access bureau administrative controls.',
    });
  }

  // 2. Resolve the authenticated user and verify admin role / authorized admin email.
  const isAdmin = await verifyAdminServerSide(req);

  // 3. Return HTTP 403 for authenticated non-admin users.
  if (!isAdmin) {
    return res.status(403).json({
      success: false,
      error: 'Forbidden: Bureau administrative privileges required.',
    });
  }

  next();
};

// Opaque, user-scoped draft snapshots. The server never receives the draft key.
app.get('/api/user/draft-vault',requireAuth,async(req,res)=>{
  try{res.set('Cache-Control','no-store');const row=await (await getDb()).collection('encryptedDraftVaults').findOne({_id:req.user!.id as any});
    res.json({success:true,ownerId:req.user!.id,version:row?.version||0,envelope:row?.envelope});
  }catch{res.status(503).json({success:false,error:'Draft vault unavailable.'});}
});
app.put('/api/user/draft-vault',requireAuth,async(req,res)=>{
  try{res.set('Cache-Control','no-store');if(!await checkDistributedRateLimit(req,res,'draft-vault:'+req.user!.id,20,15*60000))return res.status(429).json({success:false,error:'Too many sync requests.'});
    if(req.body?.ownerId!==undefined&&req.body.ownerId!==req.user!.id)return res.status(403).json({success:false,error:'Draft vault account mismatch.'});
    const version=req.body?.version,parsed=ClientEnvelopeSchema.safeParse(req.body?.envelope);
    if(!Number.isSafeInteger(version)||version<0||!parsed.success)return res.status(400).json({success:false,error:'Invalid encrypted snapshot.'});
    const collection=(await getDb()).collection('encryptedDraftVaults'),uid=req.user!.id as any;
    if(version===0){try{await collection.insertOne({_id:uid,version:1,envelope:parsed.data,updatedAt:new Date()});}catch(e:any){if(e.code===11000)return res.status(409).json({success:false,error:'Drafts changed on another device. Sync again.'});throw e;}}
    else{const result=await collection.updateOne({_id:uid,version},{$set:{envelope:parsed.data,updatedAt:new Date()},$inc:{version:1}});if(result.modifiedCount!==1)return res.status(409).json({success:false,error:'Drafts changed on another device. Sync again.'});}
    res.json({success:true,version:version+1});
  }catch{res.status(503).json({success:false,error:'Draft sync unavailable.'});}
});

const publicAnalyticsPages=['landing','how-it-works','privacy','terms','cookies'];
app.post('/api/analytics/public-view',async(req,res)=>{
  try{const page=req.body?.page;if(typeof page!=='string'||!publicAnalyticsPages.includes(page)||Object.keys(req.body).length!==1)return res.status(400).json({success:false,error:'Invalid page.'});
    if(!await checkDistributedRateLimit(req,res,'public-view:'+getClientIp(req),60,15*60000))return res.status(429).json({success:false,error:'Too many requests.'});
    const day=new Date().toISOString().slice(0,10);await (await getDb()).collection('publicDailyViews').updateOne({_id:(day+':'+page) as any},{$inc:{count:1},$setOnInsert:{day,page}},{upsert:true});res.json({success:true});
  }catch{res.status(503).json({success:false,error:'Analytics unavailable.'});}
});
app.get('/api/admin/public-analytics',requireAdmin,async(req,res)=>{
  try{res.set('Cache-Control','no-store');const from=new Date(Date.now()-30*86400000).toISOString().slice(0,10);const rows=await (await getDb()).collection('publicDailyViews').find({day:{$gte:from}}).sort({day:-1}).limit(155).toArray();res.json({success:true,rows:rows.map(({day,page,count})=>({day,page,count}))});}
  catch{res.status(503).json({success:false,error:'Analytics unavailable.'});}
});

// Re-export validated security utilities from modular security lib
export { getClientIp, validateMediaSignature, validateScreenshotUrl };

// Attach standard rate limit headers to response
function setRateLimitHeaders(res: express.Response, status: RateLimitStatus) {
  res.setHeader('RateLimit-Limit', status.limit.toString());
  res.setHeader('RateLimit-Remaining', status.remaining.toString());
  res.setHeader('RateLimit-Reset', status.resetSeconds.toString());
  if (!status.allowed && status.retryAfterSeconds > 0) {
    res.setHeader('Retry-After', status.retryAfterSeconds.toString());
  }
}

// Distributed rate limiter backed by MongoDB rateLimits collection with automatic TTL
async function checkDistributedRateLimit(
  req: express.Request,
  res: express.Response,
  key: string,
  limit: number = 5,
  windowMs: number = 15 * 60 * 1000
): Promise<boolean> {
  const status = await consumeDistributedRateLimit(key, limit, windowMs);
  setRateLimitHeaders(res, status);
  return status.allowed;
}

// Rate Limiting Bucket
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(key: string, maxRequests: number = 5, windowMs: number = 15 * 60 * 1000): boolean {
  const now = Date.now();
  const record = rateLimitStore.get(key);
  if (!record || record.resetAt < now) {
    rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (record.count >= maxRequests) {
    return false;
  }
  record.count += 1;
  return true;
}

// ====================================================================
// GOOGLE OAUTH 2.0 CONFIGURATION (Passport Strategy)
// ====================================================================
function getGoogleOAuthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  const callbackUrl = process.env.GOOGLE_CALLBACK_URL?.trim() || `${APP_URL}/api/auth/google/callback`;
  return { clientId, clientSecret, callbackUrl };
}

let googleStrategyConfigured = false;
function ensureGoogleStrategy(): boolean {
  const { clientId, clientSecret, callbackUrl } = getGoogleOAuthConfig();
  if (!clientId || !clientSecret) {
    return false;
  }
  if (googleStrategyConfigured) {
    return true;
  }

  try {
    passport.use(
      new GoogleStrategy(
        {
          clientID: clientId,
          clientSecret: clientSecret,
          callbackURL: callbackUrl,
          proxy: true,
          passReqToCallback: true,
        },
        async (req: any, accessToken: string, refreshToken: string, profile: any, done: any) => {
          try {
            const email = profile.emails?.[0]?.value?.toLowerCase();
            if (!email || !(profile._json?.email_verified === true || profile._json?.verified_email === true || profile.emails?.[0]?.verified === true)) {
              return done(new Error('Verified Google email required'), undefined);
            }

            // Extract explicit pre-authentication consent from session cookie or OAuth state
            let consentData: any = null;
            if (req.cookies?.oldletters_oauth_consent) {
              try {
                consentData = typeof req.cookies.oldletters_oauth_consent === 'string'
                  ? JSON.parse(req.cookies.oldletters_oauth_consent)
                  : req.cookies.oldletters_oauth_consent;
              } catch {}
            }
            const hasExplicitConsent = Boolean(
              consentData &&
              consentData.termsAccepted === true &&
              consentData.privacyAccepted === true
            );

            const db = await getDb();
            const usersColl = db.collection('users');
            const now = new Date();

            // 1. Check if user already exists by googleId
            let user = await usersColl.findOne({ googleId: profile.id });
            if (user) {
              if (['SUSPENDED','DELETED'].includes(user.status)) return done(new Error('Account unavailable'));
              const consentValid = hasExplicitConsent || (user.termsAccepted && user.privacyAccepted && user.termsVersion === CURRENT_TERMS_VERSION);
              if (!consentValid) {
                return done(new Error('CONSENT_REQUIRED'), undefined);
              }

              const role = isAdminEmail(user.email) ? 'ADMIN' : (user.role || 'USER');
              const updateFields: any = { lastLoginAt: now, updatedAt: now, role };
              if (hasExplicitConsent) {
                updateFields.termsAccepted = true;
                updateFields.privacyAccepted = true;
                updateFields.termsVersion = consentData.termsVersion || CURRENT_TERMS_VERSION;
                updateFields.privacyVersion = consentData.privacyVersion || CURRENT_PRIVACY_VERSION;
                updateFields.legalConsentAt = user.legalConsentAt || now;
              }
              if(user.emailVerified!==true && user.passwordHash){
                await usersColl.updateOne({_id:user._id},{$set:{...updateFields,emailVerified:true,authProvider:'GOOGLE'},$unset:{passwordHash:''}});
                await db.collection('userSessions').updateMany({userId:user._id.toString()},{$set:{revoked:true,revokedAt:now}});
              } else await usersColl.updateOne({ _id: user._id }, { $set: updateFields });
              return done(null, {
                id: user._id.toString(),
                email: user.email,
                fullName: user.fullName,
                avatarUrl: user.avatarUrl || profile.photos?.[0]?.value,
                role,
                authProvider: user.authProvider || 'GOOGLE',
                emailVerified: true,
              });
            }

            // 2. Check if user exists by email -> Intelligently Link Google ID!
            user = await usersColl.findOne({ email });
            if (user) {
              if (['SUSPENDED','DELETED'].includes(user.status)) return done(new Error('Account unavailable'));
              const consentValid = hasExplicitConsent || (user.termsAccepted && user.privacyAccepted && user.termsVersion === CURRENT_TERMS_VERSION);
              if (!consentValid) {
                return done(new Error('CONSENT_REQUIRED'), undefined);
              }

              const role = isAdminEmail(email) ? 'ADMIN' : (user.role || 'USER');
              const updateFields: any = {
                googleId: profile.id,
                authProvider: 'BOTH',
                emailVerified: true,
                lastLoginAt: now,
                updatedAt: now,
                role,
                avatarUrl: user.avatarUrl || profile.photos?.[0]?.value,
              };
              if (hasExplicitConsent) {
                updateFields.termsAccepted = true;
                updateFields.privacyAccepted = true;
                updateFields.termsVersion = consentData.termsVersion || CURRENT_TERMS_VERSION;
                updateFields.privacyVersion = consentData.privacyVersion || CURRENT_PRIVACY_VERSION;
                updateFields.legalConsentAt = user.legalConsentAt || now;
              }
              if(user.emailVerified!==true && user.passwordHash){
                await usersColl.updateOne({_id:user._id},{$set:{...updateFields,emailVerified:true,authProvider:'GOOGLE'},$unset:{passwordHash:''}});
                await db.collection('userSessions').updateMany({userId:user._id.toString()},{$set:{revoked:true,revokedAt:now}});
              } else await usersColl.updateOne({ _id: user._id }, { $set: updateFields });
              return done(null, {
                id: user._id.toString(),
                email: user.email,
                fullName: user.fullName,
                avatarUrl: user.avatarUrl || profile.photos?.[0]?.value,
                role,
                authProvider: 'BOTH',
                emailVerified: true,
              });
            }

            // 3. New Google User -> STRICTLY REQUIRE EXPLICIT CONSENT
            if (!hasExplicitConsent) {
              return done(new Error('CONSENT_REQUIRED'), undefined);
            }

            const newUserId = new ObjectId();
            const newUserRole = isAdminEmail(email) ? 'ADMIN' : 'USER';
            const newUser: UserDoc = {
              _id: newUserId,
              email,
              fullName: profile.displayName || email.split('@')[0],
              avatarUrl: profile.photos?.[0]?.value,
              authProvider: 'GOOGLE',
              googleId: profile.id,
              role: newUserRole,
              emailVerified: true,
              termsAccepted: true,
              privacyAccepted: true,
              termsVersion: consentData.termsVersion || CURRENT_TERMS_VERSION,
              privacyVersion: consentData.privacyVersion || CURRENT_PRIVACY_VERSION,
              legalConsentAt: now,
              createdAt: now,
              updatedAt: now,
              lastLoginAt: now,
            };
            await usersColl.insertOne(newUser);
            return done(null, {
              id: newUserId.toString(),
              email: newUser.email,
              fullName: newUser.fullName,
              avatarUrl: newUser.avatarUrl,
              role: newUser.role,
              authProvider: 'GOOGLE',
              emailVerified: true,
            });
          } catch (err) {
            return done(err as any, undefined);
          }
        }
      )
    );
    googleStrategyConfigured = true;
    return true;
  } catch (err) {
    console.error('[Google OAuth Setup Error]', err);
    return false;
  }
}

// Initial strategy registration attempt
ensureGoogleStrategy();

// ====================================================================
// API ROUTES
// ====================================================================

// 1. Health & Config
app.get('/api/health', async (req, res) => {
  let atlasConnected = isUsingAtlas();
  if (!atlasConnected && getSanitizedMongoUri()) {
    try {
      await getDb();
      atlasConnected = isUsingAtlas();
    } catch {
      atlasConnected = false;
    }
  }
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    backend: 'mongodb-atlas',
    atlasConnected,
    emailConfigured: isEmailConfigured(),
    googleOAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    database: 'MongoDB Atlas Protocol',
    security: { encryptionStatus: encryptionConfigurationStatus(), encryptionConfigured: (()=>{try{return encryptionReady()}catch{return false}})(), encryptionWritesEnabled: (()=>{try{return encryptionWritesEnabled()}catch{return false}})(), sessionConfigured: (()=>{try{sessionKey();return true}catch{return false}})() },
  });
});

// Public UPI QR and Payment config
app.get('/api/config/payment', (req, res) => {
  res.json({
    upiId: process.env.UPI_ID || 'oldletters@okhdfcbank',
    upiDisplayName: process.env.UPI_DISPLAY_NAME || 'OLD-LETTERS CORRESPONDENCE',
    paymentQrUrl: process.env.PAYMENT_QR_URL || '/assets/upi-qr.png',
  });
});

// ====================================================================
// NEWSLETTER & DISPATCH SUBSCRIPTION ROUTES
// ====================================================================

// Fallback in-memory subscribers store when MongoDB Atlas connection is not configured
const inMemorySubscribers = new Map<string, any>();

async function findSubscriberDoc(email: string): Promise<any | null> {
  try {
    const db = await getDb();
    return await db.collection<SubscriberDoc>('subscribers').findOne({ email });
  } catch {
    return inMemorySubscribers.get(email) || null;
  }
}

async function insertSubscriberDoc(doc: any): Promise<void> {
  try {
    const db = await getDb();
    await db.collection<SubscriberDoc>('subscribers').insertOne(doc);
  } catch {
    inMemorySubscribers.set(doc.email, doc);
  }
}

async function updateSubscriberDoc(email: string, updateFields: Record<string, any>): Promise<void> {
  try {
    const db = await getDb();
    await db.collection<SubscriberDoc>('subscribers').updateOne(
      { email },
      { $set: updateFields }
    );
  } catch {
    const existing = inMemorySubscribers.get(email);
    if (existing) {
      inMemorySubscribers.set(email, { ...existing, ...updateFields });
    }
  }
}

// 1. Subscribe to Postal Dispatches
app.post(['/api/newsletter/subscribe', '/api/subscribe'], async (req, res) => {
  const ip = getClientIp(req);
  const allowed = await checkDistributedRateLimit(req, res, `newsletter-sub:${ip}`, 5, 10 * 60 * 1000);
  if (!allowed) {
    return res.status(429).json({
      error: 'Too many subscription attempts from this network. Please wait a few moments before trying again.',
    });
  }

  const parseResult = NewsletterSubscribeSchema.safeParse(req.body);
  if (!parseResult.success) {
    const errorMsg =
      (parseResult.error as any).issues?.map((e: any) => e.message).join(', ') ||
      (parseResult.error as any).errors?.[0]?.message ||
      'Invalid subscription details provided.';
    return res.status(400).json({ error: errorMsg });
  }

  const normalizedEmail = parseResult.data.email.toLowerCase().trim();
  const ipHash = keyedDigest('newsletter-ip',ip);

  try {
    const existing = await findSubscriberDoc(normalizedEmail);

    if (existing && existing.status === 'SUBSCRIBED') {
      return res.status(200).json({
        success: true,
        alreadySubscribed: true,
        message: 'You are already subscribed to OLD-LETTERS dispatches. Thank you for your continued readership!',
      });
    }

    const unsubscribeToken = crypto.randomBytes(24).toString('hex');
    const unsubscribeUrl = `${APP_URL}/unsubscribe?token=${unsubscribeToken}&email=${encodeURIComponent(normalizedEmail)}`;

    if (existing && existing.status === 'UNSUBSCRIBED') {
      await updateSubscriberDoc(normalizedEmail, {
        status: 'SUBSCRIBED',
        consentGiven: true,
        consentAt: new Date(),
        resubscribedAt: new Date(),
        unsubscribeToken,
        ipHash,
        updatedAt: new Date(),
      });

      sendNewsletterWelcomeEmail({
        email: normalizedEmail,
        unsubscribeUrl,
      }).catch((err) => console.error('[Newsletter] Welcome email error:', err));

      return res.status(200).json({
        success: true,
        alreadySubscribed: false,
        resubscribed: true,
        message: 'Welcome back! Your subscription to OLD-LETTERS dispatches has been restored.',
        ...(testOnly() ? { devUnsubscribeToken: unsubscribeToken } : {}),
      });
    }

    const newDoc: Omit<SubscriberDoc, '_id'> = {
      email: normalizedEmail,
      status: 'SUBSCRIBED',
      consentGiven: true,
      consentAt: new Date(),
      ipHash,
      unsubscribeToken,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await insertSubscriberDoc(newDoc);

    sendNewsletterWelcomeEmail({
      email: normalizedEmail,
      unsubscribeUrl,
    }).catch((err) => console.error('[Newsletter] Welcome email error:', err));

    return res.status(201).json({
      success: true,
      alreadySubscribed: false,
      message: 'Welcome to OLD-LETTERS. You are now subscribed to our dispatches.',
      ...(testOnly() ? { devUnsubscribeToken: unsubscribeToken } : {}),
    });
  } catch (err: any) {
    console.error('[Newsletter] Subscription error:', err);
    return res.status(500).json({
      error: 'An internal error occurred while processing your subscription. Please try again.',
    });
  }
});

// 2. Unsubscribe from Postal Dispatches (POST)
app.post(['/api/newsletter/unsubscribe', '/api/unsubscribe'], async (req, res) => {
  const ip = getClientIp(req);
  const allowed = await checkDistributedRateLimit(req, res, `newsletter-unsub:${ip}`, 10, 10 * 60 * 1000);
  if (!allowed) {
    return res.status(429).json({
      error: 'Too many unsubscribe attempts from this network. Please wait a few moments before trying again.',
    });
  }

  const parseResult = NewsletterUnsubscribeSchema.safeParse(req.body);
  if (!parseResult.success) {
    const errorMsg =
      (parseResult.error as any).issues?.map((e: any) => e.message).join(', ') ||
      (parseResult.error as any).errors?.[0]?.message ||
      'Valid email and unsubscribe token are required.';
    return res.status(400).json({ error: errorMsg });
  }

  const normalizedEmail = parseResult.data.email.toLowerCase().trim();
  const token = parseResult.data.token.trim();

  try {
    const subscriber = await findSubscriberDoc(normalizedEmail);

    if (!subscriber || subscriber.unsubscribeToken !== token) {
      return res.status(400).json({
        error: 'Invalid or expired unsubscribe link. Please check your link or contact the Mailroom.',
      });
    }

    if (subscriber.status === 'UNSUBSCRIBED') {
      return res.status(200).json({
        success: true,
        alreadyUnsubscribed: true,
        message: 'You have already been unsubscribed from OLD-LETTERS dispatches.',
      });
    }

    await updateSubscriberDoc(normalizedEmail, {
      status: 'UNSUBSCRIBED',
      unsubscribedAt: new Date(),
      updatedAt: new Date(),
    });

    sendNewsletterUnsubscribedEmail({
      email: normalizedEmail,
    }).catch((err) => console.error('[Newsletter] Unsubscribe email notice error:', err));

    return res.status(200).json({
      success: true,
      message: 'You have been successfully unsubscribed from OLD-LETTERS dispatches.',
    });
  } catch (err: any) {
    console.error('[Newsletter] Unsubscribe error:', err);
    return res.status(500).json({
      error: 'An internal error occurred while processing your unsubscribe request. Please try again.',
    });
  }
});

// 3. Unsubscribe from Postal Dispatches (GET - Direct email click link)
app.get(['/api/newsletter/unsubscribe', '/api/unsubscribe'], async (req, res) => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';

  const acceptsJson = req.headers.accept?.includes('application/json');

  if (!email || !token) {
    if (acceptsJson) {
      return res.status(400).json({ error: 'Missing email or unsubscribe token.' });
    }
    return res.redirect(`${APP_URL}/unsubscribe?status=error&message=${encodeURIComponent('Missing email or unsubscribe token.')}`);
  }

  try {
    const subscriber = await findSubscriberDoc(email);

    if (!subscriber || subscriber.unsubscribeToken !== token) {
      if (acceptsJson) {
        return res.status(400).json({ error: 'Invalid or expired unsubscribe link.' });
      }
      return res.redirect(`${APP_URL}/unsubscribe?status=error&message=${encodeURIComponent('Invalid or expired unsubscribe link.')}`);
    }

    if (subscriber.status !== 'UNSUBSCRIBED') {
      await updateSubscriberDoc(email, {
        status: 'UNSUBSCRIBED',
        unsubscribedAt: new Date(),
        updatedAt: new Date(),
      });

      sendNewsletterUnsubscribedEmail({
        email,
      }).catch((err) => console.error('[Newsletter] Unsubscribe email error:', err));
    }

    if (acceptsJson) {
      return res.status(200).json({
        success: true,
        message: 'You have been successfully unsubscribed from OLD-LETTERS dispatches.',
      });
    }

    return res.redirect(`${APP_URL}/unsubscribe?status=success&email=${encodeURIComponent(email)}`);
  } catch (err) {
    if (acceptsJson) {
      return res.status(500).json({ error: 'Internal server error while unsubscribing.' });
    }
    return res.redirect(`${APP_URL}/unsubscribe?status=error&message=${encodeURIComponent('A server error occurred while processing your request.')}`);
  }
});

// 4. Newsletter Subscription Status (verified owner only)
app.get('/api/newsletter/status', async (req: AuthenticatedRequest, res) => {
  const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
  if (!testOnly() && (!req.user?.emailVerified || req.user.email?.toLowerCase()!==email))return res.status(403).json({error:'Subscription status is private.'});
  if (!email) {
    return res.status(400).json({ error: 'Email parameter required.' });
  }

  try {
    const subscriber = await findSubscriberDoc(email);
    if (!subscriber) {
      return res.json({ subscribed: false, status: 'NOT_FOUND' });
    }
    return res.json({
      subscribed: subscriber.status === 'SUBSCRIBED',
      status: subscriber.status,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve status.' });
  }
});

// ====================================================================
// AUTHENTICATION ROUTES (Email/Password, Google OAuth, Sessions)
// ====================================================================

// Current Authenticated User Session
app.get(['/api/auth/me', '/api/me', '/auth/me'], async (req: AuthenticatedRequest, res) => {
  res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  if (!req.user || !req.user.id) {
    return res.json({ authenticated: false, user: null });
  }

  let userDoc: any = null;
  let lettersCount = 0;

  try {
    const db = await getDb();
    const usersColl = db.collection('users');
    const lettersColl = db.collection('letters');

    if (req.user.id) {
      try {
        if (ObjectId.isValid(req.user.id)) {
          userDoc = await usersColl.findOne({ _id: new ObjectId(req.user.id) });
        }
      } catch {}

      if (!userDoc) {
        try {
          userDoc = await usersColl.findOne({ _id: req.user.id as any });
        } catch {}
      }
    }

    if (!userDoc || ['SUSPENDED','DELETED'].includes(userDoc.status)) {
      return res.status(401).json({authenticated:false,user:null});
    }

    if (lettersColl) {
      try {
        lettersCount = await lettersColl.countDocuments({
          $or: [
            { senderId: userDoc?._id?.toString() || req.user.id },
            { senderId: userDoc?._id || req.user.id },
            { senderEmail: req.user.email },
          ],
        });
      } catch {}
    }
  } catch { return res.status(503).json({authenticated:false,user:null}); }

  const effectiveRole = (userDoc?.role === 'ADMIN' || isAdminEmail(userDoc?.email || req.user.email))
    ? 'ADMIN'
    : (userDoc?.role || req.user.role || 'USER');

  const resolvedUser = {
    id: userDoc?._id ? userDoc._id.toString() : req.user.id,
    email: userDoc?.email || req.user.email,
    fullName: userDoc?.fullName || req.user.fullName || req.user.email?.split('@')[0] || 'Correspondent',
    avatarUrl: userDoc?.avatarUrl || req.user.avatarUrl,
    role: effectiveRole,
    authProvider: userDoc?.authProvider || req.user.authProvider || 'GOOGLE',
    emailVerified: userDoc?.emailVerified ?? req.user.emailVerified ?? true,
    googleLinked: !!userDoc?.googleId || req.user.authProvider === 'GOOGLE' || req.user.authProvider === 'BOTH',
    termsAccepted: userDoc?.termsAccepted ?? false,
    privacyAccepted: userDoc?.privacyAccepted ?? false,
    termsVersion: userDoc?.termsVersion || undefined,
    privacyVersion: userDoc?.privacyVersion || undefined,
    legalConsentAt: userDoc?.legalConsentAt ? (typeof userDoc.legalConsentAt === 'string' ? userDoc.legalConsentAt : userDoc.legalConsentAt.toISOString()) : undefined,
    createdAt: userDoc?.createdAt ? (typeof userDoc.createdAt === 'string' ? userDoc.createdAt : userDoc.createdAt.toISOString()) : undefined,
    lettersCount,
  };

  return res.json({
    authenticated: true,
    user: resolvedUser,
  });
});

// Email + Password Registration / Signup
app.post(['/api/auth/register', '/api/auth/signup', '/auth/register', '/auth/signup'], async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '').trim();
    const fullName = String(req.body.fullName || '').trim() || 'Correspondent';

    // Legal Consent Verification: Checkbox MUST be explicitly checked
    const termsAccepted = req.body.termsAccepted === true || req.body.termsAccepted === 'true';
    const privacyAccepted = req.body.privacyAccepted === true || req.body.privacyAccepted === 'true';

    if (!termsAccepted || !privacyAccepted) {
      return res.status(400).json({
        success: false,
        error: 'You must agree to the Terms of Service and Privacy Policy to create an account.',
      });
    }

    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' });
    }
    if (!password || password.length < 10 || Buffer.byteLength(password)>72) {
      return res.status(400).json({ success: false, error: 'Use 10 or more characters, up to 72 UTF-8 bytes.' });
    }

    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:register:${clientIp}`, 25, 15 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many registration attempts from this network. Please try again later.' });
    }
    const emailAllowed = await checkDistributedRateLimit(req, res, `register:${email}`, 6, 15 * 60 * 1000);
    if (!emailAllowed) {
      return res.status(429).json({ success: false, error: 'Too many registration attempts. Please try again later.' });
    }

    const db = await getDb();
    const usersColl = db.collection('users');

    const existing = await usersColl.findOne({ email });
    const passwordHash = await bcrypt.hash(password, 12);
    const now = new Date();

    if (existing) return res.status(400).json({success:false,error:'An account with this email already exists. Sign in using your existing method.'});
    if (isAdminEmail(email)) return res.status(403).json({success:false,error:'Please use verified email access or Google sign-in.'});

    const newUserId = new ObjectId();
    const newUserRole = 'USER';
    const newUser: UserDoc = {
      _id: newUserId,
      fullName,
      email,
      passwordHash,
      authProvider: 'EMAIL',
      role: newUserRole,
      emailVerified: false,
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: req.body.termsVersion || CURRENT_TERMS_VERSION,
      privacyVersion: req.body.privacyVersion || CURRENT_PRIVACY_VERSION,
      legalConsentAt: now,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now,
    };

    await usersColl.insertOne(newUser);

    const userPayload = {
      id: newUserId.toString(),
      email,
      fullName,
      role: newUser.role,
      authProvider: 'EMAIL' as const,
      emailVerified: false,
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: newUser.termsVersion,
      privacyVersion: newUser.privacyVersion,
    };

    const sessionToken = await issueSession(req,res,userPayload,'password');
    if(!sessionToken)return res.json({success:true,mfaRequired:true});
    res.json({ success: true, token: testOnly()?sessionToken:undefined, user: userPayload });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Email + Password Login
app.post(['/api/auth/login', '/auth/login'], async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '').trim();

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password required.' });
    }

    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:login:${clientIp}`, 30, 15 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many login attempts from this network. Please try again later.' });
    }
    const emailAllowed = await checkDistributedRateLimit(req, res, `login:${email}`, 10, 15 * 60 * 1000);
    if (!emailAllowed) {
      return res.status(429).json({ success: false, error: 'Too many login attempts. Please wait 15 minutes.' });
    }

    const db = await getDb();
    const usersColl = db.collection('users');

    const user = await usersColl.findOne({ email });
    if (!user || !user.passwordHash || ['SUSPENDED','DELETED'].includes(user.status)) {
      // Generic invalid credentials message to prevent user enumeration
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }

    if (isProd && ['sender@oldletters.in','recipient@example.com'].includes(email) && password==='letters1892')return res.status(401).json({success:false,error:'Use verified sign-in for this account.'});
    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }

    if (isAdminEmail(email) || user.role === 'ADMIN') return res.status(403).json({success:false,error:'For administrator access, sign in using the verified email code or Google.'});
    const now = new Date();
    let userRole = user.role || 'USER';
    if (isAdminEmail(email)) {
      userRole = 'ADMIN';
      await usersColl.updateOne(
        { _id: user._id },
        { $set: { role: 'ADMIN', lastLoginAt: now, updatedAt: now } }
      );
    } else {
      await usersColl.updateOne({ _id: user._id }, { $set: { lastLoginAt: now, updatedAt: now } });
    }

    const userPayload = {
      id: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      role: userRole,
      authProvider: user.authProvider || 'EMAIL',
      emailVerified: user.emailVerified ?? false,
      termsAccepted: user.termsAccepted ?? false,
      privacyAccepted: user.privacyAccepted ?? false,
      termsVersion: user.termsVersion,
      privacyVersion: user.privacyVersion,
    };

    const sessionToken = await issueSession(req,res,userPayload,'password');
    if(!sessionToken)return res.json({success:true,mfaRequired:true});
    res.json({ success: true, token: testOnly()?sessionToken:undefined, user: userPayload });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Google OAuth Initiation
app.get(['/api/auth/google', '/auth/google'], (req, res, next) => {
  const isConfigured = ensureGoogleStrategy();
  if (!isConfigured) {
    if (req.accepts('html')) {
      return res.redirect('/?auth=google_not_configured');
    }
    return res.status(503).json({
      success: false,
      error: 'Google sign-in is not configured yet. Please use email and password.',
    });
  }

  // Legal Consent Check: User MUST accept Terms of Service & Privacy Policy before initiating Google authentication
  const consentGiven = req.query.consent === 'true' || req.query.consent === '1';
  if (!consentGiven) {
    if (req.accepts('html')) {
      return res.redirect('/?auth=consent_required');
    }
    return res.status(400).json({
      success: false,
      error: 'Consent to Terms of Service and Privacy Policy is required before continuing with Google.',
    });
  }

  const consentPayload = {
    termsAccepted: true,
    privacyAccepted: true,
    termsVersion: (req.query.termsVersion as string) || CURRENT_TERMS_VERSION,
    privacyVersion: (req.query.privacyVersion as string) || CURRENT_PRIVACY_VERSION,
    timestamp: Date.now(),
    nonce: crypto.randomBytes(32).toString('hex'),
  };

  res.cookie('oldletters_oauth_consent', JSON.stringify(consentPayload), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 15 * 60 * 1000,
  });

  const state = consentPayload.nonce;
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    session: false,
    state,
  })(req, res, next);
});

// Google OAuth Callback
app.get(['/api/auth/google/callback', '/auth/google/callback'], (req, res, next) => {
  const isConfigured = ensureGoogleStrategy();
  if (!isConfigured) {
    if (req.accepts('html')) {
      return res.redirect('/?auth=google_not_configured');
    }
    return res.status(503).json({
      success: false,
      error: 'Google sign-in is not configured yet. Please use email and password.',
    });
  }

  let consent:any;
  try { consent=JSON.parse(req.cookies?.oldletters_oauth_consent || '{}'); } catch {}
  if (!consent?.nonce || typeof req.query.state!=='string' || !secureEqual(consent.nonce,req.query.state) || Date.now()-Number(consent.timestamp)>900000) {
    res.clearCookie('oldletters_oauth_consent'); return res.redirect('/?auth=error');
  }
  passport.authenticate('google', { session: false }, async (err: any, user: any) => {
    res.clearCookie('oldletters_oauth_consent');

    if (err || !user) {
      if (err?.message === 'CONSENT_REQUIRED') {
        if (req.accepts('html')) {
          return res.redirect('/?auth=consent_required');
        }
        return res.status(400).json({
          success: false,
          error: 'You must agree to the Terms of Service and Privacy Policy before continuing with Google.',
        });
      }
      console.error('[Google OAuth Error]', err);
      if (req.accepts('html')) {
        return res.redirect('/?auth=error');
      }
      return res.status(401).json({
        success: false,
        error: 'Google authentication failed. Please try again.',
      });
    }

    try {
      const session=await issueSession(req,res,user,'google');
      res.redirect(session?'/?auth=google_success':'/?auth=mfa_required');
    } catch {res.redirect('/?auth=error');}
  })(req, res, next);
});

// Update Policy Consent (For logged-in users when policy versions update)
app.post(['/api/auth/consent', '/auth/consent'], async (req, res) => {
  try {
    const userPayload = (req as any).user;
    if (!userPayload || !userPayload.id) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }
    const { termsAccepted, privacyAccepted, termsVersion, privacyVersion } = req.body;
    if (termsAccepted !== true || privacyAccepted !== true) {
      return res.status(400).json({ success: false, error: 'Terms and Privacy must both be accepted.' });
    }

    const db = await getDb();
    const usersColl = db.collection('users');
    const now = new Date();
    await usersColl.updateOne(
      { _id: new ObjectId(userPayload.id) },
      {
        $set: {
          termsAccepted: true,
          privacyAccepted: true,
          termsVersion: termsVersion || CURRENT_TERMS_VERSION,
          privacyVersion: privacyVersion || CURRENT_PRIVACY_VERSION,
          legalConsentAt: now,
          updatedAt: now,
        },
      }
    );
    res.json({ success: true, message: 'Legal consent updated successfully.' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Google Sign-In Testing / Direct Verification Endpoint
app.post('/api/auth/google/test-login', async (req, res) => {
  if (!testOnly()) return res.status(404).json({success:false,error:'Not found.'});
  try {
    const {
      email,
      googleId,
      fullName,
      avatarUrl,
      termsAccepted,
      privacyAccepted,
      termsVersion,
      privacyVersion,
    } = req.body;

    if (!email || !googleId) {
      return res.status(400).json({ success: false, error: 'Email and googleId required for verification.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const db = await getDb();
    const usersColl = db.collection('users');
    const now = new Date();

    let user = await usersColl.findOne({ googleId });
    if (!user) {
      user = await usersColl.findOne({ email: cleanEmail });
    }

    const hasExplicitConsent = termsAccepted === true && privacyAccepted === true;

    // Strict Server-Side Validation: If user does not exist yet, explicit consent is strictly mandatory!
    if (!user && !hasExplicitConsent) {
      return res.status(400).json({
        success: false,
        error: 'You must agree to the Terms of Service and Privacy Policy before creating an account with Google.',
      });
    }

    if (user) {
      const role = isAdminEmail(cleanEmail) ? 'ADMIN' : (user.role || 'USER');
      const updateFields: any = {
        lastLoginAt: now,
        updatedAt: now,
        googleId,
        role,
        authProvider: user.passwordHash ? 'BOTH' : 'GOOGLE',
        avatarUrl: user.avatarUrl || avatarUrl,
      };
      if (hasExplicitConsent) {
        updateFields.termsAccepted = true;
        updateFields.privacyAccepted = true;
        updateFields.termsVersion = termsVersion || CURRENT_TERMS_VERSION;
        updateFields.privacyVersion = privacyVersion || CURRENT_PRIVACY_VERSION;
        updateFields.legalConsentAt = user.legalConsentAt || now;
      }
      await usersColl.updateOne({ _id: user._id }, { $set: updateFields });
      user = await usersColl.findOne({ _id: user._id });
    } else {
      const newUserId = new ObjectId();
      const newUserRole = isAdminEmail(cleanEmail) ? 'ADMIN' : 'USER';
      const newUser: UserDoc = {
        _id: newUserId,
        email: cleanEmail,
        fullName: fullName || cleanEmail.split('@')[0],
        avatarUrl,
        authProvider: 'GOOGLE',
        googleId,
        role: newUserRole,
        emailVerified: true,
        termsAccepted: true,
        privacyAccepted: true,
        termsVersion: termsVersion || CURRENT_TERMS_VERSION,
        privacyVersion: privacyVersion || CURRENT_PRIVACY_VERSION,
        legalConsentAt: now,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
      };
      await usersColl.insertOne(newUser);
      user = newUser;
    }

    const userPayload = {
      id: user!._id.toString(),
      email: user!.email,
      fullName: user!.fullName,
      role: isAdminEmail(cleanEmail) ? 'ADMIN' : (user!.role || 'USER'),
      authProvider: user!.authProvider,
      emailVerified: user!.emailVerified,
      termsAccepted: user!.termsAccepted ?? true,
      privacyAccepted: user!.privacyAccepted ?? true,
      termsVersion: user!.termsVersion || CURRENT_TERMS_VERSION,
      privacyVersion: user!.privacyVersion || CURRENT_PRIVACY_VERSION,
    };

    const sessionToken = await issueSession(req,res,userPayload,'test');

    res.json({ success: true, user: userPayload, token: sessionToken });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Logout
app.post(['/api/auth/logout', '/auth/logout'], async (req:AuthRequest, res) => {
  try {
    if(req.sessionId)await (await getDb()).collection('userSessions').updateOne({sid:req.sessionId},{$set:{revoked:true,revokedAt:new Date()}});
    clearSessionCookie(res,req);clearPending(res,getCookieSecurity(req));
    res.json({success:true,message:'Logged out successfully.'});
  }catch{res.status(503).json({success:false,error:'Could not revoke session. Please retry.'});}
});
app.get('/api/auth/sessions',requireAuth,async(req:AuthRequest,res)=>{
  try{
    const rows=await (await getDb()).collection('userSessions').find({userId:req.user!.id,revoked:{$ne:true},expiresAt:{$gt:new Date()}}).toArray();
    res.json({success:true,sessions:rows.map(r=>({id:r.sid,device:r.device,createdAt:r.createdAt,expiresAt:r.expiresAt,current:r.sid===req.sessionId}))});
  }catch{res.status(503).json({success:false,error:'Sessions unavailable.'});}
});
app.delete('/api/auth/sessions/:id',requireAuth,async(req:AuthRequest,res)=>{
  try{
    const id=req.params.id;const filter=id==='all'?{userId:req.user!.id}:{userId:req.user!.id,sid:id};
    await (await getDb()).collection('userSessions').updateMany(filter,{$set:{revoked:true,revokedAt:new Date()}});
    if(id==='all'||id===req.sessionId)clearSessionCookie(res,req);
    res.json({success:true});
  }catch{res.status(503).json({success:false,error:'Could not revoke sessions.'});}
});

// ====================================================================
// USER CORRESPONDENCE BUREAU & PROFILE MANAGEMENT
// ====================================================================

// Bureau Summary Statistics (Aggregated from real MongoDB data)
app.get(['/api/user/bureau-summary', '/api/bureau/summary'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const recipientsColl = db.collection('letterRecipients');
    const paymentsColl = db.collection('payments');
    const usersColl = db.collection('users');

    const userId = req.user!.id;
    const userEmail = (req.user!.email || '').toLowerCase();

    // 1. Sent Letters Count (letters penned by this user)
    const sentCount = await lettersColl.countDocuments({
      $or: [
        { senderId: userId },
        ...(ObjectId.isValid(userId) ? [{ senderId: new ObjectId(userId) }] : []),
        ...(req.user!.emailVerified ? [{ senderEmail: userEmail, senderId: {$exists:false} }] : []),
      ],
    });

    // 2. Received Letters Count (letters addressed to this user's email)
    const recipientRecords = req.user!.emailVerified ? await recipientsColl.find({ email: userEmail }).toArray() : [];
    const recipientLetterIds = recipientRecords.map((r: any) => r.letterId);
    const receivedCount = await lettersColl.countDocuments({
      $or: [
        ...(req.user!.emailVerified ? [{ recipientEmail: userEmail }] : [{_id:{$exists:false}}]),
        ...(recipientLetterIds.length > 0
          ? [{ _id: { $in: recipientLetterIds.map((id: any) => (typeof id === 'string' && ObjectId.isValid(id) ? new ObjectId(id) : id)) } }]
          : []),
      ],
    });

    // 3. In Transit Count
    const now = new Date();
    const sentInTransit = await lettersColl.countDocuments({
      $or: [
        { senderId: userId },
        ...(ObjectId.isValid(userId) ? [{ senderId: new ObjectId(userId) }] : []),
        ...(req.user!.emailVerified ? [{ senderEmail: userEmail, senderId: {$exists:false} }] : []),
      ],
      status: { $in: ['SCHEDULED', 'IN_TRANSIT'] },
      deliveryDate: { $gt: now },
    });

    const receivedInTransit = await lettersColl.countDocuments({
      $or: [
        ...(req.user!.emailVerified ? [{ recipientEmail: userEmail }] : [{_id:{$exists:false}}]),
        ...(recipientLetterIds.length > 0
          ? [{ _id: { $in: recipientLetterIds.map((id: any) => (typeof id === 'string' && ObjectId.isValid(id) ? new ObjectId(id) : id)) } }]
          : []),
      ],
      deliveryDate: { $gt: now },
    });
    const inTransitCount = sentInTransit + receivedInTransit;

    // 4. Delivered Count
    const sentDelivered = await lettersColl.countDocuments({
      $or: [
        { senderId: userId },
        ...(ObjectId.isValid(userId) ? [{ senderId: new ObjectId(userId) }] : []),
        ...(req.user!.emailVerified ? [{ senderEmail: userEmail, senderId: {$exists:false} }] : []),
      ],
      status: { $in: ['DELIVERED', 'OPENED'] },
    });

    const receivedDelivered = await lettersColl.countDocuments({
      $or: [
        ...(req.user!.emailVerified ? [{ recipientEmail: userEmail }] : [{_id:{$exists:false}}]),
        ...(recipientLetterIds.length > 0
          ? [{ _id: { $in: recipientLetterIds.map((id: any) => (typeof id === 'string' && ObjectId.isValid(id) ? new ObjectId(id) : id)) } }]
          : []),
      ],
      status: { $in: ['DELIVERED', 'OPENED'] },
    });
    const deliveredCount = sentDelivered + receivedDelivered;

    // 5. Total Amount Spent (sum of approved/paid payments for this user)
    const payments = await paymentsColl.find({
      $or: [
        { userId: userId },
        ...(ObjectId.isValid(userId) ? [{ userId: new ObjectId(userId) }] : []),
      ],
      status: { $in: ['APPROVED', 'PAID'] },
    }).toArray();
    const totalSpent = payments.reduce((acc: number, p: any) => acc + (Number(p.amount) || 0), 0);

    // Fetch user document
    let userDoc: any = null;
    if (ObjectId.isValid(userId)) {
      userDoc = await usersColl.findOne({ _id: new ObjectId(userId) });
    }
    if (!userDoc) {
      userDoc = await usersColl.findOne({ email: userEmail });
    }

    res.json({
      success: true,
      stats: {
        sentCount,
        receivedCount,
        inTransitCount,
        deliveredCount,
        totalSpent,
      },
      user: {
        id: userDoc?._id ? userDoc._id.toString() : userId,
        email: userDoc?.email || req.user!.email,
        fullName: userDoc?.fullName || req.user!.fullName || req.user!.email?.split('@')[0] || 'Correspondent',
        avatarUrl: userDoc?.avatarUrl || req.user!.avatarUrl,
        role: userDoc?.role || req.user!.role || 'USER',
        authProvider: userDoc?.authProvider || req.user!.authProvider || 'EMAIL',
        googleLinked: !!userDoc?.googleId || req.user!.authProvider === 'GOOGLE' || req.user!.authProvider === 'BOTH',
        status: userDoc?.status || 'ACTIVE',
        termsAccepted: userDoc?.termsAccepted ?? true,
        privacyAccepted: userDoc?.privacyAccepted ?? true,
        termsVersion: userDoc?.termsVersion || CURRENT_TERMS_VERSION,
        privacyVersion: userDoc?.privacyVersion || CURRENT_PRIVACY_VERSION,
        legalConsentAt: userDoc?.legalConsentAt
          ? (typeof userDoc.legalConsentAt === 'string' ? userDoc.legalConsentAt : userDoc.legalConsentAt.toISOString())
          : (userDoc?.createdAt ? (typeof userDoc.createdAt === 'string' ? userDoc.createdAt : userDoc.createdAt.toISOString()) : new Date().toISOString()),
        createdAt: userDoc?.createdAt
          ? (typeof userDoc.createdAt === 'string' ? userDoc.createdAt : userDoc.createdAt.toISOString())
          : new Date().toISOString(),
        hasPassword: !!userDoc?.passwordHash,
        notificationPreferences: userDoc?.notificationPreferences || {
          letterDispatched: true,
          deliveryUpdates: true,
          preArrival: true,
          arrival: true,
          paymentUpdates: true,
        },
      },
    });
  } catch (err: any) {
    console.error('Error fetching bureau summary:', err);
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Update Profile (Full Name, Avatar URL)
app.put(['/api/user/profile', '/api/profile'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const fullName = String(req.body.fullName || '').trim();
    const avatarUrl = req.body.avatarUrl !== undefined ? String(req.body.avatarUrl).trim() : undefined;

    if (!fullName) {
      return res.status(400).json({ success: false, error: 'Full name cannot be blank.' });
    }

    const db = await getDb();
    const usersColl = db.collection('users');
    const userId = req.user!.id;

    const updateFields: any = {
      fullName,
      updatedAt: new Date(),
    };
    if (avatarUrl !== undefined) {
      updateFields.avatarUrl = avatarUrl;
    }

    let filter: any = { _id: userId };
    if (ObjectId.isValid(userId)) {
      filter = { _id: new ObjectId(userId) };
    }

    await usersColl.updateOne(filter, { $set: updateFields });

    req.user!.fullName = fullName;
    if (avatarUrl !== undefined) req.user!.avatarUrl = avatarUrl;
    const updatedUserPayload = {
      id: userId,
      email: req.user!.email,
      fullName,
      avatarUrl: avatarUrl !== undefined ? avatarUrl : req.user!.avatarUrl,
      role: req.user!.role,
      authProvider: req.user!.authProvider,
    };
    const sessionToken = undefined;

    res.json({
      success: true,
      message: 'Correspondent profile updated.',
      user: {
        id: userId,
        email: req.user!.email,
        fullName,
        avatarUrl: avatarUrl !== undefined ? avatarUrl : req.user!.avatarUrl,
        role: req.user!.role,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Update Notification Preferences
app.put(['/api/user/preferences', '/api/preferences'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const prefs = req.body.preferences || req.body;
    if (!prefs || typeof prefs !== 'object') {
      return res.status(400).json({ success: false, error: 'Invalid preferences format.' });
    }

    const validPrefs = {
      letterDispatched: prefs.letterDispatched !== false,
      deliveryUpdates: prefs.deliveryUpdates !== false,
      preArrival: prefs.preArrival !== false,
      arrival: prefs.arrival !== false,
      paymentUpdates: prefs.paymentUpdates !== false,
    };

    const db = await getDb();
    const usersColl = db.collection('users');
    const userId = req.user!.id;

    let filter: any = { _id: userId };
    if (ObjectId.isValid(userId)) {
      filter = { _id: new ObjectId(userId) };
    }

    await usersColl.updateOne(filter, {
      $set: {
        notificationPreferences: validPrefs,
        updatedAt: new Date(),
      },
    });

    res.json({
      success: true,
      message: 'Notification preferences recorded in Bureau registry.',
      preferences: validPrefs,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Change Password
app.put(['/api/user/password', '/api/password'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({ success: false, error: 'New password must be at least 8 characters long.' });
    }

    const db = await getDb();
    const usersColl = db.collection('users');
    const userId = req.user!.id;

    let user: any = null;
    if (ObjectId.isValid(userId)) {
      user = await usersColl.findOne({ _id: new ObjectId(userId) });
    }
    if (!user) {
      user = await usersColl.findOne({ email: req.user!.email.toLowerCase() });
    }

    if (!user) {
      return res.status(404).json({ success: false, error: 'Correspondent account not found.' });
    }

    // Verify current password if user has one set
    if (user.passwordHash) {
      if (!currentPassword) {
        return res.status(400).json({ success: false, error: 'Current password is required to change password.' });
      }
      const isMatch = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!isMatch) {
        return res.status(401).json({ success: false, error: 'Current password does not match our records.' });
      }
    }

    if (newPassword.length < 10 || Buffer.byteLength(newPassword)>72) return res.status(400).json({success:false,error:'Use 10 or more characters, up to 72 UTF-8 bytes.'});
    const newHash = await bcrypt.hash(newPassword, 12);
    await usersColl.updateOne(
      { _id: user._id },
      {
        $set: {
          passwordHash: newHash,
          authProvider: user.authProvider === 'GOOGLE' ? 'BOTH' : user.authProvider,
          updatedAt: new Date(),
        },
      }
    );

    await db.collection('userSessions').updateMany({userId:req.user!.id},{$set:{revoked:true,revokedAt:new Date()}});
    clearSessionCookie(res,req);
    res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Download / Export User Account Data
app.get(['/api/user/export-data', '/api/export-data'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const usersColl = db.collection('users');
    const lettersColl = db.collection('letters');
    const paymentsColl = db.collection('payments');

    const userId = req.user!.id;
    const userEmail = (req.user!.email || '').toLowerCase();

    let userDoc: any = null;
    if (ObjectId.isValid(userId)) {
      userDoc = await usersColl.findOne({ _id: new ObjectId(userId) });
    }
    if (!userDoc) {
      userDoc = await usersColl.findOne({ email: userEmail });
    }

    const sentLetters = await lettersColl.find({
      $or: [
        { senderId: userId },
        ...(ObjectId.isValid(userId) ? [{ senderId: new ObjectId(userId) }] : []),
        ...(req.user!.emailVerified ? [{ senderEmail: userEmail, senderId: { $exists: false } }] : []),
      ],
    }).sort({ createdAt: -1 }).toArray();

    const receivedLetters = req.user!.emailVerified ? await lettersColl.find({
      recipientEmail: userEmail, status: { $nin: ['DRAFT','CANCELLED','RECALLED'] }
    }).sort({ createdAt: -1 }).toArray() : [];

    const payments = await paymentsColl.find({
      $or: [
        { userId: userId },
        ...(ObjectId.isValid(userId) ? [{ userId: new ObjectId(userId) }] : []),
      ],
    }).sort({ createdAt: -1 }).toArray();

    const exportPayload = {
      exportMetadata: {
        service: 'OLD-LETTERS Correspondence Bureau',
        registryReference: `OL-EXP-${userId.slice(-6).toUpperCase()}`,
        exportedAt: new Date().toISOString(),
      },
      profile: {
        id: userId,
        fullName: userDoc?.fullName || req.user!.fullName,
        email: userEmail,
        authProvider: userDoc?.authProvider || req.user!.authProvider,
        enrolledAt: userDoc?.createdAt || null,
        legalConsent: {
          termsAccepted: userDoc?.termsAccepted ?? true,
          privacyAccepted: userDoc?.privacyAccepted ?? true,
          termsVersion: userDoc?.termsVersion || CURRENT_TERMS_VERSION,
          privacyVersion: userDoc?.privacyVersion || CURRENT_PRIVACY_VERSION,
          consentedAt: userDoc?.legalConsentAt || userDoc?.createdAt || null,
        },
        notificationPreferences: userDoc?.notificationPreferences || {
          letterDispatched: true,
          deliveryUpdates: true,
          preArrival: true,
          arrival: true,
          paymentUpdates: true,
        },
      },
      summary: {
        sentLettersCount: sentLetters.length,
        receivedLettersCount: receivedLetters.length,
        paymentsCount: payments.length,
      },
      sentLetters: sentLetters.map((l: any) => ({
        trackingCode: l.trackingCode,
        type: l.letterType,
        recipientName: l.recipientName,
        recipientEmail: l.recipientEmail ? l.recipientEmail.replace(/(?<=.).(?=.*@)/g, '*') : undefined,
        letterDate: l.letterDate || (l.createdAt ? new Date(l.createdAt).toLocaleDateString('en-US') : undefined),
        postedAt: l.postedAt,
        scheduledDeliveryAt: l.deliveryDate,
        deliveredAt: l.deliveredAt,
        status: l.status,
        waitingHours: l.waitingHours,
        postmarkCity: l.postmarkCity,
      })),
      receivedLetters: receivedLetters.map((l: any) => ({
        trackingCode: l.trackingCode,
        type: l.letterType,
        senderName: l.senderName,
        letterDate: l.letterDate || (l.createdAt ? new Date(l.createdAt).toLocaleDateString('en-US') : undefined),
        scheduledDeliveryAt: l.deliveryDate,
        deliveredAt: l.deliveredAt,
        status: l.status,
        postmarkCity: l.postmarkCity,
      })),
      payments: payments.map((p: any) => ({
        paymentId: `PAY-${p._id.toString().slice(-8).toUpperCase()}`,
        featureCode: p.featureCode,
        amount: p.amount,
        currency: p.currency || 'INR',
        upiReference: p.upiReference,
        status: p.status,
        date: p.createdAt,
      })),
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="old-letters-bureau-${userId.slice(-6)}.json"`);
    res.send(JSON.stringify(exportPayload, null, 2));
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Delete / Close User Account (With safe phrase confirmation)
app.delete(['/api/user/account', '/api/account'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const confirmation = String(req.body.confirmation || '').trim();
    if (confirmation !== 'DELETE MY BUREAU') {
      return res.status(400).json({
        success: false,
        error: 'Confirmation phrase must be exactly "DELETE MY BUREAU" to close this Bureau account.',
      });
    }

    const db = await getDb();
    const usersColl = db.collection('users');
    const userId = req.user!.id;

    let filter: any = { _id: userId };
    if (ObjectId.isValid(userId)) {
      filter = { _id: new ObjectId(userId) };
    }

    // Safely mark user as DELETED and scrub sensitive credentials
    await usersColl.updateOne(filter, {
      $set: {
        status: 'DELETED',
        passwordHash: undefined,
        fullName: 'Closed Correspondent',
        email: `deleted_${Date.now()}_${req.user!.email}`,
        updatedAt: new Date(),
      },
    });

    await db.collection('userSessions').updateMany({userId:req.user!.id},{$set:{revoked:true,revokedAt:new Date()}});
    clearSessionCookie(res, req);
    res.json({
      success: true,
      message: 'Your Bureau account and correspondent records have been closed.',
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});


// Request Auth OTP (Alternative Email Verification Code)
app.post('/api/auth/request-otp', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid email address required.' });
    }

    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:auth_otp:${clientIp}`, 15, 15 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many verification code requests from this network.' });
    }
    const emailAllowed = await checkDistributedRateLimit(req, res, `auth_otp:${email}`, 5, 15 * 60 * 1000);
    if (!emailAllowed) {
      return res.status(429).json({ success: false, error: 'Too many OTP requests. Please wait 15 minutes.' });
    }

    const db = await getDb();
    if(!isEmailConfigured()&&!testOnly())return res.status(503).json({success:false,error:'Email verification temporarily unavailable.'});
    const otpCode=await issueOtp(db,'auth',email,email,new Date(Date.now()+10*60000));

    if (isEmailConfigured()) {
      const mailed=await sendMail({
        to: email,
        subject: 'Your OLD-LETTERS Bureau Access Code',
        html: `
          <div style="background-color: #faf9f7; padding: 40px; font-family: serif; color: #134e4a; text-align: center;">
            <div style="max-width: 440px; margin: 0 auto; background: #ffffff; border: 1px solid #eae4da; padding: 36px; border-radius: 4px;">
              <div style="font-size: 11px; letter-spacing: 0.25em; text-transform: uppercase; color: #78716c; margin-bottom: 12px; font-family: monospace;">
                OLD-LETTERS BUREAU AUTHENTICATION
              </div>
              <h2 style="font-size: 24px; font-weight: 300; margin: 0 0 16px 0; color: #134e4a;">Correspondence Sign-in</h2>
              <p style="font-size: 14px; font-family: sans-serif; color: #57534e; margin-bottom: 24px;">
                Use the following single-use code to authenticate your session. Valid for 10 minutes.
              </p>
              <div style="font-size: 34px; font-family: monospace; letter-spacing: 0.3em; font-weight: bold; background: #faf9f7; padding: 16px; border: 1px dashed #134e4a; color: #134e4a; margin: 24px 0;">
                ${otpCode}
              </div>
            </div>
          </div>
        `,
      });
      if(!mailed.success)return res.status(503).json({success:false,error:'Email dispatch failed. Please try again.'});
    }

    const isProdEnv = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    res.json({
      success: true,
      message: 'Access code sent to email.',
      devOtpHint: (!isEmailConfigured() && testOnly()) ? otpCode : undefined,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Verify Auth OTP & Issue Session
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const otp = String(req.body.otp || '').trim();
    const fullName = String(req.body.fullName || '').trim();

    if (!email || !otp) {
      return res.status(400).json({ success: false, error: 'Email and OTP code are required.' });
    }

    const db = await getDb();
    const otpColl = db.collection('otpCodes');
    const usersColl = db.collection('users');

    if(!await checkDistributedRateLimit(req,res,'auth-verify-ip:'+getClientIp(req),20,15*60000) ||
       !await checkDistributedRateLimit(req,res,'auth-verify-email:'+email,10,15*60000))return res.status(429).json({success:false,error:'Too many verification attempts.'});
    // A delivery OTP must never work as an account login code.
    if(!await consumeOtp(db,'auth',email,otp,{email,letterId:{$exists:false}}))return res.status(401).json({success:false,error:'Incorrect, expired or already used verification code.'});

    let user = await usersColl.findOne({ email });
    const now = new Date();
    if (!user) {
      const defaultName = fullName || email.split('@')[0].replace(/[._-]/g, ' ');
      const newUserId = new ObjectId();
      const newUserRole = isAdminEmail(email) ? 'ADMIN' : 'USER';
      await usersColl.insertOne({
        _id: newUserId,
        fullName: defaultName,
        email,
        authProvider: 'EMAIL',
        role: newUserRole,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
      });
      user = await usersColl.findOne({ _id: newUserId });
    } else {
      if(['SUSPENDED','DELETED'].includes(user.status))return res.status(403).json({success:false,error:'Account unavailable.'});
      const role=isAdminEmail(email)?'ADMIN':user.role||'USER';
      await usersColl.updateOne({_id:user._id},{$set:{role,emailVerified:true,lastLoginAt:now,updatedAt:now}});
      user.role=role;user.emailVerified=true;
    }

    const userPayload = {
      id: user!._id.toString(),
      email: user!.email,
      fullName: user!.fullName,
      role: isAdminEmail(email) ? 'ADMIN' : (user!.role || 'USER'),
      authProvider: user!.authProvider,
      emailVerified: true,
    };

    const sessionToken = await issueSession(req,res,userPayload,'otp');
    if(!sessionToken)return res.json({success:true,mfaRequired:true});

    res.json({
      success: true,
      token: testOnly()?sessionToken:undefined,
      user: userPayload,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// ====================================================================
// TEMPLATES
// ====================================================================
app.get('/api/templates', async (req, res) => {
  try {
    const db = await getDb();
    const templatesColl = db.collection('letterTemplates');
    const templates = await (await templatesColl.find({ isActive: true })).sort({ sortOrder: 1 }).toArray();
    res.json({ success: true, templates });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// ====================================================================
// LETTERS: ARCHIVE & POSTING (Protected & Sender-Authoritative)
// ====================================================================

// Helper for mapping letter documents for API responses
async function mapLetterDocToResponse(ltr: any, db: any, reqUser?: SessionUser) {
  ltr=readLetterFields(ltr);
  const recipientsColl = db.collection('letterRecipients');
  const recipient = await recipientsColl.findOne({
    $or: [{ letterId: ltr._id }, { letterId: ltr._id.toString() }],
  });

  // Lookup payment records for this letter
  const paymentsColl = db.collection('payments');
  let payment: any = null;
  try {
    payment = await paymentsColl.findOne({
      $or: [
        { letterId: ltr._id.toString() },
        { letterId: ltr._id },
        ...(ltr.trackingCode ? [{ letterId: ltr.trackingCode }] : []),
      ],
    });
  } catch {}

  // Lookup delivery token
  const tokensColl = db.collection('deliveryTokens');
  let deliveryToken: string | undefined = undefined;
  try {
    const tokenDoc = await tokensColl.findOne({
      $or: [
        { letterId: ltr._id },
        { letterId: ltr._id.toString() },
        ...(ObjectId.isValid(ltr._id) ? [{ letterId: new ObjectId(ltr._id) }] : []),
      ],
    });
    if (tokenDoc?.rawToken) {
      deliveryToken = readDeliveryToken(tokenDoc);
    } else {
      deliveryToken = ltr.trackingCode || ltr._id.toString();
    }
  } catch {
    deliveryToken = ltr.trackingCode || ltr._id.toString();
  }

  const rawRecipientEmail = ltr.recipientEmail || recipient?.email || '';
  const recipientEmailMasked = rawRecipientEmail ? rawRecipientEmail.replace(/(?<=.).(?=.*@)/g, '*') : '***@***.com';

  const now = Date.now();
  const createdAtTime = ltr.createdAt ? new Date(ltr.createdAt).getTime() : now;
  const postedAtTime = ltr.postedAt ? new Date(ltr.postedAt).getTime() : createdAtTime;
  const deliveryDateTime = ltr.deliveryDate ? new Date(ltr.deliveryDate).getTime() : postedAtTime + 48 * 3600 * 1000;
  const deliveredAtTime = ltr.deliveredAt ? new Date(ltr.deliveredAt).getTime() : undefined;

  const isWritten = true;
  const isSealed = ltr.status !== 'DRAFT';
  const isDispatched = ltr.status !== 'DRAFT';
  const isInTransit = ['IN_TRANSIT', 'DELIVERED', 'OPENED'].includes(ltr.status) || (ltr.status === 'SCHEDULED' && now >= postedAtTime);
  const isArriving = ['DELIVERED', 'OPENED'].includes(ltr.status) || (now >= deliveryDateTime - 24 * 3600 * 1000);
  const isDelivered = ltr.status === 'DELIVERED' || ltr.status === 'OPENED' || (now >= deliveryDateTime && ltr.status !== 'DRAFT' && ltr.status !== 'CANCELLED');

  const timeline = [
    {
      step: 'WRITTEN',
      label: 'Written',
      timestamp: ltr.createdAt ? new Date(ltr.createdAt).toISOString() : undefined,
      completed: isWritten,
      current: !isSealed,
    },
    {
      step: 'SEALED',
      label: 'Sealed',
      timestamp: isSealed ? (ltr.postedAt ? new Date(ltr.postedAt).toISOString() : new Date(ltr.createdAt).toISOString()) : undefined,
      completed: isSealed,
      current: isSealed && !isInTransit,
    },
    {
      step: 'DISPATCHED',
      label: 'Dispatched',
      timestamp: isDispatched ? (ltr.postedAt ? new Date(ltr.postedAt).toISOString() : new Date(ltr.createdAt).toISOString()) : undefined,
      completed: isDispatched,
      current: isDispatched && isInTransit && !isArriving,
    },
    {
      step: 'IN_TRANSIT',
      label: 'In Transit',
      timestamp: isInTransit ? (ltr.postedAt ? new Date(ltr.postedAt).toISOString() : undefined) : undefined,
      completed: isInTransit,
      current: isInTransit && !isArriving && !isDelivered,
    },
    {
      step: 'ARRIVING',
      label: 'Arriving',
      timestamp: isArriving ? new Date(deliveryDateTime - 24 * 3600 * 1000).toISOString() : undefined,
      completed: isArriving,
      current: isArriving && !isDelivered,
    },
    {
      step: 'DELIVERED',
      label: 'Delivered',
      timestamp: isDelivered ? (deliveredAtTime ? new Date(deliveredAtTime).toISOString() : new Date(deliveryDateTime).toISOString()) : undefined,
      completed: isDelivered,
      current: isDelivered,
    },
  ];

  return {
    id: ltr._id.toString(),
    trackingCode: ltr.trackingCode,
    type: ltr.letterType,
    allowReply: ltr.allowReply === true,
    privateEnvelope: ltr.privateEnvelope,
    oneTimeRead: ltr.oneTimeRead === true,
    openWhen: isOpenWhenPrompt(ltr.openWhen) ? ltr.openWhen : undefined,
    sealStyle: sealStyle(ltr.sealStyle),
    stampStyle: stampStyle(ltr.stampStyle),
    templateId: ltr.templateId,
    senderName: ltr.senderName || reqUser?.fullName || 'Correspondent',
    senderEmail: ltr.senderEmail || reqUser?.email || 'correspondent@oldletters.in',
    recipientName: ltr.recipientName || recipient?.displayName || 'Recipient',
    recipientEmail: rawRecipientEmail,
    recipientEmailMasked,
    letterDate: new Date(ltr.createdAt).toLocaleDateString('en-US', {
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    }),
    greeting: ltr.salutation,
    content: ltr.body,
    signoff: ltr.signoff,
    signature: ltr.signature,
    attachments: ltr.attachments || [],
    verificationMethod: ltr.recipientVerificationMethod,
    postedAt: ltr.postedAt ? ltr.postedAt.toISOString() : ltr.createdAt.toISOString(),
    scheduledDeliveryAt: ltr.deliveryDate ? ltr.deliveryDate.toISOString() : undefined,
    deliveredAt: isDelivered ? (ltr.deliveredAt ? ltr.deliveredAt.toISOString() : (ltr.deliveryDate ? ltr.deliveryDate.toISOString() : undefined)) : undefined,
    waitingHours: ltr.waitingHours || 48,
    status: isDelivered ? 'DELIVERED' : ltr.status,
    postmarkCity: ltr.postmarkCity || 'Central Postal Archive',
    deliveryToken,
    paymentStatus: payment ? (payment.status === 'APPROVED' ? 'PAID' : payment.status) : 'COMPLIMENTARY',
    amountPaid: payment?.amount || 0,
    currency: payment?.currency || 'INR',
    upiReference: payment?.upiReference,
    timeline,
    createdAt: ltr.createdAt ? ltr.createdAt.toISOString() : new Date().toISOString(),
  };
}

// 2. Letters Archive & Sent Letters: GET all letters for current authenticated sender
app.get(['/api/letters', '/api/archive', '/api/letters/sent'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const senderId = req.user!.id;
    const senderEmail = (req.user!.email || '').toLowerCase();

    // Strict ownership: Only retrieve letters penned by this authenticated sender
    const query: any = {
      $or: [
        { senderId },
        ...(ObjectId.isValid(senderId) ? [{ senderId: new ObjectId(senderId) }] : []),
        ...(req.user!.emailVerified ? [{senderEmail,senderId:{$exists:false}}] : []),
      ],
    };

    const rawLetters = await (await lettersColl.find(query)).sort({ createdAt: -1 }).toArray();
    const mapped = await Promise.all(
      rawLetters.map((ltr: any) => mapLetterDocToResponse(ltr, db, req.user))
    );

    res.json({ success: true, letters: mapped });
  } catch (err: any) {
    console.error('Error fetching letters:', err?.name || 'Error');
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Received Letters: GET letters addressed to current authenticated user's email
app.get(['/api/letters/received', '/api/letters-received'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const recipientsColl = db.collection('letterRecipients');
    const tokensColl = db.collection('deliveryTokens');
    const userEmail = (req.user!.email || '').toLowerCase();
    if(!req.user!.emailVerified)return res.json({success:true,letters:[]});

    // Query letters addressed to user email
    const recipientDocs = await recipientsColl.find({ email: userEmail }).toArray();
    const recipientLetterIds = recipientDocs.map((r: any) => r.letterId);

    const query: any = {
      $or: [
        { recipientEmail: userEmail },
        ...(recipientLetterIds.length > 0
          ? [{ _id: { $in: recipientLetterIds.map((id: any) => (typeof id === 'string' && ObjectId.isValid(id) ? new ObjectId(id) : id)) } }]
          : []),
      ],
    };

    const rawLetters = (await (await lettersColl.find(query)).sort({ createdAt: -1 }).toArray()).filter(l=>!['DRAFT','CANCELLED','RECALLED'].includes(l.status));
    const now = new Date();

    const receivedLetters = await Promise.all(
      rawLetters.map(async (ltr: any) => {
        const isDelivered = deliveryArrived(ltr,resolveDeliveryDate(ltr).ms,now.getTime());

        let deliveryToken: string | undefined = undefined;
        try {
          const tokenDoc = await tokensColl.findOne({
            $or: [
              { letterId: ltr._id },
              { letterId: ltr._id.toString() },
              ...(ObjectId.isValid(ltr._id) ? [{ letterId: new ObjectId(ltr._id) }] : []),
            ],
          });
          if (tokenDoc?.rawToken) {
            deliveryToken = readDeliveryToken(tokenDoc);
          } else {
            deliveryToken = ltr.trackingCode || ltr._id.toString();
          }
        } catch {
          deliveryToken = ltr.trackingCode || ltr._id.toString();
        }

        const scheduledAt = ltr.deliveryDate ? new Date(ltr.deliveryDate).toISOString() : undefined;
        const postedAt = ltr.postedAt
          ? new Date(ltr.postedAt).toISOString()
          : ltr.createdAt
          ? new Date(ltr.createdAt).toISOString()
          : undefined;

        // Privacy rule: Sealed letters never reveal content/salutation/signoff
        return {
          id: ltr._id.toString(),
          trackingCode: ltr.trackingCode,
          senderName: ltr.senderName || 'Anonymous Correspondent',
          letterType: ltr.letterType,
          openWhen: isOpenWhenPrompt(ltr.openWhen) ? ltr.openWhen : undefined,
          allowReply: ltr.allowReply === true && isDelivered,
          correspondentEmail: ltr.allowReply === true && isDelivered && ltr.recipientEmail?.toLowerCase() === userEmail ? ltr.senderEmail : undefined,
          templateId: ltr.templateId || 'ivory',
          letterDate: new Date(ltr.createdAt).toLocaleDateString('en-US', {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
          }),
          postedAt,
          scheduledDeliveryAt: scheduledAt,
          deliveredAt: isDelivered ? (ltr.deliveredAt ? new Date(ltr.deliveredAt).toISOString() : scheduledAt) : undefined,
          status: isDelivered ? 'DELIVERED' : 'IN_TRANSIT',
          isSealed: !isDelivered,
          canOpen: isDelivered,
          deliveryToken,
          sealedMessage: !isDelivered ? 'SEALED IN TRANSIT · Your letter is still making its way to you.' : undefined,
          postmarkCity: ltr.postmarkCity || 'Central Postal Archive',
          verificationMethod: ltr.recipientVerificationMethod || 'open',
          createdAt: ltr.createdAt ? new Date(ltr.createdAt).toISOString() : new Date().toISOString(),
        };
      })
    );

    res.json({ success: true, letters: receivedLetters });
  } catch (err: any) {
    console.error('Error fetching received letters:', err);
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Save or sync working draft letter in MongoDB (Authenticated)
app.post(['/api/letters/draft', '/api/letters/save-draft'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const senderId = req.user!.id;
    const senderEmail = (req.user?.email || '').toLowerCase();
    const senderName = req.user?.fullName || 'Correspondent';

    const {
      letterId: requestedId,
      type = 'LOVE',
      templateId = 'ivory',
      recipientName = '',
      recipientEmail = '',
      greeting = 'Dear Friend,',
      content = '',
      signoff = 'Yours,',
      verificationMethod = 'open',
      scheduledDeliveryAt,
      waitingHours = 48,
      postmarkCity = 'Central Postal Archive',
      attachments = [],
    } = req.body;

    if (![type,templateId,recipientName,recipientEmail,greeting,content,signoff,postmarkCity].every(v=>typeof v==='string') ||
        content.length>100000 || recipientEmail.length>320 || !Array.isArray(attachments) || JSON.stringify(attachments).length>1000000 ||
        !['otp','passphrase','open'].includes(verificationMethod)) return res.status(400).json({success:false,error:'Invalid draft fields.'});
    const now = new Date();
    const deliveryDate = parseCanonicalDelivery(scheduledDeliveryAt,Number(waitingHours),now.getTime());

    let letter: any = null;
    if (requestedId && ObjectId.isValid(requestedId)) {
      letter = await lettersColl.findOne({
        _id: new ObjectId(requestedId),
        $or: [{ senderId }, { senderId: new ObjectId(senderId) }],
      });
    }

    if (letter) {
      if(letter.status!=='DRAFT')return res.status(409).json({success:false,error:'A sealed letter cannot be modified.'});
      await lettersColl.updateOne(
        { _id: letter._id, status:'DRAFT' },
        {
          $set: {
            letterType: type,
            templateId,
            recipientName: recipientName.trim(),
            recipientEmail: recipientEmail.trim().toLowerCase(),
            ...protectLetterFields(letter._id.toString(),{salutation:greeting,body:content,signoff,attachments}),
            recipientVerificationMethod: verificationMethod,
            scheduledDeliveryAt: deliveryDate,
            deliveryDate,
            waitingHours: Number(waitingHours) || 48,
            postmarkCity,
            updatedAt: now,
          },
        }
      );
      const updated: any = (await lettersColl.findOne({ _id: letter._id })) || letter;
      return res.json({
        success: true,
        letter: {
          id: (updated._id || letter._id).toString(),
          trackingCode: updated.trackingCode || letter.trackingCode,
          type: updated.letterType || letter.letterType,
          templateId: updated.templateId || letter.templateId,
          recipientName: updated.recipientName || letter.recipientName,
          recipientEmail: updated.recipientEmail || letter.recipientEmail,
          status: updated.status || letter.status,
          scheduledDeliveryAt: updated.scheduledDeliveryAt?.toISOString ? updated.scheduledDeliveryAt.toISOString() : updated.scheduledDeliveryAt,
          waitingHours: updated.waitingHours || letter.waitingHours,
        },
      });
    }

    const newId = new ObjectId();
    const trackingCode = 'OL-'+crypto.randomBytes(8).toString('hex').toUpperCase();

    const draftDoc = {
      _id: newId,
      senderId,
      senderEmail,
      senderName,
      recipientName: recipientName.trim(),
      recipientEmail: recipientEmail.trim().toLowerCase(),
      letterType: type,
      templateId,
      ...protectLetterFields(newId.toString(),{salutation:greeting,body:content,signoff,attachments}),
      status: 'DRAFT',
      deliveryDate,
      scheduledDeliveryAt: deliveryDate,
      trackingCode,
      recipientVerificationMethod: verificationMethod,
      postmarkCity,
      waitingHours: Math.max(48,Number(waitingHours)||48),
      createdAt: now,
      updatedAt: now,
    };

    await lettersColl.insertOne(draftDoc);

    return res.status(201).json({
      success: true,
      letter: {
        id: newId.toString(),
        trackingCode,
        type,
        templateId,
        recipientName: draftDoc.recipientName,
        recipientEmail: draftDoc.recipientEmail,
        status: 'DRAFT',
        scheduledDeliveryAt: deliveryDate.toISOString(),
        waitingHours: draftDoc.waitingHours,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});


// 3. Create Letter / Schedule Post (Strictly authenticated & senderId bound)
app.post('/api/letters', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:create_letter:${clientIp}`, 60, 60 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many letters created from this network. Please wait.' });
    }
    const senderId = req.user!.id;
    const userAllowed = await checkDistributedRateLimit(req, res, `user:create_letter:${senderId}`, 40, 60 * 60 * 1000);
    if (!userAllowed) {
      return res.status(429).json({ success: false, error: 'Letter creation quota exceeded. Please wait an hour.' });
    }

    const parseResult = CreateLetterSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: (parseResult.error as any).issues.map((e: any) => e.message).join(', '),
      });
    }

    const input = parseResult.data;
    if (input.privateEnvelope || input.oneTimeRead) {
      if (input.status !== 'SCHEDULED' || input.hasMediaAttachment || input.mediaStorageKey || input.paymentId || req.body.personalMessage?.paymentId || req.body.personalMessage?.mediaStorageKey || (Array.isArray(req.body.attachments)&&req.body.attachments.length)) return res.status(400).json({success:false,error:'Private-key and one-time letters do not accept plaintext photographs or paid media.'});
      if (input.privateEnvelope && input.oneTimeRead) return res.status(400).json({success:false,error:'Choose private-key encryption or one-time reading, not both.'});
      if (input.privateEnvelope) {
        input.greeting='Encrypted letter';input.content='Encrypted letter — unlock locally.';input.signoff='Encrypted';input.signature=undefined;
      }
    }
    if (input.allowReply && !req.user!.emailVerified) return res.status(403).json({success:false,error:'Verify your email before enabling Pen Pal replies.'});
    if (input.openWhen && input.type !== 'OPEN WHEN') return res.status(400).json({success:false,error:'Open When prompts belong to Open When letters.'});
    if(input.content.length>100000||input.greeting.length>1000||input.signoff.length>1000|| (req.body.attachments!==undefined && (!Array.isArray(req.body.attachments)||JSON.stringify(req.body.attachments).length>1000000)))return res.status(400).json({success:false,error:'Letter content or enclosures exceed the permitted size.'});
    let safeAttachments:ReturnType<typeof validatePhotoAttachments>=[];
    try{if(!input.privateEnvelope&&!input.oneTimeRead)safeAttachments=validatePhotoAttachments(req.body.attachments||[],1000000);}catch{return res.status(400).json({success:false,error:'Invalid or oversized photograph enclosure.'});}
    const trackingCode = 'OL-'+crypto.randomBytes(8).toString('hex').toUpperCase();
    const rawDeliveryToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSha256(rawDeliveryToken);

    let passphraseHash: string | undefined = undefined;
    if (input.passphrase) {
      passphraseHash = await bcrypt.hash(input.passphrase.trim().toLowerCase(), 10);
    }

    const db = await getDb();
    const lettersColl = db.collection('letters');
    const recipientsColl = db.collection('letterRecipients');
    const tokensColl = db.collection('deliveryTokens');
    const eventsColl = db.collection('deliveryEvents');
    const paymentsColl = db.collection('payments');
    const mediaMetadataColl = db.collection('mediaMetadata');

    const letterId = new ObjectId();
    const now = new Date();
    const createdAt = now;

    // Server-enforced minimum: untrusted scheduling fields cannot shorten delivery.
    const deliveryDate=parseCanonicalDelivery(input.scheduledDeliveryAt,input.waitingHours,now.getTime());
    if(input.verificationMethod==='passphrase' && (!input.passphrase || input.passphrase.trim().length<4 || Buffer.byteLength(input.passphrase)>72)) {
      return res.status(400).json({success:false,error:'A valid passphrase is required to seal the letter.'});
    }

    // CRITICAL: Always use req.user.id as senderId (never trust client body senderId)
    const senderEmail = (req.user?.email || input.senderEmail).toLowerCase();
    const senderName = input.senderName || req.user?.fullName || 'Correspondent';
    const recipientEmail = input.recipientEmail.trim().toLowerCase();
    const recipientName = input.recipientName.trim();

    if (!input.templateId || !input.templateId.trim()) {
      return res.status(400).json({ success: false, error: 'Please choose your stationery before sealing the letter.' });
    }

    if (!recipientName) {
      return res.status(400).json({ success: false, error: 'Recipient name is required.' });
    }

    if (!recipientEmail || !recipientEmail.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid recipient email required.' });
    }

    const linkedPaymentId = input.paymentId || (req.body.personalMessage?.paymentId);
    const hasMedia = Boolean(input.hasMediaAttachment || req.body.personalMessage?.hasMediaAttachment || req.body.personalMessage?.mediaStorageKey);
    const mediaType = input.mediaType || req.body.personalMessage?.mediaType || (req.body.personalMessage?.type === 'VIDEO' ? 'VIDEO' : req.body.personalMessage?.type === 'VOICE' ? 'VOICE' : undefined);
    const mediaStorageKey = input.mediaStorageKey || req.body.personalMessage?.mediaStorageKey || undefined;
    const mediaStatus = 'PENDING';

    if (linkedPaymentId) {
      const payment=await paymentsColl.findOne({$or:[{paymentId:linkedPaymentId},...(ObjectId.isValid(linkedPaymentId)?[{_id:new ObjectId(linkedPaymentId)}]:[])],userId:{$in:[senderId,...(ObjectId.isValid(senderId)?[new ObjectId(senderId)]:[])]}});
      if(!payment || (payment.letterId && !/^ol-\d+$/.test(String(payment.letterId)) && !await lettersColl.findOne({_id:ObjectId.isValid(payment.letterId)?new ObjectId(payment.letterId):payment.letterId,senderId:{$in:[senderId,...(ObjectId.isValid(senderId)?[new ObjectId(senderId)]:[])]},status:'DRAFT'}))) {
        return res.status(403).json({success:false,error:'Invalid or already linked payment.'});
      }
      if(mediaStorageKey&&!await mediaMetadataColl.findOne({storageKey:mediaStorageKey,userId:{$in:[senderId,...(ObjectId.isValid(senderId)?[new ObjectId(senderId)]:[])]},paymentId:{$in:[payment._id.toString(),payment.paymentId]}}))return res.status(403).json({success:false,error:'Invalid media attachment.'});
    } else if(hasMedia||mediaStorageKey)return res.status(400).json({success:false,error:'A valid media payment is required.'});
    // 1. Insert Letter document in MongoDB with distinct sender and recipient identities
    await lettersColl.insertOne({
      _id: letterId,
      senderId,
      senderEmail,
      senderName,
      recipientEmail,
      recipientName,
      letterType: input.type,
      allowReply: input.allowReply === true,
      privateEnvelope: input.privateEnvelope,
      oneTimeRead: input.oneTimeRead === true,
      openWhen: input.type === 'OPEN WHEN' ? input.openWhen : undefined,
      sealStyle: input.sealStyle,
      stampStyle: input.stampStyle,
      templateId: input.templateId,
      ...protectLetterFields(letterId.toString(),{salutation:input.greeting,body:input.content,signoff:input.signoff,signature:input.signature,attachments:safeAttachments}),
      status: input.status,
      deliveryDate,
      scheduledDeliveryAt: deliveryDate,
      trackingCode,
      recipientVerificationMethod: input.verificationMethod,
      secretPassphraseHash: passphraseHash,
      postmarkCity: input.postmarkCity || 'Central Postal Archive',
      waitingHours: input.waitingHours,
      personalMessage: hasMedia ? {type:mediaType, paymentId:linkedPaymentId, mediaStorageKey,mediaStatus:'PENDING'} : undefined,
      hasMediaAttachment: hasMedia,
      mediaType: mediaType || undefined,
      mediaStorageKey: mediaStorageKey || undefined,
      mediaPaymentId: linkedPaymentId || undefined,
      mediaStatus: hasMedia ? mediaStatus : undefined,
      postedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // Link payment & media if payment was submitted prior to sealing
    if (linkedPaymentId) {
      try {
        const foundPayment = await paymentsColl.findOne({
          userId: {$in:[senderId,...(ObjectId.isValid(senderId)?[new ObjectId(senderId)]:[])]},
          $or: [
            { paymentId: linkedPaymentId },
            ...(ObjectId.isValid(linkedPaymentId) ? [{ _id: new ObjectId(linkedPaymentId) }] : [{ _id: linkedPaymentId }]),
          ],
        });

        if (foundPayment) {
          await paymentsColl.updateOne(
            { _id: foundPayment._id, userId: {$in:[senderId,...(ObjectId.isValid(senderId)?[new ObjectId(senderId)]:[])]} },
            {
              $set: {
                letterId: letterId.toString(),
                trackingCode,
                recipientEmail,
                recipientName,
                updatedAt: now,
              },
            }
          );
          await mediaMetadataColl.updateMany(
            {
              userId: {$in:[senderId,...(ObjectId.isValid(senderId)?[new ObjectId(senderId)]:[])]},
              $or: [
                { paymentId: foundPayment._id.toString() },
                { paymentId: foundPayment.paymentId },
                ...(mediaStorageKey ? [{ storageKey: mediaStorageKey }] : []),
              ],
            },
            {
              $set: {
                letterId: letterId.toString(),
                updatedAt: now,
              },
            }
          );
        }
      } catch (linkErr) {
        console.warn('[OLD-LETTERS] Failed to link payment to letter:', linkErr);
      }
    }

    // 2. Insert Recipient document
    await recipientsColl.insertOne({
      _id: new ObjectId(),
      letterId,
      email: recipientEmail,
      displayName: recipientName,
      verificationMethod: input.verificationMethod,
      createdAt: now,
    });

    // 3. Insert Delivery Token (both hash for lookup and token for references)
    await tokensColl.insertOne({
      _id: new ObjectId(),
      letterId,
      tokenHash,
      rawToken: protectDeliveryToken(rawDeliveryToken,letterId.toString()),
      expiresAt: new Date(Math.max(now.getTime(),deliveryDate.getTime()) + 30 * 86400000),
      createdAt: now,
    });

    // 4. Emit Delivery Event
    await eventsColl.insertOne({
      _id: new ObjectId(),
      letterId,
      eventType: 'LETTER_POSTED',
      metadata: {
        scheduledDeliveryAt: input.scheduledDeliveryAt,
        trackingCode,
        recipient: recipientEmail,
      },
      createdAt: now,
    });

    const scheduledArrivalFormatted = deliveryDate.toLocaleString('en-US', {
      month: 'long',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });
    const recipientUrl = `${APP_URL}/letter/${rawDeliveryToken}`;
    const archiveUrl = `${APP_URL}/archive`;

    // ----------------------------------------------------
    // EMAIL 1 — IMMEDIATE DISPATCH CONFIRMATION (SENDER ONLY)
    // ----------------------------------------------------
    try {
      const senderMailRes = await sendLetterDispatchedSenderEmail({
        senderEmail,
        senderName,
        recipientName,
        trackingCode,
        letterType: input.type,
        scheduledArrivalFormatted,
        waitingHours: input.waitingHours,
        archiveUrl,
      });

      logEmailDispatch({
        type: 'SENDER_DISPATCH',
        to: senderEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || undefined,
        dispatchRef: trackingCode,
        status: senderMailRes.success ? 'SENT' : 'FAILED',
        error: senderMailRes.error,
        timestamp: new Date().toISOString(),
      });

      await eventsColl.insertOne({
        _id: new ObjectId(),
        letterId,
        eventType: 'SENDER_DISPATCH_EMAIL_SENT',
        metadata: { senderEmail, status: senderMailRes.success ? 'SENT' : 'FAILED' },
        createdAt: new Date(),
      });
    } catch (err: any) {
      logEmailDispatch({
        type: 'SENDER_DISPATCH',
        to: senderEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || undefined,
        dispatchRef: trackingCode,
        status: 'FAILED',
        error: err.message,
        timestamp: new Date().toISOString(),
      });
    }

    // ----------------------------------------------------
    // EMAIL 2 — RECIPIENT NOTIFICATION (RECIPIENT ONLY)
    // ----------------------------------------------------
    try {
      const recipientMailRes = await sendLetterDispatchedRecipientEmail({
        recipientEmail,
        recipientName,
        senderName,
        trackingCode,
        scheduledArrivalFormatted,
        waitingHours: input.waitingHours,
        recipientUrl,
      });

      logEmailDispatch({
        type: 'RECIPIENT_DISPATCH',
        to: recipientEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || undefined,
        dispatchRef: trackingCode,
        status: recipientMailRes.success ? 'SENT' : 'FAILED',
        error: recipientMailRes.error,
        timestamp: new Date().toISOString(),
      });

      await eventsColl.insertOne({
        _id: new ObjectId(),
        letterId,
        eventType: 'RECIPIENT_DISPATCH_EMAIL_SENT',
        metadata: { recipientEmail, status: recipientMailRes.success ? 'SENT' : 'FAILED' },
        createdAt: new Date(),
      });
    } catch (err: any) {
      logEmailDispatch({
        type: 'RECIPIENT_DISPATCH',
        to: recipientEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || undefined,
        dispatchRef: trackingCode,
        status: 'FAILED',
        error: err.message,
        timestamp: new Date().toISOString(),
      });
    }

    const responseLetter = {
      id: letterId.toString(),
      trackingCode,
      type: input.type,
      allowReply: input.allowReply === true,
      privateEnvelope: input.privateEnvelope,
      oneTimeRead: input.oneTimeRead === true,
      openWhen: input.type === 'OPEN WHEN' ? input.openWhen : undefined,
      sealStyle: input.sealStyle,
      stampStyle: input.stampStyle,
      templateId: input.templateId,
      senderName,
      senderEmail,
      recipientName,
      recipientEmail,
      letterDate: now.toLocaleDateString('en-US', {
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }),
      greeting: input.greeting,
      content: input.content,
      signoff: input.signoff,
      signature: input.signature,
      attachments: safeAttachments,
      verificationMethod: input.verificationMethod,
      postedAt: now.toISOString(),
      scheduledDeliveryAt: deliveryDate.toISOString(),
      waitingHours: input.waitingHours,
      status: input.status,
      postmarkCity: input.postmarkCity || 'Central Postal Archive',
    };

    res.status(201).json({
      success: true,
      letter: responseLetter,
      trackingCode,
      deliveryToken: rawDeliveryToken,
    });
  } catch (err: any) {
    console.error('Error posting letter:', err?.name || 'Error');
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Single letter lookup by ID (with strict ownership check)
app.get('/api/letters/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection('letters');

    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }

    if (!letter) {
      return res.status(404).json({ success: false, error: 'Letter not found.' });
    }

    // Verify ownership or recipient or admin privileges
    const userId = req.user!.id;
    const userEmail = (req.user!.email || '').toLowerCase();

    const isSender =
      letter.senderId?.toString() === userId ||
      (ObjectId.isValid(userId) && letter.senderId?.toString() === new ObjectId(userId).toString()) ||
      (!letter.senderId && req.user!.emailVerified && letter.senderEmail?.toLowerCase() === userEmail);

    const isRecipient = req.user!.emailVerified && letter.recipientEmail?.toLowerCase() === userEmail;

    if (!isSender && !isRecipient) {
      return res.status(403).json({ success: false, error: 'Access denied to this correspondence.' });
    }

    // For recipients: strictly enforce sealed protection if delivery date has not arrived
    const nowMs = Date.now();
    const { ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isDelivered = deliveryArrived(letter,deliveryTimeMs,nowMs);

    if (isRecipient && !isSender) {
      if(letter.status==='DRAFT')return res.status(404).json({success:false,error:'Letter not found.'});
      return res.json({
        success: true,
        letter: {
          id: letter._id.toString(),
          trackingCode: letter.trackingCode,
          senderName: letter.senderName || 'Anonymous Correspondent',
          letterType: letter.letterType,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId || 'ivory',
          letterDate: new Date(letter.createdAt).toLocaleDateString('en-US', {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
          }),
          status: isDelivered?'DELIVERED':'IN_TRANSIT',
          isSealed: true,
          canOpen: isDelivered,
          sealedMessage: 'SEALED IN TRANSIT · Your letter is still making its way to you.',
          scheduledDeliveryAt: letter.deliveryDate ? new Date(letter.deliveryDate).toISOString() : undefined,
          postmarkCity: letter.postmarkCity || 'Central Postal Archive',
        },
      });
    }

    const mapped = await mapLetterDocToResponse(letter, db, req.user);
    res.json({ success: true, letter: mapped });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Finalize and Post / Seal a draft letter by ID (Strictly authenticated & ownership verified)
app.post('/api/letters/:id/post', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const tokensColl = db.collection('deliveryTokens');
    const eventsColl = db.collection('deliveryEvents');

    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }

    if (!letter) {
      return res.status(404).json({ success: false, error: 'Letter not found.' });
    }

    if (letter.senderId?.toString() !== req.user!.id) {
      return res.status(403).json({ success: false, error: 'Access denied: You can only post your own correspondence.' });
    }

    if(letter.status!=='DRAFT')return res.status(409).json({success:false,error:'Letter already sealed.'});
    if(!letter.recipientEmail || (letter.recipientVerificationMethod==='passphrase' && !letter.secretPassphraseHash))return res.status(400).json({success:false,error:'Complete recipient and verification details first.'});
    const now = new Date();
    const deliveryDate=parseCanonicalDelivery(letter.deliveryDate,letter.waitingHours,now.getTime());
    const posted=await lettersColl.updateOne(
      { _id: letter._id, status:'DRAFT' },
      {
        $set: {
          deliveryDate,scheduledDeliveryAt:deliveryDate,
          status: 'SCHEDULED',
          postedAt: now,
          updatedAt: now,
        },
      }
    );

    if(!posted.modifiedCount)return res.status(409).json({success:false,error:'Letter already sealed.'});
    letter.deliveryDate=deliveryDate;
    const existingToken = await tokensColl.findOne({ letterId: letter._id });
    let rawDeliveryToken = readDeliveryToken(existingToken) || '';
    if (!existingToken) {
      rawDeliveryToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashSha256(rawDeliveryToken);
      await tokensColl.insertOne({
        _id: new ObjectId(),
        letterId: letter._id,
        tokenHash,
        rawToken: protectDeliveryToken(rawDeliveryToken,letter._id.toString()),
        expiresAt: new Date(deliveryDate.getTime() + 30 * 86400000),
        createdAt: now,
      });
    }

    await eventsColl.insertOne({
      _id: new ObjectId(),
      letterId: letter._id,
      eventType: 'LETTER_POSTED',
      metadata: { trackingCode: letter.trackingCode },
      createdAt: now,
    });

    const updated = await lettersColl.findOne({ _id: letter._id });
    const mapped = await mapLetterDocToResponse(updated, db, req.user);

    // Email dispatch for finalized letter
    const recipientsColl = db.collection('letterRecipients');
    const recipientDoc = await recipientsColl.findOne({ letterId: letter._id });
    const senderEmail = (letter.senderEmail || req.user!.email).toLowerCase();
    const senderName = letter.senderName || req.user?.fullName || 'Correspondent';
    const recipientEmail = (recipientDoc?.email || letter.recipientEmail || '').toLowerCase();
    const recipientName = recipientDoc?.displayName || letter.recipientName || 'Recipient';
    const arrivalDate = new Date(letter.deliveryDate || letter.scheduledDeliveryAt || now);
    const scheduledArrivalFormatted = arrivalDate.toLocaleString('en-US', {
      month: 'long',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });
    const recipientUrl = `${APP_URL}/letter/${rawDeliveryToken || letter.trackingCode}`;
    const archiveUrl = `${APP_URL}/archive`;

    if (senderEmail) {
      try {
        const sRes = await sendLetterDispatchedSenderEmail({
          senderEmail,
          senderName,
          recipientName,
          trackingCode: letter.trackingCode,
          letterType: letter.letterType,
          scheduledArrivalFormatted,
          waitingHours: letter.waitingHours || 48,
          archiveUrl,
        });

        logEmailDispatch({
          type: 'SENDER_DISPATCH',
          to: senderEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: sRes.success ? 'SENT' : 'FAILED',
          error: sRes.error,
        });
      } catch (err: any) {
        logEmailDispatch({
          type: 'SENDER_DISPATCH',
          to: senderEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: 'FAILED',
          error: err.message,
        });
      }
    }

    if (recipientEmail) {
      try {
        const rRes = await sendLetterDispatchedRecipientEmail({
          recipientEmail,
          recipientName,
          senderName,
          trackingCode: letter.trackingCode,
          scheduledArrivalFormatted,
          waitingHours: letter.waitingHours || 48,
          recipientUrl,
        });

        logEmailDispatch({
          type: 'RECIPIENT_DISPATCH',
          to: recipientEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: rRes.success ? 'SENT' : 'FAILED',
          error: rRes.error,
        });
      } catch (err: any) {
        logEmailDispatch({
          type: 'RECIPIENT_DISPATCH',
          to: recipientEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: 'FAILED',
          error: err.message,
        });
      }
    }

    res.json({
      success: true,
      letter: mapped,
      trackingCode: letter.trackingCode,
      deliveryToken: rawDeliveryToken || undefined,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Update a letter or draft by ID (Strictly authenticated & ownership verified)
app.put('/api/letters/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const recipientsColl = db.collection('letterRecipients');

    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }

    if (!letter) {
      return res.status(404).json({ success: false, error: 'Letter not found.' });
    }

    if (letter.senderId?.toString() !== req.user!.id) {
      return res.status(403).json({ success: false, error: 'Access denied: You can only edit your own correspondence.' });
    }

    if(letter.status!=='DRAFT')return res.status(409).json({success:false,error:'A sealed letter cannot be modified.'});
    const {
      salutation,
      greeting,
      body,
      content,
      signoff,
      recipientName,
      recipientEmail,
      templateId,
      letterType,
      type,
      scheduledDeliveryAt,
      waitingHours,
      verificationMethod,passphrase,
    } = req.body;

    const updateFields: any = { updatedAt: new Date() };
    if (greeting !== undefined || salutation !== undefined) updateFields.salutation = greeting ?? salutation;
    if (content !== undefined || body !== undefined) updateFields.body = content ?? body;
    if (signoff !== undefined) updateFields.signoff = signoff;
    if (templateId !== undefined) updateFields.templateId = templateId;
    if (type !== undefined || letterType !== undefined) updateFields.letterType = type ?? letterType;
    if (waitingHours !== undefined) updateFields.waitingHours = waitingHours;
    if (scheduledDeliveryAt !== undefined) updateFields.deliveryDate=updateFields.scheduledDeliveryAt=parseCanonicalDelivery(scheduledDeliveryAt,waitingHours);
    if (verificationMethod !== undefined) {
      if(!['otp','passphrase','open'].includes(verificationMethod))return res.status(400).json({success:false,error:'Invalid verification method.'});
      updateFields.recipientVerificationMethod=verificationMethod;
    }
    if(passphrase!==undefined){if(typeof passphrase!=='string'||passphrase.trim().length<4||Buffer.byteLength(passphrase)>72)return res.status(400).json({success:false,error:'Invalid passphrase.'});updateFields.secretPassphraseHash=await bcrypt.hash(passphrase.trim().toLowerCase(),12);}
    if(recipientEmail!==undefined)updateFields.recipientEmail=String(recipientEmail).trim().toLowerCase();
    if(recipientName!==undefined)updateFields.recipientName=String(recipientName).trim();
    await lettersColl.updateOne({ _id: letter._id,status:'DRAFT' }, { $set: protectLetterFields(letter._id.toString(),updateFields) });

    if (recipientName || recipientEmail) {
      const recipientUpdate: any = {};
      if (recipientName) recipientUpdate.displayName = recipientName;
      if (recipientEmail) recipientUpdate.email = recipientEmail.toLowerCase();
      await recipientsColl.updateOne({ letterId: letter._id }, { $set: recipientUpdate });
    }

    const updated = await lettersColl.findOne({ _id: letter._id });
    const mapped = await mapLetterDocToResponse(updated, db, req.user);
    res.json({ success: true, letter: mapped });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Delete a letter or draft by ID (Strictly authenticated & ownership verified)
app.delete('/api/letters/:id', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const recipientsColl = db.collection('letterRecipients');
    const tokensColl = db.collection('deliveryTokens');

    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }

    if (!letter) {
      return res.status(404).json({ success: false, error: 'Letter not found.' });
    }

    if (letter.senderId?.toString() !== req.user!.id) {
      return res.status(403).json({ success: false, error: 'Access denied: You can only delete your own correspondence.' });
    }

    await lettersColl.deleteOne({ _id: letter._id });
    await recipientsColl.deleteMany({ letterId: letter._id });
    await tokensColl.deleteMany({ letterId: letter._id });

    res.json({ success: true, message: 'Correspondence removed.' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// ====================================================================
// RECIPIENT EXPERIENCE (Strict Delivery Verification & Zero Content Leakage)
// ====================================================================

import { resolveDeliveryDate, parseToMs } from './src/lib/delivery';
import { canOfferReply, isOpenWhenPrompt, sealStyle, stampStyle } from './src/lib/correspondence';
export { resolveDeliveryDate, parseToMs };

// Helper to resolve letter and recipient records securely from a delivery token or tracking code
async function resolveLetterFromToken(rawToken: string, db: any) {
  if(typeof rawToken!=='string'||rawToken.length>256||!rawToken.trim())return null;
  const cleanToken=rawToken.trim();const hash=hashSha256(cleanToken);
  const tokens=db.collection('deliveryTokens');const letters=db.collection('letters');
  const valid={$or:[{expiresAt:{$gt:new Date()}},{expiresAt:null},{expiresAt:{$exists:false}}],revoked:{$ne:true}};
  let tokenRec=await tokens.findOne({tokenHash:hash,...valid});
  let legacyAlias=false;
  let letter:any=null;
  if(tokenRec) {
    letter=await letters.findOne({_id:ObjectId.isValid(tokenRec.letterId)?new ObjectId(tokenRec.letterId):tokenRec.letterId});
    legacyAlias=!/^[a-f0-9]{64}$/i.test(cleanToken);
  } else {
    // Do not treat a hash, tracking code or DB identifier as a bearer credential.
    // Existing historical references can recover via recipient verification only.
    legacyAlias=true;
    tokenRec=await tokens.findOne({$and:[{$or:[{tokenHash:cleanToken},{rawToken:cleanToken}]},valid]});
    if(tokenRec)letter=await letters.findOne({_id:ObjectId.isValid(tokenRec.letterId)?new ObjectId(tokenRec.letterId):tokenRec.letterId});
    if(!letter) {
      letter=await letters.findOne({$or:[{trackingCode:cleanToken},...(ObjectId.isValid(cleanToken)?[{_id:new ObjectId(cleanToken)}]:[])]});
      if(letter){
        const ref={$in:[letter._id,letter._id.toString()]};
        tokenRec=await tokens.findOne({letterId:ref,...valid});
        if(!tokenRec&&await tokens.findOne({letterId:ref}))return null;
      }
    }
  }
  if(!letter||letter.status==='DRAFT')return null;
  const recipient=await db.collection('letterRecipients').findOne({letterId:{$in:[letter._id,letter._id.toString()]}});
  return {letter,recipient,tokenRec,legacyAlias,tokenHash:tokenRec?.tokenHash||hash,verificationMethod:requiredVerification(letter,recipient,legacyAlias)};
}
function isRecipientSessionVerified(req: express.Request, letterId:string, tokenHash?:string):boolean{
  const candidate=req.cookies?.['oldletters_rcpt_'+letterId]||req.headers['x-recipient-token'];
  return typeof candidate==='string'&&verifyRecipientSession(candidate,letterId,tokenHash);
}

// Pen Pal: disclose the sender's reply address only to the intended verified recipient.
app.post('/api/correspondence/reply-target', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    if (typeof req.body?.token !== 'string') return res.status(400).json({success:false,error:'A letter reference is required.'});
    const resolved = await resolveLetterFromToken(req.body.token, db);
    if (!resolved) return res.status(404).json({success:false,error:'Reply unavailable.'});
    const {letter, recipient, tokenHash, verificationMethod} = resolved;
    const arrived = deliveryArrived(letter, resolveDeliveryDate(letter).ms, Date.now());
    const verified = verificationMethod === 'open' || isRecipientSessionVerified(req, letter._id.toString(), tokenHash);
    if (!canOfferReply(letter, recipient?.email || letter.recipientEmail || '', req.user!.email || '', Boolean(req.user!.emailVerified), arrived, verified)) {
      return res.status(403).json({success:false,error:'Reply requires the intended recipient’s verified account, an opened letter and sender permission.'});
    }
    res.json({success:true,recipientName:letter.senderName || 'Correspondent',recipientEmail:letter.senderEmail});
  } catch { res.status(500).json({success:false,error:'Could not prepare the reply. Please try again.'}); }
});

// 4. Delivery Token: Retrieve public letter metadata (STRICTLY NO content before verified arrival)
app.get(['/api/delivery/token/:token', '/api/letter/:token'], async (req, res) => {
  try {
    const rawToken = req.params.token;
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const usersColl = db.collection('users');
    const paidFeaturesColl = db.collection('paidFeatures');

    const resolved = await resolveLetterFromToken(rawToken, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Correspondence not found or delivery link expired.' });
    }

    const { letter, recipient, tokenHash, legacyAlias, verificationMethod } = resolved;
    if (letter.oneTimeRead && letter.oneTimeConsumedAt) return res.status(410).json({success:false,error:'This one-time letter has already been opened.'});
    if (letter.status === 'CANCELLED') {
      return res.status(410).json({
        success: false,
        error: 'This correspondence has been recalled or cancelled by the sender.',
        status: 'CANCELLED',
      });
    }
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const { date: deliveryDate, ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter,deliveryTimeMs,nowMs);
    const remainingMs = isArrived ? 0 : Math.max(0, deliveryTimeMs - nowMs);
    // When in transit (not arrived), remainingSeconds must be at least 1 so it never outputs 0m 0s prematurely
    const remainingSeconds = isArrived ? 0 : Math.max(1, Math.ceil(remainingMs / 1000));
    const remainingHours = isArrived ? 0 : Math.ceil(remainingMs / (1000 * 60 * 60));

    // Auto-transition status if arrived but still scheduled or in transit
    if (isArrived && (letter.status === 'SCHEDULED' || letter.status === 'IN TRANSIT' || letter.status === 'IN_TRANSIT' || letter.status === 'DRAFT')) {
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { status: 'DELIVERED', deliveredAt: letter.deliveredAt || now, updatedAt: now } }
      );
      letter.status = 'DELIVERED';
    }

    // Mask recipient email for privacy
    const rawEmail = recipient?.email || letter.recipientEmail || '';
    const maskedEmail = rawEmail.replace(/(?<=.).(?=.*@)/g, '*');

    // Resolve authoritative sender display name
    let senderDisplayName = letter.senderName || 'A correspondent';
    if ((!letter.senderName || letter.senderName === 'Correspondent') && letter.senderId) {
      try {
        const senderDoc = await usersColl.findOne({ _id: new ObjectId(letter.senderId) });
        if (senderDoc?.fullName) {
          senderDisplayName = senderDoc.fullName;
        }
      } catch {
        // Fallback
      }
    }

    const isVerifiedSession = isArrived && isRecipientSessionVerified(req, letter._id.toString(),tokenHash);
    const isAuthorizedToRead = !letter.oneTimeRead && (isVerifiedSession || (verificationMethod === 'open'));

    // 1. BEFORE ARRIVAL: STRICTLY SEALED IN TRANSIT. NEVER RETURN LETTER BODY/CONTENT.
    if (!isArrived) {
      return res.json({
        success: true,
        isSealed: true,
        isArrived: false,
        canUnseal: false,
        isVerified: false,
        metadata: {
          trackingCode: letter.trackingCode,
          senderName: legacyAlias?'A correspondent':senderDisplayName,
          recipientName: legacyAlias?'Recipient':recipient?.displayName || letter.recipientName || 'Recipient',
          recipientEmailMasked: legacyAlias?'***':maskedEmail,
          verificationMethod,
          status: 'IN TRANSIT',
          isDelivered: false,
          isArrived: false,
          canUnseal: false,
          deliveryDate: deliveryDate.toISOString(),
          scheduledDeliveryAt: deliveryDate.toISOString(),
          deliveryDateMs: deliveryTimeMs,
          serverTime: now.toISOString(),
          serverTimeMs: nowMs,
          waitingHours: letter.waitingHours || 48,
          remainingMs,
          remainingSeconds,
          remainingHours,
          privateEnvelope: Boolean(letter.privateEnvelope),
          oneTimeRead: letter.oneTimeRead === true,
        openWhen: !legacyAlias && isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : undefined,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId || 'ivory',
          postmarkCity: letter.postmarkCity || 'Central Postal Archive',
        },
      });
    }

    // 2. AFTER ARRIVAL & AUTHORIZED TO READ (open verification OR already verified session):
    if (isAuthorizedToRead) {
      const openedLetter=readLetterFields(letter);
      // Auto-issue recipient verification session token and cookie
      const recipientAccessToken = signRecipientSession(letter._id.toString(),tokenHash);
      const secure = getCookieSecurity(req);
      res.cookie(`oldletters_rcpt_${letter._id.toString()}`, recipientAccessToken, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        maxAge: 2 * 3600 * 1000,
        path: '/',
      });

      // Update status to OPENED if DELIVERED
      if (letter.status === 'DELIVERED') {
        await lettersColl.updateOne(
          { _id: letter._id, status: 'DELIVERED' },
          { $set: { status: 'OPENED', openedAt: now, updatedAt: now } }
        );
        letter.status = 'OPENED';
      }

      const paidList = await paidFeaturesColl.find({
        letterId: letter._id.toString(),
        status: 'UNLOCKED',
      }).toArray();

      // Check for approved personal message enclosure
      const paymentsColl = db.collection('payments');
      const mediaColl = db.collection('mediaMetadata');
      const approvedPayment = await paymentsColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...(letter.trackingCode ? [{ letterId: letter.trackingCode }] : []),
          ...(letter.mediaPaymentId ? [{ paymentId: letter.mediaPaymentId }] : []),
          ...(letter.personalMessage?.paymentId ? [{ paymentId: letter.personalMessage.paymentId }] : []),
        ],
        status: 'APPROVED',
      });
      const approvedMedia = await mediaColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...(letter.mediaStorageKey ? [{ storageKey: letter.mediaStorageKey }] : []),
          ...(letter.personalMessage?.mediaStorageKey ? [{ storageKey: letter.personalMessage.mediaStorageKey }] : []),
          ...(approvedPayment ? [{ paymentId: approvedPayment._id.toString() }, { paymentId: approvedPayment.paymentId }] : []),
        ],
        mediaStatus: 'APPROVED',
      });
      const personalMessage = (approvedPayment && approvedMedia && approvedMedia.mediaStatus === 'APPROVED') ? {
        mediaType: approvedMedia.mediaType,
        storageKey: approvedMedia.storageKey,
        mediaStatus: 'APPROVED',
        streamUrl: `/api/delivery/media/${rawToken}`,
      } : (letter.personalMessage?.mediaStatus === 'REJECTED' || approvedPayment?.status === 'REJECTED') ? {
        mediaStatus: 'REJECTED',
      } : null;

      return res.json({
        success: true,
        isSealed: false,
        isArrived: true,
        canUnseal: true,
        isVerified: true,
        recipientAccessToken: testOnly() ? recipientAccessToken : undefined,
        metadata: {
          trackingCode: letter.trackingCode,
          senderName: senderDisplayName,
          recipientName: recipient?.displayName || letter.recipientName || 'Recipient',
          recipientEmailMasked: maskedEmail,
          verificationMethod,
          status: letter.status,
          isDelivered: true,
          isArrived: true,
          canUnseal: true,
          deliveryDate: deliveryDate.toISOString(),
          scheduledDeliveryAt: deliveryDate.toISOString(),
          deliveryDateMs: deliveryTimeMs,
          serverTime: now.toISOString(),
          serverTimeMs: nowMs,
          waitingHours: letter.waitingHours || 48,
          remainingMs: 0,
          remainingSeconds: 0,
          remainingHours: 0,
          privateEnvelope: Boolean(letter.privateEnvelope),
          oneTimeRead: letter.oneTimeRead === true,
        openWhen: !legacyAlias && isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : undefined,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId || 'ivory',
          postmarkCity: letter.postmarkCity || 'Central Postal Archive',
        },
        letter: {
          id: letter._id.toString(),
          trackingCode: letter.trackingCode,
          type: letter.letterType,
          allowReply: letter.allowReply === true,
          privateEnvelope: letter.privateEnvelope,
          oneTimeRead: letter.oneTimeRead === true,
          openWhen: isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : undefined,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId,
          senderName: senderDisplayName,
          recipientName: recipient?.displayName || letter.recipientName || 'Recipient',
          letterDate: new Date(letter.createdAt).toLocaleDateString('en-US', {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
          }),
          greeting: openedLetter.salutation,
          content: openedLetter.body,
          signoff: openedLetter.signoff,
          signature: openedLetter.signature,
          attachments: openedLetter.attachments || [],
          status: letter.status,
          personalMessage,
          paidFeatures: paidList.map((pf: any) => pf.featureCode),
        },
      });
    }

    // 3. AFTER ARRIVAL BUT NOT YET VERIFIED (Requires OTP or Passphrase):
    return res.json({
      success: true,
      isSealed: true,
      isArrived: true,
      canUnseal: true,
      isVerified: false,
      metadata: {
        trackingCode: letter.trackingCode,
        senderName: legacyAlias?'A correspondent':senderDisplayName,
        recipientName: legacyAlias?'Recipient':recipient?.displayName || letter.recipientName || 'Recipient',
        recipientEmailMasked: legacyAlias?'***':maskedEmail,
        verificationMethod,
        status: letter.status,
        isDelivered: true,
        isArrived: true,
        canUnseal: true,
        deliveryDate: deliveryDate.toISOString(),
        scheduledDeliveryAt: deliveryDate.toISOString(),
        deliveryDateMs: deliveryTimeMs,
        serverTime: now.toISOString(),
        serverTimeMs: nowMs,
        waitingHours: letter.waitingHours || 48,
        remainingMs: 0,
        remainingSeconds: 0,
        remainingHours: 0,
        privateEnvelope: Boolean(letter.privateEnvelope),
        oneTimeRead: letter.oneTimeRead === true,
        openWhen: !legacyAlias && isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : undefined,
        sealStyle: sealStyle(letter.sealStyle),
        stampStyle: stampStyle(letter.stampStyle),
        templateId: letter.templateId || 'ivory',
        postmarkCity: letter.postmarkCity || 'Central Postal Archive',
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// 5. Recipient Verification: Request OTP (Strictly blocked before arrival)
app.post(['/api/delivery/request-otp', '/api/recipient/request-otp'], async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ success: false, error: 'Delivery token required.' });
    }

    const db = await getDb();
    const otpColl = db.collection('otpCodes');
    const eventsColl = db.collection('deliveryEvents');

    const resolved = await resolveLetterFromToken(token, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Correspondence not found.' });
    }

    const { letter, recipient, tokenHash, legacyAlias, verificationMethod } = resolved;
    if (letter.status === 'CANCELLED')return res.status(410).json({success:false,error:'Letter cancelled.'});
    if(verificationMethod!=='otp')return res.status(400).json({success:false,error:'This correspondence does not use email verification.'});
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const { date: deliveryDate, ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter,deliveryTimeMs,nowMs);
    const remainingMs = isArrived ? 0 : Math.max(0, deliveryTimeMs - nowMs);
    const remainingHours = Math.ceil(remainingMs / (1000 * 60 * 60));

    // STRICT SERVER-SIDE CHECK: NO OTP CAN BE REQUESTED BEFORE ARRIVAL
    if (!isArrived) {
      return res.status(403).json({
        success: false,
        error: `This correspondence is still sealed in transit. Scheduled arrival is ${deliveryDate.toUTCString()} (${remainingHours} hours remaining). Verification codes cannot be dispatched before the scheduled arrival time.`,
      });
    }

    const recipientEmail=recipient?.email||letter.recipientEmail;
    if (!recipientEmail) {
      return res.status(400).json({ success: false, error: 'Recipient address not registered.' });
    }

    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:recipient_otp:${clientIp}`, 20, 15 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many verification requests from this network. Please wait a few minutes.' });
    }
    const letterAllowed = await checkDistributedRateLimit(req, res, `recipient_otp:${letter._id.toString()}`, 5, 15 * 60 * 1000);
    if (!letterAllowed) {
      return res.status(429).json({ success: false, error: 'Too many OTP requests. Please wait 15 minutes.' });
    }

    if(!isEmailConfigured()&&!testOnly())return res.status(503).json({success:false,error:'Email verification temporarily unavailable.'});
    const otpCode=await issueOtp(db,'delivery',letter._id.toString(),recipientEmail,new Date(Date.now()+10*60000),letter._id);

    await eventsColl.insertOne({
      _id: new ObjectId(),
      letterId: letter._id,
      eventType: 'OTP_SENT',
      metadata: { recipientEmail: recipientEmail },
      createdAt: new Date(),
    });

    if (isEmailConfigured()) {
      const mailed=await sendMail({
        to: recipientEmail,
        subject: 'Your letter has arrived — OLD-LETTERS Verification Code',
        html: `
          <div style="background-color: #faf9f7; padding: 40px; font-family: serif; color: #134e4a; text-align: center;">
            <div style="max-width: 440px; margin: 0 auto; background: #ffffff; border: 1px solid #eae4da; padding: 36px; border-radius: 4px;">
              <div style="font-size: 11px; letter-spacing: 0.2em; text-transform: uppercase; color: #78716c; margin-bottom: 12px; font-family: monospace;">
                PRIVATE CORRESPONDENCE VERIFICATION
              </div>
              <h2 style="font-size: 26px; font-weight: 300; margin: 0 0 16px 0;">Verify Your Access</h2>
              <p style="font-size: 14px; font-family: sans-serif; color: #57534e; margin-bottom: 24px;">
                Enter this code to unseal your incoming letter. Valid for 10 minutes.
              </p>
              <div style="font-size: 36px; font-family: monospace; letter-spacing: 0.25em; font-weight: bold; background: #faf9f7; padding: 16px; border: 1px dashed #134e4a; color: #134e4a; margin: 24px 0;">
                ${otpCode}
              </div>
            </div>
          </div>
        `,
      });
      if(!mailed.success)return res.status(503).json({success:false,error:'Email dispatch failed. Please try again.'});
    }

    const isProdEnv = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    res.json({
      success: true,
      message: 'Verification code dispatched to recipient email.',
      devOtpHint: (!isEmailConfigured() && testOnly()) ? otpCode : undefined,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// 6. Recipient Verification: Submit OTP or Passphrase & Unseal Letter (Strictly blocked before arrival)
app.post(['/api/delivery/verify', '/api/delivery/verify/:token', '/api/delivery/verify-otp', '/api/recipient/verify', '/api/recipient/verify/:token', '/api/recipient/verify-otp', '/api/recipient/passphrase', '/api/letters/verify/:token', '/api/letters/:token/verify'], async (req, res) => {
  try {
    const rawToken = req.params.token || req.body.token;
    const bodyWithToken = { ...req.body, token: rawToken };
    const parseResult = RecipientVerifySchema.safeParse(bodyWithToken);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: (parseResult.error as any).issues.map((e: any) => e.message).join(', '),
      });
    }

    const { token, otp, passphrase } = parseResult.data;
    const requestedMethod = parseResult.data.verificationMethod || (otp?'otp':passphrase?'passphrase':'open');
    const db = await getDb();
    const lettersColl = db.collection('letters');
    const recipientsColl = db.collection('letterRecipients');
    const otpColl = db.collection('otpCodes');
    const eventsColl = db.collection('deliveryEvents');
    const paidFeaturesColl = db.collection('paidFeatures');
    const usersColl = db.collection('users');

    const resolved = await resolveLetterFromToken(token, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Correspondence not found or link expired.' });
    }

    const { letter, recipient, tokenHash, verificationMethod } = resolved;
    if (letter.oneTimeRead && letter.oneTimeConsumedAt) return res.status(410).json({success:false,error:'This one-time letter has already been opened.'});
    if (letter.status === 'CANCELLED')return res.status(410).json({success:false,error:'Letter cancelled.'});
    if(requestedMethod!==verificationMethod)return res.status(403).json({success:false,error:'Required recipient verification method must be used.'});
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:delivery_verify:${clientIp}`, 30, 15 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many verification attempts from this network. Please wait 15 minutes.' });
    }
    const letterAllowed = await checkDistributedRateLimit(req, res, `verify_attempt:${letter._id.toString()}`, 10, 15 * 60 * 1000);
    if (!letterAllowed) {
      return res.status(429).json({ success: false, error: 'Too many verification attempts for this correspondence. Please wait 15 minutes.' });
    }

    const nowMs = Date.now();
    const now = new Date(nowMs);
    const { date: deliveryDate, ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter,deliveryTimeMs,nowMs);
    const remainingMs = isArrived ? 0 : Math.max(0, deliveryTimeMs - nowMs);
    const remainingHours = Math.ceil(remainingMs / (1000 * 60 * 60));

    // STRICT SERVER-SIDE CHECK: NO UNSEALING ALLOWED BEFORE SCHEDULED ARRIVAL TIME
    if (!isArrived) {
      return res.status(403).json({
        success: false,
        error: `This correspondence is still sealed in transit. Scheduled arrival is ${deliveryDate.toUTCString()} (${remainingHours} hours remaining). The wax seal cannot be broken before the appointed hour.`,
      });
    }

    let isVerified = false;

    if (verificationMethod === 'open') {
      // Direct unsealing is permitted once the arrival time is reached
      isVerified = true;
    } else if (verificationMethod === 'otp') {
      if(!await consumeOtp(db,'delivery',letter._id.toString(),String(otp||'').trim(),{letterId:{$in:[letter._id,letter._id.toString()]}})) {
        return res.status(401).json({success:false,error:'Incorrect, expired or already used verification code.'});
      }
      isVerified=true;
    } else if (verificationMethod === 'passphrase') {
      const inputPassphrase = String(passphrase || '').trim().toLowerCase();
      if (!letter.secretPassphraseHash) {
        return res.status(400).json({ success: false, error: 'No passphrase set on this letter.' });
      }

      let match = false;
      if (letter.secretPassphraseHash.startsWith('$2a$') || letter.secretPassphraseHash.startsWith('$2b$')) {
        match = await bcrypt.compare(inputPassphrase, letter.secretPassphraseHash);
      } else {
        match = hashSha256(inputPassphrase) === letter.secretPassphraseHash;
      }

      if (match) {
        isVerified = true;
      } else {
        return res.status(401).json({ success: false, error: 'Incorrect cipher passphrase.' });
      }
    }

    if (isVerified) {
      const openedLetter=readLetterFields(letter);
      await lettersColl.updateOne(
        { _id: letter._id },
        {
          $set: {
            status: 'OPENED',
            openedAt: now,
            updatedAt: now,
          },
        }
      );

      if (recipient) {
        await recipientsColl.updateOne({ _id: recipient._id }, { $set: { verifiedAt: now } });
      }

      // The delivery-events collection has a unique (letterId, eventType) index.
      // Retries and parallel unseals must not fail before the atomic one-time claim.
      for (const event of [
        { eventType: 'RECIPIENT_VERIFIED', metadata: { method: verificationMethod } },
        { eventType: 'LETTER_OPENED' },
      ]) {
        const eventKey = { letterId: letter._id, eventType: event.eventType };
        try {
          await eventsColl.updateOne(
            eventKey,
            { $setOnInsert: { ...eventKey, ...(event.metadata ? { metadata: event.metadata } : {}), createdAt: now } },
            { upsert: true }
          );
        } catch (err: any) {
          // A concurrent request may have won the upsert. Only suppress the
          // duplicate if that exact event now exists; other errors fail closed.
          if (err?.code !== 11000 || !await eventsColl.findOne(eventKey)) throw err;
        }
      }

      const paidList = await (
        await paidFeaturesColl.find({
          letterId: letter._id.toString(),
          status: 'UNLOCKED',
        })
      ).toArray();

      // Resolve authoritative sender display name
      let senderDisplayName = letter.senderName || 'A correspondent';
      if ((!letter.senderName || letter.senderName === 'Correspondent') && letter.senderId) {
        try {
          const senderDoc = await usersColl.findOne({ _id: new ObjectId(letter.senderId) });
          if (senderDoc?.fullName) {
            senderDisplayName = senderDoc.fullName;
          }
        } catch {
          // Fallback
        }
      }

      // Generate signed recipient session token to preserve verified state across page refreshes
      const recipientAccessToken=signRecipientSession(letter._id.toString(),tokenHash);

      // Set HTTP-only recipient verification cookie
      const secure = getCookieSecurity(req);
      res.cookie(`oldletters_rcpt_${letter._id.toString()}`, recipientAccessToken, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        maxAge: 2 * 3600 * 1000,
        path: '/',
      });

      // Check for approved personal message enclosure
      const paymentsColl = db.collection('payments');
      const mediaColl = db.collection('mediaMetadata');
      const approvedPayment = await paymentsColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...(letter.trackingCode ? [{ letterId: letter.trackingCode }] : []),
          ...(letter.mediaPaymentId ? [{ paymentId: letter.mediaPaymentId }, { _id: ObjectId.isValid(letter.mediaPaymentId) ? new ObjectId(letter.mediaPaymentId) : letter.mediaPaymentId }] : []),
          ...(letter.personalMessage?.paymentId ? [{ paymentId: letter.personalMessage.paymentId }] : []),
        ],
        status: 'APPROVED',
      });
      const approvedMedia = await mediaColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...(letter.mediaStorageKey ? [{ storageKey: letter.mediaStorageKey }] : []),
          ...(letter.personalMessage?.mediaStorageKey ? [{ storageKey: letter.personalMessage.mediaStorageKey }] : []),
          ...(approvedPayment ? [{ paymentId: approvedPayment._id.toString() }, { paymentId: approvedPayment.paymentId }] : []),
        ],
        mediaStatus: 'APPROVED',
      });
      const personalMessage = (approvedPayment && approvedMedia && approvedMedia.mediaStatus === 'APPROVED') ? {
        mediaType: approvedMedia.mediaType,
        storageKey: approvedMedia.storageKey,
        mediaStatus: 'APPROVED',
        streamUrl: `/api/delivery/media/${token}`,
      } : (letter.personalMessage?.mediaStatus === 'REJECTED' || approvedPayment?.status === 'REJECTED') ? {
        mediaStatus: 'REJECTED',
      } : null;

      if(letter.oneTimeRead){
        const claim=await lettersColl.updateOne({_id:letter._id,oneTimeRead:true,oneTimeConsumedAt:{$exists:false}},{$set:{oneTimeConsumedAt:new Date()}});
        if(claim.modifiedCount!==1)return res.status(410).json({success:false,error:'This one-time letter has already been opened.'});
      }
      return res.json({
        success: true,
        recipientAccessToken: testOnly() ? recipientAccessToken : undefined,
        letter: {
          id: letter._id.toString(),
          trackingCode: letter.trackingCode,
          type: letter.letterType,
          allowReply: letter.allowReply === true,
          privateEnvelope: letter.privateEnvelope,
          oneTimeRead: letter.oneTimeRead === true,
          openWhen: isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : undefined,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId,
          senderName: senderDisplayName,
          recipientName: recipient?.displayName || letter.recipientName || 'Recipient',
          letterDate: new Date(letter.createdAt).toLocaleDateString('en-US', {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
          }),
          greeting: openedLetter.salutation,
          content: openedLetter.body,
          signoff: openedLetter.signoff,
          signature: openedLetter.signature,
          attachments: openedLetter.attachments || [],
          status: 'OPENED',
          personalMessage,
          paidFeatures: paidList.map((pf: any) => pf.featureCode),
        },
      });
    }

    res.status(403).json({ success: false, error: 'Verification failed.' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});


// ====================================================================
// DELIVERY SCHEDULER (Full 48-Hour Lifecycle & Email Dispatch)
// ====================================================================

// Core Delivery Scheduler implementing full 48-hour lifecycle
export async function runDeliveryScheduler(db: any) {
  const now = new Date();
  const lettersColl = db.collection('letters');
  const recipientsColl = db.collection('letterRecipients');
  const tokensColl = db.collection('deliveryTokens');
  const eventsColl = db.collection('deliveryEvents');
  const otpColl = db.collection('otpCodes');

  const processed = {
    halfwayCount: 0,
    preArrivalCount: 0,
    deliveredCount: 0,
    deliveredLetters: [] as any[],
  };

  // Only inspect letters that can have a lifecycle email due in this tick.
  // This avoids loading every scheduled letter on every 15-minute cron invocation.
  const halfwayCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const preArrivalCutoff = new Date(now.getTime() + 30 * 60 * 1000);
  const activeScheduledLetters = await lettersColl.find({
    status: 'SCHEDULED',
    $or: [
      { deliveryDate: { $gt: now, $lte: preArrivalCutoff } },
      { deliveryDate: { $gt: preArrivalCutoff }, postedAt: { $lte: halfwayCutoff } },
      {
        deliveryDate: { $gt: preArrivalCutoff },
        postedAt: { $exists: false },
        createdAt: { $lte: halfwayCutoff },
      },
      { deliveryDate: { $exists: false }, scheduledDeliveryAt: { $gt: now, $lte: preArrivalCutoff } },
      {
        deliveryDate: { $exists: false },
        scheduledDeliveryAt: { $gt: preArrivalCutoff },
        postedAt: { $lte: halfwayCutoff },
      },
      {
        deliveryDate: { $exists: false },
        scheduledDeliveryAt: { $gt: preArrivalCutoff },
        postedAt: { $exists: false },
        createdAt: { $lte: halfwayCutoff },
      },
    ],
  }).toArray();

  async function recordEvent(letterId:any,eventType:string) {
    try{await eventsColl.updateOne({letterId,eventType},{$setOnInsert:{letterId,eventType,createdAt:new Date()}},{upsert:true});}
    catch(err:any){if(err?.code!==11000)throw err;}
  }

  async function recipientContext(letter:any){
    const recipient=await recipientsColl.findOne({letterId:{$in:[letter._id,letter._id.toString()]}});
    const token=await tokensColl.findOne({letterId:{$in:[letter._id,letter._id.toString()]},revoked:{$ne:true},$or:[{expiresAt:{$gt:new Date()}},{expiresAt:null},{expiresAt:{$exists:false}}]});
    // Never manufacture a replacement for a revoked/expired link.
    const previousToken=token||await tokensColl.findOne({letterId:{$in:[letter._id,letter._id.toString()]}});
    const raw=token?readDeliveryToken(token):!previousToken?letter.trackingCode:null;
    return {
      recipientEmail:(recipient?.email||letter.recipientEmail||'').toLowerCase(),
      recipientName:recipient?.displayName||letter.recipientName||'Recipient',
      recipientUrl:raw?`${APP_URL}/letter/${encodeURIComponent(raw)}`:null
    };
  }
  const formatDate=(d:Date)=>d.toLocaleString('en-US',{month:'long',day:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'short'});

  for(const letter of activeScheduledLetters){
    try{
      const {date:deliveryDate,ms:deliveryTimeMs}=resolveDeliveryDate(letter);
      if(!Number.isFinite(deliveryTimeMs)||now.getTime()>=deliveryTimeMs)continue;
      const postedAt=new Date(letter.postedAt||letter.createdAt);
      if(!await lettersColl.findOne({_id:letter._id,status:'SCHEDULED'}))continue;
      const rcpt=await recipientContext(letter);
      const scheduledArrivalFormatted=formatDate(deliveryDate);
      const trackingCode=letter.trackingCode;
      const letterId=letter._id.toString();
      const senderEmail=(letter.senderEmail||'').toLowerCase();

      // Preserve historical event markers; do not retroactively resend old notifications.
      if(+now-+postedAt>=24*3600000&&!await eventsColl.findOne({letterId:letter._id,eventType:'HALFWAY_EMAIL_SENT'})){
        const senderState=senderEmail?await dispatchWithRetry(db,letterId,'halfway-sender',deliveryDate,
          ()=>sendHalfwaySenderEmail({senderEmail,senderName:letter.senderName||'Correspondent',recipientName:rcpt.recipientName,trackingCode,scheduledArrivalFormatted,archiveUrl:`${APP_URL}/archive`}),now):'sent';
        const recipientState=rcpt.recipientEmail&&rcpt.recipientUrl?await dispatchWithRetry(db,letterId,'halfway-recipient',deliveryDate,
          ()=>sendHalfwayRecipientEmail({recipientEmail:rcpt.recipientEmail,recipientName:rcpt.recipientName,trackingCode,scheduledArrivalFormatted,recipientUrl:rcpt.recipientUrl!}),now):'sent';
        if(senderState==='sent'&&recipientState==='sent'){
          await recordEvent(letter._id,'HALFWAY_EMAIL_SENT');processed.halfwayCount++;
        }
      }

      if(deliveryTimeMs-now.getTime()<=30*60000&&letter.recipientVerificationMethod==='otp'&&rcpt.recipientEmail&&rcpt.recipientUrl&&
        !await eventsColl.findOne({letterId:letter._id,eventType:'PRE_ARRIVAL_NOTICE_SENT'})){
        const state=await dispatchWithRetry(db,letterId,'pre-arrival',deliveryDate,async()=>{
          const otpCode=await issueOtp(db,'delivery',letterId,rcpt.recipientEmail,new Date(deliveryTimeMs+3600000),letter._id);
          return sendPreArrivalOtpRecipientEmail({recipientEmail:rcpt.recipientEmail,recipientName:rcpt.recipientName,trackingCode,otpCode,scheduledArrivalFormatted,recipientUrl:rcpt.recipientUrl!});
        },now);
        if(state==='sent'){await recordEvent(letter._id,'PRE_ARRIVAL_NOTICE_SENT');processed.preArrivalCount++;}
      }
    }catch{console.warn('[OLD-LETTERS Scheduler] Scheduled message attempt deferred.');}
  }

  // Atomically mark arrivals and persist notification intent with the same update.
  // A retry works even after a process restarts or the recipient opens the letter.
  const candidateScheduledLetters=await lettersColl.find({
    status:{$in:['SCHEDULED','IN TRANSIT','IN_TRANSIT']},
    $or:[{deliveryDate:{$lte:now}},{deliveryDate:{$exists:false},scheduledDeliveryAt:{$lte:now}},
      {deliveryDate:{$exists:false},scheduledDeliveryAt:{$exists:false},createdAt:{$lte:now}}]
  }).toArray();
  for(const letter of candidateScheduledLetters){
    if(!deliveryArrived(letter,resolveDeliveryDate(letter).ms,+now))continue;
    const updated=await lettersColl.updateOne({_id:letter._id,status:{$in:['SCHEDULED','IN TRANSIT','IN_TRANSIT']}},
      {$set:{status:'DELIVERED',deliveredAt:now,updatedAt:now,arrivalDispatchPending:true,arrivalDispatchExpiresAt:new Date(+now+7*86400000)}});
    if(updated.modifiedCount===1){
      processed.deliveredCount++;processed.deliveredLetters.push({id:letter._id.toString()});
      try{await recordEvent(letter._id,'LETTER_DELIVERED');}catch{console.warn('[OLD-LETTERS Scheduler] Delivery event recording deferred.');}
    }
  }
  // Only new delivery intents are retried. Historical deliveries are not replayed.
  const pending=await lettersColl.find({arrivalDispatchPending:true,arrivalDispatchExpiresAt:{$gt:now},status:{$in:['DELIVERED','OPENED','COMPLETED']}}).limit(50).toArray();
  for(const letter of pending){
    try{
      const rcpt=await recipientContext(letter);
      const original=await eventsColl.findOne({letterId:letter._id,eventType:'RECIPIENT_ARRIVAL_EMAIL_SENT'});
      if(original||!rcpt.recipientEmail||!rcpt.recipientUrl){
        await lettersColl.updateOne({_id:letter._id},{$set:{arrivalDispatchPending:false,arrivalDispatchStatus:original?'sent':'unavailable'}});
        continue;
      }
      const mediaType=letter.mediaType||letter.personalMessage?.type||letter.personalMessage?.mediaType;
      const state=await dispatchWithRetry(db,letter._id.toString(),'arrival',new Date(letter.arrivalDispatchExpiresAt),async()=>{
        if(!await lettersColl.findOne({_id:letter._id,status:{$in:['DELIVERED','OPENED','COMPLETED']},arrivalDispatchPending:true}))return {success:false};
        return sendArrivalRecipientEmail({recipientEmail:rcpt.recipientEmail,recipientName:rcpt.recipientName,trackingCode:letter.trackingCode,
          arrivalFormatted:formatDate(new Date(letter.deliveredAt||now)),recipientUrl:rcpt.recipientUrl!,
          requiresOtp:letter.recipientVerificationMethod==='otp',hasApprovedMedia:Boolean(letter.hasMediaAttachment&&(letter.mediaStatus==='APPROVED'||letter.personalMessage?.mediaStatus==='APPROVED')),
          mediaType:mediaType==='VIDEO'?'VIDEO':mediaType==='VOICE'?'VOICE':undefined});
      },now);
      if(state==='sent')await recordEvent(letter._id,'RECIPIENT_ARRIVAL_EMAIL_SENT');
      if(state!=='pending')await lettersColl.updateOne({_id:letter._id},{$set:{arrivalDispatchPending:false,arrivalDispatchStatus:state}});
    }catch{console.warn('[OLD-LETTERS Scheduler] Arrival notification attempt deferred.');}
  }

  // ----------------------------------------------------
  // MEDIA RETENTION & AUTO-DELETION (Part 13 & 14)
  // Media retention is a daily maintenance task, not a delivery-critical
  // 15-minute task. A persisted UTC-day claim prevents every scheduler tick
  // from repeatedly scanning old delivered letters.
  const mediaRetentionMs = Number(process.env.MEDIA_RETENTION_MS) || (7 * 24 * 3600 * 1000);
  const mediaRetentionCutoff = new Date(now.getTime() - mediaRetentionMs);
  const mediaMetadataColl = db.collection('mediaMetadata');
  const paymentsColl = db.collection('payments');
  const schedulerStateColl = db.collection('schedulerState');
  const cleanupDay = now.toISOString().slice(0, 10);
  let shouldRunMediaCleanup = false;

  try {
    if (process.env.MEDIA_RETENTION_ENABLED === '1') {
    const claim = await schedulerStateColl.updateOne(
      { _id: 'media-retention-cleanup', lastRunDay: { $ne: cleanupDay } },
      { $set: { lastRunDay: cleanupDay, updatedAt: now } },
      { upsert: true }
    );
    shouldRunMediaCleanup = claim.modifiedCount === 1 || claim.upsertedCount === 1;
    }
  } catch (claimErr: any) {
    // Concurrent scheduler ticks may race to claim the same day. The unique
    // _id index makes the losing upsert a harmless duplicate-key response.
    if (claimErr?.code !== 11000) {
      console.warn('[OLD-LETTERS Scheduler] Media cleanup claim notice:', claimErr);
    }
  }

  if (shouldRunMediaCleanup && process.env.MEDIA_RETENTION_ENABLED === '1') {
    try {
      const deliveredPastRetention = await lettersColl.find({
        status: { $in: ['DELIVERED', 'OPENED', 'COMPLETED'] },
        mediaRetentionProcessedAt: { $exists: false },
        $or: [
          { deliveredAt: { $lte: mediaRetentionCutoff } },
          { deliveryDate: { $lte: mediaRetentionCutoff } },
        ],
      }, { projection: { _id: 1 } }).limit(250).toArray();

      let mediaCleanedCount = 0;
      for (const dLetter of deliveredPastRetention) {
        const activeMedia = await mediaMetadataColl.find({
          letterId: dLetter._id.toString(),
          mediaStatus: { $ne: 'DELETED' },
        }).toArray();

        for (const m of activeMedia) {
          if (m.gridFsFileId) {
            try {
              await deleteGridFSFile('letterMedia', m.gridFsFileId);
            } catch {}
          }
          await mediaMetadataColl.updateOne(
            { _id: m._id },
            {
              $set: {
                mediaStatus: 'DELETED',
                storageKey: '',
                deletedAt: now,
                updatedAt: now,
              },
            }
          );
          if (m.paymentId) {
            await paymentsColl.updateOne(
              {
                $or: [
                  { _id: ObjectId.isValid(m.paymentId) ? new ObjectId(m.paymentId) : m.paymentId },
                  { paymentId: m.paymentId },
                ],
              },
              {
                $set: {
                  mediaStatus: 'DELETED',
                  mediaStorageKey: null,
                  updatedAt: now,
                },
              }
            );
          }
          mediaCleanedCount++;
        }

        // Process each old letter once, including letters with no media rows.
        await lettersColl.updateOne(
          { _id: dLetter._id, mediaRetentionProcessedAt: { $exists: false } },
          { $set: { mediaRetentionProcessedAt: now } }
        );
      }
      (processed as any).mediaCleanedCount = mediaCleanedCount;
    } catch (mediaCleanupErr) {
      // Release the daily claim so the next scheduler tick can retry safely.
      try {
        await schedulerStateColl.updateOne(
          { _id: 'media-retention-cleanup', lastRunDay: cleanupDay },
          { $unset: { lastRunDay: '' } }
        );
      } catch {}
      console.warn('[OLD-LETTERS Scheduler] Media retention cleanup notice:', mediaCleanupErr);
    }
  }

  return processed;
}

// Private aggregate heartbeat. Never expose recipient identifiers or scheduler credentials.
app.get('/api/admin/scheduler-health',requireAdmin,async(req,res)=>{
  try{
    const db=await getDb(), now=new Date();
    const record=await db.collection('schedulerState').findOne({_id:'delivery-health' as any});
    const lastSuccess=record?.lastSuccessAt?+new Date(record.lastSuccessAt):0;
    const lastFailure=record?.lastFailureAt?+new Date(record.lastFailureAt):0;
    const due=await db.collection('letters').countDocuments({status:{$in:['SCHEDULED','IN TRANSIT','IN_TRANSIT']},deliveryDate:{$lte:now}});
    const pending=await db.collection('letters').countDocuments({arrivalDispatchPending:true,arrivalDispatchExpiresAt:{$gt:now}});
    res.set('Cache-Control','no-store').json({success:true,status:lastFailure>lastSuccess?'error':!lastSuccess?'unknown':+now-lastSuccess>60*60000?'late':'healthy',
      lastSuccessAt:record?.lastSuccessAt,lastFailureAt:record?.lastFailureAt,lastAttemptAt:record?.lastAttemptAt,deliveredLastTick:record?.deliveredLastTick||0,dueLetters:due,pendingArrivalEmails:pending});
  }catch{return res.status(503).json({success:false,error:'Scheduler health unavailable.'});}
});

// Canonical production scheduler trigger endpoint (HTTP GET for Vercel Cron, POST for manual/testing)
app.all(['/api/scheduler/tick', '/api/cron/delivery', '/api/internal/delivery/run'], async (req, res) => {
  let heartbeat:any=null;
  try {
    const expectedSecret=process.env.CRON_SECRET;
    const incomingAuth=req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (!testOnly() && (!expectedSecret || expectedSecret.length<32 || !incomingAuth || !secureEqual(incomingAuth,expectedSecret))) {
      return res.status(401).json({success:false,error:'Unauthorized cron dispatch.'});
    }
    const db = await getDb();
    heartbeat=db.collection('schedulerState');
    // Monitoring is best effort: failure to record telemetry must not interrupt delivery.
    let delayed=false;
    try{
      const before=await heartbeat.findOne({_id:'delivery-health'});
      const lastSuccess=before?.lastSuccessAt?+new Date(before.lastSuccessAt):0;
      delayed=Boolean(lastSuccess&&Date.now()-lastSuccess>60*60000);
      await heartbeat.updateOne({_id:'delivery-health'},{$set:{lastAttemptAt:new Date()}},{upsert:true});
    }catch{}
    const result = await runDeliveryScheduler(db);
    try{await heartbeat.updateOne({_id:'delivery-health'},{$set:{lastSuccessAt:new Date(),deliveredLastTick:result.deliveredCount}},{upsert:true});}catch{}
    res.json({
      success: true,
      endpoint: '/api/scheduler/tick',
      canonical: true,
      method: req.method,
      timestamp: new Date().toISOString(),
      delayed,
      halfwayCount: result.halfwayCount,
      preArrivalCount: result.preArrivalCount,
      deliveredCount: result.deliveredCount,
      processed: result.deliveredLetters.length,
    });
  } catch (err: any) {
    if(heartbeat)try{await heartbeat.updateOne({_id:'delivery-health'},{$set:{lastFailureAt:new Date()}},{upsert:true});}catch{}
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Testing / Simulation: Advance delivery date for a specific letter (for QA, testing & simulation)
app.post(['/api/testing/advance-delivery', '/api/delivery/advance'], async (req, res) => {
  if (!testOnly()) return res.status(404).json({success:false,error:'Not found.'});
  try {
    const { token, trackingCode, stage } = req.body;
    const lookup = token || trackingCode;
    if (!lookup) {
      return res.status(400).json({ success: false, error: 'Token or tracking code required.' });
    }

    const db = await getDb();
    const resolved = await resolveLetterFromToken(lookup, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Correspondence not found.' });
    }

    const { letter } = resolved;
    const lettersColl = db.collection('letters');

    let newDeliveryDate = new Date(Date.now() - 60 * 1000); // 1 minute in past (arrived)
    let newPostedAt = letter.postedAt || letter.createdAt;

    if (stage === 'halfway' || stage === '24h') {
      newPostedAt = new Date(Date.now() - 25 * 3600 * 1000); // 25 hours ago
      newDeliveryDate = new Date(Date.now() + 23 * 3600 * 1000);
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { postedAt: newPostedAt, deliveryDate: newDeliveryDate, scheduledDeliveryAt: newDeliveryDate, status: 'SCHEDULED', updatedAt: new Date() } }
      );
    } else if (stage === 'pre-arrival' || stage === '30m' || stage === '47.5h') {
      newDeliveryDate = new Date(Date.now() + 20 * 60 * 1000); // 20 minutes in future (< 30m window)
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { deliveryDate: newDeliveryDate, scheduledDeliveryAt: newDeliveryDate, status: 'SCHEDULED', updatedAt: new Date() } }
      );
    } else {
      // arrived
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { deliveryDate: newDeliveryDate, scheduledDeliveryAt: newDeliveryDate, status: 'SCHEDULED', updatedAt: new Date() } }
      );
    }

    const schedulerResult = await runDeliveryScheduler(db);

    res.json({
      success: true,
      message: `Delivery date advanced for stage '${stage || 'arrived'}'. Scheduler processed successfully.`,
      deliveryDate: newDeliveryDate.toISOString(),
      trackingCode: letter.trackingCode,
      schedulerResult,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// ====================================================================
// PAYMENTS & PAID FEATURES (Manual UPI, Strictly PENDING by default)
// ====================================================================

// 1. Submit UTR Payment (Strictly authenticated, letter ownership verified, duplicate protected)
app.post(['/api/payments', '/api/payments/create', '/payments', '/payments/create'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const parseResult = SubmitPaymentSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: (parseResult.error as any).issues.map((e: any) => e.message).join(', '),
      });
    }

    const input = parseResult.data;
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:payment_submit:${clientIp}`, 30, 60 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many payment submissions from this network. Please wait.' });
    }
    const userAllowed = await checkDistributedRateLimit(req, res, `user:payment_submit:${req.user!.id}`, 20, 60 * 60 * 1000);
    if (!userAllowed) {
      return res.status(429).json({ success: false, error: 'Payment submission quota exceeded. Please wait an hour.' });
    }

    if (input.screenshotUrl) {
      const urlCheck = validateScreenshotUrl(input.screenshotUrl);
      if (!urlCheck.valid) {
        return res.status(400).json({ success: false, error: urlCheck.error || 'Invalid payment screenshot URL.' });
      }
    }

    const db = await getDb();
    const paymentsColl = db.collection('payments');
    const lettersColl = db.collection('letters');
    const eventsColl = db.collection('deliveryEvents');
    const userId = req.user!.id;
    const userEmail = (req.user!.email || '').toLowerCase();

    // Verify Letter Ownership if letterId is supplied
    let letter: any = null;
    if (input.letterId) {
      const letterConds: any[] = [{ trackingCode: input.letterId }];
      if (ObjectId.isValid(input.letterId)) {
        letterConds.unshift({ _id: new ObjectId(input.letterId) });
      } else {
        letterConds.unshift({ _id: input.letterId as any });
      }
      letter = await lettersColl.findOne({ $or: letterConds });

      if (letter) {
        const isOwner =
          letter.senderId?.toString() === userId.toString() ||
          (ObjectId.isValid(userId) && letter.senderId?.toString() === new ObjectId(userId).toString());
        if (!isOwner) {
          return res.status(403).json({
            success: false,
            error: 'Letter ownership verification failed. You may only submit payments for your own correspondence.',
          });
        }
      }
    }

    // Price depends only on selected feature, never a caller-provided price.
    const feature = input.featureCode || input.featureType || input.mediaType;
    if (!feature) return res.status(400).json({success:false,error:'Select a paid feature.'});
    const normalizedMediaType: 'VOICE' | 'VIDEO' = feature.startsWith('VIDEO') ? 'VIDEO' : 'VOICE';
    if (feature!=='LIVE_MEETING' && [input.mediaType,input.featureType].filter(Boolean).some((v:any)=>v.startsWith('VIDEO')!== (normalizedMediaType==='VIDEO'))) {
      return res.status(400).json({success:false,error:'Payment feature fields disagree.'});
    }
    const cleanUpi = input.upiReference.trim();
    if (cleanUpi.length < 6) {
      return res.status(400).json({
        success: false,
        error: 'A valid UPI reference / UTR number (at least 6 alphanumeric characters) is required.',
      });
    }

    // Duplicate Protection: If exact same UTR was already submitted by this user, return existing payment record
    const existingPayment = await paymentsColl.findOne({
      upiReference: cleanUpi,
      $or: [
        { userId: userId.toString() },
        ...(ObjectId.isValid(userId) ? [{ userId: new ObjectId(userId) }] : []),
      ],
    });

    const recipientEmail = (input.recipientEmail || letter?.recipientEmail || '').toLowerCase();
    const recipientName = input.recipientName || letter?.recipientName || 'Recipient';
    const senderName = input.senderName || req.user?.fullName || letter?.senderName || 'Correspondent';
    const featureType = feature==='LIVE_MEETING'?'LIVE_MEETING':normalizedMediaType === 'VIDEO' ? 'VIDEO_MESSAGE' : 'VOICE_MESSAGE';
    if(input.amount!==paymentPrice(featureType)||input.currency!=='INR')return res.status(400).json({success:false,error:'Payment amount does not match the selected feature.'});

    if (existingPayment) {
      return res.status(200).json({
        success: true,
        paymentId: existingPayment.paymentId || `PAY-${existingPayment._id.toString().slice(-8).toUpperCase()}`,
        id: existingPayment._id.toString(),
        payment: {
          id: existingPayment._id.toString(),
          paymentId: existingPayment.paymentId || `PAY-${existingPayment._id.toString().slice(-8).toUpperCase()}`,
          letterId: existingPayment.letterId || null,
          userId: existingPayment.userId?.toString(),
          userEmail: existingPayment.userEmail || userEmail,
          senderName: existingPayment.senderName || senderName,
          recipientEmail: existingPayment.recipientEmail || recipientEmail,
          recipientName: existingPayment.recipientName || recipientName,
          amount: existingPayment.amount,
          currency: existingPayment.currency || 'INR',
          paymentMethod: 'UPI',
          upiReference: existingPayment.upiReference,
          mediaType: existingPayment.mediaType || normalizedMediaType,
          featureType: existingPayment.featureType || featureType,
          status: existingPayment.status || 'PENDING',
          mediaStatus: existingPayment.mediaStatus || 'AWAITING_RECORDING',
          mediaStorageKey: existingPayment.mediaStorageKey || null,
          hasMediaAttachment: Boolean(existingPayment.hasMediaAttachment),
          createdAt: existingPayment.createdAt instanceof Date ? existingPayment.createdAt.toISOString() : existingPayment.createdAt,
          updatedAt: existingPayment.updatedAt instanceof Date ? existingPayment.updatedAt.toISOString() : existingPayment.updatedAt,
        },
        message: 'Existing pending UPI payment reference returned.',
      });
    }

    const paymentId = new ObjectId();
    const paymentIdStr = `PAY-${paymentId.toString().slice(-8).toUpperCase()}`;
    const now = new Date();

    const paymentRecord: any = {
      _id: paymentId,
      paymentId: paymentIdStr,
      letterId: letter ? letter._id.toString() : (input.letterId || undefined),
      userId: userId.toString(),
      userEmail,
      senderName,
      recipientEmail,
      recipientName,
      featureType,
      mediaType: normalizedMediaType,
      featureCode: input.featureCode || normalizedMediaType,
      amount: input.amount,
      currency: 'INR',
      paymentMethod: 'UPI',
      upiReference: cleanUpi,
      status: 'PENDING',
      mediaStatus: 'AWAITING_RECORDING',
      mediaStorageKey: null,
      hasMediaAttachment: false,
      paymentScreenshotId: protectValue(input.screenshotUrl || undefined,`payment-receipt:${paymentId}`),
      adminNote: null,
      verifiedBy: null,
      verifiedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await paymentsColl.insertOne(paymentRecord);

    if (letter) {
      try {
        await eventsColl.insertOne({
          _id: new ObjectId(),
          letterId: letter._id,
          eventType: 'PAYMENT_CREATED',
          metadata: { paymentId: paymentIdStr, amount: input.amount, upiReference: cleanUpi, mediaType: normalizedMediaType },
          createdAt: now,
        });
      } catch {}
    }

    // EMAIL A: Payment Submitted for Verification (To Sender)
    try {
      const payMailRes = await sendPaymentSubmittedSenderEmail({
        senderEmail: userEmail,
        senderName,
        paymentId: paymentIdStr,
        upiReference: cleanUpi,
        amount: input.amount,
        currency: 'INR',
        mediaType: normalizedMediaType,
        recipientName: recipientName || undefined,
        letterReference: letter?.trackingCode || input.letterId || undefined,
      });

      logEmailDispatch({
        type: 'PAYMENT_SUBMITTED',
        to: userEmail,
        letterId: paymentRecord.letterId || '',
        paymentId: paymentIdStr,
        dispatchRef: paymentIdStr,
        status: payMailRes.success ? 'SENT' : 'FAILED',
        error: payMailRes.error,
        timestamp: new Date().toISOString(),
      });
    } catch (emailErr: any) {
      logEmailDispatch({
        type: 'PAYMENT_SUBMITTED',
        to: userEmail,
        letterId: paymentRecord.letterId || '',
        paymentId: paymentIdStr,
        dispatchRef: paymentIdStr,
        status: 'FAILED',
        error: emailErr.message,
        timestamp: new Date().toISOString(),
      });
    }

    res.status(201).json({
      success: true,
      paymentId: paymentIdStr,
      id: paymentId.toString(),
      payment: {
        id: paymentId.toString(),
        paymentId: paymentIdStr,
        letterId: paymentRecord.letterId || null,
        userId: userId.toString(),
        userEmail,
        senderName,
        recipientEmail,
        recipientName,
        amount: input.amount,
        currency: 'INR',
        paymentMethod: 'UPI',
        upiReference: cleanUpi,
        mediaType: normalizedMediaType,
        featureType,
        status: 'PENDING',
        mediaStatus: 'AWAITING_RECORDING',
        mediaStorageKey: null,
        hasMediaAttachment: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
      message: 'UPI payment submitted. Awaiting administrative verification.',
    });
  } catch (err: any) {
    console.error('[OLD-LETTERS Payment Error]', err);
    if (err?.code === 11000 || err?.message?.includes('E11000 duplicate key error') || err?.message?.includes('duplicate key')) {
      return res.status(409).json({
        success: false,
        error: 'This UPI reference / UTR number has already been registered in the bureau ledger. Please check your transaction reference.',
      });
    }
    const isDbUnavailable =
      err?.message?.includes('Database connection unavailable') ||
      err?.message?.includes('MongoDB Atlas connection unavailable') ||
      err?.message?.includes('MONGODB_URI is missing or invalid') ||
      err?.message?.includes('querySrv') ||
      err?.message?.includes('ENOTFOUND') ||
      err?.message?.includes('ETIMEDOUT') ||
      err?.name === 'MongoServerSelectionError' ||
      err?.name === 'MongoNetworkError';
    const statusCode = isDbUnavailable ? 503 : 500;
    const clientMsg = isDbUnavailable
      ? 'Payment could not be registered because the payment service is temporarily unavailable. Please try again.'
      : (err.message || 'Payment submission could not be completed.');
    res.status(statusCode).json({ success: false, error: clientMsg });
  }
});

// 2. Upload Recorded Audio/Video Media to Private GridFS Vault
app.post(['/api/payments/:id/media', '/api/letters/:id/media', '/payments/:id/media', '/letters/:id/media'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const rawId = (req.params.id || req.body?.paymentId || '').trim();
    const db = await getDb();
    const paymentsColl = db.collection('payments');
    const lettersColl = db.collection('letters');
    const mediaMetadataColl = db.collection('mediaMetadata');
    const userId = req.user!.id;
    const now = new Date();

    if (!rawId || rawId === 'undefined' || rawId === 'null') {
      return res.status(400).json({
        success: false,
        error: 'A valid payment reference ID is required to link media enclosures.',
      });
    }

    // Find target payment record by any valid identifier
    const lookupConditions: any[] = [
      { paymentId: rawId },
      { paymentId: rawId.toUpperCase() },
      { letterId: rawId },
      { upiReference: rawId },
      { _id: rawId },
    ];
    if (ObjectId.isValid(rawId)) {
      try {
        lookupConditions.unshift({ _id: new ObjectId(rawId) });
      } catch {}
    }

    if (req.body?.paymentId && req.body.paymentId !== rawId) {
      const altId = req.body.paymentId.trim();
      lookupConditions.push({ paymentId: altId });
      lookupConditions.push({ paymentId: altId.toUpperCase() });
      if (ObjectId.isValid(altId)) {
        try {
          lookupConditions.push({ _id: new ObjectId(altId) });
        } catch {}
      }
    }

    let payment: any = await paymentsColl.findOne({ $or: lookupConditions });

    // Fallback: If not matched directly, find the user's latest PENDING payment created in the last 2 hours
    if (!payment) {
      payment = await paymentsColl.findOne(
        {
          $or: [
            { userId: userId.toString() },
            ...(ObjectId.isValid(userId) ? [{ userId: new ObjectId(userId) }] : []),
            ...(req.user?.emailVerified && req.user?.email ? [{ userEmail: req.user.email.toLowerCase(), userId:{$exists:false} }] : []),
          ],
          status: 'PENDING',
        },
        { sort: { createdAt: -1 } }
      );
    }

    if (!payment) {
      return res.status(404).json({
        success: false,
        error: `Associated payment record not found. Please ensure payment is submitted before uploading media.`,
      });
    }

    const isOwner =
      payment.userId?.toString() === userId.toString() ||
      (ObjectId.isValid(userId) && payment.userId?.toString() === new ObjectId(userId).toString());
    const isAdmin = await verifyAdminServerSide(req);

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, error: 'Access denied: You can only attach media to your own payment.' });
    }

    // Extract binary buffer from request (JSON base64 or raw stream)
    let buffer: Buffer | null = null;
    let mimeType = 'audio/webm';
    let durationSeconds = 0;

    if (req.body && req.body.data) {
      // Base64 payload
      const base64Data = req.body.data.replace(/^data:[^;]+;base64,/, '');
      buffer = Buffer.from(base64Data, 'base64');
      mimeType = req.body.mimeType || (payment.mediaType === 'VIDEO' ? 'video/webm' : 'audio/webm');
      durationSeconds = Number(req.body.durationSeconds) || 0;
    } else if (Buffer.isBuffer(req.body)) {
      buffer = req.body;
      mimeType = (req.headers['content-type'] as string) || (payment.mediaType === 'VIDEO' ? 'video/webm' : 'audio/webm');
    }

    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:media_upload:${clientIp}`, 30, 60 * 60 * 1000);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: 'Too many media uploads from this network. Please wait an hour.' });
    }
    const userAllowed = await checkDistributedRateLimit(req, res, `user:media_upload:${userId}`, 20, 60 * 60 * 1000);
    if (!userAllowed) {
      return res.status(429).json({ success: false, error: 'Media upload quota reached. Please wait an hour.' });
    }

    if (!buffer || buffer.length === 0) {
      return res.status(400).json({ success: false, error: 'No media binary received in request.' });
    }

    if (buffer.length > 25 * 1024 * 1024) {
      return res.status(413).json({ success: false, error: 'Media attachment exceeds maximum allowed size (25 MB).' });
    }

    if (durationSeconds > 600) {
      return res.status(400).json({ success: false, error: 'Media recording exceeds maximum duration limit of 10 minutes.' });
    }

    const sigCheck = validateMediaSignature(buffer);
    if (!sigCheck.valid) {
      return res.status(400).json({ success: false, error: sigCheck.error || 'Invalid media signature.' });
    }

    mimeType=sigCheck.detectedMime!;
    const mediaType: 'VOICE' | 'VIDEO' =
      payment.mediaType || (mimeType.toLowerCase().includes('video') ? 'VIDEO' : 'VOICE');
    const storageKey = `media_${Date.now()}_${crypto.randomBytes(8).toString('hex')}`;
    const filename = `${storageKey}.${mediaType === 'VIDEO' ? 'webm' : 'webm'}`;

    // Upload to GridFS
    const gridResult = await uploadGridFSBuffer('letterMedia', filename, buffer, {
      paymentId: payment._id.toString(),
      letterId: payment.letterId || '',
      userId: userId.toString(),
      mimeType,
      mediaType,
      durationSeconds,
    });

    // Save Media Metadata Document
    const mediaDoc: LetterMediaDoc = {
      _id: new ObjectId(),
      letterId: payment.letterId || '',
      paymentId: payment._id.toString(),
      userId: userId.toString(),
      mediaType,
      mediaStatus: 'PENDING',
      storageKey,
      mimeType,
      fileSize: buffer.length,
      durationSeconds,
      gridFsFileId: gridResult.fileId,
      createdAt: now,
      updatedAt: now,
    };

    await mediaMetadataColl.insertOne(mediaDoc);

    // Update Payment Record with media link
    await paymentsColl.updateOne(
      { _id: payment._id },
      {
        $set: {
          mediaStorageKey: storageKey,
          hasMediaAttachment: true,
          mediaType,
          mediaStatus: 'PENDING',
          updatedAt: now,
        },
      }
    );

    // Update Letter if linked
    if (payment.letterId) {
      try {
        const lId = ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId;
        await lettersColl.updateOne(
          { _id: lId },
          {
            $set: {
              hasMediaAttachment: true,
              mediaType,
              mediaStorageKey: storageKey,
              mediaPaymentId: payment._id.toString(),
              mediaStatus: 'PENDING',
              updatedAt: now,
            },
          }
        );
      } catch {}
    }

    res.status(201).json({
      success: true,
      storageKey,
      mediaType,
      mediaStatus: 'PENDING',
      fileSize: buffer.length,
      durationSeconds,
      paymentId: payment.paymentId || payment._id.toString(),
      message: 'Media recording successfully stored in private GridFS vault and linked to payment.',
    });
  } catch (err: any) {
    console.error('[OLD-LETTERS Media Upload Error]', err);
    const isDbUnavailable =
      err?.message?.includes('Database connection unavailable') ||
      err?.message?.includes('MongoDB Atlas connection unavailable') ||
      err?.message?.includes('GridFS storage unavailable') ||
      err?.message?.includes('MONGODB_URI is missing or invalid') ||
      err?.message?.includes('querySrv') ||
      err?.message?.includes('ENOTFOUND') ||
      err?.message?.includes('ETIMEDOUT') ||
      err?.name === 'MongoServerSelectionError' ||
      err?.name === 'MongoNetworkError';
    const statusCode = isDbUnavailable ? 503 : 500;
    const clientMsg = isDbUnavailable
      ? 'The postal media vault is temporarily unavailable. Please try again in a few moments.'
      : (err.message || 'Failed to upload media enclosure.');
    res.status(statusCode).json({ success: false, error: clientMsg });
  }
});

// 3. Admin: Stream Private Media for Verification Preview
app.get(['/api/admin/media/:storageKey', '/admin/media/:storageKey', '/api/media/:storageKey', '/media/:storageKey'], requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const storageKey = req.params.storageKey;
    const db = await getDb();
    const mediaColl = db.collection('mediaMetadata');

    const media = await mediaColl.findOne({ storageKey });
    if (!media || !media.gridFsFileId) {
      return res.status(404).json({ success: false, error: 'Media file not found in vault.' });
    }

    const download = await downloadGridFSBuffer('letterMedia', media.gridFsFileId);
    if (!download) {
      return res.status(404).json({ success: false, error: 'Media stream not found in GridFS.' });
    }

    res.setHeader('Content-Type', validateMediaSignature(download.buffer).detectedMime || 'application/octet-stream');
    res.setHeader('Content-Length', download.buffer.length);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.send(download.buffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// 4. Recipient: Stream Private Media (Strictly upon arrival & after admin verification approval)
app.get(['/api/delivery/media/:token', '/api/delivery/media/:token/:storageKey', '/delivery/media/:token', '/delivery/media/:token/:storageKey'], async (req, res) => {
  try {
    const token = req.params.token;
    const db = await getDb();
    const tokensColl = db.collection('deliveryTokens');
    const lettersColl = db.collection('letters');
    const paymentsColl = db.collection('payments');
    const mediaColl = db.collection('mediaMetadata');

    const resolved=await resolveLetterFromToken(token,db);
    if(!resolved)return res.status(404).json({success:false,error:'Invalid delivery token.'});
    const {letter,tokenHash,verificationMethod}=resolved;
    if(letter.oneTimeRead||letter.privateEnvelope)return res.status(403).json({success:false,error:'This privacy mode does not support paid voice/video enclosures.'});
    if (letter.status === 'CANCELLED')return res.status(410).json({success:false,error:'Letter cancelled.'});

    const nowMs = Date.now();
    const { ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter,deliveryTimeMs,nowMs);

    if (!isArrived) {
      return res.status(403).json({ success: false, error: 'Sealed in transit. Media is locked until arrival.' });
    }

    // Require recipient OTP / passphrase verification before streaming private media
    if (verificationMethod !== 'open') {
      const isVerified = isRecipientSessionVerified(req, letter._id.toString(),tokenHash);
      if (!isVerified) {
        return res.status(403).json({
          success: false,
          error: 'Recipient identity verification (OTP or cipher passphrase) required before streaming personal media attachment.',
          verificationRequired: true,
          verificationMethod,
        });
      }
    }

    // 3. Find payment & media metadata
    const payment = await paymentsColl.findOne({
      $or: [
        { letterId: letter._id.toString() },
        ...(letter.trackingCode ? [{ letterId: letter.trackingCode }] : []),
        ...(letter.mediaPaymentId ? [{ paymentId: letter.mediaPaymentId }, { _id: ObjectId.isValid(letter.mediaPaymentId) ? new ObjectId(letter.mediaPaymentId) : letter.mediaPaymentId }] : []),
        ...(letter.personalMessage?.paymentId ? [{ paymentId: letter.personalMessage.paymentId }] : []),
      ],
    });
    const media = await mediaColl.findOne({
      $or: [
        { letterId: letter._id.toString() },
        ...(letter.mediaStorageKey ? [{ storageKey: letter.mediaStorageKey }] : []),
        ...(letter.personalMessage?.mediaStorageKey ? [{ storageKey: letter.personalMessage.mediaStorageKey }] : []),
        ...(payment ? [{ paymentId: payment._id.toString() }, { paymentId: payment.paymentId }] : []),
      ],
    });

    // CRITICAL (Part 9, 10, 11): Only APPROVED payment & media are delivered
    if (!payment || payment.status !== 'APPROVED' || !media || media.mediaStatus !== 'APPROVED') {
      return res.status(404).json({
        success: false,
        error: 'Personal voice/video message was not approved for delivery. Recipient receives letter only.',
      });
    }

    // CRITICAL (Part 14): Expired / deleted media returns 410 Gone
    if (media.mediaStatus === 'DELETED' || !media.gridFsFileId) {
      return res.status(410).json({
        success: false,
        error: 'This personal message has expired and been permanently deleted per retention policy.',
      });
    }

    const download = await downloadGridFSBuffer('letterMedia', media.gridFsFileId);
    if (!download) {
      return res.status(404).json({ success: false, error: 'Media stream not found in GridFS.' });
    }

    res.setHeader('Content-Type', validateMediaSignature(download.buffer).detectedMime || 'application/octet-stream');
    res.setHeader('Content-Length', download.buffer.length);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.send(download.buffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// 5. Sender Preview: Stream Own Media
app.get('/api/user/media/:storageKey', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const storageKey = req.params.storageKey;
    const db = await getDb();
    const mediaColl = db.collection('mediaMetadata');
    const userId = req.user!.id;

    const media = await mediaColl.findOne({ storageKey });
    if (!media || !media.gridFsFileId) {
      return res.status(404).json({ success: false, error: 'Media recording not found.' });
    }

    const isOwner =
      media.userId?.toString() === userId.toString() ||
      (ObjectId.isValid(userId) && media.userId?.toString() === new ObjectId(userId).toString());
    const isAdmin = await verifyAdminServerSide(req);

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, error: 'Access denied to this media recording.' });
    }

    const download = await downloadGridFSBuffer('letterMedia', media.gridFsFileId);
    if (!download) {
      return res.status(404).json({ success: false, error: 'Media file not found in vault.' });
    }

    res.setHeader('Content-Type', validateMediaSignature(download.buffer).detectedMime || 'application/octet-stream');
    res.setHeader('Content-Length', download.buffer.length);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.send(download.buffer);
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// 6. List User's Payments (All statuses: PENDING, APPROVED, REJECTED)
app.get(['/api/payments', '/api/user/payments', '/payments', '/user/payments'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const paymentsColl = db.collection('payments');
    const lettersColl = db.collection('letters');
    const userId = req.user!.id;

    const query: any = {
      $or: [
        { userId: userId.toString() },
        ...(ObjectId.isValid(userId) ? [{ userId: new ObjectId(userId) }] : []),
        ...(req.user?.emailVerified && req.user?.email ? [{ userEmail: req.user.email.toLowerCase(), userId:{$exists:false} }] : []),
      ],
    };

    const list = await (paymentsColl.find(query) as any).sort({ createdAt: -1 }).toArray();

    const featureDescriptions: Record<string, string> = {
      VOICE: 'Audio Epistolary Wax Seal (Voice Message)',
      VIDEO: 'Video Epistolary Parchment (Video Message)',
      VOICE_NOTE: 'Audio Epistolary Wax Seal (Voice Message)',
      VIDEO_NOTE: 'Video Epistolary Parchment (Video Message)',
      LIVE_MEETING: 'Bureau Live Dispatch Meeting',
    };

    const enriched = await Promise.all(
      list.map(async (p: any) => {
        let recipientName = p.recipientName || 'Postal Recipient';
        let recipientEmail = p.recipientEmail || '';
        let trackingCode = 'OL-BUREAU';

        if (p.letterId) {
          try {
            const letter = await lettersColl.findOne({
              $or: [
                { _id: ObjectId.isValid(p.letterId) ? new ObjectId(p.letterId) : p.letterId },
                { trackingCode: p.letterId },
              ],
            });
            if (letter) {
              recipientName = letter.recipientName || recipientName;
              recipientEmail = letter.recipientEmail || recipientEmail;
              trackingCode = letter.trackingCode || trackingCode;
            }
          } catch {}
        }

        const mediaType = p.mediaType || (p.featureCode?.includes('VIDEO') ? 'VIDEO' : 'VOICE');

        return {
          id: p._id.toString(),
          paymentId: p.paymentId || `PAY-${p._id.toString().slice(-8).toUpperCase()}`,
          letterId: p.letterId || null,
          trackingCode,
          recipientName,
          recipientEmail,
          mediaType,
          featureCode: p.featureCode || mediaType,
          description: featureDescriptions[mediaType] || featureDescriptions[p.featureCode] || 'Personal Message Enclosure',
          amount: p.amount,
          currency: p.currency || 'INR',
          paymentMethod: p.paymentMethod || 'UPI',
          upiReference: p.upiReference,
          status: p.status || 'PENDING',
          mediaStatus: p.mediaStatus || 'PENDING',
          mediaStorageKey: p.mediaStorageKey || null,
          hasMediaAttachment: Boolean(p.hasMediaAttachment),
          refundStatus: p.status === 'REFUNDED' ? 'REFUNDED' : 'NONE',
          adminNote: p.adminNote || null,
          verifiedBy: p.verifiedBy || null,
          verifiedAt: p.verifiedAt ? (p.verifiedAt instanceof Date ? p.verifiedAt.toISOString() : p.verifiedAt) : null,
          createdAt: p.createdAt ? (p.createdAt instanceof Date ? p.createdAt.toISOString() : p.createdAt) : new Date().toISOString(),
          updatedAt: p.updatedAt ? (p.updatedAt instanceof Date ? p.updatedAt.toISOString() : p.updatedAt) : new Date().toISOString(),
        };
      })
    );

    res.json({
      success: true,
      payments: enriched,
    });
  } catch (err: any) {
    console.error('[OLD-LETTERS List Payments Error]', err);
    const isDbUnavailable =
      err?.message?.includes('Database connection unavailable') ||
      err?.message?.includes('MongoDB Atlas connection unavailable') ||
      err?.message?.includes('MONGODB_URI is missing or invalid') ||
      err?.message?.includes('querySrv') ||
      err?.message?.includes('ENOTFOUND') ||
      err?.message?.includes('ETIMEDOUT') ||
      err?.name === 'MongoServerSelectionError' ||
      err?.name === 'MongoNetworkError';
    const statusCode = isDbUnavailable ? 503 : 500;
    res.status(statusCode).json({ success: false, error: err.message, payments: [] });
  }
});

// 7. Single Payment Lookup (Protected: user or admin only)
app.get(['/api/payments/:id', '/payments/:id'], requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const paymentsColl = db.collection('payments');
    const lettersColl = db.collection('letters');
    const userId = req.user!.id;
    const paymentId = req.params.id;

    let payment: any = null;
    if (ObjectId.isValid(paymentId)) {
      payment = await paymentsColl.findOne({ _id: new ObjectId(paymentId) });
    }
    if (!payment) {
      payment = await paymentsColl.findOne({
        $or: [{ paymentId }, { upiReference: paymentId }, { _id: paymentId as any }],
      });
    }

    if (!payment) {
      return res.status(404).json({ success: false, error: 'Payment record not found.' });
    }

    const isAdmin = await verifyAdminServerSide(req);
    const isOwner =
      payment.userId?.toString() === userId.toString() ||
      (ObjectId.isValid(userId) && payment.userId?.toString() === new ObjectId(userId).toString());

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, error: 'Access denied to this payment record.' });
    }

    let recipientName = payment.recipientName || 'Postal Recipient';
    let recipientEmail = payment.recipientEmail || '';
    let trackingCode = 'OL-BUREAU';
    if (payment.letterId) {
      try {
        const letter = await lettersColl.findOne({
          $or: [
            { _id: ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId },
            { trackingCode: payment.letterId },
          ],
        });
        if (letter) {
          recipientName = letter.recipientName || recipientName;
          recipientEmail = letter.recipientEmail || recipientEmail;
          trackingCode = letter.trackingCode;
        }
      } catch {}
    }

    const mediaType = payment.mediaType || (payment.featureCode?.includes('VIDEO') ? 'VIDEO' : 'VOICE');

    res.json({
      success: true,
      payment: {
        id: payment._id.toString(),
        paymentId: payment.paymentId || `PAY-${payment._id.toString().slice(-8).toUpperCase()}`,
        letterId: payment.letterId || null,
        trackingCode,
        recipientName,
        recipientEmail,
        mediaType,
        featureCode: payment.featureCode || mediaType,
        description: mediaType === 'VIDEO' ? 'Video Message Enclosure' : 'Voice Message Enclosure',
        amount: payment.amount,
        currency: payment.currency || 'INR',
        paymentMethod: payment.paymentMethod || 'UPI',
        upiReference: payment.upiReference,
        status: payment.status || 'PENDING',
        mediaStatus: payment.mediaStatus || 'PENDING',
        mediaStorageKey: payment.mediaStorageKey || null,
        hasMediaAttachment: Boolean(payment.hasMediaAttachment),
        refundStatus: payment.status === 'REFUNDED' ? 'REFUNDED' : 'NONE',
        adminNote: payment.adminNote || null,
        verifiedBy: payment.verifiedBy || null,
        verifiedAt: payment.verifiedAt ? (payment.verifiedAt instanceof Date ? payment.verifiedAt.toISOString() : payment.verifiedAt) : null,
        createdAt: payment.createdAt ? (payment.createdAt instanceof Date ? payment.createdAt.toISOString() : payment.createdAt) : new Date().toISOString(),
        updatedAt: payment.updatedAt ? (payment.updatedAt instanceof Date ? payment.updatedAt.toISOString() : payment.updatedAt) : new Date().toISOString(),
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// ====================================================================
// ADMIN BUREAU DESK (Server-Side Authorization Required)
// ====================================================================

// 8. Admin: List Payments for Review (Exact same MongoDB payment document)
app.get(['/api/admin/payments', '/admin/payments'], requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const paymentsColl = db.collection('payments');
    const lettersColl = db.collection('letters');
    const usersColl = db.collection('users');

    const list = await (paymentsColl.find({}) as any).sort({ createdAt: -1 }).toArray();

    const enriched = await Promise.all(
      list.map(async (p: any) => {
        let senderEmail = p.userEmail || '';
        let senderName = 'Sender';
        let recipientEmail = p.recipientEmail || '';
        let recipientName = p.recipientName || 'Recipient';
        let trackingCode = 'OL-BUREAU';

        if (p.userId) {
          try {
            const user = await usersColl.findOne({
              $or: [
                { _id: ObjectId.isValid(p.userId) ? new ObjectId(p.userId) : p.userId },
                { email: p.userEmail },
              ],
            });
            if (user) {
              senderEmail = user.email || senderEmail;
              senderName = user.fullName || senderName;
            }
          } catch {}
        }

        if (p.letterId) {
          try {
            const letter = await lettersColl.findOne({
              $or: [
                { _id: ObjectId.isValid(p.letterId) ? new ObjectId(p.letterId) : p.letterId },
                { trackingCode: p.letterId },
              ],
            });
            if (letter) {
              recipientEmail = letter.recipientEmail || recipientEmail;
              recipientName = letter.recipientName || recipientName;
              trackingCode = letter.trackingCode || trackingCode;
              senderName = letter.senderName || senderName;
              senderEmail = letter.senderEmail || senderEmail;
            }
          } catch {}
        }

        const mediaType = p.mediaType || (p.featureCode?.includes('VIDEO') ? 'VIDEO' : 'VOICE');

        return {
          id: p._id.toString(),
          paymentId: p.paymentId || `PAY-${p._id.toString().slice(-8).toUpperCase()}`,
          userId: p.userId?.toString(),
          senderEmail,
          senderName,
          letterId: p.letterId?.toString() || null,
          trackingCode,
          recipientEmail,
          recipientName,
          mediaType,
          mediaStatus: p.mediaStatus || 'PENDING',
          mediaStorageKey: p.mediaStorageKey || null,
          hasMediaAttachment: Boolean(p.hasMediaAttachment),
          mediaPreviewUrl: p.mediaStorageKey ? `/api/admin/media/${p.mediaStorageKey}` : null,
          featureCode: p.featureCode || mediaType,
          amount: p.amount,
          currency: p.currency || 'INR',
          paymentMethod: p.paymentMethod || 'UPI',
          upiReference: p.upiReference,
          paymentScreenshotPath: readValue(p.paymentScreenshotId,`payment-receipt:${p._id}`),
          status: p.status || 'PENDING',
          adminNote: p.adminNote || null,
          verifiedBy: p.verifiedBy || null,
          verifiedAt: p.verifiedAt ? (p.verifiedAt instanceof Date ? p.verifiedAt.toISOString() : p.verifiedAt) : null,
          createdAt: p.createdAt ? (p.createdAt instanceof Date ? p.createdAt.toISOString() : p.createdAt) : new Date().toISOString(),
          updatedAt: p.updatedAt ? (p.updatedAt instanceof Date ? p.updatedAt.toISOString() : p.updatedAt) : new Date().toISOString(),
        };
      })
    );

    res.json({
      success: true,
      payments: enriched,
    });
  } catch (err: any) {
    console.error('[OLD-LETTERS Admin List Payments Error]', err);
    const isDbUnavailable =
      err?.message?.includes('Database connection unavailable') ||
      err?.message?.includes('MongoDB Atlas connection unavailable') ||
      err?.message?.includes('MONGODB_URI is missing or invalid') ||
      err?.message?.includes('querySrv') ||
      err?.message?.includes('ENOTFOUND') ||
      err?.message?.includes('ETIMEDOUT') ||
      err?.name === 'MongoServerSelectionError' ||
      err?.name === 'MongoNetworkError';
    const statusCode = isDbUnavailable ? 503 : 500;
    res.status(statusCode).json({ success: false, error: err.message, payments: [] });
  }
});

// 9. Admin: Verify Payment (Approve or Reject)
app.post(['/api/admin/payments/:id/verify', '/api/admin/payments/:id/approve', '/api/admin/payments/:id/reject', '/admin/payments/:id/verify', '/admin/payments/:id/approve', '/admin/payments/:id/reject'], requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const paymentId = req.params.id;
    let targetStatus: 'APPROVED' | 'REJECTED' = req.body.status;
    if (req.path.endsWith('/approve')) targetStatus = 'APPROVED';
    if (req.path.endsWith('/reject')) targetStatus = 'REJECTED';

    const parseResult = AdminVerifyPaymentSchema.safeParse({
      paymentId,
      status: targetStatus,
      adminNote: req.body.adminNote,
    });

    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: (parseResult.error as any).issues.map((e: any) => e.message).join(', '),
      });
    }

    const { status, adminNote } = parseResult.data;
    const db = await getDb();
    const paymentsColl = db.collection('payments');
    const mediaMetadataColl = db.collection('mediaMetadata');
    const lettersColl = db.collection('letters');
    const auditColl = db.collection('auditLogs');
    const eventsColl = db.collection('deliveryEvents');
    const usersColl = db.collection('users');

    let payment = null;
    try {
      const payConds: any[] = [{ paymentId }, { upiReference: paymentId }];
      if (ObjectId.isValid(paymentId)) {
        payConds.unshift({ _id: new ObjectId(paymentId) });
      } else {
        payConds.unshift({ _id: paymentId as any });
      }
      payment = await paymentsColl.findOne({ $or: payConds });
    } catch {
      payment = await paymentsColl.findOne({ upiReference: paymentId });
    }

    if (!payment) {
      return res.status(404).json({ success: false, error: 'Payment record not found' });
    }

    const now = new Date();
    const adminIdentifier = req.user!.email;

    // 1. Update Payment status
    if(payment.status!=='PENDING')return res.status(409).json({success:false,error:'Payment already reviewed.'});
    const reviewed=await paymentsColl.updateOne(
      { _id: payment._id,status:'PENDING' },
      {
        $set: {
          status,
          mediaStatus: status,
          adminNote: adminNote || null,
          verifiedBy: adminIdentifier,
          verifiedAt: now,
          updatedAt: now,
        },
      }
    );

    if(!reviewed.modifiedCount)return res.status(409).json({success:false,error:'Payment already reviewed.'});
    // 2. Update Media metadata status
    await mediaMetadataColl.updateMany(
      {
        $or: [
          { paymentId: payment._id.toString() },
          { paymentId: payment.paymentId },
          ...(payment.letterId ? [{ letterId: payment.letterId }] : []),
        ],
      },
      {
        $set: {
          mediaStatus: status,
          updatedAt: now,
        },
      }
    );

    // 3. Update letter personalMessage status if applicable
    if (payment.letterId) {
      try {
        const lId = ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId;
        await lettersColl.updateOne(
          { _id: lId },
          {
            $set: {
              'personalMessage.mediaStatus': status,
              mediaStatus: status,
              updatedAt: now,
            },
          }
        );
      } catch {}
    }

    // 4. Record Audit Log
    await auditColl.insertOne({
      _id: new ObjectId(),
      action: status === 'APPROVED' ? 'PAYMENT_APPROVED' : 'PAYMENT_REJECTED',
      adminId: adminIdentifier,
      adminEmail: adminIdentifier,
      paymentId: payment._id.toString(),
      entityType: 'PAYMENT',
      entityId: payment._id.toString(),
      timestamp: now,
      metadata: {
        paymentId: payment.paymentId || `PAY-${payment._id.toString().slice(-8).toUpperCase()}`,
        letterId: payment.letterId,
        mediaType: payment.mediaType,
        amount: payment.amount,
        upiReference: payment.upiReference,
        adminNote: adminNote || null,
      },
    });

    // 5. Emit Delivery Event
    if (payment.letterId) {
      try {
        const lId = ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId;
        await eventsColl.insertOne({
          _id: new ObjectId(),
          letterId: lId,
          eventType: status === 'APPROVED' ? 'PAYMENT_APPROVED' : 'PAYMENT_REJECTED',
          metadata: { amount: payment.amount, mediaType: payment.mediaType },
          createdAt: now,
        });
      } catch {}
    }

    // 6. Send Email Notifications (Strictly non-blocking)
    const senderEmail = payment.userEmail || (payment.userId ? (await usersColl.findOne({ $or: [{ _id: ObjectId.isValid(payment.userId) ? new ObjectId(payment.userId) : payment.userId }, { email: payment.userEmail }] }))?.email : null);
    if (senderEmail) {
      if (status === 'REJECTED') {
        try {
          const rejectMailRes = await sendPaymentIssueEmail({
            userEmail: senderEmail,
            orderReference: payment.paymentId || `PAY-${payment._id.toString().slice(-8).toUpperCase()}`,
            amount: payment.amount || (payment.mediaType === 'VIDEO' ? 149 : 99),
            currency: payment.currency || 'INR',
            upiReference: payment.upiReference,
            adminNote: adminNote || 'Payment transaction details could not be verified. Your correspondence will continue without the personal voice/video enclosure.',
            contactUrl: `${process.env.APP_URL || 'https://oldletters.in'}/contact`,
          });

          logEmailDispatch({
            type: 'PAYMENT_REJECTED',
            to: senderEmail,
            letterId: payment.letterId || '',
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: rejectMailRes.success ? 'SENT' : 'FAILED',
            error: rejectMailRes.error,
            timestamp: new Date().toISOString(),
          });
        } catch (emailErr: any) {
          logEmailDispatch({
            type: 'PAYMENT_REJECTED',
            to: senderEmail,
            letterId: payment.letterId || '',
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: 'FAILED',
            error: emailErr.message,
            timestamp: new Date().toISOString(),
          });
        }
      } else if (status === 'APPROVED') {
        try {
          const approveMailRes = await sendPaymentApprovedEmail({
            userEmail: senderEmail,
            orderReference: payment.paymentId || `PAY-${payment._id.toString().slice(-8).toUpperCase()}`,
            amount: payment.amount || (payment.mediaType === 'VIDEO' ? 149 : 99),
            currency: payment.currency || 'INR',
            upiReference: payment.upiReference,
            featureName: payment.mediaType === 'VIDEO' ? 'Video Message Enclosure' : 'Voice Message Enclosure',
            adminNote: adminNote || undefined,
            statusUrl: `${process.env.APP_URL || 'https://oldletters.in'}/bureau`,
          });

          logEmailDispatch({
            type: 'PAYMENT_APPROVED',
            to: senderEmail,
            letterId: payment.letterId || '',
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: approveMailRes.success ? 'SENT' : 'FAILED',
            error: approveMailRes.error,
            timestamp: new Date().toISOString(),
          });
        } catch (emailErr: any) {
          logEmailDispatch({
            type: 'PAYMENT_APPROVED',
            to: senderEmail,
            letterId: payment.letterId || '',
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: 'FAILED',
            error: emailErr.message,
            timestamp: new Date().toISOString(),
          });
        }
      }
    }

    const updatedPayment = await paymentsColl.findOne({ _id: payment._id });

    res.json({
      success: true,
      message: `Payment marked as ${status}.`,
      payment: updatedPayment ? {
        id: updatedPayment._id.toString(),
        paymentId: updatedPayment.paymentId || `PAY-${updatedPayment._id.toString().slice(-8).toUpperCase()}`,
        status: updatedPayment.status,
        mediaStatus: updatedPayment.mediaStatus,
        verifiedBy: updatedPayment.verifiedBy,
        verifiedAt: updatedPayment.verifiedAt ? (updatedPayment.verifiedAt instanceof Date ? updatedPayment.verifiedAt.toISOString() : updatedPayment.verifiedAt) : null,
        adminNote: updatedPayment.adminNote,
      } : undefined,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// 11. Admin: View Audit Logs
app.get('/api/admin/audit-logs', requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const db = await getDb();
    const auditColl = db.collection('auditLogs');
    const logs = await (await auditColl.find({})).sort({ timestamp: -1 }).toArray();

    res.json({ success: true, auditLogs: logs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: 'An unexpected postal bureau error occurred. Please try again.' });
  }
});

// Explicit canonical routes for robots.txt and sitemap.xml with high-cache headers
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  const pubFile = path.resolve(__dirname, 'public', 'robots.txt');
  const distFile = path.resolve(__dirname, 'dist', 'robots.txt');
  if (fs.existsSync(pubFile)) {
    return res.sendFile(pubFile);
  }
  if (fs.existsSync(distFile)) {
    return res.sendFile(distFile);
  }
  return res.status(404).send('User-agent: *\nAllow: /\n');
});

app.get('/sitemap.xml', (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const pubFile = path.resolve(__dirname, 'public', 'sitemap.xml');
  const distFile = path.resolve(__dirname, 'dist', 'sitemap.xml');
  if (fs.existsSync(pubFile)) {
    return res.sendFile(pubFile);
  }
  if (fs.existsSync(distFile)) {
    return res.sendFile(distFile);
  }
  return res.status(404).send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>');
});

// Explicit JSON 404 handler for any unmatched /api routes (prevents HTML fallthrough)
app.all(['/api', '/api/*'], (req, res) => {
  res.status(404).json({
    success: false,
    error: `Postal API endpoint not found: ${req.method} ${req.path}`,
  });
});

// Global API error handler
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[OLD-LETTERS API Error]', err?.name || 'Error');
  if (req.path.startsWith('/api')) {
    const isProd = isProduction();
    const status = (typeof err.status === 'number' && err.status >= 400 && err.status < 600) ? err.status : 500;
    const isClientError = status < 500;
    const rawMsg = err.message || '';
    let safeMessage = rawMsg;
    if (isProd && (!isClientError || rawMsg.includes('mongodb') || rawMsg.includes('Mongo') || rawMsg.includes('topology'))) {
      safeMessage = 'An unexpected postal bureau error occurred. Please try again later.';
    }
    return res.status(status).json({
      success: false,
      error: safeMessage || 'An unexpected postal bureau error occurred.',
    });
  }
  next(err);
});

// ====================================================================
// VITE CLIENT MOUNT
// ====================================================================
async function startServer() {
  const uri = getSanitizedMongoUri();
  if (uri) {
    try {
      await setupDatabaseIndexes();
      if (testOnly()) await seedDatabase();
    } catch (seedErr) {
      console.warn('[OLD-LETTERS] Seeding notice:', seedErr);
    }
  } else {
    console.log('[OLD-LETTERS] MONGODB_URI not configured. Database initialization deferred until MONGODB_URI is set.');
  }

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, 'dist')));

    // Known client routes that return HTTP 200
    const KNOWN_CLIENT_ROUTES = new Set([
      '/',
      '/how-it-works',
      '/cookies',
      '/privacy',
      '/terms',
      '/profile',
      '/account',
      '/bureau',
      '/admin',
      '/admin/dashboard',
      '/composer',
      '/archive',
      '/recipient',
      '/login',
      '/signup',
      '/unsubscribe',
    ]);

    app.get('*', (req, res) => {
      const cleanPath = req.path.toLowerCase().replace(/\/+$/, '') || '/';
      const isKnownRoute =
        KNOWN_CLIENT_ROUTES.has(cleanPath) ||
        cleanPath.startsWith('/letter/') ||
        cleanPath.startsWith('/recipient/');

      if (isKnownRoute) {
        res.status(200).sendFile(path.resolve(__dirname, 'dist', 'index.html'));
      } else {
        // Return genuine HTTP 404 for unknown paths (prevents soft-404 and stops indexing)
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.status(404).sendFile(path.resolve(__dirname, 'dist', 'index.html'));
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[OLD-LETTERS] Bureau server active on port ${PORT}`);
  });

  // Start background delivery scheduler loop (every 30 seconds)
  setInterval(async () => {
    try {
      if (!getSanitizedMongoUri()) {
        return;
      }
      const db = await getDb();
      await runDeliveryScheduler(db);
    } catch (schedErr) {
      console.warn('[OLD-LETTERS Scheduler Notice]', schedErr);
    }
  }, 30 * 1000);
}

// Only start standalone HTTP server when executed directly (not in Vercel or test)
if (!process.env.VERCEL && process.env.NODE_ENV !== 'test') {
  startServer();
}

export { app };
export default app;
