import crypto from 'node:crypto';
import type { Response } from 'express';

import { config } from '../config';
import type { Db } from '../db/connection';
import { secureMeasurementCookie } from './measurement-cookie';

export const LEAD_RECEIPT_COOKIE = 'grantconsole_lead_receipt';
const RECEIPT_TTL_MS = 15 * 60 * 1000;
export const LEAD_DUPLICATE_MS = 24 * 60 * 60 * 1000;
export const LEAD_QUALITY_STATUSES = ['unreviewed', 'flagged', 'qualified', 'spam', 'internal_test'] as const;

export function leadFingerprint(input: { email: string; message: string | null; source: string }): string {
  return crypto.createHmac('sha256', config.sessionSecret)
    .update(JSON.stringify([input.email.toLowerCase().trim(), (input.message ?? '').replace(/\s+/g, ' ').trim(), input.source]))
    .digest('hex');
}

/** Content triage only; never reject a language, nationality or email provider. */
export function leadFlag(input: { name: string | null; organization: string | null; message: string | null }): string | null {
  const normalized = (value: string | null) => (value ?? '').normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').trim();
  const name = normalized(input.name);
  const organization = normalized(input.organization);
  const message = normalized(input.message);
  // Identity fields must not turn our notifications or acknowledgements into link spam.
  if (/(?:https?:\/\/|www\.)/i.test(`${name} ${organization}`)) return 'identity_contains_link';
  if (/[\r\n]/.test(`${name}${organization}`)) return 'identity_contains_newline';
  // Empty contact probes rotate the email address while retaining this placeholder.
  if (!name && !message && /^test\s+(?:company|organi[sz]ation)$/i.test(organization)) return 'empty_test_inquiry';
  if (name.length >= 24 && name === organization && name === message) return 'repeated_message_fields';
  if ((message.match(/https?:\/\//gi)?.length ?? 0) > 3) return 'excessive_message_links';
  // Reward scams also put their only link in the message. Require both a
  // second-person claim/collection lure and reward content; normal website
  // links, grant questions and the language of an inquiry remain allowed.
  const messageHasLink = /(?:https?:\/\/|www\.)/i.test(message);
  const rewardLure = /(?:you(?:['’]ve|\s+have)?\s+won|you(?:['’]ve|\s+have)?\s+received\s+(?:(?:a|an|your|free|cash|exclusive|special)\s+){0,3}(?:bonus|reward|prize)\b|claim\s+(?:your|a)\s+(?:free\s+)?(?:bonus|reward|prize)|вы\s+(?:стали\s+обладателем|выиграли)|вам\s+(?:перевод|зачислен)|ваш(?:а|е|и)?\s+(?:эксклюзивн\S*\s+)?(?:бонус|подарок))/iu;
  const rewardContent = /(?:\b(?:bonus|reward|prize|cash)\b|бонус|подарок|перевод|руб\.?)/iu;
  if (messageHasLink && rewardLure.test(message) && rewardContent.test(message)) return 'linked_reward_solicitation';
  // The same handle in both identity fields is common in unsolicited link promotions.
  // Require an independent campaign signal so a sole proprietor can still share a site.
  if (messageHasLink && name === organization && /^[\p{L}\p{N}_-]{3,80}$/u.test(name)) {
    const sharedLink = /(?:https?:\/\/(?:www\.)?|\bwww\.)(?:goo\.su|telegra\.ph)(?=[/?#: \t\r\n]|$)/i;
    const promotion = /\b(?:bitcoin casino|casino bonus|guaranteed jackpot|escort application|grab your (?:black friday )?discounts|before your first facial)\b/i;
    if (sharedLink.test(message) || promotion.test(message)) return 'linked_alias_promotion';
  }
  const repeated = name;
  const opaque = (value: string) => /^[A-Z0-9]{16,80}$/.test(value) && (value.match(/\d/g)?.length ?? 0) >= 5;
  if (repeated && repeated === input.organization?.trim() && opaque(repeated) && input.message && opaque(input.message.trim())) {
    return 'repeated_opaque_fields';
  }
  return null;
}

function receiptHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function issueLeadReceipt(db: Db, id: string, res: Response, now = new Date()): void {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('UPDATE leads SET receipt_hash = ?, receipt_expires_at = ? WHERE id = ?')
    .run(receiptHash(token), new Date(now.getTime() + RECEIPT_TTL_MS).toISOString(), id);
  res.cookie(LEAD_RECEIPT_COOKIE, token, {
    httpOnly: true, secure: secureMeasurementCookie(res.req), sameSite: 'lax', path: '/contact/thanks', maxAge: RECEIPT_TTL_MS,
  });
}

export function clearLeadReceipt(res: Response): void {
  res.clearCookie(LEAD_RECEIPT_COOKIE, { httpOnly: true, secure: secureMeasurementCookie(res.req), sameSite: 'lax', path: '/contact/thanks' });
}

/** Atomic consumption makes direct visits, refreshes and replayed cookies inert. */
export function consumeLeadReceipt(db: Db, token: unknown, now = new Date()): boolean {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
  return db.prepare(`UPDATE leads SET receipt_consumed_at = ?, receipt_hash = NULL
    WHERE receipt_hash = ? AND receipt_consumed_at IS NULL AND receipt_expires_at > ?
      AND quality_status IN ('unreviewed', 'qualified')`)
    .run(now.toISOString(), receiptHash(token), now.toISOString()).changes === 1;
}
