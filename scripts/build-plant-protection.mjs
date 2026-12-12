/**
 * Rebuild the local official 2021 national protected wild plant (+ listed fungi)
 * snapshot from the Chinese Academy of Sciences (plantplus.cn) public database.
 *
 * Usage:
 *   node scripts/build-plant-protection.mjs
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_PATH = path.join(ROOT, "lib", "data", "plant-protection.json");
const SOURCE_ORIGIN = "https://www.plantplus.cn";
const SEARCH_ENDPOINT = `${SOURCE_ORIGIN}/bhzw/ashx/spsearch.ashx`;
const LIST_PAGE_URL = `${SOURCE_ORIGIN}/bhzw/splist`;
const SOURCE_TITLE = "国家重点保护野生植物名录（2021版，中科院植物所平台）";

// Catalogue of Life / Flora of China over-lumps or erroneous synonyms where a
// narrow wild protected taxon gets mapped to a widely cultivated/unlisted species.
const BLOCKED_ALIAS_TARGETS = new Set([
  "citrus reticulata",
  "citrus japonica",
  "citrus ×aurantium",
  "citrus aurantium",
  "prunus tatsienensis",
]);

function plain(value) {
  return typeof value === "string"
    ? value
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

function stripLatinDiacritics(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Normalize a botanical/fungal scientific name to canonical binomial or
 * infraspecific rank (`subsp.`, `var.`, `f.`), mirroring lib/plant-conservation.ts.
 */
export function normalizeConservationName(value) {
  const words = stripLatinDiacritics(plain(value))
    .replace(/[‘’]/g, "'")
    .replace(/×\s*/g, "×")
    .split(/\s+/);
  if (!/^×?[A-Z][a-z]+$/.test(words[0] ?? "") || !/^×?[a-z][a-z-]+$/.test(words[1] ?? "")) {
    return "";
  }
  const base = words.slice(0, 2);
  if (
    /^(?:subsp\.|ssp\.|var\.|f\.)$/.test(words[2] ?? "") &&
    /^[a-z][a-z-]+$/.test(words[3] ?? "")
  ) {
    base.push(words[2] === "ssp." ? "subsp." : words[2], words[3]);
  }
  return base.join(" ");
}

function parentBinomial(canonicalName) {
  const parts = canonicalName.split(" ");
  return parts.length > 2 ? `${parts[0]} ${parts[1]}` : "";
}

async function fetchPage(page, fetchImpl = fetch) {
  const params = new URLSearchParams({
    type: "defsearch",
    key: "",
    offset: String(page),
    exkey: Buffer.from("[]").toString("base64"),
  });
  const url = `${SEARCH_ENDPOINT}?${params}`;

  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} on page ${page}`);
      }
      const data = await response.json();
      if (!Array.isArray(data.rows)) {
        throw new Error(`Missing rows array on page ${page}`);
      }
      return data;
    } catch (err) {
      lastError = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }
  throw lastError;
}

export function buildSnapshotFromRows(rawRows, retrievedAt = new Date().toISOString().slice(0, 10)) {
  const seenIds = new Set();
  const entries = [];
  const skippedRows = [];

  for (const row of rawRows) {
    const id = typeof row.id === "number" ? String(row.id) : plain(row.id);
    if (!/^\d+$/.test(id)) {
      throw new Error(`Invalid row id: ${JSON.stringify(row.id)}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate row id: ${id}`);
    }
    seenIds.add(id);

    const level =
      row.ProtectionClass === "1" ||
      row.ProtectionClass === 1 ||
      plain(row.pcname) === "国家一级保护"
        ? "国家一级"
        : row.ProtectionClass === "2" ||
            row.ProtectionClass === 2 ||
            plain(row.pcname) === "国家二级保护"
          ? "国家二级"
          : undefined;
    if (!level) {
      throw new Error(`Unexpected ProtectionClass on id=${id}: ${JSON.stringify(row.ProtectionClass)} / ${JSON.stringify(row.pcname)}`);
    }

    const primaryRaw = plain(row.splatin2) || plain(row.splatin) || plain(row.collatin);
    const name = normalizeConservationName(primaryRaw);
    if (!name) {
      skippedRows.push({ id, primaryRaw, spcname2: plain(row.spcname2) });
      continue;
    }

    const commonName = plain(row.spcname2) || plain(row.spcname) || plain(row.bhzwcname);
    if (!commonName) {
      throw new Error(`Missing common name on id=${id} (${name})`);
    }

    const parent = parentBinomial(name).toLowerCase();
    const aliasCandidates = [
      row.accname,
      row.collatin,
      row.ppbc_latin,
      !/\bspp\.|\bexcl\./i.test(plain(row.bhzwlatin)) ? row.bhzwlatin : "",
    ];
    const aliasSet = new Set();
    for (const candidate of aliasCandidates) {
      const normalized = normalizeConservationName(candidate);
      if (!normalized) continue;
      const lower = normalized.toLowerCase();
      if (lower === name.toLowerCase()) continue;
      // Never widen an infraspecific variety/subspecies listing to its bare parent species
      if (parent && lower === parent) continue;
      if (BLOCKED_ALIAS_TARGETS.has(lower)) continue;
      aliasSet.add(normalized);
    }

    const entry = {
      id,
      name,
      common_name: commonName,
      level,
    };
    const aliases = [...aliasSet];
    if (aliases.length > 0) {
      entry.aliases = aliases;
    }
    entries.push(entry);
  }

  if (skippedRows.length > 0) {
    throw new Error(
      `Failed to normalize ${skippedRows.length} row(s): ${JSON.stringify(skippedRows.slice(0, 5))}`,
    );
  }

  // Deterministic ordering by numeric ID
  entries.sort((a, b) => Number(a.id) - Number(b.id));

  const canonicalRaw = JSON.stringify(
    [...rawRows].sort((a, b) => Number(a.id) - Number(b.id)),
  );
  const sha256 = crypto.createHash("sha256").update(canonicalRaw, "utf8").digest("hex");

  const level1Count = entries.filter((e) => e.level === "国家一级").length;
  const level2Count = entries.filter((e) => e.level === "国家二级").length;
  if (entries.length < 1100 || level1Count < 100 || level2Count < 950) {
    throw new Error(
      `Unexpected snapshot counts: total=${entries.length}, level1=${level1Count}, level2=${level2Count}`,
    );
  }

  return {
    retrieved_at: retrievedAt,
    source: {
      url: LIST_PAGE_URL,
      api_url: SEARCH_ENDPOINT,
      title: SOURCE_TITLE,
      sha256,
    },
    entries,
  };
}

async function main() {
  const first = await fetchPage(1);
  const total = Number(first.total);
  const pageSize = first.rows.length;
  if (!Number.isInteger(total) || total < 1100 || pageSize <= 0) {
    throw new Error(`Unexpected first-page metadata: total=${first.total}, pageSize=${pageSize}`);
  }

  const totalPages = Math.ceil(total / pageSize);
  const allRows = [...first.rows];

  const concurrency = 4;
  for (let page = 2; page <= totalPages; page += concurrency) {
    const batch = [];
    for (let p = page; p < page + concurrency && p <= totalPages; p += 1) {
      batch.push(fetchPage(p));
    }
    const results = await Promise.all(batch);
    for (const result of results) {
      allRows.push(...result.rows);
    }
  }

  if (allRows.length !== total) {
    throw new Error(`Incomplete fetch: expected ${total} rows, got ${allRows.length}`);
  }

  const snapshot = buildSnapshotFromRows(allRows);
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");

  const level1 = snapshot.entries.filter((e) => e.level === "国家一级").length;
  const level2 = snapshot.entries.filter((e) => e.level === "国家二级").length;
  const withAliases = snapshot.entries.filter((e) => e.aliases?.length).length;
  const bytes = fs.statSync(OUTPUT_PATH).size;
  console.log(
    `Wrote ${OUTPUT_PATH}: ${snapshot.entries.length} entries (${level1} 国家一级, ${level2} 国家二级, ${withAliases} with aliases, ${(bytes / 1024).toFixed(1)} KB)`,
  );
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
