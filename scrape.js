#!/usr/bin/env node
/**
 * USPTO dead-mark scraper.
 *
 *   1. Search tmsearch for a wordmark with the Dead filter
 *   2. Page through every hit, collect serial numbers
 *   3. Load the TSDR document viewer for each case and read its DocsList
 *   4. Find the "Application" document, fetch page 1, parse the form table
 *
 * Usage:
 *   npm i axios cheerio
 *   node scrape.js --keyword "dojo" --out results.json
 *   node scrape.js --keyword "dojo" --out results.json --resume
 */

const fs = require("fs");
const axios = require("axios");
const cheerio = require("cheerio");

const SEARCH_URL = "https://tmsearch.uspto.gov/prod-stage-v1-0-0/tmsearch";
const VIEWER_URL = (sn) =>
  `https://tsdr.uspto.gov/documentviewer?caseId=sn${sn}`;
const PAGE_URL = (caseId, docId, page = 1) =>
  `https://tsdrsec.uspto.gov/ts/cd/casedoc/${caseId}/${docId}/${page}` +
  `/webcontent?scale=1`;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";

// ---------------------------------------------------------------------------
// args / helpers
// ---------------------------------------------------------------------------

function parseArgs() {
  const a = process.argv.slice(2);
  const get = (flag, def) => {
    const i = a.indexOf(flag);
    return i === -1 ? def : a[i + 1];
  };
  return {
    keyword: get("--keyword"),
    out: get("--out", "results.json"),
    max: Number(get("--max", Infinity)),
    pageSize: Number(get("--page-size", 50)),
    concurrency: Number(get("--concurrency", 2)),
    delayMs: Number(get("--delay", 1500)),
    resume: a.includes("--resume"),
    debug: a.includes("--debug"),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms + Math.floor(Math.random() * ms * 0.6);
const log = (...m) =>
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...m);

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn()
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

const gate = {
  until: 0,
  async wait() {
    while (Date.now() < gate.until) {
      await sleep(Math.min(gate.until - Date.now(), 1000));
    }
  },
  pause(ms) {
    gate.until = Math.max(gate.until, Date.now() + ms);
  },
};

async function request(config, { retries = 3, label = "", retryOn } = {}) {
  let wait = 2000;
  let rateLimitHits = 0;
  const shouldRetry = retryOn || ((s) => !s || s === 503 || s >= 500);

  for (let attempt = 0; ; attempt++) {
    await gate.wait();
    try {
      return await axios({ timeout: 30000, ...config });
    } catch (err) {
      const status = err.response?.status;

      if (status === 429) {
        const ra = Number(err.response?.headers?.["retry-after"]);
        const cool =
          Number.isFinite(ra) && ra > 0
            ? ra * 1000
            : Math.min(15000 * 2 ** rateLimitHits, 300000);
        rateLimitHits++;
        gate.pause(cool);
        log(`  429 ${label} — all workers pausing ${Math.round(cool / 1000)}s`);
        if (rateLimitHits > 8) throw err;
        continue;
      }

      if (!shouldRetry(status) || attempt >= retries) throw err;
      log(`  retry ${label} (${status || err.code}) in ${wait}ms`);
      await sleep(wait);
      wait = Math.min(wait * 2, 30000);
    }
  }
}

// async function request(config, { retries = 3, label = "", retryOn } = {}) {
//   let wait = 2000;
//   const shouldRetry =
//     retryOn ||
//     ((status) => !status || status === 429 || status === 503 || status >= 500);
//   for (let attempt = 0; ; attempt++) {
//     try {
//       return await axios({ timeout: 30000, ...config });
//     } catch (err) {
//       const status = err.response?.status;
//       if (!shouldRetry(status) || attempt >= retries) throw err;
//       log(`  retry ${label} (${status || err.code}) in ${wait}ms`);
//       await sleep(wait);
//       wait = Math.min(wait * 2, 30000);
//     }
//   }
// }

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

function searchPayload(keyword, from, size) {
  return {
    query: {
      bool: {
        must: [
          {
            bool: {
              should: [
                { match_phrase: { WM: { query: keyword, boost: 5 } } },
                { match: { WM: { query: keyword, boost: 2 } } },
                { match_phrase: { PM: { query: keyword, boost: 2 } } },
              ],
            },
          },
        ],
        filter: [{ term: { LD: "false" } }], // dead
      },
    },
    size,
    from,
    track_total_hits: true,
    sort: [{ _score: "desc" }, { id: "asc" }],
    _source: ["id", "wordmark", "ownerName", "filedDate", "alive"],
  };
}

const readTotal = (data) => {
  const t = data?.hits?.total;
  return (typeof t === "object" ? t?.value : t) ?? data?.total ?? "?";
};

async function collectSerials({ keyword, pageSize, max, delayMs, debug }) {
  const serials = [];
  const seen = new Set();
  let from = 0;
  let total = null;
  let dupes = 0;

  while (serials.length < max) {
    const res = await request(
      {
        method: "post",
        url: SEARCH_URL,
        data: searchPayload(keyword, from, pageSize),
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/json",
          origin: "https://tmsearch.uspto.gov",
          referer: "https://tmsearch.uspto.gov/search/search-results",
          "user-agent": UA,
        },
      },
      { label: `search from=${from}` },
    );

    if (total === null) {
      total = readTotal(res.data);
      log(`Total dead hits for "${keyword}": ${total}`);
      if (debug) console.dir(res.data?.hits, { depth: 1 });
    }

    const hits = res.data?.hits?.hits || [];
    let added = 0;
    for (const h of hits) {
      const sn = h.id || h._id || h._source?.id;
      if (!sn) continue;
      if (seen.has(String(sn))) {
        dupes++;
        continue;
      }
      seen.add(String(sn));
      serials.push(String(sn));
      added++;
    }

    log(
      `  from=${from} -> ${hits.length} hits, +${added} new ` +
        `(${serials.length} serials)`,
    );
    if (hits.length < pageSize) break;
    from += pageSize;
    await sleep(jitter(delayMs));
  }

  if (dupes) log(`  ${dupes} duplicate hits skipped`);
  return serials.slice(0, max);
}

// ---------------------------------------------------------------------------
// document list — read DocsList out of the viewer page
// ---------------------------------------------------------------------------

/** Extract a balanced {...} literal starting at the first { after `marker`. */
function extractObjectLiteral(src, marker) {
  const start = src.indexOf(marker);
  if (start === -1) return null;
  const open = src.indexOf("{", start);
  if (open === -1) return null;

  let depth = 0;
  let inStr = false;
  let quote = "";
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  return null;
}

async function fetchDocsList(serial) {
  const res = await request(
    {
      method: "get",
      url: VIEWER_URL(serial),
      responseType: "text",
      headers: {
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        Referer: "https://tsdr.uspto.gov/",
        "User-Agent": UA,
      },
    },
    { label: `${serial}/viewer` },
  );

  const html = String(res.data || "");
  const literal = extractObjectLiteral(html, "DocsList");
  if (!literal) throw new Error("DocsList not found in viewer page");

  let parsed;
  try {
    parsed = JSON.parse(literal);
  } catch {
    throw new Error("DocsList present but not valid JSON");
  }

  // Some pages carry a bearer token for the content host; send it if present.
  const tokenMatch = html.match(/id="authToken"\s+value="([^"]+)"/);

  return {
    caseId: parsed.caseId || `sn${serial}`,
    docs: parsed.caseDocs || [],
    authToken: tokenMatch ? tokenMatch[1] : null,
  };
}

/** Pick the Application document, preferring an exact description match. */
function pickApplicationDoc(docs) {
  const exact = docs.find(
    (d) => (d.description || "").trim().toLowerCase() === "application",
  );
  if (exact) return exact;
  return (
    docs.find((d) => {
      const desc = (d.description || "").toLowerCase();
      return desc.includes("application") && !desc.includes("abandon");
    }) || null
  );
}

const isParseable = (doc) =>
  (doc.mediaTypeList || []).some((t) => /xml|html/i.test(t || ""));

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

const SECTION_HEADERS = [
  "MARK INFORMATION",
  "APPLICANT INFORMATION",
  "LEGAL ENTITY INFORMATION",
  "ATTORNEY INFORMATION",
  "CORRESPONDENCE INFORMATION",
  "GOODS AND/OR SERVICES AND BASIS INFORMATION",
  "ADDITIONAL STATEMENTS",
  "SIGNATURE INFORMATION",
  "FEE INFORMATION",
];

const clean = (t) =>
  (t || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim() || null;

function normLabel(raw) {
  let s = clean(raw) || "";
  s = s.replace(/\(Required[^)]*\)/gi, "").replace(/^\*+/, "");
  return s.replace(/\s+/g, " ").trim().toUpperCase();
}

function parseApplicationDoc(html) {
  const $ = cheerio.load(html);
  const sections = {};
  let current = "_TOP";

  $("tr").each((_, tr) => {
    const cells = $(tr).children("td, th");
    const texts = cells.map((_, c) => clean($(c).text())).get();
    const nonEmpty = texts.filter(Boolean);

    if (nonEmpty.length === 1) {
      const maybe = nonEmpty[0].toUpperCase();
      if (SECTION_HEADERS.includes(maybe)) {
        current = maybe;
        sections[current] = sections[current] || {};
        return;
      }
    }

    if (texts.length >= 2 && texts[0]) {
      const label = normLabel(texts[0]);
      const value = clean(texts.slice(1).filter(Boolean).join(" "));
      if (!label) return;
      sections[current] = sections[current] || {};
      if (sections[current][label] == null) sections[current][label] = value;
    }
  });

  return sections;
}

const field = (sections, section, label) =>
  sections[section]?.[label] ?? sections._TOP?.[label] ?? null;

/** For labels unique document-wide (SERIAL NUMBER, REGISTER). */
function findAnywhere(sections, label) {
  for (const s of Object.values(sections)) {
    if (s && s[label] != null) return s[label];
  }
  return null;
}

function shapeRecord(serial, sections, html) {
  const MARK = "MARK INFORMATION";
  const APP = "APPLICANT INFORMATION";
  const ENT = "LEGAL ENTITY INFORMATION";
  const GOODS = "GOODS AND/OR SERVICES AND BASIS INFORMATION";
  const INFO = "APPLICANT INFORMATION";

  const filingDate = (String(html).match(
    /Filing Date:\s*<\/b>\s*<b>\s*([^<]+?)\s*<\/b>/i,
  ) || [])[1];

  return {
    serialNumber: findAnywhere(sections, "SERIAL NUMBER") || serial,
    filingDate: filingDate || null,
    register: findAnywhere(sections, "REGISTER"),
    markInformation: {
      mark: field(sections, MARK, "MARK"),
      standardCharacters: field(sections, MARK, "STANDARD CHARACTERS"),
      usptoGeneratedImage: field(sections, MARK, "USPTO-GENERATED IMAGE"),
      literalElement: field(sections, MARK, "LITERAL ELEMENT"),
      markStatement: field(sections, MARK, "MARK STATEMENT"),
    },
    applicantInformation: {
      ownerOfMark: field(sections, APP, "OWNER OF MARK"),
      internalAddress: field(sections, APP, "INTERNAL ADDRESS"),
      mailingAddress: field(sections, APP, "MAILING ADDRESS"),
      city: field(sections, APP, "CITY"),
      state: field(sections, APP, "STATE"),
      phone: field(sections, APP, "PHONE"),
      country: field(
        sections,
        APP,
        "COUNTRY/REGION/JURISDICTION/U.S. TERRITORY",
      ),
      zip: field(sections, APP, "ZIP/POSTAL CODE"),
    },
    legalEntity: {
      type: field(sections, ENT, "TYPE"),
      jurisdiction: field(
        sections,
        ENT,
        "STATE/COUNTRY/REGION/JURISDICTION/U.S. TERRITORY OF INCORPORATION",
      ),
    },
    info: {
      name: field(sections, INFO, "NAME"),
      email: field(sections, INFO, "PRIMARY EMAIL ADDRESS FOR CORRESPONDENCE"),
    },
    goodsAndServices: {
      internationalClass: field(sections, GOODS, "INTERNATIONAL CLASS"),
      identification: field(sections, GOODS, "IDENTIFICATION"),
      filingBasis: field(sections, GOODS, "FILING BASIS"),
      firstUseAnywhere: field(sections, GOODS, "FIRST USE ANYWHERE DATE"),
      firstUseInCommerce: field(sections, GOODS, "FIRST USE IN COMMERCE DATE"),
    },
    sourceUrl: VIEWER_URL(serial),
    scrapedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------

async function fetchApplication(serial) {
  const { caseId, docs, authToken } = await fetchDocsList(serial);
  const doc = pickApplicationDoc(docs);

  if (!doc) {
    return {
      serialNumber: serial,
      status: "no_application_document",
      availableDocuments: docs.map((d) => d.description),
      sourceUrl: VIEWER_URL(serial),
    };
  }

  if (!isParseable(doc)) {
    // Pre-electronic filings: the application is a scanned image, not a form.
    return {
      serialNumber: serial,
      status: "scanned_image_only",
      docId: doc.docId,
      mediaTypes: doc.mediaTypeList,
      sourceUrl: VIEWER_URL(serial),
    };
  }

  const headers = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    Referer: VIEWER_URL(serial),
    "User-Agent": UA,
  };
  if (authToken) headers.Authorization = authToken;

  const res = await request(
    {
      method: "get",
      url: PAGE_URL(caseId, doc.docId, 1),
      responseType: "text",
      headers,
    },
    { label: `${serial}/${doc.docId}` },
  );

  const html = String(res.data || "");
  if (html.length < 500) throw new Error("empty document page");

  const rec = shapeRecord(serial, parseApplicationDoc(html), html);
  rec.status = "ok";
  rec.docId = doc.docId;
  return rec;
}

// ---------------------------------------------------------------------------

function loadCheckpoint(file) {
  const done = new Set();
  const records = [];
  if (!fs.existsSync(file)) return { done, records };
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      records.push(rec);
      if (rec.serialNumber) done.add(String(rec.serialNumber));
    } catch {}
  }
  return { done, records };
}

async function main() {
  const args = parseArgs();
  if (!args.keyword) {
    console.error("--keyword is required");
    process.exit(1);
  }

  const ckptPath = args.out + ".jsonl";
  const { done, records } = args.resume
    ? loadCheckpoint(ckptPath)
    : { done: new Set(), records: [] };
  if (done.size) log(`Resuming — ${done.size} already done`);

  const serials = await collectSerials(args);
  log(`${serials.length} serial numbers collected`);

  const todo = serials.filter((s) => !done.has(s));
  const ckpt = fs.createWriteStream(ckptPath, { flags: "a" });
  const limit = createLimiter(args.concurrency);
  let n = 0;
  const failures = [];

  await Promise.all(
    todo.map((serial) =>
      limit(async () => {
        await sleep(jitter(args.delayMs));
        try {
          const rec = await fetchApplication(serial);
          records.push(rec);
          ckpt.write(JSON.stringify(rec) + "\n");
          log(
            `  [${++n}/${todo.length}] ${serial} ${rec.status} ` +
              `${rec.markInformation?.literalElement || ""}`,
          );
        } catch (err) {
          failures.push({ serial, error: err.message });
          log(`  [${++n}/${todo.length}] ${serial} FAILED: ${err.message}`);
        }
      }),
    ),
  );

  ckpt.end();

  const byStatus = records.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});

  fs.writeFileSync(
    args.out,
    JSON.stringify(
      {
        keyword: args.keyword,
        filter: "Dead (cancelled or abandoned)",
        generatedAt: new Date().toISOString(),
        count: records.length,
        byStatus,
        failed: failures,
        results: records,
      },
      null,
      2,
    ),
  );

  log(`Done. ${records.length} records -> ${args.out}`);
  log(`  ${JSON.stringify(byStatus)} | ${failures.length} hard failures`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
