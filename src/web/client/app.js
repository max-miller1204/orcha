// orcha web dashboard — vanilla JS module client.
// Reads from the same /api/* surface served by src/web/server.ts.

/** @typedef {{
 *   id: string,
 *   role: 'worker'|'reviewer'|'merger',
 *   state: 'pending'|'running'|'thinking'|'blocked'|'review'|'merge'|'done'|'failed',
 *   lane: number,
 *   paneId?: string,
 *   lastEvent?: string,
 *   lastEventAt?: string,
 * }} TaskState */

/** @typedef {{
 *   id: string,
 *   createdAt: string,
 *   waves: string[][],
 *   laneAssignments: Record<string, number>,
 *   taskStates: Record<string, TaskState>,
 * }} BatchState */

const $ = (sel) => document.querySelector(sel);

const els = {
	historyList: $("#history-list"),
	batchId: $("#batch-id"),
	waveProgress: $("#wave-progress"),
	taskCounts: $("#task-counts"),
	dag: $("#dag"),
	tasksBody: $("#tasks-body"),
	mailList: $("#mail-list"),
	connection: $("#connection"),
};

let currentBatchId = null;
/** @type {EventSource|null} */
let eventSource = null;
/** @type {EventSource|null} */
let mailEventSource = null;
/** @type {BatchState|null} */
let currentState = null;
let pendingRefresh = false;
/** @type {Array<{type?:string,id?:string,from?:string,to?:string,messageType?:string,ts?:number,contentPreview?:string}>} */
let mailEvents = [];

async function fetchJson(url) {
	const r = await fetch(url, { headers: { Accept: "application/json" } });
	if (!r.ok) throw new Error(`${url} → ${r.status}`);
	return r.json();
}

function setConnection(connected) {
	if (connected) {
		els.connection.textContent = "connected";
		els.connection.className = "conn-connected";
	} else {
		els.connection.textContent = "disconnected";
		els.connection.className = "conn-disconnected";
	}
}

function fmtRelative(iso) {
	if (!iso) return "—";
	const t = Date.parse(iso);
	if (Number.isNaN(t)) return iso;
	const delta = Math.max(0, (Date.now() - t) / 1000);
	if (delta < 5) return "just now";
	if (delta < 60) return `${Math.floor(delta)}s ago`;
	if (delta < 3600) return `${Math.floor(delta / 60)}m ago`;
	if (delta < 86400) return `${Math.floor(delta / 3600)}h ago`;
	return new Date(t).toLocaleString();
}

function summarizeEvent(ev) {
	if (!ev || typeof ev !== "object") return "";
	switch (ev.type) {
		case "start":
			return `start (${ev.role})`;
		case "thinking":
			return "thinking…";
		case "tool_use":
			return `tool: ${ev.tool}${ev.summary ? ` — ${ev.summary}` : ""}`;
		case "tool_result":
			return `tool ${ev.tool} ${ev.ok ? "ok" : "err"}`;
		case "message":
			return ev.text ? ev.text.slice(0, 200) : "message";
		case "status_update":
			return `status: ${ev.status}`;
		case "exit":
			return `exit ${ev.code}`;
		case "error":
			return `error: ${ev.message}`;
		default:
			return ev.type ?? "";
	}
}

function deriveStateFromEvent(prev, ev) {
	switch (ev.type) {
		case "start":
			return "running";
		case "thinking":
			return "thinking";
		case "exit":
			return ev.code === 0 ? "done" : "failed";
		case "error":
			return "failed";
		case "status_update":
			return prev;
		default:
			return prev;
	}
}

function countByState(taskStates) {
	const counts = {};
	for (const t of Object.values(taskStates)) {
		counts[t.state] = (counts[t.state] ?? 0) + 1;
	}
	return counts;
}

function renderHeader(state) {
	els.batchId.textContent = state.id;
	const totalWaves = state.waves.length;
	const tasks = Object.values(state.taskStates);
	let activeWave = 0;
	for (let i = 0; i < state.waves.length; i++) {
		const wave = state.waves[i];
		const allDone = wave.every((id) => {
			const t = state.taskStates[id];
			return t && (t.state === "done" || t.state === "failed");
		});
		if (!allDone) {
			activeWave = i + 1;
			break;
		}
		activeWave = i + 1;
	}
	els.waveProgress.textContent = `wave ${activeWave}/${totalWaves}`;

	const counts = countByState(state.taskStates);
	const order = ["running", "thinking", "review", "merge", "blocked", "done", "failed", "pending"];
	els.taskCounts.innerHTML = "";
	for (const k of order) {
		if (!counts[k]) continue;
		const chip = document.createElement("span");
		chip.className = "chip";
		chip.textContent = `${k}: ${counts[k]}`;
		els.taskCounts.appendChild(chip);
	}
	const total = tasks.length;
	const totalChip = document.createElement("span");
	totalChip.className = "chip";
	totalChip.textContent = `total: ${total}`;
	els.taskCounts.appendChild(totalChip);
}

function renderDag(state) {
	els.dag.innerHTML = "";
	if (state.waves.length === 0) {
		els.dag.innerHTML = '<div class="empty">no waves</div>';
		return;
	}
	state.waves.forEach((waveIds, idx) => {
		const row = document.createElement("div");
		row.className = "dag-wave";
		const label = document.createElement("div");
		label.className = "dag-wave-label";
		label.textContent = `wave ${idx + 1}`;
		row.appendChild(label);

		const cells = document.createElement("div");
		cells.className = "dag-cells";
		const sorted = [...waveIds].sort((a, b) => {
			const la = state.laneAssignments[a] ?? 0;
			const lb = state.laneAssignments[b] ?? 0;
			return la - lb;
		});
		for (const taskId of sorted) {
			const t = state.taskStates[taskId];
			const cell = document.createElement("div");
			const stateName = t?.state ?? "pending";
			cell.className = `dag-cell state-${stateName}`;
			const idLine = document.createElement("div");
			idLine.className = "id";
			idLine.textContent = taskId;
			const meta = document.createElement("div");
			meta.className = "lane";
			const lane = state.laneAssignments[taskId] ?? t?.lane ?? "?";
			meta.textContent = `lane ${lane} · ${t?.role ?? "—"} · ${stateName}`;
			cell.appendChild(idLine);
			cell.appendChild(meta);
			cells.appendChild(cell);
		}
		row.appendChild(cells);
		els.dag.appendChild(row);
	});
}

function renderTasks(state) {
	els.tasksBody.innerHTML = "";
	const ids = Object.keys(state.taskStates).sort();
	if (ids.length === 0) {
		const tr = document.createElement("tr");
		tr.innerHTML = '<td colspan="6" class="empty">no tasks</td>';
		els.tasksBody.appendChild(tr);
		return;
	}
	for (const id of ids) {
		const t = state.taskStates[id];
		const tr = document.createElement("tr");
		tr.id = `row-${id}`;
		tr.innerHTML = `
			<td>${escapeHtml(t.id)}</td>
			<td>${escapeHtml(t.role)}</td>
			<td><span class="state-pill ${t.state}">${t.state}</span></td>
			<td>${t.lane}</td>
			<td title="${escapeAttr(t.lastEvent ?? "")}">${escapeHtml(t.lastEvent ?? "—")}</td>
			<td>${escapeHtml(fmtRelative(t.lastEventAt))}</td>
		`;
		els.tasksBody.appendChild(tr);
	}
}

function renderMail() {
	if (!els.mailList) return;
	els.mailList.innerHTML = "";
	if (mailEvents.length === 0) {
		const li = document.createElement("li");
		li.className = "empty";
		li.textContent = "no mail yet";
		els.mailList.appendChild(li);
		return;
	}
	for (const m of mailEvents.slice(-10)) {
		const li = document.createElement("li");
		li.className = "mail-line";
		const ts = typeof m.ts === "number" ? new Date(m.ts).toISOString().slice(11, 19) : "—";
		const preview = (m.contentPreview ?? "").slice(0, 80);
		li.innerHTML = `
			<span class="mail-ts">${escapeHtml(ts)}</span>
			<span class="mail-route">${escapeHtml(m.from ?? "?")} → ${escapeHtml(m.to ?? "?")}</span>
			<span class="mail-mtype">${escapeHtml(m.messageType ?? "")}</span>
			<span class="mail-preview" title="${escapeAttr(preview)}">${escapeHtml(preview)}</span>
		`;
		els.mailList.appendChild(li);
	}
}

function escapeHtml(s) {
	return String(s ?? "").replace(/[&<>"']/g, (c) =>
		({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
	);
}
function escapeAttr(s) {
	return escapeHtml(s).replace(/\n/g, " ");
}

function renderAll(state) {
	currentState = state;
	renderHeader(state);
	renderDag(state);
	renderTasks(state);
}

async function refreshState(batchId) {
	try {
		const state = await fetchJson(`/api/batches/${encodeURIComponent(batchId)}`);
		if (batchId === currentBatchId) renderAll(state);
	} catch (err) {
		console.warn("refreshState failed", err);
	}
}

function scheduleRefresh() {
	if (pendingRefresh) return;
	pendingRefresh = true;
	setTimeout(() => {
		pendingRefresh = false;
		if (currentBatchId) refreshState(currentBatchId);
	}, 150);
}

function applyEventOptimistic(ev) {
	if (!currentState) return;
	const id = ev.taskId;
	if (!id) return;
	const t = currentState.taskStates[id];
	if (!t) return;
	t.lastEvent = summarizeEvent(ev);
	if (ev.ts) t.lastEventAt = ev.ts;
	t.state = deriveStateFromEvent(t.state, ev);
	const row = document.getElementById(`row-${id}`);
	if (row) {
		row.querySelector("td:nth-child(3)").innerHTML = `<span class="state-pill ${t.state}">${t.state}</span>`;
		const lastEv = row.querySelector("td:nth-child(5)");
		lastEv.textContent = t.lastEvent ?? "—";
		lastEv.setAttribute("title", t.lastEvent ?? "");
		row.querySelector("td:nth-child(6)").textContent = fmtRelative(t.lastEventAt);
	}
	renderHeader(currentState);
	renderDag(currentState);
}

function connectEvents(batchId) {
	if (eventSource) {
		eventSource.close();
		eventSource = null;
	}
	const es = new EventSource(`/api/batches/${encodeURIComponent(batchId)}/events`);
	eventSource = es;
	es.onopen = () => setConnection(true);
	es.onerror = () => setConnection(false);
	es.onmessage = (msg) => {
		try {
			const ev = JSON.parse(msg.data);
			applyEventOptimistic(ev);
			scheduleRefresh();
		} catch (err) {
			console.warn("bad event", err);
		}
	};
}

function connectMailEvents(batchId) {
	if (mailEventSource) {
		mailEventSource.close();
		mailEventSource = null;
	}
	mailEvents = [];
	renderMail();
	const es = new EventSource(`/api/batches/${encodeURIComponent(batchId)}/mail/events`);
	mailEventSource = es;
	es.onmessage = (msg) => {
		try {
			const ev = JSON.parse(msg.data);
			mailEvents.push(ev);
			if (mailEvents.length > 200) mailEvents = mailEvents.slice(-200);
			renderMail();
		} catch (err) {
			console.warn("bad mail event", err);
		}
	};
}

async function selectBatch(id) {
	if (!id) return;
	currentBatchId = id;
	await refreshState(id);
	connectEvents(id);
	connectMailEvents(id);
	for (const li of els.historyList.querySelectorAll("li")) {
		li.classList.toggle("active", li.dataset.id === id);
	}
}

function renderHistory(batches, top) {
	els.historyList.innerHTML = "";
	if (!batches.length) {
		const li = document.createElement("li");
		li.className = "empty";
		li.textContent = "no batches yet";
		els.historyList.appendChild(li);
		return;
	}
	for (const b of batches) {
		const li = document.createElement("li");
		li.dataset.id = b.id;
		const counts = b.counts || {};
		const summary = Object.entries(counts)
			.map(([k, v]) => `${k}:${v}`)
			.join(" · ");
		li.innerHTML = `
			<div class="id">${escapeHtml(b.id)}${top?.currentBatchId === b.id ? " ●" : ""}</div>
			<div class="ts">${escapeHtml(fmtRelative(b.createdAt))}</div>
			<div class="summary">${escapeHtml(summary || `${b.taskCount} tasks`)}</div>
		`;
		li.addEventListener("click", () => selectBatch(b.id));
		els.historyList.appendChild(li);
	}
}

async function init() {
	try {
		const [batches, top] = await Promise.all([
			fetchJson("/api/batches"),
			fetchJson("/api/state").catch(() => ({})),
		]);
		renderHistory(batches, top);
		const initial = top?.currentBatchId || batches[0]?.id;
		if (initial) await selectBatch(initial);
	} catch (err) {
		console.error("init failed", err);
		els.historyList.innerHTML = `<li class="empty">failed to load batches</li>`;
	}
}

// periodically refresh "X ago" labels and the history list
setInterval(() => {
	if (currentState) renderTasks(currentState);
}, 15000);
setInterval(async () => {
	try {
		const [batches, top] = await Promise.all([
			fetchJson("/api/batches"),
			fetchJson("/api/state").catch(() => ({})),
		]);
		renderHistory(batches, top);
		for (const li of els.historyList.querySelectorAll("li")) {
			li.classList.toggle("active", li.dataset.id === currentBatchId);
		}
	} catch {}
}, 10000);

init();
