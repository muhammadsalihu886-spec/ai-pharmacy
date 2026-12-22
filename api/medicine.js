
const FDA = "https://api.fda.gov/drug/label.json";
const RX = "https://rxnav.nlm.nih.gov/REST";
const DM = "https://dailymed.nlm.nih.gov/dailymed/services/v2";

const KEYS = [
  "indications", "contraindications", "adultDose", "childDose",
  "sideEffects", "mechanismOfAction", "mechanism", "drugClass",
  "strength", "dosageForm", "warnings", "interactions"
];

const FIELD_MAP = {
  indications: ["indications_and_usage", "purpose"],
  contraindications: ["contraindications"],
  adultDose: ["dosage_and_administration"],
  childDose: ["pediatric_use"],
  sideEffects: ["adverse_reactions"],
  mechanismOfAction: ["mechanism_of_action"],
  warnings: ["warnings_and_cautions", "warnings", "boxed_warning"],
  interactions: ["drug_interactions"]
};

const clean = value => {
  if (Array.isArray(value)) return value.map(clean).filter(Boolean).join("\n\n");
  if (value == null) return "";
  return String(value).replace(/\s+/g, " ").trim();
};

const norm = value => clean(value)
  .toLowerCase()
  .normalize("NFKD")
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const uniq = values => [...new Set(values.filter(Boolean))];

async function get(url, ms = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json, application/xml, text/xml" }
    });

    if (!response.ok) return null;

    const type = response.headers.get("content-type") || "";
    return type.includes("xml")
      ? await response.text()
      : await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function xmlDecode(value) {
  return String(value || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function xmlText(value) {
  return xmlDecode(
    String(value || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|paragraph|item|list|title|td|th)>/gi, "\n")
      .replace(/<[^>]*>/g, " ")
  ).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

function parseXMLSections(xml) {
  const output = [];
  const pattern = /<section\b[^>]*>|<\/section\s*>/gi;
  const stack = [];
  let match;

  while ((match = pattern.exec(xml || ""))) {
    if (/^<section\b/i.test(match[0])) {
      stack.push(match.index);
    } else if (stack.length) {
      const start = stack.pop();
      const block = xml.slice(start, pattern.lastIndex);
      const title = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
      const heading = title ? xmlText(title[1]) : "";
      const body = xmlText(block.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, " "));
      if (heading || body) output.push({ heading: norm(heading), text: body });
    }
  }

  return output;
}

const SECTION_RULES = {
  indications: [/indications? and usage/, /^uses?$/, /^purpose$/],
  contraindications: [/contraindications?/],
  adultDose: [/dosage and administration/, /administration and dosage/],
  childDose: [/pediatric use/, /dosage in pediatric patients/, /children.*dosage/, /pediatric dosage/],
  sideEffects: [/adverse reactions?/, /side effects?/],
  mechanismOfAction: [/mechanism of action/, /clinical pharmacology/],
  warnings: [/warnings? and precautions?/, /^warnings?$/, /boxed warning/],
  interactions: [/drug interactions?/]
};

function mapXMLSections(xml) {
  const blocks = parseXMLSections(xml);
  const output = {};

  for (const [key, patterns] of Object.entries(SECTION_RULES)) {
    output[key] = uniq(
      blocks
        .filter(block => patterns.some(pattern => pattern.test(block.heading)))
        .map(block => block.text)
        .filter(Boolean)
    ).join("\n\n");
  }

  return output;
}

function isCombination(value) {
  const raw = String(value || "").toLowerCase();
  const text = norm(raw);

  return /\band\b/.test(text) ||
    /\bwith\b/.test(text) ||
    /\bclavulanate\b/.test(text) ||
    /\bsulfamethoxazole\b/.test(text) ||
    /\btrimethoprim\b/.test(text) ||
    /\bpotassium clavulanate\b/.test(text) ||
    /[a-z]{4,}\s*\/\s*[a-z]{4,}/i.test(raw);
}

function extractStrength(text) {
  const raw = String(text || "");
  const matches = raw.match(
    /\b\d+(?:\.\d+)?\s*(?:MG|MCG|UG|G|GRAMS?|MG\/ML|MCG\/ML|IU|UNITS?)(?:\s*\/\s*\d+(?:\.\d+)?\s*(?:ML|L|G))?\b/gi
  ) || [];

  return uniq(matches.map(x => x.replace(/\s+/g, " ").trim().toUpperCase()));
}

function extractForm(text) {
  const value = String(text || "").toLowerCase();

  const forms = [
    ["extended-release tablet", /extended.?release.{0,25}tablet|tablet.{0,25}extended.?release/],
    ["delayed-release tablet", /delayed.?release.{0,25}tablet/],
    ["oral suspension", /oral suspension|suspension/],
    ["oral solution", /oral solution|solution/],
    ["tablet", /\btablets?\b/],
    ["capsule", /\bcapsules?\b/],
    ["syrup", /\bsyrup\b/],
    ["injection", /\binjection\b|\binjectable\b/],
    ["cream", /\bcream\b/],
    ["ointment", /\bointment\b/],
    ["gel", /\bgel\b/],
    ["eye drops", /ophthalmic|eye drops/],
    ["ear drops", /otic|ear drops/],
    ["inhalation", /inhalation|inhaler/],
    ["powder", /\bpowder\b/],
    ["patch", /\bpatch\b/],
    ["suppository", /\bsuppository\b/]
  ];

  const found = forms.find(([, pattern]) => pattern.test(value));
  return found ? found[0] : "";
}

function extractRoute(text) {
  const value = String(text || "").toLowerCase();
  const routes = [
    ["ORAL", /\boral\b/],
    ["INTRAVENOUS", /intravenous|\biv\b/],
    ["INTRAMUSCULAR", /intramuscular|\bim\b/],
    ["SUBCUTANEOUS", /subcutaneous/],
    ["OPHTHALMIC", /ophthalmic/],
    ["OTIC", /\botic\b/],
    ["TOPICAL", /topical/],
    ["INHALATION", /inhalation/],
    ["RECTAL", /rectal/],
    ["VAGINAL", /vaginal/]
  ];

  const found = routes.find(([, pattern]) => pattern.test(value));
  return found ? found[0] : "";
}

async function rxSearch(query) {
  const encoded = encodeURIComponent(query);

  const [direct, approximate] = await Promise.all([
    get(`${RX}/drugs.json?name=${encoded}&expand=psn`),
    get(`${RX}/approximateTerm.json?term=${encoded}&maxEntries=15`)
  ]);

  const groups = direct?.drugGroup?.conceptGroup || [];
  const products = [];

  for (const group of groups) {
    for (const item of group.conceptProperties || []) {
      if (item.name) products.push(item);
    }
  }

  const candidates = approximate?.approximateGroup?.candidate || [];
  const ids = uniq([
    ...products.map(item => item.rxcui),
    ...candidates.map(item => item.rxcui)
  ]).slice(0, 15);

  return { products, ids };
}

async function dailyMedSearch(rxcui) {
  const data = await get(
    `${DM}/spls.json?rxcui=${encodeURIComponent(rxcui)}&pagesize=15&page=1`
  );

  return data?.data || [];
}

async function loadDailyMedRecords(ids) {
  const groups = await Promise.all(
    ids.slice(0, 8).map(dailyMedSearch)
  );

  const seen = new Set();

  return groups.flat().filter(item => {
    const id = item.setid || item.set_id;
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function loadLabel(label) {
  const setid = label.setid || label.set_id;
  if (!setid) return null;

  const xml = await get(`${DM}/spls/${encodeURIComponent(setid)}.xml`, 16000);
  if (!xml || typeof xml !== "string") return null;

  return {
    label,
    setid,
    sections: mapXMLSections(xml)
  };
}

function labelScore(label, query) {
  const title = clean(label.title || label.name);
  const t = norm(title);
  const q = norm(query);
  let score = 0;

  if (t === q) score += 120;
  if (t.startsWith(q + " ")) score += 90;
  if (t.includes(q)) score += 50;
  if (isCombination(title)) score -= 120;
  if (/tablet|capsule|oral|suspension|solution|injection/i.test(title)) score += 5;

  return score;
}

function quoteTerm(value) {
  return String(value || "").replace(/[\\"]/g, " ").trim();
}

function extractFDA(record) {
  if (!record) return null;

  const source = record.openfda || {};
  const sections = {};

  for (const [key, fields] of Object.entries(FIELD_MAP)) {
    sections[key] = uniq(
      fields.flatMap(field => {
        const value = record[field];
        return Array.isArray(value) ? value : value ? [value] : [];
      }).map(clean)
    ).join("\n\n");
  }

  sections.drugClass = uniq([
    ...(source.pharm_class_epc || []),
    ...(source.pharm_class_cs || []),
    ...(source.pharm_class_pe || [])
  ]).join("; ");

  const moa = source.pharm_class_moa || [];
  if (!sections.mechanismOfAction && moa.length) {
    sections.mechanismOfAction =
      "FDA pharmacologic mechanism classification: " + moa.join("; ") +
      ". This is a mechanism-class descriptor, not necessarily a complete molecular explanation.";
  }

  return {
    sections,
    genericName: clean(source.generic_name),
    brandName: clean(source.brand_name),
    dosageForm: clean(source.dosage_form),
    route: clean(source.route),
    manufacturer: clean(source.manufacturer_name),
    setId: clean(record.set_id),
    effectiveDate: clean(record.effective_time),
    title: clean(record.description || record.openfda?.brand_name)
  };
}

async function fdaSearch(query) {
  const q = quoteTerm(query);
  const terms = [
    `openfda.generic_name:"${q}"`,
    `openfda.brand_name:"${q}"`,
    `active_ingredient:"${q}"`
  ];

  const responses = await Promise.all(terms.map(term =>
    get(`${FDA}?search=${encodeURIComponent(term)}&limit=30`)
  ));

  const records = [];
  const seen = new Set();

  for (const response of responses) {
    for (const record of response?.results || []) {
      const id = record.set_id || JSON.stringify(record.openfda || {});
      if (!seen.has(id)) {
        seen.add(id);
        records.push(record);
      }
    }
  }

  const qn = norm(query);

  return records.map(record => {
    const source = record.openfda || {};
    const generic = (source.generic_name || []).map(norm);
    const brands = (source.brand_name || []).map(norm);
    const ingredients = (source.substance_name || []).map(norm);

    let score = 0;
    if (generic.includes(qn)) score += 120;
    if (brands.includes(qn)) score += 110;
    if (ingredients.includes(qn)) score += 90;
    if (generic.some(x => x.startsWith(qn + " "))) score += 50;
    if (brands.some(x => x.startsWith(qn + " "))) score += 40;

    if (isCombination(generic.join(" "))) score -= 100;

    return { record, score };
  })
  .filter(item => item.score > 0)
  .sort((a, b) => b.score - a.score)
  .map(item => item.record)
  .slice(0, 10);
}

async function rxClassSearch(query) {
  const data = await get(
    `${RX}/rxclass/class/byDrugName.json?drugName=${encodeURIComponent(query)}`
  );

  const items = data?.rxclassDrugInfoList?.rxclassDrugInfo || [];

  return uniq(items.map(item => {
    const concept = item.rxclassMinConceptItem || {};
    if (!concept.className) return "";
    return `${concept.className}${concept.classType ? ` [${concept.classType}]` : ""}`;
  }));
}

function pediatricExtract(text) {
  if (!text) return "";

  const lines = String(text).split(/(?<=[.!?])\s+/);
  const matches = lines.filter(line =>
    /pediatric|paediatric|children|child|infant|neonat|mg\/kg|kg\/day|months of age|years of age/i.test(line)
  );

  return matches.join(" ").trim();
}

function mergeSections(primary, secondary) {
  const result = {};
  for (const key of Object.keys(FIELD_MAP)) {
    result[key] = uniq([
      clean(primary?.[key]),
      clean(secondary?.[key])
    ]).join("\n\n");
  }
  return result;
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate=1800");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  return res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  if (req.method !== "GET") {
    return send(res, 405, { error: "Only GET is supported." });
  }

  const query = clean(req.query?.q || req.query?.name);

  if (!query || query.length > 100) {
    return send(res, 400, { error: "Enter a medicine name (maximum 100 characters)." });
  }

  try {
    const [rx, fdaRecords, drugClasses] = await Promise.all([
      rxSearch(query),
      fdaSearch(query),
      rxClassSearch(query)
    ]);

    const dailyMedRecords = await loadDailyMedRecords(rx.ids);

    const loaded = await Promise.all(
      dailyMedRecords.slice(0, 8).map(loadLabel)
    );

    const validLabels = loaded.filter(Boolean);
    validLabels.sort((a, b) =>
      labelScore(b.label, query) - labelScore(a.label, query)
    );

    const bestLabel = validLabels[0] || null;

    const fdaCandidates = fdaRecords.map(extractFDA).filter(Boolean);
    const fda = fdaCandidates[0] || null;

    const sections = mergeSections(
      bestLabel?.sections,
      fda?.sections
    );

    if (!sections.childDose) {
      sections.childDose = pediatricExtract(sections.adultDose) ||
        sections.childDose;
    }

    const title = clean(bestLabel?.label?.title || bestLabel?.label?.name);
    const rxNames = rx.products.map(item => item.name).filter(Boolean);

    const strengths = uniq([
      ...extractStrength(title),
      ...rxNames.flatMap(extractStrength)
    ]);

    const forms = uniq([
      extractForm(title),
      ...rxNames.map(extractForm)
    ]);

    const dosageForm = fda?.dosageForm || forms[0] || "";
    const route = fda?.route || extractRoute(title) || "";

    sections.strength = strengths.length
      ? strengths.join("; ")
      : "";

    sections.dosageForm = dosageForm;

    sections.mechanism = sections.mechanismOfAction ||
      "No complete mechanism-of-action statement was found in the selected product label.";

    sections.drugClass = uniq([
      sections.drugClass,
      ...drugClasses
    ]).join("; ");

    const genericName = fda?.genericName ||
      rx.products.find(item => item.name && !isCombination(item.name))?.name ||
      "";

    const brandName = fda?.brandName || "";

    const labelUrl = bestLabel
      ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${bestLabel.setid}`
      : fda?.setId
        ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${fda.setId}`
        : "";

    const sources = [];

    if (bestLabel) {
      sources.push({
        name: "DailyMed - U.S. National Library of Medicine",
        url: labelUrl,
        type: "Official product label",
        product: title
      });
    }

    if (fda) {
      sources.push({
        name: "openFDA Drug Labeling",
        url: "https://open.fda.gov/apis/drug/label/",
        type: "FDA-submitted labeling"
      });
    }

    if (rx.products.length) {
      sources.push({
        name: "RxNorm / RxNav",
        url: "https://rxnav.nlm.nih.gov/",
        type: "Drug names, ingredients, strengths and dose forms"
      });
    }

    if (drugClasses.length) {
      sources.push({
        name: "RxClass",
        url: "https://lhncbc.nlm.nih.gov/RxNav/APIs/RxClassAPIs.html",
        type: "Drug classification"
      });
    }

    const candidates = rx.products.slice(0, 20).map(item => ({
      name: item.name,
      rxcui: item.rxcui,
      termType: item.tty,
      combination: isCombination(item.name),
      strengths: extractStrength(item.name),
      dosageForm: extractForm(item.name)
    }));

    const hasInformation = Object.values(sections).some(Boolean);

    if (!hasInformation && !genericName && !rx.products.length) {
      return send(res, 404, {
        requestedName: query,
        error: `No matching medicine record was found for "${query}". Try the generic name or active ingredient.`,
        sections: {},
        candidates: [],
        sources: []
      });
    }

    return send(res, 200, {
      requestedName: query,
      genericName,
      brandName,
      strength: sections.strength,
      dosageForm,
      route,
      manufacturer: fda?.manufacturer || "",
      sections,
      label: {
        title,
        url: labelUrl,
        setId: bestLabel?.setid || fda?.setId || ""
      },
      sources,
      candidates,
      note:
        "Data is retrieved from public U.S. medicine-label and NLM drug terminology sources. Availability varies by medicine, manufacturer, formulation and country. Strengths listed are product records found, not a recommendation to use every strength. Missing clinical information is not guessed. Verify local product authorization and prescribing guidance."
    });
  } catch (error) {
    return send(res, 500, {
      error: "Medicine search is temporarily unavailable. Please try again."
    });
  }
};
