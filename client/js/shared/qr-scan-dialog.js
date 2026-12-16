/* Reusable "scan this item" dialog. Opens the camera, decodes QR codes with jsQR and
 * resolves true only when the scanned code matches the expected item code.
 * A text box accepts a typed code or a USB scanner (which types the code and presses Enter).
 * Needs js/vendor/jsQR.js and js/shared/qr-decode.js on the page.
 *
 *   const ok = await RsuScanDialog.scan({ title:'Baseball Bat', expected:'BBB-60-01', legacy:null });
 */
(function(){
  const CAM_KEY='rsuSdpoScanCameraId';
  let built=false,ov,video,status,input,camRow,camSel,title;
  let stream=null,raf=null,locked=false,frameNo=0,current=null;
  const canvas=document.createElement('canvas');
  const ctx=canvas.getContext('2d',{willReadFrequently:true});

  function build(){
    if(built)return;built=true;
    const st=document.createElement('style');
    st.textContent=`
    .rsq-ov{position:fixed;inset:0;background:rgba(15,23,42,.6);z-index:3500;display:none;align-items:center;justify-content:center;padding:16px}
    .rsq-ov.show{display:flex}
    .rsq-box{background:#0f172a;border-radius:14px;width:min(380px,100%);overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,.4);color:#fff}
    .rsq-head{display:flex;justify-content:space-between;align-items:center;padding:12px 15px;gap:10px}
    .rsq-head b{font-size:12px;line-height:1.3}
    .rsq-x{border:0;background:rgba(255,255,255,.12);color:#fff;border-radius:8px;width:30px;height:30px;font-size:16px;cursor:pointer;flex-shrink:0}
    .rsq-cam{padding:0 15px 10px}.rsq-cam[hidden]{display:none}
    .rsq-cam select{width:100%;height:32px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#fff;font-size:11px;padding:0 8px}
    .rsq-vid{position:relative;background:#000;aspect-ratio:1/1}
    .rsq-vid video{width:100%;height:100%;object-fit:cover;display:block}
    .rsq-ret{position:absolute;inset:14%;border:2px solid rgba(255,255,255,.65);border-radius:12px;pointer-events:none}
    .rsq-status{margin:0;padding:12px 15px 6px;font-size:11px;color:#cbd5e1;text-align:center;min-height:15px}
    .rsq-status.ok{color:#6ee7b7;font-weight:700}.rsq-status.err{color:#fca5a5;font-weight:700}
    .rsq-manual{display:flex;gap:8px;padding:6px 15px 15px}
    .rsq-manual input{flex:1;min-width:0;height:34px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#fff;padding:0 10px;font-size:12px}
    .rsq-manual button{border:0;border-radius:8px;background:#00a878;color:#fff;font-weight:600;font-size:12px;padding:0 14px;cursor:pointer}`;
    document.head.appendChild(st);
    ov=document.createElement('div');ov.className='rsq-ov';ov.setAttribute('aria-hidden','true');
    ov.innerHTML=`<div class="rsq-box" role="dialog" aria-modal="true" aria-label="Scan equipment QR code">
      <div class="rsq-head"><b class="rsq-title">Scan equipment QR</b><button type="button" class="rsq-x" aria-label="Close">&times;</button></div>
      <div class="rsq-cam" hidden><select aria-label="Camera"></select></div>
      <div class="rsq-vid"><video playsinline muted></video><div class="rsq-ret"></div></div>
      <p class="rsq-status">Requesting camera access…</p>
      <div class="rsq-manual"><input type="text" placeholder="Or type / scan the item code" aria-label="Item code" autocomplete="off"><button type="button">Check</button></div></div>`;
    document.body.appendChild(ov);
    video=ov.querySelector('video');status=ov.querySelector('.rsq-status');input=ov.querySelector('.rsq-manual input');
    camRow=ov.querySelector('.rsq-cam');camSel=camRow.querySelector('select');title=ov.querySelector('.rsq-title');
    ov.querySelector('.rsq-x').onclick=()=>finish(false);
    ov.addEventListener('click',e=>{if(e.target===ov)finish(false)});
    document.addEventListener('keydown',e=>{if(e.key==='Escape'&&ov.classList.contains('show'))finish(false)});
    ov.querySelector('.rsq-manual button').onclick=()=>check(input.value);
    input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();check(input.value)}});
    camSel.addEventListener('change',async()=>{
      if(!camSel.value)return;localStorage.setItem(CAM_KEY,camSel.value);locked=false;
      try{await startStream(camSel.value);setStatus('Point the camera at the item’s QR code…')}catch(e){setStatus('Could not switch camera: '+e.message,'err')}
    });
  }
  function setStatus(t,cls){status.className='rsq-status'+(cls?' '+cls:'');status.textContent=t}
  function norm(v){return String(v||'').toUpperCase().replace(/[\u2010-\u2015\u2212]/g,'-').replace(/\s+/g,'')}
  function same(raw,got,exp){var e=norm(exp);if(!e)return false;if(norm(got)===e)return true;
    return new RegExp('(^|[^A-Z0-9-])'+e.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'($|[^A-Z0-9-])').test(norm(raw))}
  function extract(text){try{const u=new URL(text);const c=u.searchParams.get('code');if(c)return c}catch(e){}return String(text).trim()}
  async function startStream(deviceId){
    if(stream){stream.getTracks().forEach(t=>t.stop());stream=null}
    const c=deviceId?{video:{deviceId:{exact:deviceId}}}:{video:{facingMode:'environment',width:{ideal:1280},height:{ideal:720}}};
    try{stream=await navigator.mediaDevices.getUserMedia(c)}
    catch(e){if(deviceId)stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}});else throw e}
    video.srcObject=stream;await video.play();
  }
  async function listCameras(){
    let cams=[];
    try{cams=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='videoinput')}catch(e){}
    camRow.hidden=cams.length<2;
    camSel.innerHTML=cams.map((d,i)=>`<option value="${d.deviceId}">${d.label||'Camera '+(i+1)}</option>`).join('');
    const id=stream&&stream.getVideoTracks()[0]&&stream.getVideoTracks()[0].getSettings().deviceId;
    if(id&&cams.some(d=>d.deviceId===id))camSel.value=id;
  }
  function tick(){
    if(!stream)return;
    if(video.readyState===video.HAVE_ENOUGH_DATA&&!locked&&window.jsQR){
      canvas.width=video.videoWidth;canvas.height=video.videoHeight;
      ctx.drawImage(video,0,0,canvas.width,canvas.height);
      const f=ctx.getImageData(0,0,canvas.width,canvas.height);frameNo++;
      const d=window.RsuQrDecode?RsuQrDecode.decodeQr(jsQR,f.data,f.width,f.height,{enhance:frameNo%3===0})
        :(jsQR(f.data,f.width,f.height)||{}).data;
      if(d)check(d);
    }
    raf=requestAnimationFrame(tick);
  }
  function check(raw){
    if(!current||locked)return;
    const got=extract(raw||'');if(!got)return;
    if(same(raw,got,current.expected)||(current.legacy&&same(raw,got,current.legacy))){
      locked=true;setStatus('✓ Match confirmed — '+got,'ok');setTimeout(()=>finish(true),600);
    }else setStatus('✗ Wrong item — expected '+current.expected+', scanned '+got,'err');
  }
  function stop(){
    if(raf)cancelAnimationFrame(raf);raf=null;
    if(stream){stream.getTracks().forEach(t=>t.stop());stream=null}
    video.srcObject=null;ov.classList.remove('show');ov.setAttribute('aria-hidden','true');
  }
  function finish(ok){if(!current)return;const r=current.resolve;current=null;stop();r(ok)}
  async function scan(opts){
    build();
    if(current)finish(false);
    return new Promise(async resolve=>{
      current={expected:opts.expected,legacy:opts.legacy||null,resolve};locked=false;
      title.textContent='Scan: '+(opts.title||'item')+' ('+opts.expected+')';
      input.value='';setStatus('Requesting camera access…');
      ov.classList.add('show');ov.setAttribute('aria-hidden','false');
      try{await startStream(localStorage.getItem(CAM_KEY));await listCameras();setStatus('Point the camera at the item’s QR code…');raf=requestAnimationFrame(tick)}
      catch(e){setStatus(e.name==='NotAllowedError'?'Camera access was denied. Allow camera permission, or type the item code below.':'No camera available. Type or scan the item code below.','err')}
      input.focus();
    });
  }
  window.RsuScanDialog={scan};
})();
