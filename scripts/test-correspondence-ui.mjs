// Browser smoke test against a local build. All API requests use fixtures; no production effects.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import assert from 'node:assert/strict';
const browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--no-sandbox','--enable-unsafe-swiftshader']});
const context=await browser.newContext({viewport:{width:1360,height:900},serviceWorkers:'block'});
const page=await context.newPage();
const errors=[];page.on('pageerror',e=>errors.push(e.message));
const now=new Date();
const user={id:'local-user',email:'fixture@example.test',fullName:'Fixture Writer',emailVerified:true,role:'USER'};
const sent={id:'s1',trackingCode:'OL-FIXTURE',type:'LOVE',templateId:'ivory-classic',senderName:user.fullName,senderEmail:user.email,recipientName:'Maya',recipientEmail:'maya@example.test',letterDate:'Today',greeting:'Dear Maya',content:'Local fixture letter',signoff:'Yours',attachments:[],verificationMethod:'open',postedAt:now.toISOString(),scheduledDeliveryAt:now.toISOString(),waitingHours:48,status:'DELIVERED',allowReply:true};
const received={id:'r1',trackingCode:'OL-REPLY',senderName:'Maya',letterType:'OPEN WHEN',templateId:'ivory-classic',letterDate:'Today',postedAt:now.toISOString(),scheduledDeliveryAt:now.toISOString(),status:'DELIVERED',isSealed:false,canOpen:true,deliveryToken:'fixture-token',allowReply:true,correspondentEmail:'maya@example.test',openWhen:'you miss me'};
let revoked=false;
await context.route('**/api/**',async route=>{
 const req=route.request(),path=new URL(req.url()).pathname, method=req.method();
 let data={success:true};
 if(path==='/api/auth/me')data={authenticated:true,user};
 else if(path==='/api/user/bureau-summary')data={success:true,user,stats:{sentCount:1,receivedCount:1,inTransitCount:0,deliveredCount:1,totalSpent:0}};
 else if(path==='/api/letters'||path==='/api/letters/sent')data={success:true,letters:[sent]};
 else if(path==='/api/letters/received')data={success:true,letters:[received]};
 else if(path==='/api/payments')data={success:true,payments:[]};
 else if(path==='/api/auth/sessions')data={success:true,sessions:[{id:'current',device:'Current device',current:true,createdAt:now.toISOString(),expiresAt:now.toISOString()},...(!revoked?[{id:'remote',device:'Fixture device',current:false,createdAt:now.toISOString(),expiresAt:now.toISOString()}]:[])]};
 else if(path==='/api/auth/sessions/remote'&&method==='DELETE'){revoked=true;}
 else if(path==='/api/config/payment')data={success:true,config:{}};
 await route.fulfill({status:200,json:data});
});
try{
 await page.goto(process.env.OLD_LETTERS_TEST_URL||'http://127.0.0.1:4173/profile');
 await page.getByRole('button',{name:'Pen Pal',exact:false}).last().click({timeout:15000});
 await page.getByRole('heading',{name:'Pen Pal',exact:true}).waitFor();
 await page.getByText('maya@example.test',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Open When',exact:false}).first().click();
 await page.getByRole('heading',{name:'Open When Letters'}).waitFor();
 await page.getByLabel('Recipient name',{exact:true}).fill('Fixture Recipient');
 await page.getByLabel('Recipient email',{exact:true}).fill('recipient@example.test');
 await page.getByRole('button',{name:'Open when you need courage',exact:true}).click();
 await page.getByLabel('Open when…').waitFor();
 assert.equal(await page.getByLabel('Open when…').inputValue(),'you need courage');
 const url=new URL(page.url());assert(url.searchParams.get('draft'));
 await page.reload();await page.getByLabel('Open when…').waitFor({timeout:15000});
 assert.equal(await page.getByLabel('Open when…').inputValue(),'you need courage');
 await page.goto(new URL('/profile',page.url()).href);
 await page.getByRole('button',{name:'Calendar',exact:false}).first().click({timeout:15000});
 await page.getByRole('heading',{name:'Delivery calendar'}).waitFor();
 await page.getByRole('button',{name:'Drafts',exact:false}).first().click();
 await page.getByRole('heading',{name:'Working drafts'}).waitFor();
 await page.getByText('Fixture Recipient',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Settings',exact:false}).last().click();
 await page.getByRole('heading',{name:'Active sessions'}).waitFor();
 await page.getByText('Fixture device',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Revoke',exact:true}).click();
 await page.getByText('Fixture device',{exact:true}).waitFor({state:'detached'});
 assert(revoked);
 assert.deepEqual(errors,[]);
 console.log('PASS: Pen Pal grouping, Open When creation / reload, drafts, calendar, session revocation');
} finally { await browser.close(); }
