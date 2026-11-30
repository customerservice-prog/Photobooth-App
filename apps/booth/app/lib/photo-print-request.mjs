import {openPhotoPrint} from './photo-print.mjs';
import {normalizePrintPackage,canPrint} from './print-package.mjs';
import {usage,ownPrintUsage} from './event-workspace.mjs';
import {recoverPrintRequests,logPrintRequest,markPrintOutcome} from './print-ledger.mjs';

function printError(error,restored,id=null,message){
 const failure=new Error(message||error?.message||'Photo printing could not open. Please try again.');
 failure.name=message?'PrintCreditError':error?.name||'Error';
 if(error?.code)failure.code=error.code;
 failure.cause=error;
 failure.printCreditRestored=restored;
 failure.printRequestId=id;
 return failure;
}

function demoUsage(storage,scope){
 // Rehearsal never recovers, reserves or refunds a paid print. Even its own
 // historical demo counter is read without running ledger recovery writes.
 const raw=storage.getItem(scope.usage);
 if(raw===null)return 0;
 if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw new Error('The print counter needs staff review. It was not reset.');
 return Number(raw);
}

function restoreRequest(storage,scope,id){
 // A staff action or interrupted refund may already have restored this exact
 // request. Recover the recorded intent before deciding whether to debit again.
 const recorded=recoverPrintRequests(storage,scope).find(item=>item.id===id);
 if(recorded?.status==='failed')return;
 if(recorded?.status!=='requested')throw new Error('This print request needs staff review before its credit can be restored.');
 markPrintOutcome(storage,scope,id,'failed');
}

function failedHandoff(error,{storage,scope,id,ownUsed,debited}){
 try{
  if(id)restoreRequest(storage,scope,id);
  else if(debited){
   // No ledger record could be saved, so restore only the reservation we just
   // wrote. Never overwrite a different counter value from another booth tab.
   if(storage.getItem(scope.usage)!==String(ownUsed+1))throw new Error('The print counter changed before the reservation could be restored.');
   storage.setItem(scope.usage,String(ownUsed));
  }
 }catch(refundError){
  const failure=printError(error,false,id,'Printing did not finish opening, and its print credit needs staff review. Your photo is still here.');
  failure.refundError=refundError;
  return failure;
 }
 return printError(error,true,id);
}

// Keep this function synchronous through openPrint: an iPad file share must
// start in the original tap's activation, after the JPEG/PDF is already ready.
// Resolution means only that the file was handed off; paper is confirmed by staff.
export function requestPhotoPrint({artifact,scope,settings,storage,openPrint=openPhotoPrint}){
 const rules=normalizePrintPackage(settings),demo=scope.demo===true;
 let ownUsed=0,debited=false,id=null,handoff;
 try{
  if(!demo)recoverPrintRequests(storage,scope);
  const used=demo?demoUsage(storage,scope):usage(storage,scope);
  if(!canPrint(rules,used,false))throw new Error(!rules.printingEnabled?'Printing is disabled for this event.':'The event print allowance has been reached. Digital delivery is still available.');
  if(!demo){
   ownUsed=ownPrintUsage(storage,scope);
   storage.setItem(scope.usage,String(ownUsed+1));debited=true;
   // A storage failure must stop before a native share or PDF viewer opens.
   id=logPrintRequest(storage,scope).id;
  }
  handoff=openPrint(artifact);
 }catch(error){
  throw failedHandoff(error,{storage,scope,id,ownUsed,debited});
 }
 const completion=Promise.resolve(handoff.completion).catch(error=>{
  throw failedHandoff(error,{storage,scope,id,ownUsed,debited});
 });
 return {...handoff,id,demo,completion};
}
