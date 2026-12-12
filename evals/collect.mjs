// One-time corpus builder. Retain public photo attribution, never observer coordinates.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
const groups = {
  plant: [
    "Ginkgo biloba",
    "Helianthus annuus",
    "Taraxacum officinale",
    "Acer rubrum",
    "Acer saccharum",
    "Plantago major",
    "Plantago lanceolata",
    "Quercus alba",
    "Pinus strobus",
    "Daucus carota",
  ],
  animal: [
    "Sciurus carolinensis",
    "Procyon lotor",
    "Anas platyrhynchos",
    "Ardea alba",
    "Egretta thula",
    "Corvus brachyrhynchos",
    "Corvus corax",
    "Vulpes vulpes",
    "Odocoileus virginianus",
    "Cardinalis cardinalis",
  ],
  insect: [
    "Apis mellifera",
    "Bombus impatiens",
    "Vanessa atalanta",
    "Danaus plexippus",
    "Limenitis archippus",
    "Harmonia axyridis",
    "Coccinella septempunctata",
    "Papilio polyxenes",
    "Papilio glaucus",
    "Pieris rapae",
  ],
  fungi: [
    "Amanita muscaria",
    "Coprinus comatus",
    "Trametes versicolor",
    "Laetiporus sulphureus",
    "Laetiporus cincinnatus",
    "Lycoperdon perlatum",
    "Apioperdon pyriforme",
    "Flammulina velutipes",
    "Phallus impudicus",
    "Schizophyllum commune",
  ],
};
const out = "evals/fixtures";
mkdirSync(out + "/images", { recursive: true });
const rows = existsSync(out + "/photos.json") ? JSON.parse(readFileSync(out + "/photos.json", "utf8")) : [];
const ids = new Set(rows.map((r) => r.observation));
for (const [category, names] of Object.entries(groups))
  for (const [i, name] of names.entries()) {
    const wanted = (i >= 3 && i < 7) || (i >= 7 && i < 9 && ["animal", "insect"].includes(category)) ? 2 : 1;
    const count = () => rows.filter((r) => r.name === name).length;
    if (count() >= wanted) continue;
    try {
      await pause(1300);
      const url = new URL("https://api.inaturalist.org/v1/observations");
      url.search = new URLSearchParams({
        taxon_name: name,
        quality_grade: "research",
        photo_license: "cc0",
        per_page: "20",
        order_by: "votes",
      }).toString();
      const res = await fetch(url, {
        headers: { "user-agent": "BioLens-Eval/1.0" },
        signal: AbortSignal.timeout(16000),
      });
      if (!res.ok) throw Error(String(res.status));
      for (const obs of (await res.json()).results) {
        if (count() >= wanted) break;
        const p = obs.photos.find(
          (p) =>
            p.license_code === "cc0" &&
            /^https:\/\/inaturalist-open-data\.s3\.amazonaws\.com\/photos\/\d+\/square\.jpg$/.test(p.url),
        );
        if (
          !p ||
          ids.has(obs.id) ||
          obs.taxon?.name !== name ||
          obs.taxon.rank !== "species" ||
          obs.quality_grade !== "research"
        )
          continue;
        const src = p.url.replace("square.jpg", "medium.jpg");
        const img = await fetch(src, { signal: AbortSignal.timeout(12000) });
        if (!img.ok || !img.headers.get("content-type")?.includes("jpeg")) continue;
        const bytes = Buffer.from(await img.arrayBuffer());
        if (bytes.length > 2 * 1024 * 1024 || bytes.length < 2000 || bytes.readUInt16BE() !== 65496) continue;
        const hash = createHash("sha256").update(bytes).digest("hex");
        if (rows.some((r) => r.hash === hash)) continue;
        const file = hash.slice(0, 16) + ".jpg";
        writeFileSync(out + "/images/" + file, bytes);
        rows.push({
          file,
          hash,
          category,
          name,
          id: obs.taxon.id,
          rank: obs.taxon.rank,
          observation: obs.id,
          source: "https://www.inaturalist.org/observations/" + obs.id,
          src,
          credit: p.attribution,
          license: p.license_code,
          challenge: count() > 0,
        });
        ids.add(obs.id);
        writeFileSync(out + "/photos.json", JSON.stringify(rows, null, 2) + "\n");
      }
      console.log(name, count(), wanted);
    } catch (e) {
      console.log(name, e.message);
    }
  }
