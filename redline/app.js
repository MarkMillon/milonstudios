// Backend base URL: empty when served by the Redline server itself; set by the page when hosted elsewhere.
const API = window.REDLINE_API || "";
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

let job = null, cadMap = null, devices = {}, status = {};
let picks = [], expecting = "sheet";
const ACTIONS = { add_device: "Add device", add_wire: "Add circuit", remove: "Remove", note: "Note", unresolved: "Needs review", ignore: "Ignore" };

async function api(path, opts = {}) {
  const r = await fetch(path, opts);
  if (r.status === 413) throw new Error(`Files are too large for this server (max ${status.max_upload_mb || 4} MB total). Try a single page or a smaller PDF.`);
  if (!r.ok) {
    const msg = (await r.json().catch(() => ({}))).detail || r.statusText;
    if (r.status === 404 && job) { job = null; reached = 0; go("upload"); }
    throw new Error(msg);
  }
  return r;
}
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add("hidden"), 5000);
}

// ---------------------------------------------------------------- steps
const ORDER = ["upload", "align", "review", "export"];
function go(step) {
  ORDER.forEach((s, i) => {
    $(`[data-panel=${s}]`).classList.toggle("hidden", s !== step);
    const li = $(`.stepper [data-step=${s}]`);
    li.classList.toggle("active", s === step);
    li.classList.toggle("done", i < ORDER.indexOf(step) || (job && i <= reached));
  });
  requestAnimationFrame(() => Object.values(viewers).forEach((v) => v.visible() && v.fitIfNeeded()));
}
let reached = 0;
function reach(step) { reached = Math.max(reached, ORDER.indexOf(step)); go(step); }
$$(".stepper li").forEach((li) => li.addEventListener("click", () => {
  if (li.classList.contains("done") || li.classList.contains("active")) go(li.dataset.step);
}));

// ---------------------------------------------------------------- status
async function loadStatus() {
  status = await (await api(API + "/api/status")).json();
  devices = status.devices;
  $("#status").innerHTML =
    `<span class="pill ok"><i></i>${status.dwg ? "DWG + DXF export" : "CAD export ready"}</span>` +
    `<span class="pill ${ai.key() ? "ok" : ""}"><i></i>${ai.key() ? "AI connected" : "Rules only"}</span>`;
  $("#ai-chatgpt").disabled = !status.ai?.chatgpt_client_id;
  ai.render();
}

// ---------------------------------------------------------------- AI: the visitor's own credential
// The key lives only in this browser (sessionStorage, or localStorage if "remember" is ticked)
// and is sent only to api.openai.com. Redline's server never receives it.
const ai = {
  key() { try { return sessionStorage.getItem("rl_oai") || localStorage.getItem("rl_oai") || ""; } catch { return ""; } },
  set(k, remember) {
    try { sessionStorage.setItem("rl_oai", k); if (remember) localStorage.setItem("rl_oai", k); } catch {}
  },
  clear() { try { sessionStorage.removeItem("rl_oai"); localStorage.removeItem("rl_oai"); } catch {} },
  render() {
    const k = this.key();
    $("#ai-state").innerHTML = k
      ? `<span class="ok">Connected with your OpenAI key ····${esc(k.slice(-4))}</span>. Requests go straight from this browser to OpenAI and bill your account.`
      : "Runs in your browser with your own account. Redline never sees or stores your credentials.";
    $("#ai-actions").innerHTML = k
      ? `<button class="btn ghost sm" id="ai-off">Disconnect</button>`
      : $("#ai-actions").dataset.html;
    if (k) $("#ai-off").onclick = () => { this.clear(); loadStatus(); };
    else bindAiButtons();
  },
  async run(body) {
    // Responses API, called from the browser. Flex can be busy (429): back off and retry.
    let delay = 4000;
    for (let i = 0; i < 4; i++) {
      const r = await fetch("https://api.openai.com/v1/responses", {
        method: "POST", headers: { "Authorization": `Bearer ${this.key()}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (r.status === 429 && i < 3) { toast(`OpenAI is busy, retrying in ${delay / 1000}s…`); await new Promise((f) => setTimeout(f, delay)); delay *= 2; continue; }
      const data = await r.json().catch(() => ({}));
      if (r.status === 401) { this.clear(); loadStatus(); throw new Error("OpenAI rejected the API key. Connect again."); }
      if (!r.ok) throw new Error(data.error?.message || `OpenAI error ${r.status}`);
      const text = (data.output || []).flatMap((o) => o.content || []).find((c) => c.type === "output_text")?.text;
      if (!text) throw new Error("OpenAI returned no answer");
      return { answers: JSON.parse(text).items || [], usage: data.usage || null };
    }
  },
};
function bindAiButtons() {
  $("#ai-key-btn").onclick = () => { $("#ai-key-form").classList.remove("hidden"); $("#ai-key").focus(); };
  $("#ai-chatgpt").onclick = () => toast("Sign in with ChatGPT is waiting on OpenAI approval. Use your API key for now.");
  $("#ai-chatgpt").disabled = !status.ai?.chatgpt_client_id;
}
$("#ai-actions").dataset.html = $("#ai-actions").innerHTML;
$("#ai-key-cancel").onclick = () => $("#ai-key-form").classList.add("hidden");
$("#ai-key-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const k = $("#ai-key").value.trim();
  if (!/^sk-[\w-]{20,}$/.test(k)) { toast("That doesn't look like an OpenAI API key (sk-…)."); return; }
  ai.set(k, $("#ai-remember").checked);
  $("#ai-key").value = ""; $("#ai-key-form").classList.add("hidden");
  await loadStatus();
  if (job?.items?.some((x) => x.action === "unresolved")) runInterpret();
});

// ---------------------------------------------------------------- upload
const form = $("#upload");
$$(".drop", form).forEach((d) => {
  const input = $("input", d);
  const show = () => {
    const f = input.files[0];
    $(".file", d).textContent = f ? `${f.name} · ${(f.size / 1048576).toFixed(1)} MB` : "";
    d.classList.toggle("has", !!f);
    $("#start").disabled = !(form.base.files[0] && form.redlines.files[0]);
  };
  input.addEventListener("change", show);
  d.addEventListener("dragover", (e) => { e.preventDefault(); d.classList.add("over"); });
  d.addEventListener("dragleave", () => d.classList.remove("over"));
  d.addEventListener("drop", (e) => {
    e.preventDefault(); d.classList.remove("over");
    if (e.dataTransfer.files.length) { input.files = e.dataTransfer.files; show(); }
  });
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const total = form.base.files[0].size + form.redlines.files[0].size;
  if (status.max_upload_mb && total > status.max_upload_mb * 1048576) {
    toast(`These files are ${(total / 1048576).toFixed(1)} MB; this server accepts up to ${status.max_upload_mb} MB. Export just the sheet you need.`);
    return;
  }
  const fd = new FormData(form);
  fd.set("page", String(Math.max(0, Number(fd.get("page")) - 1)));
  await busy($("#start"), "Reading…", () => api(API + "/api/jobs", { method: "POST", body: fd }).then(openJob));
});
$("#sample").onclick = () => busy($("#sample"), "Loading…", () => api(API + "/api/sample", { method: "POST" }).then(openJob));

async function busy(btn, label, fn) {
  const old = btn.textContent; btn.disabled = true; btn.textContent = label;
  try { await fn(); } catch (err) { toast(err.message); }
  btn.disabled = false; btn.textContent = old;
}

async function openJob(r) {
  job = await r.json();
  cadMap = await (await api(`${API}/api/jobs/${job.id}/base-map`)).json();
  $("#job-name").textContent = `${job.base_name}  ·  ${job.redline_name}`;
  $("#mk-count").textContent = `· ${job.markups.length} markups (${job.source})`;
  $("#rail-foot").textContent = `Job ${job.id}`;
  await Promise.all([
    viewers.sheet.load(`${API}/api/jobs/${job.id}/sheet.png`),
    viewers.review.load(`${API}/api/jobs/${job.id}/sheet.png`),
    viewers.cad.load(`${API}/api/jobs/${job.id}/base.svg`, cadMap.width_px, cadMap.height_px),
  ]);
  resetPicks();
  reach("align");
}

// ---------------------------------------------------------------- zoom / pan viewer
class Viewer {
  constructor(el, onPick) {
    this.el = el; this.body = $(".vbody", el); this.inner = $(".vinner", el);
    this.img = $("img", el); this.ov = $(".ov", el); this.onPick = onPick;
    this.s = 1; this.x = 0; this.y = 0; this.w = 1; this.h = 1; this.fitted = false;
    let drag = null;
    this.body.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY, ox: this.x, oy: this.y, moved: false };
      this.body.setPointerCapture(e.pointerId);
    });
    this.body.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (drag.moved) { this.x = drag.ox + dx; this.y = drag.oy + dy; this.apply(); this.body.style.cursor = "grabbing"; }
    });
    this.body.addEventListener("pointerup", (e) => {
      this.body.style.cursor = "";
      if (drag && !drag.moved && this.onPick) {
        const r = this.body.getBoundingClientRect();
        this.onPick((e.clientX - r.left - this.x) / this.s, (e.clientY - r.top - this.y) / this.s);
      }
      drag = null;
    });
    this.body.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = this.body.getBoundingClientRect();
      this.zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    $$(".vtools button", el).forEach((b) => b.addEventListener("click", () => {
      const r = this.body.getBoundingClientRect();
      if (b.dataset.z === "fit") this.fit(); else this.zoomAt(b.dataset.z === "in" ? 1.4 : 1 / 1.4, r.width / 2, r.height / 2);
    }));
  }
  load(src, w, h) {
    return new Promise((res) => {
      this.img.onload = () => {
        this.w = w || this.img.naturalWidth; this.h = h || this.img.naturalHeight;
        this.img.style.width = this.w + "px"; this.img.style.height = this.h + "px";
        this.inner.style.width = this.w + "px"; this.inner.style.height = this.h + "px";
        this.ov.setAttribute("viewBox", `0 0 ${this.w} ${this.h}`);
        this.fitted = false; this.fitIfNeeded(); res();
      };
      let tries = 0;
      this.img.onerror = () => {
        if (++tries <= 2) setTimeout(() => { this.img.src = src + "?t=" + Date.now(); }, 600 * tries);
        else { toast("Couldn't load a preview. Please try again."); res(); }
      };
      this.img.src = src + "?t=" + Date.now();
    });
  }
  visible() { return this.el.offsetParent !== null; }
  fitIfNeeded() { if (!this.fitted && this.visible()) this.fit(); }
  fit() {
    const r = this.body.getBoundingClientRect();
    if (!r.width) return;
    this.s = Math.min(r.width / this.w, r.height / this.h) * 0.94;
    this.x = (r.width - this.w * this.s) / 2; this.y = (r.height - this.h * this.s) / 2;
    this.fitted = true; this.apply();
  }
  zoomAt(f, cx, cy) {
    const s = Math.min(40, Math.max(0.05, this.s * f));
    this.x = cx - (cx - this.x) * (s / this.s); this.y = cy - (cy - this.y) * (s / this.s); this.s = s; this.apply();
  }
  focus(px, py, minScale) {
    const r = this.body.getBoundingClientRect();
    if (minScale && this.s < minScale) this.s = minScale;
    this.x = r.width / 2 - px * this.s; this.y = r.height / 2 - py * this.s; this.apply();
  }
  apply() {
    this.inner.style.transform = `translate(${this.x}px, ${this.y}px) scale(${this.s})`;
    this.ov.style.setProperty("--s", this.s);
    $$(".pk", this.ov).forEach((c) => c.setAttribute("r", 9 / this.s));
    $$(".pkt", this.ov).forEach((t) => t.style.fontSize = 11 / this.s + "px");
  }
}

const viewers = {
  sheet: new Viewer($("#v-sheet"), (px, py) => pick("sheet", px, py)),
  cad: new Viewer($("#v-cad"), (px, py) => pick("cad", px, py)),
  review: new Viewer($("#v-review"), null),
};
window.addEventListener("resize", () => Object.values(viewers).forEach((v) => v.visible() && v.fit()));

// sheet png is 72 dpi: 1 px = 1 PDF point, y flipped
const sheetPx = (x, y) => [x, job.page_size[1] - y];
const pxSheet = (px, py) => [px, job.page_size[1] - py];
const cadPx = (x, y) => [(x - cadMap.x0) * cadMap.k, (cadMap.y1 - y) * cadMap.k];
const pxCad = (px, py) => [cadMap.x0 + px / cadMap.k, cadMap.y1 - py / cadMap.k];

function markupRects(hot = new Set()) {
  return job.markups.map((m) => {
    const [x0, y0] = sheetPx(m.bbox[0], m.bbox[3]), [x1, y1] = sheetPx(m.bbox[2], m.bbox[1]);
    return `<rect class="mk ${hot.has(m.id) ? "hot" : ""}" data-id="${m.id}" x="${x0 - 3}" y="${y0 - 3}" width="${x1 - x0 + 6}" height="${y1 - y0 + 6}" rx="3"/>`;
  }).join("");
}
const pin = (x, y, n) => `<circle class="pk" cx="${x}" cy="${y}" r="9"/><text class="pkt" x="${x}" y="${y}">${n}</text>`;

// ---------------------------------------------------------------- align
function resetPicks() { picks = []; expecting = "sheet"; drawAlign(); $("#align-next").disabled = !job?.transform; }
function drawAlign() {
  viewers.sheet.ov.innerHTML = markupRects() + picks.map((p, i) => p.sheet ? pin(...sheetPx(...p.sheet), i + 1) : "").join("");
  viewers.cad.ov.innerHTML = picks.map((p, i) => p.cad ? pin(...cadPx(...p.cad), i + 1) : "").join("");
  viewers.sheet.apply(); viewers.cad.apply();
  const n = picks.length;
  const next = expecting === "cad" ? `Now click point ${n} on the <b>drawing</b>.`
    : n < 2 ? `Click point ${n + 1} on the <b>sheet</b>.` : "Aligned. Check the result, then continue.";
  $("#align-help").innerHTML = next;
  $("#pairs").innerHTML = [0, 1].map((i) => {
    const p = picks[i];
    return `<span class="pair ${p?.cad ? "ok" : ""}"><b>${i + 1}</b> ${p?.sheet ? "sheet ✓" : "sheet —"} · ${p?.cad ? "drawing ✓" : "drawing —"}</span>`;
  }).join("") + (job?.transform ? `<span class="pair ok">scale 1" = ${(job.transform.scale * 72).toFixed(1)} units · rotation ${job.transform.rotation_deg.toFixed(1)}°</span>` : "");
}
function pick(which, px, py) {
  if (!job || which !== expecting || (picks.length >= 2 && picks[1].cad)) return;
  if (which === "sheet") { picks.push({ sheet: pxSheet(px, py) }); expecting = "cad"; }
  else { picks[picks.length - 1].cad = pxCad(px, py); expecting = "sheet"; }
  drawAlign();
  if (picks.length === 2 && picks[1].cad) submitAlign({ pairs: picks.map((p) => [p.sheet, p.cad]) });
}
$("#align-reset").onclick = () => { job.transform = null; resetPicks(); };
$("#align-fit").onclick = () => submitAlign({ mode: "extents" });
$("#align-next").onclick = () => { reach("review"); if (!job.items?.length) runInterpret(); };
async function submitAlign(body) {
  try {
    job.transform = await (await api(`${API}/api/jobs/${job.id}/align`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
    $("#align-next").disabled = false; drawAlign();
  } catch (err) { toast(err.message); }
}

// ---------------------------------------------------------------- review
$("#interpret").onclick = runInterpret;
async function runInterpret() {
  await busy($("#interpret"), "Reading…", async () => {
    let r = await (await api(`${API}/api/jobs/${job.id}/interpret`, { method: "POST" })).json();
    job.items = r.items; job.model = r.model; renderItems();
    if (r.model_request && ai.key()) {
      $("#interpret").textContent = `Asking AI about ${r.model.pending}…`;
      const out = await ai.run(r.model_request);
      r = await (await api(`${API}/api/jobs/${job.id}/model-answers`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(out) })).json();
      job.items = r.items; job.model = r.model; renderItems();
    }
    loadStatus();
    $("#to-export").disabled = false;
  });
}
function renderSummary() {
  const it = job.items, c = (a) => it.filter((x) => x.action === a).length;
  const m = job.model || {};
  const chips = [
    [`${it.filter((x) => x.action === "add_device").reduce((n, x) => n + (x.count || 1), 0)}`, "devices"], [`${c("add_wire")}`, "circuits"], [`${c("remove")}`, "removals"],
    [`${c("note")}`, "notes"],
  ].map(([n, l]) => `<span class="chip"><b>${n}</b> ${l}</span>`);
  if (c("unresolved")) chips.push(`<span class="chip warn"><b>${c("unresolved")}</b> need review</span>`);
  const u = m.usage;
  const cost = u ? 0.5 * (((u.input_tokens || 0) - (u.input_tokens_details?.cached_tokens || 0)) * 10
    + (u.input_tokens_details?.cached_tokens || 0) + (u.output_tokens || 0) * 50) / 1e6 : 0;
  chips.push(`<span class="chip">${it.filter((x) => x.resolved_by === "rule").length} read by rules` +
    (m.applied ? ` · ${m.applied} by AI ≈ $${cost.toFixed(4)} on your account` : "") +
    (m.cached ? ` · ${m.cached} from cache` : "") + `</span>`);
  if (c("unresolved") && !ai.key()) chips.push(`<span class="chip">Connect AI above to read the rest, or set them by hand</span>`);
  $("#summary").innerHTML = chips.join("");
}
function renderItems() {
  renderSummary();
  const devOpts = (sel) => `<option value="">—</option>` + Object.entries(devices)
    .map(([k, v]) => `<option value="${k}" ${k === sel ? "selected" : ""}>${esc(v)}</option>`).join("");
  const rows = job.items.map((it, i) => `
    <tr class="${it.action === "unresolved" ? "unresolved" : ""}" data-i="${i}">
      <td>${i + 1}</td>
      <td><select data-f="action">${Object.entries(ACTIONS).map(([a, l]) => `<option value="${a}" ${a === it.action ? "selected" : ""}>${l}</option>`).join("")}</select></td>
      <td><select data-f="device_type" ${it.action !== "add_device" ? "disabled" : ""}>${devOpts(it.device_type)}</select></td>
      <td><input class="qty" data-f="count" type="number" min="1" max="24" value="${it.count || 1}"></td>
      <td><input class="ckt" data-f="circuit" value="${esc(it.circuit)}" placeholder="—"></td>
      <td class="src" title="${esc(it.text)}">${esc(it.text) || "<i>no text</i>"}</td>
      <td><span class="by ${it.resolved_by.startsWith("model") ? "model" : it.resolved_by === "user" ? "user" : ""}">${it.resolved_by.replace("model-cache", "cache")}</span></td>
    </tr>`).join("");
  $("#items tbody").innerHTML = rows || `<tr><td colspan="7" class="empty">No markups found on this page.</td></tr>`;
  highlight(null);
}
function highlight(it) {
  const hot = new Set(it ? it.sources : []);
  viewers.review.ov.innerHTML = markupRects(hot);
  viewers.review.apply();
  if (it) {
    const [cx, cy] = sheetPx((it.bbox[0] + it.bbox[2]) / 2, (it.bbox[1] + it.bbox[3]) / 2);
    viewers.review.focus(cx, cy, 1.2);
  }
}
$("#items").addEventListener("mouseover", (e) => {
  const tr = e.target.closest("tr[data-i]"); if (tr && tr !== highlight.last) { highlight.last = tr; highlight(job.items[tr.dataset.i]); }
});
$("#items").addEventListener("change", async (e) => {
  const tr = e.target.closest("tr"), f = e.target.dataset.f;
  if (!tr || !f) return;
  const it = job.items[Number(tr.dataset.i)], b = it.bbox;
  it[f] = f === "count" ? Number(e.target.value) : e.target.value || null;
  it.resolved_by = "user";
  if (f === "action" && it.action === "remove" && !it.points) it.points = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
  if (f === "action" && it.action === "add_wire" && !it.points) it.points = [[b[0], b[1]], [b[2], b[3]]];
  if (f === "action" && it.action === "add_device" && !it.device_type) it.device_type = "duplex_receptacle";
  renderItems();
  await api(`${API}/api/jobs/${job.id}/items`, { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(job.items) }).catch((err) => toast(err.message));
});
$("#to-export").onclick = () => {
  reach("export"); renderExportPreview();
  $("#result-img").src = `${API}/api/jobs/${job.id}/result.svg?t=${Date.now()}`;
};

// ---------------------------------------------------------------- export
function renderExportPreview(stats) {
  const it = job.items, c = (a) => it.filter((x) => x.action === a).reduce((n, x) => n + (a === "add_device" ? (x.count || 1) : 1), 0);
  const s = stats || { devices: c("add_device"), wires: c("add_wire"), removed: c("remove"), notes: c("note"), kept_for_review: c("unresolved") };
  $("#stats").innerHTML = [[s.devices, "devices placed"], [s.wires, "circuits drawn"], [s.removed, stats ? "items to E-DEMO" : "removals"],
    [s.notes, "notes"], [s.kept_for_review, "left for review"]].map(([n, l]) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`).join("");
  $("#export-dwg").textContent = status.dwg ? "Download DWG" : "Download CAD file";
  $("#export-dxf").classList.toggle("hidden", !status.dwg);
  $("#export-note").textContent = status.dwg ? "DXF is there too if your software prefers it."
    : "You'll get a .dxf drawing. It opens directly in AutoCAD, BricsCAD, Revit and DraftSight (use Save As if you need .dwg).";
}
async function doExport(fmt, btn) {
  await busy(btn, "Building…", async () => {
    const r = await api(`${API}/api/jobs/${job.id}/export?fmt=${fmt}`);
    const stats = JSON.parse(r.headers.get("X-Redline-Stats") || "{}");
    const name = (r.headers.get("Content-Disposition") || "").match(/filename="?([^"]+)"?/)?.[1] || `redlined.${fmt}`;
    const url = URL.createObjectURL(await r.blob());
    Object.assign(document.createElement("a"), { href: url, download: name }).click();
    renderExportPreview(stats);
    $("#export-note").textContent = `Saved ${name}.`;
  });
}
$("#export-dwg").onclick = (e) => doExport("dwg", e.currentTarget);
$("#export-dxf").onclick = (e) => doExport("dxf", e.currentTarget);

loadStatus().catch((e) => toast(e.message));
go("upload");
