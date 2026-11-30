import test from 'node:test';
import assert from 'node:assert/strict';
import {requestPhotoPrint} from '../app/lib/photo-print-request.mjs';
import {PRINT_LEDGER_PREFIX,listPrintRequests,markPrintOutcome,recoverPrintRequests} from '../app/lib/print-ledger.mjs';
import {workspace,liveWorkspace,demoWorkspace,usage,OCTOBER_ADMIN_EVENT_ID} from '../app/lib/event-workspace.mjs';

const artifact=Object.freeze({file:{name:'finished-photo.jpg'},printPdf:{file:{name:'finished-photo.pdf'}}});
const settings={includedPrints:10,printingEnabled:true};
const scope=()=>workspace('?booth_event=photo-print-accounting');
function memory(seed={}){
 const values=new Map(Object.entries(seed));let intercept=()=>{};
 return {values,getItem:key=>values.get(key)??null,setItem(key,value){intercept(key,String(value));values.set(key,String(value));},failWhen(fn){intercept=fn;},clearFailure(){intercept=()=>{};}};
}
function deferred(){let resolve,reject;const promise=new Promise((ok,no)=>{resolve=ok;reject=no;});return {promise,resolve,reject};}
const abort=()=>Object.assign(new Error('Share canceled'),{name:'AbortError'});

test('request reserves and logs synchronously before handing the original artifact to the device',async()=>{
 const s=scope(),storage=memory({[s.usage]:'2'}),pending=deferred();let opened=0;
 const request=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint(value){
  opened++;assert.strictEqual(value,artifact);assert.equal(storage.getItem(s.usage),'3');
  assert.equal(listPrintRequests(storage,s).length,1);assert.equal(listPrintRequests(storage,s)[0].status,'requested');
  return {method:'photo-share',completion:pending.promise};
 }});
 assert.equal(opened,1,'the native share opens before requestPhotoPrint returns');
 assert.equal(request.demo,false);assert.equal(typeof request.id,'string');
 pending.resolve();await request.completion;
 assert.equal(storage.getItem(s.usage),'3');assert.equal(listPrintRequests(storage,s)[0].status,'requested','successful sharing is not paper confirmation');
});

test('canceling native sharing restores exactly its reservation and preserves unrelated data',async()=>{
 const s=scope(),storage=memory({[s.usage]:'2','another-event-counter':'17','saved-photos':'UNCHANGED'}),pending=deferred();
 const request=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint:()=>({method:'photo-share',completion:pending.promise})});
 pending.reject(abort());
 await assert.rejects(request.completion,error=>error.name==='AbortError'&&error.printCreditRestored===true&&error.printRequestId===request.id);
 assert.equal(storage.getItem(s.usage),'2');assert.equal(storage.getItem('another-event-counter'),'17');assert.equal(storage.getItem('saved-photos'),'UNCHANGED');
 assert.equal(listPrintRequests(storage,s)[0].status,'failed');
 recoverPrintRequests(storage,s);recoverPrintRequests(storage,s);assert.equal(storage.getItem(s.usage),'2');
});

test('failed native sharing leaves a retry available without treating the photo as printed',async()=>{
 const s=scope(),storage=memory({[s.usage]:'9'});
 const request=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint:()=>({method:'photo-share',completion:Promise.reject(new Error('Device sharing failed'))})});
 await assert.rejects(request.completion,error=>error.printCreditRestored===true);
 assert.equal(storage.getItem(s.usage),'9');assert.equal(listPrintRequests(storage,s)[0].status,'failed');
 const retry=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint:()=>({method:'pdf',completion:Promise.resolve()})});
 await retry.completion;assert.equal(storage.getItem(s.usage),'10');assert.equal(listPrintRequests(storage,s).find(item=>item.id===retry.id).status,'requested');
});

test('opening a PDF remains a pending physical request and retains its viewer cleanup handle',async()=>{
 const s=scope(),storage=memory({[s.usage]:'0'});let closed=0;const close=()=>closed++;
 const request=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint:()=>({method:'pdf',completion:Promise.resolve({opened:true}),close})});
 assert.strictEqual(request.close,close);assert.deepEqual(await request.completion,{opened:true});
 assert.equal(closed,0);assert.equal(storage.getItem(s.usage),'1');assert.equal(listPrintRequests(storage,s)[0].status,'requested');
});

test('a synchronous blocked popup restores the reservation and marks that attempt failed',()=>{
 const s=scope(),storage=memory({[s.usage]:'2'});
 assert.throws(()=>requestPhotoPrint({artifact,scope:s,settings,storage,openPrint(){throw Object.assign(new Error('Allow the print photo to open'),{code:'PHOTO_PRINT_POPUP_BLOCKED'});}}),error=>error.code==='PHOTO_PRINT_POPUP_BLOCKED'&&error.printCreditRestored===true);
 assert.equal(storage.getItem(s.usage),'2');assert.equal(listPrintRequests(storage,s)[0].status,'failed');
});

test('printing disabled or allowance exhausted never opens the device or changes accounting',()=>{
 for(const rules of [{includedPrints:2},{includedPrints:10,printingEnabled:false}]){
  const s=scope(),storage=memory({[s.usage]:'2'}),before=[...storage.values];let opened=0;
  assert.throws(()=>requestPhotoPrint({artifact,scope:s,settings:rules,storage,openPrint(){opened++;}}),/disabled|allowance/);
  assert.equal(opened,0);assert.deepEqual([...storage.values],before);
 }
});

test('counter storage failure prevents device handoff and never creates a print record',()=>{
 const s=scope(),storage=memory({[s.usage]:'2'});let opened=0;
 storage.failWhen(key=>{if(key===s.usage)throw new Error('Counter storage full');});
 assert.throws(()=>requestPhotoPrint({artifact,scope:s,settings,storage,openPrint(){opened++;}}),error=>/Counter storage/.test(error.message)&&error.printCreditRestored===true);
 assert.equal(opened,0);assert.equal(storage.getItem(s.usage),'2');assert.equal(listPrintRequests(storage,s).length,0);
});

test('ledger storage failure restores a saved debit before any device handoff',()=>{
 const s=scope(),storage=memory({[s.usage]:'2'});let opened=0;
 storage.failWhen(key=>{if(key.startsWith(PRINT_LEDGER_PREFIX))throw new Error('Ledger storage full');});
 assert.throws(()=>requestPhotoPrint({artifact,scope:s,settings,storage,openPrint(){opened++;}}),error=>/Ledger storage/.test(error.message)&&error.printCreditRestored===true);
 assert.equal(opened,0);assert.equal(storage.getItem(s.usage),'2');assert.equal(listPrintRequests(storage,s).length,0);
});

test('a failed pre-handoff rollback reports unresolved credit instead of claiming a refund',()=>{
 const s=scope(),storage=memory({[s.usage]:'2'});let opened=0;
 storage.failWhen((key,value)=>{if(key.startsWith(PRINT_LEDGER_PREFIX)||key===s.usage&&value==='2')throw new Error('Storage unavailable');});
 assert.throws(()=>requestPhotoPrint({artifact,scope:s,settings,storage,openPrint(){opened++;}}),error=>error.printCreditRestored===false&&/staff review/.test(error.message));
 assert.equal(opened,0);assert.equal(storage.getItem(s.usage),'3');
});

test('interrupted cancellation refund retains recoverable intent and refunds only once',async()=>{
 const s=scope(),storage=memory({[s.usage]:'2'}),pending=deferred();
 const request=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint:()=>({method:'photo-share',completion:pending.promise})});
 storage.failWhen((key,value)=>{if(key.startsWith(PRINT_LEDGER_PREFIX)&&JSON.parse(value)[0].status==='failed')throw new Error('Ledger completion interrupted');});
 pending.reject(abort());
 await assert.rejects(request.completion,error=>error.printCreditRestored===false&&error.printRequestId===request.id&&/staff review/.test(error.message));
 assert.equal(storage.getItem(s.usage),'2');assert.equal(listPrintRequests(storage,s)[0].status,'requested');assert(listPrintRequests(storage,s)[0].pendingRefund);
 storage.clearFailure();recoverPrintRequests(storage,s);recoverPrintRequests(storage,s);
 assert.equal(storage.getItem(s.usage),'2');assert.equal(listPrintRequests(storage,s)[0].status,'failed');
});

test('staff-restored cancellation is not refunded twice when native rejection arrives later',async()=>{
 const s=scope(),storage=memory({[s.usage]:'2'}),pending=deferred();
 const request=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint:()=>({method:'photo-share',completion:pending.promise})});
 markPrintOutcome(storage,s,request.id,'failed');pending.reject(abort());
 await assert.rejects(request.completion,error=>error.printCreditRestored===true);
 assert.equal(storage.getItem(s.usage),'2');assert.equal(listPrintRequests(storage,s)[0].status,'failed');
});

test('a physically confirmed request is not auto-refunded by a later share error',async()=>{
 const s=scope(),storage=memory({[s.usage]:'2'}),pending=deferred();
 const request=requestPhotoPrint({artifact,scope:s,settings,storage,openPrint:()=>({method:'photo-share',completion:pending.promise})});
 markPrintOutcome(storage,s,request.id,'printed');pending.reject(abort());
 await assert.rejects(request.completion,error=>error.printCreditRestored===false);
 assert.equal(storage.getItem(s.usage),'3');assert.equal(listPrintRequests(storage,s)[0].status,'printed');
});

test('October transfer counts both entry points but reserves and refunds only its own counter',async()=>{
 const transferred=workspace('?booth_event='+OCTOBER_ADMIN_EVENT_ID),original=liveWorkspace();
 const storage=memory({[original.usage]:'7',[transferred.usage]:'2'}),pending=deferred();
 const request=requestPhotoPrint({artifact,scope:transferred,settings,storage,openPrint:()=>({method:'photo-share',completion:pending.promise})});
 assert.equal(usage(storage,transferred),10);assert.equal(storage.getItem(original.usage),'7');assert.equal(storage.getItem(transferred.usage),'3');
 let opened=0;assert.throws(()=>requestPhotoPrint({artifact,scope:original,settings,storage,openPrint(){opened++;}}),/allowance/);assert.equal(opened,0);
 pending.reject(abort());await assert.rejects(request.completion,error=>error.printCreditRestored===true);
 assert.equal(storage.getItem(original.usage),'7');assert.equal(storage.getItem(transferred.usage),'2');assert.equal(usage(storage,original),9);
});

test('demo handoff and cancellation preserve all demo and paid storage exactly',async()=>{
 const demo=demoWorkspace(),original=liveWorkspace(),transferred=workspace('?booth_event='+OCTOBER_ADMIN_EVENT_ID);
 for(const fail of [false,true]){
  const storage=memory({[demo.usage]:'3',[original.usage]:'9',[transferred.usage]:'6','event-photos':'UNCHANGED'}),before=[...storage.values],pending=deferred();
  storage.failWhen(()=>{throw new Error('Demo must not write storage');});
  const request=requestPhotoPrint({artifact,scope:demo,settings,storage,openPrint:()=>({method:'photo-share',completion:pending.promise})});
  assert.equal(request.id,null);assert.equal(request.demo,true);
  if(fail){pending.reject(abort());await assert.rejects(request.completion,error=>error.printCreditRestored===true);}else{pending.resolve();await request.completion;}
  assert.deepEqual([...storage.values],before);
 }
});
