'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import GuestReadyPreview from './components/GuestReadyPreview';
import WelcomeScreen from './components/WelcomeScreen';
import StaffDashboard from './components/StaffDashboard';
import PhotoCapture from './components/PhotoCapture';
import {approvedCaptureFrame} from './lib/capture-framing.mjs';
import {runPhotoSequence,takeFreshPhoto,waitForPose} from './lib/photo-sequence.mjs';
import {playPhotoCue,preparePhotoAudio,speakCue,stopTalking} from './lib/photo-voice.mjs';
import {normalizeGuestPause,waitForGuestReady} from './lib/guest-pause.mjs';
import {normalizeEventConfig} from './lib/event-config.mjs';
import {normalizePrintPackage,printsRemaining} from './lib/print-package.mjs';
import {composePhotoStrip} from './lib/photo-strip.mjs';
import {workspace,readEventDraft,saveEventDraft,usage,ownPrintUsage,readyForEvent} from './lib/event-workspace.mjs';
import {savePose,saveCapture,saveKeepsake,archiveCount,recentCaptures,openArchive,capturePoses,importLegacyCaptures} from './lib/event-photo-archive.mjs';
import {createScreenAwakeController,readScreenAwakeSetting,saveScreenAwakeSetting} from './lib/screen-awake.mjs';
import {activeEventDestination} from './lib/active-event.mjs';
import {eventHome,withReturnTo} from './lib/staff-navigation.mjs';
import {backupEnabled,saveBackupToken,syncEventPhotos} from './lib/backup-sync.mjs';
import {markPrintOutcome,recoverPrintRequests} from './lib/print-ledger.mjs';
import {requestPhotoPrint} from './lib/photo-print-request.mjs';
import './event-prep/preparation.css';
const RESET_MS=90000;
const defaultCfg={title:'Our Celebration',subtitle:'Friendly Photo Booth',date:new Date().toLocaleDateString('en-US',{month:'long',day:'numeric',year:'numeric'}),type:'other',printPackage:normalizePrintPackage()};
const bryanCfg={title:'Bryan Wedding',subtitle:'A Wedding Celebration',date:'September 19, 2026',type:'wedding'};
const eventTypes={
  wedding:{name:'Wedding'},birthday:{name:'Birthday'},mitzvah:{name:'Bar / Bat Mitzvah'},graduation:{name:'Graduation'},corporate:{name:'Corporate Event'},other:{name:'Celebration'}
};
const filters={original:'none',glam:'brightness(1.08) contrast(.96) saturate(.88)',bw:'grayscale(1) contrast(1.08) brightness(1.04)',warm:'sepia(.18) saturate(.92) brightness(1.03)'};
export default function Booth(){
  const [scope,setScope]=useState(workspace()),[initialized,setInitialized]=useState(false);
  const {config:CFG,photos:STORE,usage:PRINT_USAGE}=scope;
  const[step,setStep]=useState('welcome'),[photo,setPhoto]=useState(null),[poses,setPoses]=useState([]),[error,setError]=useState(''),[online,setOnline]=useState(true),[saved,setSaved]=useState(0),[operator,setOperator]=useState(false),[printing,setPrinting]=useState(false),[cfg,setCfg]=useState(defaultCfg),[gallery,setGallery]=useState([]),[filter,setFilter]=useState('original'),[template,setTemplate]=useState('ivory'),[installOpen,setInstallOpen]=useState(false),[installed,setInstalled]=useState(false),[editing,setEditing]=useState(false),[starting,setStarting]=useState(false),[previewActive,setPreviewActive]=useState(false),[capture,setCapture]=useState({phase:'ready',current:1,total:4,completed:0,shots:[]}),[sessionShots,setSessionShots]=useState(4),[printsUsed,setPrintsUsed]=useState(0),[voiceStatus,setVoiceStatus]=useState('idle');
  const video=useRef(null),stream=useRef(null),timer=useRef(null),startGuard=useRef(false),run=useRef(0),printCleanup=useRef(()=>{}),captureId=useRef(null),printGuard=useRef(false),latestPrintRequest=useRef(null),captureAbort=useRef(null),capturePhase=useRef('ready'),resumeGuestPause=useRef(null);
  const captureStored=useRef(false),capturePayload=useRef(null),captureSession=useRef(null);
  // The staff preference is per iPad, not per guest or transferred event.
  // Keeping the display awake is best-effort; iPad Guided Access is the OS lock.
  const [backupStatus,setBackupStatus]=useState('not-enabled');
  const [keepScreenAwake,setKeepScreenAwake]=useState(true);
  const [screenAwakeStatus,setScreenAwakeStatus]=useState('requesting');
  const screenAwakeController=useRef(null);
  useEffect(()=>{
    const wanted=readScreenAwakeSetting(localStorage);
    setKeepScreenAwake(wanted);
    const controller=createScreenAwakeController({doc:document,win:window,nav:navigator,onStatus:setScreenAwakeStatus});
    screenAwakeController.current=controller;
    controller.start(wanted);
    return()=>{screenAwakeController.current=null;controller.stop();};
  },[]);
  function changeKeepScreenAwake(next){
    setKeepScreenAwake(next);
    screenAwakeController.current?.setEnabled(next);
    if(!saveScreenAwakeSetting(localStorage,next))
      setError('This iPad could not remember the screen setting. Check storage before the event.');
  }
  function retryScreenAwake(){void screenAwakeController.current?.retry();}
  useEffect(()=>{
    let active=true;
    setOnline(navigator.onLine);setInstalled(navigator.standalone===true||window.matchMedia?.('(display-mode: standalone)').matches===true);
    const f=()=>setOnline(navigator.onLine);addEventListener('online',f);addEventListener('offline',f);
    async function load(){try{
      const params=new URLSearchParams(window.location.search);
      if(!params.has('booth_event')&&!params.has('event')&&params.get('local')!=='1'){
        const assigned=activeEventDestination(localStorage);
        if(assigned){window.location.replace(assigned);return;}
      }
      const target=workspace(window.location.search);setScope(target);
      const c=target.managed?readEventDraft(localStorage):JSON.parse(localStorage.getItem(target.config)||'null');
      if(!target.imported&&!target.managed&&!c){window.location.replace('/launch');return;}
      if(target.imported&&!c){window.location.replace('/staff/start?event='+encodeURIComponent(target.id));return;}
      if(target.managed&&!target.demo&&!readyForEvent(c)){window.location.replace('/event-prep');return;}
      const used=usage(localStorage,target);setPrintsUsed(used);
      if(c&&typeof c==='object'){
        setCfg(normalizeEventConfig({...defaultCfg,...c,printPackage:normalizePrintPackage(c.printPackage),runtime:(target.managed||target.imported)?{demo:target.demo,setup:target.setup}:undefined,guestMode:(target.managed||target.imported)&&!target.demo?'approved':c.guestMode,type:Object.hasOwn(eventTypes,c.type)?c.type:(c.title==='Bryan Wedding'?'wedding':'other')}));
        if(['ivory','blush','champagne','custom'].includes(c.defaultTemplate)||(c.type==='graduation'&&c.defaultTemplate==='grad-gala')||(c.type==='other'&&c.defaultTemplate==='quince-royal'))setTemplate(c.defaultTemplate);
      }
      if(target.managed||target.imported){
        // A demo, a transferred event and a real October event never share data.
        if(target.managed&&localStorage.getItem(target.config)===null)saveEventDraft(localStorage,c);
        if(localStorage.getItem(target.usage)===null)localStorage.setItem(target.usage,String(ownPrintUsage(localStorage,target)));
      }else{
        // Preserve the original local backup, and import it once into the
        // larger binary archive. New captures never rewrite a base64 photo list.
        const a=JSON.parse(localStorage.getItem(target.photos)||'[]');
        await importLegacyCaptures(target.archive,a,c||defaultCfg);
      }
      const db=await openArchive();db.close();
      const [n,recent]=await Promise.all([archiveCount(target.archive),recentCaptures(target.archive)]);
      if(active){setSaved(n);setGallery(recent);}
      if(active)setInitialized(true);
    }catch(e){if(active)setError(e.message||'Saved settings could not be read. No photos or counters were reset.');}}
    load();
    return()=>{active=false;removeEventListener('online',f);removeEventListener('offline',f);clearTimeout(timer.current);printCleanup.current();captureAbort.current?.abort();stopTalking();run.current++;stopCamera();};
  },[]);
  useEffect(()=>{
    clearTimeout(timer.current);
    if(step!=='preview'||editing||operator||printing||previewActive)return;
    const arm=()=>{clearTimeout(timer.current);timer.current=setTimeout(reset,RESET_MS)};
    arm();addEventListener('pointerdown',arm);addEventListener('keydown',arm);
    return()=>{clearTimeout(timer.current);removeEventListener('pointerdown',arm);removeEventListener('keydown',arm)};
  },[step,editing,operator,printing,previewActive]);
  const archiveArtifact=useCallback(async artifact=>{
    if(!captureId.current)throw new Error('The captured photo is not available.');
    if(!captureStored.current){
      const pending=capturePayload.current;
      if(!pending)throw new Error('The original photo could not be recovered.');
      await saveCapture(scope.archive,captureId.current,pending.data,pending.shots,pending.cfg);
      captureStored.current=true;
      if(!captureSession.current?.counted){setSaved(n=>n+1);if(captureSession.current)captureSession.current.counted=true;}
      setGallery(old=>[{id:captureId.current,createdAt:new Date().toISOString(),data:pending.data},...old].slice(0,8));
    }
    await saveKeepsake(scope.archive,captureId.current,artifact.blob);
    setError(previous=>previous.startsWith('Photo captured, but')?'':previous);
  },[scope.archive]);
  async function waitForVideo(s){for(let i=0;i<50;i++){if(stream.current!==s)return false;const v=video.current;if(v){if(v.srcObject!==s)v.srcObject=s;v.play().catch(()=>{});if(v.videoWidth>0&&v.readyState>=2)return true}await new Promise(r=>setTimeout(r,80))}return false}
  useEffect(()=>{
    const stopHidden=()=>{if(document.visibilityState==='hidden'&&captureAbort.current&&!['processing','done'].includes(capturePhase.current)){cancelCapture('Photo session stopped when the booth went into the background. Tap Take a Photo to start again.');}};
    document.addEventListener('visibilitychange',stopHidden);return()=>document.removeEventListener('visibilitychange',stopHidden);
  },[]);
  async function begin(total=4){
    if(startGuard.current||!initialized)return;if(![1,4].includes(total))total=4;startGuard.current=true;setStarting(true);setSessionShots(total);stopTalking();const id=++run.current;
    const session={id:crypto.randomUUID(),counted:false};captureSession.current=session;captureId.current=session.id;captureStored.current=false;capturePayload.current=null;
    captureAbort.current?.abort();const controller=new AbortController();captureAbort.current=controller;capturePhase.current='ready';
    setCapture({phase:'ready',current:1,total,completed:0,shots:[]});
    setError('');setFilter('original');setTemplate(cfg.defaultTemplate||'ivory');setPhoto(null);setPoses([]);setEditing(false);stopCamera();
    try{
      // Audio starts on the guest tap, but cannot delay or prevent camera access.
      // Use the cheerful recorded voice when it succeeds; otherwise show the
      // same 3–2–1–Smile visual countdown and still capture every photograph.
      let audioReady=false;
      setVoiceStatus('starting');
      const audioPromise=preparePhotoAudio({playConfirmation:false}).then(()=>{
        if(id===run.current&&!controller.signal.aborted&&capturePhase.current!=='done'){
          audioReady=true;setVoiceStatus('playing');
        }
      },()=>{
        if(id===run.current&&!controller.signal.aborted&&capturePhase.current!=='done')
          setVoiceStatus('unavailable');
      });
      const s=await navigator.mediaDevices.getUserMedia({video:{facingMode:'user',width:{ideal:1920},height:{ideal:1080}},audio:false});
      if(id!==run.current||controller.signal.aborted){s.getTracks().forEach(t=>t.stop());return;}
      stream.current=s;setStep('camera');const ready=await waitForVideo(s);
      if(id!==run.current||stream.current!==s)return;
      if(!ready)throw new Error('Camera was not ready. Allow camera access, then try again.');
      // Wait at most one second for optional audio. No network/audio failure
      // can hold the camera or the guest hostage.
      await Promise.race([audioPromise,waitForPose(1000,controller.signal)]);
      if(!audioReady)setVoiceStatus('unavailable');
      await waitForPose(250,controller.signal);setStep('photoSeries');
      const shots=await runPhotoSequence({total,signal:controller.signal,pauseSeconds:normalizeGuestPause(cfg.photoPauseSeconds),
        onPause:({seconds,signal,onTick})=>waitForGuestReady({seconds,signal,onTick,registerReady:ready=>{resumeGuestPause.current=ready;}}),
        capture:async options=>{
          const frame=await takeFreshPhoto(video.current,options);
          try{await savePose(scope.archive,session.id,options.index+1,frame.data,cfg);}
          catch{throw new Error('The captured photo could not save on this iPad. Ask staff to check storage before taking more photos.');}
          if(!session.counted){session.counted=true;setSaved(n=>n+1);}
          return frame;
        },
        onProgress:next=>{if(id===run.current){capturePhase.current=next.phase;setCapture(next);}},
        onCue:cue=>{
          if(id!==run.current)return 0;
          if(audioReady){
            try{const duration=playPhotoCue(cue);if(duration)return duration;}catch{}
            audioReady=false;setVoiceStatus('unavailable');
          }
          // Speak through iPad text-to-speech if recorded clips fail.
          // The on-screen countdown remains authoritative if sound is muted.
          speakCue(cue);return 0;
        }
      });
      stopTalking();const data=total===1?shots[0]:await composePhotoStrip(shots,{...cfg,printPackage:{...cfg.printPackage,shotsPerSession:total}});if(id!==run.current)return;
      stopCamera();await save(data,shots,session);if(id!==run.current)return;
      capturePhase.current='done';setPoses(shots);setPhoto(data);setCapture({phase:'ready',current:1,total:shots.length,completed:0,shots:[]});setStep('preview');
    }catch(e){
      if(id!==run.current||controller.signal.aborted)return;
      controller.abort();stopTalking();stopCamera();setCapture({phase:'ready',current:1,total:4,completed:0,shots:[]});
      setError(e.name==='NotAllowedError'?'Camera unavailable. Allow camera access for this booth, then try again.':e.message||'The photo session could not finish. Please try again.');setStep('welcome');
    }finally{if(id===run.current){captureAbort.current=null;startGuard.current=false;setStarting(false);}}
  }
  function readyForNextPhoto(){resumeGuestPause.current?.();}
  function cancelCapture(message=''){
    captureAbort.current?.abort();captureAbort.current=null;stopTalking();run.current++;stopCamera();startGuard.current=false;setStarting(false);captureId.current=null;capturePhase.current='ready';
    setCapture({phase:'ready',current:1,total:4,completed:0,shots:[]});setPhoto(null);setPoses([]);setError(message);setStep('welcome');
  }
  function captureFail(){setError('Camera was not ready. Please try again.');stopCamera();setStep('welcome')}
  async function save(data,shots,session){
    const id=session.id;captureId.current=id;
    captureStored.current=false;capturePayload.current={data,shots,cfg};
    try{await saveCapture(scope.archive,id,data,shots,cfg);captureStored.current=true;if(!session.counted){session.counted=true;setSaved(n=>n+1);}setGallery(old=>[{id,createdAt:new Date().toISOString(),data},...old].slice(0,8));}
    catch{setError('Photo captured, but the event archive could not save it. Keep this photo open and ask staff to check storage.');}
  }
  function persistConfig(next){try{const plain={...next};delete plain.runtime;if(scope.managed){plain.preparation={...plain.preparation,checks:{},colorsConfirmed:false};saveEventDraft(localStorage,plain);}else localStorage.setItem(CFG,JSON.stringify(plain));setCfg({...plain,runtime:cfg.runtime});setError('');return true}catch{setError('Event details could not be saved on this device. Keep the booth open and ask the attendant for help.');return false}}
  function saveConfig(e){e.preventDefault();const f=new FormData(e.currentTarget),currentPrint=normalizePrintPackage(cfg.printPackage),next={...cfg,title:f.get('title')?.toString().trim()||defaultCfg.title,subtitle:f.get('subtitle')?.toString().trim()||defaultCfg.subtitle,date:f.get('date')?.toString().trim()||defaultCfg.date,type:f.get('type')?.toString()||'other',printPackage:normalizePrintPackage({...currentPrint,includedPrints:f.get('includedPrints'),addOnPrints:f.get('addOnPrints'),shotsPerSession:f.get('shotsPerSession')})};if(next.type!==cfg.type||next.title!==cfg.title||next.subtitle!==cfg.subtitle)next.details={...cfg.details};if(persistConfig(next))setOperator(false)}
  function loadBryan(){if(persistConfig(bryanCfg)){setOperator(false);reset()}}
  function stopCamera(){stream.current?.getTracks().forEach(t=>t.stop());stream.current=null}
  function retake(){setPhoto(null);begin(sessionShots)}
  function finish(){setStep('thanks')}
  useEffect(()=>{if(step!=='thanks')return;const thankTimer=setTimeout(reset,4500);return()=>clearTimeout(thankTimer);},[step]);
  function reset(){latestPrintRequest.current=null;printCleanup.current();printGuard.current=false;setPreviewActive(false);captureAbort.current?.abort();captureAbort.current=null;stopTalking();startGuard.current=false;setStarting(false);run.current++;stopCamera();setPhoto(null);setPoses([]);setError('');setPrinting(false);setFilter('original');setTemplate(cfg.defaultTemplate||'ivory');setCapture({phase:'ready',current:1,total:4,completed:0,shots:[]});setSessionShots(4);setEditing(false);captureId.current=null;setStep('welcome')}
  function requestPrint(artifact){
    if(printGuard.current||printing)return false;
    printGuard.current=true;clearTimeout(timer.current);setPrinting(true);
    let active=true;
    const refreshUsage=()=>{
      try{setPrintsUsed(usage(localStorage,scope));}
      catch{setError('The print count could not be refreshed. Staff should check this request before another print.');}
    };
    try{
      // The actual photo file leaves the app here, synchronously on the tap.
      // The transaction keeps failed/canceled handoffs out of the allowance.
      const handoff=requestPhotoPrint({artifact,scope,settings:normalizePrintPackage(cfg.printPackage),storage:localStorage});
      latestPrintRequest.current=handoff.id;
      refreshUsage();
      const release=()=>{
        if(!active)return;
        printGuard.current=false;setPrinting(false);refreshUsage();
      };
      printCleanup.current=()=>{active=false;handoff.close?.();};
      const completion=handoff.completion.then(value=>{release();return value;},failure=>{
        if(failure.printCreditRestored&&latestPrintRequest.current===handoff.id)latestPrintRequest.current=null;
        release();throw failure;
      });
      return {...handoff,completion};
    }catch(failure){
      printGuard.current=false;setPrinting(false);
      if(failure.printCreditRestored===false)latestPrintRequest.current=failure.printRequestId;
      refreshUsage();
      setError(failure.message||'The photo print could not open. Your photo is still saved.');
      throw failure;
    }
  }
  function resolveLatestPrint(outcome){
     if(scope.demo){printCleanup.current();return true;}
     const id=latestPrintRequest.current;
     if(!id){setError('No saved print request to confirm. Ask staff to review the print counter.');return false;}
     const ok=reviewPrint(id,outcome);
     if(ok){latestPrintRequest.current=null;printCleanup.current();}
     return ok;
   }
   function reviewPrint(id,outcome){
    try{
      // An interrupted automatic refund may have recovered on the latest
      // counter read. Staff may acknowledge that same failure without crediting
      // it twice; a physically confirmed request is never treated as failed.
      const existing=recoverPrintRequests(localStorage,scope).find(entry=>entry.id===id);
      if(!(outcome==='failed'&&existing?.status==='failed'))markPrintOutcome(localStorage,scope,id,outcome);
      setPrintsUsed(usage(localStorage,scope));return true;
    }
    catch(e){setError(e.message||'Print request could not be updated.');return false;}
  }
  function testSpeaker(){preparePhotoAudio().then(()=>setVoiceStatus('playing')).catch(()=>setVoiceStatus('blocked'));}
  async function recover(p){const token=++run.current;setError('');let originals=[];try{originals=await capturePoses(scope.archive,p.id);}catch{setError('The original poses could not be opened. The saved photo is still available.');}if(token!==run.current)return;captureId.current=p.id;captureSession.current={id:p.id,counted:true};captureStored.current=true;capturePayload.current=null;setSessionShots(originals.length===4?4:1);setPoses(originals);setPhoto(p.data);setOperator(false);setEditing(false);setStep('preview')}
  const eventMeta=eventTypes[cfg.type]||eventTypes.other;
  const isPreview=step==='preview',isCapturing=['camera','photoSeries'].includes(step);
  const showWorkspaceBanner=!isPreview&&(scope.managed||scope.imported)&&scope.demo&&cfg.guestMode!=='approved';
  return <>{showWorkspaceBanner&&<div className="workspaceBanner"><span>{scope.id==='graduation-showcase'?'SHOWCASE DEMO · test printing only · paid event unchanged':'OFFICE DEMO · rehearsal only · paid event allowance unchanged'}</span><a href={withReturnTo(scope.imported?scope.setup:'/event-prep',eventHome(scope))}>{scope.imported?'Edit this booth setup →':'Practice setup →'}</a><a href="/launch">End practice</a></div>}
  <main className={`booth theme-${cfg.type||'other'}${step==='welcome'?' bwWelcomeMode':''}`} data-build="smile-sequence-v1" data-capture-mode="photo" data-managed-event={showWorkspaceBanner?'true':undefined}>
    {!isPreview&&!isCapturing&&step!=='welcome'&&<a className="floatingHelp" href={withReturnTo("/help",eventHome(scope))} aria-label="Photo booth help">Help</a>}
    {step==='welcome'&&<WelcomeScreen cfg={cfg} eventName={eventMeta.name} online={online} starting={starting||!initialized} installed={installed} printsUsed={printsUsed} onStartQuick={()=>begin(1)} onStartFour={()=>begin(4)} onInstall={()=>setInstallOpen(true)} onOperator={()=>setOperator(true)} voiceStatus={voiceStatus} showGraduationPreview={!scope.managed&&!scope.imported} helpHref={initialized?withReturnTo('/help',eventHome(scope)):null}/>}
    {isCapturing&&<PhotoCapture videoRef={video} progress={capture} frame={approvedCaptureFrame(cfg,capture.current,capture.total)} onCancel={()=>cancelCapture()} onReady={readyForNextPhoto} soundStatus={voiceStatus}/>}
    {step==='preview'&&photo&&<GuestReadyPreview photo={photo} poses={poses} sessionShots={sessionShots} cfg={cfg} printing={printing} printPackage={normalizePrintPackage(cfg.printPackage)} printsUsed={printsUsed} onSessionActive={setPreviewActive} onPrint={requestPrint} onPrintOutcome={resolveLatestPrint} onFinish={finish} onArchive={archiveArtifact} onOperator={()=>setOperator(true)}/>}
    {step==='thanks'&&<section className="screen"><div className="check">✓</div><h1 className="hero">Enjoy the celebration.</h1><p className="sub">The booth will be ready for the next guest in a moment.</p></section>}
    {error&&<div className="boothAlert" role="alert"><div className="error">{error}{initialized?<button onClick={()=>setError('')} aria-label="Dismiss message">×</button>:<div><button type="button" onClick={()=>window.location.reload()} style={{minHeight:44}}>Retry opening this event</button><a href="/launch" style={{display:'inline-flex',alignItems:'center',minHeight:44,padding:'0 14px'}}>Back to booth start</a></div>}</div></div>}
    {installOpen&&<div className="installPanel" role="dialog" aria-modal="true" aria-label="Install on iPad"><div className="installCard"><h2>Add Friendly Booth to your Home Screen.</h2><div className="installSteps"><div><b>1</b><span>Open this booth in Safari.</span></div><div><b>2</b><span>Open Share, then Add to Home Screen.</span></div><div><b>3</b><span>Open the new Friendly Booth icon.</span></div></div><p>This adds the web app. Device locking is a separate iPad setting.</p><button className="action primary" onClick={()=>setInstallOpen(false)}>Close instructions</button></div></div>}
    {operator&&<StaffDashboard
     onClose={()=>{setOperator(false);void fetch('/api/staff/lock',{method:'POST'}).catch(()=>{});}}
     onReset={()=>{setOperator(false);if(!isPreview||!previewActive)reset();void fetch('/api/staff/lock',{method:'POST'}).catch(()=>{});}}
     onVoiceTest={testSpeaker}
     onRecover={recover}
     onSaveConfig={saveConfig}
     onLoadBryan={loadBryan}
     online={online}
     saved={saved}
     installed={installed}
     managed={scope.managed}
     demo={scope.demo}
     eventScope={scope}
     remaining={printsRemaining(normalizePrintPackage(cfg.printPackage),printsUsed)}
     setupHref={scope.setup||'/setup'}
     photos={gallery}
     cfg={cfg}
     eventTypes={eventTypes}
     voiceStatus={voiceStatus}
     keepScreenAwake={keepScreenAwake}
     screenAwakeStatus={screenAwakeStatus}
     onToggleScreenAwake={changeKeepScreenAwake}
     onRetryScreenAwake={retryScreenAwake}
     onReviewPrint={reviewPrint}
    />}
  </main></>;
}
