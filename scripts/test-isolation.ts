import crypto from 'node:crypto';
import { getDb } from '../src/lib/mongodb';

const localMongo = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:27017)?\/?$/;
export function configureTestEnvironment() {
  const uri = process.env.MONGODB_URI?.trim() || '';
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.NODE_ENV === 'production' || (uri && !localMongo.test(uri))) {
    throw Error('Tests may only use disposable localhost MongoDB, never production.');
  }
  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = uri; // Prevent dotenv from filling an absent test URI from a production .env.
  process.env.MONGODB_DB_NAME = 'oldletters_test_' + crypto.randomBytes(8).toString('hex');
  process.env.SMTP_PASS = ''; // Never mail real users in tests.
  process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  return uri !== '';
}
export async function cleanupTestEnvironment() {
  const client = globalThis._mongoClient;
  if (!client) return;
  try {
    if (localMongo.test(process.env.MONGODB_URI || '') && /^oldletters_test_[0-9a-f]{16}$/.test(process.env.MONGODB_DB_NAME || '')) {
      await (await getDb()).dropDatabase();
    }
  } finally {
    await client.close();
    globalThis._mongoClient = undefined;
    globalThis._mongoClientPromise = undefined;
  }
}
