import assert from "node:assert/strict";
import { describe, it } from "node:test";
import snapshot from "../lib/data/plant-protection.json";
import { extractGlobalIucnStatus, type INaturalistVerifyResult } from "../lib/inaturalist";
import { buildPlantConservation, conservationScientificName, lookupNationalProtection } from "../lib/plant-conservation";

const national = { status: "found" as const, protection: { level: "国家一级" as const,
  source_url: "https://www.plantplus.cn/bhzw/info/157", source_title: snapshot.source.title } };
const globalStatus = { status: "EN", authority: "IUCN Red List", place: null,
  taxon_name: "Ginkgo biloba", url: "https://www.iucnredlist.org/species/32353/9700472" };

describe("local snapshot-backed plant & fungi conservation lookup", () => {
  it("bundles a complete, auditable 2021 national protection snapshot including listed fungi", () => {
    assert.ok(snapshot.entries.length >= 1100);
    assert.match(snapshot.retrieved_at, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(snapshot.source.sha256, /^[0-9a-f]{64}$/);
    const level1 = snapshot.entries.filter((e) => e.level === "国家一级").length;
    const level2 = snapshot.entries.filter((e) => e.level === "国家二级").length;
    assert.ok(level1 >= 100);
    assert.ok(level2 >= 950);
    assert.equal(level1 + level2, snapshot.entries.length);
  });

  it("matches exact listed plants, fungi, diacritics, and accepted synonyms synchronously without network I/O", () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("Local snapshot lookup must never issue HTTP requests");
    };
    try {
      const ginkgo = lookupNationalProtection("Ginkgo biloba L.");
      assert.equal(ginkgo.status, "found");
      assert.equal(ginkgo.protection?.level, "国家一级");
      assert.equal(ginkgo.protection?.source_url, "https://www.plantplus.cn/bhzw/info/157");

      const taxus = lookupNationalProtection("Taxus wallichiana var. chinensis (Pilg.)");
      assert.equal(taxus.status, "found");
      assert.equal(taxus.protection?.level, "国家一级");

      // Diacritic normalization (Houpoëa <-> Houpoea)
      assert.equal(lookupNationalProtection("Houpoëa officinalis").protection?.level, "国家二级");
      assert.equal(lookupNationalProtection("Houpoea officinalis").protection?.level, "国家二级");

      // Accepted botanical synonyms preserved in snapshot aliases
      assert.equal(lookupNationalProtection("Firmiana kwangsiensis").protection?.level, "国家一级");
      assert.equal(lookupNationalProtection("Shaniodendron subaequale").protection?.level, "国家一级");
      assert.equal(lookupNationalProtection("Fraxinus mandshurica").protection?.level, "国家二级");
      assert.equal(lookupNationalProtection("Populus × berolinensis var. irtyschensis").protection?.level, "国家二级");

      // Listed national Level-II fungi included in the 2021 list
      assert.equal(lookupNationalProtection("Ophiocordyceps sinensis").protection?.level, "国家二级");
      assert.equal(lookupNationalProtection("Tricholoma matsutake").protection?.level, "国家二级");
      assert.equal(lookupNationalProtection("Leucocalocybe mongolica").protection?.level, "国家二级");
      assert.equal(lookupNationalProtection("Tuber sinoaestivum").protection?.level, "国家二级");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not borrow status across varieties, unlisted species, or broadly cultivated fruit crops", () => {
    for (const unlisted of [
      "Monstera deliciosa",
      "Ginkgo example",
      "Ginkgo biloba var. example",
      "Firmiana simplex",
      "Cymbidium lancifolium",
      "Paeonia suffruticosa",
      "Litchi chinensis",
      "Citrus reticulata",
      "Citrus japonica",
      "Citrus × aurantium",
    ]) {
      const res = lookupNationalProtection(unlisted);
      assert.equal(res.status, "not_found", `${unlisted} should not match the national list`);
      assert.equal(res.protection, undefined);
    }

    // Specific listed wild varieties/subspecies still match accurately
    assert.equal(lookupNationalProtection("Litchi chinensis var. euspontanea").protection?.level, "国家二级");
    assert.equal(lookupNationalProtection("Paeonia suffruticosa subsp. yinpingmudan").protection?.level, "国家二级");
  });

  it("preserves an explicitly named infraspecific rank and strips a cultivar suffix", () => {
    assert.equal(conservationScientificName("Monstera deliciosa 'Thai Constellation'"), "Monstera deliciosa");
    assert.equal(conservationScientificName("Taxus wallichiana var. chinensis (Pilg.)"), "Taxus wallichiana var. chinensis");
    assert.equal(conservationScientificName("Populus × irtyschensis"), "Populus ×irtyschensis");
    assert.equal(conservationScientificName("Houpoëa officinalis"), "Houpoea officinalis");
    assert.equal(conservationScientificName("银杏"), "");
  });

  it("skips lookup when a scientific species name is unavailable", () => {
    assert.equal(lookupNationalProtection("Ginkgo").status, "insufficient_name");
    assert.equal(lookupNationalProtection("银杏").status, "insufficient_name");
  });

  it("reads a global IUCN assessment and rejects regional or unrelated authorities", () => {
    assert.equal(extractGlobalIucnStatus({ name: "Ginkgo biloba", conservation_statuses: [globalStatus] })?.category, "EN");
    assert.equal(extractGlobalIucnStatus({ conservation_statuses: [{ ...globalStatus, place: { id: 6903 } }] }), undefined);
    assert.equal(extractGlobalIucnStatus({ conservation_statuses: [{ ...globalStatus, authority: "中国生物多样性红色名录" }] }), undefined);
    assert.equal(extractGlobalIucnStatus({ conservation_statuses: [{ ...globalStatus, url: "https://wikipedia.org/species" }] }), undefined);
    assert.equal(extractGlobalIucnStatus({ conservation_status: { status: "EN", authority: "IUCN Red List" } }), undefined);
  });

  it("uses the most recently updated global record", () => {
    assert.equal(extractGlobalIucnStatus({ conservation_statuses: [
      { ...globalStatus, status: "VU", updated_at: "2020-01-01" },
      { ...globalStatus, updated_at: "2026-01-01" },
    ] })?.category, "EN");
  });

  it("does not borrow another taxon's global status or display LC, DD, NE", () => {
    for (const category of ["LC", "DD", "NE", "EN"]) {
      const inat: INaturalistVerifyResult = { verified: true, cached: false, taxon_id: 1, matched_name: "Ginkgo biloba",
        iucn_global: { category, source_url: globalStatus.url, taxon_name: category === "EN" ? "Other species" : "Ginkgo biloba" } };
      assert.equal(buildPlantConservation("Ginkgo biloba", { status: "not_found" }, inat).selected_tag, undefined);
    }
  });

  it("selects one of two validated hits, records snapshot_date, and leaves both full sources available", () => {
    const inat: INaturalistVerifyResult = { verified: true, cached: false, taxon_id: 1, matched_name: "Ginkgo biloba",
      iucn_global: { category: "EN", source_url: globalStatus.url, taxon_name: "Ginkgo biloba" } };
    const first = buildPlantConservation("Ginkgo biloba", national, inat, () => 0);
    assert.equal(first.selected_tag?.label, "保护级别");
    assert.equal(first.snapshot_date, snapshot.retrieved_at);
    const result = buildPlantConservation("Ginkgo biloba", national, inat, () => 0.8);
    assert.deepEqual(result.selected_tag, { label: "濒危等级", value: "濒危" });
    assert.equal(result.protection?.source_url, national.protection.source_url);
    assert.equal(result.iucn?.source_url, globalStatus.url);
    assert.equal(result.snapshot_date, snapshot.retrieved_at);
  });
});
