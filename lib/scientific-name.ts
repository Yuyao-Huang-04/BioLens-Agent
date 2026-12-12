/** Validate Latin taxon notation without translating or guessing a name from a common name. */
export function isINaturalistScientificName(value: string): boolean {
  if (!value.trim() || value.length > 120 || /[\r\n]/.test(value)) return false;
  const name = value.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[‘’]/g, "'").replace(/×\s*/g, "×").replace(/\s+/g, " ");
  if (!/^[A-Za-z\s×.'"(),&\d-]+$/.test(name)) return false;
  const match = /^(×?[A-Z][a-z]+)(?:\s+(×?[a-z][a-z-]+)(?:\s+(?:(?:subsp\.|ssp\.|var\.|f\.)\s+)?([a-z][a-z-]+))?)?(.*)$/.exec(name);
  if (!match || [match[2], match[3]].some(word => word && ["sp", "spp", "cf", "aff"].includes(word))) return false;
  const suffix = match[4].trim();
  if (!suffix) return true;
  // Author/cultivar notation may follow a binomial; a genus alone is queried canonically.
  return Boolean(match[2] && /^(?:'[^']+'|"[^"]+"|\([A-Z][A-Za-z .,&\d-]*\)|[A-Z][A-Za-z .,&()\d-]*)$/.test(suffix));
}
