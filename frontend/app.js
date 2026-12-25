const $=id=>document.getElementById(id);
let mode="website", selectedFile=null, currentJob=null;
const API=(window.ZIP2APK_CONFIG?.API_BASE||"").replace(/\/$/,"");
document.querySelectorAll(".mode").forEach(btn=>btn.addEventListener("click",()=>{document.querySelectorAll(".mode").forEach(x=>x.classList.remove("selected"));btn.classList.add("selected");mode=btn.dataset.mode;}));
const input=$("zipFile"), drop=$("dropzone");
input.addEventListener("change",()=>chooseFile(input.files[0]));
function chooseFile(file){if(!file)return;if(!file.name.toLowerCase().endsWith(".zip")){alert("Please choose a ZIP file.");return;}const max=(window.ZIP2APK_CONFIG?.MAX_FILE_MB||100)*1024*1024;if(file.size>max){alert("ZIP is too large. Maximum is "+(window.ZIP2APK_CONFIG?.MAX_FILE_MB||100)+" MB.");return;}selectedFile=file;$("fileInfo").textContent=file.name+" · "+(file.size/1048576).toFixed(2)+" MB";$("buildBtn").disabled=false;}
["dragover","dragenter"].forEach(e=>drop.addEventListener(e,x=>{x.preventDefault();drop.classList.add("drag");}));
["dragleave","drop"].forEach(e=>drop.addEventListener(e,x=>{x.preventDefault();drop.classList.remove("drag");}));
drop.addEventListener("drop",e=>chooseFile(e.dataTransfer.files[0]));
function log(s){$("logs").textContent+=`\n${new Date().toLocaleTimeString()}  ${s}`;$("logs").scrollTop=$("logs").scrollHeight;}
function progress(p,t){$("progressBar").style.width=p+"%";$("statusPct").textContent=p+"%";$("statusTitle").textContent=t;}
$("buildBtn").addEventListener("click",startBuild);
async function startBuild(){
 if(!selectedFile)return;
 const name=$("appName").value.trim(),pkg=$("packageId").value.trim();
 if(!name||!/^([a-zA-Z][a-zA-Z0-9_]*\.)+[a-zA-Z][a-zA-Z0-9_]*$/.test(pkg)){alert("Enter an app name and a valid package ID, e.g. com.example.myapp.");return;}
 $("status").classList.remove("hidden");$("logs").textContent="Starting build...";progress(4,"Uploading project");$("buildBtn").disabled=true;
 const fd=new FormData();fd.append("project",selectedFile);fd.append("mode",mode);fd.append("appName",name);fd.append("packageId",pkg);fd.append("versionName",$("versionName").value);fd.append("versionCode",$("versionCode").value);fd.append("permissions",JSON.stringify([...document.querySelectorAll(".permission-grid input:checked")].map(x=>x.value)));
 try{
  const res=await fetch(API+"/api/build",{method:"POST",body:fd});const data=await res.json();if(!res.ok)throw new Error(data.error||"Build request failed");currentJob=data.jobId;log("Upload accepted. Job ID: "+currentJob);await pollJob(currentJob);
 }catch(e){log("ERROR: "+e.message);progress(0,"Build failed");$("buildBtn").disabled=false;}
}
async function pollJob(id){
 for(let i=0;i<240;i++){
  await new Promise(r=>setTimeout(r,2500));
  const r=await fetch(API+"/api/build/"+encodeURIComponent(id));const d=await r.json();if(!r.ok)throw new Error(d.error||"Unable to read build status");
  progress(d.progress||0,d.status||"Building");if(d.message)log(d.message);if(d.logs) $("logs").textContent=d.logs;
  if(d.status==="success"){log("Build complete.");saveHistory({id,name:$("appName").value,file:d.fileName||"app-debug.apk",time:new Date().toLocaleString()});$("buildBtn").disabled=false;$("adModal").classList.remove("hidden");$("adContinue").onclick=()=>{ $("adModal").classList.add("hidden");window.location.href=API+"/api/build/"+encodeURIComponent(id)+"/download";};return;}
  if(d.status==="failed")throw new Error(d.error||"Build failed");
 }
 throw new Error("Build timed out while waiting for the server.");
}
function saveHistory(item){let h=JSON.parse(localStorage.getItem("z2a_history")||"[]");h.unshift(item);localStorage.setItem("z2a_history",JSON.stringify(h.slice(0,10)));renderHistory();}
function renderHistory(){let h=JSON.parse(localStorage.getItem("z2a_history")||"[]");$("history").innerHTML=h.length?h.map(x=>`<div class="history-item"><div><b>${escapeHtml(x.name)}</b><small>${escapeHtml(x.time)} · ${escapeHtml(x.file)}</small></div><span>✓ Built</span></div>`).join(""):'<p class="muted empty">Your recent builds will appear here.</p>';}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
$("clearHistory").onclick=()=>{localStorage.removeItem("z2a_history");renderHistory();};
$("settingsBtn").onclick=()=>$("settingsModal").classList.remove("hidden");$("closeSettings").onclick=()=>$("settingsModal").classList.add("hidden");
$("settingsModal").addEventListener("click",e=>{if(e.target===$("settingsModal"))$("settingsModal").classList.add("hidden");});
$("themeBtn").onclick=()=>{document.body.classList.toggle("light");localStorage.setItem("z2a_theme",document.body.classList.contains("light")?"light":"dark");};
$("appearance").onchange=e=>{document.body.classList.toggle("light",e.target.value==="light");localStorage.setItem("z2a_theme",e.target.value);};
const theme=localStorage.getItem("z2a_theme");if(theme==="light"){document.body.classList.add("light");$("appearance").value="light";}
renderHistory();
