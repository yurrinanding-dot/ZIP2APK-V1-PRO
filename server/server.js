
import express from "express";
import cors from "cors";
import multer from "multer";
import {
  randomUUID,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const app = express();

const PORT = process.env.PORT || 8080;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "";

const ROOT = "/app/jobs";
fs.mkdirSync(ROOT, { recursive: true });

const jobs = new Map();
const sessions = new Map();
const ipUsage = new Map();

const MAX_UPLOAD = 20 * 1024 * 1024;
const MAX_JOBS = 1;
const SESSION_LIFETIME = 2 * 60 * 60 * 1000;
const JOB_RETENTION = 60 * 60 * 1000;

let activeBuilds = 0;

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(cors({
  origin: ALLOWED_ORIGIN || false
}));

app.use(express.json({ limit: "20kb" }));

// ==================================
// GUEST RATE LIMIT
// ==================================

function getIP(req) {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function checkRateLimit(ip) {
  const now = Date.now();
  let data = ipUsage.get(ip);

  if (!data || now - data.started > 60 * 60 * 1000) {
    data = {
      started: now,
      sessions: 0,
      builds: 0
    };
  }

  return data;
}

function saveUsage(ip, data) {
  ipUsage.set(ip, data);
}

// ==================================
// GUEST SESSION
// ==================================

app.post("/api/session", (req, res) => {
  const ip = getIP(req);
  const usage = checkRateLimit(ip);

  if (usage.sessions >= 10) {
    return res.status(429).json({
      error: "Too many guest sessions. Try again later."
    });
  }

  usage.sessions++;
  saveUsage(ip, usage);

  const token = randomBytes(32).toString("hex");

  sessions.set(token, {
    ip,
    expires: Date.now() + SESSION_LIFETIME
  });

  res.json({
    token,
    expiresIn: SESSION_LIFETIME
  });
});

function requireGuest(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : "";

  if (!/^[a-f0-9]{64}$/.test(token)) {
    return res.status(401).json({
      error: "Guest session required"
    });
  }

  const session = sessions.get(token);

  if (
    !session ||
    session.expires < Date.now() ||
    session.ip !== getIP(req)
  ) {
    sessions.delete(token);

    return res.status(401).json({
      error: "Guest session expired. Refresh the page."
    });
  }

  req.guest = session;
  next();
}

// ==================================
// UPLOAD
// ==================================

const upload = multer({
  dest: os.tmpdir(),
  limits: {
    fileSize: MAX_UPLOAD,
    files: 1,
    fields: 10,
    parts: 11
  },
  fileFilter(req, file, cb) {
    if (!file.originalname.toLowerCase().endsWith(".zip")) {
      return cb(new Error("Only ZIP files are accepted"));
    }
    cb(null, true);
  }
});

// ==================================
// HELPERS
// ==================================

function safePath(base, name) {
  const output = path.resolve(base, name);

  if (
    output !== base &&
    !output.startsWith(base + path.sep)
  ) {
    throw new Error("Unsafe ZIP path");
  }

  return output;
}

function update(id, data) {
  const job = jobs.get(id);
  if (!job) return;

  Object.assign(job, data);

  if (["success", "failed"].includes(data.status)) {
    job.finishedAt = Date.now();
  }
}

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, c => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;"
  })[c]);
}

// ==================================
// CLEANUP
// ==================================

setInterval(() => {
  const now = Date.now();

  for (const [token, session] of sessions) {
    if (session.expires < now) {
      sessions.delete(token);
    }
  }

  for (const [id, job] of jobs) {
    if (
      job.finishedAt &&
      now - job.finishedAt > JOB_RETENTION
    ) {
      fs.rm(
        path.join(ROOT, id),
        { recursive: true, force: true },
        () => {}
      );

      jobs.delete(id);
    }
  }

  for (const [ip, data] of ipUsage) {
    if (now - data.started > 60 * 60 * 1000) {
      ipUsage.delete(ip);
    }
  }
}, 10 * 60 * 1000).unref();

// ==================================
// VALIDATION
// ==================================

function validateMeta(body) {
  const packageId = String(
    body.packageId || "com.example.myapp"
  );

  if (
    !/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/
      .test(packageId)
  ) {
    throw new Error("Invalid Android package ID");
  }

  const appName = String(body.appName || "My App").trim();

  if (!appName || appName.length > 40) {
    throw new Error("App name must be 1-40 characters");
  }

  const allowed = [
    "camera",
    "location",
    "microphone",
    "notifications",
    "photos",
    "bluetooth"
  ];

  let permissions;

  try {
    permissions = JSON.parse(body.permissions || "[]");
  } catch {
    throw new Error("Invalid permissions");
  }

  if (!Array.isArray(permissions)) {
    throw new Error("Permissions must be an array");
  }

  permissions = [...new Set(permissions)].filter(
    p => allowed.includes(p)
  );

  return { appName, packageId, permissions };
}

// ==================================
// ZIP EXTRACTION
// ==================================

async function extractWebsite(zip, destination) {
  const { stdout } = await run(
    "unzip",
    ["-Z1", zip],
    { timeout: 30000, maxBuffer: 2 * 1024 * 1024 }
  );

  const names = stdout.split(/\r?\n/).filter(Boolean);

  if (!names.length || names.length > 1000) {
    throw new Error("Invalid ZIP or too many files");
  }

  for (const name of names) {
    if (
      name.startsWith("/") ||
      name.includes("\\") ||
      name.includes("\0") ||
      /^[a-zA-Z]:/.test(name) ||
      name.split("/").includes("..") ||
      name.length > 240
    ) {
      throw new Error("Unsafe ZIP entry");
    }

    safePath(destination, name);
  }

  await run(
    "unzip",
    ["-q", zip, "-d", destination],
    { timeout: 60000 }
  );

  let site = destination;

  if (!fs.existsSync(path.join(site, "index.html"))) {
    const folders = fs.readdirSync(site, {
      withFileTypes: true
    }).filter(x => x.isDirectory());

    if (
      folders.length === 1 &&
      fs.existsSync(
        path.join(site, folders[0].name, "index.html")
      )
    ) {
      site = path.join(site, folders[0].name);
    } else {
      throw new Error(
        "ZIP must contain index.html at its root or one folder below"
      );
    }
  }

  return site;
}

// ==================================
// ANDROID PROJECT
// ==================================

async function createAndroidProject(site, work, meta) {
  const project = path.join(work, "generated");
  const main = path.join(project, "app/src/main");

  fs.mkdirSync(path.join(main, "assets/site"), {
    recursive: true
  });

  fs.cpSync(
    site,
    path.join(main, "assets/site"),
    { recursive: true }
  );

  const javaPath = path.join(
    main,
    "java",
    ...meta.packageId.split(".")
  );

  fs.mkdirSync(javaPath, { recursive: true });
  fs.mkdirSync(path.join(project, "app"), {
    recursive: true
  });

  fs.writeFileSync(
    path.join(project, "settings.gradle"),
    `pluginManagement {
      repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
      }
    }
    dependencyResolutionManagement {
      repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
      repositories {
        google()
        mavenCentral()
      }
    }
    rootProject.name = 'ZIP2APK'
    include ':app'`
  );

  fs.writeFileSync(
    path.join(project, "build.gradle"),
    "plugins { id 'com.android.application' version '8.6.1' apply false }"
  );

  fs.writeFileSync(
    path.join(project, "gradle.properties"),
    "org.gradle.jvmargs=-Xmx1536m -Dfile.encoding=UTF-8\nandroid.useAndroidX=true\n"
  );

  fs.writeFileSync(
    path.join(project, "app/build.gradle"),
    `plugins { id 'com.android.application' }

    android {
      namespace '${meta.packageId}'
      compileSdk 35

      defaultConfig {
        applicationId '${meta.packageId}'
        minSdk 23
        targetSdk 35
        versionCode 1
        versionName '1.0'
      }
    }`
  );

  const permissionMap = {
    camera: "android.permission.CAMERA",
    location: "android.permission.ACCESS_FINE_LOCATION",
    microphone: "android.permission.RECORD_AUDIO",
    notifications: "android.permission.POST_NOTIFICATIONS",
    photos: "android.permission.READ_MEDIA_IMAGES",
    bluetooth: "android.permission.BLUETOOTH_CONNECT"
  };

  const permissions = meta.permissions.map(
    p => `<uses-permission android:name="${permissionMap[p]}"/>`
  ).join("\n");

  fs.writeFileSync(
    path.join(main, "AndroidManifest.xml"),
    `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
      <uses-permission android:name="android.permission.INTERNET"/>
      ${permissions}
      <application
        android:theme="@android:style/Theme.Material.Light.NoActionBar"
        android:label="${xmlEscape(meta.appName)}"
        android:usesCleartextTraffic="false">
        <activity
          android:name=".MainActivity"
          android:exported="true">
          <intent-filter>
            <action android:name="android.intent.action.MAIN"/>
            <category android:name="android.intent.category.LAUNCHER"/>
          </intent-filter>
        </activity>
      </application>
    </manifest>`
  );

  fs.writeFileSync(
    path.join(javaPath, "MainActivity.java"),
    `package ${meta.packageId};

import android.app.Activity;
import android.os.Bundle;
import android.webkit.WebView;
import android.webkit.WebViewClient;

public class MainActivity extends Activity {
  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    WebView web = new WebView(this);
    web.setWebViewClient(new WebViewClient());
    web.getSettings().setJavaScriptEnabled(true);
    web.loadUrl("file:///android_asset/site/index.html");
    setContentView(web);
  }
}`
  );

  return project;
}

// ==================================
// BUILD JOB
// ==================================

async function buildJob(id, file, meta) {
  const work = path.join(ROOT, id);
  fs.mkdirSync(work, { recursive: true });

  try {
    update(id, {
      status: "extracting",
      progress: 10,
      message: "Extracting website ZIP"
    });

    const source = path.join(work, "source");
    fs.mkdirSync(source);

    const site = await extractWebsite(file, source);

    update(id, {
      status: "building",
      progress: 35,
      message: "Preparing Android application"
    });

    const project = await createAndroidProject(site, work, meta);

    update(id, {
      progress: 50,
      message: "Building debug APK"
    });

    await run(
      "gradle",
      ["--no-daemon", "assembleDebug"],
      {
        cwd: project,
        timeout: 12 * 60 * 1000,
        maxBuffer: 5 * 1024 * 1024
      }
    );

    const apk = path.join(
      project,
      "app/build/outputs/apk/debug/app-debug.apk"
    );

    if (!fs.existsSync(apk)) {
      throw new Error("APK output was not found");
    }

    fs.copyFileSync(
      apk,
      path.join(work, "app-debug.apk")
    );

    update(id, {
      status: "success",
      progress: 100,
      message: "APK build completed",
      fileName: "app-debug.apk"
    });

  } catch (error) {
    console.error("Build error:", error.message);

    update(id, {
      status: "failed",
      progress: 0,
      message: "Build failed",
      error: String(error.message).slice(0, 500)
    });

  } finally {
    try {
      fs.unlinkSync(file);
    } catch {}
  }
}

// ==================================
// HEALTH
// ==================================

app.get("/health", (_, res) => {
  res.json({
    ok: true,
    service: "ZIP2APK"
  });
});

// ==================================
// START BUILD
// ==================================

app.post(
  "/api/build",
  requireGuest,

  (req, res, next) => {
    upload.single("project")(req, res, error => {
      if (error) {
        return res.status(400).json({
          error: error.message
        });
      }
      next();
    });
  },

  (req, res) => {
    if (!req.file) {
      return res.status(400).json({
        error: "ZIP file is required"
      });
    }

    const ip = getIP(req);
    const usage = checkRateLimit(ip);

    if (usage.builds >= 3) {
      fs.unlink(req.file.path, () => {});

      return res.status(429).json({
        error: "Guest build limit reached. Try again later."
      });
    }

    if (activeBuilds >= MAX_JOBS) {
      fs.unlink(req.file.path, () => {});

      return res.status(429).json({
        error: "Build server is busy. Try again later."
      });
    }

    try {
      const meta = validateMeta(req.body);

      if (req.body.mode !== "website") {
        throw new Error(
          "Only Website ZIP mode is currently enabled"
        );
      }

      const id = randomUUID();

      usage.builds++;
      saveUsage(ip, usage);

      jobs.set(id, {
        status: "queued",
        progress: 2,
        message: "Build queued",
        created: Date.now(),
        ownerIP: ip
      });

      activeBuilds++;

      res.json({
        jobId: id,
        status: "queued"
      });

      buildJob(id, req.file.path, meta)
        .finally(() => {
          activeBuilds = Math.max(0, activeBuilds - 1);
        });

    } catch (error) {
      fs.unlink(req.file.path, () => {});

      return res.status(400).json({
        error: error.message
      });
    }
  }
);

// ==================================
// BUILD STATUS
// ==================================

app.get(
  "/api/build/:id",
  requireGuest,
  (req, res) => {
    if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) {
      return res.status(400).json({
        error: "Invalid build ID"
      });
    }

    const job = jobs.get(req.params.id);

    if (!job || job.ownerIP !== req.guest.ip) {
      return res.status(404).json({
        error: "Build not found"
      });
    }

    res.json(job);
  }
);

// ==================================
// DOWNLOAD
// ==================================

app.get(
  "/api/build/:id/download",
  requireGuest,
  (req, res) => {
    if (!/^[a-f0-9-]{36}$/i.test(req.params.id)) {
      return res.status(400).json({
        error: "Invalid build ID"
      });
    }

    const job = jobs.get(req.params.id);

    const apk = path.join(
      ROOT,
      req.params.id,
      "app-debug.apk"
    );

    if (
      !job ||
      job.ownerIP !== req.guest.ip ||
      job.status !== "success" ||
      !fs.existsSync(apk)
    ) {
      return res.status(404).json({
        error: "APK not ready"
      });
    }

    res.download(apk, "app-debug.apk");
  }
);

// ==================================
// ERRORS
// ==================================

app.use((error, req, res, next) => {
  console.error(error.message);

  if (res.headersSent) return next(error);

  res.status(500).json({
    error: "Internal server error"
  });
});

// ==================================
// START
// ==================================

app.listen(PORT, () => {
  console.log(`ZIP2APK Guest Server running on ${PORT}`);
});
