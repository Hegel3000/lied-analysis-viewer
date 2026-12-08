"use strict";
// The website's stand-in for the viewer's server. The archive is decrypted in this browser after the
// password is typed; lieder.js then calls the same /api/ addresses as the local server, and this file
// answers them from memory, with the same rules as search_query.py and lied_archive.py.
(() => {
  const realFetch = window.fetch.bind(window);
  const MAGIC = "LIEDENC1";            // file header written by build/build_site.py
  const HEADER = 40;                   // magic (8) + PBKDF2 rounds (4) + salt (16) + nonce (12)

  let archive = null;
  let unlocked;
  const ready = new Promise(resolve => { unlocked = resolve; });

  // ---------- Password and decryption ----------
  class PasswordError extends Error {}

  async function decrypt(password) {
    if (!crypto.subtle) throw new Error("This browser cannot open the archive here. Use the https:// address.");
    const bytes = new Uint8Array(await (await realFetch("data/lied.enc")).arrayBuffer());
    if (bytes.length <= HEADER || new TextDecoder().decode(bytes.subarray(0, 8)) !== MAGIC) {
      throw new Error("The archive file could not be read.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rounds = view.getUint32(8);
    const salt = bytes.subarray(12, 28), iv = bytes.subarray(28, 40), body = bytes.subarray(HEADER);
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password.normalize("NFC")),
      "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey({name: "PBKDF2", salt, iterations: rounds, hash: "SHA-256"},
      material, {name: "AES-GCM", length: 256}, false, ["decrypt"]);
    let plain;
    try {
      plain = await crypto.subtle.decrypt({name: "AES-GCM", iv}, key, body);
    } catch {
      throw new PasswordError("That password does not open the archive.");
    }
    const text = await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    return JSON.parse(text);
  }

  const gate = document.getElementById("gate"), gateForm = document.getElementById("gate-form");
  const gatePassword = document.getElementById("gate-password"), gateMessage = document.getElementById("gate-message");
  const gateOpen = document.getElementById("gate-open");
  gate.addEventListener("cancel", event => event.preventDefault());   // the password window stays until it is used
  gateForm.addEventListener("submit", async event => {
    event.preventDefault();
    const password = gatePassword.value;
    if (!password) return;
    gateOpen.disabled = true;
    gateMessage.textContent = "Opening …";
    try {
      archive = await decrypt(password);
    } catch (err) {
      gateMessage.textContent = err.message;
      gatePassword.select();
      return;
    } finally {
      gateOpen.disabled = false;
    }
    gatePassword.value = "";
    gateMessage.textContent = "";
    gate.close();
    unlocked();
  });
  gate.showModal();
  gatePassword.focus();

  // ---------- Text rules (search_query.py, lied_archive.py) ----------
  const fold = text => (text || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss").split(/\s+/).filter(Boolean).join(" ");
  const QUOTES = "\"“”„‟«»";
  const TERM = new RegExp(`([+\\-]?)(?:[${QUOTES}]([^${QUOTES}]*)[${QUOTES}]?|([^\\s${QUOTES}]+))`, "g");

  class Query {
    constructor(text) {
      this.required = [];
      this.excluded = [];
      for (const m of String(text || "").slice(0, 2000).matchAll(TERM)) {
        const sign = m[1], phrase = m[2] || "", word = m[3] || "";
        if (word === "+" || word === "-") continue;
        const term = fold((phrase || !word) ? phrase : word);
        if (!term) continue;
        const target = sign === "-" ? this.excluded : this.required;
        if (!target.includes(term)) target.push(term);
      }
    }
    get active() { return this.required.length > 0 || this.excluded.length > 0; }
    matches(text) {
      return this.required.every(t => text.includes(t)) && !this.excluded.some(t => text.includes(t));
    }
  }

  const sortKey = value => fold((value || "").replace(/^[»«„“‘"'([]+/, ""));
  const nameKey = value => {
    const name = (value || "").replace(/\s*[(‘].*$/, "").trim();
    const words = name.split(/\s+/).filter(Boolean);
    return words.length > 1 ? fold(`${words[words.length - 1]} ${name}`) : sortKey(value);
  };
  const catalogueKey = value => {
    const m = /^\s*([A-Za-z]*)\s*(\d+)(.*)$/.exec(value || "");
    return m ? [m[1].toLowerCase(), Number(m[2]), m[3]] : [(value || "").toLowerCase(), 1e9, ""];
  };
  const yearOf = value => (/^\s*[+-]?\d+\s*$/.test(value ?? "") ? parseInt(value, 10) : null);
  const cmpKey = (a, b) => {
    if (Array.isArray(a)) {
      for (let i = 0; i < a.length; i++) {
        const c = cmpKey(a[i], b[i]);
        if (c) return c;
      }
      return 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

  // ---------- Search, sorting, paging ----------
  const FILTERS = {composer: ["composer"], poet: ["poet"], title: ["title", "title_translation"],
    analysis_author: ["analysis_author"], catalogue: ["catalogue"]};
  const SORTS = ["relevance", "composer", "catalogue", "title", "poet", "year", "analysis_author"];

  function sortHits(hits, sort, direction) {
    if (!SORTS.includes(sort) || sort === "relevance") sort = "composer";
    const sign = direction === "desc" ? -1 : 1;
    const by = (keyOf) => hits.sort((a, b) => sign * cmpKey(keyOf(a), keyOf(b)));
    const s = rec => rec.summary;
    if (sort === "year") {
      by(rec => [s(rec).year ?? 0, catalogueKey(s(rec).catalogue)]);
      hits.sort((a, b) => Number(s(a).year == null) - Number(s(b).year == null));   // undated last
    } else if (sort === "composer" || sort === "catalogue") {
      by(rec => [nameKey(s(rec).composer), catalogueKey(s(rec).catalogue), rec.seq]);
    } else {
      const key = sort === "poet" || sort === "analysis_author" ? nameKey : sortKey;
      by(rec => [key(s(rec)[sort]), nameKey(s(rec).composer), catalogueKey(s(rec).catalogue)]);
    }
  }

  function search(args) {
    const query = new Query(args.get("q") || "");
    const tokens = query.required;
    const filters = Object.keys(FILTERS).map(f => [FILTERS[f], fold(args.get(f) || "")]).filter(([, v]) => v);
    const exactSource = fold(args.get("source") || "");
    const start = yearOf(args.get("from")), end = yearOf(args.get("to"));
    const hits = [];
    for (const rid of archive.order) {
      const rec = archive.records[rid];
      if (query.active && !query.matches(rec.full)) continue;
      if (filters.some(([fields, value]) => !fields.some(f => rec.fold[f].includes(value)))) continue;
      if (exactSource && !rec.sources.includes(exactSource)) continue;
      const year = rec.summary.year;
      if ((start || end) && year == null) continue;
      if ((start && year < start) || (end && year > end)) continue;
      hits.push(rec);
    }
    const [sort, direction = ""] = (args.get("sort") || "relevance:desc").split(":");
    if (sort === "relevance") {
      sortHits(hits, "composer", "asc");
      if (tokens.length) {   // stable: title matches first, then names, then full-text matches
        const rank = rec => {
          const f = rec.fold;
          if (tokens.every(t => `${f.title} ${f.title_translation}`.includes(t))) return 0;
          const names = [f.composer, f.poet, f.analysis_author, f.catalogue].join(" ");
          return tokens.every(t => names.includes(t)) ? 1 : 2;
        };
        const ranks = new Map(hits.map(rec => [rec, rank(rec)]));
        hits.sort((a, b) => ranks.get(a) - ranks.get(b));
      }
    } else {
      sortHits(hits, sort, direction);
    }
    return hits;
  }

  function pageOf(items, args) {
    const size = Math.min(100, Math.max(10, Number.parseInt(args.get("limit") ?? "25", 10) || 25));
    const last = Math.max(1, Math.ceil(items.length / size));
    const page = Math.min(Math.max(1, Number.parseInt(args.get("page") ?? "1", 10) || 1), last);
    return {items: items.slice((page - 1) * size, page * size), page, limit: size};
  }

  // ---------- The /api/ addresses the viewer uses ----------
  function json(body, status = 200) {
    return new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}});
  }

  function answer(route, args) {
    if (route === "lieder") {
      const hits = search(args);
      if (args.get("selection") === "all") return json({ids: hits.map(rec => rec.summary.id)});
      const {items, page, limit} = pageOf(hits, args);
      return json({rows: items.map(rec => rec.summary), total: hits.length, page, limit,
        totalRecords: archive.order.length, title: "Lied analysis"});
    }
    if (route === "lied") {
      const id = args.get("id") || "";
      const rid = has(archive.details, id) ? id : (has(archive.aliases, id) ? archive.aliases[id] : "");
      return has(archive.details, rid) ? json(archive.details[rid]) : json({error: "Not found"}, 404);
    }
    if (route === "lieder-facets") return json(archive.facets);
    return json({error: "Choosing songs for an EPUB is not available on the website."}, 501);
  }

  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    const match = /^\/api\/[^/]*\/([a-z-]+)$/.exec(url.pathname);
    if (!match) return realFetch(input, init);
    await ready;
    if (init.signal?.aborted) throw new DOMException("The request was aborted.", "AbortError");
    return answer(match[1], url.searchParams);
  };
})();
