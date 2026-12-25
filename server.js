import express from "express";
import cors from "cors";
import multer from "multer";
import {v4 as uuid} from "uuid";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {execFile} from "node:child_process";
import {promisify} from "node:util";

const execFileAsync=promisify(execFile), app=express();
const PORT=process.env.PORT||8080, ORIGIN=process.env.ALLOWED_ORIGIN||"";
app.use(cors({origin:ORIGIN||false}));
app.use(express.json());
const root=path.resolve("/app/jobs");fs.mkdirSync(root,{recursive:true});
const jobs=new Map();
const upload=multer({dest:os.tmpdir(),limits:{fileSize:100*1024*1024,files:1}});
const safe=(base,p)=>{const out=path.resolve(base,p);if(out!==base&&!out.startsWith(base+path.sep))throw new Error("Unsafe ZIP path");return out;};
function update(id,patch){const j=jobs.get(id);if(j)Object.assign(j,patch);}
async function run(cmd,args,opts={}){return execFileAsync(cmd,args,{...opts,timeout:12*60*1000,maxBuffer:5*1024*1024});}
async function extractZip(zip,dest){
 const {stdout}=await run("unzip",["-Z1",zip]);
 const names=stdout.split(/\r?\n/).filter(Boolean);
 if(names.length>5000)throw new Error("ZIP contains too many entries");
 for(const n of names){if(n.startsWith("/")||n.includes("\\")||n.split("/").includes(".."))throw new Error("ZIP contains an unsafe path");safe(dest,n);}
 await run("unzip",["-q",zip,"-d",dest]);
}
function findWebsite(dir){
 if(fs.existsSync(path.join(dir,"index.html")))return dir;
 const entries=fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isDirectory());
 if(entries.length===1&&fs.existsSync(path.join(dir,entries[0].name,"index.html")))return path.join(dir,entries[0].name);
 throw new Error("Website ZIP must contain index.html at its root or one folder below.");
}
function findAndroid(dir){
 if(fs.existsSync(path.join(dir,"gradlew")))return dir;
 const dirs=fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isDirectory());
 if(dirs.length===1&&fs.existsSync(path.join(dir,dirs[0].name,"gradlew")))return path.join(dir,dirs[0].name);
 if(fs.existsSync(path.join(dir,"build.gradle"))||fs.existsSync(path.join(dir,"build.gradle.kts")))return dir;
 throw new Error("Android project ZIP must contain Gradle project files.");
}
async function websiteProject(site,work,meta){
 const project=path.join(work,"generated");fs.mkdirSync(project,{recursive:true});
 const appDir=path.join(project,"app/src/main");fs.mkdirSync(path.join(appDir,"assets/site"),{recursive:true});
 fs.cpSync(site,path.join(appDir,"assets/site"),{recursive:true});
 fs.mkdirSync(path.join(appDir,"java/com/zip2apk/wrapper"),{recursive:true});
 const pkg=meta.packageId,javaPath=path.join(appDir,"java",...pkg.split("."));
 fs.mkdirSync(javaPath,{recursive:true});
 fs.writeFileSync(path.join(project,"settings.gradle"),"pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }; dependencyResolutionManagement { repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS); repositories { google(); mavenCentral() } }; rootProject.name = 'Zip2ApkProject'; include ':app'");
 fs.writeFileSync(path.join(project,"build.gradle"),"plugins { id 'com.android.application' version '8.6.1' apply false }");
 fs.writeFileSync(path.join(project,"gradle.properties"),"org.gradle.jvmargs=-Xmx2g -Dfile.encoding=UTF-8\nandroid.useAndroidX=true\n");
 fs.writeFileSync(path.join(project,"app/build.gradle"),`plugins { id 'com.android.application' }\nandroid { namespace '${pkg}'; compileSdk 35\n defaultConfig { applicationId '${pkg}'; minSdk 23; targetSdk 35; versionCode ${Math.max(1,Number(meta.versionCode)||1)}; versionName '${String(meta.versionName||"1.0.0").replace(/[^0-9A-Za-z._-]/g,"")}' } }\ndependencies { implementation 'androidx.appcompat:appcompat:1.7.0' }`);
 const perms=JSON.parse(meta.permissions||"[]");
 const declarations={camera:'<uses-permission android:name="android.permission.CAMERA"/>',location:'<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION"/>',microphone:'<uses-permission android:name="android.permission.RECORD_AUDIO"/>',notifications:'<uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>',photos:'<uses-permission android:name="android.permission.READ_MEDIA_IMAGES"/>',bluetooth:'<uses-permission android:name="android.permission.BLUETOOTH_CONNECT"/>'};
 const uses=perms.map(p=>declarations[p]).filter(Boolean).join("\n");
 fs.writeFileSync(path.join(appDir,"AndroidManifest.xml"),`<manifest xmlns:android="http://schemas.android.com/apk/res/android">${uses}<application android:theme="@android:style/Theme.Material.Light.NoActionBar" android:label="${String(meta.appName||"My App").replace(/[&<>"]/g,"")} " android:usesCleartextTraffic="false"><activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity></application></manifest>`);
 fs.writeFileSync(path.join(javaPath,"MainActivity.java"),`package ${pkg};\nimport android.app.Activity;import android.os.Bundle;import android.webkit.WebView;import android.webkit.WebViewClient;\npublic class MainActivity extends Activity { public void onCreate(Bundle b){super.onCreate(b); WebView w=new WebView(this); w.setWebViewClient(new WebViewClient()); w.getSettings().setJavaScriptEnabled(true); w.loadUrl("file:///android_asset/site/index.html"); setContentView(w); } }`);
 return project;
}
async function buildJob(id,file,meta){
 const job=jobs.get(id),work=path.join(root,id);fs.mkdirSync(work,{recursive:true});
 try{
  update(id,{status:"extracting",progress:10,message:"Inspecting ZIP contents",logs:"Extracting project archive"});
  const extracted=path.join(work,"source");fs.mkdirSync(extracted);await extractZip(file,extracted);
  let project;
  if(meta.mode==="website"){update(id,{progress:25,message:"Preparing Android WebView wrapper"});const site=findWebsite(extracted);project=await websiteProject(site,work,meta);}
  else if(meta.mode==="android"){update(id,{progress:25,message:"Checking Android Gradle project"});project=findAndroid(extracted);}
  else throw new Error("Unknown project mode");
  update(id,{status:"building",progress:40,message:"Running Gradle debug build",logs:"Gradle build started. This can take several minutes."});
  const gradlew=path.join(project,"gradlew");
  if(fs.existsSync(gradlew)){fs.chmodSync(gradlew,0o755);await run(gradlew,["assembleDebug"],{cwd:project});}
  else await run("gradle",["assembleDebug"],{cwd:project});
  const apk=path.join(project,"app/build/outputs/apk/debug/app-debug.apk");
  if(!fs.existsSync(apk))throw new Error("Gradle finished but app-debug.apk was not found.");
  const final=path.join(work,"app-debug.apk");fs.copyFileSync(apk,final);
  update(id,{status:"success",progress:100,message:"APK build completed",fileName:"app-debug.apk",logs:"Build successful. Debug APK is ready."});
 }catch(e){update(id,{status:"failed",progress:0,error:e.message,message:"Build failed",logs:e.stderr||e.message});}
 finally{try{fs.unlinkSync(file)}catch{}}
}
app.get("/health",(_,res)=>res.json({ok:true,service:"ZIP2APK build server"}));
app.post("/api/build",upload.single("project"),(req,res)=>{
 if(!req.file)return res.status(400).json({error:"ZIP file is required"});
 const id=uuid(),meta={mode:req.body.mode,appName:req.body.appName,packageId:req.body.packageId,versionName:req.body.versionName,versionCode:req.body.versionCode,permissions:req.body.permissions||"[]"};
 jobs.set(id,{status:"queued",progress:2,message:"Build queued",created:Date.now()});
 res.json({jobId:id,status:"queued"});
 buildJob(id,req.file.path,meta);
});
app.get("/api/build/:id",(req,res)=>{const j=jobs.get(req.params.id);if(!j)return res.status(404).json({error:"Build not found"});res.json(j);});
app.get("/api/build/:id/download",(req,res)=>{const p=path.join(root,req.params.id,"app-debug.apk");if(!jobs.has(req.params.id)||!fs.existsSync(p))return res.status(404).json({error:"APK not ready"});res.download(p,"app-debug.apk");});
app.listen(PORT,()=>console.log(`ZIP2APK builder listening on ${PORT}`));
