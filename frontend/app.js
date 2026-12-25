
const $ = id => document.getElementById(id);

let mode = "website";
let selectedFile = null;
let currentJob = null;
let guestToken = null;
let isBuilding = false;

const CONFIG = window.ZIP2APK_CONFIG || {};
const API = (CONFIG.API_BASE || "").replace(/\/$/, "");
const MAX_FILE_MB = CONFIG.MAX_FILE_MB || 20;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ==================================
// GUEST SESSION
// ==================================

async function createGuestSession(force = false) {
  if (guestToken && !force) return guestToken;

  if (force) guestToken = null;

  try {
    const response = await fetch(API + "/api/session", {
      method: "POST"
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Unable to create guest session");
    }

    guestToken = data.token;
    sessionStorage.setItem("z2a_guest_token", guestToken);

    return guestToken;
  } catch (error) {
    throw new Error("Guest connection failed: " + error.message);
  }
}

async function authorizedFetch(url, options = {}, retry = true) {
  if (!guestToken) {
    const saved = sessionStorage.getItem("z2a_guest_token");
    if (saved) guestToken = saved;
  }

  if (!guestToken) await createGuestSession();

  const headers = new Headers(options.headers || {});
  headers.set("Authorization", "Bearer " + guestToken);

  const response = await fetch(url, {
    ...options,
    headers
  });

  if (response.status === 401 && retry) {
    sessionStorage.removeItem("z2a_guest_token");
    guestToken = null;

    await createGuestSession(true);

    return authorizedFetch(url, options, false);
  }

  return response;
}

// ==================================
// MODE SELECTOR
// ==================================

document.querySelectorAll(".mode").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".mode").forEach(item => {
      item.classList.remove("selected");
    });

    button.classList.add("selected");
    mode = button.dataset.mode;

    if (mode !== "website") {
      log("Android Project ZIP mode is not available yet.");
    }
  });
});

// ==================================
// FILE SELECTOR
// ==================================

const input = $("zipFile");
const drop = $("dropzone");

input.addEventListener("change", () => {
  chooseFile(input.files[0]);
});

function chooseFile(file) {
  if (!file) return;

  if (!file.name.toLowerCase().endsWith(".zip")) {
    alert("Please choose a ZIP file.");
    return;
  }

  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    alert("ZIP is too large. Maximum is " + MAX_FILE_MB + " MB.");
    return;
  }

  selectedFile = file;

  $("fileInfo").textContent =
    file.name + " · " + (file.size / 1048576).toFixed(2) + " MB";

  $("buildBtn").disabled = false;
}

["dragover", "dragenter"].forEach(event => {
  drop.addEventListener(event, e => {
    e.preventDefault();
    drop.classList.add("drag");
  });
});

["dragleave", "drop"].forEach(event => {
  drop.addEventListener(event, e => {
    e.preventDefault();
    drop.classList.remove("drag");
  });
});

drop.addEventListener("drop", e => {
  chooseFile(e.dataTransfer.files[0]);
});

// ==================================
// LOGS AND PROGRESS
// ==================================

function log(message) {
  const logs = $("logs");

  logs.textContent +=
    "\n" + new Date().toLocaleTimeString() + "  " + message;

  logs.scrollTop = logs.scrollHeight;
}

function progress(percent, title) {
  $("progressBar").style.width = percent + "%";
  $("statusPct").textContent = percent + "%";
  $("statusTitle").textContent = title;
}

// ==================================
// BUILD
// ==================================

$("buildBtn").addEventListener("click", startBuild);

async function startBuild() {
  if (!selectedFile || isBuilding) return;

  const name = $("appName").value.trim();
  const packageId = $("packageId").value.trim();

  if (!name ||
      !/^([a-zA-Z][a-zA-Z0-9_]*\.)+[a-zA-Z][a-zA-Z0-9_]*$/.test(packageId)) {
    alert("Enter an app name and a valid package ID, e.g. com.example.myapp.");
    return;
  }

  if (mode !== "website") {
    alert("Only Website ZIP mode is currently available.");
    return;
  }

  isBuilding = true;
  currentJob = null;

  $("status").classList.remove("hidden");
  $("logs").textContent = "Starting ZIP2APK...";
  $("buildBtn").disabled = true;

  progress(3, "Connecting to guest server");

  try {
    await createGuestSession();

    log("Guest session connected.");
    progress(8, "Uploading project");

    const form = new FormData();

    form.append("project", selectedFile);
    form.append("mode", mode);
    form.append("appName", name);
    form.append("packageId", packageId);
    form.append("versionName", $("versionName").value);
    form.append("versionCode", $("versionCode").value);

    const permissions = [
      ...document.querySelectorAll(".permission-grid input:checked")
    ].map(item => item.value);

    form.append("permissions", JSON.stringify(permissions));

    const response = await authorizedFetch(API + "/api/build", {
      method: "POST",
      body: form
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Build request failed");
    }

    currentJob = data.jobId;

    log("Upload accepted.");
    log("Build ID: " + currentJob);

    await pollJob(currentJob);

  } catch (error) {
    log("ERROR: " + error.message);
    progress(0, "Build failed");

    alert(error.message);

  } finally {
    isBuilding = false;
    $("buildBtn").disabled = !selectedFile;
  }
}

// ==================================
// BUILD STATUS
// ==================================

async function pollJob(id) {
  for (let attempt = 0; attempt < 240; attempt++) {
    await sleep(2500);

    const response = await authorizedFetch(
      API + "/api/build/" + encodeURIComponent(id)
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Unable to read build status");
    }

    progress(
      data.progress || 0,
      data.status || "Building"
    );

    if (data.message) {
      log(data.message);
    }

    if (data.status === "success") {
      log("APK build completed.");

      saveHistory({
        id,
        name: $("appName").value,
        file: data.fileName || "app-debug.apk",
        time: new Date().toLocaleString()
      });

      $("adModal").classList.remove("hidden");

      $("adContinue").onclick = async () => {
        $("adModal").classList.add("hidden");

        try {
          await downloadAPK(id);
        } catch (error) {
          log("DOWNLOAD ERROR: " + error.message);
          alert(error.message);
        }
      };

      return;
    }

    if (data.status === "failed") {
      throw new Error(data.error || "APK build failed");
    }
  }

  throw new Error("Build timed out.");
}

// ==================================
// APK DOWNLOAD
// ==================================

async function downloadAPK(id) {
  log("Preparing APK download...");

  const response = await authorizedFetch(
    API + "/api/build/" + encodeURIComponent(id) + "/download"
  );

  if (!response.ok) {
    let message = "APK download failed.";

    try {
      const data = await response.json();
      message = data.error || message;
    } catch {}

    throw new Error(message);
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");

  link.href = url;
  link.download = "app-debug.apk";

  document.body.appendChild(link);
  link.click();
  link.remove();

  setTimeout(() => URL.revokeObjectURL(url), 30000);

  log("APK download started.");
}

// ==================================
// BUILD HISTORY
// ==================================

function saveHistory(item) {
  let history = JSON.parse(
    localStorage.getItem("z2a_history") || "[]"
  );

  history.unshift(item);

  localStorage.setItem(
    "z2a_history",
    JSON.stringify(history.slice(0, 10))
  );

  renderHistory();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function renderHistory() {
  const history = JSON.parse(
    localStorage.getItem("z2a_history") || "[]"
  );

  $("history").innerHTML = history.length
    ? history.map(item => `
      <div class="history-item">
        <div>
          <b>${escapeHtml(item.name)}</b>
          <small>
            ${escapeHtml(item.time)} · ${escapeHtml(item.file)}
          </small>
        </div>
        <span>✓ Built</span>
      </div>
    `).join("")
    : '<p class="muted empty">Your recent builds will appear here.</p>';
}

$("clearHistory").onclick = () => {
  localStorage.removeItem("z2a_history");
  renderHistory();
};

// ==================================
// SETTINGS
// ==================================

$("settingsBtn").onclick = () => {
  $("settingsModal").classList.remove("hidden");
};

$("closeSettings").onclick = () => {
  $("settingsModal").classList.add("hidden");
};

$("settingsModal").addEventListener("click", event => {
  if (event.target === $("settingsModal")) {
    $("settingsModal").classList.add("hidden");
  }
});

// ==================================
// THEME
// ==================================

function setTheme(theme) {
  document.body.classList.toggle("light", theme === "light");

  localStorage.setItem("z2a_theme", theme);

  if ($("appearance")) {
    $("appearance").value = theme;
  }
}

$("themeBtn").onclick = () => {
  setTheme(
    document.body.classList.contains("light") ? "dark" : "light"
  );
};

$("appearance").onchange = event => {
  setTheme(event.target.value);
};

const savedTheme = localStorage.getItem("z2a_theme") || "dark";
setTheme(savedTheme);

// ==================================
// INITIALIZE
// ==================================

renderHistory();

createGuestSession()
  .then(() => log("ZIP2APK guest connection ready."))
  .catch(error => log(error.message));
  
