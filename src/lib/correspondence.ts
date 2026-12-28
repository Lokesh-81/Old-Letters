import type { Letter, LetterType } from '../types/letter';
import type { ReceivedLetterSummary } from '../types/backend';

export const OPEN_WHEN_PROMPTS = [
  'you miss me', 'you feel lonely', 'you need courage', 'you need a smile',
  'you are celebrating', 'you cannot sleep', 'you need a reminder', 'you are ready',
] as const;
export type OpenWhenPrompt = typeof OPEN_WHEN_PROMPTS[number];
export type ComposerSeed = {
  slot?: string; type?: LetterType; recipientName?: string; recipientEmail?: string;
  allowReply?: boolean; openWhen?: OpenWhenPrompt; templateId?: string;
};
export function isOpenWhenPrompt(value: unknown): value is OpenWhenPrompt {
  return typeof value === 'string' && (OPEN_WHEN_PROMPTS as readonly string[]).includes(value);
}
export function canOfferReply(letter: { allowReply?: boolean; status?: string; senderEmail?: string }, recipientEmail: string, signedInEmail: string, emailVerified: boolean, arrived: boolean, verified: boolean) {
  return letter.allowReply === true && emailVerified && arrived && verified &&
    !['DRAFT', 'CANCELLED', 'RECALLED'].includes(letter.status || '') &&
    !!letter.senderEmail && !!recipientEmail && recipientEmail.toLowerCase() === signedInEmail.toLowerCase();
}
export function workingDraftKey(userId: string, slot?: string) {
  return 'old_letters_working_draft:' + userId + (slot ? ':' + slot : '');
}
export function serializeDraft<T extends { passphrase?: string }>(draft: T) {
  const { passphrase: _secret, ...safe } = draft;
  return JSON.stringify(safe);
}
export function readLocalDrafts(storage: Storage, userId: string) {
  const prefix = workingDraftKey(userId);
  const drafts: { slot?: string; letter: Letter }[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || (key !== prefix && !key.startsWith(prefix + ':'))) continue;
    try {
      const letter = JSON.parse(storage.getItem(key) || 'null') as Letter;
      if (letter && typeof letter.content === 'string' && (letter.content.trim() || letter.recipientName?.trim() || letter.recipientEmail?.trim())) {
        drafts.push({ slot: key === prefix ? undefined : key.slice(prefix.length + 1), letter });
      }
    } catch { /* Skip malformed or old records without deleting anything. */ }
  }
  return drafts;
}
export type CorrespondenceEntry = { id: string; name: string; email: string; direction: 'sent' | 'received'; date?: string; label: string; letter?: Letter; received?: ReceivedLetterSummary };
export function buildPenPalGroups(sent: Letter[], received: ReceivedLetterSummary[]) {
  const groups = new Map<string, CorrespondenceEntry[]>();
  const add = (entry: CorrespondenceEntry) => {
    const email = entry.email.trim().toLowerCase();
    if (!email) return;
    groups.set(email, [...(groups.get(email) || []), entry]);
  };
  for (const letter of sent) {
    if (letter.allowReply && !['DRAFT','CANCELLED'].includes(letter.status)) add({id:letter.id,name:letter.recipientName,email:letter.recipientEmail,direction:'sent',date:letter.postedAt,label:letter.type,letter});
  }
  for (const letter of received) {
    if (letter.correspondentEmail && letter.canOpen && letter.allowReply) add({id:letter.id,name:letter.senderName,email:letter.correspondentEmail,direction:'received',date:letter.scheduledDeliveryAt,label:letter.letterType,received:letter});
  }
  return [...groups.entries()].map(([email, entries]) => ({email, name:entries[0].name, entries:entries.sort((a,b) => Date.parse(b.date || '') - Date.parse(a.date || ''))}));
}


export const SEAL_STYLES = ['classic','forest','burgundy','midnight'] as const;
export const STAMP_STYLES = ['classic','botanical','airmail','archive'] as const;
export type SealStyle = typeof SEAL_STYLES[number];
export type StampStyle = typeof STAMP_STYLES[number];
export const SEAL_DECOR: Record<SealStyle,{color?:string;emblem?:string}> = {
  classic:{}, forest:{color:'#28584c',emblem:'❦'}, burgundy:{color:'#8b333e',emblem:'♥'}, midnight:{color:'#24384b',emblem:'✶'}
};
export const STAMP_DECOR: Record<StampStyle,{label?:string;symbol?:string}> = {
  classic:{}, botanical:{label:'Botanical post',symbol:'❦'}, airmail:{label:'Air mail',symbol:'✈'}, archive:{label:'Archive post',symbol:'◇'}
};
export function sealStyle(value:unknown):SealStyle|undefined {return SEAL_STYLES.includes(value as SealStyle)?value as SealStyle:undefined;}
export function stampStyle(value:unknown):StampStyle|undefined {return STAMP_STYLES.includes(value as StampStyle)?value as StampStyle:undefined;}
