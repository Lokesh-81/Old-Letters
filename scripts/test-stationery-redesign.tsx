import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TEMPLATES } from '../src/data/mockData';
import { AtelierPaper } from '../src/components/atelier/AtelierPaper';
import { atelierDesigns } from '../src/components/atelier/designs';
import { PaperSheet } from '../src/components/common/PaperSheet';

const templates = TEMPLATES.filter(t => atelierDesigns[t.id]);
assert.equal(templates.length, 22, 'Every existing curated stationery template is redesigned');
assert.equal(new Set(templates.map(t => atelierDesigns[t.id][0])).size, 22, '22 distinct layouts');
for (const template of templates) {
  const thumb = renderToStaticMarkup(<AtelierPaper template={template} mini />);
  const full = renderToStaticMarkup(<PaperSheet template={template} greeting="Dear friend" content={'Private message <script>evil()</script>'} signoff="Regards" senderName="Sample sender" date="1 Jan 2027" attachments={[{id:'keepsake',type:'photo',url:'/test-image.png',caption:'Photo'}]}/>);
  assert(thumb.includes('data-layout="'+atelierDesigns[template.id][0]+'"'), template.id);
  assert(full.includes('data-layout="'+atelierDesigns[template.id][0]+'"'), template.id);
  assert(full.includes('Private message &lt;script&gt;evil()&lt;/script&gt;'), 'User message remains escaped');
  assert(full.includes('Sample sender') && full.includes('Regards') && full.includes('1 Jan 2027'), 'Correspondence metadata preserved');
  assert(full.includes('Photo') && full.includes('/test-image.png'), 'Keepsake attachment retained');
  assert(!full.includes('<script>evil()</script>'), 'No raw HTML injection');
}
const editor = renderToStaticMarkup(<AtelierPaper template={templates[0]} isEditing greeting="" content="" onContentChange={()=>{}}/>);
assert(editor.includes('aria-label="Your letter"') && editor.includes('aria-label="Sender name"'));
console.log('All 22 stationery compositions, live recipient rendering, escaped text and photo attachments passed.');
