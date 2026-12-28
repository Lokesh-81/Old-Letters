import type { Letter } from '../types/letter';

/** Print only the already-authorized letter. No network requests, HTML interpolation or third-party PDF service. */
export function printLetter(letter: Letter) {
  const frame=document.createElement('iframe');
  frame.title='Letter print preview';
  frame.setAttribute('aria-hidden','true');
  frame.style.cssText='position:fixed;bottom:0;right:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
  document.body.appendChild(frame);
  const doc=frame.contentDocument;
  const win=frame.contentWindow;
  if(!doc||!win){frame.remove();throw Error('Print preview is unavailable.');}
  doc.title='Old Letters';
  const style=doc.createElement('style');
  style.textContent='@page{margin:22mm}body{font:16px/1.72 Georgia,serif;color:#203b34;margin:0}header{border-bottom:1px solid #b4a58b;margin-bottom:28px;padding-bottom:14px}h1{font-size:26px;font-weight:400;margin:0}small{color:#666}p{white-space:pre-wrap;overflow-wrap:anywhere;margin:16px 0}footer{margin-top:28px;border-top:1px solid #b4a58b;padding-top:10px;font-size:12px;color:#666}';
  doc.head.appendChild(style);
  const add=(tag:string,value:string,parent:HTMLElement=doc.body)=>{const node=doc.createElement(tag);node.textContent=value;parent.appendChild(node);return node;};
  const header=doc.createElement('header');doc.body.appendChild(header);
  add('h1',letter.openWhen?'Open when '+letter.openWhen:'Old Letters',header);
  add('small',letter.letterDate||'',header);
  add('p',letter.greeting||'');
  add('p',letter.content||'');
  add('p',[letter.signoff,letter.signature || letter.senderName].filter(Boolean).join('\n'));
  add('footer','Private correspondence · '+(letter.trackingCode||''));
  try{win.focus();win.print()}finally{window.setTimeout(()=>frame.remove(),60000)}
}
