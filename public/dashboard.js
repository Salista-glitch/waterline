const byId = (id) => document.getElementById(id);
const feedback = byId("feedback");
const form = byId("alert-form");
const selects = [byId("zone"), byId("kind"), byId("mode")];
const queueTable = byId("job-table");
const history = byId("timeline");
const timeFormat = new Intl.DateTimeFormat("en-ZA", {
  timeZone: "Africa/Johannesburg", timeStyle: "medium",
});
const statuses = { queued: "Queued", retry: "Waiting to retry", processing: "Processing", delivered: "Delivered", failed: "Failed" };

let state = { jobs: [], zones: {}, kinds: {}, modes: {} };
let ready = false;
let busy = false;
let selectedId = null;
let pendingAlert = null;
let clockOffset = 0;

async function api(path, body) {
  let options;
  if (body !== undefined) {
    options = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
  }
  const response = await fetch(path, options);
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) {
    throw new Error(payload?.message ?? "The queue is unavailable. Try again.");
  }
  return payload;
}

function showMessage(text, isError = false) {
  feedback.textContent = text;
  feedback.dataset.error = String(isError);
}

function selectedJob() {
  return state.jobs.find((job) => job.id === selectedId);
}

function updateControls() {
  for (const select of selects) select.disabled = !ready || busy;
  byId("queue-alert").disabled = !ready || busy;
  byId("refresh").disabled = busy;
  byId("run-worker").disabled = busy || state.jobs.length === 0;
  byId("replay").disabled = busy || !selectedJob();
}

async function action(work) {
  if (busy) return;
  busy = true;
  updateControls();
  showMessage("Working…");
  try {
    const text = await work();
    showMessage(text);
  } catch (error) {
    showMessage(error.message, true);
  } finally {
    busy = false;
    updateControls();
  }
}

function fillSelect(select, choices, defaultValue) {
  for (const [value, name] of Object.entries(choices)) {
    select.add(new Option(name, value));
  }
  if (defaultValue) select.value = defaultValue;
}

function renderCounts() {
  const counts = { queued: 0, retry: 0, delivered: 0, failed: 0 };
  for (const job of state.jobs) {
    if (job.status === "processing") {
      counts.queued += 1;
    } else {
      counts[job.status] += 1;
    }
  }
  for (const [status, count] of Object.entries(counts)) {
    byId(`count-${status}`).textContent = count;
  }
}

function renderTable() {
  byId("queue-empty").hidden = state.jobs.length > 0;
  byId("queue-empty").textContent = "No jobs yet. Queue a service alert to get started.";
  byId("job-table-wrap").hidden = state.jobs.length === 0;
  queueTable.replaceChildren();

  for (const job of state.jobs) {
    const row = queueTable.insertRow();
    row.dataset.selected = String(job.id === selectedId);
    const link = document.createElement("button");
    link.type = "button";
    link.className = "job-link";
    link.textContent = state.zones[job.zone];
    link.setAttribute("aria-label", `View ${state.kinds[job.kind].toLowerCase()} for ${state.zones[job.zone]}`);
    link.addEventListener("click", () => {
      selectedId = job.id;
      for (const item of queueTable.rows) item.dataset.selected = String(item === row);
      renderDetail();
      byId("job-title").focus();
    });
    const kind = document.createElement("span");
    kind.className = "job-kind";
    kind.textContent = state.kinds[job.kind];
    row.insertCell().append(link, kind);

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.dataset.status = job.status;
    badge.textContent = statuses[job.status];
    row.insertCell().append(badge);
    row.insertCell().textContent = job.attempts;
  }
}

function historyText(event) {
  switch (event.action) {
    case "queued": return "Alert added to the queue";
    case "claimed": return `Worker claimed attempt ${event.attempt}`;
    case "lease_reclaimed": return `Expired lease reclaimed for attempt ${event.attempt}`;
    case "retry_scheduled": return "Simulated gateway failed · retry scheduled";
    case "delivered": return "Simulated gateway accepted delivery";
    case "failed": return "Delivery failed · all attempts used";
    case "lease_exhausted": return "Lease expired · all attempts used";
    default: return event.action;
  }
}

function renderRetry() {
  const job = selectedJob();
  const label = byId("next-retry");
  if (job?.status !== "retry") {
    label.textContent = "—";
    return;
  }

  const seconds = Math.ceil((Date.parse(job.availableAt) - Date.now() - clockOffset) / 1000);
  label.textContent = seconds > 0 ? `In ${seconds} s` : "Due now";
}

function renderDetail() {
  const job = selectedJob();
  byId("job-detail").hidden = !job;
  if (!job) return;

  byId("job-title").textContent = `${state.zones[job.zone]} · ${state.kinds[job.kind]}`;
  byId("event-id").textContent = job.eventId;
  history.replaceChildren();
  for (const event of job.history) {
    const item = document.createElement("li");
    const text = document.createElement("p");
    text.textContent = historyText(event);
    const time = document.createElement("time");
    time.dateTime = event.createdAt;
    time.textContent = `${timeFormat.format(new Date(event.createdAt))} SAST`;
    item.append(text, time);
    history.append(item);
  }
  renderRetry();
}

async function refresh(jobId = selectedId) {
  state = await api("/api/state");
  clockOffset = Date.parse(state.now) - Date.now();
  if (!ready) {
    fillSelect(selects[0], state.zones, "westbank");
    fillSelect(selects[1], state.kinds, "outage");
    fillSelect(selects[2], state.modes, "fail-once");
    ready = true;
  }
  selectedId = state.jobs.find((job) => job.id === jobId)?.id ?? state.jobs[0]?.id ?? null;
  renderCounts();
  renderTable();
  renderDetail();
  updateControls();
}

async function startSession() {
  const start = () => api("/api/session", {});
  if (navigator.locks) {
    await navigator.locks.request("waterline-workspace", start);
    return;
  }
  await start();
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  action(async () => {
    const [zone, kind, mode] = selects.map((select) => select.value);
    // Keep the ID if the browser must retry the same submission.
    if (!pendingAlert || pendingAlert.zone !== zone || pendingAlert.kind !== kind || pendingAlert.mode !== mode) {
      pendingAlert = { eventId: crypto.randomUUID(), zone, kind, mode };
    }
    await startSession();
    const result = await api("/api/alerts", pendingAlert);
    pendingAlert = null;
    await refresh(result.jobId);
    return result.replayed ? "Alert was already queued. The original job is shown." : "Alert queued. Run the worker to deliver it.";
  });
});

byId("refresh").addEventListener("click", () => action(async () => {
  await refresh();
  return "Queue updated.";
}));

byId("run-worker").addEventListener("click", () => action(async () => {
  const { job } = await api("/api/worker/run", {});
  await refresh(job?.id ?? selectedId);
  if (!job) return "No jobs are due. Check the retry timer or queue an alert.";
  if (job.status === "retry") return "Delivery attempt failed. A retry is scheduled.";
  if (job.status === "delivered") return "Alert delivered in the simulator.";
  if (job.status === "failed") return "Delivery failed after all attempts.";
  return "The attempt lost its lease. The queue has been refreshed.";
}));

byId("replay").addEventListener("click", () => action(async () => {
  const { eventId, zone, kind, mode } = selectedJob();
  const result = await api("/api/alerts", { eventId, zone, kind, mode });
  await refresh(result.jobId);
  return "Event replayed. The original job was reused.";
}));

selects[2].addEventListener("change", () => {
  const notes = {
    success: "The first attempt will be accepted.",
    "fail-once": "The first attempt will fail and schedule a retry.",
    "always-fail": "Every attempt will fail. The worker stops after three attempts.",
  };
  byId("mode-hint").textContent = notes[selects[2].value];
});

setInterval(renderRetry, 500);
refresh().catch((error) => {
  byId("queue-empty").textContent = "Could not load the queue.";
  showMessage(error.message, true);
});
