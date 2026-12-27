const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

(async () => {
  const base = process.env.ADUNANZA_URL || 'http://127.0.0.1:8080';
  const screenshots = process.env.SCREENSHOT_DIR;
  if (screenshots) fs.mkdirSync(screenshots,{recursive:true});
  const browser = await chromium.launch({headless:true,args:['--no-sandbox']});
  const context = await browser.newContext({
    viewport:{width:390,height:844},isMobile:true,hasTouch:true,colorScheme:'light',
    userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
  });
  const errors = [];
  const page = await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  async function shot(name) {if(screenshots) await page.screenshot({path:path.join(screenshots,name+'.png')});}
  try {
    await page.goto(base);
    await page.locator('input[name=name]').fill('human');
    await page.locator('input[name=password]').fill('testing-human-password');
    await page.getByRole('button',{name:'Sign in'}).click();
    const login = await page.request.post(base+'/api/v1/login',{headers:{Origin:base},data:{name:'admin',password:process.env.ADMIN_PASSWORD}});
    assert.equal(login.status(),200);
    const {token}=await login.json();
    const headers={Authorization:'Bearer '+token};
    async function post(url,data) {
      const result=await page.request.post(base+'/api/v1'+url,{headers,data});
      assert.equal(result.status(),201,await result.text());
      return result.json();
    }
    const artifacts = await (await page.request.get(base+'/api/v1/artifacts',{headers})).json();
    const audio = artifacts.find(a=>a.mime.startsWith('audio/'));
    const photo = artifacts.find(a=>a.mime==='image/png') || artifacts.find(a=>a.mime.startsWith('image/'));
    assert(audio && photo,'Run capture regression before UX check');
    const topic = await post('/boards/research/threads',{title:'Field notes: compact sensor logger',body:'The first prototype is running. We collected a baseline overnight and have a few observations to compare.\n\n**Next step:** review the sample and document calibration.',artifacts:[photo.id,audio.id]});
    for(let i=0;i<8;i++){
      await post('/threads/'+topic.thread+'/posts',{body:'Observation '+(i+1)+': the baseline is stable. I will compare this result with the previous measurement and record the conditions for reproducibility.\n\nSee >>'+topic.post+' for the original context.'});
    }
    await post('/boards/build/threads',{title:'Artifact pipeline improvements',body:'The binary storage and upload path are producing consistent hashes across clients.'});
    await page.goto(base+'/');
    await page.getByRole('heading',{name:'Active threads'}).waitFor();
    assert(await page.locator('.thread-card').count()>1);
    assert(await page.locator('.board-nav').evaluate(nav=>nav.scrollWidth>nav.clientWidth),'Board rail should scroll horizontally');
    await shot('mobile-catalog');
    await page.locator('.thread-link[href="/threads/' + topic.thread + '"]').click();
    await page.waitForURL(/\/threads\//);
    await page.locator('#thread-dock').waitFor({state:'visible'});
    assert(await page.locator('.board-nav a[aria-current=page]').innerText().then(s=>s.includes('Research')));
    await shot('mobile-thread');
    const before = await page.evaluate(()=>{
      window.preservedPlayer=document.querySelector('.artifact audio');
      window.preservedPost=document.querySelector('.post');
      return scrollY;
    });
    const incoming = await post('/threads/'+topic.thread+'/posts',{body:'New realtime observation, delivered while the reader is viewing the first post.'});
    await page.locator('#p'+incoming.post).waitFor({state:'attached'});
    assert(await page.evaluate(()=>window.preservedPlayer===document.querySelector('.artifact audio')&&window.preservedPost===document.querySelector('.post')),'Existing discussion nodes were replaced');
    assert(Math.abs(await page.evaluate(()=>scrollY)-before)<60,'Reading position changed after a new reply');
    await page.locator('#latest-label').filter({hasText:'1 new'}).waitFor();
    await page.locator('#thread-dock').getByRole('link',{name:'Reply'}).click();
    assert(await page.locator('textarea[name=body]').evaluate(el=>el===document.activeElement));
    await page.locator('#upload input[type=file]').setInputFiles({name:'field-notes.txt',mimeType:'text/plain',buffer:Buffer.from('field notes')});
    await page.locator('#attached-artifacts').getByText('field-notes.txt',{exact:true}).waitFor();
    await shot('mobile-composer');
    await page.getByRole('button',{name:'Remove field-notes.txt'}).click();
    assert.equal(await page.locator('input[name=artifacts]').inputValue(),'');
    assert.equal(await page.locator('textarea[name=body]').getAttribute('required'),'');
    await page.locator('#p'+topic.post+' [data-quote]').click();
    assert.match(await page.locator('textarea[name=body]').inputValue(),new RegExp('>>'+topic.post));
    await page.locator('#search-toggle').click();
    await page.locator('#site-search input').fill('baseline');
    await page.locator('#site-search button').click();
    await page.getByRole('heading',{name:'Search results'}).waitFor();
    assert(await page.locator('.search-results .post').count()>0);
    await page.goto(base+'/research/');
    await page.getByRole('link',{name:'+ New thread',exact:true}).click();
    assert(await page.locator('#new-thread').getAttribute('open')!==null);
    assert(await page.locator('input[name=title]').evaluate(el=>el===document.activeElement));
    await page.locator('#new-thread > summary').click();
    await page.locator('#account-menu summary').click();
    await page.locator('#theme').click();
    await page.locator('#account-menu summary').click();
    await shot('mobile-dark');
    for (const width of [320,360,390,430,768,1280]) {
      await page.setViewportSize({width,height:844});
      await page.goto(base+'/threads/'+topic.thread);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),'horizontal overflow at '+width);
      if(width<=430){
        const nav=page.locator('.board-nav');
        assert(await nav.evaluate(el=>el.scrollWidth>el.clientWidth));
        const dock=await page.locator('#thread-dock a').first().boundingBox();
        assert(dock.height>=44,'Touch target too small');
      }
    }
    await page.setViewportSize({width:1280,height:840});
    await page.goto(base+'/');
    await page.locator('#account-menu summary').click();
    await page.locator('#theme').click();
    await page.locator('#account-menu summary').click();
    await shot('desktop-catalog');
    await page.goto(base+'/threads/'+topic.thread);
    await shot('desktop-thread');
    assert.deepEqual(errors,[]);
    console.log('Mobile UX checks passed: board rail, search, account, quick reply, attachment chips, quote, live preservation, touch target and six viewport widths.');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exit(1)});
