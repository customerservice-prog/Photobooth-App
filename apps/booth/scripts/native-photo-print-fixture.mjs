import assert from 'node:assert/strict';

// A native-file boundary fixture, never a real share or printer operation.
// Run the production iPad routing and retain the actual File handed to it.
export async function installNativePhotoPrintMock(context,{forbidShare=false}={}){
 await context.addInitScript(({forbidShare})=>{
  const define=(key,value)=>Object.defineProperty(navigator,key,{configurable:true,value});
  define('userAgent','Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1');
  define('platform','iPad');define('maxTouchPoints',5);
  const valid=data=>Array.isArray(data?.files)&&data.files.length===1&&data.files[0] instanceof File&&data.files[0].type==='image/jpeg'&&data.files[0].size>0;
  define('canShare',valid);
  window.__nativePhotoPrints=[];window.__nativePhotoPrintAttempts=0;window.__unexpectedPagePrints=0;
  window.print=()=>{window.__unexpectedPagePrints++;throw new Error('Photo printing must hand off a JPEG, not print this webpage');};
  define('share',data=>{
   window.__nativePhotoPrintAttempts++;
   if(forbidShare)throw new Error('This welcome-only proof must not share a photo');
   if(!valid(data))throw new Error('Native print requires exactly one complete JPEG file');
   const file=data.files[0],record={name:file.name,type:file.type,size:file.size,previewSource:document.querySelector('[data-testid="approved-finished-jpeg"]')?.getAttribute('src')||null};
   window.__nativePhotoPrints.push(record);
   return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>{record.dataUrl=reader.result;resolve();};
    reader.onerror=()=>{record.error='The captured print file could not be read';reject(new Error(record.error));};
    reader.readAsDataURL(file);
   });
  });
 },{forbidShare});
}

export async function assertNativePhotoPrint(page,count,expectedDataUrl){
 if(count)await page.waitForFunction(expected=>{
  const last=window.__nativePhotoPrints?.[expected-1];
  return Boolean(last?.dataUrl||last?.error||window.__unexpectedPagePrints);
 },count);
 const actual=await page.evaluate(()=>({
  attempts:window.__nativePhotoPrintAttempts,pagePrints:window.__unexpectedPagePrints,
  count:window.__nativePhotoPrints.length,last:window.__nativePhotoPrints.at(-1)
 }));
 assert.equal(actual.pagePrints,0,'the app never invokes webpage printing');
 assert.equal(actual.attempts,count,'one native photo handoff per Print tap');
 assert.equal(actual.count,count);
 if(!count)return;
 assert.equal(actual.last.error,undefined);assert.equal(actual.last.type,'image/jpeg');assert(actual.last.size>0);
 assert.match(actual.last.previewSource,/^data:image\/jpeg;base64,/);
 assert.equal(actual.last.dataUrl,actual.last.previewSource,'the device receives the exact JPEG displayed to the guest');
 if(expectedDataUrl)assert.equal(actual.last.dataUrl,expectedDataUrl,'the native file retains the original approved preview bytes');
}
