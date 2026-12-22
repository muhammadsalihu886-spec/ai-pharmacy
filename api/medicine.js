const FDA_URL = "https://api.fda.gov/drug/label.json";
const DAILYMED_URL = "https://dailymed.nlm.nih.gov/dailymed/services/v2";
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

async function fetchJson(url) {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error("Upstream service returned " + response.status);
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url, { headers: { Accept: "application/xml,text/xml" } });
  if (!response.ok) throw new Error("DailyMed label returned " + response.status);
  return response.text();
}

function extractSplSections(xml) {
  const found = [];
  const tokenPattern = /<section\b[^>]*>|<\/section>/gi;
  const stack = [];
  let match;

  while ((match = tokenPattern.exec(xml)) !== null) {
    if (match[0].startsWith("</")) {
      const start = stack.pop();
      if (start === undefined) continue;
      const block = xml.slice(start, tokenPattern.lastIndex);
      const code = block.match(/<code\b[^>]*displayName=["']([^"']+)["']/i);
      const title = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const name = clean(code && code[1] ? code[1] : title && title[1] ? title[1] : "");
      const text = clean(block);
      if (name && text) found.push({ name: name.toLowerCase(), text });
    } else {
      stack.push(match.index);
    }
  }
  return found;
}

function sectionBy(sections, patterns) {
  const match = sections.find(section => patterns.some(pattern => pattern.test(section.name)));
  return match ? match.text : "";
}

function mapDailyMedSections(sections) {
  return {
    indications: sectionBy(sections, [/indications?\s*(and|&)\s*usage/, /^uses?$/]),
    contraindications: sectionBy(sections, [/contraindications?/]),
    adultDose: sectionBy(sections, [/dosage\s*(and|&)\s*administration/, /^directions$/]),
    childDose: sectionBy(sections, [/pediatric\s*(use|patients|dosage)/, /children.*dosage/, /dosage.*children/]),
    sideEffects: sectionBy(sections, [/adverse reactions?/, /side effects?/]),
    mechanism: sectionBy(sections, [/mechanism of action/, /clinical pharmacology/]),
    drugClass: sectionBy(sections, [/pharmacologic class/, /chemical class/]),
    strength: sectionBy(sections, [/dosage forms and strengths/, /active ingredient/, /description/]),
    warnings: sectionBy(sections, [/warnings and precautions/, /^warnings?$/]),
    interactions: sectionBy(sections, [/drug interactions?/])
  };
}

async function searchDailyMed(name) {
  const url = `${DAILYMED_URL}/spls.json?drug_name=${encodeURIComponent(name)}&name_type=generic&pagesize=30&page=1`;
  try {
    const data = await fetchJson(url);
    const labels = data.data || [];
    if (!labels.length) return null;

    // Prefer ingredient-only label titles; avoid combination products when a single drug was searched.
    const ingredient = name.toLowerCase();
    const candidates = labels.filter(item => {
      const title = String(item.title || "").toLowerCase();
      return title.includes(ingredient) && !title.includes("combination");
    });
    const pool = candidates.length ? candidates : labels;

    // Most recently published label first; one label is used to avoid mixing strengths/formulations.
    pool.sort((a, b) => new Date(b.published_date || 0) - new Date(a.published_date || 0));
    for (const label of pool.slice(0, 5)) {
      if (!label.setid) continue;
      try {
        const xml = await fetchText(`${DAILYMED_URL}/spls/${encodeURIComponent(label.setid)}.xml`);
        const mapped = mapDailyMedSections(extractSplSections(xml));
        const useful = ["indications","contraindications","adultDose","childDose","sideEffects","mechanism","strength","warnings"]
          .filter(key => mapped[key]).length;
        if (useful >= 2) {
          return {
            sections: mapped,
            labelTitle: label.title || "",
            publishedDate: label.published_date || "",
            setid: label.setid,
            url: `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${encodeURIComponent(label.setid)}`
          };
        }
      } catch (_) {}
    }
    return null;
  } catch (_) {
    return null;
  }
}

async function searchFDA(name) {
  const safe = name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const fields = ["openfda.generic_name", "openfda.substance_name"];
  const collected = new Map();
  for (const field of fields) {
    const url = `${FDA_URL}?search=${encodeURIComponent(`${field}:"${safe}"`)}&limit=100`;
    try {
      const data = await fetchJson(url);
      for (const record of (data.results || [])) collected.set(record.id || JSON.stringify(record.openfda || {}), record);
    } catch (_) {}
  }
  const records = [...collected.values()];
  const score = record => {
    const keys = ["indications_and_usage","contraindications","dosage_and_administration","adverse_reactions","clinical_pharmacology","dosage_forms_and_strengths"];
    let points = keys.reduce((n, key) => n + (record[key] ? 2 : 0), 0);
    const generic = clean((record.openfda && record.openfda.generic_name || []).join(" ")).toLowerCase();
    if (generic === name.toLowerCase()) points += 5;
    if (generic.includes(",") || generic.includes(" and ")) points -= 8;
    return points;
  };
  records.sort((a,b) => score(b) - score(a));
  return records[0] || null;
}

async function rxnavDetails(name) {
  try {
    const idsData = await fetchJson(`${RXNAV_URL}/rxcui.json?name=${encodeURIComponent(name)}&search=2`);
    const ids = idsData && idsData.idGroup && idsData.idGroup.rxnormId;
    if (!ids || !ids.length) return {};
    const rxcui = ids[0];
    const [atcData, moaData] = await Promise.all([
      fetchJson(`${RXNAV_URL}/rxclass/class/byRxcui.json?rxcui=${encodeURIComponent(rxcui)}&relaSource=ATC`).catch(() => null),
      fetchJson(`${RXNAV_URL}/rxclass/class/byRxcui.json?rxcui=${encodeURIComponent(rxcui)}&relaSource=MEDRT&relas=has_moa`).catch(() => null)
    ]);
    const getNames = data => {
      const rows = data && data.rxclassDrugInfoList && data.rxclassDrugInfoList.rxclassDrugInfo;
      return [...new Set((rows || []).map(row => row.rxclassMinConceptItem && row.rxclassMinConceptItem.className).filter(Boolean))];
    };
    return {
      drugClass: getNames(atcData).join("; "),
      mechanism: getNames(moaData).join("; ")
    };
  } catch (_) {
    return {};
  }
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Use GET for medicine search." });

  const requested = String(req.query.q || "").trim();
  if (!requested) return res.status(400).json({ error: "Enter a medicine name." });
  if (requested.length > 100) return res.status(400).json({ error: "Medicine name is too long." });

  const canonical = SYNONYMS[requested.toLowerCase()] || requested;
  try {
    const [daily, fda, rx] = await Promise.all([
      searchDailyMed(canonical),
      searchFDA(canonical),
      rxnavDetails(canonical)
    ]);

    const fdaSections = fda ? {
      indications: firstText(fda, ["indications_and_usage","indications_and_usage_table"]),
      contraindications: firstText(fda, ["contraindications","contraindications_table"]),
      adultDose: firstText(fda, ["dosage_and_administration","dosage_and_administration_table"]),
      childDose: firstText(fda, ["pediatric_dosage","pediatric_use"]),
      sideEffects: firstText(fda, ["adverse_reactions","adverse_reactions_table"]),
      mechanism: firstText(fda, ["mechanism_of_action","clinical_pharmacology","pharmacodynamics"]),
      drugClass: firstText(fda, ["pharmacologic_class"]),
      strength: firstText(fda, ["dosage_forms_and_strengths","dosage_forms_and_strengths_table","active_ingredient"]),
      warnings: firstText(fda, ["warnings_and_cautions","warnings","boxed_warning"]),
      interactions: firstText(fda, ["drug_interactions"])
    } : {};

    const d = daily ? daily.sections : {};
    const sections = {};
    for (const key of ["indications","contraindications","adultDose","childDose","sideEffects","mechanism","drugClass","strength","warnings","interactions"]) {
      sections[key] = d[key] || fdaSections[key] || "";
    }
    if (rx.drugClass && !sections.drugClass) sections.drugClass = rx.drugClass;
    if (rx.mechanism && !sections.mechanism) sections.mechanism = rx.mechanism;

    if (!daily && !fda) {
      return res.status(404).json({ error: `No drug label was found for "${requested}". Try the generic name or check the spelling.` });
    }

    const openfda = fda && fda.openfda || {};
    return res.status(200).json({
      requestedName: requested,
      genericName: clean((openfda.generic_name || [canonical])[0]) || canonical,
      brandName: clean((openfda.brand_name || [])[0]),
      sections,
      label: daily ? { title: daily.labelTitle, publishedDate: daily.publishedDate, url: daily.url } : null,
      sources: [
        daily ? "DailyMed / National Library of Medicine" : null,
        fda ? "U.S. FDA openFDA" : null,
        rx.drugClass || rx.mechanism ? "NLM RxNav / RxClass MED-RT and ATC" : null
      ].filter(Boolean),
      disclaimer: "Reference information only. Labels vary by product, strength, route, country and age group. Do not use a label for a different formulation as a patient-specific prescription. Verify current local guidance and the exact product before clinical use."
    });
  } catch (error) {
    return res.status(502).json({ error: "Medicine information service is temporarily unavailable.", detail: error.message });
  }
};
