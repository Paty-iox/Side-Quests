import { randomBytes } from 'crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { logger } from './logger.js';

const TOKEN_FILE = join(process.cwd(), 'server', 'data', 'token.txt');

let sharedToken: string | null = null;

export function generateNonce(): string {
  return randomBytes(16).toString('hex');
}

export function loadOrCreateToken(): string {
  if (sharedToken) return sharedToken;

  if (existsSync(TOKEN_FILE)) {
    sharedToken = readFileSync(TOKEN_FILE, 'utf-8').trim();
    logger.info('Loaded existing token from disk');
  } else {
    sharedToken = randomBytes(32).toString('hex');
    const dir = dirname(TOKEN_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(TOKEN_FILE, sharedToken, 'utf-8');
    logger.info('Generated new token and saved to disk');
  }

  return sharedToken;
}

export function validateToken(token: string): boolean {
  if (!sharedToken) loadOrCreateToken();
  return token === sharedToken;
}
