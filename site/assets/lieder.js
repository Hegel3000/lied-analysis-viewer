"use strict";
const by = id => document.getElementById(id);
const collectionId = location.pathname.split("/").pop();
const api = path => `/api/${encodeURIComponent(collectionId)}/${path}`;
const format = new Intl.NumberFormat("en");
const storeKey = `lieder-selection:${collectionId}`;
const viewKey = "lieder-view";
const selection = new Set(JSON.parse(sessionStorage.getItem(storeKey) || "[]"));
const form = by("search-form"), results = by("results");
const state = {page: 1, controller: null, applied: null};
let epubBusy = false, liedRequest, current = null, currentRecord = null, archiveInfo = null;

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
const songs = n => `${format.format(n)} ${n === 1 ? "song" : "songs"}`;
const factsLine = values => values.filter(Boolean).join(" · ");
const withDates = (name, dates) => name && dates ? `${name} (${dates})` : name || "";
// Paragraphs come as runs [[text, italic], …]; build them as nodes, never as HTML.
function runsInto(el, runs) {
  for (const [text, italic] of runs || []) el.append(italic ? node("i", text) : document.createTextNode(text));
  return el;
}

// ---------- Selection ----------
function saveSelection() {
  sessionStorage.setItem(storeKey, JSON.stringify([...selection]));
  by("selection-status").textContent = `${songs(selection.size)} selected`;
  by("clear-selection").disabled = !selection.size;
  by("open-epub").disabled = !selection.size;
  for (const box of document.querySelectorAll(".select-lied")) box.checked = selection.has(box.value);
  if (current) by("reader-select").checked = selection.has(current);
}
function selectBox(id, title) {
  const label = node("label", "", "result-select");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.className = "select-lied";
  box.value = id;
  box.checked = selection.has(id);
  box.setAttribute("aria-label", `Select for EPUB: ${title}`);
  box.addEventListener("change", () => {
    box.checked ? selection.add(id) : selection.delete(id);
    saveSelection();
  });
  label.append(box, document.createTextNode("Select"));
  return label;
}
by("clear-selection").addEventListener("click", () => {selection.clear(); saveSelection();});

// ---------- Search ----------
function render(row) {
  const el = node("article", "", "result g-result lied-result");
  const side = node("div", "", "result-details");
  side.append(node("div", factsLine([row.catalogue, row.year]) || "–", "result-date"), selectBox(row.id, row.title));
  const copy = node("div");
  const heading = node("h3");
  const titleButton = node("button", row.title || "(Untitled)", "title-link");
  titleButton.type = "button";
  titleButton.addEventListener("click", () => openLied(row.id));
  heading.append(titleButton);
  copy.append(node("p", withDates(row.composer, row.composer_dates), "byline"), heading);
  if (row.title_translation && row.title_translation !== row.title) copy.append(node("p", row.title_translation, "lied-incipit"));
  const plain = t => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const quoted = t => /^[„“”"‚‘»«]/.test(t) ? t : `„${t}“`;   // a line that opens with a quotation keeps its own marks
  if (row.incipit && !plain(row.incipit).startsWith(plain(row.title))) copy.append(node("p", quoted(row.incipit), "lied-incipit"));
  const facts = node("p", "", "reviewed");
  facts.append(node("span", "Poem: "), document.createTextNode(withDates(row.poet, row.poet_dates) || "unknown"));
  copy.append(facts);
  const commentaries = row.commentaries || [];
  const more = node("p", "", "reviewed");
  more.append(node("span", commentaries.length > 1 ? `Analyses (${commentaries.length}): ` : "Analysis: "),
    document.createTextNode(commentaries.map(c => factsLine([c.author, c.source])).join("; ")));
  copy.append(more);
  if (row.settings) {
    const also = node("p", "", "reviewed");
    also.append(node("span", "Poem also set: "), document.createTextNode(
      `${row.settings} other ${row.settings === 1 ? "setting" : "settings"}`));
    copy.append(also);
  }
  const button = node("button", "Read", "local-read");
  button.type = "button";
  button.setAttribute("aria-label", `Read: ${row.composer} – ${row.title}`);
  button.addEventListener("click", () => openLied(row.id));
  el.append(side, copy, button);
  return el;
}

function showArchiveStatus() {
  if (!archiveInfo) return;
  by("archive-status").textContent = factsLine([
    songs(archiveInfo.totalRecords),
    `${format.format(archiveInfo.composers)} ${archiveInfo.composers === 1 ? "composer" : "composers"}`,
    `${format.format(archiveInfo.poets)} ${archiveInfo.poets === 1 ? "poet" : "poets"}`]);
}

async function load(jump = false) {
  state.controller?.abort();
  const active = state.controller = new AbortController();
  const params = new URLSearchParams();
  for (const [key, value] of new FormData(form)) if (String(value).trim()) params.set(key, String(value).trim());
  params.set("sort", by("sort").value);
  params.set("page", state.page);
  params.set("limit", by("limit").value);
  by("count").textContent = "Searching …";
  results.setAttribute("aria-busy", "true");
  try {
    const response = await fetch(api(`lieder?${params}`), {signal: active.signal});
    if (!response.ok) throw new Error(response.status === 503
      ? "The song XML file was not found. Check its path in collections.json and reload."
      : "The song archive could not be read. Check the server log.");
    const data = await response.json();
    if (active !== state.controller) return;
    state.applied = params;
    state.page = data.page;
    const pages = Math.max(1, Math.ceil(data.total / data.limit));
    const first = data.total ? (data.page - 1) * data.limit + 1 : 0;
    by("count").textContent = data.total
      ? `${format.format(first)}–${format.format(Math.min(data.page * data.limit, data.total))} of ${
          format.format(data.total)} ${data.total === data.totalRecords ? "songs" : "results"}`
      : "No results.";
    results.replaceChildren(...data.rows.map(render));
    if (!data.total) results.append(node("p", "Try a more general term or remove a filter.", "message"));
    by("select-all").disabled = !data.total;
    by("select-all").textContent = data.total ? `Select all ${songs(data.total)}` : "Select all results";
    by("pages").hidden = pages < 2;
    by("prev").disabled = data.page <= 1;
    by("next").disabled = data.page >= pages;
    by("page").textContent = `Page ${format.format(data.page)} of ${format.format(pages)}`;
    if (jump) by("heading").scrollIntoView({block: "start"});
  } catch (err) {
    if (active !== state.controller || err.name === "AbortError") return;
    state.applied = null;
    by("count").textContent = "Archive not available";
    by("pages").hidden = true;
    const msg = node("p", err.message, "message");
    msg.setAttribute("role", "alert");
    results.replaceChildren(msg);
  } finally {
    if (active === state.controller) results.removeAttribute("aria-busy");
  }
}
form.addEventListener("submit", event => {event.preventDefault(); state.page = 1; load();});
form.addEventListener("reset", () => setTimeout(() => {state.page = 1; load();}, 0));
for (const id of ["sort", "limit"]) by(id).addEventListener("change", () => {state.page = 1; load();});
by("prev").addEventListener("click", () => {state.page--; load(true);});
by("next").addEventListener("click", () => {state.page++; load(true);});
by("select-all").addEventListener("click", async () => {
  if (!state.applied) return;
  const button = by("select-all");
  const params = new URLSearchParams(state.applied);
  params.set("selection", "all");
  button.disabled = true;
  try {
    const response = await fetch(api(`lieder?${params}`));
    if (!response.ok) throw new Error();
    const {ids} = await response.json();
    ids.forEach(id => selection.add(id));
    saveSelection();
  } catch {
    by("selection-status").textContent = "The results could not be selected. Please try again.";
  } finally {
    button.disabled = false;
  }
});

function searchFor(field, value) {
  form.reset();
  form.elements[field].value = value;
  by("lied-reader").close();
  setTimeout(() => {state.page = 1; load();}, 0);
}

// ---------- View toggles (poem / translation / analysis) ----------
const panes = ["original", "translation", "analysis"];
let view = {original: true, translation: true, analysis: true};
try { view = {...view, ...JSON.parse(localStorage.getItem(viewKey) || "{}")}; } catch { /* keep default */ }
if (!panes.some(p => view[p])) view.original = true;

function applyView() {
  const record = currentRecord;
  const has = {original: Boolean(record?.poem), translation: Boolean(record?.translation),
               analysis: Boolean(record?.commentaries?.some(c => c.analysis.length))};
  // A pane the record lacks counts as hidden; keep at least one available pane visible.
  const shown = p => view[p] && (!record || has[p]);
  for (const button of document.querySelectorAll(".view-toggle[data-pane]")) {
    const p = button.dataset.pane;
    button.setAttribute("aria-pressed", String(shown(p)));
    button.disabled = Boolean(record) && !has[p];
    const othersOn = panes.some(o => o !== p && shown(o));
    if (shown(p) && !othersOn) button.disabled = true;   // the last visible pane cannot be switched off
  }
  const body = by("lied-body");
  for (const p of panes) body.classList.toggle(`show-${p}`, shown(p));
  body.classList.toggle("show-poem", shown("original") || shown("translation"));
  if (record) renderPoem(record, shown("original"), shown("translation"));
}
for (const button of document.querySelectorAll(".view-toggle[data-pane]")) {
  button.addEventListener("click", () => {
    const p = button.dataset.pane;
    view[p] = button.getAttribute("aria-pressed") !== "true";
    try { localStorage.setItem(viewKey, JSON.stringify(view)); } catch { /* not stored */ }
    applyView();
  });
}

// ---------- Reader ----------
const stanzasOf = text => (text || "").replace(/^\n+|\n+$/g, "").split(/\n\s*\n/).map(s => s.split("\n"));
function verseLine(text, cls) {
  const indent = /^[  ]{2,}/.test(text);
  const line = node("span", text.replace(/^[  ]+/, "") || " ", cls + (indent ? " indent" : ""));
  return line;
}
function stanzaBlock(stanzas, cls, lang) {
  const box = node("div", "", `poem-block ${cls}`);
  if (lang) box.lang = lang;
  for (const stanza of stanzas) {
    const p = node("p", "", "stanza");
    stanza.forEach(line => p.append(verseLine(line, "verse")));
    box.append(p);
  }
  return box;
}
const langCode = name => ({german: "de", english: "en", french: "fr", italian: "it", russian: "ru", spanish: "es"})[
  (name || "").toLowerCase()] || "";

function renderPoem(r, showOriginal, showTranslation) {
  const box = by("poem-columns");
  box.replaceChildren();
  const original = stanzasOf(r.poem), translation = stanzasOf(r.translation);
  const both = showOriginal && showTranslation && r.poem && r.translation;
  box.className = "poem-columns" + (both ? " parallel" : "");
  const label = (text, cls) => node("p", text, `poem-label ${cls}`);
  const aligned = both && original.length === translation.length &&
    original.every((s, i) => s.length === translation[i].length);
  if (aligned) {
    // One grid row per verse line, original | translation; on a phone the rows stack,
    // so each line is followed by its translation.
    const grid = node("div", "", "poem-grid");
    grid.append(label(r.poem_lang || "Original", "original"), label(r.translation_lang || "Translation", "translation"));
    original.forEach((stanza, si) => stanza.forEach((line, li) => {
      const end = li === stanza.length - 1 && si < original.length - 1 ? " stanza-end" : "";
      const a = verseLine(line, "verse original" + end), b = verseLine(translation[si][li], "verse translation" + end);
      a.lang = langCode(r.poem_lang);
      b.lang = langCode(r.translation_lang);
      grid.append(a, b);
    }));
    box.append(grid);
    return;
  }
  if (showOriginal && r.poem) {
    const col = node("div", "", "poem-col");
    if (both) col.append(label(r.poem_lang || "Original", "original"));
    col.append(stanzaBlock(original, "original", langCode(r.poem_lang)));
    box.append(col);
  }
  if (showTranslation && r.translation) {
    const col = node("div", "", "poem-col");
    col.append(label(r.translation_lang || "Translation", "translation"));
    col.append(stanzaBlock(translation, "translation", langCode(r.translation_lang)));
    box.append(col);
  }
}

function linkButton(text, title, action) {
  const b = node("button", text, "link-button");
  b.type = "button";
  b.title = title;
  b.addEventListener("click", action);
  return b;
}
const commentatorKey = "lieder-commentator";
// A picker label: the commentator, plus the source where one commentator wrote several of them
function commentaryLabel(c, all) {
  const same = all.filter(o => o.author === c.author).length > 1;
  return (c.author || "Commentary") + (same ? ` · ${c.source_line}` : "");
}
async function openLied(id) {
  liedRequest?.abort();
  const active = liedRequest = new AbortController();
  const dialog = by("lied-reader");
  current = id;
  currentRecord = null;
  for (const key of ["lied-composer", "lied-title", "lied-subtitle", "lied-facts", "lied-poet", "lied-translator",
                     "settings-list", "commentaries", "poem-columns"]) by(key).replaceChildren();
  by("lied-settings").hidden = true;
  by("lied-status").textContent = "Loading the song …";
  by("reader-select").checked = selection.has(id);
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  try {
    const response = await fetch(api(`lied?id=${encodeURIComponent(id)}`), {signal: active.signal});
    if (!response.ok) throw new Error(response.status === 404
      ? "This song is no longer in the archive. Please search again."
      : "The song could not be read. Check the server log.");
    const r = await response.json();
    if (active !== liedRequest) return;
    currentRecord = r;
    current = r.id;                          // an old id of a merged record opens the song
    by("reader-select").checked = selection.has(current);
    by("lied-status").textContent = "";
    by("lied-composer").append(linkButton(r.composer, `All songs by ${r.composer}`, () => searchFor("composer", r.composer)));
    if (r.composer_dates) by("lied-composer").append(document.createTextNode(` (${r.composer_dates})`));
    by("lied-title").textContent = r.title || "(Untitled)";
    by("lied-title").lang = langCode(r.poem_lang);
    by("lied-subtitle").textContent = r.title_translation && r.title_translation !== r.title ? r.title_translation : "";
    runsInto(by("lied-facts"), r.composition_note);
    if (r.poet) {
      by("lied-poet").append(linkButton(r.poet, `All songs on poems by ${r.poet}`, () => searchFor("poet", r.poet)));
      if (r.poet_dates) by("lied-poet").append(document.createTextNode(` (${r.poet_dates})`));
    }
    by("lied-translator").textContent = r.translation && r.translator ? `Translation: ${r.translator}` : "";
    // Other settings of the same poem: by other composers, or Schubert's own earlier or later settings
    for (const o of r.settings || []) {
      const item = node("li");
      item.append(linkButton(o.composer, `Open ${o.composer} – ${o.title}`, () => openLied(o.id)),
        node("span", " · " + factsLine([o.title, o.catalogue, o.setting, o.year]), "muted"));
      by("settings-list").append(item);
    }
    by("lied-settings").hidden = !(r.settings || []).length;
    // One block per commentary: a song discussed in several booklets or by several commentators.
    // With several, buttons above them pick the one shown (the last commentator chosen is preferred).
    const several = r.commentaries.length > 1;
    by("analysis-title").textContent = several ? `Commentaries (${r.commentaries.length})` : "Commentary";
    const blocks = [];
    const picker = node("div", "", "view-toggles commentary-picker");
    picker.setAttribute("role", "group");
    picker.setAttribute("aria-label", "Show the commentary");
    const show = (index, remember) => {
      blocks.forEach((b, i) => { b.hidden = i !== index; });
      [...picker.children].forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)));
      if (remember) try { localStorage.setItem(commentatorKey, r.commentaries[index].author); } catch { /* not stored */ }
    };
    if (several) {
      r.commentaries.forEach((c, i) => {
        const b = node("button", commentaryLabel(c, r.commentaries), "view-toggle");
        b.type = "button";
        b.title = c.source_line;
        b.addEventListener("click", () => show(i, true));
        picker.append(b);
      });
      by("commentaries").append(picker);
    }
    for (const c of r.commentaries) {
      const block = node("section", "", "commentary");
      blocks.push(block);
      const byline = node("p", "", "byline");
      if (c.author) byline.append(document.createTextNode("by "),
        linkButton(c.author, `All analyses by ${c.author}`, () => searchFor("analysis_author", c.author)));
      block.append(byline);
      if (several) block.append(node("p", c.source_line, "commentary-source"));
      const text = node("div", "", "interp-text");
      text.lang = langCode(c.lang);
      text.append(...c.analysis.map(p => runsInto(node("p"), p)));
      block.append(text, node("p", "Source: " + factsLine([c.source_line, c.performers]), "poem-source"));
      by("commentaries").append(block);
    }
    if (several) {
      let preferred = "";
      try { preferred = localStorage.getItem(commentatorKey) || ""; } catch { /* none */ }
      show(Math.max(0, r.commentaries.findIndex(c => c.author === preferred)), false);
    }
    applyView();
  } catch (err) {
    if (active !== liedRequest || err.name === "AbortError") return;
    by("lied-status").textContent = err.message;
  }
}
by("reader-select").addEventListener("change", () => {
  if (!current) return;
  by("reader-select").checked ? selection.add(current) : selection.delete(current);
  saveSelection();
});
by("close-lied").addEventListener("click", () => by("lied-reader").close());
by("lied-reader").addEventListener("close", () => {liedRequest?.abort(); current = null; currentRecord = null;});

// ---------- EPUB ----------
const epubDialog = by("epub-export");
function clearDownload() {
  by("download-epub").hidden = true;
  by("download-epub").removeAttribute("href");
}
by("open-epub").addEventListener("click", () => {
  if (!selection.size) return;
  clearDownload();
  by("epub-status").textContent = "";
  by("epub-scope").textContent = `${songs(selection.size)} selected, one chapter each with poem, translation and commentary.`;
  epubDialog.showModal();
  by("epub-filename").select();
});
by("close-epub").addEventListener("click", () => epubDialog.close());
epubDialog.addEventListener("cancel", event => {if (epubBusy) event.preventDefault();});
epubDialog.addEventListener("close", clearDownload);
by("epub-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (epubBusy) return;
  const filename = by("epub-filename").value.trim(), status = by("epub-status");
  if (!filename) {status.textContent = "Enter a file name."; return;}
  clearDownload();
  epubBusy = true;
  const controls = ["epub-filename", "epub-order", "build-epub", "close-epub"];
  controls.forEach(id => by(id).disabled = true);
  status.textContent = "Building the EPUB …";
  try {
    const response = await fetch(api("lieder-epub"), {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Content-Viewer": "lieder-epub"},
      body: JSON.stringify({filename, ids: [...selection], sort: by("epub-order").value})
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new Error(error?.error || "The EPUB could not be built. Check the server log.");
    }
    const {url} = await response.json();
    by("download-epub").href = url;
    by("download-epub").hidden = false;
    status.textContent = "The EPUB is ready.";
    by("download-epub").focus();
  } catch (err) {
    status.textContent = err.message;
  } finally {
    epubBusy = false;
    controls.forEach(id => by(id).disabled = false);
  }
});
by("download-epub").addEventListener("click", () => setTimeout(() => {
  clearDownload();
  by("epub-status").textContent = "Download started. Build the EPUB again for another download.";
}, 0));

// ---------- Start ----------
const composerChoices = new Map();   // suggestion shown -> composer name ("" for a heading)
const MAIN_COMPOSERS = "— Main composers —", OTHER_COMPOSERS = "— Other composers —";
document.querySelector('input[name="composer"]').addEventListener("input", event => {
  const name = composerChoices.get(event.target.value);
  if (name !== undefined) event.target.value = name;
});
async function loadFacets() {
  try {
    const response = await fetch(api("lieder-facets"));
    if (!response.ok) return;
    archiveInfo = await response.json();
    showArchiveStatus();
    for (const key of ["poet", "analysis_author"]) by(`list-${key}`).replaceChildren(...archiveInfo[key].map(v => new Option(v)));
    // Composer suggestions name the number of songs, "Franz Schubert (756)"; picking one leaves the name only.
    // Composers with more than 10 songs come first, each group by surname (the order the server sends).
    // A datalist has no group labels, so the headings are options that empty the field when picked.
    const songs = archiveInfo.composerSongs || {};
    const main = archiveInfo.composer.filter(v => (songs[v] || 0) > 10);
    const others = archiveInfo.composer.filter(v => (songs[v] || 0) <= 10);
    composerChoices.clear();
    const choice = v => {
      const shown = songs[v] ? `${v} (${format.format(songs[v])})` : v;
      composerChoices.set(shown, v);
      return new Option(shown);
    };
    const heading = text => {
      composerChoices.set(text, "");
      return new Option(text);
    };
    by("list-composer").replaceChildren(
      ...(main.length && others.length ? [heading(MAIN_COMPOSERS)] : []), ...main.map(choice),
      ...(main.length && others.length ? [heading(OTHER_COMPOSERS)] : []), ...others.map(choice));
    by("list-source").replaceChildren(new Option("All", ""), ...archiveInfo.source.map(v => new Option(v, v)));
  } catch { /* suggestions are optional */ }
}
applyView();
saveSelection();
load();
loadFacets();
