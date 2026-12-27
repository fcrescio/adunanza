const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const base = process.env.ADUNANZA_URL || 'http://127.0.0.1:8080';
  const browser = await chromium.launch({headless: true, args: [
    '--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'
  ]});
  const errors = [];
  async function login(context) {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.locator('input[name=name]').fill('human');
    await page.locator('input[name=password]').fill('testing-human-password');
    await page.getByRole('button', {name:'Sign in'}).click();
    await page.waitForURL(base+'/');
    return page;
  }
  async function getArtifact(page, id) {
    const res = await page.request.get(base + '/api/v1/artifacts/' + id);
    assert.equal(res.status(), 200);
    return res.json();
  }
  try {
    const desktop = await browser.newContext({viewport:{width:1280,height:800}, permissions:['camera','microphone']});
    await desktop.addInitScript(() => {
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.testTracks = [];
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await original(constraints);
        window.testTracks.push(...stream.getTracks());
        return stream;
      };
    });
    const page = await login(desktop);
    await page.goto(base+'/validation/');
    await page.getByRole('link',{name:'+ New thread',exact:true}).click();
    await page.locator('input[name=title]').fill('Device artifact capture');
    // Desktop webcam preview; cancellation releases the physical device.
    await page.getByRole('button',{name:'Take photo',exact:true}).click();
    await page.locator('#camera-preview').waitFor({state:'visible'});
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    assert(await page.evaluate(() => window.testTracks.every(track=>track.readyState==='ended')));
    await page.getByRole('button',{name:'Take photo',exact:true}).click();
    await page.getByRole('button',{name:'Capture photo',exact:true}).click();
    await page.locator('#capture-status').filter({hasText:'Photo attached as artifact #'}).waitFor();
    const photoID = Number(await page.locator('input[name=artifacts]').inputValue());
    assert.equal((await getArtifact(page, photoID)).mime, 'image/jpeg');
    assert(await page.evaluate(() => window.testTracks.every(track=>track.readyState==='ended')));
    // Microphone recording, a failed upload, and retry from the preserved preview.
    await page.getByRole('button',{name:'Record audio',exact:true}).click();
    await page.getByRole('button',{name:'Stop recording',exact:true}).waitFor();
    assert(await page.getByRole('button',{name:'Create thread',exact:true}).isDisabled());
    await page.waitForTimeout(1400);
    await page.getByRole('button',{name:'Stop recording',exact:true}).click();
    await page.locator('#audio-preview').waitFor({state:'visible'});
    assert(await page.evaluate(() => window.testTracks.every(track=>track.readyState==='ended')));
    await page.locator('#recorded-audio').evaluate(el=>el.load());
    await page.waitForFunction(()=>document.querySelector('#recorded-audio').readyState>=2);
    await page.route('**/api/v1/artifacts', route => route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Test upload failure'})}),{times:1});
    await page.getByRole('button',{name:'Attach recording',exact:true}).click();
    await page.locator('#capture-status').filter({hasText:'Test upload failure'}).waitFor();
    assert(await page.locator('#audio-preview').isVisible());
    await page.getByRole('button',{name:'Attach recording',exact:true}).click();
    await page.locator('#capture-status').filter({hasText:'Recording attached as artifact #'}).waitFor();
    const ids = (await page.locator('input[name=artifacts]').inputValue()).split(',').map(Number);
    assert.equal(ids.length,2);
    assert.equal(ids[0],photoID);
    const audioID=ids[1];
    const audioMeta=await getArtifact(page,audioID);
    assert.match(audioMeta.mime,/^audio\/(webm|ogg|mp4)$/);
    assert(audioMeta.size>0);
    const download=await page.request.get(base+'/api/v1/artifacts/'+audioID+'/download');
    assert.match(download.headers()['content-type'],/^audio\//);
    assert.match(download.headers()['content-disposition'],/^inline/);
    const audioBytes=await download.body();
    // Discarding another recording must not add another attachment.
    await page.getByRole('button',{name:'Record audio',exact:true}).click();
    await page.getByRole('button',{name:'Stop recording',exact:true}).waitFor();
    await page.waitForTimeout(1200);
    await page.getByRole('button',{name:'Stop recording',exact:true}).click();
    await page.getByRole('button',{name:'Discard',exact:true}).click();
    assert.equal(await page.locator('input[name=artifacts]').inputValue(),ids.join(','));
    assert.equal(await page.locator('textarea[name=body]').getAttribute('required'),null);
    await page.getByRole('button',{name:'Create thread',exact:true}).click();
    await page.waitForURL(/\/threads\/\d+/);
    const threadURL=page.url();
    await page.locator('.artifact img').waitFor({state:'visible'});
    await page.locator('.artifact audio').waitFor({state:'visible'});
    await page.locator('.artifact audio').evaluate(el=>el.load());
    await page.waitForFunction(()=>document.querySelector('.artifact audio').readyState>=2);
    // Android viewport and native camera picker path. The file chooser supplies a
    // real PNG fixture to simulate selection from the device camera application.
    const mobile = await browser.newContext({
      viewport:{width:390,height:844},isMobile:true,hasTouch:true,
      userAgent:'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      permissions:['microphone','camera']
    });
    const phone = await login(mobile);
    await phone.goto(threadURL);
    await phone.locator('textarea[name=body]').fill('Android camera and microphone');
    assert.equal(await phone.locator('#native-photo').getAttribute('capture'),'environment');
    await phone.route('**/api/v1/artifacts', route => route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Photo upload failure'})}),{times:1});
    const picker=phone.waitForEvent('filechooser');
    await phone.getByRole('button',{name:'Take photo',exact:true}).click();
    await (await picker).setFiles(path.resolve(__dirname,'../static/icon-192.png'));
    await phone.locator('#capture-status').filter({hasText:'Photo upload failure'}).waitFor();
    await phone.getByRole('button',{name:'Retry photo upload',exact:true}).click();
    await phone.locator('#capture-status').filter({hasText:'Photo attached as artifact #'}).waitFor();
    const mobilePhoto=Number(await phone.locator('input[name=artifacts]').inputValue());
    assert.equal((await getArtifact(phone,mobilePhoto)).mime,'image/png');
    await phone.getByRole('button',{name:'Record audio',exact:true}).click();
    await phone.getByRole('button',{name:'Stop recording',exact:true}).waitFor();
    await phone.waitForTimeout(1200);
    await phone.getByRole('button',{name:'Stop recording',exact:true}).click();
    await phone.getByRole('button',{name:'Attach recording',exact:true}).click();
    await phone.locator('#capture-status').filter({hasText:'Recording attached as artifact #'}).waitFor();
    assert.equal((await phone.locator('input[name=artifacts]').inputValue()).split(',').length,2);
    await phone.getByRole('button',{name:'Reply',exact:true}).click();
    await phone.getByText('Android camera and microphone',{exact:true}).waitFor();
    assert.equal(await phone.locator('.artifact audio').count(),2);
    // Fallback when MediaRecorder is unavailable uses native audio selection.
    await mobile.addInitScript(()=>Object.defineProperty(window,'MediaRecorder',{value:undefined}));
    await phone.reload();
    const audioPicker=phone.waitForEvent('filechooser');
    await phone.getByRole('button',{name:'Record audio',exact:true}).click();
    await (await audioPicker).setFiles({name:audioMeta.filename,mimeType:audioMeta.mime,buffer:audioBytes});
    await phone.locator('#audio-preview').waitFor({state:'visible'});
    await phone.getByRole('button',{name:'Attach recording',exact:true}).click();
    await phone.locator('#capture-status').filter({hasText:'Recording attached as artifact #'}).waitFor();
    await phone.getByRole('button',{name:'Reply',exact:true}).click();
    await phone.waitForFunction(()=>document.querySelectorAll('.artifact audio').length===3);
    for (const width of [320,390,1280]) {
      await phone.setViewportSize({width,height:844});
      assert(await phone.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),'horizontal overflow at '+width);
    }
    assert.deepEqual(errors,[]);
    console.log('Capture browser checks passed: webcam, native Android camera picker, microphone on desktop/mobile, preview, discard, retry, inline playback, native audio fallback and device release.');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exit(1)});
