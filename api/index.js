// server.ts
import express from "express";
import fs from "fs";
import crypto7 from "crypto";
import dotenv2 from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import cookieParser from "cookie-parser";

// src/lib/otp-challenge.ts
import crypto2 from "node:crypto";

// src/lib/server-security.ts
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
var ISSUER = "oldletters-bureau-v2";
var localSecret = crypto.randomBytes(32).toString("hex");
var isProduction = () => process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
var testOnly = () => process.env.NODE_ENV === "test" && !process.env.VERCEL && process.env.ENABLE_TEST_ROUTES === "1";
function sessionKey() {
  const key = process.env.SESSION_SECRET || process.env.JWT_SECRET;
  if (key && key.length >= 32 && !/old-letters-(?:super-confidential|cron-secure)/i.test(key)) return key;
  if (isProduction()) throw new Error("Session signing key is not configured securely");
  return localSecret;
}
function secureEqual(a, b) {
  const ah = crypto.createHash("sha256").update(a).digest();
  const bh = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ah, bh);
}
function keyedDigest(purpose, value) {
  const key = crypto.createHmac("sha256", sessionKey()).update("oldletters:" + purpose).digest();
  return crypto.createHmac("sha256", key).update(value).digest("hex");
}
function otpDigest(purpose, recipient, code) {
  return "hmac:v1:" + keyedDigest("otp:" + purpose, recipient + "\0" + code);
}
function otpMatches(stored, purpose, recipient, code) {
  if (!/^\d{6}$/.test(code)) return false;
  const actual = stored.startsWith("hmac:v1:") ? otpDigest(purpose, recipient, code) : crypto.createHash("sha256").update(code).digest("hex");
  return secureEqual(stored, actual);
}
function signUserSession(user, method, sid) {
  return jwt.sign({ id: user.id, email: user.email, scope: "user_session", method, sid }, sessionKey(), {
    algorithm: "HS256",
    issuer: ISSUER,
    audience: "user",
    expiresIn: "7d",
    jwtid: sid
  });
}
function verifyUserSession(token) {
  const decoded = jwt.verify(token, sessionKey(), { algorithms: ["HS256"], issuer: ISSUER, audience: "user" });
  if (decoded.scope !== "user_session" || typeof decoded.id !== "string" || typeof decoded.sid !== "string" || decoded.jti !== decoded.sid) throw Error("Invalid session");
  return decoded;
}
function signRecipientSession(letterId, tokenHash) {
  return jwt.sign({ letterId, tokenHash, verified: true, scope: "recipient_read" }, sessionKey(), {
    algorithm: "HS256",
    issuer: ISSUER,
    audience: "recipient",
    expiresIn: "2h"
  });
}
function verifyRecipientSession(token, letterId, tokenHash) {
  try {
    const decoded = jwt.verify(token.startsWith("rcpt_") ? token.slice(5) : token, sessionKey(), { algorithms: ["HS256"], issuer: ISSUER, audience: "recipient" });
    return decoded.scope === "recipient_read" && decoded.verified === true && decoded.letterId === letterId && (tokenHash === void 0 || secureEqual(String(decoded.tokenHash), tokenHash));
  } catch {
    return false;
  }
}
function allowedOrigin(origin, appUrl) {
  if (!origin) return false;
  const allowed = /* @__PURE__ */ new Set([
    appUrl,
    "https://oldletters.vercel.app",
    "https://old-letters.vercel.app",
    ...process.env.VERCEL_URL ? ["https://" + process.env.VERCEL_URL] : [],
    ...(process.env.TRUSTED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean)
  ]);
  if (allowed.has(origin)) return true;
  return !isProduction() && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
function deliveryArrived(letter, deliveryTimeMs, now = Date.now()) {
  return !["DRAFT", "CANCELLED", "RECALLED"].includes(String(letter.status).toUpperCase()) && Number.isFinite(deliveryTimeMs) && now >= deliveryTimeMs;
}
function requiredVerification(letter, recipient, legacyAlias = false) {
  const method = letter.recipientVerificationMethod || recipient?.verificationMethod;
  if (method === "passphrase") return "passphrase";
  if (method === "otp") return "otp";
  return method === "open" && !legacyAlias ? "open" : "otp";
}
function parseCanonicalDelivery(value, hours, now = Date.now()) {
  const h = typeof hours === "number" && Number.isFinite(hours) ? Math.max(48, hours) : 48;
  const earliest = now + h * 36e5;
  const parsed = typeof value === "string" || value instanceof Date ? new Date(value).getTime() : NaN;
  return new Date(Math.max(earliest, Number.isFinite(parsed) ? parsed : earliest));
}
function paymentPrice(feature) {
  if (["VIDEO", "VIDEO_NOTE", "VIDEO_MESSAGE"].includes(feature)) return 149;
  if (feature === "LIVE_MEETING") return 299;
  if (["VOICE", "VOICE_NOTE", "VOICE_MESSAGE"].includes(feature)) return 99;
  throw Error("Unsupported paid feature");
}

// src/lib/otp-challenge.ts
async function issueOtp(db, purpose, identifier, email, expiresAt, letterId) {
  const code = crypto2.randomInt(1e5, 1e6).toString();
  const key = crypto2.createHash("sha256").update(purpose + "\0" + identifier).digest("hex");
  const now = /* @__PURE__ */ new Date();
  const record = { purpose, identifier, email, letterId: letterId ?? null, otpHash: otpDigest(purpose, identifier, code), used: false, attempts: 0, createdAt: now, expiresAt };
  await db.collection("otpChallenges").updateOne({ _id: key }, { $set: record }, { upsert: true });
  return code;
}
async function consumeOtp(db, purpose, identifier, code, legacyFilter) {
  const key = crypto2.createHash("sha256").update(purpose + "\0" + identifier).digest("hex");
  let coll = db.collection("otpChallenges");
  let record = await coll.findOne({ _id: key });
  if (!record && legacyFilter) {
    coll = db.collection("otpCodes");
    record = await coll.findOne(legacyFilter, { sort: { createdAt: -1 } });
  }
  if (!record || record.used || record.attempts >= 5 || new Date(record.expiresAt) <= /* @__PURE__ */ new Date()) return false;
  const filter = { _id: record._id, otpHash: record.otpHash, used: false, attempts: { $lt: 5 }, expiresAt: { $gt: /* @__PURE__ */ new Date() } };
  if (!otpMatches(record.otpHash, purpose, identifier, code)) {
    await coll.updateOne(filter, { $inc: { attempts: 1 } });
    return false;
  }
  const result = await coll.updateOne(filter, { $set: { used: true, usedAt: /* @__PURE__ */ new Date() } });
  return result.modifiedCount === 1;
}

// server.ts
import bcrypt2 from "bcryptjs";
import passport from "passport";
import { Strategy as GoogleStrategy } from "passport-google-oauth20";

// src/lib/email.ts
import nodemailer from "nodemailer";
function escapeHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] || c);
}
var SENDER_EMAIL = "oldletters.mailroom@gmail.com";
var SENDER_NAME = "OLD-LETTERS";
var SENDER_FORMATTED = `"${SENDER_NAME}" <${SENDER_EMAIL}>`;
var transporterInstance = null;
function isEmailConfigured() {
  if (process.env.NODE_ENV === "test" && !isProduction()) return false;
  const user = process.env.SMTP_USER?.trim() || SENDER_EMAIL;
  const pass = process.env.SMTP_PASS?.trim();
  return Boolean(user && pass);
}
function getTransporter() {
  if (process.env.NODE_ENV === "test" && !isProduction()) return null;
  const pass = process.env.SMTP_PASS?.trim();
  if (!pass) {
    return null;
  }
  if (transporterInstance) {
    return transporterInstance;
  }
  const host = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
  const port = parseInt(process.env.SMTP_PORT?.trim() || "465", 10);
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE.trim() === "true" : port === 465;
  const user = process.env.SMTP_USER?.trim() || SENDER_EMAIL;
  try {
    transporterInstance = nodemailer.createTransport({
      host,
      port,
      secure,
      requireTLS: !secure,
      tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
      auth: {
        user,
        pass
      },
      // Keep serverless memory footprint low
      maxConnections: 1,
      connectionTimeout: 1e4,
      greetingTimeout: 1e4,
      socketTimeout: 2e4,
      pool: false
    });
    return transporterInstance;
  } catch (err) {
    const safeError = err && typeof err.message === "string" ? err.message : "Failed to initialize SMTP transporter";
    console.error("[OLD-LETTERS Mailroom] Transporter initialization error:", safeError);
    return null;
  }
}
function logEmailDispatch(entry) {
  console.log("[OLD-LETTERS EMAIL DISPATCH]", { event: entry.type, timestamp: entry.timestamp || (/* @__PURE__ */ new Date()).toISOString(), status: entry.status });
}
async function sendMail(options) {
  const transporter = getTransporter();
  if (!transporter) {
    if (isProduction()) return { success: false, error: "Mail transport unavailable." };
    const simMessageId = `sim_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    console.log("[OLD-LETTERS Mailroom] Simulated non-production dispatch.");
    return {
      success: true,
      messageId: simMessageId
    };
  }
  try {
    const info = await transporter.sendMail({
      from: SENDER_FORMATTED,
      to: options.to,
      subject: options.subject,
      html: options.html,
      text: options.text || options.subject,
      replyTo: options.replyTo || SENDER_EMAIL,
      headers: options.headers
    });
    console.log("[OLD-LETTERS Mailroom] Email dispatched.");
    return { success: true, messageId: info.messageId };
  } catch (err) {
    const safeMessage = err && typeof err.message === "string" ? err.message : "Unknown SMTP transmission error";
    console.error("[OLD-LETTERS Mailroom] SMTP delivery failed.", err?.code || "smtp_error");
    return { success: false, error: "Mail delivery failed." };
  }
}
var PRODUCTION_DOMAIN = "https://oldletters.vercel.app";
var EMAIL_LOGO_URL = `${PRODUCTION_DOMAIN}/logo.png`;
var EMAIL_FAVICON_URL = `${PRODUCTION_DOMAIN}/favicon.png`;
function emailWrapper(title, subtitle, contentHtml) {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #F7F5F0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color: #292524; -webkit-font-smoothing: antialiased; line-height: 1.6;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #F7F5F0; padding: 40px 16px;">
    <tr>
      <td align="center">
        <!-- Main Content Card -->
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 560px; background-color: #FFFFFF; border: 1px solid #EAE4DA; border-radius: 3px; box-shadow: 0 2px 12px rgba(0,0,0,0.03); overflow: hidden;">
          
          <!-- Editorial Brand Header with Official Horizontal Logo -->
          <tr>
            <td align="center" style="padding: 36px 32px 24px 32px; border-bottom: 1px solid #F0ECE4; background-color: #FFFFFF;">
              <a href="${PRODUCTION_DOMAIN}" target="_blank" rel="noopener noreferrer" style="text-decoration: none; display: inline-block;">
                <img
                  src="${EMAIL_LOGO_URL}"
                  alt="OLD-LETTERS"
                  width="200"
                  height="67"
                  style="display: block; width: 200px; max-width: 200px; height: auto; border: 0; outline: none; margin: 0 auto; object-fit: contain;"
                />
              </a>
              <span style="display: block; font-size: 10px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; letter-spacing: 0.24em; color: #78716C; text-transform: uppercase; margin-top: 12px;">
                Central Correspondence Bureau
              </span>
            </td>
          </tr>

          <!-- Docket & Subject Heading -->
          <tr>
            <td style="padding: 28px 36px 12px 36px; text-align: center;">
              ${subtitle ? `
              <div style="margin-bottom: 14px;">
                <span style="display: inline-block; font-size: 10px; font-family: 'Courier New', Courier, monospace; letter-spacing: 0.22em; text-transform: uppercase; color: #57534E; background-color: #F7F5F0; padding: 5px 14px; border-radius: 2px; border: 1px solid #EAE4DA;">
                  ${subtitle}
                </span>
              </div>` : ""}
              <h1 style="font-family: 'Times New Roman', Georgia, serif; font-size: 24px; font-weight: normal; color: #134E4A; margin: 0; line-height: 1.35; letter-spacing: 0.02em;">
                ${title}
              </h1>
            </td>
          </tr>

          <!-- Editorial Body Surface -->
          <tr>
            <td style="padding: 16px 36px 36px 36px; font-size: 14px; line-height: 1.75; color: #33302C;">
              ${contentHtml}
            </td>
          </tr>

          <!-- Refined Postal Footer with Standalone Favicon Mark -->
          <tr>
            <td style="padding: 24px 36px; background-color: #FAF9F7; border-top: 1px solid #EAE4DA; text-align: center;">
              <div style="margin-bottom: 10px;">
                <img
                  src="${EMAIL_FAVICON_URL}"
                  alt="OLD-LETTERS Seal"
                  width="20"
                  height="20"
                  style="display: inline-block; vertical-align: middle; border: 0; outline: none; width: 20px; height: 20px; object-fit: contain;"
                />
              </div>
              <div style="font-family: 'Times New Roman', Georgia, serif; font-style: italic; font-size: 13px; color: #57534E; margin-bottom: 6px;">
                &ldquo;Some things are worth waiting for.&rdquo;
              </div>
              <div style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; font-size: 10px; letter-spacing: 0.16em; text-transform: uppercase; color: #A8A29E;">
                Held in Archival Trust \xB7 Central Postal Vault
              </div>
              <div style="margin-top: 10px;">
                <a href="${PRODUCTION_DOMAIN}" target="_blank" rel="noopener noreferrer" style="font-size: 10px; color: #78716C; text-decoration: underline; font-family: monospace;">
                  ${PRODUCTION_DOMAIN.replace(/^https?:\/\//, "")}
                </a>
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `;
}
async function sendLetterDispatchedSenderEmail(params) {
  const subject = "Your letter has been dispatched \xB7 OLD-LETTERS";
  const html = emailWrapper(
    "Your letter has been dispatched",
    `DISPATCH REF: ${escapeHtml(params.trackingCode)}`,
    `
      <p style="margin-top: 0;">Dear ${escapeHtml(params.senderName)},</p>
      <p>
        Your correspondence to <strong>${escapeHtml(params.recipientName)}</strong> has been sealed with ceremony and entrusted to the OLD-LETTERS archival vault.
      </p>
      <div style="background-color: #f7f6f2; border-left: 3px solid #134e4a; padding: 14px 18px; margin: 20px 0; border-radius: 0 4px 4px 0;">
        <table width="100%" border="0" cellspacing="0" cellpadding="4" style="font-size: 12px; font-family: monospace;">
          <tr>
            <td style="color: #78716c; width: 40%;">RECIPIENT:</td>
            <td style="color: #141618; font-weight: bold;">${escapeHtml(params.recipientName)}</td>
          </tr>
          <tr>
            <td style="color: #78716c;">DISPATCH REF:</td>
            <td style="color: #141618; font-weight: bold;">${escapeHtml(params.trackingCode)}</td>
          </tr>
          <tr>
            <td style="color: #78716c;">CORRESPONDENCE:</td>
            <td style="color: #141618;">${escapeHtml(params.letterType)}</td>
          </tr>
          <tr>
            <td style="color: #78716c;">EXPECTED ARRIVAL:</td>
            <td style="color: #134e4a; font-weight: bold;">${params.scheduledArrivalFormatted}</td>
          </tr>
          <tr>
            <td style="color: #78716c;">WAITING PERIOD:</td>
            <td style="color: #141618;">${params.waitingHours} hours (Intentional Transit)</td>
          </tr>
        </table>
      </div>
      <p style="font-size: 13px; color: #57534e; font-style: italic;">
        &ldquo;Your letter has been sealed and entrusted to the OLD-LETTERS archive. It will remain sealed for ${params.waitingHours} hours before it becomes available to the recipient.&rdquo;
      </p>
      <p style="font-size: 13px; color: #57534e;">
        Private recipient access is secured. Neither sender nor recipient may bypass the intentional waiting period until the appointed hour arrives.
      </p>
      <div style="text-align: center; margin: 28px 0 10px 0;">
        <a href="${params.archiveUrl}" style="background-color: #134e4a; color: #ffffff; padding: 12px 26px; font-size: 11px; text-decoration: none; font-weight: 600; letter-spacing: 0.15em; text-transform: uppercase; border-radius: 2px; display: inline-block;">
          VIEW DISPATCH ARCHIVE \u2192
        </a>
      </div>
    `
  );
  return sendMail({
    to: params.senderEmail,
    subject,
    html,
    text: `Your letter to ${escapeHtml(params.recipientName)} has been dispatched (Ref: ${escapeHtml(params.trackingCode)}). Scheduled arrival: ${params.scheduledArrivalFormatted}. It will remain sealed for ${params.waitingHours} hours.`
  });
}
async function sendLetterDispatchedRecipientEmail(params) {
  const subject = "Someone has sent you a letter \xB7 OLD-LETTERS";
  const html = emailWrapper(
    "Someone has sent you a letter",
    `DISPATCH REF: ${escapeHtml(params.trackingCode)}`,
    `
      <p style="margin-top: 0;">Dear ${escapeHtml(params.recipientName)},</p>
      <p>
        Someone (${params.senderName ? `<strong>${escapeHtml(params.senderName)}</strong>` : "A sender"}) has sent you a private letter through <strong>OLD-LETTERS</strong>.
      </p>
      <p>
        The letter has been sealed in wax and is currently in transit. In keeping with the tradition of mindful correspondence, it is intentionally unavailable until the appointed arrival time.
      </p>
      <div style="background-color: #f7f6f2; border: 1px solid #eae4da; padding: 18px; margin: 20px 0; text-align: center; border-radius: 4px;">
        <span style="font-size: 11px; font-family: monospace; letter-spacing: 0.2em; text-transform: uppercase; color: #78716c; display: block; margin-bottom: 6px;">
          APPOINTED ARRIVAL TIME
        </span>
        <span style="font-size: 17px; font-family: serif; color: #134e4a; font-weight: bold; display: block;">
          ${params.scheduledArrivalFormatted}
        </span>
        <span style="font-size: 12px; color: #78716c; display: block; margin-top: 6px;">
          (${params.waitingHours} hours intentional waiting period)
        </span>
      </div>
      <p style="font-size: 13px; color: #57534e;">
        You will receive another notification when the letter is ready to be opened. For your privacy, recipient verification will be required before unsealing.
      </p>
      <div style="text-align: center; margin: 28px 0 10px 0;">
        <a href="${params.recipientUrl}" style="background-color: #134e4a; color: #ffffff; padding: 12px 26px; font-size: 11px; text-decoration: none; font-weight: 600; letter-spacing: 0.15em; text-transform: uppercase; border-radius: 2px; display: inline-block;">
          VIEW TRANSIT COUNTDOWN \u2192
        </a>
      </div>
      <p style="font-size: 11px; color: #a8a29e; text-align: center; margin-top: 14px;">
        Note: Opening this link before arrival will show the sealed in-transit vault. The seal cannot be broken prematurely.
      </p>
    `
  );
  return sendMail({
    to: params.recipientEmail,
    subject,
    html,
    text: `Someone has sent you a letter through OLD-LETTERS (Ref: ${escapeHtml(params.trackingCode)}). It is currently in transit and scheduled to arrive on ${params.scheduledArrivalFormatted}. Track status: ${params.recipientUrl}`
  });
}
async function sendHalfwaySenderEmail(params) {
  const subject = "Your letter is still in transit \xB7 OLD-LETTERS";
  const html = emailWrapper(
    "Your letter is still in transit",
    `DISPATCH REF: ${escapeHtml(params.trackingCode)}`,
    `
      <p style="margin-top: 0;">Dear ${escapeHtml(params.senderName)},</p>
      <p>
        Your correspondence to <strong>${escapeHtml(params.recipientName)}</strong> has completed 24 hours of its intentional journey.
      </p>
      <div style="background-color: #f7f6f2; border-left: 3px solid #134e4a; padding: 14px 18px; margin: 20px 0; border-radius: 0 4px 4px 0; font-family: monospace; font-size: 12px;">
        <div style="margin-bottom: 4px;"><strong>STATUS:</strong> <span style="color: #134e4a;">SEALED / IN TRANSIT</span></div>
        <div style="margin-bottom: 4px;"><strong>REMAINING:</strong> Approximately 24 hours</div>
        <div><strong>EXPECTED ARRIVAL:</strong> ${params.scheduledArrivalFormatted}</div>
      </div>
      <p style="font-size: 13px; color: #57534e;">
        Your words remain untouched and secured in the archival vault, waiting for the appointed hour when the seal may be broken.
      </p>
      <div style="text-align: center; margin: 28px 0 10px 0;">
        <a href="${params.archiveUrl}" style="background-color: #134e4a; color: #ffffff; padding: 12px 26px; font-size: 11px; text-decoration: none; font-weight: 600; letter-spacing: 0.15em; text-transform: uppercase; border-radius: 2px; display: inline-block;">
          VIEW CORRESPONDENCE STATUS \u2192
        </a>
      </div>
    `
  );
  return sendMail({
    to: params.senderEmail,
    subject,
    html,
    text: `Your letter to ${escapeHtml(params.recipientName)} (Ref: ${escapeHtml(params.trackingCode)}) is still in transit. Approximately 24 hours remaining until arrival on ${params.scheduledArrivalFormatted}.`
  });
}
async function sendHalfwayRecipientEmail(params) {
  const subject = "Your letter is still in transit \xB7 OLD-LETTERS";
  const html = emailWrapper(
    "Your letter is still in transit",
    `DISPATCH REF: ${escapeHtml(params.trackingCode)}`,
    `
      <p style="margin-top: 0;">Dear ${escapeHtml(params.recipientName)},</p>
      <p>
        The letter dispatched for you is halfway through its journey through the correspondence vault.
      </p>
      <div style="background-color: #f7f6f2; border: 1px solid #eae4da; padding: 16px; margin: 20px 0; border-radius: 4px; font-family: monospace; font-size: 12px; text-align: center;">
        <div style="color: #78716c; margin-bottom: 4px;">CURRENT STATUS</div>
        <div style="color: #134e4a; font-weight: bold; font-size: 14px; margin-bottom: 8px;">SEALED / IN TRANSIT</div>
        <div style="color: #44403c;">Approximately 24 hours remaining</div>
        <div style="color: #78716c; font-size: 11px; margin-top: 4px;">Arriving: ${params.scheduledArrivalFormatted}</div>
      </div>
      <p style="font-size: 13px; color: #57534e;">
        In an era of instant messages, some words need time to travel. Your letter remains protected and will be made accessible at the appointed hour.
      </p>
      <div style="text-align: center; margin: 28px 0 10px 0;">
        <a href="${params.recipientUrl}" style="background-color: #134e4a; color: #ffffff; padding: 12px 26px; font-size: 11px; text-decoration: none; font-weight: 600; letter-spacing: 0.15em; text-transform: uppercase; border-radius: 2px; display: inline-block;">
          VIEW TRANSIT COUNTDOWN \u2192
        </a>
      </div>
    `
  );
  return sendMail({
    to: params.recipientEmail,
    subject,
    html,
    text: `Your letter (Ref: ${escapeHtml(params.trackingCode)}) is still in transit. Approximately 24 hours remaining until arrival on ${params.scheduledArrivalFormatted}. Track: ${params.recipientUrl}`
  });
}
async function sendPreArrivalOtpRecipientEmail(params) {
  const subject = "Your letter will arrive shortly \xB7 Verification required";
  const html = emailWrapper(
    "Your letter will arrive shortly \xB7 Verification required",
    `DISPATCH REF: ${escapeHtml(params.trackingCode)}`,
    `
      <p style="margin-top: 0;">Dear ${escapeHtml(params.recipientName)},</p>
      <p>
        Your incoming letter has nearly completed its 48-hour journey and will become available in approximately <strong>30 minutes</strong> (${params.scheduledArrivalFormatted}).
      </p>
      <p>
        To ensure this private correspondence is unsealed only by you, please use the following one-time verification code when the letter arrives:
      </p>
      <div style="background-color: #faf9f7; border: 2px dashed #134e4a; padding: 20px; margin: 24px 0; text-align: center; border-radius: 4px;">
        <span style="font-size: 11px; font-family: monospace; letter-spacing: 0.25em; text-transform: uppercase; color: #78716c; display: block; margin-bottom: 8px;">
          RECIPIENT VERIFICATION CODE
        </span>
        <span style="font-size: 36px; font-family: monospace, Courier; font-weight: bold; letter-spacing: 0.3em; color: #134e4a; display: block;">
          ${params.otpCode}
        </span>
        <span style="font-size: 11px; color: #78716c; display: block; margin-top: 8px;">
          Activates upon arrival at ${params.scheduledArrivalFormatted}
        </span>
      </div>
      <p style="font-size: 13px; color: #57534e;">
        The letter remains sealed in the vault for the next 30 minutes. Once the arrival time is reached, enter this code at the private recipient link below to unseal your correspondence.
      </p>
      <div style="text-align: center; margin: 28px 0 10px 0;">
        <a href="${params.recipientUrl}" style="background-color: #134e4a; color: #ffffff; padding: 12px 26px; font-size: 11px; text-decoration: none; font-weight: 600; letter-spacing: 0.15em; text-transform: uppercase; border-radius: 2px; display: inline-block;">
          GO TO LETTER ARRIVAL VAULT \u2192
        </a>
      </div>
    `
  );
  return sendMail({
    to: params.recipientEmail,
    subject,
    html,
    text: `Your letter (Ref: ${escapeHtml(params.trackingCode)}) will arrive in approximately 30 minutes at ${params.scheduledArrivalFormatted}. Your verification code is ${params.otpCode}. Open letter: ${params.recipientUrl}`
  });
}
async function sendArrivalRecipientEmail(params) {
  const subject = "Your letter has arrived \xB7 OLD-LETTERS";
  const enclosureNoticeHtml = params.hasApprovedMedia ? `
      <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; padding: 14px 18px; margin: 18px 0; border-radius: 4px; text-align: center;">
        <span style="font-size: 13px; color: #166534; font-family: serif; font-weight: bold; display: block;">
          \u2726 Your personal message enclosure is now available.
        </span>
      </div>` : "";
  const html = emailWrapper(
    "Your Letter Has Arrived \xB7 OLD-LETTERS",
    `DISPATCH REF: ${escapeHtml(params.trackingCode)}`,
    `
      <p style="margin-top: 0;">Dear ${escapeHtml(params.recipientName)},</p>
      <p style="font-size: 16px; color: #134e4a; font-family: serif; font-style: italic;">
        Your letter has arrived. The 48-hour wait is complete. The seal may now be broken.
      </p>
      <p>
        Your correspondence has completed its journey and is ready to be unsealed.
      </p>
      ${enclosureNoticeHtml}
      <div style="background-color: #f7f6f2; border: 1px solid #eae4da; padding: 18px; margin: 22px 0; border-radius: 4px; text-align: center;">
        <span style="font-size: 11px; font-family: monospace; letter-spacing: 0.2em; text-transform: uppercase; color: #78716c; display: block; margin-bottom: 6px;">
          CORRESPONDENCE STATUS
        </span>
        <span style="font-size: 18px; font-family: serif; color: #047857; font-weight: bold; display: block;">
          DELIVERED \xB7 READY TO OPEN
        </span>
        <span style="font-size: 11px; color: #78716c; display: block; margin-top: 4px;">
          Completed at ${params.arrivalFormatted}
        </span>
      </div>
      <p style="font-size: 13px; color: #57534e;">
        Verify your recipient access and open your letter. ${params.requiresOtp ? "Please enter the verification code sent to your email to break the wax seal." : ""}
      </p>
      <div style="text-align: center; margin: 30px 0 10px 0;">
        <a href="${params.recipientUrl}" style="background-color: #134e4a; color: #ffffff; padding: 14px 32px; font-size: 12px; text-decoration: none; font-weight: 600; letter-spacing: 0.2em; text-transform: uppercase; border-radius: 2px; display: inline-block;">
          READ YOUR DELIVERED LETTER \u2192
        </a>
      </div>
    `
  );
  return sendMail({
    to: params.recipientEmail,
    subject,
    html,
    text: `Your letter (Ref: ${escapeHtml(params.trackingCode)}) has arrived! The 48-hour wait is complete.${params.hasApprovedMedia ? "\n\nYour personal message enclosure is now available." : ""}

Read your delivered letter now: ${params.recipientUrl}`
  });
}
async function sendPaymentSubmittedSenderEmail(params) {
  const subject = "OLD-LETTERS \u2014 Payment Submitted for Verification";
  const currency = params.currency || "INR";
  const mediaLabel = params.mediaType === "VIDEO" ? "Video Message Enclosure" : "Voice Message Enclosure";
  const html = emailWrapper(
    "Payment Submitted for Verification \xB7 OLD-LETTERS",
    `PAYMENT REF: ${escapeHtml(params.paymentId)}`,
    `
      <p style="margin-top: 0;">Dear ${params.senderName || "Correspondent"},</p>
      <p>
        Your payment reference has been submitted to the Central Correspondence Bureau and is currently awaiting administrative verification.
      </p>
      <div style="background-color: #f7f6f2; border-left: 3px solid #0d9488; padding: 14px 18px; margin: 20px 0; border-radius: 0 4px 4px 0; font-family: monospace; font-size: 12px;">
        <div style="margin-bottom: 4px;"><strong>PAYMENT ID:</strong> ${escapeHtml(params.paymentId)}</div>
        <div style="margin-bottom: 4px;"><strong>UPI UTR REF:</strong> ${escapeHtml(params.upiReference)}</div>
        <div style="margin-bottom: 4px;"><strong>AMOUNT:</strong> \u20B9${params.amount} ${currency}</div>
        <div style="margin-bottom: 4px;"><strong>SELECTION:</strong> ${mediaLabel}</div>
        ${params.recipientName ? `<div style="margin-bottom: 4px;"><strong>RECIPIENT:</strong> ${escapeHtml(params.recipientName)}</div>` : ""}
        ${params.letterReference ? `<div style="margin-bottom: 4px;"><strong>LETTER REF:</strong> ${params.letterReference}</div>` : ""}
        <div><strong>STATUS:</strong> <span style="color: #d97706; font-weight: bold;">PENDING VERIFICATION</span></div>
      </div>
      <p style="font-size: 13px; color: #57534e;">
        Our bureau staff verifies each UPI reference against our postal bank statement. Once verified, your ${mediaLabel.toLowerCase()} will be approved to accompany your sealed correspondence upon arrival.
      </p>
    `
  );
  return sendMail({
    to: params.senderEmail,
    subject,
    html,
    text: `OLD-LETTERS \u2014 Payment Submitted for Verification

Payment ID: ${escapeHtml(params.paymentId)}
UTR: ${escapeHtml(params.upiReference)}
Amount: \u20B9${params.amount} ${currency}
Selection: ${mediaLabel}
Status: Pending Verification

Our bureau staff will verify your payment against our postal bank records.`
  });
}
async function sendPaymentApprovedEmail(params) {
  const subject = "OLD-LETTERS \u2014 Payment Verified";
  const currency = params.currency || "INR";
  const mediaLabel = params.mediaType === "VIDEO" ? "Video Message Enclosure" : "Voice Message Enclosure";
  const html = emailWrapper(
    "Payment Verified \xB7 OLD-LETTERS",
    `PAYMENT REF: ${params.orderReference}`,
    `
      <p style="margin-top: 0;">Greetings,</p>
      <p>
        Your payment reference for <strong>${params.featureName || mediaLabel}</strong> has been verified and approved by the central correspondence bureau administrator.
      </p>
      <div style="background-color: #f7f6f2; border-left: 3px solid #047857; padding: 14px 18px; margin: 20px 0; border-radius: 0 4px 4px 0; font-family: monospace; font-size: 12px;">
        <div style="margin-bottom: 4px;"><strong>PAYMENT ID:</strong> ${params.orderReference}</div>
        ${params.upiReference ? `<div style="margin-bottom: 4px;"><strong>UPI UTR:</strong> ${escapeHtml(params.upiReference)}</div>` : ""}
        <div style="margin-bottom: 4px;"><strong>AMOUNT:</strong> \u20B9${params.amount} ${currency}</div>
        <div style="margin-bottom: 4px;"><strong>ENCLOSURE:</strong> ${params.featureName || mediaLabel}</div>
        <div><strong>STATUS:</strong> <span style="color: #047857; font-weight: bold;">APPROVED</span></div>
      </div>
      ${params.adminNote ? `<p style="font-size: 13px; color: #57534e; font-style: italic;">Bureau Note: &ldquo;${escapeHtml(params.adminNote)}&rdquo;</p>` : ""}
      <p style="font-size: 13px; color: #57534e;">
        Your personal voice/video message enclosure has been verified and will accompany your letter upon delivery.
      </p>
    `
  );
  return sendMail({
    to: params.userEmail,
    subject,
    html,
    text: `OLD-LETTERS \u2014 Payment Verified

Payment ID: ${params.orderReference}
Amount: \u20B9${params.amount} ${currency}
${params.upiReference ? `UTR: ${escapeHtml(params.upiReference)}
` : ""}Status: APPROVED
Personal Message Type: ${params.featureName || mediaLabel}

Your personal voice/video enclosure will accompany your letter upon delivery.`
  });
}
async function sendPaymentIssueEmail(params) {
  const subject = "OLD-LETTERS \u2014 Payment Verification Failed";
  const currency = params.currency || "INR";
  const html = emailWrapper(
    "Payment Verification Failed \xB7 OLD-LETTERS",
    `PAYMENT REF: ${params.orderReference}`,
    `
      <p style="margin-top: 0;">Greetings,</p>
      <p>
        Your payment reference could not be verified. The UPI / UTR transaction details provided could not be confirmed with our correspondence registry.
      </p>
      <div style="background-color: #fef2f2; border-left: 3px solid #dc2626; padding: 14px 18px; margin: 20px 0; border-radius: 0 4px 4px 0; font-size: 13px; color: #991b1b; font-family: monospace;">
        <div style="margin-bottom: 4px;"><strong>PAYMENT ID:</strong> ${params.orderReference}</div>
        ${params.upiReference ? `<div style="margin-bottom: 4px;"><strong>UPI UTR:</strong> ${escapeHtml(params.upiReference)}</div>` : ""}
        <div style="margin-bottom: 4px;"><strong>AMOUNT:</strong> \u20B9${params.amount} ${currency}</div>
        <div style="margin-bottom: 4px;"><strong>STATUS:</strong> <span style="font-weight: bold;">VERIFICATION FAILED (REJECTED)</span></div>
        ${params.adminNote ? `<div style="margin-top: 6px;"><strong>ADMIN NOTE:</strong> ${escapeHtml(params.adminNote)}</div>` : ""}
      </div>
      <p style="font-size: 13px; color: #44403c; font-weight: 600;">
        Important: Your letter will be dispatched and delivered as scheduled, but the personal voice/video enclosure will NOT accompany the letter upon arrival.
      </p>
      <p style="font-size: 13px; color: #57534e;">
        If you believe this was an error, please contact the Correspondence Office with proof of transaction.
      </p>
    `
  );
  return sendMail({
    to: params.userEmail,
    subject,
    html,
    text: `OLD-LETTERS \u2014 Payment Verification Failed

Your payment reference could not be verified. The UPI / UTR transaction details provided could not be confirmed.

Payment ID: ${params.orderReference}
Amount: \u20B9${params.amount} ${currency}
${params.upiReference ? `UTR: ${escapeHtml(params.upiReference)}
` : ""}Status: REJECTED
${params.adminNote ? `Reason: ${escapeHtml(params.adminNote)}
` : ""}
Important: Your letter will continue and be delivered as scheduled, but the personal voice/video enclosure will NOT accompany the letter upon arrival.`
  });
}
async function sendNewsletterWelcomeEmail(params) {
  const subject = "Welcome to the OLD-LETTERS Gazette \xB7 Dispatch Subscribed";
  const html = emailWrapper(
    "Welcome to the Correspondence Registry",
    "DISPATCH SUBSCRIPTION CONFIRMED",
    `
      <p style="margin-top: 0;">Greetings,</p>
      <p>
        Your subscription to <strong>OLD-LETTERS Dispatches</strong> has been recorded in our postal register.
      </p>
      <p>
        Here is what you will receive in your correspondence box:
      </p>
      <ul style="padding-left: 20px; margin: 16px 0; color: #44403c;">
        <li style="margin-bottom: 8px;"><strong>Seasonal Stationery Releases:</strong> Announcements of bespoke archival papers, hot-wax formulations, and handcrafted seal designs.</li>
        <li style="margin-bottom: 8px;"><strong>Epistolary Essays:</strong> Occasional reflections on the art of slow correspondence, intentional tempo, and timeless letters.</li>
        <li style="margin-bottom: 8px;"><strong>Postal Service Notes:</strong> Important updates from the Correspondence Bureau regarding international delivery tempos and vault archives.</li>
      </ul>
      <p>
        We honor your inbox with quiet restraint. We do not send promotional noise, commercial spam, or unsolicited correspondence.
      </p>
      <div style="background-color: #FAF9F7; border: 1px solid #EAE4DA; padding: 16px 20px; margin: 24px 0; border-radius: 2px; font-size: 12px; color: #57534E;">
        <p style="margin: 0 0 8px 0; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; font-size: 11px; color: #134E4A;">Your Dispatch Rights &amp; Consent</p>
        <p style="margin: 0 0 8px 0;">
          You subscribed with explicit action and consent. You retain full control over your address and may revoke consent at any time.
        </p>
        <p style="margin: 0;">
          To unsubscribe at any time, click here: <a href="${params.unsubscribeUrl}" style="color: #134E4A; font-weight: 600; text-decoration: underline;">Unsubscribe from Dispatches</a>
        </p>
      </div>
      <p style="font-size: 13px; color: #78716C; margin-bottom: 0;">
        With highest regards,<br/>
        <em>The Keeper of Records</em><br/>
        <strong>OLD-LETTERS Central Mailroom</strong>
      </p>
    `
  );
  return sendMail({
    to: params.email,
    subject,
    html,
    text: `Welcome to the OLD-LETTERS Gazette \xB7 Dispatch Subscribed

Greetings,

Your subscription to OLD-LETTERS Dispatches has been confirmed. You will receive occasional updates on seasonal stationery releases, epistolary essays, and service notes.

You may unsubscribe at any time using this link:
${params.unsubscribeUrl}

OLD-LETTERS Central Mailroom`,
    headers: {
      "List-Unsubscribe": `<${params.unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
    }
  });
}
async function sendNewsletterUnsubscribedEmail(params) {
  const subject = "You have been unsubscribed \xB7 OLD-LETTERS";
  const html = emailWrapper(
    "Subscription Terminated",
    "NOTICE OF REMOVAL",
    `
      <p style="margin-top: 0;">Greetings,</p>
      <p>
        As requested, your email (<code>${params.email}</code>) has been successfully removed from all OLD-LETTERS postal dispatches and gazette mailings.
      </p>
      <p>
        You will receive no further marketing or dispatch correspondence from this registry. (Transactional notifications regarding active letters you send or receive will still be delivered).
      </p>
      <p>
        If this was done in error or if you wish to rejoin in the future, you may subscribe again at any time on our website.
      </p>
      <p style="font-size: 13px; color: #78716C; margin-bottom: 0;">
        Respectfully,<br/>
        <strong>OLD-LETTERS Central Mailroom</strong>
      </p>
    `
  );
  return sendMail({
    to: params.email,
    subject,
    html,
    text: `You have been unsubscribed \xB7 OLD-LETTERS

Your email (${params.email}) has been removed from all OLD-LETTERS dispatches.

OLD-LETTERS Central Mailroom`
  });
}

// src/types/backend.ts
import { z } from "zod";

// src/lib/correspondence.ts
var OPEN_WHEN_PROMPTS = [
  "you miss me",
  "you feel lonely",
  "you need courage",
  "you need a smile",
  "you are celebrating",
  "you cannot sleep",
  "you need a reminder",
  "you are ready"
];
function isOpenWhenPrompt(value) {
  return typeof value === "string" && OPEN_WHEN_PROMPTS.includes(value);
}
function canOfferReply(letter, recipientEmail, signedInEmail, emailVerified, arrived, verified) {
  return letter.allowReply === true && emailVerified && arrived && verified && !["DRAFT", "CANCELLED", "RECALLED"].includes(letter.status || "") && !!letter.senderEmail && !!recipientEmail && recipientEmail.toLowerCase() === signedInEmail.toLowerCase();
}
var SEAL_STYLES = ["classic", "forest", "burgundy", "midnight"];
var STAMP_STYLES = ["classic", "botanical", "airmail", "archive"];
function sealStyle(value) {
  return SEAL_STYLES.includes(value) ? value : void 0;
}
function stampStyle(value) {
  return STAMP_STYLES.includes(value) ? value : void 0;
}

// src/types/backend.ts
var CURRENT_TERMS_VERSION = "2026-10-01";
var CURRENT_PRIVACY_VERSION = "2026-10-01";
var LegalConsentSchema = z.object({
  termsAccepted: z.literal(true),
  privacyAccepted: z.literal(true),
  termsVersion: z.string().default(CURRENT_TERMS_VERSION),
  privacyVersion: z.string().default(CURRENT_PRIVACY_VERSION)
});
var ClientEnvelopeSchema = z.object({ v: z.literal(1), iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/), data: z.string().min(24).max(800100).regex(/^[A-Za-z0-9_-]+$/) }).strict();
var CreateLetterSchema = z.object({
  type: z.string().min(1),
  templateId: z.string().trim().min(1, "Please choose your stationery before sealing the letter."),
  senderName: z.string().trim().min(1, "Sender name is required").max(100),
  senderEmail: z.string().trim().email("Valid sender email required"),
  recipientName: z.string().trim().min(1, "Recipient name is required").max(100),
  recipientEmail: z.string().trim().email("Valid recipient email required"),
  greeting: z.string().trim().min(1, "Salutation greeting is required"),
  content: z.string().trim().min(5, "Letter body content must be meaningful (at least 5 characters)"),
  signoff: z.string().trim().min(1, "Signoff is required"),
  signature: z.string().trim().max(100).optional(),
  verificationMethod: z.enum(["otp", "passphrase", "open"]).default("open"),
  passphrase: z.string().optional(),
  scheduledDeliveryAt: z.string().optional().nullable(),
  selectedTempoId: z.string().optional(),
  waitingHours: z.number().positive("Positive waiting hours required").default(48),
  postmarkCity: z.string().optional().default("Central Postal Archive"),
  status: z.enum(["DRAFT", "SCHEDULED"]).default("SCHEDULED"),
  paymentId: z.string().optional().nullable(),
  hasMediaAttachment: z.boolean().optional(),
  mediaType: z.enum(["VOICE", "VIDEO"]).optional().nullable(),
  mediaStorageKey: z.string().optional().nullable(),
  mediaStatus: z.enum(["PENDING", "APPROVED", "REJECTED", "DELETED"]).optional(),
  personalMessage: z.any().optional(),
  allowReply: z.boolean().optional(),
  privateEnvelope: ClientEnvelopeSchema.optional(),
  oneTimeRead: z.boolean().optional(),
  openWhen: z.enum(OPEN_WHEN_PROMPTS).optional(),
  sealStyle: z.enum(SEAL_STYLES).optional(),
  stampStyle: z.enum(STAMP_STYLES).optional()
});
var SubmitPaymentSchema = z.object({
  letterId: z.string().optional().nullable(),
  recipientEmail: z.string().optional().nullable(),
  recipientName: z.string().optional().nullable(),
  senderName: z.string().optional().nullable(),
  mediaType: z.enum(["VOICE", "VIDEO", "VOICE_NOTE", "VIDEO_NOTE"]).optional(),
  featureCode: z.enum(["VOICE_NOTE", "VIDEO_NOTE", "LIVE_MEETING", "VOICE", "VIDEO"]).optional(),
  featureType: z.enum(["VOICE_MESSAGE", "VIDEO_MESSAGE", "VOICE_NOTE", "VIDEO_NOTE"]).optional(),
  amount: z.number().positive(),
  currency: z.string().optional().default("INR"),
  upiReference: z.string().trim().min(6, "Please enter a valid UPI transaction reference / UTR number (at least 6 characters).").max(35, "UPI transaction reference cannot exceed 35 characters."),
  screenshotUrl: z.string().optional().nullable()
});
var AdminVerifyPaymentSchema = z.object({
  paymentId: z.string().min(1),
  status: z.enum(["APPROVED", "REJECTED"]),
  adminNote: z.string().max(500).optional()
});
var RecipientVerifySchema = z.object({
  token: z.string().min(1),
  verificationMethod: z.enum(["otp", "passphrase", "open"]).optional(),
  otp: z.string().length(6).optional(),
  passphrase: z.string().optional()
});
var NewsletterSubscribeSchema = z.object({
  email: z.string().trim().min(1, "Email address is required").max(254, "Email address cannot exceed 254 characters").email("Please enter a valid email address"),
  consent: z.literal(true, {
    message: "Explicit consent is required to receive OLD-LETTERS dispatches"
  })
});
var NewsletterUnsubscribeSchema = z.object({
  email: z.string().trim().email("Valid email address required"),
  token: z.string().trim().min(8, "Valid unsubscribe token required")
});

// src/lib/private-data.ts
import crypto3 from "node:crypto";
var PREFIX = "olenc:v1:";
var LETTER_FIELDS = ["salutation", "body", "signoff", "attachments", "signature"];
function getKeys() {
  const keys = /* @__PURE__ */ new Map();
  const raw = process.env.LETTER_ENCRYPTION_KEYS;
  if (!raw) return keys;
  let input = raw.trim().replace(/^LETTER_ENCRYPTION_KEYS\s*=\s*/, "");
  let parsed;
  if (/^[0-9a-f]{64}$/i.test(input)) parsed = { k1: input };
  else {
    try {
      parsed = JSON.parse(input);
    } catch {
      if (input.length < 2 || !(input.startsWith("'") && input.endsWith("'") || input.startsWith('"') && input.endsWith('"'))) throw Error("Invalid encryption keyring");
      parsed = JSON.parse(input.slice(1, -1));
    }
    if (typeof parsed === "string") {
      const inner = parsed.trim();
      parsed = /^[0-9a-f]{64}$/i.test(inner) ? { k1: inner } : JSON.parse(inner);
    }
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw Error("Invalid encryption keyring");
  for (const [id, value] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || typeof value !== "string" || !/^([0-9a-f]{64})$/i.test(value)) throw Error("Invalid encryption key");
    keys.set(id, Buffer.from(value, "hex"));
  }
  return keys;
}
function encryptionConfigurationStatus() {
  if (!process.env.LETTER_ENCRYPTION_KEYS) return "keyring_missing";
  let keys;
  try {
    keys = getKeys();
  } catch {
    return "keyring_invalid";
  }
  if (!keys.size) return "keyring_invalid";
  const active = process.env.LETTER_ENCRYPTION_ACTIVE_KEY;
  if (!active) return "active_key_missing";
  return keys.has(active) ? "ready" : "active_key_unknown";
}
function encryptionReady() {
  const keys = getKeys();
  const active = process.env.LETTER_ENCRYPTION_ACTIVE_KEY;
  if (!keys.size && !active) return false;
  if (!active || !keys.has(active)) throw Error("Active encryption key not configured");
  return true;
}
function encryptionWritesEnabled() {
  if (process.env.LETTER_ENCRYPTION_WRITE_ENABLED !== "1") return false;
  if (!encryptionReady()) throw Error("Encryption writes require a configured keyring");
  return true;
}
function encrypt(k, v, aad) {
  const iv = crypto3.randomBytes(12);
  const c = crypto3.createCipheriv("aes-256-gcm", k, iv);
  c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(v), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}
function decrypt(k, v, aad) {
  const d = crypto3.createDecipheriv("aes-256-gcm", k, Buffer.from(v.iv, "base64"));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(v.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(v.data, "base64")), d.final()]);
}
function isEncrypted(value) {
  return typeof value === "string" && value.startsWith(PREFIX);
}
function sealBytes(value, aad) {
  if (!encryptionReady()) throw Error("Encryption is not configured");
  const kid = process.env.LETTER_ENCRYPTION_ACTIVE_KEY;
  const kek = getKeys().get(kid);
  const dek = crypto3.randomBytes(32);
  try {
    return PREFIX + Buffer.from(JSON.stringify({ kid, w: encrypt(kek, dek, "wrap:" + aad), v: encrypt(dek, value, "data:" + aad) })).toString("base64url");
  } finally {
    dek.fill(0);
  }
}
function openBytes(value, aad) {
  if (!isEncrypted(value)) throw Error("Unsupported encrypted format");
  const { kid, w, v } = JSON.parse(Buffer.from(value.slice(PREFIX.length), "base64url").toString("utf8"));
  const kek = getKeys().get(kid);
  if (!kek) throw Error("Encryption key unavailable");
  const dek = decrypt(kek, w, "wrap:" + aad);
  try {
    return decrypt(dek, v, "data:" + aad);
  } finally {
    dek.fill(0);
  }
}
function isProtectedField(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && isEncrypted(value.olenc);
}
function protectValue(value, aad) {
  if (value === void 0 || value === null || !encryptionWritesEnabled()) return value;
  return { olenc: sealBytes(Buffer.from(JSON.stringify(value)), aad) };
}
function readValue(value, aad) {
  return isProtectedField(value) ? JSON.parse(openBytes(value.olenc, aad).toString("utf8")) : value;
}
function protectLetterFields(id, fields) {
  const out = { ...fields };
  for (const field of LETTER_FIELDS) if (Object.hasOwn(fields, field)) out[field] = protectValue(fields[field], `letter:${id}:${field}`);
  return out;
}
function readLetterFields(doc) {
  const out = { ...doc };
  for (const field of LETTER_FIELDS) if (Object.hasOwn(doc, field)) out[field] = readValue(doc[field], `letter:${doc._id}:${field}`);
  return out;
}
function readDeliveryToken(doc) {
  if (!doc?.rawToken) return void 0;
  return readValue(doc.rawToken, `delivery-token:${doc.letterId}`);
}
function protectDeliveryToken(token, letterId) {
  return protectValue(token, `delivery-token:${letterId}`);
}

// src/lib/mongodb.ts
import { MongoClient, ObjectId, GridFSBucket } from "mongodb";
function isProductionEnvironment() {
  return process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL) || Boolean(process.env.VERCEL_ENV);
}
function getSanitizedMongoUri() {
  const raw = process.env.MONGODB_URI || "";
  let cleaned = raw.trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') || cleaned.startsWith("'") && cleaned.endsWith("'")) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned.replace(/[\r\n\t]/g, "");
}
function getSanitizedHostname(uri) {
  if (!uri) return "none";
  try {
    const afterProtocol = uri.split("://")[1];
    if (!afterProtocol) return "unknown";
    const afterAuth = afterProtocol.includes("@") ? afterProtocol.split("@")[1] : afterProtocol;
    const hostPortion = afterAuth.split("/")[0].split("?")[0];
    return hostPortion || "empty-host";
  } catch {
    return "unparseable-host";
  }
}
function logMongoDiagnostics(uri) {
  const exists = Boolean(process.env.MONGODB_URI && process.env.MONGODB_URI.trim().length > 0);
  const protocol = uri.startsWith("mongodb+srv://") ? "mongodb+srv://" : uri.startsWith("mongodb://") ? "mongodb://" : "invalid/missing";
  const hostname = getSanitizedHostname(uri);
  console.log("[OLD-LETTERS MongoDB Diagnostics]", {
    mongoUriConfigured: exists,
    protocol,
    sanitizedHostname: hostname,
    environment: isProductionEnvironment() ? "production" : "development",
    serverlessPlatform: Boolean(process.env.VERCEL) ? "Vercel Serverless" : "Node Runtime"
  });
}
function validateMongoUri(uri, isProd2) {
  if (!uri || uri.trim().length === 0) {
    const errorMsg = "MONGODB_URI is missing or invalid in the production environment.";
    console.error(`[OLD-LETTERS MongoDB] ${errorMsg} (MONGODB_URI environment variable is empty or undefined)`);
    throw new Error(errorMsg);
  }
  if (!uri.startsWith("mongodb://") && !uri.startsWith("mongodb+srv://")) {
    const errorMsg = "MONGODB_URI is missing or invalid in the production environment.";
    console.error(`[OLD-LETTERS MongoDB] ${errorMsg} (URI must begin with mongodb:// or mongodb+srv://)`);
    throw new Error(errorMsg);
  }
  const hostname = getSanitizedHostname(uri);
  if (hostname.includes("xxxx") || hostname.includes("<") || hostname.includes(">") || hostname === "none" || hostname === "empty-host") {
    const errorMsg = "MONGODB_URI is missing or invalid in the production environment.";
    console.error(`[OLD-LETTERS MongoDB] ${errorMsg} (Detected invalid placeholder hostname: ${hostname})`);
    throw new Error(errorMsg);
  }
  if (isProd2 && (hostname === "localhost" || hostname === "127.0.0.1")) {
    const errorMsg = "MONGODB_URI is missing or invalid in the production environment.";
    console.error(`[OLD-LETTERS MongoDB] ${errorMsg} (Localhost URI detected in production deployment)`);
    throw new Error(errorMsg);
  }
}
try {
  logMongoDiagnostics(getSanitizedMongoUri());
} catch {
}
function isUsingAtlas() {
  return globalThis._mongoClient !== void 0;
}
async function getMongoClient() {
  const uri = getSanitizedMongoUri();
  const isProd2 = isProductionEnvironment();
  if (!globalThis._mongoDiagnosticsLogged) {
    globalThis._mongoDiagnosticsLogged = true;
    logMongoDiagnostics(uri);
  }
  validateMongoUri(uri, isProd2);
  if (globalThis._mongoClient) {
    return globalThis._mongoClient;
  }
  if (!globalThis._mongoClientPromise) {
    const client = new MongoClient(uri, {
      maxPoolSize: 5,
      minPoolSize: 0,
      serverSelectionTimeoutMS: 8e3,
      connectTimeoutMS: 1e4,
      socketTimeoutMS: 45e3,
      retryWrites: true,
      retryReads: true
    });
    globalThis._mongoClientPromise = client.connect().then((connectedClient) => {
      globalThis._mongoClient = connectedClient;
      return connectedClient;
    }).catch((err) => {
      globalThis._mongoClientPromise = void 0;
      globalThis._mongoClient = void 0;
      throw err;
    });
  }
  try {
    const client = await globalThis._mongoClientPromise;
    return client;
  } catch (err) {
    globalThis._mongoClientPromise = void 0;
    globalThis._mongoClient = void 0;
    const errMsg = err?.message || String(err);
    console.error("[OLD-LETTERS MongoDB] Atlas connection error:", errMsg);
    if (errMsg.includes("ENOTFOUND") || errMsg.includes("querySrv") || errMsg.includes("ETIMEDOUT") || errMsg.includes("Server selection timed out")) {
      throw new Error(
        `MongoDB Atlas connection unavailable: ${errMsg}. Please verify that MONGODB_URI contains a valid cluster hostname and MongoDB Atlas Network Access allowlist permits connections (0.0.0.0/0 for Vercel serverless).`
      );
    }
    throw err;
  }
}
var securityIndexSetup;
async function getDb(dbName) {
  const client = await getMongoClient();
  const db = client.db(dbName || process.env.MONGODB_DB_NAME || "oldletters");
  if (isProduction() && !dbName && !securityIndexSetup) {
    securityIndexSetup = Promise.all([
      db.collection("userSessions").createIndex({ sid: 1 }, { unique: true }),
      db.collection("userSessions").createIndex({ userId: 1 }),
      db.collection("userSessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection("otpChallenges").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection("authChallenges").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection("passkeys").createIndex({ userId: 1 }),
      db.collection("rateLimitsV2").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.collection("letters").createIndex({ arrivalDispatchPending: 1, arrivalDispatchExpiresAt: 1 })
    ]).then(() => void 0).catch(() => {
      console.warn("[OLD-LETTERS] Security index setup failed; check database privileges.");
      securityIndexSetup = void 0;
    });
  }
  if (securityIndexSetup) await securityIndexSetup;
  return db;
}
async function getGridFSBucket(bucketName = "letterMedia") {
  const db = await getDb();
  return new GridFSBucket(db, { bucketName });
}
async function uploadGridFSBuffer(bucketName, filename, buffer, metadata = {}) {
  const bucket = await getGridFSBucket(bucketName);
  const encrypted = encryptionWritesEnabled();
  const payload = encrypted ? Buffer.from(sealBytes(buffer, `gridfs:${bucketName}:${filename}`), "utf8") : buffer;
  return new Promise((resolve, reject) => {
    const uploadStream = bucket.openUploadStream(filename, { metadata: { ...metadata, encrypted } });
    const fileId = uploadStream.id;
    uploadStream.on("error", reject);
    uploadStream.on("finish", () => resolve({ fileId, filename }));
    uploadStream.end(payload);
  });
}
async function downloadGridFSBuffer(bucketName, fileId) {
  const bucket = await getGridFSBucket(bucketName);
  try {
    const id = ObjectId.isValid(fileId.toString()) ? new ObjectId(fileId.toString()) : fileId;
    const db = await getDb();
    const file = await db.collection(bucketName + ".files").findOne({ _id: id });
    if (!file) return null;
    const downloadStream = bucket.openDownloadStream(id);
    const chunks = [];
    return new Promise((resolve, reject) => {
      downloadStream.on("data", (c) => chunks.push(Buffer.from(c)));
      downloadStream.on("end", () => {
        try {
          const raw = Buffer.concat(chunks);
          const buffer = file.metadata?.encrypted ? openBytes(raw.toString("utf8"), `gridfs:${bucketName}:${file.filename}`) : raw;
          resolve({ buffer, filename: file.filename, contentType: file.metadata?.mimeType });
        } catch (err) {
          reject(err);
        }
      });
      downloadStream.on("error", (err) => {
        if (err.message?.includes("FileNotFound") || err.code === "ENOENT") {
          resolve(null);
        } else {
          reject(err);
        }
      });
    });
  } catch {
    return null;
  }
}
async function deleteGridFSFile(bucketName, fileId) {
  const bucket = await getGridFSBucket(bucketName);
  try {
    const id = ObjectId.isValid(fileId.toString()) ? new ObjectId(fileId.toString()) : fileId;
    await bucket.delete(id);
    return true;
  } catch {
    return false;
  }
}
async function setupDatabaseIndexes() {
  try {
    const db = await getDb();
    await db.collection("authChallenges").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db.collection("passkeys").createIndex({ userId: 1 });
    const letters = db.collection("letters");
    await letters.createIndex({ senderId: 1 });
    await letters.createIndex({ status: 1 });
    await letters.createIndex({ deliveryDate: 1 });
    await letters.createIndex({ trackingCode: 1 }, { unique: true, sparse: true });
    const letterRecipients = db.collection("letterRecipients");
    await letterRecipients.createIndex({ letterId: 1 });
    await letterRecipients.createIndex({ email: 1 });
    const deliveryTokens = db.collection("deliveryTokens");
    await deliveryTokens.createIndex({ tokenHash: 1 }, { unique: true, sparse: true });
    await deliveryTokens.createIndex({ expiresAt: 1 });
    await db.collection("userSessions").createIndex({ sid: 1 }, { unique: true });
    await db.collection("userSessions").createIndex({ userId: 1 });
    await db.collection("userSessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db.collection("otpChallenges").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    const otpCodes = db.collection("otpCodes");
    await otpCodes.createIndex({ email: 1 });
    await otpCodes.createIndex({ expiresAt: 1 });
    const payments = db.collection("payments");
    await payments.createIndex({ status: 1 });
    await payments.createIndex({ userId: 1 });
    await payments.createIndex({ letterId: 1 });
    await payments.createIndex({ upiReference: 1 }, { unique: true, sparse: true });
    await payments.createIndex({ utr: 1 }, { unique: true, sparse: true });
    await db.collection("rateLimitsV2").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    const rateLimits = db.collection("rateLimits");
    await rateLimits.createIndex({ key: 1 }, { unique: true });
    await rateLimits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    const deliveryEvents = db.collection("deliveryEvents");
    await deliveryEvents.createIndex({ letterId: 1 });
    await deliveryEvents.createIndex({ letterId: 1, eventType: 1 }, { unique: true, sparse: true });
    const users = db.collection("users");
    await users.createIndex({ email: 1 }, { unique: true });
    await users.createIndex({ googleId: 1 }, { unique: true, sparse: true });
    const adminUsers = db.collection("adminUsers");
    await adminUsers.createIndex({ email: 1 }, { unique: true, sparse: true });
    const letterTemplates = db.collection("letterTemplates");
    await letterTemplates.createIndex({ slug: 1 }, { unique: true, sparse: true });
    const subscribers = db.collection("subscribers");
    await subscribers.createIndex({ email: 1 }, { unique: true });
    await subscribers.createIndex({ unsubscribeToken: 1 }, { unique: true, sparse: true });
    await subscribers.createIndex({ status: 1 });
    console.log("[OLD-LETTERS MongoDB] Collections & Indexes established.");
  } catch (err) {
    console.warn("[OLD-LETTERS MongoDB] Index setup notice:", err);
  }
}
var inMemoryRateLimits = /* @__PURE__ */ new Map();
async function consumeDistributedRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const resetDate = new Date(windowStart + windowMs);
  const bucketResetSeconds = Math.max(1, Math.ceil((resetDate.getTime() - now) / 1e3));
  try {
    const db = await getDb();
    const id = keyedDigest("rate-limit", key + ":" + windowStart);
    const doc = await db.collection("rateLimitsV2").findOneAndUpdate({ _id: id }, { $inc: { count: 1 }, $setOnInsert: { expiresAt: resetDate } }, { upsert: true, returnDocument: "after" });
    if (doc) {
      const count = doc.count;
      return { allowed: count <= limit, limit, remaining: Math.max(0, limit - count), resetSeconds: bucketResetSeconds, retryAfterSeconds: count > limit ? bucketResetSeconds : 0 };
    }
  } catch {
  }
  if (isProduction()) return { allowed: false, limit, remaining: 0, resetSeconds: bucketResetSeconds, retryAfterSeconds: bucketResetSeconds };
  const rec = inMemoryRateLimits.get(key);
  if (!rec || rec.expiresAt < now) {
    inMemoryRateLimits.set(key, { count: 1, expiresAt: now + windowMs, firstSeen: now });
    return {
      allowed: true,
      limit,
      remaining: limit - 1,
      resetSeconds: Math.ceil(windowMs / 1e3),
      retryAfterSeconds: 0
    };
  }
  rec.count += 1;
  const remaining = Math.max(0, limit - rec.count);
  const resetSeconds = Math.max(1, Math.ceil((rec.expiresAt - now) / 1e3));
  const allowed = rec.count <= limit;
  return {
    allowed,
    limit,
    remaining,
    resetSeconds,
    retryAfterSeconds: allowed ? 0 : resetSeconds
  };
}

// scripts/seed.ts
import dotenv from "dotenv";

// src/data/mockData.ts
var TEMPLATES = [
  {
    id: "ivory-classic",
    name: "Ivory Classic",
    category: "CLASSIC",
    suitableCategories: ["PERSONAL", "EMOTIONAL", "CELEBRATION"],
    description: "Warm ivory laid paper with delicate double-line antique border, traditional epistolary serif typography, and rich charcoal-sepia ink.",
    tagline: "The timeless dignity of handwritten correspondence",
    // Contrast-safe theme tokens
    paperBackground: "#FAF6EE",
    paperForeground: "#3A2520",
    paperMuted: "#7A655C",
    paperAccent: "#5C1D24",
    paperBorder: "#CBBDA5",
    paperColor: "#FAF6EE",
    paperBg: "bg-[#FAF6EE]",
    inkColor: "#3A2520",
    textColor: "text-[#3A2520]",
    fontFamily: "serif",
    borderStyle: "antique-double",
    borderColor: "#CBBDA5",
    backgroundTexture: "rag-paper",
    paperWeight: "280 gsm Italian Laid Cotton Rag",
    textureDescription: "Artisanal laid ribbing, deckled natural edge, warm ivory cast with mineral pigment absorption",
    reverseSideDetails: {
      title: "Watermarked Mill Guarantee",
      description: "Handcrafted on slow-turning cylinder moulds. Contains 100% long-staple cotton fibers.",
      markings: "CORRESPONDENCE BUREAU \xB7 ARCHIVAL PAPERS \xB7 WATERMARK EST. 1926"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "CORRESPONDENCE BUREAU \xB7 ARCHIVAL LAID",
      watermark: "OLD-LETTERS EST. 2026"
    },
    envelopeStyle: {
      bgColor: "#ece5d8",
      flapColor: "#ded4c3",
      liningPattern: "parchment-cream",
      borderAccent: "#cbbda5"
    },
    waxSealStyle: {
      color: "#5c1d24",
      emblem: "\u2712",
      name: "Burgundy Quill Seal"
    },
    postalMarks: {
      postmarkText: "CENTRAL POSTAL ARCHIVE",
      cachetCity: "Central Bureau",
      docketNumber: "EP-1892",
      stampName: "Archival Quill 25",
      stampIllustration: "\u{1F981}",
      cancellationDate: "12 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nI wanted to tell you something I rarely say properly: how much I value your presence in my life.\n\nSome thoughts are too quiet for telephone calls, and too sacred for instant messages. I wanted you to hold these words in your hands, knowing they were written with stillness and patient care.",
    sampleSignoff: "With affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "midnight-archive",
    name: "Midnight Archive",
    category: "SPECIAL",
    suitableCategories: ["ROMANTIC", "SPECIAL", "EMOTIONAL"],
    description: "Deep twilight navy paper inscripted in warm starlight cream calligraphy, framed by fine metallic gold filigree and celestial constellations. (High-contrast, highly legible).",
    tagline: "Written in the velvet silence when the whole city sleeps",
    // Contrast-safe theme tokens: Light text on dark navy
    paperBackground: "#111B24",
    paperForeground: "#F7F0E5",
    paperMuted: "#C5BAA9",
    paperAccent: "#BFA270",
    paperBorder: "#2E3F50",
    paperColor: "#111B24",
    paperBg: "bg-[#111B24]",
    inkColor: "#F7F0E5",
    textColor: "text-[#F7F0E5]",
    fontFamily: "serif",
    borderStyle: "midnight-gold",
    borderColor: "#BFA270",
    backgroundTexture: "night-sky",
    paperWeight: "300 gsm Deep Twilight Starlight Laid Board",
    textureDescription: "Matte midnight navy paper with metallic gold filigree borders and starlight celestial coordinates",
    reverseSideDetails: {
      title: "Celestial Meridian Chart",
      description: "Celestial night sky chart at 02:00 AM, mapping Orion, Ursa Major, and the celestial meridian.",
      markings: "NOCTURNE OBSERVATORY \xB7 02:00 APPOINTMENT \xB7 LAT 17.3850 N"
    },
    decorations: {
      headerMark: "NOCTURNE CORRESPONDENCE \xB7 02:00 APPOINTMENT",
      watermark: "constellation-deccan",
      cornerFlourish: true
    },
    envelopeStyle: {
      bgColor: "#162232",
      flapColor: "#111b27",
      liningPattern: "gold-foil-starlight",
      borderAccent: "#c9a84e"
    },
    waxSealStyle: {
      color: "#c9a84e",
      emblem: "\u263E",
      name: "Celestial Gold Crescent Seal"
    },
    postalMarks: {
      postmarkText: "MIDNIGHT OBSERVATORY DISPATCH",
      cachetCity: "Observatory Chamber",
      docketNumber: "NC-0214",
      stampName: "Crescent Moon 50p",
      stampIllustration: "\u{1F319}",
      cancellationDate: "14 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "The distant lanterns have finally blinked out one by one into the velvet silence.\n\nMidnight has a way of stripping away every pretence. I am writing to you because in the quietest silence of the day, your voice is still the one I hear most clearly.\n\nUnder this canopy of stars, take this letter as my promise to remain beside you through every season.",
    sampleSignoff: "Under the same stars,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "02:14 AM \xB7 14 October 2026"
  },
  {
    id: "antique-vellum",
    name: "Antique Vellum",
    category: "SPECIAL",
    suitableCategories: ["ROMANTIC", "CELEBRATION", "SPECIAL"],
    description: "Aged parchment sheet with rich walnut-brown ink, deckled visual edges, and ceremonial heraldic brass detailing.",
    tagline: "Old-world archival parchment with timeless warmth",
    // Contrast-safe theme tokens
    paperBackground: "#E8D8BD",
    paperForeground: "#4A3528",
    paperMuted: "#6E5443",
    paperAccent: "#76533A",
    paperBorder: "#C4AF91",
    paperColor: "#E8D8BD",
    paperBg: "bg-[#E8D8BD]",
    inkColor: "#4A3528",
    textColor: "text-[#4A3528]",
    fontFamily: "editorial",
    borderStyle: "vellum-layered",
    borderColor: "#C4AF91",
    backgroundTexture: "aged-parchment",
    paperWeight: "260 gsm Antique Deckled Vellum Sheet",
    textureDescription: "Warm parchment with subtle fiber grain, warm deckled borders, and high ink adhesion",
    reverseSideDetails: {
      title: "Chancery Archival Bond",
      description: "Deckle-edge rag foundation sheet, fastened with hand-pleated grosgrain silk ribbon.",
      markings: "CHANCERY CEREMONIAL REGISTER \xB7 PROTOCOL SPECIFICATION 882"
    },
    decorations: {
      headerMark: "TRANSLUCENT VELLUM \xB7 CEREMONIAL EDITION",
      liningDetail: "silk-ribbon-sash"
    },
    envelopeStyle: {
      bgColor: "#e2d3b6",
      flapColor: "#d4c2a3",
      liningPattern: "frosted-vellum-jacket",
      borderAccent: "#76533a"
    },
    waxSealStyle: {
      color: "#d49b38",
      emblem: "\u269C",
      name: "Honey Amber Heraldic Seal"
    },
    postalMarks: {
      postmarkText: "CEREMONIAL CHANCERY REGISTRY",
      cachetCity: "Honorary Bureau",
      docketNumber: "VL-882",
      stampName: "Heraldic Fleur-de-lis 1R",
      stampIllustration: "\u269C",
      cancellationDate: "25 OCT 2026"
    },
    sampleSalutation: "Respected Recipient,",
    sampleBody: "A milestone such as yours comes once in a generation.\n\nWatching you build your life work with quiet dignity has been an inspiration to all of us. Please accept this formal testament of our highest esteem and pride.\n\nMay this document preserve our gratitude for your guidance through the years.",
    sampleSignoff: "With enduring respect,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "25 October 2026"
  },
  {
    id: "blush-pressed-rose",
    name: "Blush Pressed Rose",
    category: "ROMANTIC",
    suitableCategories: ["ROMANTIC"],
    description: "Soft warm blush/rose paper inscripted in deep burgundy wine ink, featuring crimson filigree corner accents and rose botanical details.",
    tagline: "Sophisticated romantic warmth, never childish",
    // Contrast-safe theme tokens
    paperBackground: "#F3DDD9",
    paperForeground: "#54242A",
    paperMuted: "#7E4B53",
    paperAccent: "#8A4650",
    paperBorder: "#D8B4B8",
    paperColor: "#F3DDD9",
    paperBg: "bg-[#F3DDD9]",
    inkColor: "#54242A",
    textColor: "text-[#54242A]",
    fontFamily: "editorial",
    borderStyle: "crimson-filigree",
    borderColor: "#D8B4B8",
    backgroundTexture: "rag-paper",
    paperWeight: "320 gsm French Velour Blush Parchment",
    textureDescription: "Velvety blush-ivory touch, bleed-resistant for deep carmine inks, subtle blind-debossed florets",
    reverseSideDetails: {
      title: "Devotion Watermark Imprint",
      description: "Blind embossed floret pattern and watermarked Latin maxim on heavy velour paper.",
      markings: "AMOR VINCIT OMNIA \xB7 OLD-LETTERS PRIVATE REGISTER"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "CONFIDENTIAL EPISTLE \xB7 AMOR SINCERUS",
      watermark: "\u2766"
    },
    envelopeStyle: {
      bgColor: "#ebd0ca",
      flapColor: "#ddbfb9",
      liningPattern: "deep-crimson-velvet",
      borderAccent: "#54242a"
    },
    waxSealStyle: {
      color: "#781d26",
      emblem: "\u2766",
      name: "Royal Carmine Seal"
    },
    postalMarks: {
      postmarkText: "PRIVATE HEARTS DESPATCH",
      cachetCity: "Central Bureau",
      docketNumber: "LL-0921",
      stampName: "Crimson Dove 20p",
      stampIllustration: "\u{1F54A}",
      cancellationDate: "04 DEC 2026"
    },
    sampleSalutation: "My Beloved Recipient,",
    sampleBody: "In a world that hurries through every feeling, I wanted to build a sanctuary for ours.\n\nEvery time my train pulls into Secunderabad station, my eyes search for you in the crowd. Time has only deepened what I first saw in your eyes.\n\nI fold this letter with the certainty that whatever comes next, we face it together.",
    sampleSignoff: "Yours, always and wholly,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "04 December 2026"
  },
  {
    id: "love-letter",
    name: "Love Letter",
    category: "ROMANTIC",
    suitableCategories: ["ROMANTIC", "EMOTIONAL"],
    description: "Warm ivory blush paper framed with delicate crimson filigree corners and deep romantic burgundy ink. Built for words of devotion.",
    tagline: "Devotion inscribed in crimson filigree",
    paperBackground: "#FCF6F0",
    paperForeground: "#4A151B",
    paperMuted: "#804E55",
    paperAccent: "#8B2635",
    paperBorder: "#E8C8CE",
    paperColor: "#FCF6F0",
    paperBg: "bg-[#FCF6F0]",
    inkColor: "#4A151B",
    textColor: "text-[#4A151B]",
    fontFamily: "editorial",
    borderStyle: "crimson-filigree",
    borderColor: "#E8C8CE",
    backgroundTexture: "rag-paper",
    paperWeight: "270 gsm Soft Cream Epistolary Rag",
    textureDescription: "Velvety smooth cotton finish with crimson deckled edges and embossed romantic heart watermark",
    reverseSideDetails: {
      title: "Devotional Paper Guarantee",
      description: "Specially milled for intimate correspondence. Impervious to time, treasured through generations.",
      markings: "CONFIDENTIAL CORRESPONDENCE \xB7 DEVOTIONAL SERIES \xB7 SEALED"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "DEVOTIONAL EPISTLE \xB7 PRIVATE",
      watermark: "AMOR VINCIT"
    },
    envelopeStyle: {
      bgColor: "#f4e6e8",
      flapColor: "#edd0d4",
      liningPattern: "damask-crimson",
      borderAccent: "#8b2635"
    },
    waxSealStyle: {
      color: "#8b2635",
      emblem: "\u2665",
      name: "Scarlet Heart Seal"
    },
    postalMarks: {
      postmarkText: "EXPRESS COURIER OF THE HEART",
      cachetCity: "Secret Despatch",
      docketNumber: "AMOR-1402",
      stampName: "Two Doves 30p",
      stampIllustration: "\u{1F54A}",
      cancellationDate: "HEARTFELT"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nI wanted to tell you something I rarely say properly: how much I value your presence in my life.\n\nThere are feelings that defy casual conversation, emotions that only reveal themselves when given the quiet grace of a handwritten page. You have my heart, now and always.",
    sampleSignoff: "With affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "apology",
    name: "Apology",
    category: "EMOTIONAL",
    suitableCategories: ["EMOTIONAL", "PERSONAL"],
    description: "Quiet, unadorned mist paper with deep graphite ink, generous restful margins, and sincere typographic restraint.",
    tagline: "Quiet sincerity and honest humility",
    paperBackground: "#F4F3EF",
    paperForeground: "#2B3338",
    paperMuted: "#5F6B70",
    paperAccent: "#4F6367",
    paperBorder: "#D3D6CE",
    paperColor: "#F4F3EF",
    paperBg: "bg-[#F4F3EF]",
    inkColor: "#2B3338",
    textColor: "text-[#2B3338]",
    fontFamily: "serif",
    borderStyle: "apology-minimal",
    borderColor: "#D3D6CE",
    backgroundTexture: "linen",
    paperWeight: "260 gsm Contemplative Stone Laid Cotton",
    textureDescription: "Subdued matte surface, fine horizontal ribbing, restful neutral tone allowing honesty to speak without distraction",
    reverseSideDetails: {
      title: "Restorative Correspondence",
      description: "Milled with quiet simplicity. Crafted for reconciliation, reflection, and amends.",
      markings: "OLD-LETTERS CORRESPONDENCE \xB7 SINCERITY SERIES"
    },
    decorations: {
      cornerFlourish: false,
      headerMark: "SINCERE CORRESPONDENCE",
      watermark: "PAX"
    },
    envelopeStyle: {
      bgColor: "#e6e5e0",
      flapColor: "#dad8d1",
      liningPattern: "plain-linen",
      borderAccent: "#4f6367"
    },
    waxSealStyle: {
      color: "#4f6367",
      emblem: "\u{1F33F}",
      name: "Olive Branch Slate Seal"
    },
    postalMarks: {
      postmarkText: "PEACEFUL HARBOR DESPATCH",
      cachetCity: "Sincere Bureau",
      docketNumber: "AMEND-049",
      stampName: "Peace Crane 15p",
      stampIllustration: "\u{1F54A}",
      cancellationDate: "12 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nI wanted to tell you something I rarely say properly: how much I value your presence in my life, and how deeply I regret the moments when I failed to show it.\n\nPlease know that this letter comes from an honest heart, with the hope that we can mend whatever silence has grown between us.",
    sampleSignoff: "With sincerity and affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "thank-you",
    name: "Thank You",
    category: "PERSONAL",
    suitableCategories: ["PERSONAL", "CELEBRATION", "EMOTIONAL"],
    description: "Warm champagne linen paper with deep forest olive ink, delicate burnished gold foliage accents, and timeless gratitude flourishes.",
    tagline: "Warm champagne linen and golden gratitude",
    paperBackground: "#F9F7EE",
    paperForeground: "#2E3626",
    paperMuted: "#5A654F",
    paperAccent: "#B8860B",
    paperBorder: "#D9D1B8",
    paperColor: "#F9F7EE",
    paperBg: "bg-[#F9F7EE]",
    inkColor: "#2E3626",
    textColor: "text-[#2E3626]",
    fontFamily: "serif",
    borderStyle: "thankyou-foliage",
    borderColor: "#D9D1B8",
    backgroundTexture: "linen",
    paperWeight: "280 gsm Champagne Linen Finish Paper",
    textureDescription: "Crisp woven linen grid, warm golden luster, radiant paper margins embossed with delicate gratitude laurel sprigs",
    reverseSideDetails: {
      title: "Honorary Gratitude Paper",
      description: "Loom-woven flax and cotton pulp. Reflects natural warm sunlight.",
      markings: "GRATIA \xB7 CORRESPONDENCE GUILD \xB7 SUN-BLEACHED FLAX"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "EXPRESSION OF GRATITUDE \xB7 ACCORD",
      watermark: "GRATITUDO"
    },
    envelopeStyle: {
      bgColor: "#ede8d5",
      flapColor: "#ded8c0",
      liningPattern: "golden-laurel",
      borderAccent: "#b8860b"
    },
    waxSealStyle: {
      color: "#b8860b",
      emblem: "\u{1F33E}",
      name: "Golden Wheat Sheaf Seal"
    },
    postalMarks: {
      postmarkText: "HONORARY POSTAL REGISTRY",
      cachetCity: "Gratitude Chamber",
      docketNumber: "THANKS-88",
      stampName: "Golden Bough 25p",
      stampIllustration: "\u{1F33F}",
      cancellationDate: "12 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nI wanted to tell you something I rarely say properly: how much I value your presence in my life, and how grateful I am for every kindness you have shown me.\n\nYour generosity has made a quiet, lasting difference in my days. Thank you for being such an extraordinary friend.",
    sampleSignoff: "With deepest gratitude and affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "birthday",
    name: "Birthday",
    category: "CELEBRATION",
    suitableCategories: ["CELEBRATION", "PERSONAL"],
    description: "Warm celebratory vanilla vellum with rich espresso ink, subtle geometric garland borders, and joyful vintage serif typography.",
    tagline: "Festive vanilla vellum and celebratory warmth",
    paperBackground: "#FBF6EA",
    paperForeground: "#2B231D",
    paperMuted: "#735E4E",
    paperAccent: "#C27D38",
    paperBorder: "#DECBA4",
    paperColor: "#FBF6EA",
    paperBg: "bg-[#FBF6EA]",
    inkColor: "#2B231D",
    textColor: "text-[#2B231D]",
    fontFamily: "serif",
    borderStyle: "birthday-garland",
    borderColor: "#DECBA4",
    backgroundTexture: "rag-paper",
    paperWeight: "290 gsm Festive Vanilla Rag Vellum",
    textureDescription: "Warm custard ivory paper, slight speckled vanilla fibers, amber geometric festive border with vintage serif warmth",
    reverseSideDetails: {
      title: "Celebratory Jubilee Registry",
      description: "Specially pressed for milestone anniversaries and annual celebrations.",
      markings: "JUBILEE DIVISION \xB7 MILESTONE ARCHIVES \xB7 FESTIVE SEAL"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "ANNUAL MILESTONE \xB7 CELEBRATION",
      watermark: "JUBILEE"
    },
    envelopeStyle: {
      bgColor: "#efe3cc",
      flapColor: "#e2d3b5",
      liningPattern: "confetti-geometric",
      borderAccent: "#c27d38"
    },
    waxSealStyle: {
      color: "#c27d38",
      emblem: "\u2600\uFE0F",
      name: "Sunburst Bronze Seal"
    },
    postalMarks: {
      postmarkText: "JUBILEE CELEBRATION POST",
      cachetCity: "Festive Bureau",
      docketNumber: "BDAY-365",
      stampName: "Solar Flare 40p",
      stampIllustration: "\u{1F382}",
      cancellationDate: "ANNIVERSARY POST"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nOn this wonderful day, I wanted to tell you how much I value your presence in my life, and celebrate everything that makes you who you are.\n\nMay the coming year bring you peace, deep joy, unexpected wonder, and good health. Wishing you the happiest of birthdays.",
    sampleSignoff: "With celebration and affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "congratulations",
    name: "Congratulations",
    category: "CELEBRATION",
    suitableCategories: ["CELEBRATION", "PERSONAL", "SPECIAL"],
    description: "Crisp heavyweight cotton paper with regal deep navy ink, gilded laurel wreath watermark, and formal triumphant double border.",
    tagline: "Formal triumph framed in navy and gilded laurels",
    paperBackground: "#F8F9FA",
    paperForeground: "#1C2B36",
    paperMuted: "#526372",
    paperAccent: "#C5A059",
    paperBorder: "#D1D5DB",
    paperColor: "#F8F9FA",
    paperBg: "bg-[#F8F9FA]",
    inkColor: "#1C2B36",
    textColor: "text-[#1C2B36]",
    fontFamily: "display",
    borderStyle: "congratulations-laurel",
    borderColor: "#D1D5DB",
    backgroundTexture: "cotton-wove",
    paperWeight: "310 gsm Cold-Press Archival Cotton",
    textureDescription: "Substantial archival cotton board with crisp edges, deep royal navy letterpress, and embossed golden laurel medal",
    reverseSideDetails: {
      title: "Triumphant Commendation Seal",
      description: "Certified museum-grade cold-press cotton board. Built to honor monumental milestones.",
      markings: "HONORARY GUILD \xB7 COMMENDATION REGISTER \xB7 GRADE 1"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "FORMAL COMMENDATION \xB7 TRIUMPH",
      watermark: "VICTORIA"
    },
    envelopeStyle: {
      bgColor: "#e9ecef",
      flapColor: "#dee2e6",
      liningPattern: "regal-damask",
      borderAccent: "#c5a059"
    },
    waxSealStyle: {
      color: "#c5a059",
      emblem: "\u{1F451}",
      name: "Sovereign Gold Crown Seal"
    },
    postalMarks: {
      postmarkText: "OFFICIAL COMMENDATION DESPATCH",
      cachetCity: "Chancery Bureau",
      docketNumber: "TRIUMPH-100",
      stampName: "Imperial Laurel 50p",
      stampIllustration: "\u{1F3C6}",
      cancellationDate: "12 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nI wanted to celebrate this tremendous achievement with you and tell you how proud I am of all the quiet dedication that led to this moment.\n\nYou have earned this triumph through patience, resilience, and sheer resolve. Please accept my warmest and most admiring congratulations.",
    sampleSignoff: "With boundless pride and affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "encouragement",
    name: "Encouragement",
    category: "EMOTIONAL",
    suitableCategories: ["EMOTIONAL", "PERSONAL"],
    description: "Soothing morning sage paper with deep evergreen pine ink, uplifting botanical sprig motifs, and reassuring steady margins.",
    tagline: "Morning sage and steadfast reassurance",
    paperBackground: "#F3F7F4",
    paperForeground: "#1F382B",
    paperMuted: "#476654",
    paperAccent: "#4D7C5D",
    paperBorder: "#C8D7CB",
    paperColor: "#F3F7F4",
    paperBg: "bg-[#F3F7F4]",
    inkColor: "#1F382B",
    textColor: "text-[#1F382B]",
    fontFamily: "serif",
    borderStyle: "encouragement-botanical",
    borderColor: "#C8D7CB",
    backgroundTexture: "rag-paper",
    paperWeight: "270 gsm Morning Sage Laid Vellum",
    textureDescription: "Calming sage undertones, soft velvet rag feel, uplifting botanical sprigs pressed along left margin",
    reverseSideDetails: {
      title: "Steadfast Sanctuary Guarantee",
      description: "Crafted to bring solace and renewal. Natural vegetable dyes and chlorine-free fibers.",
      markings: "OLD-LETTERS CORRESPONDENCE \xB7 RESILIENCE ARCHIVE"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "STEADFAST CORRESPONDENCE \xB7 HOPE",
      watermark: "SPES"
    },
    envelopeStyle: {
      bgColor: "#e3ebe5",
      flapColor: "#d3ded5",
      liningPattern: "pine-sprigs",
      borderAccent: "#4d7c5d"
    },
    waxSealStyle: {
      color: "#4d7c5d",
      emblem: "\u{1F332}",
      name: "Cedar Green Wax Seal"
    },
    postalMarks: {
      postmarkText: "HAVEN POSTAL DIVISION",
      cachetCity: "Solace Bureau",
      docketNumber: "COURAGE-77",
      stampName: "Evergreen Pine 20p",
      stampIllustration: "\u{1F33F}",
      cancellationDate: "12 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nI know that recent days have asked a great deal of your spirit. I wanted to remind you of the strength you carry, and how deeply I believe in your path forward.\n\nTake this moment one breath at a time. Whatever storms arrive, they will pass, and you will emerge stronger than before.",
    sampleSignoff: "Standing beside you with affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "goodbye",
    name: "Goodbye",
    category: "EMOTIONAL",
    suitableCategories: ["EMOTIONAL", "PERSONAL"],
    description: "Twilight fog paper with poignant charcoal sepia ink, soft deckled borders, and gentle, lingering epistolary cadence.",
    tagline: "Twilight fog and gentle departures",
    paperBackground: "#EFECE6",
    paperForeground: "#2D2926",
    paperMuted: "#685F57",
    paperAccent: "#6B5B52",
    paperBorder: "#CCC5B9",
    paperColor: "#EFECE6",
    paperBg: "bg-[#EFECE6]",
    inkColor: "#2D2926",
    textColor: "text-[#2D2926]",
    fontFamily: "editorial",
    borderStyle: "goodbye-deckled",
    borderColor: "#CCC5B9",
    backgroundTexture: "deckle-cream",
    paperWeight: "260 gsm Twilight Fog Laid Paper",
    textureDescription: "Soft atmospheric grey-beige tone, feather-deckled edges, tender wistful margins that hold space for parting words",
    reverseSideDetails: {
      title: "Enduring Memory Inscription",
      description: "Acid-free cotton rag ensuring that farewell words remain intact for decades to come.",
      markings: "FAREWELL EPITAPH \xB7 MEMORY REPOSITORY \xB7 PERPETUAL"
    },
    decorations: {
      cornerFlourish: false,
      headerMark: "PARTING EPISTLE \xB7 REMEMBRANCE",
      watermark: "VALE"
    },
    envelopeStyle: {
      bgColor: "#ded9cf",
      flapColor: "#cfc9bd",
      liningPattern: "twilight-mist",
      borderAccent: "#6b5b52"
    },
    waxSealStyle: {
      color: "#6b5b52",
      emblem: "\u2693",
      name: "Smoked Pearl Anchor Seal"
    },
    postalMarks: {
      postmarkText: "LAST HARBOR EMBARKATION",
      cachetCity: "Departures G.P.O.",
      docketNumber: "FAREWELL-19",
      stampName: "Lighthouse 25p",
      stampIllustration: "\u{1F3EE}",
      cancellationDate: "DEPARTURE POST"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nAs our paths divide and new chapters call, I wanted to write down what your presence has meant to me before distance settles in.\n\nThough miles and time will separate our daily lives, the gratitude and affection I carry for you will never fade. Safe travels, wherever tomorrow leads.",
    sampleSignoff: "With fondest farewell and affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "custom-letter",
    name: "Custom Letter",
    category: "CLASSIC",
    suitableCategories: ["PERSONAL", "SPECIAL", "ROMANTIC", "EMOTIONAL", "CELEBRATION"],
    description: "Pure artisanal cold-press paper with rich fountain pen ink, versatile minimal deckled border, and bespoke wax insignia.",
    tagline: "Your words, your tempo, your unconstrained voice",
    paperBackground: "#FAF8F3",
    paperForeground: "#222222",
    paperMuted: "#555555",
    paperAccent: "#6366F1",
    paperBorder: "#D9D4CB",
    paperColor: "#FAF8F3",
    paperBg: "bg-[#FAF8F3]",
    inkColor: "#222222",
    textColor: "text-[#222222]",
    fontFamily: "serif",
    borderStyle: "custom-bespoke",
    borderColor: "#D9D4CB",
    backgroundTexture: "rag-paper",
    paperWeight: "280 gsm Pure Bespoke Cold-Press Rag",
    textureDescription: "Clean artisanal cold-press surface, minimal deckled edge, adaptable for any personal message or epistolary style",
    reverseSideDetails: {
      title: "Bespoke Atelier Mill Guarantee",
      description: "Milled without artificial brighteners. Pure long-fiber cotton for lifelong conservation.",
      markings: "ATELIER BESPOKE \xB7 HAND-FINISHED \xB7 MASTER APPRENTICE SEAL"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "BESPOKE CORRESPONDENCE \xB7 UNBOUND",
      watermark: "BESPOKE 2026"
    },
    envelopeStyle: {
      bgColor: "#ede9e1",
      flapColor: "#dfd9cf",
      liningPattern: "minimal-grid",
      borderAccent: "#6366f1"
    },
    waxSealStyle: {
      color: "#4f46e5",
      emblem: "\u{1F58B}",
      name: "Indigo Atelier Seal"
    },
    postalMarks: {
      postmarkText: "CENTRAL ATELIER DESPATCH",
      cachetCity: "Bespoke Bureau",
      docketNumber: "ATELIER-01",
      stampName: "Fountain Nib 25p",
      stampIllustration: "\u2712",
      cancellationDate: "12 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "I am writing this on the balcony as the evening cools down over the city.\n\nI wanted to tell you something I rarely say properly: how much I value your presence in my life.\n\nSome thoughts are too quiet for telephone calls, and too sacred for instant messages. I wanted you to hold these words in your hands, knowing they were written with stillness and patient care.",
    sampleSignoff: "With affection,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "12 October 2026"
  },
  {
    id: "air-mail",
    name: "Air Mail",
    category: "VINTAGE",
    suitableCategories: ["PERSONAL", "ROMANTIC", "CELEBRATION"],
    description: 'Crisp international courier paper framed with alternating red and blue chevron borders, authentic "PAR AVION" postal cachets, and postmark cancellation stamps.',
    tagline: "Cross-continental transit across oceans and borders",
    // Contrast-safe theme tokens
    paperBackground: "#FBFBFA",
    paperForeground: "#18283E",
    paperMuted: "#4D627E",
    paperAccent: "#2563EB",
    paperBorder: "#2563EB",
    paperColor: "#FBFBFA",
    paperBg: "bg-[#FBFBFA]",
    inkColor: "#18283E",
    textColor: "text-[#18283E]",
    fontFamily: "typewriter",
    borderStyle: "airmail-chevron",
    borderColor: "#2563EB",
    backgroundTexture: "linen",
    paperWeight: "65 gsm Lightweight Par Avion Aerogramme",
    textureDescription: "Featherweight crisp airmail sheet with red/blue alternating chevrons and multilingual postal routing",
    reverseSideDetails: {
      title: "Aerogramme Folding Blueprint",
      description: "Bilingual overseas postal regulations, gummed flap instructions, and airway bill register.",
      markings: "A\xC9ROGRAMME \xB7 SECOND FOLD FIRST \xB7 SENDER DEPOSIT ONLY"
    },
    decorations: {
      cornerFlourish: false,
      headerMark: "PAR AVION \xB7 VIA AIR MAIL \xB7 BY AEROPOSTALE",
      stampType: "airmail-vintage"
    },
    envelopeStyle: {
      bgColor: "#f4efe8",
      flapColor: "#e6ded0",
      liningPattern: "chevron-red-blue",
      borderAccent: "#dc2626"
    },
    waxSealStyle: {
      color: "#1d3557",
      emblem: "\u2708",
      name: "Cobalt Aero Seal"
    },
    postalMarks: {
      postmarkText: "TRANSCONTINENTAL AIR MAIL",
      cachetCity: "Overseas Terminal",
      airMailBadge: true,
      docketNumber: "AM-48H-IN",
      stampName: "Air Mail Constellation 50p",
      stampIllustration: "\u2708",
      cancellationDate: "15 NOV 2026"
    },
    sampleSalutation: "Dearest Recipient,",
    sampleBody: "The autumn rains are steady this week, tapping softly against the window glass.\n\nEven across the distance between our desks, this envelope carries my unwavering affection to your doorstep.\n\nWrite back as soon as this reaches your desk.",
    sampleSignoff: "Sent across the skies,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "15 November 2026"
  },
  {
    id: "typewriter",
    name: "Typewriter",
    category: "VINTAGE",
    suitableCategories: ["PERSONAL", "EMOTIONAL"],
    description: "Authentic mechanical typewriter impression on warm manila stock, featuring mechanical stroke imperfections, ink ribbon variations, and a red proofreader\u2019s margin rule.",
    tagline: "Heavy mechanical keystrokes hammered into parchment",
    // Contrast-safe theme tokens
    paperBackground: "#F4EFE6",
    paperForeground: "#1F1F1F",
    paperMuted: "#5C5750",
    paperAccent: "#B91C1C",
    paperBorder: "#D2C7B5",
    paperColor: "#F4EFE6",
    paperBg: "bg-[#F4EFE6]",
    inkColor: "#1F1F1F",
    textColor: "text-[#1F1F1F]",
    fontFamily: "typewriter",
    borderStyle: "typewriter-rule",
    borderColor: "#D2C7B5",
    backgroundTexture: "aged-parchment",
    paperWeight: "90 gsm Mechanical Manila Stock",
    textureDescription: "Authentic typewriter ribbon carbon imprint, strike irregularities, vermilion proofreader margin guide",
    reverseSideDetails: {
      title: "Mechanical Desk Quality Stamp",
      description: "Tested on Remington Standard Model 10. Ribbon carbon density 84% opacity.",
      markings: "MECHANICAL PRESS DIVISION \xB7 INSPECTED & VERIFIED"
    },
    decorations: {
      headerMark: "DESK SPECIFICATION: REMINGTON MECHANICAL \xB7 10 CPI",
      liningDetail: "red-margin-guide"
    },
    envelopeStyle: {
      bgColor: "#e6decb",
      flapColor: "#d6cbb5",
      liningPattern: "manila-kraft",
      borderAccent: "#8a7d65"
    },
    waxSealStyle: {
      color: "#1c2420",
      emblem: "\u2328",
      name: "Cast Iron Monospace Seal"
    },
    postalMarks: {
      postmarkText: "TELEGRAPHIC DISPATCH DIVISION",
      cachetCity: "Press Room",
      docketNumber: "TW-48-26",
      stampName: "Telegraphic Dispatch 10p",
      stampIllustration: "\u26A1",
      cancellationDate: "18 OCT 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "The clatter of this typewriter keys has kept me company through midnight.\n\nThere is an honesty to letters written on steel hammers\u2014you cannot backspace, you cannot hide your thoughts. I am writing to remind you that your grit through these exams is something we all look up to.\n\nKeep your head high; the summit is near.",
    sampleSignoff: "Typed in fellowship,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "18 October 2026"
  },
  {
    id: "personal-diary",
    name: "Personal Diary",
    category: "PERSONAL",
    suitableCategories: ["PERSONAL", "EMOTIONAL"],
    description: "Faint blue feint-ruled journal sheet with vermilion left margin line, dedicated weather/location stamp, and intimate fountain pen ink.",
    tagline: "Private pages unburdened by audience or haste",
    // Contrast-safe theme tokens
    paperBackground: "#FDFBF7",
    paperForeground: "#1C2D42",
    paperMuted: "#546982",
    paperAccent: "#D9534F",
    paperBorder: "#E5DAC8",
    paperColor: "#FDFBF7",
    paperBg: "bg-[#FDFBF7]",
    inkColor: "#1C2D42",
    textColor: "text-[#1C2D42]",
    fontFamily: "handwriting",
    borderStyle: "notebook-margin",
    borderColor: "#E5DAC8",
    backgroundTexture: "ruled-blue",
    paperWeight: "120 gsm Feint-Ruled Moleskin Vellum",
    textureDescription: "Subtle 28px blue ruling, vertical scarlet margin line, receptive to fountain pen shading and ink sheens",
    reverseSideDetails: {
      title: "Daybook Folio Index",
      description: "Numbered page extracted from a leatherbound pocket ledger. Ink-bleed resistant sizing.",
      markings: "CONFIDENTIAL DAYBOOK \xB7 FOLIO 84 \xB7 PRIVATE ENTRY"
    },
    decorations: {
      headerMark: "JOURNAL DISPATCH \xB7 FOLIO 84",
      liningDetail: "feint-blue-ruled"
    },
    envelopeStyle: {
      bgColor: "#eee5d8",
      flapColor: "#e0d5c4",
      liningPattern: "fountain-ink-wash",
      borderAccent: "#a08e78"
    },
    waxSealStyle: {
      color: "#a88241",
      emblem: "\u{1F4D6}",
      name: "Antique Brass Chronicle Seal"
    },
    postalMarks: {
      postmarkText: "PERSONAL DIARY ARCHIVE",
      cachetCity: "Journal Division",
      docketNumber: "PD-1926",
      stampName: "Fountain Nib 5p",
      stampIllustration: "\u2712",
      cancellationDate: "22 SEP 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "Sitting by the veranda at dawn. The morning filter coffee is steaming, and the parrots are in the guava tree outside.\n\nI wrote this entry with you in mind, thinking of the promises we made to never let distance turn our memories into strangers.\n\nMay this quiet page carry the morning calm directly into your hands.",
    sampleSignoff: "From my journal to yours,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "22 September 2026"
  },
  {
    id: "vintage-postcard",
    name: "Vintage Postcard",
    category: "VINTAGE",
    suitableCategories: ["PERSONAL", "CELEBRATION", "SPECIAL"],
    description: "Heavy duplex cardstock with an authentic divided back: personal correspondence on the left, address lines, round postal cancellation, and vintage postal stamp on the right.",
    tagline: "Greetings sent across railway junctions and hill stations",
    // Contrast-safe theme tokens
    paperBackground: "#F6F1E7",
    paperForeground: "#26201B",
    paperMuted: "#665A50",
    paperAccent: "#C87D2A",
    paperBorder: "#C2B59E",
    paperColor: "#F6F1E7",
    paperBg: "bg-[#F6F1E7]",
    inkColor: "#26201B",
    textColor: "text-[#26201B]",
    fontFamily: "serif",
    borderStyle: "postcard-split",
    borderColor: "#C2B59E",
    backgroundTexture: "aged-parchment",
    paperWeight: "350 gsm Heavy Duplex Board",
    textureDescription: "Authentic postcard board with sepia pictorial front and divided correspondence back",
    reverseSideDetails: {
      title: "Archival Heritage Photographic Plate",
      description: "Monochrome architectural plate from the historical postal preservation series.",
      markings: "POST CARD \xB7 CARTE POSTALE \xB7 SERIES 1892"
    },
    decorations: {
      headerMark: "POST CARD \xB7 CARTE POSTALE \xB7 POSTAL SERVICE",
      stampType: "vintage-queen"
    },
    envelopeStyle: {
      bgColor: "#e8dfcb",
      flapColor: "#dacfb8",
      liningPattern: "postcard-sleeve",
      borderAccent: "#9c8c72"
    },
    waxSealStyle: {
      color: "#c87d2a",
      emblem: "\u2600",
      name: "Imperial Amber Seal"
    },
    postalMarks: {
      postmarkText: "MOUNTAIN PASS POSTAL TRANSIT",
      cachetCity: "Highland Station",
      docketNumber: "PC-784",
      stampName: "Royal Elephant 25p",
      stampIllustration: "\u{1F418}",
      cancellationDate: "09 NOV 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "Greetings from the quiet mountain station! The morning mist rolls right over the pine ridge.\n\nThought of you as soon as the narrow-gauge train pulled into the platform. Keep this card propped on your bookshelf until we catch up next month.",
    sampleSignoff: "Warmest regards,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "09 November 2026"
  },
  {
    id: "archival-photo",
    name: "Archival Photograph",
    category: "ARCHIVAL",
    suitableCategories: ["PERSONAL", "ROMANTIC", "SPECIAL"],
    description: "Sepia photographic keepsake mounted on heavyweight cream rag board with corner mounts, archival catalog notations, and hand-inscribed captions.",
    tagline: "A portrait captured in silver halide and held forever",
    // Contrast-safe theme tokens
    paperBackground: "#F5F0E6",
    paperForeground: "#241C16",
    paperMuted: "#63554A",
    paperAccent: "#7A583A",
    paperBorder: "#BAA993",
    paperColor: "#F5F0E6",
    paperBg: "bg-[#F5F0E6]",
    inkColor: "#241C16",
    textColor: "text-[#241C16]",
    fontFamily: "editorial",
    borderStyle: "photo-corners",
    borderColor: "#BAA993",
    backgroundTexture: "rag-paper",
    paperWeight: "300 gsm Acid-Free Museum Conservation Mount Board",
    textureDescription: "Heavy cream rag board fitted with photographic corner mounts, archival stamp, and sepia tone",
    reverseSideDetails: {
      title: "Museum Accession Register",
      description: "Silver halide negative classification, exposure record, and archival preservation stamp.",
      markings: "MUSEUM CONSERVANCY \xB7 ARCHIVAL SPECIMEN NO. PH-1948"
    },
    decorations: {
      headerMark: "ARCHIVAL CONSERVANCY \xB7 PHOTOGRAPHIC SPECIMEN",
      cornerFlourish: true
    },
    envelopeStyle: {
      bgColor: "#ded6c5",
      flapColor: "#cec4b0",
      liningPattern: "dark-felt-portfolio",
      borderAccent: "#7a6c58"
    },
    waxSealStyle: {
      color: "#4a382c",
      emblem: "\u2726",
      name: "Sepia Halide Seal"
    },
    postalMarks: {
      postmarkText: "PHOTOGRAPHIC ARCHIVAL REPOSITORY",
      cachetCity: "Curator Bureau",
      docketNumber: "PH-1948",
      stampName: "Silver Halide Camera 30p",
      stampIllustration: "\u{1F4F7}",
      cancellationDate: "30 OCT 2026"
    },
    sampleSalutation: "Dearest Recipient,",
    sampleBody: "I found this old print tucked inside an encyclopaedia at the British Council Library.\n\nIt made me smile all morning\u2014it captures the exact unforced laughter of that quiet afternoon beside the sea. Some moments refuse to fade.\n\nMounted here so it remains safe for decades to come.",
    sampleSignoff: "Preserved with tenderness,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "30 October 2026"
  },
  {
    id: "botanical-archive",
    name: "Botanical Archive",
    category: "ARCHIVAL",
    suitableCategories: ["PERSONAL", "EMOTIONAL", "SPECIAL"],
    description: "Museum herbarium specimen sheet featuring botanical classification margins, Latin floral references, and deep forest-herb ink on natural unbleached cotton paper.",
    tagline: "Curated in the manner of royal botanical herbariums",
    // Contrast-safe theme tokens
    paperBackground: "#F4F6F0",
    paperForeground: "#1A3626",
    paperMuted: "#466553",
    paperAccent: "#2E5D42",
    paperBorder: "#98AB95",
    paperColor: "#F4F6F0",
    paperBg: "bg-[#F4F6F0]",
    inkColor: "#1A3626",
    textColor: "text-[#1A3626]",
    fontFamily: "serif",
    borderStyle: "herbarium-grid",
    borderColor: "#98AB95",
    backgroundTexture: "linen",
    paperWeight: "260 gsm Unbleached Botanical Herbarium Paper",
    textureDescription: "Pressed botanical specimen sheet with taxonomic classification borders and forest green ink",
    reverseSideDetails: {
      title: "Taxonomic Specimen Index",
      description: "Royal Botanical Herbarium field classification. Preserved under archival linen binding.",
      markings: "HERBARIUM DECCANENSIS \xB7 ACCESSION RECORD 1912"
    },
    decorations: {
      headerMark: "HERBARIUM DECCANENSIS \xB7 SPECIMEN NO. 42",
      liningDetail: "botanical-classification-rule"
    },
    envelopeStyle: {
      bgColor: "#e8efe6",
      flapColor: "#d6dfd3",
      liningPattern: "fern-moss-lining",
      borderAccent: "#40634a"
    },
    waxSealStyle: {
      color: "#224d35",
      emblem: "\u{1F33F}",
      name: "Forest Emerald Fern Seal"
    },
    postalMarks: {
      postmarkText: "HERBARIUM CONSERVANCY ARCHIVE",
      cachetCity: "Botanical Section",
      docketNumber: "HB-1912",
      stampName: "Botanical Fern 20p",
      stampIllustration: "\u{1F33F}",
      cancellationDate: "05 NOV 2026"
    },
    sampleSalutation: "Dear Recipient,",
    sampleBody: "Specimen: Nelumbo nucifera \xB7 Dal Lake Collection.\n\nLike the lotus that roots in still waters and blooms immaculate toward the sun, your patience over these five arduous years has culminated in something rare and honorable.\n\nCatalogued here in lasting fellowship.",
    sampleSignoff: "Catalogued in friendship,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "05 November 2026"
  },
  {
    id: "time-capsule",
    name: "Time Capsule",
    category: "SPECIAL",
    suitableCategories: ["SPECIAL", "CELEBRATION"],
    description: 'Aged archival parchment bearing an official red stamped docket: "NOT TO BE OPENED UNTIL...", archival preservation seals, and numbered document credentials.',
    tagline: "A confidential message sent into the distant future",
    // Contrast-safe theme tokens
    paperBackground: "#F2EBDD",
    paperForeground: "#251C14",
    paperMuted: "#5E4C3D",
    paperAccent: "#8B2626",
    paperBorder: "#BDA78A",
    paperColor: "#F2EBDD",
    paperBg: "bg-[#F2EBDD]",
    inkColor: "#251C14",
    textColor: "text-[#251C14]",
    fontFamily: "typewriter",
    borderStyle: "capsule-docket",
    borderColor: "#BDA78A",
    backgroundTexture: "aged-parchment",
    paperWeight: "280 gsm Heavy Aged Archival Docket",
    textureDescription: 'Aged vellum with official red "NOT TO BE OPENED UNTIL..." seal, Chrono-Vault registration, and security docket',
    reverseSideDetails: {
      title: "Chrono-Postal Custody Bond",
      description: "Ten-year temporal vault warranty. Tamper-evident leaded wax seals and biometric deposit certificate.",
      markings: "CHRONO-VAULT CONFIDENTIALITY BOND \xB7 CERTIFICATE NO. 48-10Y"
    },
    decorations: {
      headerMark: "CHRONO-RECORD \xB7 OFFICIAL POSTAL PRESERVATION VAULT",
      watermark: "VAULT SEALED"
    },
    envelopeStyle: {
      bgColor: "#e2d5c2",
      flapColor: "#d0c2ad",
      liningPattern: "time-lock-security",
      borderAccent: "#8b2626"
    },
    waxSealStyle: {
      color: "#8b2626",
      emblem: "\u23F3",
      name: "Chrono Hourglass Seal"
    },
    postalMarks: {
      postmarkText: "CENTRAL CHRONO VAULT \xB7 10-YEAR LOCK",
      cachetCity: "Chrono Vault",
      docketNumber: "CAP-2036-X",
      stampName: "Chrono Hourglass 5R",
      stampIllustration: "\u23F3",
      cancellationDate: "12 OCT 2036"
    },
    sampleSalutation: "To the Recipient of 2036,",
    sampleBody: "If this envelope reaches your hands as scheduled ten years from today, you are now thirty-four.\n\nI hope you still laugh with your whole body, I hope you still love filter coffee in brass tumblers, and I hope you never forgot how fearless you were today.\n\nLook back gently on this younger version of you who loved you before you even existed.",
    sampleSignoff: "Penned from the past with endless love,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "Scheduled Unsealing: 12 October 2036"
  },
  {
    id: "pressed-flowers",
    name: "Pressed Flowers",
    category: "ROMANTIC",
    suitableCategories: ["ROMANTIC", "PERSONAL", "CELEBRATION"],
    description: "Soft cream petal parchment accented with delicate hand-illustrated pressed jasmine and fern sprigs tucked into the corners, paired with gentle rose-tinted ink.",
    tagline: "Fragile botanical memories held between pages",
    // Contrast-safe theme tokens
    paperBackground: "#FCFAF5",
    paperForeground: "#2C352A",
    paperMuted: "#5A6857",
    paperAccent: "#8A9A86",
    paperBorder: "#B4C2AB",
    paperColor: "#FCFAF5",
    paperBg: "bg-[#FCFAF5]",
    inkColor: "#2C352A",
    textColor: "text-[#2C352A]",
    fontFamily: "handwriting",
    borderStyle: "botanical-corners",
    borderColor: "#B4C2AB",
    backgroundTexture: "linen",
    paperWeight: "240 gsm Botanical Petal Laid Sheet",
    textureDescription: "Soft handmade paper with real pressed flower fiber flecks, chamomile petals, and soft deckle",
    reverseSideDetails: {
      title: "Botanical Herbarium Provenance",
      description: "Pressed flora harvested at morning dew from mountain meadows, dried between archival blotting boards.",
      markings: "FLORA DECCANENSIS \xB7 JASMINE & MAIDENHAIR SPECIMEN"
    },
    decorations: {
      cornerFlourish: true,
      botanicalAccent: "jasmine-fern",
      headerMark: "BOTANICAL KEEPSAKE \xB7 FLORA OF THE DECCAN"
    },
    envelopeStyle: {
      bgColor: "#f3ece1",
      flapColor: "#e5dcce",
      liningPattern: "botanical-sage",
      borderAccent: "#8a9a86"
    },
    waxSealStyle: {
      color: "#9a5b68",
      emblem: "\u{1FABB}",
      name: "Rose Gold Floral Seal"
    },
    postalMarks: {
      postmarkText: "MEADOW BOTANICAL PRESERVE",
      cachetCity: "Journal Division",
      docketNumber: "FL-2026",
      stampName: "Pressed Jasmine 15",
      stampIllustration: "\u{1F338}",
      cancellationDate: "28 OCT 2026"
    },
    sampleSalutation: "Dearest Recipient,",
    sampleBody: "I pressed a fresh jasmine blossom into the folds of this letter, gathered this morning from the courtyard garden.\n\nMay its memory greet you when you unfold the paper. Every petal reminds me of the gentle patience with which you listen.\n\nKeep this blossom between the pages of your favorite book.",
    sampleSignoff: "With quiet devotion,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "28 October 2026"
  },
  {
    id: "secret-letter",
    name: "Secret Letter",
    category: "SPECIAL",
    suitableCategories: ["SPECIAL", "ROMANTIC"],
    description: "Deep obsidian and copper stock designed for confidential dispatches protected under cryptographic passphrase. High-contrast cream lettering.",
    tagline: "Protected under confidential passphrase and temporal seal",
    // Contrast-safe theme tokens: Light text on dark obsidian
    paperBackground: "#14191D",
    paperForeground: "#F2ECE4",
    paperMuted: "#A69F95",
    paperAccent: "#C9883E",
    paperBorder: "#323D47",
    paperColor: "#14191D",
    paperBg: "bg-[#14191D]",
    inkColor: "#F2ECE4",
    textColor: "text-[#F2ECE4]",
    fontFamily: "typewriter",
    borderStyle: "midnight-gold",
    borderColor: "#C9883E",
    backgroundTexture: "night-sky",
    paperWeight: "320 gsm Obsidian Security Bond",
    textureDescription: "Opaque matte dark carbon board with copper foil debossing and anti-tamper watermark",
    reverseSideDetails: {
      title: "Cryptographic Security Bond",
      description: "Temporal passphrase lock certificate. Dispatched under single-recipient protocol.",
      markings: "STRICTLY CONFIDENTIAL \xB7 FOR EYES OF DESIGNATED RECIPIENT ONLY"
    },
    decorations: {
      headerMark: "CONFIDENTIAL CIPHER \xB7 PASSPHRASE SEALED",
      watermark: "CLASSIFIED",
      cornerFlourish: true
    },
    envelopeStyle: {
      bgColor: "#1a2228",
      flapColor: "#141a1f",
      liningPattern: "security-crosshatch",
      borderAccent: "#c9883e"
    },
    waxSealStyle: {
      color: "#c9883e",
      emblem: "\u{1F512}",
      name: "Copper Cipher Seal"
    },
    postalMarks: {
      postmarkText: "CONFIDENTIAL VAULT REGISTRY",
      cachetCity: "Secret Registry",
      docketNumber: "SEC-9904",
      stampName: "Cipher Key 50p",
      stampIllustration: "\u{1F5DD}",
      cancellationDate: "01 NOV 2026"
    },
    sampleSalutation: "Dearest Recipient,",
    sampleBody: "Between you and me, locked beneath our private cipher.\n\nSome revelations belong strictly between two pairs of eyes and nowhere else in this noisy city.\n\nWhat is written here remains our sanctuary.",
    sampleSignoff: "In utmost secrecy,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "01 November 2026"
  },
  {
    id: "future-letter",
    name: "Future Letter",
    category: "SPECIAL",
    suitableCategories: ["SPECIAL", "CELEBRATION"],
    description: "Astral cream parchment accented with golden compass rules, celestial coordinates, and rich sepia ink.",
    tagline: "Dispatched to a tomorrow not yet arrived",
    // Contrast-safe theme tokens
    paperBackground: "#FAF5E8",
    paperForeground: "#2D2319",
    paperMuted: "#6E5E4F",
    paperAccent: "#B8860B",
    paperBorder: "#D8C49D",
    paperColor: "#FAF5E8",
    paperBg: "bg-[#FAF5E8]",
    inkColor: "#2D2319",
    textColor: "text-[#2D2319]",
    fontFamily: "serif",
    borderStyle: "antique-double",
    borderColor: "#D8C49D",
    backgroundTexture: "rag-paper",
    paperWeight: "280 gsm Celestial Laid Parchment",
    textureDescription: "Warm golden-tinted rag paper with fine laid compass markings and metallic bronze ink accents",
    reverseSideDetails: {
      title: "Temporal Navigation Route",
      description: "Scheduled transit coordinates across calendar years. Certified by Central Registry.",
      markings: "TEMPORAL EXPEDITION \xB7 LAT 17.3850 N \xB7 DESTINATION 2030"
    },
    decorations: {
      cornerFlourish: true,
      headerMark: "TEMPORAL DISPATCH \xB7 FUTURE APPOINTMENT",
      watermark: "TEMPORAL"
    },
    envelopeStyle: {
      bgColor: "#eee5d0",
      flapColor: "#dfd4bd",
      liningPattern: "celestial-compass",
      borderAccent: "#b8860b"
    },
    waxSealStyle: {
      color: "#b8860b",
      emblem: "\u2727",
      name: "Imperial Solar Seal"
    },
    postalMarks: {
      postmarkText: "TEMPORAL TRANSIT DIVISION",
      cachetCity: "Future Despatch",
      docketNumber: "FUT-2030",
      stampName: "Solar Compass 1R",
      stampIllustration: "\u{1F9ED}",
      cancellationDate: "01 JAN 2030"
    },
    sampleSalutation: "To My Future Companion,",
    sampleBody: "By the time you break this seal, years will have reshaped our lives in ways we cannot now foresee.\n\nNever forget the courage with which you started, the dreams that kept you awake at night, and the people who stood beside you when the path was unclear.\n\nGreeting you from a yesterday that believed in you completely.",
    sampleSignoff: "With unwavering faith,",
    sampleRecipient: "Recipient Name",
    sampleSender: "Your Name",
    sampleCity: "Postal Archive",
    sampleDate: "Scheduled Arrival: 01 January 2030"
  }
];

// src/lib/admin.ts
var ADMIN_EMAILS = Object.freeze([
  "poosala15@gmail.com",
  "oldletters.mailroom@gmail.com"
]);
function isAdminEmail(email) {
  if (!email || typeof email !== "string") return false;
  const normalized = email.trim().toLowerCase();
  if (ADMIN_EMAILS.includes(normalized)) {
    return true;
  }
  if (typeof process !== "undefined" && process.env?.ADMIN_EMAIL) {
    if (normalized === process.env.ADMIN_EMAIL.trim().toLowerCase()) {
      return true;
    }
  }
  return false;
}
function isUserAdminRole(role) {
  if (!role || typeof role !== "string") return false;
  return role.trim().toUpperCase() === "ADMIN";
}

// scripts/seed.ts
import crypto4 from "crypto";
import bcrypt from "bcryptjs";
dotenv.config();
function hashSha256(val) {
  return crypto4.createHash("sha256").update(val).digest("hex");
}
async function seedDatabase() {
  console.log("[OLD-LETTERS Seed] Initializing MongoDB database collections...");
  const db = await getDb();
  await setupDatabaseIndexes();
  const templatesColl = db.collection("letterTemplates");
  for (const t of TEMPLATES) {
    const existing = await templatesColl.findOne({ slug: t.id });
    if (!existing) {
      await templatesColl.insertOne({
        name: t.name,
        slug: t.id,
        category: t.category,
        description: t.description,
        previewImageUrl: void 0,
        configuration: {
          paperBg: t.paperBg,
          paperColor: t.paperColor,
          textColor: t.textColor,
          fontFamily: t.fontFamily,
          accentBorder: t.borderColor || t.borderStyle,
          sealColor: t.waxSealStyle?.color || "#5c1d24",
          sealEmblem: t.waxSealStyle?.emblem || "\u2712",
          envelopeBg: t.envelopeStyle?.bgColor || "#ece5d8",
          envelopeFlapBg: t.envelopeStyle?.flapColor || "#ded4c3",
          tagline: t.tagline
        },
        isActive: true,
        sortOrder: 1,
        createdAt: /* @__PURE__ */ new Date(),
        updatedAt: /* @__PURE__ */ new Date()
      });
    }
  }
  console.log(`[OLD-LETTERS Seed] Seeded ${TEMPLATES.length} stationery templates.`);
  const adminUsersColl = db.collection("adminUsers");
  const admins = [
    { email: "poosala15@gmail.com", role: "ADMIN" },
    { email: "oldletters.mailroom@gmail.com", role: "ADMIN" },
    ...process.env.ADMIN_EMAIL ? [{ email: process.env.ADMIN_EMAIL, role: "ADMIN" }] : []
  ];
  for (const admin of admins) {
    const existing = await adminUsersColl.findOne({ email: admin.email });
    if (!existing) {
      await adminUsersColl.insertOne({
        email: admin.email,
        role: admin.role,
        createdAt: /* @__PURE__ */ new Date()
      });
    }
  }
  const usersColl = db.collection("users");
  const sampleUsers = [
    { fullName: "Sender Name", email: "sender@oldletters.in", avatarUrl: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=120" },
    { fullName: "Recipient Name", email: "recipient@example.com", avatarUrl: "https://images.unsplash.com/photo-1517841905240-472988babdf9?auto=format&fit=crop&w=120" }
  ];
  const defaultPasswordHash = await bcrypt.hash("letters1892", 10);
  const userMap = /* @__PURE__ */ new Map();
  for (const u of sampleUsers) {
    let existing = await usersColl.findOne({ email: u.email });
    if (!existing) {
      const res = await usersColl.insertOne({
        fullName: u.fullName,
        email: u.email,
        passwordHash: defaultPasswordHash,
        avatarUrl: u.avatarUrl,
        authProvider: "EMAIL",
        role: isAdminEmail(u.email) ? "ADMIN" : "USER",
        emailVerified: true,
        termsAccepted: true,
        privacyAccepted: true,
        termsVersion: "2026-10-01",
        privacyVersion: "2026-10-01",
        legalConsentAt: /* @__PURE__ */ new Date(),
        createdAt: /* @__PURE__ */ new Date(),
        updatedAt: /* @__PURE__ */ new Date()
      });
      existing = { _id: res.insertedId, ...u };
    }
    userMap.set(u.email, existing);
  }
  const lettersColl = db.collection("letters");
  const recipientsColl = db.collection("letterRecipients");
  const deliveryTokensColl = db.collection("deliveryTokens");
  const deliveryEventsColl = db.collection("deliveryEvents");
  const senderUser = userMap.get("sender@oldletters.in");
  const senderId = senderUser ? senderUser._id : new ObjectId();
  const count = await lettersColl.countDocuments();
  if (count === 0) {
    const rawToken = "48hourstowaitforloveceremony001";
    const tokenHash = hashSha256(rawToken);
    const letterId = new ObjectId();
    const now = /* @__PURE__ */ new Date();
    const past49Hours = new Date(now.getTime() - 49 * 3600 * 1e3);
    const past1Hour = new Date(now.getTime() - 1 * 3600 * 1e3);
    await lettersColl.insertOne({
      _id: letterId,
      senderId,
      letterType: "LOVE",
      templateId: "ivory",
      salutation: "Dearest Recipient,",
      body: "I am writing this on the quiet veranda as dusk descends. I chose the 48-hour post because some words deserve the quiet patience of waiting.",
      signoff: "Yours in patience,",
      status: "DELIVERED",
      deliveryDate: past1Hour,
      trackingCode: "OL-1892-A",
      recipientVerificationMethod: "open",
      postmarkCity: "Central Postal Archive",
      waitingHours: 48,
      attachments: [],
      postedAt: past49Hours,
      deliveredAt: past1Hour,
      createdAt: past49Hours,
      updatedAt: past1Hour
    });
    await recipientsColl.insertOne({
      letterId,
      email: "recipient@example.com",
      displayName: "Recipient Name",
      verificationMethod: "open",
      verifiedAt: past1Hour,
      createdAt: past49Hours
    });
    await deliveryTokensColl.insertOne({
      letterId,
      tokenHash,
      expiresAt: new Date(now.getTime() + 30 * 24 * 3600 * 1e3),
      createdAt: past49Hours
    });
    await deliveryEventsColl.insertOne({
      letterId,
      eventType: "LETTER_POSTED",
      metadata: { city: "Central Postal Archive" },
      createdAt: past49Hours
    });
    await deliveryEventsColl.insertOne({
      letterId,
      eventType: "LETTER_DELIVERED",
      metadata: { recipient: "recipient@example.com" },
      createdAt: past1Hour
    });
    console.log("[OLD-LETTERS Seed] Sample correspondence seeded successfully.");
  }
  console.log("[OLD-LETTERS Seed] Seeding completed.");
}
if (process.argv[1]?.endsWith("seed.ts") || process.argv[1]?.endsWith("seed.js")) {
  seedDatabase().then(() => {
    console.log("[OLD-LETTERS Seed] Ready.");
    process.exit(0);
  }).catch((err) => {
    console.error("[OLD-LETTERS Seed] Error:", err);
    process.exit(1);
  });
}

// src/lib/security.ts
function getClientIp(req) {
  if (req.ip) {
    return req.ip.replace(/^::ffff:/, "");
  }
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    const firstIp = forwarded.split(",")[0].trim();
    if (firstIp) return firstIp.replace(/^::ffff:/, "");
  } else if (Array.isArray(forwarded) && forwarded[0]) {
    return forwarded[0].trim().replace(/^::ffff:/, "");
  }
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim().replace(/^::ffff:/, "");
  }
  return (req.socket?.remoteAddress || "127.0.0.1").replace(/^::ffff:/, "");
}
function validateMediaSignature(buffer) {
  if (!buffer || buffer.length < 8) {
    return { valid: false, error: "Media payload is too small or truncated." };
  }
  if (buffer[0] === 127 && buffer[1] === 69 && buffer[2] === 76 && buffer[3] === 70) {
    return { valid: false, error: "Executables and binary scripts are strictly prohibited." };
  }
  if (buffer[0] === 77 && buffer[1] === 90) {
    return { valid: false, error: "Executables and binary scripts are strictly prohibited." };
  }
  const headerUtf8 = buffer.slice(0, 128).toString("utf8").trim().toLowerCase();
  if (headerUtf8.startsWith("<?xml") || headerUtf8.startsWith("<svg") || headerUtf8.includes("<script") || headerUtf8.startsWith("<!doctype html") || headerUtf8.startsWith("<html")) {
    return { valid: false, error: "SVG, HTML and XML files are strictly prohibited." };
  }
  if (buffer[0] === 26 && buffer[1] === 69 && buffer[2] === 223 && buffer[3] === 163) {
    return { valid: true, detectedMime: "video/webm" };
  }
  if (buffer.length >= 12 && buffer.toString("utf8", 4, 8) === "ftyp") {
    return { valid: true, detectedMime: "video/mp4" };
  }
  if (buffer[0] === 79 && buffer[1] === 103 && buffer[2] === 103 && buffer[3] === 83) {
    return { valid: true, detectedMime: "audio/ogg" };
  }
  if (buffer.length >= 12 && buffer.toString("utf8", 0, 4) === "RIFF" && buffer.toString("utf8", 8, 12) === "WAVE") {
    return { valid: true, detectedMime: "audio/wav" };
  }
  if (buffer[0] === 73 && buffer[1] === 68 && buffer[2] === 51) {
    return { valid: true, detectedMime: "audio/mpeg" };
  }
  if (buffer[0] === 255 && (buffer[1] === 251 || buffer[1] === 243 || buffer[1] === 242)) {
    return { valid: true, detectedMime: "audio/mpeg" };
  }
  if (buffer[0] === 255 && (buffer[1] === 241 || buffer[1] === 249)) {
    return { valid: true, detectedMime: "audio/aac" };
  }
  if (buffer.length >= 8 && buffer[0] === 137 && buffer[1] === 80 && buffer[2] === 78 && buffer[3] === 71) {
    return { valid: true, detectedMime: "image/png" };
  }
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) {
    return { valid: true, detectedMime: "image/jpeg" };
  }
  if (buffer.length >= 12 && buffer.toString("utf8", 0, 4) === "RIFF" && buffer.toString("utf8", 8, 12) === "WEBP") {
    return { valid: true, detectedMime: "image/webp" };
  }
  return {
    valid: false,
    error: "Unsupported media format. Only authenticated recordings (WebM, MP4, WAV, OGG, MP3) and image enclosures (PNG, JPEG, WebP) are allowed."
  };
}
function validateScreenshotUrl(urlStr) {
  if (!urlStr || !urlStr.trim()) return { valid: true };
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(urlStr.trim());
  if (!match || match[2].length % 4 !== 0) return { valid: false, error: "Upload a PNG, JPEG, or WebP receipt. Remote URLs are not allowed." };
  if (match[2].length > 20 * 1024 * 1024) return { valid: false, error: "Payment screenshot image exceeds 15 MB limit." };
  const buffer = Buffer.from(match[2], "base64");
  const actual = validateMediaSignature(buffer);
  if (!actual.valid || actual.detectedMime !== match[1]) return { valid: false, error: "Receipt image does not match the provided file type." };
  return { valid: true };
}

// src/lib/mail-outbox.ts
import crypto5 from "node:crypto";
async function dispatchWithRetry(db, letterId, kind, expiresAt, send, now = /* @__PURE__ */ new Date()) {
  const _id = crypto5.createHash("sha256").update(letterId + "\0" + kind).digest("hex");
  const jobs = db.collection("mailOutbox");
  if (expiresAt <= now) return "expired";
  try {
    await jobs.updateOne({ _id }, { $setOnInsert: {
      letterId,
      kind,
      state: "pending",
      attempts: 0,
      nextAt: now,
      leaseUntil: /* @__PURE__ */ new Date(0),
      expiresAt,
      createdAt: now,
      updatedAt: now
    } }, { upsert: true });
  } catch (err) {
    if (err?.code !== 11e3) throw err;
  }
  const lease = crypto5.randomUUID();
  const claim = await jobs.updateOne({
    _id,
    state: { $in: ["pending", "sending"] },
    attempts: { $lt: 5 },
    nextAt: { $lte: now },
    leaseUntil: { $lte: now },
    expiresAt: { $gt: now }
  }, { $set: { state: "sending", lease, leaseUntil: /* @__PURE__ */ new Date(+now + 3e5), updatedAt: now }, $inc: { attempts: 1 } });
  if (claim.modifiedCount !== 1) {
    const existing = await jobs.findOne({ _id });
    if (existing?.state === "sent") return "sent";
    if (existing?.state === "failed" || existing?.attempts >= 5 && existing.leaseUntil <= now) return "failed";
    if (existing?.expiresAt <= now) return "expired";
    return "pending";
  }
  const claimed = await jobs.findOne({ _id, lease });
  if (!claimed) return "pending";
  let sent = false;
  try {
    sent = (await send()).success === true;
  } catch {
  }
  const state = sent ? "sent" : claimed.attempts >= 5 ? "failed" : "pending";
  const finishedAt = /* @__PURE__ */ new Date();
  await jobs.updateOne({ _id, lease, state: "sending" }, {
    $set: {
      state,
      updatedAt: finishedAt,
      leaseUntil: /* @__PURE__ */ new Date(0),
      nextAt: new Date(+now + Math.min(60, 5 * 2 ** (claimed.attempts - 1)) * 6e4)
    },
    $unset: { lease: "" }
  });
  return state;
}

// src/lib/private-photos.ts
var photoPattern = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
function validPhotoDataUrl(value, max = 1e6) {
  if (typeof value !== "string" || value.length > max) return false;
  const match = photoPattern.exec(value);
  if (!match || match[2].length % 4 !== 0) return false;
  try {
    const b = atob(match[2].slice(0, 24));
    if (match[1] === "jpeg") return b.charCodeAt(0) === 255 && b.charCodeAt(1) === 216 && b.charCodeAt(2) === 255;
    if (match[1] === "png") return b.slice(0, 8) === "\x89PNG\r\n\n";
    if (match[1] === "webp") return b.slice(0, 4) === "RIFF" && b.slice(8, 12) === "WEBP";
    return b.startsWith("GIF87a") || b.startsWith("GIF89a");
  } catch {
    return false;
  }
}
function validatePhotoAttachments(raw, maxTotal = 4e5) {
  if (!Array.isArray(raw) || raw.length > 3) throw Error("Attach up to three photographs.");
  const out = [];
  let total = 0;
  for (const p of raw) {
    if (!p || p.type !== "photo" || typeof p.id !== "string" || p.id.length > 100 || !validPhotoDataUrl(p.url, maxTotal) || typeof p.caption !== "undefined" && (typeof p.caption !== "string" || p.caption.length > 300) || typeof p.date !== "undefined" && (typeof p.date !== "string" || p.date.length > 100)) throw Error("Unsupported photograph. Use JPEG, PNG, WebP or GIF.");
    const item = { id: p.id, type: "photo", url: p.url, ...p.caption !== void 0 ? { caption: p.caption } : {}, ...p.date !== void 0 ? { date: p.date } : {} };
    total += JSON.stringify(item).length;
    if (total > maxTotal) throw Error("Photographs exceed the enclosure limit. Choose smaller images.");
    out.push(item);
  }
  return out;
}

// src/lib/passkey-auth.ts
import crypto6 from "node:crypto";
import { ObjectId as ObjectId2 } from "mongodb";
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
var PENDING = "oldletters_mfa_pending";
var LOGIN = "oldletters_passkey_login";
var random = () => crypto6.randomBytes(32).toString("hex");
var userId = (id) => ObjectId2.isValid(id) ? new ObjectId2(id) : id;
var credentialFilter = (id) => ({ _id: id });
var digest = (uid, code) => crypto6.createHash("sha256").update("oldletters:recovery:v1:" + uid + ":" + code.toUpperCase().replace(/-/g, "")).digest("hex");
function generateRecoveryCodes(uid) {
  const codes = Array.from({ length: 10 }, () => crypto6.randomBytes(16).toString("hex").toUpperCase().match(/.{1,8}/g).join("-"));
  return { codes, digests: codes.map((code) => digest(uid, code)) };
}
function recoveryDigest(uid, code) {
  return /^[0-9a-f]{8}(?:-?[0-9a-f]{8}){3}$/i.test(code) ? digest(uid, code) : null;
}
function rp(req) {
  const value = isProduction() ? process.env.PASSKEY_ORIGIN || "https://oldletters.vercel.app" : req.get("origin") || "http://localhost:3000";
  const url = new URL(value);
  if (isProduction() && (url.protocol !== "https:" || url.origin !== value)) throw Error("Passkey origin is not configured.");
  if (!isProduction() && !["localhost", "127.0.0.1"].includes(url.hostname)) throw Error("Passkey origin unavailable.");
  return { origin: url.origin, rpID: url.hostname };
}
var fresh = (req) => Boolean(req.user?.emailVerified && req.sessionId && req.sessionCreatedAt && Date.now() - new Date(req.sessionCreatedAt).getTime() < 15 * 6e4);
async function pendingFirstFactor(req, res, uid, method, secure) {
  const db = await getDb();
  const id = random();
  await db.collection("authChallenges").insertOne({ _id: id, purpose: "mfa-pending", userId: uid, method, expiresAt: new Date(Date.now() + 5 * 6e4) });
  res.cookie(PENDING, id, { httpOnly: true, secure, sameSite: "strict", maxAge: 5 * 6e4, path: "/" });
}
function clearPending(res, secure) {
  res.clearCookie(PENDING, { httpOnly: true, secure, sameSite: "strict", path: "/" });
  res.clearCookie(LOGIN, { httpOnly: true, secure, sameSite: "strict", path: "/" });
}
async function challenge(req, purpose, options, binding = {}) {
  const db = await getDb();
  const id = random();
  const { origin, rpID } = rp(req);
  await db.collection("authChallenges").insertOne({ _id: id, purpose, origin, rpID, challenge: options.challenge, expiresAt: new Date(Date.now() + 5 * 6e4), ...binding });
  return id;
}
async function take(id, purpose, binding = {}) {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) return null;
  const db = await getDb();
  const filter = { _id: id, purpose, expiresAt: { $gt: /* @__PURE__ */ new Date() }, usedAt: { $exists: false }, ...binding };
  const row = await db.collection("authChallenges").findOne(filter);
  if (!row) return null;
  const claim = await db.collection("authChallenges").updateOne(filter, { $set: { usedAt: /* @__PURE__ */ new Date() } });
  return claim.modifiedCount === 1 ? row : null;
}
async function pending(req) {
  const id = req.cookies?.[PENDING];
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) return null;
  return (await getDb()).collection("authChallenges").findOne({ _id: id, purpose: "mfa-pending", usedAt: { $exists: false }, expiresAt: { $gt: /* @__PURE__ */ new Date() } });
}
async function authOptions(req, purpose, binding = {}, keys) {
  const opts = await generateAuthenticationOptions({ rpID: rp(req).rpID, userVerification: "required", ...keys ? { allowCredentials: keys.map((k) => ({ id: k._id, transports: k.transports || [] })) } : {} });
  return { options: opts, challengeId: await challenge(req, purpose, opts, binding) };
}
async function verifyAssertion(row, response, expectedUser) {
  if (!row || typeof response?.id !== "string" || response.id.length > 2048) return null;
  const db = await getDb();
  const key = await db.collection("passkeys").findOne(credentialFilter(response.id));
  if (!key || key.revokedAt || key.rpID !== row.rpID || expectedUser && key.userId !== expectedUser) return null;
  const handle = response?.response?.userHandle;
  if (!expectedUser && !handle || handle && handle !== Buffer.from(key.userId).toString("base64url")) return null;
  const result = await verifyAuthenticationResponse({ response, expectedChallenge: row.challenge, expectedOrigin: row.origin, expectedRPID: row.rpID, requireUserVerification: true, credential: { id: key._id, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")), counter: key.counter, transports: key.transports } });
  if (!result.verified || !result.authenticationInfo.userVerified) return null;
  const changed = await db.collection("passkeys").updateOne({ _id: key._id, counter: key.counter, revokedAt: { $exists: false } }, { $set: { counter: result.authenticationInfo.newCounter, lastUsedAt: /* @__PURE__ */ new Date(), lastUseNonce: random() } });
  if (changed.matchedCount === 0 || changed.modifiedCount !== 1) return null;
  return key;
}
var cleanUser = (u) => ({ id: u._id.toString(), email: u.email, fullName: u.fullName, role: u.role || "USER", emailVerified: u.emailVerified === true, authProvider: u.authProvider });
function registerPasskeyRoutes(app2, deps) {
  const { requireAuth: requireAuth2, issueSession: issueSession2, secureCookie } = deps;
  const fail = (res, status = 400, message = "Passkey verification could not be completed.") => res.status(status).json({ success: false, error: message });
  const limited = async (req, res, bucket, uid) => await deps.rateLimit(req, res, "pk:" + bucket + ":" + deps.clientIp(req), 30, 15 * 6e4) && (!uid || await deps.rateLimit(req, res, "pk:" + bucket + ":user:" + uid, 12, 15 * 6e4));
  app2.get("/api/auth/passkeys", requireAuth2, async (req, res) => {
    try {
      const db = await getDb();
      const u = await db.collection("users").findOne({ _id: userId(req.user.id) });
      const keys = await db.collection("passkeys").find({ userId: req.user.id, revokedAt: { $exists: false } }).toArray();
      res.json({ success: true, mfaEnabled: u?.mfaEnabled === true, canEnroll: fresh(req), passkeys: keys.map((k) => ({ id: k._id, label: k.label, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt })) });
    } catch {
      fail(res, 503, "Passkey settings unavailable.");
    }
  });
  app2.post("/api/auth/passkeys/register/options", requireAuth2, async (req, res) => {
    try {
      if (!fresh(req)) return fail(res, 403, "Sign in again with a verified account before enrolling a passkey.");
      if (!await limited(req, res, "register", req.user.id)) return fail(res, 429, "Too many attempts.");
      const db = await getDb(), keys = await db.collection("passkeys").find({ userId: req.user.id, revokedAt: { $exists: false } }).toArray();
      if (keys.length >= 10) return fail(res, 400, "Passkey limit reached.");
      const options = await generateRegistrationOptions({ rpName: "Old Letters", rpID: rp(req).rpID, userID: new Uint8Array(Buffer.from(req.user.id)), userName: req.user.email, userDisplayName: req.user.fullName, attestationType: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" }, excludeCredentials: keys.map((k) => ({ id: k._id, transports: k.transports || [] })) });
      res.json({ success: true, options, challengeId: await challenge(req, "register", options, { userId: req.user.id, sid: req.sessionId }) });
    } catch {
      fail(res);
    }
  });
  app2.post("/api/auth/passkeys/register/verify", requireAuth2, async (req, res) => {
    try {
      if (!fresh(req)) return fail(res, 403, "Fresh verified sign-in required.");
      if (!await limited(req, res, "register-verify", req.user.id)) return fail(res, 429, "Too many attempts.");
      const row = await take(req.body?.challengeId, "register", { userId: req.user.id, sid: req.sessionId });
      if (!row) return fail(res, 403, "Registration challenge expired.");
      const result = await verifyRegistrationResponse({ response: req.body.response, expectedChallenge: row.challenge, expectedOrigin: row.origin, expectedRPID: row.rpID, requireUserVerification: true });
      if (!result.verified || !result.registrationInfo) return fail(res);
      const { credential } = result.registrationInfo;
      await (await getDb()).collection("passkeys").insertOne({ _id: credential.id, userId: req.user.id, rpID: row.rpID, publicKey: Buffer.from(credential.publicKey).toString("base64url"), counter: credential.counter, transports: credential.transports || [], label: "Passkey", createdAt: /* @__PURE__ */ new Date() });
      res.json({ success: true });
    } catch {
      fail(res);
    }
  });
  app2.post("/api/auth/passkeys/login/options", async (req, res) => {
    try {
      if (!await limited(req, res, "login")) return fail(res, 429, "Too many attempts.");
      const payload = await authOptions(req, "login");
      res.cookie(LOGIN, payload.challengeId, { httpOnly: true, secure: secureCookie(req), sameSite: "strict", maxAge: 5 * 6e4, path: "/" });
      res.json({ success: true, ...payload });
    } catch {
      fail(res);
    }
  });
  app2.post("/api/auth/passkeys/login/verify", async (req, res) => {
    try {
      if (!await limited(req, res, "login-verify")) return fail(res, 429, "Too many attempts.");
      if (req.cookies?.[LOGIN] !== req.body?.challengeId) return fail(res, 403, "Challenge missing.");
      const row = await take(req.body.challengeId, "login");
      const key = await verifyAssertion(row, req.body.response);
      if (!key) return fail(res, 401);
      const user = await (await getDb()).collection("users").findOne({ _id: userId(key.userId) });
      if (!user || user.emailVerified !== true || ["DELETED", "SUSPENDED"].includes(user.status)) return fail(res, 401);
      if (user.mfaEnabled) return fail(res, 403, "Two-step sign-in enabled. Sign in with password, Google or email code first.");
      if (!await issueSession2(req, res, cleanUser(user), "passkey")) return fail(res, 403, "Sign in with your first factor.");
      clearPending(res, secureCookie(req));
      res.json({ success: true, user: cleanUser(user) });
    } catch {
      fail(res, 401);
    }
  });
  app2.post("/api/auth/mfa/cancel", async (req, res) => {
    try {
      const p = await pending(req);
      if (p) await take(p._id, "mfa-pending", { userId: p.userId });
      clearPending(res, secureCookie(req));
      res.json({ success: true });
    } catch {
      fail(res, 503);
    }
  });
  app2.get("/api/auth/mfa/status", async (req, res) => {
    try {
      res.json({ success: true, pending: Boolean(await pending(req)) });
    } catch {
      fail(res, 503);
    }
  });
  app2.post("/api/auth/mfa/options", async (req, res) => {
    try {
      const p = await pending(req);
      if (!p) return fail(res, 401, "Sign in again to continue.");
      if (!await limited(req, res, "mfa", p.userId)) return fail(res, 429, "Too many attempts.");
      const keys = await (await getDb()).collection("passkeys").find({ userId: p.userId, revokedAt: { $exists: false } }).toArray();
      if (!keys.length) return fail(res, 403, "Use a recovery code.");
      res.json({ success: true, ...await authOptions(req, "mfa", { pendingId: p._id, userId: p.userId }, keys) });
    } catch {
      fail(res);
    }
  });
  async function finishMfa(req, res, p) {
    const db = await getDb();
    const claimed = await take(p._id, "mfa-pending", { userId: p.userId });
    if (!claimed) return fail(res, 401, "Sign-in challenge expired.");
    const user = await db.collection("users").findOne({ _id: userId(p.userId) });
    if (!["password", "google", "otp"].includes(p.method) || !user || !user.mfaEnabled || !user.emailVerified || ["DELETED", "SUSPENDED"].includes(user.status)) return fail(res, 401);
    await issueSession2(req, res, cleanUser(user), p.method, true);
    clearPending(res, secureCookie(req));
    return res.json({ success: true, user: cleanUser(user) });
  }
  app2.post("/api/auth/mfa/verify", async (req, res) => {
    try {
      const p = await pending(req);
      if (!p) return fail(res, 401, "Sign in again.");
      if (!await limited(req, res, "mfa-verify", p.userId)) return fail(res, 429, "Too many attempts.");
      const row = await take(req.body?.challengeId, "mfa", { pendingId: p._id, userId: p.userId });
      if (!await verifyAssertion(row, req.body.response, p.userId)) return fail(res, 401);
      return await finishMfa(req, res, p);
    } catch {
      fail(res, 401);
    }
  });
  app2.post("/api/auth/mfa/recover", async (req, res) => {
    try {
      const p = await pending(req);
      if (!p) return fail(res, 401, "Sign in again.");
      if (!await limited(req, res, "mfa-recover", p.userId)) return fail(res, 429, "Too many attempts.");
      const hash = recoveryDigest(p.userId, String(req.body?.code || "").trim());
      if (!hash) return fail(res, 401, "Invalid recovery code.");
      const db = await getDb();
      const changed = await db.collection("users").updateOne({ _id: userId(p.userId), mfaEnabled: true, mfaRecoveryHashes: hash }, { $pull: { mfaRecoveryHashes: hash } });
      if (changed.modifiedCount !== 1) return fail(res, 401, "Invalid or used recovery code.");
      return await finishMfa(req, res, p);
    } catch {
      fail(res, 401);
    }
  });
  app2.post("/api/auth/mfa/settings/options", requireAuth2, async (req, res) => {
    try {
      if (!fresh(req)) return fail(res, 403, "Sign in again before changing two-step authentication.");
      if (!await limited(req, res, "settings", req.user.id)) return fail(res, 429, "Too many attempts.");
      const mode = req.body?.mode;
      if (!["enable", "disable", "revoke"].includes(mode)) return fail(res);
      const keys = await (await getDb()).collection("passkeys").find({ userId: req.user.id, revokedAt: { $exists: false } }).toArray();
      if (!keys.length) return fail(res, 400, "Enroll a passkey first.");
      const target = mode === "revoke" ? keys.find((k) => k._id === req.body.id) : void 0;
      if (mode === "revoke" && !target) return fail(res, 400, "Unknown passkey.");
      res.json({ success: true, ...await authOptions(req, "settings", { userId: req.user.id, sid: req.sessionId, mode, ...target ? { target: target._id } : {} }, keys) });
    } catch {
      fail(res);
    }
  });
  app2.post("/api/auth/mfa/settings/verify", requireAuth2, async (req, res) => {
    try {
      if (!fresh(req)) return fail(res, 403, "Fresh verified sign-in required.");
      if (!await limited(req, res, "settings-verify", req.user.id)) return fail(res, 429, "Too many attempts.");
      const row = await take(req.body?.challengeId, "settings", { userId: req.user.id, sid: req.sessionId });
      if (!row || !await verifyAssertion(row, req.body.response, req.user.id)) return fail(res, 403);
      const db = await getDb();
      if (row.mode === "revoke") {
        const u = await db.collection("users").findOne({ _id: userId(req.user.id) });
        if (!u || u.mfaEnabled) return fail(res, 403, "Disable two-step sign-in before removing passkeys.");
        const result = await db.collection("passkeys").updateOne({ _id: row.target, userId: req.user.id, revokedAt: { $exists: false } }, { $set: { revokedAt: /* @__PURE__ */ new Date() } });
        return result.modifiedCount === 1 ? res.json({ success: true }) : fail(res, 409, "Passkey already removed.");
      }
      const enabling = row.mode === "enable";
      const recovery = enabling ? generateRecoveryCodes(req.user.id) : void 0;
      if (enabling) await db.collection("userSessions").updateOne({ sid: req.sessionId, userId: req.user.id }, { $set: { mfaVerified: true } });
      const changed = await db.collection("users").updateOne({ _id: userId(req.user.id), ...enabling ? { mfaEnabled: { $ne: true } } : { mfaEnabled: true } }, { $set: { mfaEnabled: enabling, mfaRecoveryHashes: recovery?.digests || [], updatedAt: /* @__PURE__ */ new Date() } });
      if (changed.modifiedCount !== 1) return fail(res, 409, "Security settings already changed. Reload.");
      await db.collection("userSessions").updateMany({ userId: req.user.id, sid: { $ne: req.sessionId }, revoked: { $ne: true } }, { $set: { revoked: true, revokedAt: /* @__PURE__ */ new Date() } });
      res.json({ success: true, mfaEnabled: enabling, recoveryCodes: recovery?.codes });
    } catch {
      fail(res);
    }
  });
}

// src/lib/delivery.ts
function parseToMs(val) {
  if (val === null || val === void 0 || val === "") return null;
  if (val instanceof Date) {
    const t = val.getTime();
    return isNaN(t) ? null : t;
  }
  if (typeof val === "number" && !isNaN(val)) {
    return val < 1e11 ? val * 1e3 : val;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return num < 1e11 ? num * 1e3 : num;
    }
    const parsed = Date.parse(trimmed);
    return isNaN(parsed) ? null : parsed;
  }
  return null;
}
function resolveDeliveryDate(letter) {
  if (!letter) {
    const now = Date.now();
    return { date: new Date(now), ms: now };
  }
  const candidateMs = parseToMs(letter.deliveryDate) ?? parseToMs(letter.scheduledDeliveryAt) ?? parseToMs(letter.createdAt) ?? Date.now();
  return { date: new Date(candidateMs), ms: candidateMs };
}

// server.ts
dotenv2.config();
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var app = express();
app.set("trust proxy", 1);
var PORT = parseInt(process.env.PORT || "3000", 10);
var isProd = isProduction();
var getProductionAppUrl = () => {
  if (process.env.APP_URL) {
    return process.env.APP_URL.replace(/\/+$/, "");
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/\/+$/, "")}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL.replace(/\/+$/, "")}`;
  }
  if (process.env.NODE_ENV === "production") {
    return "https://oldletters.vercel.app";
  }
  return `http://localhost:${PORT}`;
};
var APP_URL = getProductionAppUrl();
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=(), interest-cohort=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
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
    "form-action 'self' https://accounts.google.com"
  ].join("; ");
  res.setHeader("Content-Security-Policy", cspDirectives);
  const origin = req.headers.origin;
  const isAllowedOrigin = allowedOrigin(origin, APP_URL);
  res.vary("Origin");
  if (origin && isAllowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, PATCH");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, X-Recipient-Token");
  }
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    if (origin && !isAllowedOrigin || !origin && req.headers["sec-fetch-site"] === "cross-site") {
      return res.status(403).json({ success: false, error: "Forbidden: Untrusted request origin." });
    }
  }
  const reqPathLower = (req.path || "").toLowerCase();
  if (reqPathLower.startsWith("/api") || reqPathLower.startsWith("/letter/") || reqPathLower.startsWith("/admin") || reqPathLower.startsWith("/bureau") || reqPathLower.startsWith("/profile") || reqPathLower.startsWith("/account") || reqPathLower.startsWith("/composer") || reqPathLower.startsWith("/archive") || reqPathLower.startsWith("/payment")) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
  }
  const forwardedUri = req.headers["x-forwarded-uri"] || req.headers["x-matched-path"] || req.headers["x-invoke-path"];
  if (process.env.VERCEL && forwardedUri && forwardedUri.startsWith("/api") && !req.url.startsWith("/api")) {
    req.url = forwardedUri;
  } else if (!req.url.startsWith("/api") && (req.url.startsWith("/payments") || req.url.startsWith("/letters") || req.url.startsWith("/auth") || req.url.startsWith("/admin") || req.url.startsWith("/delivery") || req.url.startsWith("/user") || req.url.startsWith("/scheduler"))) {
    req.url = `/api${req.url}`;
  }
  next();
});
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.use(cookieParser());
app.use(passport.initialize());
app.use("/api", (req, res, next) => {
  if (!req.path.includes("/auth/google") && !req.path.includes("/media/")) {
    res.setHeader("Content-Type", "application/json");
  }
  next();
});
var adminEmail = process.env.ADMIN_EMAIL || "admin@old-letters.in";
function hashSha2562(val) {
  return crypto7.createHash("sha256").update(val).digest("hex");
}
function getCookieSecurity(req) {
  if (process.env.NODE_ENV === "production") return true;
  if (req.secure) return true;
  const forwardedProto = req.headers["x-forwarded-proto"];
  if (typeof forwardedProto === "string" && forwardedProto.toLowerCase().includes("https")) return true;
  if (req.protocol === "https") return true;
  if (req.hostname && !req.hostname.includes("localhost") && !req.hostname.includes("127.0.0.1")) {
    return true;
  }
  return false;
}
function setSessionCookie(res, req, token) {
  res.cookie("oldletters_session", token, { httpOnly: true, secure: getCookieSecurity(req), sameSite: "lax", maxAge: 7 * 24 * 3600 * 1e3, path: "/" });
  res.cookie("oldletters_logged_in", "1", { httpOnly: false, secure: getCookieSecurity(req), sameSite: "lax", maxAge: 7 * 24 * 3600 * 1e3, path: "/" });
}
function clearSessionCookie(res, req) {
  const secure = getCookieSecurity(req);
  for (const name of ["oldletters_session", "oldletters_logged_in"]) {
    res.clearCookie(name, { path: "/", secure, sameSite: "lax" });
    res.clearCookie(name, { path: "/", secure, sameSite: "none" });
  }
}
async function issueSession(req, res, user, method, mfaVerified = false) {
  const db = await getDb();
  const identity = await db.collection("users").findOne({ _id: ObjectId.isValid(user.id) ? new ObjectId(user.id) : user.id });
  if (identity?.mfaEnabled === true && !mfaVerified) {
    clearSessionCookie(res, req);
    if (["password", "google", "otp"].includes(method)) await pendingFirstFactor(req, res, user.id, method, getCookieSecurity(req));
    return null;
  }
  const sid = crypto7.randomBytes(32).toString("hex");
  const token = signUserSession(user, method, sid);
  const now = /* @__PURE__ */ new Date();
  await db.collection("userSessions").insertOne({
    sid,
    userId: user.id,
    method,
    mfaVerified,
    createdAt: now,
    expiresAt: new Date(now.getTime() + 7 * 864e5),
    revoked: false,
    device: (req.headers["user-agent"] || "Unknown").slice(0, 200)
  });
  setSessionCookie(res, req, token);
  return token;
}
var authenticateToken = async (req, res, next) => {
  const bearer = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  const token = req.cookies?.oldletters_session || bearer;
  if (!token || typeof token !== "string" || token.length > 8192) return next();
  try {
    const decoded = verifyUserSession(token);
    const db = await getDb();
    const record = await db.collection("userSessions").findOne({ sid: decoded.sid, userId: decoded.id, revoked: { $ne: true }, expiresAt: { $gt: /* @__PURE__ */ new Date() } });
    if (!record) return next();
    const user = await db.collection("users").findOne({ _id: ObjectId.isValid(decoded.id) ? new ObjectId(decoded.id) : decoded.id });
    if (!user || ["SUSPENDED", "DELETED"].includes(user.status) || user.email !== decoded.email || user.mfaEnabled === true && record.mfaVerified !== true) return next();
    req.user = { id: user._id.toString(), email: user.email, fullName: user.fullName, avatarUrl: user.avatarUrl, role: user.role || "USER", authProvider: user.authProvider, emailVerified: user.emailVerified === true };
    req.sessionId = record.sid;
    req.sessionMethod = record.method;
    req.sessionCreatedAt = record.createdAt;
  } catch {
  }
  next();
};
app.use(authenticateToken);
var requireAuth = (req, res, next) => {
  if (!req.user || !req.user.id) {
    return res.status(401).json({
      success: false,
      authenticated: false,
      error: "Authentication required. Please sign in to access your correspondence."
    });
  }
  next();
};
registerPasskeyRoutes(app, { requireAuth, issueSession, rateLimit: checkDistributedRateLimit, clientIp: getClientIp, secureCookie: getCookieSecurity });
async function verifyAdminServerSide(req) {
  if (!req.user?.id || !req.user.emailVerified || !["google", "otp", "test"].includes(req.sessionMethod || "")) return false;
  if (req.sessionMethod === "test" && !testOnly()) return false;
  try {
    const db = await getDb();
    const user = await db.collection("users").findOne({ _id: ObjectId.isValid(req.user.id) ? new ObjectId(req.user.id) : req.user.id });
    if (!user || user.emailVerified !== true || ["SUSPENDED", "DELETED"].includes(user.status)) return false;
    const registry = await db.collection("adminUsers").findOne({ email: user.email, role: "ADMIN", revoked: { $ne: true } });
    return (isAdminEmail(user.email) || !!registry) && isUserAdminRole(user.role);
  } catch {
    return false;
  }
}
var requireAdmin = async (req, res, next) => {
  if (!req.user || !req.user.id || !req.user.email) {
    return res.status(401).json({
      success: false,
      authenticated: false,
      error: "Authentication required. Please sign in to access bureau administrative controls."
    });
  }
  const isAdmin = await verifyAdminServerSide(req);
  if (!isAdmin) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Bureau administrative privileges required."
    });
  }
  next();
};
app.get("/api/user/draft-vault", requireAuth, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const row = await (await getDb()).collection("encryptedDraftVaults").findOne({ _id: req.user.id });
    res.json({ success: true, ownerId: req.user.id, version: row?.version || 0, envelope: row?.envelope });
  } catch {
    res.status(503).json({ success: false, error: "Draft vault unavailable." });
  }
});
app.put("/api/user/draft-vault", requireAuth, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    if (!await checkDistributedRateLimit(req, res, "draft-vault:" + req.user.id, 20, 15 * 6e4)) return res.status(429).json({ success: false, error: "Too many sync requests." });
    if (req.body?.ownerId !== void 0 && req.body.ownerId !== req.user.id) return res.status(403).json({ success: false, error: "Draft vault account mismatch." });
    const version = req.body?.version, parsed = ClientEnvelopeSchema.safeParse(req.body?.envelope);
    if (!Number.isSafeInteger(version) || version < 0 || !parsed.success) return res.status(400).json({ success: false, error: "Invalid encrypted snapshot." });
    const collection = (await getDb()).collection("encryptedDraftVaults"), uid = req.user.id;
    if (version === 0) {
      try {
        await collection.insertOne({ _id: uid, version: 1, envelope: parsed.data, updatedAt: /* @__PURE__ */ new Date() });
      } catch (e) {
        if (e.code === 11e3) return res.status(409).json({ success: false, error: "Drafts changed on another device. Sync again." });
        throw e;
      }
    } else {
      const result = await collection.updateOne({ _id: uid, version }, { $set: { envelope: parsed.data, updatedAt: /* @__PURE__ */ new Date() }, $inc: { version: 1 } });
      if (result.modifiedCount !== 1) return res.status(409).json({ success: false, error: "Drafts changed on another device. Sync again." });
    }
    res.json({ success: true, version: version + 1 });
  } catch {
    res.status(503).json({ success: false, error: "Draft sync unavailable." });
  }
});
var publicAnalyticsPages = ["landing", "how-it-works", "privacy", "terms", "cookies"];
app.post("/api/analytics/public-view", async (req, res) => {
  try {
    const page = req.body?.page;
    if (typeof page !== "string" || !publicAnalyticsPages.includes(page) || Object.keys(req.body).length !== 1) return res.status(400).json({ success: false, error: "Invalid page." });
    if (!await checkDistributedRateLimit(req, res, "public-view:" + getClientIp(req), 60, 15 * 6e4)) return res.status(429).json({ success: false, error: "Too many requests." });
    const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    await (await getDb()).collection("publicDailyViews").updateOne({ _id: day + ":" + page }, { $inc: { count: 1 }, $setOnInsert: { day, page } }, { upsert: true });
    res.json({ success: true });
  } catch {
    res.status(503).json({ success: false, error: "Analytics unavailable." });
  }
});
app.get("/api/admin/public-analytics", requireAdmin, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const from = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    const rows = await (await getDb()).collection("publicDailyViews").find({ day: { $gte: from } }).sort({ day: -1 }).limit(155).toArray();
    res.json({ success: true, rows: rows.map(({ day, page, count }) => ({ day, page, count })) });
  } catch {
    res.status(503).json({ success: false, error: "Analytics unavailable." });
  }
});
function setRateLimitHeaders(res, status) {
  res.setHeader("RateLimit-Limit", status.limit.toString());
  res.setHeader("RateLimit-Remaining", status.remaining.toString());
  res.setHeader("RateLimit-Reset", status.resetSeconds.toString());
  if (!status.allowed && status.retryAfterSeconds > 0) {
    res.setHeader("Retry-After", status.retryAfterSeconds.toString());
  }
}
async function checkDistributedRateLimit(req, res, key, limit = 5, windowMs = 15 * 60 * 1e3) {
  const status = await consumeDistributedRateLimit(key, limit, windowMs);
  setRateLimitHeaders(res, status);
  return status.allowed;
}
function getGoogleOAuthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  const callbackUrl = process.env.GOOGLE_CALLBACK_URL?.trim() || `${APP_URL}/api/auth/google/callback`;
  return { clientId, clientSecret, callbackUrl };
}
var googleStrategyConfigured = false;
function ensureGoogleStrategy() {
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
          clientSecret,
          callbackURL: callbackUrl,
          proxy: true,
          passReqToCallback: true
        },
        async (req, accessToken, refreshToken, profile, done) => {
          try {
            const email = profile.emails?.[0]?.value?.toLowerCase();
            if (!email || !(profile._json?.email_verified === true || profile._json?.verified_email === true || profile.emails?.[0]?.verified === true)) {
              return done(new Error("Verified Google email required"), void 0);
            }
            let consentData = null;
            if (req.cookies?.oldletters_oauth_consent) {
              try {
                consentData = typeof req.cookies.oldletters_oauth_consent === "string" ? JSON.parse(req.cookies.oldletters_oauth_consent) : req.cookies.oldletters_oauth_consent;
              } catch {
              }
            }
            const hasExplicitConsent = Boolean(
              consentData && consentData.termsAccepted === true && consentData.privacyAccepted === true
            );
            const db = await getDb();
            const usersColl = db.collection("users");
            const now = /* @__PURE__ */ new Date();
            let user = await usersColl.findOne({ googleId: profile.id });
            if (user) {
              if (["SUSPENDED", "DELETED"].includes(user.status)) return done(new Error("Account unavailable"));
              const consentValid = hasExplicitConsent || user.termsAccepted && user.privacyAccepted && user.termsVersion === CURRENT_TERMS_VERSION;
              if (!consentValid) {
                return done(new Error("CONSENT_REQUIRED"), void 0);
              }
              const role = isAdminEmail(user.email) ? "ADMIN" : user.role || "USER";
              const updateFields = { lastLoginAt: now, updatedAt: now, role };
              if (hasExplicitConsent) {
                updateFields.termsAccepted = true;
                updateFields.privacyAccepted = true;
                updateFields.termsVersion = consentData.termsVersion || CURRENT_TERMS_VERSION;
                updateFields.privacyVersion = consentData.privacyVersion || CURRENT_PRIVACY_VERSION;
                updateFields.legalConsentAt = user.legalConsentAt || now;
              }
              if (user.emailVerified !== true && user.passwordHash) {
                await usersColl.updateOne({ _id: user._id }, { $set: { ...updateFields, emailVerified: true, authProvider: "GOOGLE" }, $unset: { passwordHash: "" } });
                await db.collection("userSessions").updateMany({ userId: user._id.toString() }, { $set: { revoked: true, revokedAt: now } });
              } else await usersColl.updateOne({ _id: user._id }, { $set: updateFields });
              return done(null, {
                id: user._id.toString(),
                email: user.email,
                fullName: user.fullName,
                avatarUrl: user.avatarUrl || profile.photos?.[0]?.value,
                role,
                authProvider: user.authProvider || "GOOGLE",
                emailVerified: true
              });
            }
            user = await usersColl.findOne({ email });
            if (user) {
              if (["SUSPENDED", "DELETED"].includes(user.status)) return done(new Error("Account unavailable"));
              const consentValid = hasExplicitConsent || user.termsAccepted && user.privacyAccepted && user.termsVersion === CURRENT_TERMS_VERSION;
              if (!consentValid) {
                return done(new Error("CONSENT_REQUIRED"), void 0);
              }
              const role = isAdminEmail(email) ? "ADMIN" : user.role || "USER";
              const updateFields = {
                googleId: profile.id,
                authProvider: "BOTH",
                emailVerified: true,
                lastLoginAt: now,
                updatedAt: now,
                role,
                avatarUrl: user.avatarUrl || profile.photos?.[0]?.value
              };
              if (hasExplicitConsent) {
                updateFields.termsAccepted = true;
                updateFields.privacyAccepted = true;
                updateFields.termsVersion = consentData.termsVersion || CURRENT_TERMS_VERSION;
                updateFields.privacyVersion = consentData.privacyVersion || CURRENT_PRIVACY_VERSION;
                updateFields.legalConsentAt = user.legalConsentAt || now;
              }
              if (user.emailVerified !== true && user.passwordHash) {
                await usersColl.updateOne({ _id: user._id }, { $set: { ...updateFields, emailVerified: true, authProvider: "GOOGLE" }, $unset: { passwordHash: "" } });
                await db.collection("userSessions").updateMany({ userId: user._id.toString() }, { $set: { revoked: true, revokedAt: now } });
              } else await usersColl.updateOne({ _id: user._id }, { $set: updateFields });
              return done(null, {
                id: user._id.toString(),
                email: user.email,
                fullName: user.fullName,
                avatarUrl: user.avatarUrl || profile.photos?.[0]?.value,
                role,
                authProvider: "BOTH",
                emailVerified: true
              });
            }
            if (!hasExplicitConsent) {
              return done(new Error("CONSENT_REQUIRED"), void 0);
            }
            const newUserId = new ObjectId();
            const newUserRole = isAdminEmail(email) ? "ADMIN" : "USER";
            const newUser = {
              _id: newUserId,
              email,
              fullName: profile.displayName || email.split("@")[0],
              avatarUrl: profile.photos?.[0]?.value,
              authProvider: "GOOGLE",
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
              lastLoginAt: now
            };
            await usersColl.insertOne(newUser);
            return done(null, {
              id: newUserId.toString(),
              email: newUser.email,
              fullName: newUser.fullName,
              avatarUrl: newUser.avatarUrl,
              role: newUser.role,
              authProvider: "GOOGLE",
              emailVerified: true
            });
          } catch (err) {
            return done(err, void 0);
          }
        }
      )
    );
    googleStrategyConfigured = true;
    return true;
  } catch (err) {
    console.error("[Google OAuth Setup Error]", err);
    return false;
  }
}
ensureGoogleStrategy();
app.get("/api/health", async (req, res) => {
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
    status: "ok",
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    backend: "mongodb-atlas",
    atlasConnected,
    emailConfigured: isEmailConfigured(),
    googleOAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    database: "MongoDB Atlas Protocol",
    security: { encryptionStatus: encryptionConfigurationStatus(), encryptionConfigured: (() => {
      try {
        return encryptionReady();
      } catch {
        return false;
      }
    })(), encryptionWritesEnabled: (() => {
      try {
        return encryptionWritesEnabled();
      } catch {
        return false;
      }
    })(), sessionConfigured: (() => {
      try {
        sessionKey();
        return true;
      } catch {
        return false;
      }
    })() }
  });
});
app.get("/api/config/payment", (req, res) => {
  res.json({
    upiId: process.env.UPI_ID || "oldletters@okhdfcbank",
    upiDisplayName: process.env.UPI_DISPLAY_NAME || "OLD-LETTERS CORRESPONDENCE",
    paymentQrUrl: process.env.PAYMENT_QR_URL || "/assets/upi-qr.png"
  });
});
var inMemorySubscribers = /* @__PURE__ */ new Map();
async function findSubscriberDoc(email) {
  try {
    const db = await getDb();
    return await db.collection("subscribers").findOne({ email });
  } catch {
    return inMemorySubscribers.get(email) || null;
  }
}
async function insertSubscriberDoc(doc) {
  try {
    const db = await getDb();
    await db.collection("subscribers").insertOne(doc);
  } catch {
    inMemorySubscribers.set(doc.email, doc);
  }
}
async function updateSubscriberDoc(email, updateFields) {
  try {
    const db = await getDb();
    await db.collection("subscribers").updateOne(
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
app.post(["/api/newsletter/subscribe", "/api/subscribe"], async (req, res) => {
  const ip = getClientIp(req);
  const allowed = await checkDistributedRateLimit(req, res, `newsletter-sub:${ip}`, 5, 10 * 60 * 1e3);
  if (!allowed) {
    return res.status(429).json({
      error: "Too many subscription attempts from this network. Please wait a few moments before trying again."
    });
  }
  const parseResult = NewsletterSubscribeSchema.safeParse(req.body);
  if (!parseResult.success) {
    const errorMsg = parseResult.error.issues?.map((e) => e.message).join(", ") || parseResult.error.errors?.[0]?.message || "Invalid subscription details provided.";
    return res.status(400).json({ error: errorMsg });
  }
  const normalizedEmail = parseResult.data.email.toLowerCase().trim();
  const ipHash = keyedDigest("newsletter-ip", ip);
  try {
    const existing = await findSubscriberDoc(normalizedEmail);
    if (existing && existing.status === "SUBSCRIBED") {
      return res.status(200).json({
        success: true,
        alreadySubscribed: true,
        message: "You are already subscribed to OLD-LETTERS dispatches. Thank you for your continued readership!"
      });
    }
    const unsubscribeToken = crypto7.randomBytes(24).toString("hex");
    const unsubscribeUrl = `${APP_URL}/unsubscribe?token=${unsubscribeToken}&email=${encodeURIComponent(normalizedEmail)}`;
    if (existing && existing.status === "UNSUBSCRIBED") {
      await updateSubscriberDoc(normalizedEmail, {
        status: "SUBSCRIBED",
        consentGiven: true,
        consentAt: /* @__PURE__ */ new Date(),
        resubscribedAt: /* @__PURE__ */ new Date(),
        unsubscribeToken,
        ipHash,
        updatedAt: /* @__PURE__ */ new Date()
      });
      sendNewsletterWelcomeEmail({
        email: normalizedEmail,
        unsubscribeUrl
      }).catch((err) => console.error("[Newsletter] Welcome email error:", err));
      return res.status(200).json({
        success: true,
        alreadySubscribed: false,
        resubscribed: true,
        message: "Welcome back! Your subscription to OLD-LETTERS dispatches has been restored.",
        ...testOnly() ? { devUnsubscribeToken: unsubscribeToken } : {}
      });
    }
    const newDoc = {
      email: normalizedEmail,
      status: "SUBSCRIBED",
      consentGiven: true,
      consentAt: /* @__PURE__ */ new Date(),
      ipHash,
      unsubscribeToken,
      createdAt: /* @__PURE__ */ new Date(),
      updatedAt: /* @__PURE__ */ new Date()
    };
    await insertSubscriberDoc(newDoc);
    sendNewsletterWelcomeEmail({
      email: normalizedEmail,
      unsubscribeUrl
    }).catch((err) => console.error("[Newsletter] Welcome email error:", err));
    return res.status(201).json({
      success: true,
      alreadySubscribed: false,
      message: "Welcome to OLD-LETTERS. You are now subscribed to our dispatches.",
      ...testOnly() ? { devUnsubscribeToken: unsubscribeToken } : {}
    });
  } catch (err) {
    console.error("[Newsletter] Subscription error:", err);
    return res.status(500).json({
      error: "An internal error occurred while processing your subscription. Please try again."
    });
  }
});
app.post(["/api/newsletter/unsubscribe", "/api/unsubscribe"], async (req, res) => {
  const ip = getClientIp(req);
  const allowed = await checkDistributedRateLimit(req, res, `newsletter-unsub:${ip}`, 10, 10 * 60 * 1e3);
  if (!allowed) {
    return res.status(429).json({
      error: "Too many unsubscribe attempts from this network. Please wait a few moments before trying again."
    });
  }
  const parseResult = NewsletterUnsubscribeSchema.safeParse(req.body);
  if (!parseResult.success) {
    const errorMsg = parseResult.error.issues?.map((e) => e.message).join(", ") || parseResult.error.errors?.[0]?.message || "Valid email and unsubscribe token are required.";
    return res.status(400).json({ error: errorMsg });
  }
  const normalizedEmail = parseResult.data.email.toLowerCase().trim();
  const token = parseResult.data.token.trim();
  try {
    const subscriber = await findSubscriberDoc(normalizedEmail);
    if (!subscriber || subscriber.unsubscribeToken !== token) {
      return res.status(400).json({
        error: "Invalid or expired unsubscribe link. Please check your link or contact the Mailroom."
      });
    }
    if (subscriber.status === "UNSUBSCRIBED") {
      return res.status(200).json({
        success: true,
        alreadyUnsubscribed: true,
        message: "You have already been unsubscribed from OLD-LETTERS dispatches."
      });
    }
    await updateSubscriberDoc(normalizedEmail, {
      status: "UNSUBSCRIBED",
      unsubscribedAt: /* @__PURE__ */ new Date(),
      updatedAt: /* @__PURE__ */ new Date()
    });
    sendNewsletterUnsubscribedEmail({
      email: normalizedEmail
    }).catch((err) => console.error("[Newsletter] Unsubscribe email notice error:", err));
    return res.status(200).json({
      success: true,
      message: "You have been successfully unsubscribed from OLD-LETTERS dispatches."
    });
  } catch (err) {
    console.error("[Newsletter] Unsubscribe error:", err);
    return res.status(500).json({
      error: "An internal error occurred while processing your unsubscribe request. Please try again."
    });
  }
});
app.get(["/api/newsletter/unsubscribe", "/api/unsubscribe"], async (req, res) => {
  const email = typeof req.query.email === "string" ? req.query.email.trim().toLowerCase() : "";
  const token = typeof req.query.token === "string" ? req.query.token.trim() : "";
  const acceptsJson = req.headers.accept?.includes("application/json");
  if (!email || !token) {
    if (acceptsJson) {
      return res.status(400).json({ error: "Missing email or unsubscribe token." });
    }
    return res.redirect(`${APP_URL}/unsubscribe?status=error&message=${encodeURIComponent("Missing email or unsubscribe token.")}`);
  }
  try {
    const subscriber = await findSubscriberDoc(email);
    if (!subscriber || subscriber.unsubscribeToken !== token) {
      if (acceptsJson) {
        return res.status(400).json({ error: "Invalid or expired unsubscribe link." });
      }
      return res.redirect(`${APP_URL}/unsubscribe?status=error&message=${encodeURIComponent("Invalid or expired unsubscribe link.")}`);
    }
    if (subscriber.status !== "UNSUBSCRIBED") {
      await updateSubscriberDoc(email, {
        status: "UNSUBSCRIBED",
        unsubscribedAt: /* @__PURE__ */ new Date(),
        updatedAt: /* @__PURE__ */ new Date()
      });
      sendNewsletterUnsubscribedEmail({
        email
      }).catch((err) => console.error("[Newsletter] Unsubscribe email error:", err));
    }
    if (acceptsJson) {
      return res.status(200).json({
        success: true,
        message: "You have been successfully unsubscribed from OLD-LETTERS dispatches."
      });
    }
    return res.redirect(`${APP_URL}/unsubscribe?status=success&email=${encodeURIComponent(email)}`);
  } catch (err) {
    if (acceptsJson) {
      return res.status(500).json({ error: "Internal server error while unsubscribing." });
    }
    return res.redirect(`${APP_URL}/unsubscribe?status=error&message=${encodeURIComponent("A server error occurred while processing your request.")}`);
  }
});
app.get("/api/newsletter/status", async (req, res) => {
  const email = typeof req.query.email === "string" ? req.query.email.trim().toLowerCase() : "";
  if (!testOnly() && (!req.user?.emailVerified || req.user.email?.toLowerCase() !== email)) return res.status(403).json({ error: "Subscription status is private." });
  if (!email) {
    return res.status(400).json({ error: "Email parameter required." });
  }
  try {
    const subscriber = await findSubscriberDoc(email);
    if (!subscriber) {
      return res.json({ subscribed: false, status: "NOT_FOUND" });
    }
    return res.json({
      subscribed: subscriber.status === "SUBSCRIBED",
      status: subscriber.status
    });
  } catch (err) {
    return res.status(500).json({ error: "Failed to retrieve status." });
  }
});
app.get(["/api/auth/me", "/api/me", "/auth/me"], async (req, res) => {
  res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");
  if (!req.user || !req.user.id) {
    return res.json({ authenticated: false, user: null });
  }
  let userDoc = null;
  let lettersCount = 0;
  try {
    const db = await getDb();
    const usersColl = db.collection("users");
    const lettersColl = db.collection("letters");
    if (req.user.id) {
      try {
        if (ObjectId.isValid(req.user.id)) {
          userDoc = await usersColl.findOne({ _id: new ObjectId(req.user.id) });
        }
      } catch {
      }
      if (!userDoc) {
        try {
          userDoc = await usersColl.findOne({ _id: req.user.id });
        } catch {
        }
      }
    }
    if (!userDoc || ["SUSPENDED", "DELETED"].includes(userDoc.status)) {
      return res.status(401).json({ authenticated: false, user: null });
    }
    if (lettersColl) {
      try {
        lettersCount = await lettersColl.countDocuments({
          $or: [
            { senderId: userDoc?._id?.toString() || req.user.id },
            { senderId: userDoc?._id || req.user.id },
            { senderEmail: req.user.email }
          ]
        });
      } catch {
      }
    }
  } catch {
    return res.status(503).json({ authenticated: false, user: null });
  }
  const effectiveRole = userDoc?.role === "ADMIN" || isAdminEmail(userDoc?.email || req.user.email) ? "ADMIN" : userDoc?.role || req.user.role || "USER";
  const resolvedUser = {
    id: userDoc?._id ? userDoc._id.toString() : req.user.id,
    email: userDoc?.email || req.user.email,
    fullName: userDoc?.fullName || req.user.fullName || req.user.email?.split("@")[0] || "Correspondent",
    avatarUrl: userDoc?.avatarUrl || req.user.avatarUrl,
    role: effectiveRole,
    authProvider: userDoc?.authProvider || req.user.authProvider || "GOOGLE",
    emailVerified: userDoc?.emailVerified ?? req.user.emailVerified ?? true,
    googleLinked: !!userDoc?.googleId || req.user.authProvider === "GOOGLE" || req.user.authProvider === "BOTH",
    termsAccepted: userDoc?.termsAccepted ?? false,
    privacyAccepted: userDoc?.privacyAccepted ?? false,
    termsVersion: userDoc?.termsVersion || void 0,
    privacyVersion: userDoc?.privacyVersion || void 0,
    legalConsentAt: userDoc?.legalConsentAt ? typeof userDoc.legalConsentAt === "string" ? userDoc.legalConsentAt : userDoc.legalConsentAt.toISOString() : void 0,
    createdAt: userDoc?.createdAt ? typeof userDoc.createdAt === "string" ? userDoc.createdAt : userDoc.createdAt.toISOString() : void 0,
    lettersCount
  };
  return res.json({
    authenticated: true,
    user: resolvedUser
  });
});
app.post(["/api/auth/register", "/api/auth/signup", "/auth/register", "/auth/signup"], async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "").trim();
    const fullName = String(req.body.fullName || "").trim() || "Correspondent";
    const termsAccepted = req.body.termsAccepted === true || req.body.termsAccepted === "true";
    const privacyAccepted = req.body.privacyAccepted === true || req.body.privacyAccepted === "true";
    if (!termsAccepted || !privacyAccepted) {
      return res.status(400).json({
        success: false,
        error: "You must agree to the Terms of Service and Privacy Policy to create an account."
      });
    }
    if (!email || !email.includes("@")) {
      return res.status(400).json({ success: false, error: "A valid email address is required." });
    }
    if (!password || password.length < 10 || Buffer.byteLength(password) > 72) {
      return res.status(400).json({ success: false, error: "Use 10 or more characters, up to 72 UTF-8 bytes." });
    }
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:register:${clientIp}`, 25, 15 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many registration attempts from this network. Please try again later." });
    }
    const emailAllowed = await checkDistributedRateLimit(req, res, `register:${email}`, 6, 15 * 60 * 1e3);
    if (!emailAllowed) {
      return res.status(429).json({ success: false, error: "Too many registration attempts. Please try again later." });
    }
    const db = await getDb();
    const usersColl = db.collection("users");
    const existing = await usersColl.findOne({ email });
    const passwordHash = await bcrypt2.hash(password, 12);
    const now = /* @__PURE__ */ new Date();
    if (existing) return res.status(400).json({ success: false, error: "An account with this email already exists. Sign in using your existing method." });
    if (isAdminEmail(email)) return res.status(403).json({ success: false, error: "Please use verified email access or Google sign-in." });
    const newUserId = new ObjectId();
    const newUserRole = "USER";
    const newUser = {
      _id: newUserId,
      fullName,
      email,
      passwordHash,
      authProvider: "EMAIL",
      role: newUserRole,
      emailVerified: false,
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: req.body.termsVersion || CURRENT_TERMS_VERSION,
      privacyVersion: req.body.privacyVersion || CURRENT_PRIVACY_VERSION,
      legalConsentAt: now,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now
    };
    await usersColl.insertOne(newUser);
    const userPayload = {
      id: newUserId.toString(),
      email,
      fullName,
      role: newUser.role,
      authProvider: "EMAIL",
      emailVerified: false,
      termsAccepted: true,
      privacyAccepted: true,
      termsVersion: newUser.termsVersion,
      privacyVersion: newUser.privacyVersion
    };
    const sessionToken = await issueSession(req, res, userPayload, "password");
    if (!sessionToken) return res.json({ success: true, mfaRequired: true });
    res.json({ success: true, token: testOnly() ? sessionToken : void 0, user: userPayload });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post(["/api/auth/login", "/auth/login"], async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "").trim();
    if (!email || !password) {
      return res.status(400).json({ success: false, error: "Email and password required." });
    }
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:login:${clientIp}`, 30, 15 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many login attempts from this network. Please try again later." });
    }
    const emailAllowed = await checkDistributedRateLimit(req, res, `login:${email}`, 10, 15 * 60 * 1e3);
    if (!emailAllowed) {
      return res.status(429).json({ success: false, error: "Too many login attempts. Please wait 15 minutes." });
    }
    const db = await getDb();
    const usersColl = db.collection("users");
    const user = await usersColl.findOne({ email });
    if (!user || !user.passwordHash || ["SUSPENDED", "DELETED"].includes(user.status)) {
      return res.status(401).json({ success: false, error: "Invalid email or password." });
    }
    if (isProd && ["sender@oldletters.in", "recipient@example.com"].includes(email) && password === "letters1892") return res.status(401).json({ success: false, error: "Use verified sign-in for this account." });
    const isValid = await bcrypt2.compare(password, user.passwordHash);
    if (!isValid) {
      return res.status(401).json({ success: false, error: "Invalid email or password." });
    }
    if (isAdminEmail(email) || user.role === "ADMIN") return res.status(403).json({ success: false, error: "For administrator access, sign in using the verified email code or Google." });
    const now = /* @__PURE__ */ new Date();
    let userRole = user.role || "USER";
    if (isAdminEmail(email)) {
      userRole = "ADMIN";
      await usersColl.updateOne(
        { _id: user._id },
        { $set: { role: "ADMIN", lastLoginAt: now, updatedAt: now } }
      );
    } else {
      await usersColl.updateOne({ _id: user._id }, { $set: { lastLoginAt: now, updatedAt: now } });
    }
    const userPayload = {
      id: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      role: userRole,
      authProvider: user.authProvider || "EMAIL",
      emailVerified: user.emailVerified ?? false,
      termsAccepted: user.termsAccepted ?? false,
      privacyAccepted: user.privacyAccepted ?? false,
      termsVersion: user.termsVersion,
      privacyVersion: user.privacyVersion
    };
    const sessionToken = await issueSession(req, res, userPayload, "password");
    if (!sessionToken) return res.json({ success: true, mfaRequired: true });
    res.json({ success: true, token: testOnly() ? sessionToken : void 0, user: userPayload });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get(["/api/auth/google", "/auth/google"], (req, res, next) => {
  const isConfigured = ensureGoogleStrategy();
  if (!isConfigured) {
    if (req.accepts("html")) {
      return res.redirect("/?auth=google_not_configured");
    }
    return res.status(503).json({
      success: false,
      error: "Google sign-in is not configured yet. Please use email and password."
    });
  }
  const consentGiven = req.query.consent === "true" || req.query.consent === "1";
  if (!consentGiven) {
    if (req.accepts("html")) {
      return res.redirect("/?auth=consent_required");
    }
    return res.status(400).json({
      success: false,
      error: "Consent to Terms of Service and Privacy Policy is required before continuing with Google."
    });
  }
  const consentPayload = {
    termsAccepted: true,
    privacyAccepted: true,
    termsVersion: req.query.termsVersion || CURRENT_TERMS_VERSION,
    privacyVersion: req.query.privacyVersion || CURRENT_PRIVACY_VERSION,
    timestamp: Date.now(),
    nonce: crypto7.randomBytes(32).toString("hex")
  };
  res.cookie("oldletters_oauth_consent", JSON.stringify(consentPayload), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 15 * 60 * 1e3
  });
  const state = consentPayload.nonce;
  passport.authenticate("google", {
    scope: ["profile", "email"],
    session: false,
    state
  })(req, res, next);
});
app.get(["/api/auth/google/callback", "/auth/google/callback"], (req, res, next) => {
  const isConfigured = ensureGoogleStrategy();
  if (!isConfigured) {
    if (req.accepts("html")) {
      return res.redirect("/?auth=google_not_configured");
    }
    return res.status(503).json({
      success: false,
      error: "Google sign-in is not configured yet. Please use email and password."
    });
  }
  let consent;
  try {
    consent = JSON.parse(req.cookies?.oldletters_oauth_consent || "{}");
  } catch {
  }
  if (!consent?.nonce || typeof req.query.state !== "string" || !secureEqual(consent.nonce, req.query.state) || Date.now() - Number(consent.timestamp) > 9e5) {
    res.clearCookie("oldletters_oauth_consent");
    return res.redirect("/?auth=error");
  }
  passport.authenticate("google", { session: false }, async (err, user) => {
    res.clearCookie("oldletters_oauth_consent");
    if (err || !user) {
      if (err?.message === "CONSENT_REQUIRED") {
        if (req.accepts("html")) {
          return res.redirect("/?auth=consent_required");
        }
        return res.status(400).json({
          success: false,
          error: "You must agree to the Terms of Service and Privacy Policy before continuing with Google."
        });
      }
      console.error("[Google OAuth Error]", err);
      if (req.accepts("html")) {
        return res.redirect("/?auth=error");
      }
      return res.status(401).json({
        success: false,
        error: "Google authentication failed. Please try again."
      });
    }
    try {
      const session = await issueSession(req, res, user, "google");
      res.redirect(session ? "/?auth=google_success" : "/?auth=mfa_required");
    } catch {
      res.redirect("/?auth=error");
    }
  })(req, res, next);
});
app.post(["/api/auth/consent", "/auth/consent"], async (req, res) => {
  try {
    const userPayload = req.user;
    if (!userPayload || !userPayload.id) {
      return res.status(401).json({ success: false, error: "Authentication required." });
    }
    const { termsAccepted, privacyAccepted, termsVersion, privacyVersion } = req.body;
    if (termsAccepted !== true || privacyAccepted !== true) {
      return res.status(400).json({ success: false, error: "Terms and Privacy must both be accepted." });
    }
    const db = await getDb();
    const usersColl = db.collection("users");
    const now = /* @__PURE__ */ new Date();
    await usersColl.updateOne(
      { _id: new ObjectId(userPayload.id) },
      {
        $set: {
          termsAccepted: true,
          privacyAccepted: true,
          termsVersion: termsVersion || CURRENT_TERMS_VERSION,
          privacyVersion: privacyVersion || CURRENT_PRIVACY_VERSION,
          legalConsentAt: now,
          updatedAt: now
        }
      }
    );
    res.json({ success: true, message: "Legal consent updated successfully." });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post("/api/auth/google/test-login", async (req, res) => {
  if (!testOnly()) return res.status(404).json({ success: false, error: "Not found." });
  try {
    const {
      email,
      googleId,
      fullName,
      avatarUrl,
      termsAccepted,
      privacyAccepted,
      termsVersion,
      privacyVersion
    } = req.body;
    if (!email || !googleId) {
      return res.status(400).json({ success: false, error: "Email and googleId required for verification." });
    }
    const cleanEmail = email.trim().toLowerCase();
    const db = await getDb();
    const usersColl = db.collection("users");
    const now = /* @__PURE__ */ new Date();
    let user = await usersColl.findOne({ googleId });
    if (!user) {
      user = await usersColl.findOne({ email: cleanEmail });
    }
    const hasExplicitConsent = termsAccepted === true && privacyAccepted === true;
    if (!user && !hasExplicitConsent) {
      return res.status(400).json({
        success: false,
        error: "You must agree to the Terms of Service and Privacy Policy before creating an account with Google."
      });
    }
    if (user) {
      const role = isAdminEmail(cleanEmail) ? "ADMIN" : user.role || "USER";
      const updateFields = {
        lastLoginAt: now,
        updatedAt: now,
        googleId,
        role,
        authProvider: user.passwordHash ? "BOTH" : "GOOGLE",
        avatarUrl: user.avatarUrl || avatarUrl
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
      const newUserRole = isAdminEmail(cleanEmail) ? "ADMIN" : "USER";
      const newUser = {
        _id: newUserId,
        email: cleanEmail,
        fullName: fullName || cleanEmail.split("@")[0],
        avatarUrl,
        authProvider: "GOOGLE",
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
        lastLoginAt: now
      };
      await usersColl.insertOne(newUser);
      user = newUser;
    }
    const userPayload = {
      id: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      role: isAdminEmail(cleanEmail) ? "ADMIN" : user.role || "USER",
      authProvider: user.authProvider,
      emailVerified: user.emailVerified,
      termsAccepted: user.termsAccepted ?? true,
      privacyAccepted: user.privacyAccepted ?? true,
      termsVersion: user.termsVersion || CURRENT_TERMS_VERSION,
      privacyVersion: user.privacyVersion || CURRENT_PRIVACY_VERSION
    };
    const sessionToken = await issueSession(req, res, userPayload, "test");
    res.json({ success: true, user: userPayload, token: sessionToken });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post(["/api/auth/logout", "/auth/logout"], async (req, res) => {
  try {
    if (req.sessionId) await (await getDb()).collection("userSessions").updateOne({ sid: req.sessionId }, { $set: { revoked: true, revokedAt: /* @__PURE__ */ new Date() } });
    clearSessionCookie(res, req);
    clearPending(res, getCookieSecurity(req));
    res.json({ success: true, message: "Logged out successfully." });
  } catch {
    res.status(503).json({ success: false, error: "Could not revoke session. Please retry." });
  }
});
app.get("/api/auth/sessions", requireAuth, async (req, res) => {
  try {
    const rows = await (await getDb()).collection("userSessions").find({ userId: req.user.id, revoked: { $ne: true }, expiresAt: { $gt: /* @__PURE__ */ new Date() } }).toArray();
    res.json({ success: true, sessions: rows.map((r) => ({ id: r.sid, device: r.device, createdAt: r.createdAt, expiresAt: r.expiresAt, current: r.sid === req.sessionId })) });
  } catch {
    res.status(503).json({ success: false, error: "Sessions unavailable." });
  }
});
app.delete("/api/auth/sessions/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const filter = id === "all" ? { userId: req.user.id } : { userId: req.user.id, sid: id };
    await (await getDb()).collection("userSessions").updateMany(filter, { $set: { revoked: true, revokedAt: /* @__PURE__ */ new Date() } });
    if (id === "all" || id === req.sessionId) clearSessionCookie(res, req);
    res.json({ success: true });
  } catch {
    res.status(503).json({ success: false, error: "Could not revoke sessions." });
  }
});
app.get(["/api/user/bureau-summary", "/api/bureau/summary"], requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const recipientsColl = db.collection("letterRecipients");
    const paymentsColl = db.collection("payments");
    const usersColl = db.collection("users");
    const userId2 = req.user.id;
    const userEmail = (req.user.email || "").toLowerCase();
    const sentCount = await lettersColl.countDocuments({
      $or: [
        { senderId: userId2 },
        ...ObjectId.isValid(userId2) ? [{ senderId: new ObjectId(userId2) }] : [],
        ...req.user.emailVerified ? [{ senderEmail: userEmail, senderId: { $exists: false } }] : []
      ]
    });
    const recipientRecords = req.user.emailVerified ? await recipientsColl.find({ email: userEmail }).toArray() : [];
    const recipientLetterIds = recipientRecords.map((r) => r.letterId);
    const receivedCount = await lettersColl.countDocuments({
      $or: [
        ...req.user.emailVerified ? [{ recipientEmail: userEmail }] : [{ _id: { $exists: false } }],
        ...recipientLetterIds.length > 0 ? [{ _id: { $in: recipientLetterIds.map((id) => typeof id === "string" && ObjectId.isValid(id) ? new ObjectId(id) : id) } }] : []
      ]
    });
    const now = /* @__PURE__ */ new Date();
    const sentInTransit = await lettersColl.countDocuments({
      $or: [
        { senderId: userId2 },
        ...ObjectId.isValid(userId2) ? [{ senderId: new ObjectId(userId2) }] : [],
        ...req.user.emailVerified ? [{ senderEmail: userEmail, senderId: { $exists: false } }] : []
      ],
      status: { $in: ["SCHEDULED", "IN_TRANSIT"] },
      deliveryDate: { $gt: now }
    });
    const receivedInTransit = await lettersColl.countDocuments({
      $or: [
        ...req.user.emailVerified ? [{ recipientEmail: userEmail }] : [{ _id: { $exists: false } }],
        ...recipientLetterIds.length > 0 ? [{ _id: { $in: recipientLetterIds.map((id) => typeof id === "string" && ObjectId.isValid(id) ? new ObjectId(id) : id) } }] : []
      ],
      deliveryDate: { $gt: now }
    });
    const inTransitCount = sentInTransit + receivedInTransit;
    const sentDelivered = await lettersColl.countDocuments({
      $or: [
        { senderId: userId2 },
        ...ObjectId.isValid(userId2) ? [{ senderId: new ObjectId(userId2) }] : [],
        ...req.user.emailVerified ? [{ senderEmail: userEmail, senderId: { $exists: false } }] : []
      ],
      status: { $in: ["DELIVERED", "OPENED"] }
    });
    const receivedDelivered = await lettersColl.countDocuments({
      $or: [
        ...req.user.emailVerified ? [{ recipientEmail: userEmail }] : [{ _id: { $exists: false } }],
        ...recipientLetterIds.length > 0 ? [{ _id: { $in: recipientLetterIds.map((id) => typeof id === "string" && ObjectId.isValid(id) ? new ObjectId(id) : id) } }] : []
      ],
      status: { $in: ["DELIVERED", "OPENED"] }
    });
    const deliveredCount = sentDelivered + receivedDelivered;
    const payments = await paymentsColl.find({
      $or: [
        { userId: userId2 },
        ...ObjectId.isValid(userId2) ? [{ userId: new ObjectId(userId2) }] : []
      ],
      status: { $in: ["APPROVED", "PAID"] }
    }).toArray();
    const totalSpent = payments.reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
    let userDoc = null;
    if (ObjectId.isValid(userId2)) {
      userDoc = await usersColl.findOne({ _id: new ObjectId(userId2) });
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
        totalSpent
      },
      user: {
        id: userDoc?._id ? userDoc._id.toString() : userId2,
        email: userDoc?.email || req.user.email,
        fullName: userDoc?.fullName || req.user.fullName || req.user.email?.split("@")[0] || "Correspondent",
        avatarUrl: userDoc?.avatarUrl || req.user.avatarUrl,
        role: userDoc?.role || req.user.role || "USER",
        authProvider: userDoc?.authProvider || req.user.authProvider || "EMAIL",
        googleLinked: !!userDoc?.googleId || req.user.authProvider === "GOOGLE" || req.user.authProvider === "BOTH",
        status: userDoc?.status || "ACTIVE",
        termsAccepted: userDoc?.termsAccepted ?? true,
        privacyAccepted: userDoc?.privacyAccepted ?? true,
        termsVersion: userDoc?.termsVersion || CURRENT_TERMS_VERSION,
        privacyVersion: userDoc?.privacyVersion || CURRENT_PRIVACY_VERSION,
        legalConsentAt: userDoc?.legalConsentAt ? typeof userDoc.legalConsentAt === "string" ? userDoc.legalConsentAt : userDoc.legalConsentAt.toISOString() : userDoc?.createdAt ? typeof userDoc.createdAt === "string" ? userDoc.createdAt : userDoc.createdAt.toISOString() : (/* @__PURE__ */ new Date()).toISOString(),
        createdAt: userDoc?.createdAt ? typeof userDoc.createdAt === "string" ? userDoc.createdAt : userDoc.createdAt.toISOString() : (/* @__PURE__ */ new Date()).toISOString(),
        hasPassword: !!userDoc?.passwordHash,
        notificationPreferences: userDoc?.notificationPreferences || {
          letterDispatched: true,
          deliveryUpdates: true,
          preArrival: true,
          arrival: true,
          paymentUpdates: true
        }
      }
    });
  } catch (err) {
    console.error("Error fetching bureau summary:", err);
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.put(["/api/user/profile", "/api/profile"], requireAuth, async (req, res) => {
  try {
    const fullName = String(req.body.fullName || "").trim();
    const avatarUrl = req.body.avatarUrl !== void 0 ? String(req.body.avatarUrl).trim() : void 0;
    if (!fullName) {
      return res.status(400).json({ success: false, error: "Full name cannot be blank." });
    }
    const db = await getDb();
    const usersColl = db.collection("users");
    const userId2 = req.user.id;
    const updateFields = {
      fullName,
      updatedAt: /* @__PURE__ */ new Date()
    };
    if (avatarUrl !== void 0) {
      updateFields.avatarUrl = avatarUrl;
    }
    let filter = { _id: userId2 };
    if (ObjectId.isValid(userId2)) {
      filter = { _id: new ObjectId(userId2) };
    }
    await usersColl.updateOne(filter, { $set: updateFields });
    req.user.fullName = fullName;
    if (avatarUrl !== void 0) req.user.avatarUrl = avatarUrl;
    const updatedUserPayload = {
      id: userId2,
      email: req.user.email,
      fullName,
      avatarUrl: avatarUrl !== void 0 ? avatarUrl : req.user.avatarUrl,
      role: req.user.role,
      authProvider: req.user.authProvider
    };
    const sessionToken = void 0;
    res.json({
      success: true,
      message: "Correspondent profile updated.",
      user: {
        id: userId2,
        email: req.user.email,
        fullName,
        avatarUrl: avatarUrl !== void 0 ? avatarUrl : req.user.avatarUrl,
        role: req.user.role
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.put(["/api/user/preferences", "/api/preferences"], requireAuth, async (req, res) => {
  try {
    const prefs = req.body.preferences || req.body;
    if (!prefs || typeof prefs !== "object") {
      return res.status(400).json({ success: false, error: "Invalid preferences format." });
    }
    const validPrefs = {
      letterDispatched: prefs.letterDispatched !== false,
      deliveryUpdates: prefs.deliveryUpdates !== false,
      preArrival: prefs.preArrival !== false,
      arrival: prefs.arrival !== false,
      paymentUpdates: prefs.paymentUpdates !== false
    };
    const db = await getDb();
    const usersColl = db.collection("users");
    const userId2 = req.user.id;
    let filter = { _id: userId2 };
    if (ObjectId.isValid(userId2)) {
      filter = { _id: new ObjectId(userId2) };
    }
    await usersColl.updateOne(filter, {
      $set: {
        notificationPreferences: validPrefs,
        updatedAt: /* @__PURE__ */ new Date()
      }
    });
    res.json({
      success: true,
      message: "Notification preferences recorded in Bureau registry.",
      preferences: validPrefs
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.put(["/api/user/password", "/api/password"], requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
      return res.status(400).json({ success: false, error: "New password must be at least 8 characters long." });
    }
    const db = await getDb();
    const usersColl = db.collection("users");
    const userId2 = req.user.id;
    let user = null;
    if (ObjectId.isValid(userId2)) {
      user = await usersColl.findOne({ _id: new ObjectId(userId2) });
    }
    if (!user) {
      user = await usersColl.findOne({ email: req.user.email.toLowerCase() });
    }
    if (!user) {
      return res.status(404).json({ success: false, error: "Correspondent account not found." });
    }
    if (user.passwordHash) {
      if (!currentPassword) {
        return res.status(400).json({ success: false, error: "Current password is required to change password." });
      }
      const isMatch = await bcrypt2.compare(currentPassword, user.passwordHash);
      if (!isMatch) {
        return res.status(401).json({ success: false, error: "Current password does not match our records." });
      }
    }
    if (newPassword.length < 10 || Buffer.byteLength(newPassword) > 72) return res.status(400).json({ success: false, error: "Use 10 or more characters, up to 72 UTF-8 bytes." });
    const newHash = await bcrypt2.hash(newPassword, 12);
    await usersColl.updateOne(
      { _id: user._id },
      {
        $set: {
          passwordHash: newHash,
          authProvider: user.authProvider === "GOOGLE" ? "BOTH" : user.authProvider,
          updatedAt: /* @__PURE__ */ new Date()
        }
      }
    );
    await db.collection("userSessions").updateMany({ userId: req.user.id }, { $set: { revoked: true, revokedAt: /* @__PURE__ */ new Date() } });
    clearSessionCookie(res, req);
    res.json({ success: true, message: "Password updated successfully." });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get(["/api/user/export-data", "/api/export-data"], requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const usersColl = db.collection("users");
    const lettersColl = db.collection("letters");
    const paymentsColl = db.collection("payments");
    const userId2 = req.user.id;
    const userEmail = (req.user.email || "").toLowerCase();
    let userDoc = null;
    if (ObjectId.isValid(userId2)) {
      userDoc = await usersColl.findOne({ _id: new ObjectId(userId2) });
    }
    if (!userDoc) {
      userDoc = await usersColl.findOne({ email: userEmail });
    }
    const sentLetters = await lettersColl.find({
      $or: [
        { senderId: userId2 },
        ...ObjectId.isValid(userId2) ? [{ senderId: new ObjectId(userId2) }] : [],
        ...req.user.emailVerified ? [{ senderEmail: userEmail, senderId: { $exists: false } }] : []
      ]
    }).sort({ createdAt: -1 }).toArray();
    const receivedLetters = req.user.emailVerified ? await lettersColl.find({
      recipientEmail: userEmail,
      status: { $nin: ["DRAFT", "CANCELLED", "RECALLED"] }
    }).sort({ createdAt: -1 }).toArray() : [];
    const payments = await paymentsColl.find({
      $or: [
        { userId: userId2 },
        ...ObjectId.isValid(userId2) ? [{ userId: new ObjectId(userId2) }] : []
      ]
    }).sort({ createdAt: -1 }).toArray();
    const exportPayload = {
      exportMetadata: {
        service: "OLD-LETTERS Correspondence Bureau",
        registryReference: `OL-EXP-${userId2.slice(-6).toUpperCase()}`,
        exportedAt: (/* @__PURE__ */ new Date()).toISOString()
      },
      profile: {
        id: userId2,
        fullName: userDoc?.fullName || req.user.fullName,
        email: userEmail,
        authProvider: userDoc?.authProvider || req.user.authProvider,
        enrolledAt: userDoc?.createdAt || null,
        legalConsent: {
          termsAccepted: userDoc?.termsAccepted ?? true,
          privacyAccepted: userDoc?.privacyAccepted ?? true,
          termsVersion: userDoc?.termsVersion || CURRENT_TERMS_VERSION,
          privacyVersion: userDoc?.privacyVersion || CURRENT_PRIVACY_VERSION,
          consentedAt: userDoc?.legalConsentAt || userDoc?.createdAt || null
        },
        notificationPreferences: userDoc?.notificationPreferences || {
          letterDispatched: true,
          deliveryUpdates: true,
          preArrival: true,
          arrival: true,
          paymentUpdates: true
        }
      },
      summary: {
        sentLettersCount: sentLetters.length,
        receivedLettersCount: receivedLetters.length,
        paymentsCount: payments.length
      },
      sentLetters: sentLetters.map((l) => ({
        trackingCode: l.trackingCode,
        type: l.letterType,
        recipientName: l.recipientName,
        recipientEmail: l.recipientEmail ? l.recipientEmail.replace(/(?<=.).(?=.*@)/g, "*") : void 0,
        letterDate: l.letterDate || (l.createdAt ? new Date(l.createdAt).toLocaleDateString("en-US") : void 0),
        postedAt: l.postedAt,
        scheduledDeliveryAt: l.deliveryDate,
        deliveredAt: l.deliveredAt,
        status: l.status,
        waitingHours: l.waitingHours,
        postmarkCity: l.postmarkCity
      })),
      receivedLetters: receivedLetters.map((l) => ({
        trackingCode: l.trackingCode,
        type: l.letterType,
        senderName: l.senderName,
        letterDate: l.letterDate || (l.createdAt ? new Date(l.createdAt).toLocaleDateString("en-US") : void 0),
        scheduledDeliveryAt: l.deliveryDate,
        deliveredAt: l.deliveredAt,
        status: l.status,
        postmarkCity: l.postmarkCity
      })),
      payments: payments.map((p) => ({
        paymentId: `PAY-${p._id.toString().slice(-8).toUpperCase()}`,
        featureCode: p.featureCode,
        amount: p.amount,
        currency: p.currency || "INR",
        upiReference: p.upiReference,
        status: p.status,
        date: p.createdAt
      }))
    };
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", `attachment; filename="old-letters-bureau-${userId2.slice(-6)}.json"`);
    res.send(JSON.stringify(exportPayload, null, 2));
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.delete(["/api/user/account", "/api/account"], requireAuth, async (req, res) => {
  try {
    const confirmation = String(req.body.confirmation || "").trim();
    if (confirmation !== "DELETE MY BUREAU") {
      return res.status(400).json({
        success: false,
        error: 'Confirmation phrase must be exactly "DELETE MY BUREAU" to close this Bureau account.'
      });
    }
    const db = await getDb();
    const usersColl = db.collection("users");
    const userId2 = req.user.id;
    let filter = { _id: userId2 };
    if (ObjectId.isValid(userId2)) {
      filter = { _id: new ObjectId(userId2) };
    }
    await usersColl.updateOne(filter, {
      $set: {
        status: "DELETED",
        passwordHash: void 0,
        fullName: "Closed Correspondent",
        email: `deleted_${Date.now()}_${req.user.email}`,
        updatedAt: /* @__PURE__ */ new Date()
      }
    });
    await db.collection("userSessions").updateMany({ userId: req.user.id }, { $set: { revoked: true, revokedAt: /* @__PURE__ */ new Date() } });
    clearSessionCookie(res, req);
    res.json({
      success: true,
      message: "Your Bureau account and correspondent records have been closed."
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post("/api/auth/request-otp", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return res.status(400).json({ success: false, error: "Valid email address required." });
    }
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:auth_otp:${clientIp}`, 15, 15 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many verification code requests from this network." });
    }
    const emailAllowed = await checkDistributedRateLimit(req, res, `auth_otp:${email}`, 5, 15 * 60 * 1e3);
    if (!emailAllowed) {
      return res.status(429).json({ success: false, error: "Too many OTP requests. Please wait 15 minutes." });
    }
    const db = await getDb();
    if (!isEmailConfigured() && !testOnly()) return res.status(503).json({ success: false, error: "Email verification temporarily unavailable." });
    const otpCode = await issueOtp(db, "auth", email, email, new Date(Date.now() + 10 * 6e4));
    if (isEmailConfigured()) {
      const mailed = await sendMail({
        to: email,
        subject: "Your OLD-LETTERS Bureau Access Code",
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
        `
      });
      if (!mailed.success) return res.status(503).json({ success: false, error: "Email dispatch failed. Please try again." });
    }
    const isProdEnv = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
    res.json({
      success: true,
      message: "Access code sent to email.",
      devOtpHint: !isEmailConfigured() && testOnly() ? otpCode : void 0
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post("/api/auth/verify-otp", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const otp = String(req.body.otp || "").trim();
    const fullName = String(req.body.fullName || "").trim();
    if (!email || !otp) {
      return res.status(400).json({ success: false, error: "Email and OTP code are required." });
    }
    const db = await getDb();
    const otpColl = db.collection("otpCodes");
    const usersColl = db.collection("users");
    if (!await checkDistributedRateLimit(req, res, "auth-verify-ip:" + getClientIp(req), 20, 15 * 6e4) || !await checkDistributedRateLimit(req, res, "auth-verify-email:" + email, 10, 15 * 6e4)) return res.status(429).json({ success: false, error: "Too many verification attempts." });
    if (!await consumeOtp(db, "auth", email, otp, { email, letterId: { $exists: false } })) return res.status(401).json({ success: false, error: "Incorrect, expired or already used verification code." });
    let user = await usersColl.findOne({ email });
    const now = /* @__PURE__ */ new Date();
    if (!user) {
      const defaultName = fullName || email.split("@")[0].replace(/[._-]/g, " ");
      const newUserId = new ObjectId();
      const newUserRole = isAdminEmail(email) ? "ADMIN" : "USER";
      await usersColl.insertOne({
        _id: newUserId,
        fullName: defaultName,
        email,
        authProvider: "EMAIL",
        role: newUserRole,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now
      });
      user = await usersColl.findOne({ _id: newUserId });
    } else {
      if (["SUSPENDED", "DELETED"].includes(user.status)) return res.status(403).json({ success: false, error: "Account unavailable." });
      const role = isAdminEmail(email) ? "ADMIN" : user.role || "USER";
      await usersColl.updateOne({ _id: user._id }, { $set: { role, emailVerified: true, lastLoginAt: now, updatedAt: now } });
      user.role = role;
      user.emailVerified = true;
    }
    const userPayload = {
      id: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      role: isAdminEmail(email) ? "ADMIN" : user.role || "USER",
      authProvider: user.authProvider,
      emailVerified: true
    };
    const sessionToken = await issueSession(req, res, userPayload, "otp");
    if (!sessionToken) return res.json({ success: true, mfaRequired: true });
    res.json({
      success: true,
      token: testOnly() ? sessionToken : void 0,
      user: userPayload
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get("/api/templates", async (req, res) => {
  try {
    const db = await getDb();
    const templatesColl = db.collection("letterTemplates");
    const templates = await (await templatesColl.find({ isActive: true })).sort({ sortOrder: 1 }).toArray();
    res.json({ success: true, templates });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
async function mapLetterDocToResponse(ltr, db, reqUser) {
  ltr = readLetterFields(ltr);
  const recipientsColl = db.collection("letterRecipients");
  const recipient = await recipientsColl.findOne({
    $or: [{ letterId: ltr._id }, { letterId: ltr._id.toString() }]
  });
  const paymentsColl = db.collection("payments");
  let payment = null;
  try {
    payment = await paymentsColl.findOne({
      $or: [
        { letterId: ltr._id.toString() },
        { letterId: ltr._id },
        ...ltr.trackingCode ? [{ letterId: ltr.trackingCode }] : []
      ]
    });
  } catch {
  }
  const tokensColl = db.collection("deliveryTokens");
  let deliveryToken = void 0;
  try {
    const tokenDoc = await tokensColl.findOne({
      $or: [
        { letterId: ltr._id },
        { letterId: ltr._id.toString() },
        ...ObjectId.isValid(ltr._id) ? [{ letterId: new ObjectId(ltr._id) }] : []
      ]
    });
    if (tokenDoc?.rawToken) {
      deliveryToken = readDeliveryToken(tokenDoc);
    } else {
      deliveryToken = ltr.trackingCode || ltr._id.toString();
    }
  } catch {
    deliveryToken = ltr.trackingCode || ltr._id.toString();
  }
  const rawRecipientEmail = ltr.recipientEmail || recipient?.email || "";
  const recipientEmailMasked = rawRecipientEmail ? rawRecipientEmail.replace(/(?<=.).(?=.*@)/g, "*") : "***@***.com";
  const now = Date.now();
  const createdAtTime = ltr.createdAt ? new Date(ltr.createdAt).getTime() : now;
  const postedAtTime = ltr.postedAt ? new Date(ltr.postedAt).getTime() : createdAtTime;
  const deliveryDateTime = ltr.deliveryDate ? new Date(ltr.deliveryDate).getTime() : postedAtTime + 48 * 3600 * 1e3;
  const deliveredAtTime = ltr.deliveredAt ? new Date(ltr.deliveredAt).getTime() : void 0;
  const isWritten = true;
  const isSealed = ltr.status !== "DRAFT";
  const isDispatched = ltr.status !== "DRAFT";
  const isInTransit = ["IN_TRANSIT", "DELIVERED", "OPENED"].includes(ltr.status) || ltr.status === "SCHEDULED" && now >= postedAtTime;
  const isArriving = ["DELIVERED", "OPENED"].includes(ltr.status) || now >= deliveryDateTime - 24 * 3600 * 1e3;
  const isDelivered = ltr.status === "DELIVERED" || ltr.status === "OPENED" || now >= deliveryDateTime && ltr.status !== "DRAFT" && ltr.status !== "CANCELLED";
  const timeline = [
    {
      step: "WRITTEN",
      label: "Written",
      timestamp: ltr.createdAt ? new Date(ltr.createdAt).toISOString() : void 0,
      completed: isWritten,
      current: !isSealed
    },
    {
      step: "SEALED",
      label: "Sealed",
      timestamp: isSealed ? ltr.postedAt ? new Date(ltr.postedAt).toISOString() : new Date(ltr.createdAt).toISOString() : void 0,
      completed: isSealed,
      current: isSealed && !isInTransit
    },
    {
      step: "DISPATCHED",
      label: "Dispatched",
      timestamp: isDispatched ? ltr.postedAt ? new Date(ltr.postedAt).toISOString() : new Date(ltr.createdAt).toISOString() : void 0,
      completed: isDispatched,
      current: isDispatched && isInTransit && !isArriving
    },
    {
      step: "IN_TRANSIT",
      label: "In Transit",
      timestamp: isInTransit ? ltr.postedAt ? new Date(ltr.postedAt).toISOString() : void 0 : void 0,
      completed: isInTransit,
      current: isInTransit && !isArriving && !isDelivered
    },
    {
      step: "ARRIVING",
      label: "Arriving",
      timestamp: isArriving ? new Date(deliveryDateTime - 24 * 3600 * 1e3).toISOString() : void 0,
      completed: isArriving,
      current: isArriving && !isDelivered
    },
    {
      step: "DELIVERED",
      label: "Delivered",
      timestamp: isDelivered ? deliveredAtTime ? new Date(deliveredAtTime).toISOString() : new Date(deliveryDateTime).toISOString() : void 0,
      completed: isDelivered,
      current: isDelivered
    }
  ];
  return {
    id: ltr._id.toString(),
    trackingCode: ltr.trackingCode,
    type: ltr.letterType,
    allowReply: ltr.allowReply === true,
    privateEnvelope: ltr.privateEnvelope,
    oneTimeRead: ltr.oneTimeRead === true,
    openWhen: isOpenWhenPrompt(ltr.openWhen) ? ltr.openWhen : void 0,
    sealStyle: sealStyle(ltr.sealStyle),
    stampStyle: stampStyle(ltr.stampStyle),
    templateId: ltr.templateId,
    senderName: ltr.senderName || reqUser?.fullName || "Correspondent",
    senderEmail: ltr.senderEmail || reqUser?.email || "correspondent@oldletters.in",
    recipientName: ltr.recipientName || recipient?.displayName || "Recipient",
    recipientEmail: rawRecipientEmail,
    recipientEmailMasked,
    letterDate: new Date(ltr.createdAt).toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric"
    }),
    greeting: ltr.salutation,
    content: ltr.body,
    signoff: ltr.signoff,
    signature: ltr.signature,
    attachments: ltr.attachments || [],
    verificationMethod: ltr.recipientVerificationMethod,
    postedAt: ltr.postedAt ? ltr.postedAt.toISOString() : ltr.createdAt.toISOString(),
    scheduledDeliveryAt: ltr.deliveryDate ? ltr.deliveryDate.toISOString() : void 0,
    deliveredAt: isDelivered ? ltr.deliveredAt ? ltr.deliveredAt.toISOString() : ltr.deliveryDate ? ltr.deliveryDate.toISOString() : void 0 : void 0,
    waitingHours: ltr.waitingHours || 48,
    status: isDelivered ? "DELIVERED" : ltr.status,
    postmarkCity: ltr.postmarkCity || "Central Postal Archive",
    deliveryToken,
    paymentStatus: payment ? payment.status === "APPROVED" ? "PAID" : payment.status : "COMPLIMENTARY",
    amountPaid: payment?.amount || 0,
    currency: payment?.currency || "INR",
    upiReference: payment?.upiReference,
    timeline,
    createdAt: ltr.createdAt ? ltr.createdAt.toISOString() : (/* @__PURE__ */ new Date()).toISOString()
  };
}
app.get(["/api/letters", "/api/archive", "/api/letters/sent"], requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const senderId = req.user.id;
    const senderEmail = (req.user.email || "").toLowerCase();
    const query = {
      $or: [
        { senderId },
        ...ObjectId.isValid(senderId) ? [{ senderId: new ObjectId(senderId) }] : [],
        ...req.user.emailVerified ? [{ senderEmail, senderId: { $exists: false } }] : []
      ]
    };
    const rawLetters = await (await lettersColl.find(query)).sort({ createdAt: -1 }).toArray();
    const mapped = await Promise.all(
      rawLetters.map((ltr) => mapLetterDocToResponse(ltr, db, req.user))
    );
    res.json({ success: true, letters: mapped });
  } catch (err) {
    console.error("Error fetching letters:", err?.name || "Error");
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get(["/api/letters/received", "/api/letters-received"], requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const recipientsColl = db.collection("letterRecipients");
    const tokensColl = db.collection("deliveryTokens");
    const userEmail = (req.user.email || "").toLowerCase();
    if (!req.user.emailVerified) return res.json({ success: true, letters: [] });
    const recipientDocs = await recipientsColl.find({ email: userEmail }).toArray();
    const recipientLetterIds = recipientDocs.map((r) => r.letterId);
    const query = {
      $or: [
        { recipientEmail: userEmail },
        ...recipientLetterIds.length > 0 ? [{ _id: { $in: recipientLetterIds.map((id) => typeof id === "string" && ObjectId.isValid(id) ? new ObjectId(id) : id) } }] : []
      ]
    };
    const rawLetters = (await (await lettersColl.find(query)).sort({ createdAt: -1 }).toArray()).filter((l) => !["DRAFT", "CANCELLED", "RECALLED"].includes(l.status));
    const now = /* @__PURE__ */ new Date();
    const receivedLetters = await Promise.all(
      rawLetters.map(async (ltr) => {
        const isDelivered = deliveryArrived(ltr, resolveDeliveryDate(ltr).ms, now.getTime());
        let deliveryToken = void 0;
        try {
          const tokenDoc = await tokensColl.findOne({
            $or: [
              { letterId: ltr._id },
              { letterId: ltr._id.toString() },
              ...ObjectId.isValid(ltr._id) ? [{ letterId: new ObjectId(ltr._id) }] : []
            ]
          });
          if (tokenDoc?.rawToken) {
            deliveryToken = readDeliveryToken(tokenDoc);
          } else {
            deliveryToken = ltr.trackingCode || ltr._id.toString();
          }
        } catch {
          deliveryToken = ltr.trackingCode || ltr._id.toString();
        }
        const scheduledAt = ltr.deliveryDate ? new Date(ltr.deliveryDate).toISOString() : void 0;
        const postedAt = ltr.postedAt ? new Date(ltr.postedAt).toISOString() : ltr.createdAt ? new Date(ltr.createdAt).toISOString() : void 0;
        return {
          id: ltr._id.toString(),
          trackingCode: ltr.trackingCode,
          senderName: ltr.senderName || "Anonymous Correspondent",
          letterType: ltr.letterType,
          openWhen: isOpenWhenPrompt(ltr.openWhen) ? ltr.openWhen : void 0,
          allowReply: ltr.allowReply === true && isDelivered,
          correspondentEmail: ltr.allowReply === true && isDelivered && ltr.recipientEmail?.toLowerCase() === userEmail ? ltr.senderEmail : void 0,
          templateId: ltr.templateId || "ivory",
          letterDate: new Date(ltr.createdAt).toLocaleDateString("en-US", {
            month: "long",
            day: "numeric",
            year: "numeric"
          }),
          postedAt,
          scheduledDeliveryAt: scheduledAt,
          deliveredAt: isDelivered ? ltr.deliveredAt ? new Date(ltr.deliveredAt).toISOString() : scheduledAt : void 0,
          status: isDelivered ? "DELIVERED" : "IN_TRANSIT",
          isSealed: !isDelivered,
          canOpen: isDelivered,
          deliveryToken,
          sealedMessage: !isDelivered ? "SEALED IN TRANSIT \xB7 Your letter is still making its way to you." : void 0,
          postmarkCity: ltr.postmarkCity || "Central Postal Archive",
          verificationMethod: ltr.recipientVerificationMethod || "open",
          createdAt: ltr.createdAt ? new Date(ltr.createdAt).toISOString() : (/* @__PURE__ */ new Date()).toISOString()
        };
      })
    );
    res.json({ success: true, letters: receivedLetters });
  } catch (err) {
    console.error("Error fetching received letters:", err);
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post(["/api/letters/draft", "/api/letters/save-draft"], requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const senderId = req.user.id;
    const senderEmail = (req.user?.email || "").toLowerCase();
    const senderName = req.user?.fullName || "Correspondent";
    const {
      letterId: requestedId,
      type = "LOVE",
      templateId = "ivory",
      recipientName = "",
      recipientEmail = "",
      greeting = "Dear Friend,",
      content = "",
      signoff = "Yours,",
      verificationMethod = "open",
      scheduledDeliveryAt,
      waitingHours = 48,
      postmarkCity = "Central Postal Archive",
      attachments = []
    } = req.body;
    if (![type, templateId, recipientName, recipientEmail, greeting, content, signoff, postmarkCity].every((v) => typeof v === "string") || content.length > 1e5 || recipientEmail.length > 320 || !Array.isArray(attachments) || JSON.stringify(attachments).length > 1e6 || !["otp", "passphrase", "open"].includes(verificationMethod)) return res.status(400).json({ success: false, error: "Invalid draft fields." });
    const now = /* @__PURE__ */ new Date();
    const deliveryDate = parseCanonicalDelivery(scheduledDeliveryAt, Number(waitingHours), now.getTime());
    let letter = null;
    if (requestedId && ObjectId.isValid(requestedId)) {
      letter = await lettersColl.findOne({
        _id: new ObjectId(requestedId),
        $or: [{ senderId }, { senderId: new ObjectId(senderId) }]
      });
    }
    if (letter) {
      if (letter.status !== "DRAFT") return res.status(409).json({ success: false, error: "A sealed letter cannot be modified." });
      await lettersColl.updateOne(
        { _id: letter._id, status: "DRAFT" },
        {
          $set: {
            letterType: type,
            templateId,
            recipientName: recipientName.trim(),
            recipientEmail: recipientEmail.trim().toLowerCase(),
            ...protectLetterFields(letter._id.toString(), { salutation: greeting, body: content, signoff, attachments }),
            recipientVerificationMethod: verificationMethod,
            scheduledDeliveryAt: deliveryDate,
            deliveryDate,
            waitingHours: Number(waitingHours) || 48,
            postmarkCity,
            updatedAt: now
          }
        }
      );
      const updated = await lettersColl.findOne({ _id: letter._id }) || letter;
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
          waitingHours: updated.waitingHours || letter.waitingHours
        }
      });
    }
    const newId = new ObjectId();
    const trackingCode = "OL-" + crypto7.randomBytes(8).toString("hex").toUpperCase();
    const draftDoc = {
      _id: newId,
      senderId,
      senderEmail,
      senderName,
      recipientName: recipientName.trim(),
      recipientEmail: recipientEmail.trim().toLowerCase(),
      letterType: type,
      templateId,
      ...protectLetterFields(newId.toString(), { salutation: greeting, body: content, signoff, attachments }),
      status: "DRAFT",
      deliveryDate,
      scheduledDeliveryAt: deliveryDate,
      trackingCode,
      recipientVerificationMethod: verificationMethod,
      postmarkCity,
      waitingHours: Math.max(48, Number(waitingHours) || 48),
      createdAt: now,
      updatedAt: now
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
        status: "DRAFT",
        scheduledDeliveryAt: deliveryDate.toISOString(),
        waitingHours: draftDoc.waitingHours
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post("/api/letters", requireAuth, async (req, res) => {
  try {
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:create_letter:${clientIp}`, 60, 60 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many letters created from this network. Please wait." });
    }
    const senderId = req.user.id;
    const userAllowed = await checkDistributedRateLimit(req, res, `user:create_letter:${senderId}`, 40, 60 * 60 * 1e3);
    if (!userAllowed) {
      return res.status(429).json({ success: false, error: "Letter creation quota exceeded. Please wait an hour." });
    }
    const parseResult = CreateLetterSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: parseResult.error.issues.map((e) => e.message).join(", ")
      });
    }
    const input = parseResult.data;
    if (input.privateEnvelope || input.oneTimeRead) {
      if (input.status !== "SCHEDULED" || input.hasMediaAttachment || input.mediaStorageKey || input.paymentId || req.body.personalMessage?.paymentId || req.body.personalMessage?.mediaStorageKey || Array.isArray(req.body.attachments) && req.body.attachments.length) return res.status(400).json({ success: false, error: "Private-key and one-time letters do not accept plaintext photographs or paid media." });
      if (input.privateEnvelope && input.oneTimeRead) return res.status(400).json({ success: false, error: "Choose private-key encryption or one-time reading, not both." });
      if (input.privateEnvelope) {
        input.greeting = "Encrypted letter";
        input.content = "Encrypted letter \u2014 unlock locally.";
        input.signoff = "Encrypted";
        input.signature = void 0;
      }
    }
    if (input.allowReply && !req.user.emailVerified) return res.status(403).json({ success: false, error: "Verify your email before enabling Pen Pal replies." });
    if (input.openWhen && input.type !== "OPEN WHEN") return res.status(400).json({ success: false, error: "Open When prompts belong to Open When letters." });
    if (input.content.length > 1e5 || input.greeting.length > 1e3 || input.signoff.length > 1e3 || req.body.attachments !== void 0 && (!Array.isArray(req.body.attachments) || JSON.stringify(req.body.attachments).length > 1e6)) return res.status(400).json({ success: false, error: "Letter content or enclosures exceed the permitted size." });
    let safeAttachments = [];
    try {
      if (!input.privateEnvelope && !input.oneTimeRead) safeAttachments = validatePhotoAttachments(req.body.attachments || [], 1e6);
    } catch {
      return res.status(400).json({ success: false, error: "Invalid or oversized photograph enclosure." });
    }
    const trackingCode = "OL-" + crypto7.randomBytes(8).toString("hex").toUpperCase();
    const rawDeliveryToken = crypto7.randomBytes(32).toString("hex");
    const tokenHash = hashSha2562(rawDeliveryToken);
    let passphraseHash = void 0;
    if (input.passphrase) {
      passphraseHash = await bcrypt2.hash(input.passphrase.trim().toLowerCase(), 10);
    }
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const recipientsColl = db.collection("letterRecipients");
    const tokensColl = db.collection("deliveryTokens");
    const eventsColl = db.collection("deliveryEvents");
    const paymentsColl = db.collection("payments");
    const mediaMetadataColl = db.collection("mediaMetadata");
    const letterId = new ObjectId();
    const now = /* @__PURE__ */ new Date();
    const createdAt = now;
    const deliveryDate = parseCanonicalDelivery(input.scheduledDeliveryAt, input.waitingHours, now.getTime());
    if (input.verificationMethod === "passphrase" && (!input.passphrase || input.passphrase.trim().length < 4 || Buffer.byteLength(input.passphrase) > 72)) {
      return res.status(400).json({ success: false, error: "A valid passphrase is required to seal the letter." });
    }
    const senderEmail = (req.user?.email || input.senderEmail).toLowerCase();
    const senderName = input.senderName || req.user?.fullName || "Correspondent";
    const recipientEmail = input.recipientEmail.trim().toLowerCase();
    const recipientName = input.recipientName.trim();
    if (!input.templateId || !input.templateId.trim()) {
      return res.status(400).json({ success: false, error: "Please choose your stationery before sealing the letter." });
    }
    if (!recipientName) {
      return res.status(400).json({ success: false, error: "Recipient name is required." });
    }
    if (!recipientEmail || !recipientEmail.includes("@")) {
      return res.status(400).json({ success: false, error: "Valid recipient email required." });
    }
    const linkedPaymentId = input.paymentId || req.body.personalMessage?.paymentId;
    const hasMedia = Boolean(input.hasMediaAttachment || req.body.personalMessage?.hasMediaAttachment || req.body.personalMessage?.mediaStorageKey);
    const mediaType = input.mediaType || req.body.personalMessage?.mediaType || (req.body.personalMessage?.type === "VIDEO" ? "VIDEO" : req.body.personalMessage?.type === "VOICE" ? "VOICE" : void 0);
    const mediaStorageKey = input.mediaStorageKey || req.body.personalMessage?.mediaStorageKey || void 0;
    const mediaStatus = "PENDING";
    if (linkedPaymentId) {
      const payment = await paymentsColl.findOne({ $or: [{ paymentId: linkedPaymentId }, ...ObjectId.isValid(linkedPaymentId) ? [{ _id: new ObjectId(linkedPaymentId) }] : []], userId: { $in: [senderId, ...ObjectId.isValid(senderId) ? [new ObjectId(senderId)] : []] } });
      if (!payment || payment.letterId && !/^ol-\d+$/.test(String(payment.letterId)) && !await lettersColl.findOne({ _id: ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId, senderId: { $in: [senderId, ...ObjectId.isValid(senderId) ? [new ObjectId(senderId)] : []] }, status: "DRAFT" })) {
        return res.status(403).json({ success: false, error: "Invalid or already linked payment." });
      }
      if (mediaStorageKey && !await mediaMetadataColl.findOne({ storageKey: mediaStorageKey, userId: { $in: [senderId, ...ObjectId.isValid(senderId) ? [new ObjectId(senderId)] : []] }, paymentId: { $in: [payment._id.toString(), payment.paymentId] } })) return res.status(403).json({ success: false, error: "Invalid media attachment." });
    } else if (hasMedia || mediaStorageKey) return res.status(400).json({ success: false, error: "A valid media payment is required." });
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
      openWhen: input.type === "OPEN WHEN" ? input.openWhen : void 0,
      sealStyle: input.sealStyle,
      stampStyle: input.stampStyle,
      templateId: input.templateId,
      ...protectLetterFields(letterId.toString(), { salutation: input.greeting, body: input.content, signoff: input.signoff, signature: input.signature, attachments: safeAttachments }),
      status: input.status,
      deliveryDate,
      scheduledDeliveryAt: deliveryDate,
      trackingCode,
      recipientVerificationMethod: input.verificationMethod,
      secretPassphraseHash: passphraseHash,
      postmarkCity: input.postmarkCity || "Central Postal Archive",
      waitingHours: input.waitingHours,
      personalMessage: hasMedia ? { type: mediaType, paymentId: linkedPaymentId, mediaStorageKey, mediaStatus: "PENDING" } : void 0,
      hasMediaAttachment: hasMedia,
      mediaType: mediaType || void 0,
      mediaStorageKey: mediaStorageKey || void 0,
      mediaPaymentId: linkedPaymentId || void 0,
      mediaStatus: hasMedia ? mediaStatus : void 0,
      postedAt: now,
      createdAt: now,
      updatedAt: now
    });
    if (linkedPaymentId) {
      try {
        const foundPayment = await paymentsColl.findOne({
          userId: { $in: [senderId, ...ObjectId.isValid(senderId) ? [new ObjectId(senderId)] : []] },
          $or: [
            { paymentId: linkedPaymentId },
            ...ObjectId.isValid(linkedPaymentId) ? [{ _id: new ObjectId(linkedPaymentId) }] : [{ _id: linkedPaymentId }]
          ]
        });
        if (foundPayment) {
          await paymentsColl.updateOne(
            { _id: foundPayment._id, userId: { $in: [senderId, ...ObjectId.isValid(senderId) ? [new ObjectId(senderId)] : []] } },
            {
              $set: {
                letterId: letterId.toString(),
                trackingCode,
                recipientEmail,
                recipientName,
                updatedAt: now
              }
            }
          );
          await mediaMetadataColl.updateMany(
            {
              userId: { $in: [senderId, ...ObjectId.isValid(senderId) ? [new ObjectId(senderId)] : []] },
              $or: [
                { paymentId: foundPayment._id.toString() },
                { paymentId: foundPayment.paymentId },
                ...mediaStorageKey ? [{ storageKey: mediaStorageKey }] : []
              ]
            },
            {
              $set: {
                letterId: letterId.toString(),
                updatedAt: now
              }
            }
          );
        }
      } catch (linkErr) {
        console.warn("[OLD-LETTERS] Failed to link payment to letter:", linkErr);
      }
    }
    await recipientsColl.insertOne({
      _id: new ObjectId(),
      letterId,
      email: recipientEmail,
      displayName: recipientName,
      verificationMethod: input.verificationMethod,
      createdAt: now
    });
    await tokensColl.insertOne({
      _id: new ObjectId(),
      letterId,
      tokenHash,
      rawToken: protectDeliveryToken(rawDeliveryToken, letterId.toString()),
      expiresAt: new Date(Math.max(now.getTime(), deliveryDate.getTime()) + 30 * 864e5),
      createdAt: now
    });
    await eventsColl.insertOne({
      _id: new ObjectId(),
      letterId,
      eventType: "LETTER_POSTED",
      metadata: {
        scheduledDeliveryAt: input.scheduledDeliveryAt,
        trackingCode,
        recipient: recipientEmail
      },
      createdAt: now
    });
    const scheduledArrivalFormatted = deliveryDate.toLocaleString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short"
    });
    const recipientUrl = `${APP_URL}/letter/${rawDeliveryToken}`;
    const archiveUrl = `${APP_URL}/archive`;
    try {
      const senderMailRes = await sendLetterDispatchedSenderEmail({
        senderEmail,
        senderName,
        recipientName,
        trackingCode,
        letterType: input.type,
        scheduledArrivalFormatted,
        waitingHours: input.waitingHours,
        archiveUrl
      });
      logEmailDispatch({
        type: "SENDER_DISPATCH",
        to: senderEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || void 0,
        dispatchRef: trackingCode,
        status: senderMailRes.success ? "SENT" : "FAILED",
        error: senderMailRes.error,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
      await eventsColl.insertOne({
        _id: new ObjectId(),
        letterId,
        eventType: "SENDER_DISPATCH_EMAIL_SENT",
        metadata: { senderEmail, status: senderMailRes.success ? "SENT" : "FAILED" },
        createdAt: /* @__PURE__ */ new Date()
      });
    } catch (err) {
      logEmailDispatch({
        type: "SENDER_DISPATCH",
        to: senderEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || void 0,
        dispatchRef: trackingCode,
        status: "FAILED",
        error: err.message,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    try {
      const recipientMailRes = await sendLetterDispatchedRecipientEmail({
        recipientEmail,
        recipientName,
        senderName,
        trackingCode,
        scheduledArrivalFormatted,
        waitingHours: input.waitingHours,
        recipientUrl
      });
      logEmailDispatch({
        type: "RECIPIENT_DISPATCH",
        to: recipientEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || void 0,
        dispatchRef: trackingCode,
        status: recipientMailRes.success ? "SENT" : "FAILED",
        error: recipientMailRes.error,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
      await eventsColl.insertOne({
        _id: new ObjectId(),
        letterId,
        eventType: "RECIPIENT_DISPATCH_EMAIL_SENT",
        metadata: { recipientEmail, status: recipientMailRes.success ? "SENT" : "FAILED" },
        createdAt: /* @__PURE__ */ new Date()
      });
    } catch (err) {
      logEmailDispatch({
        type: "RECIPIENT_DISPATCH",
        to: recipientEmail,
        letterId: letterId.toString(),
        paymentId: linkedPaymentId || void 0,
        dispatchRef: trackingCode,
        status: "FAILED",
        error: err.message,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    const responseLetter = {
      id: letterId.toString(),
      trackingCode,
      type: input.type,
      allowReply: input.allowReply === true,
      privateEnvelope: input.privateEnvelope,
      oneTimeRead: input.oneTimeRead === true,
      openWhen: input.type === "OPEN WHEN" ? input.openWhen : void 0,
      sealStyle: input.sealStyle,
      stampStyle: input.stampStyle,
      templateId: input.templateId,
      senderName,
      senderEmail,
      recipientName,
      recipientEmail,
      letterDate: now.toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric"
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
      postmarkCity: input.postmarkCity || "Central Postal Archive"
    };
    res.status(201).json({
      success: true,
      letter: responseLetter,
      trackingCode,
      deliveryToken: rawDeliveryToken
    });
  } catch (err) {
    console.error("Error posting letter:", err?.name || "Error");
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get("/api/letters/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection("letters");
    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }
    if (!letter) {
      return res.status(404).json({ success: false, error: "Letter not found." });
    }
    const userId2 = req.user.id;
    const userEmail = (req.user.email || "").toLowerCase();
    const isSender = letter.senderId?.toString() === userId2 || ObjectId.isValid(userId2) && letter.senderId?.toString() === new ObjectId(userId2).toString() || !letter.senderId && req.user.emailVerified && letter.senderEmail?.toLowerCase() === userEmail;
    const isRecipient = req.user.emailVerified && letter.recipientEmail?.toLowerCase() === userEmail;
    if (!isSender && !isRecipient) {
      return res.status(403).json({ success: false, error: "Access denied to this correspondence." });
    }
    const nowMs = Date.now();
    const { ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isDelivered = deliveryArrived(letter, deliveryTimeMs, nowMs);
    if (isRecipient && !isSender) {
      if (letter.status === "DRAFT") return res.status(404).json({ success: false, error: "Letter not found." });
      return res.json({
        success: true,
        letter: {
          id: letter._id.toString(),
          trackingCode: letter.trackingCode,
          senderName: letter.senderName || "Anonymous Correspondent",
          letterType: letter.letterType,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId || "ivory",
          letterDate: new Date(letter.createdAt).toLocaleDateString("en-US", {
            month: "long",
            day: "numeric",
            year: "numeric"
          }),
          status: isDelivered ? "DELIVERED" : "IN_TRANSIT",
          isSealed: true,
          canOpen: isDelivered,
          sealedMessage: "SEALED IN TRANSIT \xB7 Your letter is still making its way to you.",
          scheduledDeliveryAt: letter.deliveryDate ? new Date(letter.deliveryDate).toISOString() : void 0,
          postmarkCity: letter.postmarkCity || "Central Postal Archive"
        }
      });
    }
    const mapped = await mapLetterDocToResponse(letter, db, req.user);
    res.json({ success: true, letter: mapped });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post("/api/letters/:id/post", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const tokensColl = db.collection("deliveryTokens");
    const eventsColl = db.collection("deliveryEvents");
    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }
    if (!letter) {
      return res.status(404).json({ success: false, error: "Letter not found." });
    }
    if (letter.senderId?.toString() !== req.user.id) {
      return res.status(403).json({ success: false, error: "Access denied: You can only post your own correspondence." });
    }
    if (letter.status !== "DRAFT") return res.status(409).json({ success: false, error: "Letter already sealed." });
    if (!letter.recipientEmail || letter.recipientVerificationMethod === "passphrase" && !letter.secretPassphraseHash) return res.status(400).json({ success: false, error: "Complete recipient and verification details first." });
    const now = /* @__PURE__ */ new Date();
    const deliveryDate = parseCanonicalDelivery(letter.deliveryDate, letter.waitingHours, now.getTime());
    const posted = await lettersColl.updateOne(
      { _id: letter._id, status: "DRAFT" },
      {
        $set: {
          deliveryDate,
          scheduledDeliveryAt: deliveryDate,
          status: "SCHEDULED",
          postedAt: now,
          updatedAt: now
        }
      }
    );
    if (!posted.modifiedCount) return res.status(409).json({ success: false, error: "Letter already sealed." });
    letter.deliveryDate = deliveryDate;
    const existingToken = await tokensColl.findOne({ letterId: letter._id });
    let rawDeliveryToken = readDeliveryToken(existingToken) || "";
    if (!existingToken) {
      rawDeliveryToken = crypto7.randomBytes(32).toString("hex");
      const tokenHash = hashSha2562(rawDeliveryToken);
      await tokensColl.insertOne({
        _id: new ObjectId(),
        letterId: letter._id,
        tokenHash,
        rawToken: protectDeliveryToken(rawDeliveryToken, letter._id.toString()),
        expiresAt: new Date(deliveryDate.getTime() + 30 * 864e5),
        createdAt: now
      });
    }
    await eventsColl.insertOne({
      _id: new ObjectId(),
      letterId: letter._id,
      eventType: "LETTER_POSTED",
      metadata: { trackingCode: letter.trackingCode },
      createdAt: now
    });
    const updated = await lettersColl.findOne({ _id: letter._id });
    const mapped = await mapLetterDocToResponse(updated, db, req.user);
    const recipientsColl = db.collection("letterRecipients");
    const recipientDoc = await recipientsColl.findOne({ letterId: letter._id });
    const senderEmail = (letter.senderEmail || req.user.email).toLowerCase();
    const senderName = letter.senderName || req.user?.fullName || "Correspondent";
    const recipientEmail = (recipientDoc?.email || letter.recipientEmail || "").toLowerCase();
    const recipientName = recipientDoc?.displayName || letter.recipientName || "Recipient";
    const arrivalDate = new Date(letter.deliveryDate || letter.scheduledDeliveryAt || now);
    const scheduledArrivalFormatted = arrivalDate.toLocaleString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short"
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
          archiveUrl
        });
        logEmailDispatch({
          type: "SENDER_DISPATCH",
          to: senderEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: sRes.success ? "SENT" : "FAILED",
          error: sRes.error
        });
      } catch (err) {
        logEmailDispatch({
          type: "SENDER_DISPATCH",
          to: senderEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: "FAILED",
          error: err.message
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
          recipientUrl
        });
        logEmailDispatch({
          type: "RECIPIENT_DISPATCH",
          to: recipientEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: rRes.success ? "SENT" : "FAILED",
          error: rRes.error
        });
      } catch (err) {
        logEmailDispatch({
          type: "RECIPIENT_DISPATCH",
          to: recipientEmail,
          letterId: letter._id.toString(),
          dispatchRef: letter.trackingCode,
          status: "FAILED",
          error: err.message
        });
      }
    }
    res.json({
      success: true,
      letter: mapped,
      trackingCode: letter.trackingCode,
      deliveryToken: rawDeliveryToken || void 0
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.put("/api/letters/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const recipientsColl = db.collection("letterRecipients");
    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }
    if (!letter) {
      return res.status(404).json({ success: false, error: "Letter not found." });
    }
    if (letter.senderId?.toString() !== req.user.id) {
      return res.status(403).json({ success: false, error: "Access denied: You can only edit your own correspondence." });
    }
    if (letter.status !== "DRAFT") return res.status(409).json({ success: false, error: "A sealed letter cannot be modified." });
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
      verificationMethod,
      passphrase
    } = req.body;
    const updateFields = { updatedAt: /* @__PURE__ */ new Date() };
    if (greeting !== void 0 || salutation !== void 0) updateFields.salutation = greeting ?? salutation;
    if (content !== void 0 || body !== void 0) updateFields.body = content ?? body;
    if (signoff !== void 0) updateFields.signoff = signoff;
    if (templateId !== void 0) updateFields.templateId = templateId;
    if (type !== void 0 || letterType !== void 0) updateFields.letterType = type ?? letterType;
    if (waitingHours !== void 0) updateFields.waitingHours = waitingHours;
    if (scheduledDeliveryAt !== void 0) updateFields.deliveryDate = updateFields.scheduledDeliveryAt = parseCanonicalDelivery(scheduledDeliveryAt, waitingHours);
    if (verificationMethod !== void 0) {
      if (!["otp", "passphrase", "open"].includes(verificationMethod)) return res.status(400).json({ success: false, error: "Invalid verification method." });
      updateFields.recipientVerificationMethod = verificationMethod;
    }
    if (passphrase !== void 0) {
      if (typeof passphrase !== "string" || passphrase.trim().length < 4 || Buffer.byteLength(passphrase) > 72) return res.status(400).json({ success: false, error: "Invalid passphrase." });
      updateFields.secretPassphraseHash = await bcrypt2.hash(passphrase.trim().toLowerCase(), 12);
    }
    if (recipientEmail !== void 0) updateFields.recipientEmail = String(recipientEmail).trim().toLowerCase();
    if (recipientName !== void 0) updateFields.recipientName = String(recipientName).trim();
    await lettersColl.updateOne({ _id: letter._id, status: "DRAFT" }, { $set: protectLetterFields(letter._id.toString(), updateFields) });
    if (recipientName || recipientEmail) {
      const recipientUpdate = {};
      if (recipientName) recipientUpdate.displayName = recipientName;
      if (recipientEmail) recipientUpdate.email = recipientEmail.toLowerCase();
      await recipientsColl.updateOne({ letterId: letter._id }, { $set: recipientUpdate });
    }
    const updated = await lettersColl.findOne({ _id: letter._id });
    const mapped = await mapLetterDocToResponse(updated, db, req.user);
    res.json({ success: true, letter: mapped });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.delete("/api/letters/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const recipientsColl = db.collection("letterRecipients");
    const tokensColl = db.collection("deliveryTokens");
    let letter = null;
    try {
      letter = await lettersColl.findOne({ _id: new ObjectId(id) });
    } catch {
      letter = await lettersColl.findOne({ trackingCode: id });
    }
    if (!letter) {
      return res.status(404).json({ success: false, error: "Letter not found." });
    }
    if (letter.senderId?.toString() !== req.user.id) {
      return res.status(403).json({ success: false, error: "Access denied: You can only delete your own correspondence." });
    }
    await lettersColl.deleteOne({ _id: letter._id });
    await recipientsColl.deleteMany({ letterId: letter._id });
    await tokensColl.deleteMany({ letterId: letter._id });
    res.json({ success: true, message: "Correspondence removed." });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
async function resolveLetterFromToken(rawToken, db) {
  if (typeof rawToken !== "string" || rawToken.length > 256 || !rawToken.trim()) return null;
  const cleanToken = rawToken.trim();
  const hash = hashSha2562(cleanToken);
  const tokens = db.collection("deliveryTokens");
  const letters = db.collection("letters");
  const valid = { $or: [{ expiresAt: { $gt: /* @__PURE__ */ new Date() } }, { expiresAt: null }, { expiresAt: { $exists: false } }], revoked: { $ne: true } };
  let tokenRec = await tokens.findOne({ tokenHash: hash, ...valid });
  let legacyAlias = false;
  let letter = null;
  if (tokenRec) {
    letter = await letters.findOne({ _id: ObjectId.isValid(tokenRec.letterId) ? new ObjectId(tokenRec.letterId) : tokenRec.letterId });
    legacyAlias = !/^[a-f0-9]{64}$/i.test(cleanToken);
  } else {
    legacyAlias = true;
    tokenRec = await tokens.findOne({ $and: [{ $or: [{ tokenHash: cleanToken }, { rawToken: cleanToken }] }, valid] });
    if (tokenRec) letter = await letters.findOne({ _id: ObjectId.isValid(tokenRec.letterId) ? new ObjectId(tokenRec.letterId) : tokenRec.letterId });
    if (!letter) {
      letter = await letters.findOne({ $or: [{ trackingCode: cleanToken }, ...ObjectId.isValid(cleanToken) ? [{ _id: new ObjectId(cleanToken) }] : []] });
      if (letter) {
        const ref = { $in: [letter._id, letter._id.toString()] };
        tokenRec = await tokens.findOne({ letterId: ref, ...valid });
        if (!tokenRec && await tokens.findOne({ letterId: ref })) return null;
      }
    }
  }
  if (!letter || letter.status === "DRAFT") return null;
  const recipient = await db.collection("letterRecipients").findOne({ letterId: { $in: [letter._id, letter._id.toString()] } });
  return { letter, recipient, tokenRec, legacyAlias, tokenHash: tokenRec?.tokenHash || hash, verificationMethod: requiredVerification(letter, recipient, legacyAlias) };
}
function isRecipientSessionVerified(req, letterId, tokenHash) {
  const candidate = req.cookies?.["oldletters_rcpt_" + letterId] || req.headers["x-recipient-token"];
  return typeof candidate === "string" && verifyRecipientSession(candidate, letterId, tokenHash);
}
app.post("/api/correspondence/reply-target", requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    if (typeof req.body?.token !== "string") return res.status(400).json({ success: false, error: "A letter reference is required." });
    const resolved = await resolveLetterFromToken(req.body.token, db);
    if (!resolved) return res.status(404).json({ success: false, error: "Reply unavailable." });
    const { letter, recipient, tokenHash, verificationMethod } = resolved;
    const arrived = deliveryArrived(letter, resolveDeliveryDate(letter).ms, Date.now());
    const verified = verificationMethod === "open" || isRecipientSessionVerified(req, letter._id.toString(), tokenHash);
    if (!canOfferReply(letter, recipient?.email || letter.recipientEmail || "", req.user.email || "", Boolean(req.user.emailVerified), arrived, verified)) {
      return res.status(403).json({ success: false, error: "Reply requires the intended recipient\u2019s verified account, an opened letter and sender permission." });
    }
    res.json({ success: true, recipientName: letter.senderName || "Correspondent", recipientEmail: letter.senderEmail });
  } catch {
    res.status(500).json({ success: false, error: "Could not prepare the reply. Please try again." });
  }
});
app.get(["/api/delivery/token/:token", "/api/letter/:token"], async (req, res) => {
  try {
    const rawToken = req.params.token;
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const usersColl = db.collection("users");
    const paidFeaturesColl = db.collection("paidFeatures");
    const resolved = await resolveLetterFromToken(rawToken, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: "Correspondence not found or delivery link expired." });
    }
    const { letter, recipient, tokenHash, legacyAlias, verificationMethod } = resolved;
    if (letter.oneTimeRead && letter.oneTimeConsumedAt) return res.status(410).json({ success: false, error: "This one-time letter has already been opened." });
    if (letter.status === "CANCELLED") {
      return res.status(410).json({
        success: false,
        error: "This correspondence has been recalled or cancelled by the sender.",
        status: "CANCELLED"
      });
    }
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const { date: deliveryDate, ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter, deliveryTimeMs, nowMs);
    const remainingMs = isArrived ? 0 : Math.max(0, deliveryTimeMs - nowMs);
    const remainingSeconds = isArrived ? 0 : Math.max(1, Math.ceil(remainingMs / 1e3));
    const remainingHours = isArrived ? 0 : Math.ceil(remainingMs / (1e3 * 60 * 60));
    if (isArrived && (letter.status === "SCHEDULED" || letter.status === "IN TRANSIT" || letter.status === "IN_TRANSIT" || letter.status === "DRAFT")) {
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { status: "DELIVERED", deliveredAt: letter.deliveredAt || now, updatedAt: now } }
      );
      letter.status = "DELIVERED";
    }
    const rawEmail = recipient?.email || letter.recipientEmail || "";
    const maskedEmail = rawEmail.replace(/(?<=.).(?=.*@)/g, "*");
    let senderDisplayName = letter.senderName || "A correspondent";
    if ((!letter.senderName || letter.senderName === "Correspondent") && letter.senderId) {
      try {
        const senderDoc = await usersColl.findOne({ _id: new ObjectId(letter.senderId) });
        if (senderDoc?.fullName) {
          senderDisplayName = senderDoc.fullName;
        }
      } catch {
      }
    }
    const isVerifiedSession = isArrived && isRecipientSessionVerified(req, letter._id.toString(), tokenHash);
    const isAuthorizedToRead = !letter.oneTimeRead && (isVerifiedSession || verificationMethod === "open");
    if (!isArrived) {
      return res.json({
        success: true,
        isSealed: true,
        isArrived: false,
        canUnseal: false,
        isVerified: false,
        metadata: {
          trackingCode: letter.trackingCode,
          senderName: legacyAlias ? "A correspondent" : senderDisplayName,
          recipientName: legacyAlias ? "Recipient" : recipient?.displayName || letter.recipientName || "Recipient",
          recipientEmailMasked: legacyAlias ? "***" : maskedEmail,
          verificationMethod,
          status: "IN TRANSIT",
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
          openWhen: !legacyAlias && isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : void 0,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId || "ivory",
          postmarkCity: letter.postmarkCity || "Central Postal Archive"
        }
      });
    }
    if (isAuthorizedToRead) {
      const openedLetter = readLetterFields(letter);
      const recipientAccessToken = signRecipientSession(letter._id.toString(), tokenHash);
      const secure = getCookieSecurity(req);
      res.cookie(`oldletters_rcpt_${letter._id.toString()}`, recipientAccessToken, {
        httpOnly: true,
        secure,
        sameSite: "lax",
        maxAge: 2 * 3600 * 1e3,
        path: "/"
      });
      if (letter.status === "DELIVERED") {
        await lettersColl.updateOne(
          { _id: letter._id, status: "DELIVERED" },
          { $set: { status: "OPENED", openedAt: now, updatedAt: now } }
        );
        letter.status = "OPENED";
      }
      const paidList = await paidFeaturesColl.find({
        letterId: letter._id.toString(),
        status: "UNLOCKED"
      }).toArray();
      const paymentsColl = db.collection("payments");
      const mediaColl = db.collection("mediaMetadata");
      const approvedPayment = await paymentsColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...letter.trackingCode ? [{ letterId: letter.trackingCode }] : [],
          ...letter.mediaPaymentId ? [{ paymentId: letter.mediaPaymentId }] : [],
          ...letter.personalMessage?.paymentId ? [{ paymentId: letter.personalMessage.paymentId }] : []
        ],
        status: "APPROVED"
      });
      const approvedMedia = await mediaColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...letter.mediaStorageKey ? [{ storageKey: letter.mediaStorageKey }] : [],
          ...letter.personalMessage?.mediaStorageKey ? [{ storageKey: letter.personalMessage.mediaStorageKey }] : [],
          ...approvedPayment ? [{ paymentId: approvedPayment._id.toString() }, { paymentId: approvedPayment.paymentId }] : []
        ],
        mediaStatus: "APPROVED"
      });
      const personalMessage = approvedPayment && approvedMedia && approvedMedia.mediaStatus === "APPROVED" ? {
        mediaType: approvedMedia.mediaType,
        storageKey: approvedMedia.storageKey,
        mediaStatus: "APPROVED",
        streamUrl: `/api/delivery/media/${rawToken}`
      } : letter.personalMessage?.mediaStatus === "REJECTED" || approvedPayment?.status === "REJECTED" ? {
        mediaStatus: "REJECTED"
      } : null;
      return res.json({
        success: true,
        isSealed: false,
        isArrived: true,
        canUnseal: true,
        isVerified: true,
        recipientAccessToken: testOnly() ? recipientAccessToken : void 0,
        metadata: {
          trackingCode: letter.trackingCode,
          senderName: senderDisplayName,
          recipientName: recipient?.displayName || letter.recipientName || "Recipient",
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
          openWhen: !legacyAlias && isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : void 0,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId || "ivory",
          postmarkCity: letter.postmarkCity || "Central Postal Archive"
        },
        letter: {
          id: letter._id.toString(),
          trackingCode: letter.trackingCode,
          type: letter.letterType,
          allowReply: letter.allowReply === true,
          privateEnvelope: letter.privateEnvelope,
          oneTimeRead: letter.oneTimeRead === true,
          openWhen: isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : void 0,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId,
          senderName: senderDisplayName,
          recipientName: recipient?.displayName || letter.recipientName || "Recipient",
          letterDate: new Date(letter.createdAt).toLocaleDateString("en-US", {
            month: "long",
            day: "numeric",
            year: "numeric"
          }),
          greeting: openedLetter.salutation,
          content: openedLetter.body,
          signoff: openedLetter.signoff,
          signature: openedLetter.signature,
          attachments: openedLetter.attachments || [],
          status: letter.status,
          personalMessage,
          paidFeatures: paidList.map((pf) => pf.featureCode)
        }
      });
    }
    return res.json({
      success: true,
      isSealed: true,
      isArrived: true,
      canUnseal: true,
      isVerified: false,
      metadata: {
        trackingCode: letter.trackingCode,
        senderName: legacyAlias ? "A correspondent" : senderDisplayName,
        recipientName: legacyAlias ? "Recipient" : recipient?.displayName || letter.recipientName || "Recipient",
        recipientEmailMasked: legacyAlias ? "***" : maskedEmail,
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
        openWhen: !legacyAlias && isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : void 0,
        sealStyle: sealStyle(letter.sealStyle),
        stampStyle: stampStyle(letter.stampStyle),
        templateId: letter.templateId || "ivory",
        postmarkCity: letter.postmarkCity || "Central Postal Archive"
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post(["/api/delivery/request-otp", "/api/recipient/request-otp"], async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ success: false, error: "Delivery token required." });
    }
    const db = await getDb();
    const otpColl = db.collection("otpCodes");
    const eventsColl = db.collection("deliveryEvents");
    const resolved = await resolveLetterFromToken(token, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: "Correspondence not found." });
    }
    const { letter, recipient, tokenHash, legacyAlias, verificationMethod } = resolved;
    if (letter.status === "CANCELLED") return res.status(410).json({ success: false, error: "Letter cancelled." });
    if (verificationMethod !== "otp") return res.status(400).json({ success: false, error: "This correspondence does not use email verification." });
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const { date: deliveryDate, ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter, deliveryTimeMs, nowMs);
    const remainingMs = isArrived ? 0 : Math.max(0, deliveryTimeMs - nowMs);
    const remainingHours = Math.ceil(remainingMs / (1e3 * 60 * 60));
    if (!isArrived) {
      return res.status(403).json({
        success: false,
        error: `This correspondence is still sealed in transit. Scheduled arrival is ${deliveryDate.toUTCString()} (${remainingHours} hours remaining). Verification codes cannot be dispatched before the scheduled arrival time.`
      });
    }
    const recipientEmail = recipient?.email || letter.recipientEmail;
    if (!recipientEmail) {
      return res.status(400).json({ success: false, error: "Recipient address not registered." });
    }
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:recipient_otp:${clientIp}`, 20, 15 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many verification requests from this network. Please wait a few minutes." });
    }
    const letterAllowed = await checkDistributedRateLimit(req, res, `recipient_otp:${letter._id.toString()}`, 5, 15 * 60 * 1e3);
    if (!letterAllowed) {
      return res.status(429).json({ success: false, error: "Too many OTP requests. Please wait 15 minutes." });
    }
    if (!isEmailConfigured() && !testOnly()) return res.status(503).json({ success: false, error: "Email verification temporarily unavailable." });
    const otpCode = await issueOtp(db, "delivery", letter._id.toString(), recipientEmail, new Date(Date.now() + 10 * 6e4), letter._id);
    await eventsColl.insertOne({
      _id: new ObjectId(),
      letterId: letter._id,
      eventType: "OTP_SENT",
      metadata: { recipientEmail },
      createdAt: /* @__PURE__ */ new Date()
    });
    if (isEmailConfigured()) {
      const mailed = await sendMail({
        to: recipientEmail,
        subject: "Your letter has arrived \u2014 OLD-LETTERS Verification Code",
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
        `
      });
      if (!mailed.success) return res.status(503).json({ success: false, error: "Email dispatch failed. Please try again." });
    }
    const isProdEnv = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
    res.json({
      success: true,
      message: "Verification code dispatched to recipient email.",
      devOtpHint: !isEmailConfigured() && testOnly() ? otpCode : void 0
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post(["/api/delivery/verify", "/api/delivery/verify/:token", "/api/delivery/verify-otp", "/api/recipient/verify", "/api/recipient/verify/:token", "/api/recipient/verify-otp", "/api/recipient/passphrase", "/api/letters/verify/:token", "/api/letters/:token/verify"], async (req, res) => {
  try {
    const rawToken = req.params.token || req.body.token;
    const bodyWithToken = { ...req.body, token: rawToken };
    const parseResult = RecipientVerifySchema.safeParse(bodyWithToken);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: parseResult.error.issues.map((e) => e.message).join(", ")
      });
    }
    const { token, otp, passphrase } = parseResult.data;
    const requestedMethod = parseResult.data.verificationMethod || (otp ? "otp" : passphrase ? "passphrase" : "open");
    const db = await getDb();
    const lettersColl = db.collection("letters");
    const recipientsColl = db.collection("letterRecipients");
    const otpColl = db.collection("otpCodes");
    const eventsColl = db.collection("deliveryEvents");
    const paidFeaturesColl = db.collection("paidFeatures");
    const usersColl = db.collection("users");
    const resolved = await resolveLetterFromToken(token, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: "Correspondence not found or link expired." });
    }
    const { letter, recipient, tokenHash, verificationMethod } = resolved;
    if (letter.oneTimeRead && letter.oneTimeConsumedAt) return res.status(410).json({ success: false, error: "This one-time letter has already been opened." });
    if (letter.status === "CANCELLED") return res.status(410).json({ success: false, error: "Letter cancelled." });
    if (requestedMethod !== verificationMethod) return res.status(403).json({ success: false, error: "Required recipient verification method must be used." });
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:delivery_verify:${clientIp}`, 30, 15 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many verification attempts from this network. Please wait 15 minutes." });
    }
    const letterAllowed = await checkDistributedRateLimit(req, res, `verify_attempt:${letter._id.toString()}`, 10, 15 * 60 * 1e3);
    if (!letterAllowed) {
      return res.status(429).json({ success: false, error: "Too many verification attempts for this correspondence. Please wait 15 minutes." });
    }
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const { date: deliveryDate, ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter, deliveryTimeMs, nowMs);
    const remainingMs = isArrived ? 0 : Math.max(0, deliveryTimeMs - nowMs);
    const remainingHours = Math.ceil(remainingMs / (1e3 * 60 * 60));
    if (!isArrived) {
      return res.status(403).json({
        success: false,
        error: `This correspondence is still sealed in transit. Scheduled arrival is ${deliveryDate.toUTCString()} (${remainingHours} hours remaining). The wax seal cannot be broken before the appointed hour.`
      });
    }
    let isVerified = false;
    if (verificationMethod === "open") {
      isVerified = true;
    } else if (verificationMethod === "otp") {
      if (!await consumeOtp(db, "delivery", letter._id.toString(), String(otp || "").trim(), { letterId: { $in: [letter._id, letter._id.toString()] } })) {
        return res.status(401).json({ success: false, error: "Incorrect, expired or already used verification code." });
      }
      isVerified = true;
    } else if (verificationMethod === "passphrase") {
      const inputPassphrase = String(passphrase || "").trim().toLowerCase();
      if (!letter.secretPassphraseHash) {
        return res.status(400).json({ success: false, error: "No passphrase set on this letter." });
      }
      let match = false;
      if (letter.secretPassphraseHash.startsWith("$2a$") || letter.secretPassphraseHash.startsWith("$2b$")) {
        match = await bcrypt2.compare(inputPassphrase, letter.secretPassphraseHash);
      } else {
        match = hashSha2562(inputPassphrase) === letter.secretPassphraseHash;
      }
      if (match) {
        isVerified = true;
      } else {
        return res.status(401).json({ success: false, error: "Incorrect cipher passphrase." });
      }
    }
    if (isVerified) {
      const openedLetter = readLetterFields(letter);
      await lettersColl.updateOne(
        { _id: letter._id },
        {
          $set: {
            status: "OPENED",
            openedAt: now,
            updatedAt: now
          }
        }
      );
      if (recipient) {
        await recipientsColl.updateOne({ _id: recipient._id }, { $set: { verifiedAt: now } });
      }
      for (const event of [
        { eventType: "RECIPIENT_VERIFIED", metadata: { method: verificationMethod } },
        { eventType: "LETTER_OPENED" }
      ]) {
        const eventKey = { letterId: letter._id, eventType: event.eventType };
        try {
          await eventsColl.updateOne(
            eventKey,
            { $setOnInsert: { ...eventKey, ...event.metadata ? { metadata: event.metadata } : {}, createdAt: now } },
            { upsert: true }
          );
        } catch (err) {
          if (err?.code !== 11e3 || !await eventsColl.findOne(eventKey)) throw err;
        }
      }
      const paidList = await (await paidFeaturesColl.find({
        letterId: letter._id.toString(),
        status: "UNLOCKED"
      })).toArray();
      let senderDisplayName = letter.senderName || "A correspondent";
      if ((!letter.senderName || letter.senderName === "Correspondent") && letter.senderId) {
        try {
          const senderDoc = await usersColl.findOne({ _id: new ObjectId(letter.senderId) });
          if (senderDoc?.fullName) {
            senderDisplayName = senderDoc.fullName;
          }
        } catch {
        }
      }
      const recipientAccessToken = signRecipientSession(letter._id.toString(), tokenHash);
      const secure = getCookieSecurity(req);
      res.cookie(`oldletters_rcpt_${letter._id.toString()}`, recipientAccessToken, {
        httpOnly: true,
        secure,
        sameSite: "lax",
        maxAge: 2 * 3600 * 1e3,
        path: "/"
      });
      const paymentsColl = db.collection("payments");
      const mediaColl = db.collection("mediaMetadata");
      const approvedPayment = await paymentsColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...letter.trackingCode ? [{ letterId: letter.trackingCode }] : [],
          ...letter.mediaPaymentId ? [{ paymentId: letter.mediaPaymentId }, { _id: ObjectId.isValid(letter.mediaPaymentId) ? new ObjectId(letter.mediaPaymentId) : letter.mediaPaymentId }] : [],
          ...letter.personalMessage?.paymentId ? [{ paymentId: letter.personalMessage.paymentId }] : []
        ],
        status: "APPROVED"
      });
      const approvedMedia = await mediaColl.findOne({
        $or: [
          { letterId: letter._id.toString() },
          ...letter.mediaStorageKey ? [{ storageKey: letter.mediaStorageKey }] : [],
          ...letter.personalMessage?.mediaStorageKey ? [{ storageKey: letter.personalMessage.mediaStorageKey }] : [],
          ...approvedPayment ? [{ paymentId: approvedPayment._id.toString() }, { paymentId: approvedPayment.paymentId }] : []
        ],
        mediaStatus: "APPROVED"
      });
      const personalMessage = approvedPayment && approvedMedia && approvedMedia.mediaStatus === "APPROVED" ? {
        mediaType: approvedMedia.mediaType,
        storageKey: approvedMedia.storageKey,
        mediaStatus: "APPROVED",
        streamUrl: `/api/delivery/media/${token}`
      } : letter.personalMessage?.mediaStatus === "REJECTED" || approvedPayment?.status === "REJECTED" ? {
        mediaStatus: "REJECTED"
      } : null;
      if (letter.oneTimeRead) {
        const claim = await lettersColl.updateOne({ _id: letter._id, oneTimeRead: true, oneTimeConsumedAt: { $exists: false } }, { $set: { oneTimeConsumedAt: /* @__PURE__ */ new Date() } });
        if (claim.modifiedCount !== 1) return res.status(410).json({ success: false, error: "This one-time letter has already been opened." });
      }
      return res.json({
        success: true,
        recipientAccessToken: testOnly() ? recipientAccessToken : void 0,
        letter: {
          id: letter._id.toString(),
          trackingCode: letter.trackingCode,
          type: letter.letterType,
          allowReply: letter.allowReply === true,
          privateEnvelope: letter.privateEnvelope,
          oneTimeRead: letter.oneTimeRead === true,
          openWhen: isOpenWhenPrompt(letter.openWhen) ? letter.openWhen : void 0,
          sealStyle: sealStyle(letter.sealStyle),
          stampStyle: stampStyle(letter.stampStyle),
          templateId: letter.templateId,
          senderName: senderDisplayName,
          recipientName: recipient?.displayName || letter.recipientName || "Recipient",
          letterDate: new Date(letter.createdAt).toLocaleDateString("en-US", {
            month: "long",
            day: "numeric",
            year: "numeric"
          }),
          greeting: openedLetter.salutation,
          content: openedLetter.body,
          signoff: openedLetter.signoff,
          signature: openedLetter.signature,
          attachments: openedLetter.attachments || [],
          status: "OPENED",
          personalMessage,
          paidFeatures: paidList.map((pf) => pf.featureCode)
        }
      });
    }
    res.status(403).json({ success: false, error: "Verification failed." });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
async function runDeliveryScheduler(db) {
  const now = /* @__PURE__ */ new Date();
  const lettersColl = db.collection("letters");
  const recipientsColl = db.collection("letterRecipients");
  const tokensColl = db.collection("deliveryTokens");
  const eventsColl = db.collection("deliveryEvents");
  const otpColl = db.collection("otpCodes");
  const processed = {
    halfwayCount: 0,
    preArrivalCount: 0,
    deliveredCount: 0,
    deliveredLetters: []
  };
  const halfwayCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1e3);
  const preArrivalCutoff = new Date(now.getTime() + 30 * 60 * 1e3);
  const activeScheduledLetters = await lettersColl.find({
    status: "SCHEDULED",
    $or: [
      { deliveryDate: { $gt: now, $lte: preArrivalCutoff } },
      { deliveryDate: { $gt: preArrivalCutoff }, postedAt: { $lte: halfwayCutoff } },
      {
        deliveryDate: { $gt: preArrivalCutoff },
        postedAt: { $exists: false },
        createdAt: { $lte: halfwayCutoff }
      },
      { deliveryDate: { $exists: false }, scheduledDeliveryAt: { $gt: now, $lte: preArrivalCutoff } },
      {
        deliveryDate: { $exists: false },
        scheduledDeliveryAt: { $gt: preArrivalCutoff },
        postedAt: { $lte: halfwayCutoff }
      },
      {
        deliveryDate: { $exists: false },
        scheduledDeliveryAt: { $gt: preArrivalCutoff },
        postedAt: { $exists: false },
        createdAt: { $lte: halfwayCutoff }
      }
    ]
  }).toArray();
  async function recordEvent(letterId, eventType) {
    try {
      await eventsColl.updateOne({ letterId, eventType }, { $setOnInsert: { letterId, eventType, createdAt: /* @__PURE__ */ new Date() } }, { upsert: true });
    } catch (err) {
      if (err?.code !== 11e3) throw err;
    }
  }
  async function recipientContext(letter) {
    const recipient = await recipientsColl.findOne({ letterId: { $in: [letter._id, letter._id.toString()] } });
    const token = await tokensColl.findOne({ letterId: { $in: [letter._id, letter._id.toString()] }, revoked: { $ne: true }, $or: [{ expiresAt: { $gt: /* @__PURE__ */ new Date() } }, { expiresAt: null }, { expiresAt: { $exists: false } }] });
    const previousToken = token || await tokensColl.findOne({ letterId: { $in: [letter._id, letter._id.toString()] } });
    const raw = token ? readDeliveryToken(token) : !previousToken ? letter.trackingCode : null;
    return {
      recipientEmail: (recipient?.email || letter.recipientEmail || "").toLowerCase(),
      recipientName: recipient?.displayName || letter.recipientName || "Recipient",
      recipientUrl: raw ? `${APP_URL}/letter/${encodeURIComponent(raw)}` : null
    };
  }
  const formatDate = (d) => d.toLocaleString("en-US", { month: "long", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  for (const letter of activeScheduledLetters) {
    try {
      const { date: deliveryDate, ms: deliveryTimeMs } = resolveDeliveryDate(letter);
      if (!Number.isFinite(deliveryTimeMs) || now.getTime() >= deliveryTimeMs) continue;
      const postedAt = new Date(letter.postedAt || letter.createdAt);
      if (!await lettersColl.findOne({ _id: letter._id, status: "SCHEDULED" })) continue;
      const rcpt = await recipientContext(letter);
      const scheduledArrivalFormatted = formatDate(deliveryDate);
      const trackingCode = letter.trackingCode;
      const letterId = letter._id.toString();
      const senderEmail = (letter.senderEmail || "").toLowerCase();
      if (+now - +postedAt >= 24 * 36e5 && !await eventsColl.findOne({ letterId: letter._id, eventType: "HALFWAY_EMAIL_SENT" })) {
        const senderState = senderEmail ? await dispatchWithRetry(
          db,
          letterId,
          "halfway-sender",
          deliveryDate,
          () => sendHalfwaySenderEmail({ senderEmail, senderName: letter.senderName || "Correspondent", recipientName: rcpt.recipientName, trackingCode, scheduledArrivalFormatted, archiveUrl: `${APP_URL}/archive` }),
          now
        ) : "sent";
        const recipientState = rcpt.recipientEmail && rcpt.recipientUrl ? await dispatchWithRetry(
          db,
          letterId,
          "halfway-recipient",
          deliveryDate,
          () => sendHalfwayRecipientEmail({ recipientEmail: rcpt.recipientEmail, recipientName: rcpt.recipientName, trackingCode, scheduledArrivalFormatted, recipientUrl: rcpt.recipientUrl }),
          now
        ) : "sent";
        if (senderState === "sent" && recipientState === "sent") {
          await recordEvent(letter._id, "HALFWAY_EMAIL_SENT");
          processed.halfwayCount++;
        }
      }
      if (deliveryTimeMs - now.getTime() <= 30 * 6e4 && letter.recipientVerificationMethod === "otp" && rcpt.recipientEmail && rcpt.recipientUrl && !await eventsColl.findOne({ letterId: letter._id, eventType: "PRE_ARRIVAL_NOTICE_SENT" })) {
        const state = await dispatchWithRetry(db, letterId, "pre-arrival", deliveryDate, async () => {
          const otpCode = await issueOtp(db, "delivery", letterId, rcpt.recipientEmail, new Date(deliveryTimeMs + 36e5), letter._id);
          return sendPreArrivalOtpRecipientEmail({ recipientEmail: rcpt.recipientEmail, recipientName: rcpt.recipientName, trackingCode, otpCode, scheduledArrivalFormatted, recipientUrl: rcpt.recipientUrl });
        }, now);
        if (state === "sent") {
          await recordEvent(letter._id, "PRE_ARRIVAL_NOTICE_SENT");
          processed.preArrivalCount++;
        }
      }
    } catch {
      console.warn("[OLD-LETTERS Scheduler] Scheduled message attempt deferred.");
    }
  }
  const candidateScheduledLetters = await lettersColl.find({
    status: { $in: ["SCHEDULED", "IN TRANSIT", "IN_TRANSIT"] },
    $or: [
      { deliveryDate: { $lte: now } },
      { deliveryDate: { $exists: false }, scheduledDeliveryAt: { $lte: now } },
      { deliveryDate: { $exists: false }, scheduledDeliveryAt: { $exists: false }, createdAt: { $lte: now } }
    ]
  }).toArray();
  for (const letter of candidateScheduledLetters) {
    if (!deliveryArrived(letter, resolveDeliveryDate(letter).ms, +now)) continue;
    const updated = await lettersColl.updateOne(
      { _id: letter._id, status: { $in: ["SCHEDULED", "IN TRANSIT", "IN_TRANSIT"] } },
      { $set: { status: "DELIVERED", deliveredAt: now, updatedAt: now, arrivalDispatchPending: true, arrivalDispatchExpiresAt: new Date(+now + 7 * 864e5) } }
    );
    if (updated.modifiedCount === 1) {
      processed.deliveredCount++;
      processed.deliveredLetters.push({ id: letter._id.toString() });
      try {
        await recordEvent(letter._id, "LETTER_DELIVERED");
      } catch {
        console.warn("[OLD-LETTERS Scheduler] Delivery event recording deferred.");
      }
    }
  }
  const pending2 = await lettersColl.find({ arrivalDispatchPending: true, arrivalDispatchExpiresAt: { $gt: now }, status: { $in: ["DELIVERED", "OPENED", "COMPLETED"] } }).limit(50).toArray();
  for (const letter of pending2) {
    try {
      const rcpt = await recipientContext(letter);
      const original = await eventsColl.findOne({ letterId: letter._id, eventType: "RECIPIENT_ARRIVAL_EMAIL_SENT" });
      if (original || !rcpt.recipientEmail || !rcpt.recipientUrl) {
        await lettersColl.updateOne({ _id: letter._id }, { $set: { arrivalDispatchPending: false, arrivalDispatchStatus: original ? "sent" : "unavailable" } });
        continue;
      }
      const mediaType = letter.mediaType || letter.personalMessage?.type || letter.personalMessage?.mediaType;
      const state = await dispatchWithRetry(db, letter._id.toString(), "arrival", new Date(letter.arrivalDispatchExpiresAt), async () => {
        if (!await lettersColl.findOne({ _id: letter._id, status: { $in: ["DELIVERED", "OPENED", "COMPLETED"] }, arrivalDispatchPending: true })) return { success: false };
        return sendArrivalRecipientEmail({
          recipientEmail: rcpt.recipientEmail,
          recipientName: rcpt.recipientName,
          trackingCode: letter.trackingCode,
          arrivalFormatted: formatDate(new Date(letter.deliveredAt || now)),
          recipientUrl: rcpt.recipientUrl,
          requiresOtp: letter.recipientVerificationMethod === "otp",
          hasApprovedMedia: Boolean(letter.hasMediaAttachment && (letter.mediaStatus === "APPROVED" || letter.personalMessage?.mediaStatus === "APPROVED")),
          mediaType: mediaType === "VIDEO" ? "VIDEO" : mediaType === "VOICE" ? "VOICE" : void 0
        });
      }, now);
      if (state === "sent") await recordEvent(letter._id, "RECIPIENT_ARRIVAL_EMAIL_SENT");
      if (state !== "pending") await lettersColl.updateOne({ _id: letter._id }, { $set: { arrivalDispatchPending: false, arrivalDispatchStatus: state } });
    } catch {
      console.warn("[OLD-LETTERS Scheduler] Arrival notification attempt deferred.");
    }
  }
  const mediaRetentionMs = Number(process.env.MEDIA_RETENTION_MS) || 7 * 24 * 3600 * 1e3;
  const mediaRetentionCutoff = new Date(now.getTime() - mediaRetentionMs);
  const mediaMetadataColl = db.collection("mediaMetadata");
  const paymentsColl = db.collection("payments");
  const schedulerStateColl = db.collection("schedulerState");
  const cleanupDay = now.toISOString().slice(0, 10);
  let shouldRunMediaCleanup = false;
  try {
    if (process.env.MEDIA_RETENTION_ENABLED === "1") {
      const claim = await schedulerStateColl.updateOne(
        { _id: "media-retention-cleanup", lastRunDay: { $ne: cleanupDay } },
        { $set: { lastRunDay: cleanupDay, updatedAt: now } },
        { upsert: true }
      );
      shouldRunMediaCleanup = claim.modifiedCount === 1 || claim.upsertedCount === 1;
    }
  } catch (claimErr) {
    if (claimErr?.code !== 11e3) {
      console.warn("[OLD-LETTERS Scheduler] Media cleanup claim notice:", claimErr);
    }
  }
  if (shouldRunMediaCleanup && process.env.MEDIA_RETENTION_ENABLED === "1") {
    try {
      const deliveredPastRetention = await lettersColl.find({
        status: { $in: ["DELIVERED", "OPENED", "COMPLETED"] },
        mediaRetentionProcessedAt: { $exists: false },
        $or: [
          { deliveredAt: { $lte: mediaRetentionCutoff } },
          { deliveryDate: { $lte: mediaRetentionCutoff } }
        ]
      }, { projection: { _id: 1 } }).limit(250).toArray();
      let mediaCleanedCount = 0;
      for (const dLetter of deliveredPastRetention) {
        const activeMedia = await mediaMetadataColl.find({
          letterId: dLetter._id.toString(),
          mediaStatus: { $ne: "DELETED" }
        }).toArray();
        for (const m of activeMedia) {
          if (m.gridFsFileId) {
            try {
              await deleteGridFSFile("letterMedia", m.gridFsFileId);
            } catch {
            }
          }
          await mediaMetadataColl.updateOne(
            { _id: m._id },
            {
              $set: {
                mediaStatus: "DELETED",
                storageKey: "",
                deletedAt: now,
                updatedAt: now
              }
            }
          );
          if (m.paymentId) {
            await paymentsColl.updateOne(
              {
                $or: [
                  { _id: ObjectId.isValid(m.paymentId) ? new ObjectId(m.paymentId) : m.paymentId },
                  { paymentId: m.paymentId }
                ]
              },
              {
                $set: {
                  mediaStatus: "DELETED",
                  mediaStorageKey: null,
                  updatedAt: now
                }
              }
            );
          }
          mediaCleanedCount++;
        }
        await lettersColl.updateOne(
          { _id: dLetter._id, mediaRetentionProcessedAt: { $exists: false } },
          { $set: { mediaRetentionProcessedAt: now } }
        );
      }
      processed.mediaCleanedCount = mediaCleanedCount;
    } catch (mediaCleanupErr) {
      try {
        await schedulerStateColl.updateOne(
          { _id: "media-retention-cleanup", lastRunDay: cleanupDay },
          { $unset: { lastRunDay: "" } }
        );
      } catch {
      }
      console.warn("[OLD-LETTERS Scheduler] Media retention cleanup notice:", mediaCleanupErr);
    }
  }
  return processed;
}
app.get("/api/admin/scheduler-health", requireAdmin, async (req, res) => {
  try {
    const db = await getDb(), now = /* @__PURE__ */ new Date();
    const record = await db.collection("schedulerState").findOne({ _id: "delivery-health" });
    const lastSuccess = record?.lastSuccessAt ? +new Date(record.lastSuccessAt) : 0;
    const lastFailure = record?.lastFailureAt ? +new Date(record.lastFailureAt) : 0;
    const due = await db.collection("letters").countDocuments({ status: { $in: ["SCHEDULED", "IN TRANSIT", "IN_TRANSIT"] }, deliveryDate: { $lte: now } });
    const pending2 = await db.collection("letters").countDocuments({ arrivalDispatchPending: true, arrivalDispatchExpiresAt: { $gt: now } });
    res.set("Cache-Control", "no-store").json({
      success: true,
      status: lastFailure > lastSuccess ? "error" : !lastSuccess ? "unknown" : +now - lastSuccess > 60 * 6e4 ? "late" : "healthy",
      lastSuccessAt: record?.lastSuccessAt,
      lastFailureAt: record?.lastFailureAt,
      lastAttemptAt: record?.lastAttemptAt,
      deliveredLastTick: record?.deliveredLastTick || 0,
      dueLetters: due,
      pendingArrivalEmails: pending2
    });
  } catch {
    return res.status(503).json({ success: false, error: "Scheduler health unavailable." });
  }
});
app.all(["/api/scheduler/tick", "/api/cron/delivery", "/api/internal/delivery/run"], async (req, res) => {
  let heartbeat = null;
  try {
    const expectedSecret = process.env.CRON_SECRET;
    const incomingAuth = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (!testOnly() && (!expectedSecret || expectedSecret.length < 32 || !incomingAuth || !secureEqual(incomingAuth, expectedSecret))) {
      return res.status(401).json({ success: false, error: "Unauthorized cron dispatch." });
    }
    const db = await getDb();
    heartbeat = db.collection("schedulerState");
    let delayed = false;
    try {
      const before = await heartbeat.findOne({ _id: "delivery-health" });
      const lastSuccess = before?.lastSuccessAt ? +new Date(before.lastSuccessAt) : 0;
      delayed = Boolean(lastSuccess && Date.now() - lastSuccess > 60 * 6e4);
      await heartbeat.updateOne({ _id: "delivery-health" }, { $set: { lastAttemptAt: /* @__PURE__ */ new Date() } }, { upsert: true });
    } catch {
    }
    const result = await runDeliveryScheduler(db);
    try {
      await heartbeat.updateOne({ _id: "delivery-health" }, { $set: { lastSuccessAt: /* @__PURE__ */ new Date(), deliveredLastTick: result.deliveredCount } }, { upsert: true });
    } catch {
    }
    res.json({
      success: true,
      endpoint: "/api/scheduler/tick",
      canonical: true,
      method: req.method,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      delayed,
      halfwayCount: result.halfwayCount,
      preArrivalCount: result.preArrivalCount,
      deliveredCount: result.deliveredCount,
      processed: result.deliveredLetters.length
    });
  } catch (err) {
    if (heartbeat) try {
      await heartbeat.updateOne({ _id: "delivery-health" }, { $set: { lastFailureAt: /* @__PURE__ */ new Date() } }, { upsert: true });
    } catch {
    }
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post(["/api/testing/advance-delivery", "/api/delivery/advance"], async (req, res) => {
  if (!testOnly()) return res.status(404).json({ success: false, error: "Not found." });
  try {
    const { token, trackingCode, stage } = req.body;
    const lookup = token || trackingCode;
    if (!lookup) {
      return res.status(400).json({ success: false, error: "Token or tracking code required." });
    }
    const db = await getDb();
    const resolved = await resolveLetterFromToken(lookup, db);
    if (!resolved) {
      return res.status(404).json({ success: false, error: "Correspondence not found." });
    }
    const { letter } = resolved;
    const lettersColl = db.collection("letters");
    let newDeliveryDate = new Date(Date.now() - 60 * 1e3);
    let newPostedAt = letter.postedAt || letter.createdAt;
    if (stage === "halfway" || stage === "24h") {
      newPostedAt = new Date(Date.now() - 25 * 3600 * 1e3);
      newDeliveryDate = new Date(Date.now() + 23 * 3600 * 1e3);
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { postedAt: newPostedAt, deliveryDate: newDeliveryDate, scheduledDeliveryAt: newDeliveryDate, status: "SCHEDULED", updatedAt: /* @__PURE__ */ new Date() } }
      );
    } else if (stage === "pre-arrival" || stage === "30m" || stage === "47.5h") {
      newDeliveryDate = new Date(Date.now() + 20 * 60 * 1e3);
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { deliveryDate: newDeliveryDate, scheduledDeliveryAt: newDeliveryDate, status: "SCHEDULED", updatedAt: /* @__PURE__ */ new Date() } }
      );
    } else {
      await lettersColl.updateOne(
        { _id: letter._id },
        { $set: { deliveryDate: newDeliveryDate, scheduledDeliveryAt: newDeliveryDate, status: "SCHEDULED", updatedAt: /* @__PURE__ */ new Date() } }
      );
    }
    const schedulerResult = await runDeliveryScheduler(db);
    res.json({
      success: true,
      message: `Delivery date advanced for stage '${stage || "arrived"}'. Scheduler processed successfully.`,
      deliveryDate: newDeliveryDate.toISOString(),
      trackingCode: letter.trackingCode,
      schedulerResult
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.post(["/api/payments", "/api/payments/create", "/payments", "/payments/create"], requireAuth, async (req, res) => {
  try {
    const parseResult = SubmitPaymentSchema.safeParse(req.body);
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: parseResult.error.issues.map((e) => e.message).join(", ")
      });
    }
    const input = parseResult.data;
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:payment_submit:${clientIp}`, 30, 60 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many payment submissions from this network. Please wait." });
    }
    const userAllowed = await checkDistributedRateLimit(req, res, `user:payment_submit:${req.user.id}`, 20, 60 * 60 * 1e3);
    if (!userAllowed) {
      return res.status(429).json({ success: false, error: "Payment submission quota exceeded. Please wait an hour." });
    }
    if (input.screenshotUrl) {
      const urlCheck = validateScreenshotUrl(input.screenshotUrl);
      if (!urlCheck.valid) {
        return res.status(400).json({ success: false, error: urlCheck.error || "Invalid payment screenshot URL." });
      }
    }
    const db = await getDb();
    const paymentsColl = db.collection("payments");
    const lettersColl = db.collection("letters");
    const eventsColl = db.collection("deliveryEvents");
    const userId2 = req.user.id;
    const userEmail = (req.user.email || "").toLowerCase();
    let letter = null;
    if (input.letterId) {
      const letterConds = [{ trackingCode: input.letterId }];
      if (ObjectId.isValid(input.letterId)) {
        letterConds.unshift({ _id: new ObjectId(input.letterId) });
      } else {
        letterConds.unshift({ _id: input.letterId });
      }
      letter = await lettersColl.findOne({ $or: letterConds });
      if (letter) {
        const isOwner = letter.senderId?.toString() === userId2.toString() || ObjectId.isValid(userId2) && letter.senderId?.toString() === new ObjectId(userId2).toString();
        if (!isOwner) {
          return res.status(403).json({
            success: false,
            error: "Letter ownership verification failed. You may only submit payments for your own correspondence."
          });
        }
      }
    }
    const feature = input.featureCode || input.featureType || input.mediaType;
    if (!feature) return res.status(400).json({ success: false, error: "Select a paid feature." });
    const normalizedMediaType = feature.startsWith("VIDEO") ? "VIDEO" : "VOICE";
    if (feature !== "LIVE_MEETING" && [input.mediaType, input.featureType].filter(Boolean).some((v) => v.startsWith("VIDEO") !== (normalizedMediaType === "VIDEO"))) {
      return res.status(400).json({ success: false, error: "Payment feature fields disagree." });
    }
    const cleanUpi = input.upiReference.trim();
    if (cleanUpi.length < 6) {
      return res.status(400).json({
        success: false,
        error: "A valid UPI reference / UTR number (at least 6 alphanumeric characters) is required."
      });
    }
    const existingPayment = await paymentsColl.findOne({
      upiReference: cleanUpi,
      $or: [
        { userId: userId2.toString() },
        ...ObjectId.isValid(userId2) ? [{ userId: new ObjectId(userId2) }] : []
      ]
    });
    const recipientEmail = (input.recipientEmail || letter?.recipientEmail || "").toLowerCase();
    const recipientName = input.recipientName || letter?.recipientName || "Recipient";
    const senderName = input.senderName || req.user?.fullName || letter?.senderName || "Correspondent";
    const featureType = feature === "LIVE_MEETING" ? "LIVE_MEETING" : normalizedMediaType === "VIDEO" ? "VIDEO_MESSAGE" : "VOICE_MESSAGE";
    if (input.amount !== paymentPrice(featureType) || input.currency !== "INR") return res.status(400).json({ success: false, error: "Payment amount does not match the selected feature." });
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
          currency: existingPayment.currency || "INR",
          paymentMethod: "UPI",
          upiReference: existingPayment.upiReference,
          mediaType: existingPayment.mediaType || normalizedMediaType,
          featureType: existingPayment.featureType || featureType,
          status: existingPayment.status || "PENDING",
          mediaStatus: existingPayment.mediaStatus || "AWAITING_RECORDING",
          mediaStorageKey: existingPayment.mediaStorageKey || null,
          hasMediaAttachment: Boolean(existingPayment.hasMediaAttachment),
          createdAt: existingPayment.createdAt instanceof Date ? existingPayment.createdAt.toISOString() : existingPayment.createdAt,
          updatedAt: existingPayment.updatedAt instanceof Date ? existingPayment.updatedAt.toISOString() : existingPayment.updatedAt
        },
        message: "Existing pending UPI payment reference returned."
      });
    }
    const paymentId = new ObjectId();
    const paymentIdStr = `PAY-${paymentId.toString().slice(-8).toUpperCase()}`;
    const now = /* @__PURE__ */ new Date();
    const paymentRecord = {
      _id: paymentId,
      paymentId: paymentIdStr,
      letterId: letter ? letter._id.toString() : input.letterId || void 0,
      userId: userId2.toString(),
      userEmail,
      senderName,
      recipientEmail,
      recipientName,
      featureType,
      mediaType: normalizedMediaType,
      featureCode: input.featureCode || normalizedMediaType,
      amount: input.amount,
      currency: "INR",
      paymentMethod: "UPI",
      upiReference: cleanUpi,
      status: "PENDING",
      mediaStatus: "AWAITING_RECORDING",
      mediaStorageKey: null,
      hasMediaAttachment: false,
      paymentScreenshotId: protectValue(input.screenshotUrl || void 0, `payment-receipt:${paymentId}`),
      adminNote: null,
      verifiedBy: null,
      verifiedAt: null,
      createdAt: now,
      updatedAt: now
    };
    await paymentsColl.insertOne(paymentRecord);
    if (letter) {
      try {
        await eventsColl.insertOne({
          _id: new ObjectId(),
          letterId: letter._id,
          eventType: "PAYMENT_CREATED",
          metadata: { paymentId: paymentIdStr, amount: input.amount, upiReference: cleanUpi, mediaType: normalizedMediaType },
          createdAt: now
        });
      } catch {
      }
    }
    try {
      const payMailRes = await sendPaymentSubmittedSenderEmail({
        senderEmail: userEmail,
        senderName,
        paymentId: paymentIdStr,
        upiReference: cleanUpi,
        amount: input.amount,
        currency: "INR",
        mediaType: normalizedMediaType,
        recipientName: recipientName || void 0,
        letterReference: letter?.trackingCode || input.letterId || void 0
      });
      logEmailDispatch({
        type: "PAYMENT_SUBMITTED",
        to: userEmail,
        letterId: paymentRecord.letterId || "",
        paymentId: paymentIdStr,
        dispatchRef: paymentIdStr,
        status: payMailRes.success ? "SENT" : "FAILED",
        error: payMailRes.error,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
    } catch (emailErr) {
      logEmailDispatch({
        type: "PAYMENT_SUBMITTED",
        to: userEmail,
        letterId: paymentRecord.letterId || "",
        paymentId: paymentIdStr,
        dispatchRef: paymentIdStr,
        status: "FAILED",
        error: emailErr.message,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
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
        userId: userId2.toString(),
        userEmail,
        senderName,
        recipientEmail,
        recipientName,
        amount: input.amount,
        currency: "INR",
        paymentMethod: "UPI",
        upiReference: cleanUpi,
        mediaType: normalizedMediaType,
        featureType,
        status: "PENDING",
        mediaStatus: "AWAITING_RECORDING",
        mediaStorageKey: null,
        hasMediaAttachment: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString()
      },
      message: "UPI payment submitted. Awaiting administrative verification."
    });
  } catch (err) {
    console.error("[OLD-LETTERS Payment Error]", err);
    if (err?.code === 11e3 || err?.message?.includes("E11000 duplicate key error") || err?.message?.includes("duplicate key")) {
      return res.status(409).json({
        success: false,
        error: "This UPI reference / UTR number has already been registered in the bureau ledger. Please check your transaction reference."
      });
    }
    const isDbUnavailable = err?.message?.includes("Database connection unavailable") || err?.message?.includes("MongoDB Atlas connection unavailable") || err?.message?.includes("MONGODB_URI is missing or invalid") || err?.message?.includes("querySrv") || err?.message?.includes("ENOTFOUND") || err?.message?.includes("ETIMEDOUT") || err?.name === "MongoServerSelectionError" || err?.name === "MongoNetworkError";
    const statusCode = isDbUnavailable ? 503 : 500;
    const clientMsg = isDbUnavailable ? "Payment could not be registered because the payment service is temporarily unavailable. Please try again." : err.message || "Payment submission could not be completed.";
    res.status(statusCode).json({ success: false, error: clientMsg });
  }
});
app.post(["/api/payments/:id/media", "/api/letters/:id/media", "/payments/:id/media", "/letters/:id/media"], requireAuth, async (req, res) => {
  try {
    const rawId = (req.params.id || req.body?.paymentId || "").trim();
    const db = await getDb();
    const paymentsColl = db.collection("payments");
    const lettersColl = db.collection("letters");
    const mediaMetadataColl = db.collection("mediaMetadata");
    const userId2 = req.user.id;
    const now = /* @__PURE__ */ new Date();
    if (!rawId || rawId === "undefined" || rawId === "null") {
      return res.status(400).json({
        success: false,
        error: "A valid payment reference ID is required to link media enclosures."
      });
    }
    const lookupConditions = [
      { paymentId: rawId },
      { paymentId: rawId.toUpperCase() },
      { letterId: rawId },
      { upiReference: rawId },
      { _id: rawId }
    ];
    if (ObjectId.isValid(rawId)) {
      try {
        lookupConditions.unshift({ _id: new ObjectId(rawId) });
      } catch {
      }
    }
    if (req.body?.paymentId && req.body.paymentId !== rawId) {
      const altId = req.body.paymentId.trim();
      lookupConditions.push({ paymentId: altId });
      lookupConditions.push({ paymentId: altId.toUpperCase() });
      if (ObjectId.isValid(altId)) {
        try {
          lookupConditions.push({ _id: new ObjectId(altId) });
        } catch {
        }
      }
    }
    let payment = await paymentsColl.findOne({ $or: lookupConditions });
    if (!payment) {
      payment = await paymentsColl.findOne(
        {
          $or: [
            { userId: userId2.toString() },
            ...ObjectId.isValid(userId2) ? [{ userId: new ObjectId(userId2) }] : [],
            ...req.user?.emailVerified && req.user?.email ? [{ userEmail: req.user.email.toLowerCase(), userId: { $exists: false } }] : []
          ],
          status: "PENDING"
        },
        { sort: { createdAt: -1 } }
      );
    }
    if (!payment) {
      return res.status(404).json({
        success: false,
        error: `Associated payment record not found. Please ensure payment is submitted before uploading media.`
      });
    }
    const isOwner = payment.userId?.toString() === userId2.toString() || ObjectId.isValid(userId2) && payment.userId?.toString() === new ObjectId(userId2).toString();
    const isAdmin = await verifyAdminServerSide(req);
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, error: "Access denied: You can only attach media to your own payment." });
    }
    let buffer = null;
    let mimeType = "audio/webm";
    let durationSeconds = 0;
    if (req.body && req.body.data) {
      const base64Data = req.body.data.replace(/^data:[^;]+;base64,/, "");
      buffer = Buffer.from(base64Data, "base64");
      mimeType = req.body.mimeType || (payment.mediaType === "VIDEO" ? "video/webm" : "audio/webm");
      durationSeconds = Number(req.body.durationSeconds) || 0;
    } else if (Buffer.isBuffer(req.body)) {
      buffer = req.body;
      mimeType = req.headers["content-type"] || (payment.mediaType === "VIDEO" ? "video/webm" : "audio/webm");
    }
    const clientIp = getClientIp(req);
    const ipAllowed = await checkDistributedRateLimit(req, res, `ip:media_upload:${clientIp}`, 30, 60 * 60 * 1e3);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, error: "Too many media uploads from this network. Please wait an hour." });
    }
    const userAllowed = await checkDistributedRateLimit(req, res, `user:media_upload:${userId2}`, 20, 60 * 60 * 1e3);
    if (!userAllowed) {
      return res.status(429).json({ success: false, error: "Media upload quota reached. Please wait an hour." });
    }
    if (!buffer || buffer.length === 0) {
      return res.status(400).json({ success: false, error: "No media binary received in request." });
    }
    if (buffer.length > 25 * 1024 * 1024) {
      return res.status(413).json({ success: false, error: "Media attachment exceeds maximum allowed size (25 MB)." });
    }
    if (durationSeconds > 600) {
      return res.status(400).json({ success: false, error: "Media recording exceeds maximum duration limit of 10 minutes." });
    }
    const sigCheck = validateMediaSignature(buffer);
    if (!sigCheck.valid) {
      return res.status(400).json({ success: false, error: sigCheck.error || "Invalid media signature." });
    }
    mimeType = sigCheck.detectedMime;
    const mediaType = payment.mediaType || (mimeType.toLowerCase().includes("video") ? "VIDEO" : "VOICE");
    const storageKey = `media_${Date.now()}_${crypto7.randomBytes(8).toString("hex")}`;
    const filename = `${storageKey}.${mediaType === "VIDEO" ? "webm" : "webm"}`;
    const gridResult = await uploadGridFSBuffer("letterMedia", filename, buffer, {
      paymentId: payment._id.toString(),
      letterId: payment.letterId || "",
      userId: userId2.toString(),
      mimeType,
      mediaType,
      durationSeconds
    });
    const mediaDoc = {
      _id: new ObjectId(),
      letterId: payment.letterId || "",
      paymentId: payment._id.toString(),
      userId: userId2.toString(),
      mediaType,
      mediaStatus: "PENDING",
      storageKey,
      mimeType,
      fileSize: buffer.length,
      durationSeconds,
      gridFsFileId: gridResult.fileId,
      createdAt: now,
      updatedAt: now
    };
    await mediaMetadataColl.insertOne(mediaDoc);
    await paymentsColl.updateOne(
      { _id: payment._id },
      {
        $set: {
          mediaStorageKey: storageKey,
          hasMediaAttachment: true,
          mediaType,
          mediaStatus: "PENDING",
          updatedAt: now
        }
      }
    );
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
              mediaStatus: "PENDING",
              updatedAt: now
            }
          }
        );
      } catch {
      }
    }
    res.status(201).json({
      success: true,
      storageKey,
      mediaType,
      mediaStatus: "PENDING",
      fileSize: buffer.length,
      durationSeconds,
      paymentId: payment.paymentId || payment._id.toString(),
      message: "Media recording successfully stored in private GridFS vault and linked to payment."
    });
  } catch (err) {
    console.error("[OLD-LETTERS Media Upload Error]", err);
    const isDbUnavailable = err?.message?.includes("Database connection unavailable") || err?.message?.includes("MongoDB Atlas connection unavailable") || err?.message?.includes("GridFS storage unavailable") || err?.message?.includes("MONGODB_URI is missing or invalid") || err?.message?.includes("querySrv") || err?.message?.includes("ENOTFOUND") || err?.message?.includes("ETIMEDOUT") || err?.name === "MongoServerSelectionError" || err?.name === "MongoNetworkError";
    const statusCode = isDbUnavailable ? 503 : 500;
    const clientMsg = isDbUnavailable ? "The postal media vault is temporarily unavailable. Please try again in a few moments." : err.message || "Failed to upload media enclosure.";
    res.status(statusCode).json({ success: false, error: clientMsg });
  }
});
app.get(["/api/admin/media/:storageKey", "/admin/media/:storageKey", "/api/media/:storageKey", "/media/:storageKey"], requireAdmin, async (req, res) => {
  try {
    const storageKey = req.params.storageKey;
    const db = await getDb();
    const mediaColl = db.collection("mediaMetadata");
    const media = await mediaColl.findOne({ storageKey });
    if (!media || !media.gridFsFileId) {
      return res.status(404).json({ success: false, error: "Media file not found in vault." });
    }
    const download = await downloadGridFSBuffer("letterMedia", media.gridFsFileId);
    if (!download) {
      return res.status(404).json({ success: false, error: "Media stream not found in GridFS." });
    }
    res.setHeader("Content-Type", validateMediaSignature(download.buffer).detectedMime || "application/octet-stream");
    res.setHeader("Content-Length", download.buffer.length);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    res.send(download.buffer);
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get(["/api/delivery/media/:token", "/api/delivery/media/:token/:storageKey", "/delivery/media/:token", "/delivery/media/:token/:storageKey"], async (req, res) => {
  try {
    const token = req.params.token;
    const db = await getDb();
    const tokensColl = db.collection("deliveryTokens");
    const lettersColl = db.collection("letters");
    const paymentsColl = db.collection("payments");
    const mediaColl = db.collection("mediaMetadata");
    const resolved = await resolveLetterFromToken(token, db);
    if (!resolved) return res.status(404).json({ success: false, error: "Invalid delivery token." });
    const { letter, tokenHash, verificationMethod } = resolved;
    if (letter.oneTimeRead || letter.privateEnvelope) return res.status(403).json({ success: false, error: "This privacy mode does not support paid voice/video enclosures." });
    if (letter.status === "CANCELLED") return res.status(410).json({ success: false, error: "Letter cancelled." });
    const nowMs = Date.now();
    const { ms: deliveryTimeMs } = resolveDeliveryDate(letter);
    const isArrived = deliveryArrived(letter, deliveryTimeMs, nowMs);
    if (!isArrived) {
      return res.status(403).json({ success: false, error: "Sealed in transit. Media is locked until arrival." });
    }
    if (verificationMethod !== "open") {
      const isVerified = isRecipientSessionVerified(req, letter._id.toString(), tokenHash);
      if (!isVerified) {
        return res.status(403).json({
          success: false,
          error: "Recipient identity verification (OTP or cipher passphrase) required before streaming personal media attachment.",
          verificationRequired: true,
          verificationMethod
        });
      }
    }
    const payment = await paymentsColl.findOne({
      $or: [
        { letterId: letter._id.toString() },
        ...letter.trackingCode ? [{ letterId: letter.trackingCode }] : [],
        ...letter.mediaPaymentId ? [{ paymentId: letter.mediaPaymentId }, { _id: ObjectId.isValid(letter.mediaPaymentId) ? new ObjectId(letter.mediaPaymentId) : letter.mediaPaymentId }] : [],
        ...letter.personalMessage?.paymentId ? [{ paymentId: letter.personalMessage.paymentId }] : []
      ]
    });
    const media = await mediaColl.findOne({
      $or: [
        { letterId: letter._id.toString() },
        ...letter.mediaStorageKey ? [{ storageKey: letter.mediaStorageKey }] : [],
        ...letter.personalMessage?.mediaStorageKey ? [{ storageKey: letter.personalMessage.mediaStorageKey }] : [],
        ...payment ? [{ paymentId: payment._id.toString() }, { paymentId: payment.paymentId }] : []
      ]
    });
    if (!payment || payment.status !== "APPROVED" || !media || media.mediaStatus !== "APPROVED") {
      return res.status(404).json({
        success: false,
        error: "Personal voice/video message was not approved for delivery. Recipient receives letter only."
      });
    }
    if (media.mediaStatus === "DELETED" || !media.gridFsFileId) {
      return res.status(410).json({
        success: false,
        error: "This personal message has expired and been permanently deleted per retention policy."
      });
    }
    const download = await downloadGridFSBuffer("letterMedia", media.gridFsFileId);
    if (!download) {
      return res.status(404).json({ success: false, error: "Media stream not found in GridFS." });
    }
    res.setHeader("Content-Type", validateMediaSignature(download.buffer).detectedMime || "application/octet-stream");
    res.setHeader("Content-Length", download.buffer.length);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    res.send(download.buffer);
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get("/api/user/media/:storageKey", requireAuth, async (req, res) => {
  try {
    const storageKey = req.params.storageKey;
    const db = await getDb();
    const mediaColl = db.collection("mediaMetadata");
    const userId2 = req.user.id;
    const media = await mediaColl.findOne({ storageKey });
    if (!media || !media.gridFsFileId) {
      return res.status(404).json({ success: false, error: "Media recording not found." });
    }
    const isOwner = media.userId?.toString() === userId2.toString() || ObjectId.isValid(userId2) && media.userId?.toString() === new ObjectId(userId2).toString();
    const isAdmin = await verifyAdminServerSide(req);
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, error: "Access denied to this media recording." });
    }
    const download = await downloadGridFSBuffer("letterMedia", media.gridFsFileId);
    if (!download) {
      return res.status(404).json({ success: false, error: "Media file not found in vault." });
    }
    res.setHeader("Content-Type", validateMediaSignature(download.buffer).detectedMime || "application/octet-stream");
    res.setHeader("Content-Length", download.buffer.length);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'");
    res.send(download.buffer);
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get(["/api/payments", "/api/user/payments", "/payments", "/user/payments"], requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const paymentsColl = db.collection("payments");
    const lettersColl = db.collection("letters");
    const userId2 = req.user.id;
    const query = {
      $or: [
        { userId: userId2.toString() },
        ...ObjectId.isValid(userId2) ? [{ userId: new ObjectId(userId2) }] : [],
        ...req.user?.emailVerified && req.user?.email ? [{ userEmail: req.user.email.toLowerCase(), userId: { $exists: false } }] : []
      ]
    };
    const list = await paymentsColl.find(query).sort({ createdAt: -1 }).toArray();
    const featureDescriptions = {
      VOICE: "Audio Epistolary Wax Seal (Voice Message)",
      VIDEO: "Video Epistolary Parchment (Video Message)",
      VOICE_NOTE: "Audio Epistolary Wax Seal (Voice Message)",
      VIDEO_NOTE: "Video Epistolary Parchment (Video Message)",
      LIVE_MEETING: "Bureau Live Dispatch Meeting"
    };
    const enriched = await Promise.all(
      list.map(async (p) => {
        let recipientName = p.recipientName || "Postal Recipient";
        let recipientEmail = p.recipientEmail || "";
        let trackingCode = "OL-BUREAU";
        if (p.letterId) {
          try {
            const letter = await lettersColl.findOne({
              $or: [
                { _id: ObjectId.isValid(p.letterId) ? new ObjectId(p.letterId) : p.letterId },
                { trackingCode: p.letterId }
              ]
            });
            if (letter) {
              recipientName = letter.recipientName || recipientName;
              recipientEmail = letter.recipientEmail || recipientEmail;
              trackingCode = letter.trackingCode || trackingCode;
            }
          } catch {
          }
        }
        const mediaType = p.mediaType || (p.featureCode?.includes("VIDEO") ? "VIDEO" : "VOICE");
        return {
          id: p._id.toString(),
          paymentId: p.paymentId || `PAY-${p._id.toString().slice(-8).toUpperCase()}`,
          letterId: p.letterId || null,
          trackingCode,
          recipientName,
          recipientEmail,
          mediaType,
          featureCode: p.featureCode || mediaType,
          description: featureDescriptions[mediaType] || featureDescriptions[p.featureCode] || "Personal Message Enclosure",
          amount: p.amount,
          currency: p.currency || "INR",
          paymentMethod: p.paymentMethod || "UPI",
          upiReference: p.upiReference,
          status: p.status || "PENDING",
          mediaStatus: p.mediaStatus || "PENDING",
          mediaStorageKey: p.mediaStorageKey || null,
          hasMediaAttachment: Boolean(p.hasMediaAttachment),
          refundStatus: p.status === "REFUNDED" ? "REFUNDED" : "NONE",
          adminNote: p.adminNote || null,
          verifiedBy: p.verifiedBy || null,
          verifiedAt: p.verifiedAt ? p.verifiedAt instanceof Date ? p.verifiedAt.toISOString() : p.verifiedAt : null,
          createdAt: p.createdAt ? p.createdAt instanceof Date ? p.createdAt.toISOString() : p.createdAt : (/* @__PURE__ */ new Date()).toISOString(),
          updatedAt: p.updatedAt ? p.updatedAt instanceof Date ? p.updatedAt.toISOString() : p.updatedAt : (/* @__PURE__ */ new Date()).toISOString()
        };
      })
    );
    res.json({
      success: true,
      payments: enriched
    });
  } catch (err) {
    console.error("[OLD-LETTERS List Payments Error]", err);
    const isDbUnavailable = err?.message?.includes("Database connection unavailable") || err?.message?.includes("MongoDB Atlas connection unavailable") || err?.message?.includes("MONGODB_URI is missing or invalid") || err?.message?.includes("querySrv") || err?.message?.includes("ENOTFOUND") || err?.message?.includes("ETIMEDOUT") || err?.name === "MongoServerSelectionError" || err?.name === "MongoNetworkError";
    const statusCode = isDbUnavailable ? 503 : 500;
    res.status(statusCode).json({ success: false, error: err.message, payments: [] });
  }
});
app.get(["/api/payments/:id", "/payments/:id"], requireAuth, async (req, res) => {
  try {
    const db = await getDb();
    const paymentsColl = db.collection("payments");
    const lettersColl = db.collection("letters");
    const userId2 = req.user.id;
    const paymentId = req.params.id;
    let payment = null;
    if (ObjectId.isValid(paymentId)) {
      payment = await paymentsColl.findOne({ _id: new ObjectId(paymentId) });
    }
    if (!payment) {
      payment = await paymentsColl.findOne({
        $or: [{ paymentId }, { upiReference: paymentId }, { _id: paymentId }]
      });
    }
    if (!payment) {
      return res.status(404).json({ success: false, error: "Payment record not found." });
    }
    const isAdmin = await verifyAdminServerSide(req);
    const isOwner = payment.userId?.toString() === userId2.toString() || ObjectId.isValid(userId2) && payment.userId?.toString() === new ObjectId(userId2).toString();
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, error: "Access denied to this payment record." });
    }
    let recipientName = payment.recipientName || "Postal Recipient";
    let recipientEmail = payment.recipientEmail || "";
    let trackingCode = "OL-BUREAU";
    if (payment.letterId) {
      try {
        const letter = await lettersColl.findOne({
          $or: [
            { _id: ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId },
            { trackingCode: payment.letterId }
          ]
        });
        if (letter) {
          recipientName = letter.recipientName || recipientName;
          recipientEmail = letter.recipientEmail || recipientEmail;
          trackingCode = letter.trackingCode;
        }
      } catch {
      }
    }
    const mediaType = payment.mediaType || (payment.featureCode?.includes("VIDEO") ? "VIDEO" : "VOICE");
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
        description: mediaType === "VIDEO" ? "Video Message Enclosure" : "Voice Message Enclosure",
        amount: payment.amount,
        currency: payment.currency || "INR",
        paymentMethod: payment.paymentMethod || "UPI",
        upiReference: payment.upiReference,
        status: payment.status || "PENDING",
        mediaStatus: payment.mediaStatus || "PENDING",
        mediaStorageKey: payment.mediaStorageKey || null,
        hasMediaAttachment: Boolean(payment.hasMediaAttachment),
        refundStatus: payment.status === "REFUNDED" ? "REFUNDED" : "NONE",
        adminNote: payment.adminNote || null,
        verifiedBy: payment.verifiedBy || null,
        verifiedAt: payment.verifiedAt ? payment.verifiedAt instanceof Date ? payment.verifiedAt.toISOString() : payment.verifiedAt : null,
        createdAt: payment.createdAt ? payment.createdAt instanceof Date ? payment.createdAt.toISOString() : payment.createdAt : (/* @__PURE__ */ new Date()).toISOString(),
        updatedAt: payment.updatedAt ? payment.updatedAt instanceof Date ? payment.updatedAt.toISOString() : payment.updatedAt : (/* @__PURE__ */ new Date()).toISOString()
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get(["/api/admin/payments", "/admin/payments"], requireAdmin, async (req, res) => {
  try {
    const db = await getDb();
    const paymentsColl = db.collection("payments");
    const lettersColl = db.collection("letters");
    const usersColl = db.collection("users");
    const list = await paymentsColl.find({}).sort({ createdAt: -1 }).toArray();
    const enriched = await Promise.all(
      list.map(async (p) => {
        let senderEmail = p.userEmail || "";
        let senderName = "Sender";
        let recipientEmail = p.recipientEmail || "";
        let recipientName = p.recipientName || "Recipient";
        let trackingCode = "OL-BUREAU";
        if (p.userId) {
          try {
            const user = await usersColl.findOne({
              $or: [
                { _id: ObjectId.isValid(p.userId) ? new ObjectId(p.userId) : p.userId },
                { email: p.userEmail }
              ]
            });
            if (user) {
              senderEmail = user.email || senderEmail;
              senderName = user.fullName || senderName;
            }
          } catch {
          }
        }
        if (p.letterId) {
          try {
            const letter = await lettersColl.findOne({
              $or: [
                { _id: ObjectId.isValid(p.letterId) ? new ObjectId(p.letterId) : p.letterId },
                { trackingCode: p.letterId }
              ]
            });
            if (letter) {
              recipientEmail = letter.recipientEmail || recipientEmail;
              recipientName = letter.recipientName || recipientName;
              trackingCode = letter.trackingCode || trackingCode;
              senderName = letter.senderName || senderName;
              senderEmail = letter.senderEmail || senderEmail;
            }
          } catch {
          }
        }
        const mediaType = p.mediaType || (p.featureCode?.includes("VIDEO") ? "VIDEO" : "VOICE");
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
          mediaStatus: p.mediaStatus || "PENDING",
          mediaStorageKey: p.mediaStorageKey || null,
          hasMediaAttachment: Boolean(p.hasMediaAttachment),
          mediaPreviewUrl: p.mediaStorageKey ? `/api/admin/media/${p.mediaStorageKey}` : null,
          featureCode: p.featureCode || mediaType,
          amount: p.amount,
          currency: p.currency || "INR",
          paymentMethod: p.paymentMethod || "UPI",
          upiReference: p.upiReference,
          paymentScreenshotPath: readValue(p.paymentScreenshotId, `payment-receipt:${p._id}`),
          status: p.status || "PENDING",
          adminNote: p.adminNote || null,
          verifiedBy: p.verifiedBy || null,
          verifiedAt: p.verifiedAt ? p.verifiedAt instanceof Date ? p.verifiedAt.toISOString() : p.verifiedAt : null,
          createdAt: p.createdAt ? p.createdAt instanceof Date ? p.createdAt.toISOString() : p.createdAt : (/* @__PURE__ */ new Date()).toISOString(),
          updatedAt: p.updatedAt ? p.updatedAt instanceof Date ? p.updatedAt.toISOString() : p.updatedAt : (/* @__PURE__ */ new Date()).toISOString()
        };
      })
    );
    res.json({
      success: true,
      payments: enriched
    });
  } catch (err) {
    console.error("[OLD-LETTERS Admin List Payments Error]", err);
    const isDbUnavailable = err?.message?.includes("Database connection unavailable") || err?.message?.includes("MongoDB Atlas connection unavailable") || err?.message?.includes("MONGODB_URI is missing or invalid") || err?.message?.includes("querySrv") || err?.message?.includes("ENOTFOUND") || err?.message?.includes("ETIMEDOUT") || err?.name === "MongoServerSelectionError" || err?.name === "MongoNetworkError";
    const statusCode = isDbUnavailable ? 503 : 500;
    res.status(statusCode).json({ success: false, error: err.message, payments: [] });
  }
});
app.post(["/api/admin/payments/:id/verify", "/api/admin/payments/:id/approve", "/api/admin/payments/:id/reject", "/admin/payments/:id/verify", "/admin/payments/:id/approve", "/admin/payments/:id/reject"], requireAdmin, async (req, res) => {
  try {
    const paymentId = req.params.id;
    let targetStatus = req.body.status;
    if (req.path.endsWith("/approve")) targetStatus = "APPROVED";
    if (req.path.endsWith("/reject")) targetStatus = "REJECTED";
    const parseResult = AdminVerifyPaymentSchema.safeParse({
      paymentId,
      status: targetStatus,
      adminNote: req.body.adminNote
    });
    if (!parseResult.success) {
      return res.status(400).json({
        success: false,
        error: parseResult.error.issues.map((e) => e.message).join(", ")
      });
    }
    const { status, adminNote } = parseResult.data;
    const db = await getDb();
    const paymentsColl = db.collection("payments");
    const mediaMetadataColl = db.collection("mediaMetadata");
    const lettersColl = db.collection("letters");
    const auditColl = db.collection("auditLogs");
    const eventsColl = db.collection("deliveryEvents");
    const usersColl = db.collection("users");
    let payment = null;
    try {
      const payConds = [{ paymentId }, { upiReference: paymentId }];
      if (ObjectId.isValid(paymentId)) {
        payConds.unshift({ _id: new ObjectId(paymentId) });
      } else {
        payConds.unshift({ _id: paymentId });
      }
      payment = await paymentsColl.findOne({ $or: payConds });
    } catch {
      payment = await paymentsColl.findOne({ upiReference: paymentId });
    }
    if (!payment) {
      return res.status(404).json({ success: false, error: "Payment record not found" });
    }
    const now = /* @__PURE__ */ new Date();
    const adminIdentifier = req.user.email;
    if (payment.status !== "PENDING") return res.status(409).json({ success: false, error: "Payment already reviewed." });
    const reviewed = await paymentsColl.updateOne(
      { _id: payment._id, status: "PENDING" },
      {
        $set: {
          status,
          mediaStatus: status,
          adminNote: adminNote || null,
          verifiedBy: adminIdentifier,
          verifiedAt: now,
          updatedAt: now
        }
      }
    );
    if (!reviewed.modifiedCount) return res.status(409).json({ success: false, error: "Payment already reviewed." });
    await mediaMetadataColl.updateMany(
      {
        $or: [
          { paymentId: payment._id.toString() },
          { paymentId: payment.paymentId },
          ...payment.letterId ? [{ letterId: payment.letterId }] : []
        ]
      },
      {
        $set: {
          mediaStatus: status,
          updatedAt: now
        }
      }
    );
    if (payment.letterId) {
      try {
        const lId = ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId;
        await lettersColl.updateOne(
          { _id: lId },
          {
            $set: {
              "personalMessage.mediaStatus": status,
              mediaStatus: status,
              updatedAt: now
            }
          }
        );
      } catch {
      }
    }
    await auditColl.insertOne({
      _id: new ObjectId(),
      action: status === "APPROVED" ? "PAYMENT_APPROVED" : "PAYMENT_REJECTED",
      adminId: adminIdentifier,
      adminEmail: adminIdentifier,
      paymentId: payment._id.toString(),
      entityType: "PAYMENT",
      entityId: payment._id.toString(),
      timestamp: now,
      metadata: {
        paymentId: payment.paymentId || `PAY-${payment._id.toString().slice(-8).toUpperCase()}`,
        letterId: payment.letterId,
        mediaType: payment.mediaType,
        amount: payment.amount,
        upiReference: payment.upiReference,
        adminNote: adminNote || null
      }
    });
    if (payment.letterId) {
      try {
        const lId = ObjectId.isValid(payment.letterId) ? new ObjectId(payment.letterId) : payment.letterId;
        await eventsColl.insertOne({
          _id: new ObjectId(),
          letterId: lId,
          eventType: status === "APPROVED" ? "PAYMENT_APPROVED" : "PAYMENT_REJECTED",
          metadata: { amount: payment.amount, mediaType: payment.mediaType },
          createdAt: now
        });
      } catch {
      }
    }
    const senderEmail = payment.userEmail || (payment.userId ? (await usersColl.findOne({ $or: [{ _id: ObjectId.isValid(payment.userId) ? new ObjectId(payment.userId) : payment.userId }, { email: payment.userEmail }] }))?.email : null);
    if (senderEmail) {
      if (status === "REJECTED") {
        try {
          const rejectMailRes = await sendPaymentIssueEmail({
            userEmail: senderEmail,
            orderReference: payment.paymentId || `PAY-${payment._id.toString().slice(-8).toUpperCase()}`,
            amount: payment.amount || (payment.mediaType === "VIDEO" ? 149 : 99),
            currency: payment.currency || "INR",
            upiReference: payment.upiReference,
            adminNote: adminNote || "Payment transaction details could not be verified. Your correspondence will continue without the personal voice/video enclosure.",
            contactUrl: `${process.env.APP_URL || "https://oldletters.in"}/contact`
          });
          logEmailDispatch({
            type: "PAYMENT_REJECTED",
            to: senderEmail,
            letterId: payment.letterId || "",
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: rejectMailRes.success ? "SENT" : "FAILED",
            error: rejectMailRes.error,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
          });
        } catch (emailErr) {
          logEmailDispatch({
            type: "PAYMENT_REJECTED",
            to: senderEmail,
            letterId: payment.letterId || "",
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: "FAILED",
            error: emailErr.message,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
          });
        }
      } else if (status === "APPROVED") {
        try {
          const approveMailRes = await sendPaymentApprovedEmail({
            userEmail: senderEmail,
            orderReference: payment.paymentId || `PAY-${payment._id.toString().slice(-8).toUpperCase()}`,
            amount: payment.amount || (payment.mediaType === "VIDEO" ? 149 : 99),
            currency: payment.currency || "INR",
            upiReference: payment.upiReference,
            featureName: payment.mediaType === "VIDEO" ? "Video Message Enclosure" : "Voice Message Enclosure",
            adminNote: adminNote || void 0,
            statusUrl: `${process.env.APP_URL || "https://oldletters.in"}/bureau`
          });
          logEmailDispatch({
            type: "PAYMENT_APPROVED",
            to: senderEmail,
            letterId: payment.letterId || "",
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: approveMailRes.success ? "SENT" : "FAILED",
            error: approveMailRes.error,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
          });
        } catch (emailErr) {
          logEmailDispatch({
            type: "PAYMENT_APPROVED",
            to: senderEmail,
            letterId: payment.letterId || "",
            paymentId: payment.paymentId || payment._id.toString(),
            dispatchRef: payment.paymentId || payment._id.toString(),
            status: "FAILED",
            error: emailErr.message,
            timestamp: (/* @__PURE__ */ new Date()).toISOString()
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
        verifiedAt: updatedPayment.verifiedAt ? updatedPayment.verifiedAt instanceof Date ? updatedPayment.verifiedAt.toISOString() : updatedPayment.verifiedAt : null,
        adminNote: updatedPayment.adminNote
      } : void 0
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get("/api/admin/audit-logs", requireAdmin, async (req, res) => {
  try {
    const db = await getDb();
    const auditColl = db.collection("auditLogs");
    const logs = await (await auditColl.find({})).sort({ timestamp: -1 }).toArray();
    res.json({ success: true, auditLogs: logs });
  } catch (err) {
    res.status(500).json({ success: false, error: "An unexpected postal bureau error occurred. Please try again." });
  }
});
app.get("/robots.txt", (req, res) => {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  const pubFile = path.resolve(__dirname, "public", "robots.txt");
  const distFile = path.resolve(__dirname, "dist", "robots.txt");
  if (fs.existsSync(pubFile)) {
    return res.sendFile(pubFile);
  }
  if (fs.existsSync(distFile)) {
    return res.sendFile(distFile);
  }
  return res.status(404).send("User-agent: *\nAllow: /\n");
});
app.get("/sitemap.xml", (req, res) => {
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  const pubFile = path.resolve(__dirname, "public", "sitemap.xml");
  const distFile = path.resolve(__dirname, "dist", "sitemap.xml");
  if (fs.existsSync(pubFile)) {
    return res.sendFile(pubFile);
  }
  if (fs.existsSync(distFile)) {
    return res.sendFile(distFile);
  }
  return res.status(404).send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>');
});
app.all(["/api", "/api/*"], (req, res) => {
  res.status(404).json({
    success: false,
    error: `Postal API endpoint not found: ${req.method} ${req.path}`
  });
});
app.use((err, req, res, next) => {
  console.error("[OLD-LETTERS API Error]", err?.name || "Error");
  if (req.path.startsWith("/api")) {
    const isProd2 = isProduction();
    const status = typeof err.status === "number" && err.status >= 400 && err.status < 600 ? err.status : 500;
    const isClientError = status < 500;
    const rawMsg = err.message || "";
    let safeMessage = rawMsg;
    if (isProd2 && (!isClientError || rawMsg.includes("mongodb") || rawMsg.includes("Mongo") || rawMsg.includes("topology"))) {
      safeMessage = "An unexpected postal bureau error occurred. Please try again later.";
    }
    return res.status(status).json({
      success: false,
      error: safeMessage || "An unexpected postal bureau error occurred."
    });
  }
  next(err);
});
async function startServer() {
  const uri = getSanitizedMongoUri();
  if (uri) {
    try {
      await setupDatabaseIndexes();
      if (testOnly()) await seedDatabase();
    } catch (seedErr) {
      console.warn("[OLD-LETTERS] Seeding notice:", seedErr);
    }
  } else {
    console.log("[OLD-LETTERS] MONGODB_URI not configured. Database initialization deferred until MONGODB_URI is set.");
  }
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve(__dirname, "dist")));
    const KNOWN_CLIENT_ROUTES = /* @__PURE__ */ new Set([
      "/",
      "/how-it-works",
      "/cookies",
      "/privacy",
      "/terms",
      "/profile",
      "/account",
      "/bureau",
      "/admin",
      "/admin/dashboard",
      "/composer",
      "/archive",
      "/recipient",
      "/login",
      "/signup",
      "/unsubscribe"
    ]);
    app.get("*", (req, res) => {
      const cleanPath = req.path.toLowerCase().replace(/\/+$/, "") || "/";
      const isKnownRoute = KNOWN_CLIENT_ROUTES.has(cleanPath) || cleanPath.startsWith("/letter/") || cleanPath.startsWith("/recipient/");
      if (isKnownRoute) {
        res.status(200).sendFile(path.resolve(__dirname, "dist", "index.html"));
      } else {
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
        res.status(404).sendFile(path.resolve(__dirname, "dist", "index.html"));
      }
    });
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[OLD-LETTERS] Bureau server active on port ${PORT}`);
  });
  setInterval(async () => {
    try {
      if (!getSanitizedMongoUri()) {
        return;
      }
      const db = await getDb();
      await runDeliveryScheduler(db);
    } catch (schedErr) {
      console.warn("[OLD-LETTERS Scheduler Notice]", schedErr);
    }
  }, 30 * 1e3);
}
if (!process.env.VERCEL && process.env.NODE_ENV !== "test") {
  startServer();
}
var server_default = app;
export {
  app,
  server_default as default,
  getClientIp,
  parseToMs,
  resolveDeliveryDate,
  runDeliveryScheduler,
  validateMediaSignature,
  validateScreenshotUrl
};
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * OLD-LETTERS Central Mailroom Service
 * Gmail SMTP Transactional Email Dispatcher via Nodemailer
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Security & Validation Utilities for OLD-LETTERS
 * 1. IP extraction with proxy awareness
 * 2. Media file signature validation & anti-malware verification
 * 3. Screenshot URL validation & SSRF prevention
 */
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Canonical Delivery Date & Timing Authority for OLD-LETTERS.
 * Enforces exact Unix millisecond / UTC comparisons and authoritative delivery calculations.
 */
