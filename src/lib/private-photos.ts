import type {LetterAttachment} from '../types/letter';
const photoPattern=/^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
export function validPhotoDataUrl(value:unknown,max=1000000):value is string{
  if(typeof value!=='string'||value.length>max)return false;
  const match=photoPattern.exec(value);if(!match||match[2].length%4!==0)return false;
  try{
    const b=atob(match[2].slice(0,24));
    if(match[1]==='jpeg')return b.charCodeAt(0)===255&&b.charCodeAt(1)===216&&b.charCodeAt(2)===255;
    if(match[1]==='png')return b.slice(0,8)==='\x89PNG\r\n\x1a\n';
    if(match[1]==='webp')return b.slice(0,4)==='RIFF'&&b.slice(8,12)==='WEBP';
    return b.startsWith('GIF87a')||b.startsWith('GIF89a');
  }catch{return false;}
}
export function validatePhotoAttachments(raw:unknown,maxTotal=400000):LetterAttachment[]{
  if(!Array.isArray(raw)||raw.length>3)throw Error('Attach up to three photographs.');
  const out:LetterAttachment[]=[];
  let total=0;
  for(const p of raw){
    if(!p||p.type!=='photo'||typeof p.id!=='string'||p.id.length>100||!validPhotoDataUrl(p.url,maxTotal)||typeof p.caption!=='undefined'&&(typeof p.caption!=='string'||p.caption.length>300)||typeof p.date!=='undefined'&&(typeof p.date!=='string'||p.date.length>100))throw Error('Unsupported photograph. Use JPEG, PNG, WebP or GIF.');
    const item:LetterAttachment={id:p.id,type:'photo',url:p.url,...(p.caption!==undefined?{caption:p.caption}:{}),...(p.date!==undefined?{date:p.date}:{})};
    total+=JSON.stringify(item).length;if(total>maxTotal)throw Error('Photographs exceed the enclosure limit. Choose smaller images.');out.push(item);
  }
  return out;
}
async function resizePhoto(url:string,target:number){
  if(!validPhotoDataUrl(url,8*1024*1024))throw Error('Invalid or oversized photograph.');
  const img=new Image();img.src=url;await img.decode();
  if(!img.naturalWidth||!img.naturalHeight||img.naturalWidth*img.naturalHeight>40000000)throw Error('Photograph dimensions exceed the supported limit.');
  const ratio=Math.min(1,1200/Math.max(img.naturalWidth,img.naturalHeight));
  const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(img.naturalWidth*ratio));canvas.height=Math.max(1,Math.round(img.naturalHeight*ratio));
  const ctx=canvas.getContext('2d');if(!ctx)throw Error('Photograph preparation failed.');
  ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0,canvas.width,canvas.height);
  for(let quality=.85;quality>=.25;quality-=.1){const result=canvas.toDataURL('image/jpeg',quality);if(result.length<=target)return result;}
  throw Error('Photograph is too detailed for private delivery. Choose a smaller image.');
}
export async function preparePrivatePhotos(photos:LetterAttachment[]):Promise<LetterAttachment[]>{
  if(photos.length>3)throw Error('Private letters support up to three photographs.');
  const prepared:LetterAttachment[]=[];
  for(const photo of photos){const target=Math.floor(370000/Math.max(1,photos.length));const url=await resizePhoto(photo.url,target);prepared.push({...photo,url});}
  return validatePhotoAttachments(prepared);
}
