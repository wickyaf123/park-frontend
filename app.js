// parkmed-voice-demo frontend.
//
// Voice flow:
//   1. Click Call → POST /session → get ephemeral OpenAI key.
//   2. Create RTCPeerConnection, attach mic via getUserMedia.
//   3. Open data channel "oai-events" — used for transcript & tool events.
//   4. POST SDP offer to https://api.openai.com/v1/realtime?model=...
//   5. setRemoteDescription with the SDP answer.
//   6. Remote audio track plays via <audio id="remote-audio">.
//
// Tool dispatch + transcript persistence land in Phase 6/7.

const BACKEND_URL =
  window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
    ? "http://localhost:8000"
    : "https://parkmed-voice-demo.onrender.com"; // Replace with actual Render URL.

const REALTIME_URL = "https://api.openai.com/v1/realtime";

// ---------- DOM refs --------------------------------------------------------

const tabs = document.querySelectorAll(".tab");
const views = {
  call: document.getElementById("view-call"),
  dashboard: document.getElementById("view-dashboard"),
};
const callButton = document.getElementById("call-button");
const callButtonLabel = document.getElementById("call-button-label");
const statusPill = document.getElementById("status-pill");
const transcriptPane = document.getElementById("transcript-pane");
const remoteAudio = document.getElementById("remote-audio");
const dashboardRows = document.getElementById("dashboard-rows");
const dashboardMeta = document.getElementById("dashboard-meta");
const hoursPill = document.getElementById("hours-pill");
const smsCard = document.getElementById("sms-card");

// ---------- Reception hours pill --------------------------------------------
//
// Real reception hours from clearearwax.co.uk:
//   Mon-Fri 06:00-22:00 Europe/London
//   Sat-Sun 08:00-18:00 Europe/London
// Outside those windows, this UI is "AI-only" — exactly the off-peak coverage
// pitch in DEMO_SCRIPT.md Q&A.

const RECEPTION_WEEKDAY = { open: 6, close: 22 };  // hours, local UK time
const RECEPTION_WEEKEND = { open: 8, close: 18 };

function isReceptionLive(now = new Date()) {
  // Use Europe/London locale to dodge DST and USA-machine traps.
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    weekday: "short",
    hour: "numeric",
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(now).map(p => [p.type, p.value])
  );
  const weekday = parts.weekday;          // e.g. "Mon"
  const hour = parseInt(parts.hour, 10);  // 0-23
  const isWeekend = weekday === "Sat" || weekday === "Sun";
  const win = isWeekend ? RECEPTION_WEEKEND : RECEPTION_WEEKDAY;
  return hour >= win.open && hour < win.close;
}

function renderHoursPill() {
  if (!hoursPill) return;
  const live = isReceptionLive();
  const dot = live ? "bg-emerald-500" : "bg-sky-500";
  const ring = live
    ? "bg-emerald-50 border-emerald-200 text-emerald-800"
    : "bg-sky-50 border-sky-200 text-sky-800";
  const label = live ? "Reception live" : "After-hours · AI-only";
  hoursPill.className =
    "px-2.5 py-1 rounded-md text-xs font-medium border " + ring;
  hoursPill.innerHTML =
    `<span class="inline-block w-1.5 h-1.5 rounded-full ${dot} mr-1 align-middle"></span>${label}`;
}

renderHoursPill();
setInterval(renderHoursPill, 60_000);

// ---------- Branded SMS preview card ----------------------------------------

function showSmsCard({ to, body, sentAt }) {
  if (!smsCard) return;
  const time = (sentAt instanceof Date ? sentAt : new Date()).toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit",
  });
  smsCard.innerHTML = `
    <div class="sms-card">
      <div class="sms-card__bar">
        <span>📱 SMS</span>
        <span>Clear Earwax Clinic</span>
      </div>
      <div class="sms-card__body">
        <div class="text-xs text-slate-500">To <span class="font-mono">${escapeHtml(to || "—")}</span></div>
        <div class="sms-card__bubble">${escapeHtml(body || "")}</div>
        <div class="sms-card__meta">
          <span>Sent ${time}</span>
          <span class="text-emerald-600">✓ Delivered</span>
        </div>
        <div class="sms-card__demo">Demo: SMS not actually sent</div>
      </div>
    </div>
  `;
  smsCard.classList.remove("hidden");
}

function hideSmsCard() {
  if (!smsCard) return;
  smsCard.classList.add("hidden");
  smsCard.innerHTML = "";
}

// ---------- Transcript turns (in-memory while a call is active) -------------

let transcriptTurns = [];

function recordTurn(speaker, text) {
  if (!text) return;
  transcriptTurns.push({ speaker, text, at: new Date().toISOString() });
}

// ---------- Tab switcher ----------------------------------------------------

function switchTab(name) {
  for (const tab of tabs) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("bg-teal-600", active);
    tab.classList.toggle("text-white", active);
    tab.classList.toggle("text-slate-700", !active);
    tab.classList.toggle("hover:bg-slate-100", !active);
  }
  for (const [key, el] of Object.entries(views)) {
    el.classList.toggle("hidden", key !== name);
  }
}
for (const tab of tabs) {
  tab.addEventListener("click", () => switchTab(tab.dataset.tab));
}

// ---------- Status pill -----------------------------------------------------

const STATUS_STYLES = {
  idle:       "bg-slate-100 text-slate-600",
  connecting: "bg-amber-100 text-amber-800",
  connected:  "bg-emerald-100 text-emerald-800",
  listening:  "bg-sky-100 text-sky-800",
  speaking:   "bg-violet-100 text-violet-800",
  error:      "bg-red-100 text-red-800",
};

function setStatus(state, label = state) {
  statusPill.className =
    "text-xs uppercase tracking-wide px-3 py-1 rounded-full " +
    (STATUS_STYLES[state] || STATUS_STYLES.idle);
  statusPill.textContent = label;
}

// ---------- Transcript pane -------------------------------------------------

function appendTranscript(speaker, text) {
  if (!text) return;
  if (transcriptPane.classList.contains("hidden")) {
    transcriptPane.classList.remove("hidden");
  }
  const time = new Date().toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const row = document.createElement("div");
  const colour = speaker === "Caller" ? "text-slate-700" : "text-emerald-700";
  row.innerHTML =
    `<span class="text-slate-400 mr-1">[${time}]</span>` +
    `<span class="font-medium ${colour}">${speaker}:</span> ` +
    `<span>${escapeHtml(text)}</span>`;
  transcriptPane.appendChild(row);
  transcriptPane.scrollTop = transcriptPane.scrollHeight;
}

function clearTranscript() {
  transcriptPane.innerHTML = "";
  transcriptPane.classList.add("hidden");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ---------- Call lifecycle --------------------------------------------------

let pc = null;
let dc = null;
let micStream = null;
let isCalling = false;

async function startCall() {
  if (isCalling) return;
  isCalling = true;
  callButton.disabled = true;
  setStatus("connecting", "Connecting…");
  clearTranscript();
  transcriptTurns = [];

  let ephemeralKey;
  try {
    const sessionResp = await fetch(`${BACKEND_URL}/session`, { method: "POST" });
    if (!sessionResp.ok) {
      const errText = await sessionResp.text();
      throw new Error(`session ${sessionResp.status}: ${errText}`);
    }
    const session = await sessionResp.json();
    ephemeralKey = session?.client_secret?.value;
    if (!ephemeralKey) {
      throw new Error("No client_secret.value in session response");
    }
  } catch (err) {
    console.error("[call] session failed", err);
    setStatus("error", "Connection failed");
    callButton.disabled = false;
    isCalling = false;
    return;
  }

  pc = new RTCPeerConnection();

  // Remote audio: pipe whatever Priya says into the <audio> element.
  pc.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      remoteAudio.srcObject = event.streams[0];
    }
  };

  // Data channel: tool calls + transcript events live here.
  dc = pc.createDataChannel("oai-events");
  dc.addEventListener("open", () => {
    console.log("[dc] open");
    setStatus("connected", "Connected");
    callButtonLabel.textContent = "🔴 End Call";
    callButton.classList.replace("bg-teal-600", "bg-red-600");
    callButton.classList.replace("hover:bg-teal-700", "hover:bg-red-700");
    callButton.disabled = false;
  });
  dc.addEventListener("message", (e) => handleServerEvent(JSON.parse(e.data)));
  dc.addEventListener("close", () => console.log("[dc] close"));

  // Mic.
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of micStream.getTracks()) {
      pc.addTrack(track, micStream);
    }
  } catch (err) {
    console.error("[call] mic failed", err);
    setStatus("error", "Mic denied");
    await endCall();
    return;
  }

  // SDP exchange.
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const model = encodeURIComponent("gpt-4o-realtime-preview-2024-12-17");
    const sdpResp = await fetch(`${REALTIME_URL}?model=${model}`, {
      method: "POST",
      body: offer.sdp,
      headers: {
        Authorization: `Bearer ${ephemeralKey}`,
        "Content-Type": "application/sdp",
      },
    });
    if (!sdpResp.ok) {
      const errText = await sdpResp.text();
      throw new Error(`SDP ${sdpResp.status}: ${errText}`);
    }
    const answerSdp = await sdpResp.text();
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
  } catch (err) {
    console.error("[call] SDP exchange failed", err);
    setStatus("error", "Connection failed");
    await endCall();
    return;
  }
}

async function endCall() {
  try { dc?.close(); } catch {}
  try { pc?.close(); } catch {}
  if (micStream) {
    for (const t of micStream.getTracks()) t.stop();
  }
  pc = null;
  dc = null;
  micStream = null;
  isCalling = false;
  callButton.disabled = false;
  callButtonLabel.textContent = "📞 Call Clinic";
  callButton.classList.replace("bg-red-600", "bg-teal-600");
  callButton.classList.replace("hover:bg-red-700", "hover:bg-teal-700");
  setStatus("idle", "Idle");
  hideSmsCard();

  // Persist transcript if a booking happened during this call.
  if (currentBookingId && transcriptTurns.length > 0) {
    const bookingId = currentBookingId;
    const turns = transcriptTurns.slice();
    fetch(`${BACKEND_URL}/transcripts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_id: bookingId, turns }),
    })
      .then(r => r.ok ? null : r.text().then(t => Promise.reject(new Error(t))))
      .catch(err => console.error("[transcript] save failed", err));
    // Show the new booking immediately by switching to the dashboard.
    switchTab("dashboard");
    refreshDashboard();
  }
  currentBookingId = null;
  transcriptTurns = [];
}

callButton.addEventListener("click", () => {
  if (isCalling) endCall();
  else startCall();
});

// ---------- Tool dispatch ---------------------------------------------------
//
// Whitelist of backend-mapped tools. Each name maps directly to /tools/{name}.
const BACKEND_TOOLS = new Set([
  "find_nearest_branches",
  "check_availability",
  "book_appointment",
  "send_sms_confirmation",
  "update_booking",
]);

// The latest booking ID seen during this call. Phase 7 attaches the transcript
// to it on call end.
let currentBookingId = null;

async function dispatchTool({ name, callId, argsJson }) {
  if (!BACKEND_TOOLS.has(name)) {
    sendToolResult(callId, { error: `unknown tool: ${name}` });
    return;
  }
  let args;
  try {
    args = argsJson ? JSON.parse(argsJson) : {};
  } catch (err) {
    sendToolResult(callId, { error: `invalid JSON args: ${err.message}` });
    return;
  }

  let result;
  try {
    const resp = await fetch(`${BACKEND_URL}/tools/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      result = { error: body.detail || `HTTP ${resp.status}` };
    } else {
      result = body;
      if (name === "book_appointment" && body.booking_id) {
        currentBookingId = body.booking_id;
      }
      if (name === "update_booking" && body.record && body.record.id) {
        // Keep currentBookingId in sync if the agent reschedules early.
        currentBookingId = body.record.id;
      }
      if (name === "send_sms_confirmation" && body.sent) {
        showSmsCard({ to: body.to, body: body.message_body, sentAt: new Date() });
      }
    }
  } catch (err) {
    console.error(`[tool] ${name} failed`, err);
    result = { error: err.message };
  }

  sendToolResult(callId, result);
}

function sendToolResult(callId, result) {
  if (!dc || dc.readyState !== "open") {
    console.warn("[tool] data channel closed, dropping result");
    return;
  }
  dc.send(JSON.stringify({
    type: "conversation.item.create",
    item: {
      type: "function_call_output",
      call_id: callId,
      output: JSON.stringify(result),
    },
  }));
  // Ask the model to continue speaking now that the tool has returned.
  dc.send(JSON.stringify({ type: "response.create" }));
}

// ---------- Server event handler -------------------------------------------

function handleServerEvent(evt) {
  switch (evt.type) {
    case "input_audio_buffer.speech_started":
      setStatus("listening", "Listening");
      break;
    case "input_audio_buffer.speech_stopped":
      setStatus("connected", "Thinking…");
      break;
    case "response.audio.delta":
      setStatus("speaking", "Speaking");
      break;
    case "response.audio.done":
      setStatus("connected", "Connected");
      break;
    case "conversation.item.input_audio_transcription.completed":
      if (evt.transcript) {
        const text = evt.transcript.trim();
        appendTranscript("Caller", text);
        recordTurn("Caller", text);
      }
      break;
    case "response.audio_transcript.done":
      if (evt.transcript) {
        const text = evt.transcript.trim();
        appendTranscript("Priya", text);
        recordTurn("Priya", text);
      }
      break;
    case "response.function_call_arguments.done":
      dispatchTool({
        name: evt.name,
        callId: evt.call_id,
        argsJson: evt.arguments,
      });
      break;
    case "error":
      console.error("[realtime error]", evt);
      setStatus("error", "Error");
      break;
    default:
      // Quietly ignore — there are many events, we only care about the above.
      break;
  }
}

// ---------- Dashboard -------------------------------------------------------

let dashboardTimer = null;

function formatTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function formatSlot(b) {
  if (!b.slot_datetime) return b.slot_id || "—";
  const d = new Date(b.slot_datetime);
  if (isNaN(d)) return b.slot_datetime;
  return d.toLocaleString("en-GB", {
    weekday: "short", day: "2-digit", month: "short",
    hour: "2-digit", minute: "2-digit",
  });
}

function renderBookings(rows) {
  if (!rows || rows.length === 0) {
    dashboardRows.innerHTML =
      `<tr><td colspan="7" class="px-3 py-6 text-center text-slate-400">No bookings yet today.</td></tr>`;
    return;
  }
  dashboardRows.innerHTML = rows.map(b => `
    <tr class="hover:bg-slate-50">
      <td class="px-3 py-2 text-slate-600 whitespace-nowrap">${formatTime(b.created_at)}</td>
      <td class="px-3 py-2 font-medium">${escapeHtml(b.name)}</td>
      <td class="px-3 py-2 text-slate-600 whitespace-nowrap">${escapeHtml(b.phone)}</td>
      <td class="px-3 py-2">${escapeHtml(b.branch_name)}</td>
      <td class="px-3 py-2 text-slate-600">${escapeHtml(formatSlot(b))}</td>
      <td class="px-3 py-2 text-slate-500 max-w-[14rem] truncate" title="${escapeHtml(b.symptoms || '')}">
        ${escapeHtml(b.symptoms || "—")}
      </td>
      <td class="px-3 py-2">
        <a href="${BACKEND_URL}/transcripts/${encodeURIComponent(b.id)}" target="_blank"
           rel="noopener" class="text-emerald-700 hover:underline">View</a>
      </td>
    </tr>
  `).join("");
}

async function refreshDashboard() {
  try {
    const resp = await fetch(`${BACKEND_URL}/bookings`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const rows = await resp.json();
    renderBookings(rows);
    dashboardMeta.textContent =
      `${rows.length} booking${rows.length === 1 ? "" : "s"} · updated ` +
      new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch (err) {
    dashboardMeta.textContent = `Error: ${err.message}`;
  }
}

function startDashboardPolling() {
  if (dashboardTimer) return;
  refreshDashboard();
  dashboardTimer = setInterval(refreshDashboard, 5000);
}

function stopDashboardPolling() {
  if (dashboardTimer) clearInterval(dashboardTimer);
  dashboardTimer = null;
}

// Re-route tab switcher to start/stop polling.
const _origSwitchTab = switchTab;
switchTab = function(name) {
  _origSwitchTab(name);
  if (name === "dashboard") startDashboardPolling();
  else stopDashboardPolling();
};

// ---------- Boot ------------------------------------------------------------

setStatus("idle", "Idle");
