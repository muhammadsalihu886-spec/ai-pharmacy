const FDA_URL = "https://api.fda.gov/drug/label.json";
const RXNAV_URL = "https://rxnav.nlm.nih.gov/REST";

function clean(value) {
  if (!value) return "";
  if (Array.isArray(value)) return value.map(clean).filter(Boolean).join("\n");
  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function firstText(record, keys) {
  for (const key of keys) {
    const value = record && record[key];
    if (value && (Array.isArray(value) ? value.length : String(value).trim())) {
      return clean(value);
    }
  }
  return "";
}

function pickSections(record) {
  const sections = {
    indications: firstText(record, [
      "indications_and_usage", "indications_and_usage_table", "purpose"
    ]),
    contraindications: firstText(record, [
      "contraindications", "contraindications_table"
    ]),
    adultDose: firstText(record, [
      "dosage_and_administration", "dosage_and_administration_table"
    ]),
    childDose: firstText(record, [
      "pediatric_dosage", "pediatric_use"
    ]),
    sideEffects: firstText(record, [
      "adverse_reactions", "adverse_reactions_table"
    ]),
    mechanism: firstText(record, [
      "mechanism_of_action", "clinical_pharmacology", "pharmacodynamics"
    ]),
    drugClass: firstText(record, [
      "pharmacologic_class"
    ]),
    strength: firstText(record, [
      "dosage_forms_and_strengths", "dosage_forms_and_strengths_table",
      "active_ingredient", "active_ingredient_table"
    ]),
    warnings: firstText(record, [
      "warnings_and_cautions", "warnings", "boxed_warning"
    ])
  };
  return sections;
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { "Accept": "application/json" }
  });
  if (!response.ok) {
    const error = new Error("Upstream service returned " + response.status);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

const SYNONYMS = {
  paracetamol: "acetaminophen",
  acetaminophen: "acetaminophen",
  salbutamol: "albuterol",
  albuterol: "albuterol",
  adrenaline: "epinephrine",
  epinephrine: "epinephrine",
  noradrenaline: "norepinephrine",
  frusemide: "furosemide",
  furosemide: "furosemide",
  lignocaine: "lidocaine",
  lidocaine: "lidocaine",
  hyoscine: "scopolamine",
  "co-trimoxazole": "sulfamethoxazole",
  cotrimoxazole: "sulfamethoxazole",
  omeprazole: "omeprazole",
  esomeprazole: "esomeprazole",
  metformin: "metformin",
  amoxicillin: "amoxicillin",
  augmentin: "amoxicillin clavulanate"
};

async function searchFDA(name) {
  const normalized = name.toLowerCase().trim();
  const candidates = [...new Set([normalized, SYNONYMS[normalized]].filter(Boolean))];
  const fields = ["openfda.generic_name", "openfda.substance_name"];
  const collected = new Map();

  for (const candidate of candidates) {
    const safe = candidate.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    for (const field of fields) {
      const url = `${FDA_URL}?search=${encodeURIComponent(`${field}:"${safe}"`)}&limit=100`;
      try {
        const data = await fetchJson(url);
        for (const record of (data.results || [])) {
          const id = record.id || JSON.stringify(record.openfda || {});
          collected.set(id, record);
        }
      } catch (_) {}
    }
  }

  const records = [...collected.values()];
  const score = record => {
    const sections = pickSections(record);
    const ofda = record.openfda || {};
    const generic = clean((ofda.generic_name || []).join(" ")).toLowerCase();
    let points = 0;
    for (const key of ["indications","contraindications","adultDose","sideEffects","mechanism","strength"]) {
      if (sections[key]) points += 2;
    }
    if (generic && candidates.some(c => generic === c || generic.includes(c))) points += 5;
    // Prefer single-ingredient labels over combination products for a single-drug search.
    if (generic.includes(",") || generic.includes(" and ")) points -= 8;
    if (sections.drugClass && /in combination/i.test(sections.drugClass)) points -= 3;
    return points;
  };

  records.sort((a,b) => score(b) - score(a));
  return records.slice(0, 10);
}
async function getDrugClass(name) {
  try {
    const url = `${RXNAV_URL}/rxcui.json?name=${encodeURIComponent(name)}&search=2`;
    const data = await fetchJson(url);
    const ids = data && data.idGroup && data.idGroup.rxnormId;
    if (!ids || !ids.length) return "";
    const classUrl = `${RXNAV_URL}/rxclass/class/byRxcui.json?rxcui=${encodeURIComponent(ids[0])}&relaSource=ATC`;
    const classData = await fetchJson(classUrl);
    const concepts = classData && classData.rxclassDrugInfoList &&
      classData.rxclassDrugInfoList.rxclassDrugInfo;
    if (!concepts || !concepts.length) return "";
    return [...new Set(concepts.map(x => x.rxclassMinConceptItem && x.rxclassMinConceptItem.className).filter(Boolean))].join("; ");
  } catch (_) {
    return "";
  }
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") {
    return res.status(405).json({ error: "Use GET for medicine search." });
  }

  const name = String(req.query.q || "").trim();
  if (!name) return res.status(400).json({ error: "Enter a medicine name." });
  if (name.length > 100) return res.status(400).json({ error: "Medicine name is too long." });

  try {
    const records = await searchFDA(name);
    if (!records.length) {
      return res.status(404).json({
        error: `No FDA label result was found for "${name}". Try the generic name or check the spelling.`,
        source: "openFDA"
      });
    }

    const record = records[0];
    const openfda = record.openfda || {};
    const generic = clean((openfda.generic_name || [name])[0]);
    const brand = clean((openfda.brand_name || [])[0]);
    const sections = pickSections(record);
    const classFromRxNav = await getDrugClass(generic || name);

    if (classFromRxNav) {
      const classes = classFromRxNav.split(";").map(x => x.trim()).filter(Boolean);
      const singleIngredientSearch = !/[,+]|\\band\\b/i.test(generic || name);
      const safeClasses = singleIngredientSearch
        ? classes.filter(x => !/in combination/i.test(x))
        : classes;
      if (safeClasses.length) sections.drugClass = safeClasses.join("; ");
    }
    const result = {
      requestedName: name,
      genericName: generic || name,
      brandName: brand,
      sections,
      source: "U.S. FDA drug label (openFDA); drug class may be supplemented by RxNav/ATC.",
      sourceUrl: "https://open.fda.gov/apis/drug/label/",
      disclaimer: "Reference information only. Labels may differ by product, strength, country and indication. Verify the exact product leaflet and current local guideline before clinical use."
    };
    return res.status(200).json(result);
  } catch (error) {
    return res.status(502).json({
      error: "The medicine information service is temporarily unavailable. Please try again.",
      detail: error.message
    });
  }
};
