import {validatePhotoAttachments} from './private-photos';
import type {LetterAttachment} from '../types/letter';
// Browser-only encryption using Web Crypto. The shared key is a random 256-bit secret;
// it is never included in network requests or persisted by this module.
export type ClientEnvelope={v:1;iv:string;data:string};
const enc=new TextEncoder(),dec=new TextDecoder('utf-8',{fatal:true});
const marker='oldletters:client-envelope:v1:';
function toB64(bytes:Uint8Array){let str='';for(let i=0;i<bytes.length;i+=8192)str+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(str).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/g,'');}
function fromB64(value:string){
  if(!/^[A-Za-z0-9_-]+$/.test(value))throw Error('Invalid envelope encoding.');
  const text=atob(value.replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(value.length/4)*4,'='));
  const bytes=Uint8Array.from(text,c=>c.charCodeAt(0));if(toB64(bytes)!==value)throw Error('Non-canonical envelope encoding.');return bytes;
}
export function generatePrivateKey(){return toB64(crypto.getRandomValues(new Uint8Array(32)));}
export function isPrivateKey(value:string){try{return value.length===43&&fromB64(value).length===32}catch{return false}}
async function keyFor(value:string){
  if(!isPrivateKey(value))throw Error('Enter the complete 43-character private key.');
  return crypto.subtle.importKey('raw',fromB64(value),'AES-GCM',false,['encrypt','decrypt']);
}
export async function encryptClientEnvelope(value:unknown,secret:string,context:string):Promise<ClientEnvelope>{
  const key=await keyFor(secret);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const bytes=enc.encode(JSON.stringify(value));if(bytes.length>600000)throw Error('Encrypted envelope exceeds size limit.');
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(marker+context),tagLength:128},key,bytes);
  return {v:1,iv:toB64(iv),data:toB64(new Uint8Array(data))};
}
export async function decryptClientEnvelope<T>(value:ClientEnvelope,secret:string,context:string):Promise<T>{
  if(value?.v!==1||typeof value.iv!=='string'||typeof value.data!=='string'||value.iv.length!==16||value.data.length>800100)throw Error('Unsupported private envelope.');
  try{
    const key=await keyFor(secret);
    const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:fromB64(value.iv),additionalData:enc.encode(marker+context),tagLength:128},key,fromB64(value.data));
    return JSON.parse(dec.decode(data)) as T;
  }catch{throw Error('The private key is incorrect or this envelope has been damaged.');}
}
export type PrivateLetterBody={greeting:string;content:string;signoff:string;signature?:string;attachments?:LetterAttachment[]};
export function validatePrivateBody(value:unknown):PrivateLetterBody{
  if(!value||typeof value!=='object')throw Error('Invalid private letter.');
  const v=value as Record<string,unknown>;
  if(typeof v.greeting!=='string'||typeof v.content!=='string'||typeof v.signoff!=='string'||(v.signature!==undefined&&typeof v.signature!=='string'))throw Error('Invalid private letter.');
  if(v.greeting.length>1000||v.content.length>100000||v.signoff.length>1000||String(v.signature||'').length>100)throw Error('Invalid private letter size.');
  return {greeting:v.greeting,content:v.content,signoff:v.signoff,signature:v.signature as string|undefined,...(v.attachments!==undefined?{attachments:validatePhotoAttachments(v.attachments)}:{})};
}
