// Local-only UI smoke test. No production origin, real accounts, letters or API mutations.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const {chromium}=createRequire(import.meta.url)('playwright');
const browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--no-sandbox','--enable-unsafe-swiftshader']});
const context=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:'block'});
const page=await context.newPage(),errors=[],mutations=[];
page.on('pageerror',error=>errors.push(error.message));
await context.route('**/*',async route=>{
 const req=route.request(),url=new URL(req.url());
 if(url.hostname!=='127.0.0.1'){await route.abort();return;}
 if(url.pathname.startsWith('/api/')){
  if(req.method()!=='GET')mutations.push(url.pathname);
  await route.fulfill({status:url.pathname==='/api/auth/me'?401:200,json:{success:false,authenticated:false}});return;
 }
 await route.continue();
});
const seek=async beat=>{
 await page.evaluate(p=>{const t=document.querySelector('.r-film-track'),header=document.querySelector('.ol-nav');window.scrollTo({top:scrollY+t.getBoundingClientRect().top-header.offsetHeight+Number(t.dataset.filmTravel)*p/8,behavior:'instant'})},beat);
 await page.waitForFunction(p=>{const shots=[...document.querySelectorAll('.r-shot-visible')];return shots.length===1&&Number(getComputedStyle(shots[0]).opacity)>.98&&shots[0]===document.querySelectorAll('.r-film-stage > section')[(p<=1?p:p<5?2:p-2)]},beat,{timeout:15000});
};
try{
 await page.goto('http://127.0.0.1:4173/');
 await page.locator('.r-film-enabled').waitFor({state:'attached'});
 await page.waitForTimeout(3500);
 const reject=page.getByRole('button',{name:/reject (all|optional)|necessary only|essential only/i}).first();
 if(await reject.isVisible())await reject.click();
 await seek(0);
 await page.getByRole('link',{name:'Explore the experience'}).click();
 await page.waitForFunction(()=>document.querySelector('.r-film-stage')?.dataset.activeShot==='3'&&Number(getComputedStyle(document.querySelector('#r-product')).opacity)>.98);
 await page.getByRole('tab',{name:'Writing desk'}).click();
 await page.getByText('Make it yours.').waitFor();
 await seek(3);
 assert.equal(await page.locator('.ol-nav').getAttribute('data-film-tone'),'dark');
 await page.getByRole('button',{name:'Open a sample letter'}).click();
 await page.getByRole('dialog',{name:'A letter, finally delivered.'}).waitFor();
 await page.getByRole('button',{name:'Unseal sample letter'}).click();
 await page.getByText('Thank you for making ordinary days feel extraordinary.',{exact:false}).waitFor({timeout:15000});
 await page.getByRole('button',{name:'Close sample letter'}).click();
 await seek(7);
 await page.getByRole('button',{name:'View all designs'}).click();
 assert.equal(await page.locator('.r-collection-dialog .r-stationery-card').count(),22);
 await page.getByRole('button',{name:'Close collection'}).click();
 await seek(8);
 assert.equal(await page.locator('.ol-nav').getAttribute('data-film-tone'),'dark');
 await page.setViewportSize({width:390,height:844});
 await page.waitForFunction(()=>!document.querySelector('.r-film-track').classList.contains('r-film-enabled'));
 assert.equal(await page.locator('.r-film-stage>section[inert]').count(),0);
 assert.deepEqual(mutations,[]);
 assert.deepEqual(errors,[]);
 console.log('Cinematic landing, chapter links, product tabs, sample unseal, 22 stationery designs, dark navbar and mobile fallback passed.');
}finally{await browser.close();}
