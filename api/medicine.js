
const FDA_URL = "https://api.fda.gov/drug/label.json";
const RX_URL = "https://rxnav.nlm.nih.gov/REST";
const DM_URL = "https://dailymed.nlm.nih.gov/dailymed/services/v2";

const KEYS = [
  "indications", "contraindications", "adultDose", "childDose",
  "sideEffects", "mechanismOfAction", "drugClass",
  "warnings", "interactions"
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
  if (Array.isArray(value)) {
    return value.map(clean).filter(Boolean).join("\n\n");
  }
  if (value == null) return "";
  return String(value).replace(/\s+/g, " ").trim();
};

const norm = value => clean(value)
  .toLowerCase()
  .normalize("NFKD")
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const uniq = values => [...new Set(values.filter(Boolean))];

async function request(url, type = "json", ms = 14000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: type === "xml"
          ? "application/xml,text/xml"
          : "application/json"
      }
    });

    if (!response.ok) return null;

    return type === "xml"
      ? await response.text()
      : await response.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function decodeXML(value) {
  return String(value || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([\da-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    );
}

function xmlText(value) {
  return decodeXML(
    String(value || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|paragraph|item|list|title|td|th)>/gi, "\n")
      .replace(/<[^>]*>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function parseSections(xml) {
  const result = [];
  const tagPattern = /<section\b[^>]*>|<\/section\s*>/gi;
  const stack = [];
  let match;

  while ((match = tagPattern.exec(xml || ""))) {
    if (/^<section\b/i.test(match[0])) {
      stack.push(match.index);
      continue;
    }

    if (!stack.length) continue;

    const start = stack.pop();
    const block = xml.slice(start, tagPattern.lastIndex);

    const titleMatch = block.match(
      /<title\b[^>]*>([\s\S]*?)<\/title>/i
    );

    const heading = titleMatch
      ? xmlText(titleMatch[1])
      : "";

    const body = xmlText(
      block.replace(
        /<title\b[^>]*>[\s\S]*?<\/title>/i,
        " "
      )
    );

    if (heading || body) {
      result.push({
        heading: norm(heading),
        text: body
      });
    }
  }

  return result;
}

const SECTION_PATTERNS = {
  indications: [
    /indications? and usage/,
    /^uses?$/,
    /^purpose$/
  ],
  contraindications: [/contraindications?/],
  adultDose: [
    /dosage and administration/,
    /administration and dosage/
  ],
  childDose: [
    /pediatric use/,
    /dosage in pediatric patients/,
    /children.*dosage/
  ],
  sideEffects: [
    /adverse reactions?/,
    /side effects?/
  ],
  mechanismOfAction: [/mechanism of action/],
  warnings: [
    /warnings? and precautions?/,
    /^warnings?$/,
    /boxed warning/
  ],
  interactions: [/drug interactions?/]
};

function sectionsFromXML(xml) {
  const blocks = parseSections(xml);
  const output = {};

  for (const [key, patterns] of Object.entries(SECTION_PATTERNS)) {
    const matches = blocks.filter(block =>
      patterns.some(pattern => pattern.test(block.heading))
    );

    output[key] = uniq(
      matches.map(block => block.text).filter(Boolean)
    ).join("\n\n");
  }

  return output;
}

function extractFDA(record) {
  if (!record) return null;

  const source = record.openfda || {};
  const sections = {};

  for (const [key, fields] of Object.entries(FIELD_MAP)) {
    sections[key] = uniq(
      fields.flatMap(field => {
        const value = record[field];
        return Array.isArray(value)
          ? value
          : value ? [value] : [];
      }).map(clean)
    ).join("\n\n");
  }

  sections.drugClass = uniq([
    ...(source.pharm_class_epc || []),
    ...(source.pharm_class_cs || []),
    ...(source.pharm_class_pe || [])
  ]).join("; ");

  if (
    !sections.mechanismOfAction &&
    Array.isArray(source.pharm_class_moa) &&
    source.pharm_class_moa.length
  ) {
    sections.mechanismOfAction =
      "FDA pharmacologic mechanism class: " +
      source.pharm_class_moa.join("; ") +
      ". This is a class descriptor, not a complete molecular mechanism.";
  }

  return {
    sections,
    genericName: clean(source.generic_name),
    brandName: clean(source.brand_name),
    dosageForm: clean(source.dosage_form),
    route: clean(source.route),
    manufacturer: clean(source.manufacturer_name),
    setId: clean(record.set_id),
    effectiveDate: clean(record.effective_time)
  };
}

async function rxNormSearch(name) {
  const encoded = encodeURIComponent(name);

  const [direct, approximate] = await Promise.all([
    request(`${RX_URL}/drugs.json?name=${encoded}&expand=psn`),
    request(
      `${RX_URL}/approximateTerm.json?term=${encoded}&maxEntries=12`
    )
  ]);

  const groups =
    direct?.drugGroup?.conceptGroup || [];

  const properties = [];

  for (const group of groups) {
    for (const item of group.conceptProperties || []) {
      properties.push(item);
    }
  }

  const approximateItems =
    approximate?.approximateGroup?.candidate || [];

  const ids = uniq([
    ...properties.map(item => item.rxcui),
    ...approximateItems.map(item => item.rxcui)
  ]).slice(0, 12);

  return { properties, ids };
}

async function dailyMedByRxcui(rxcui) {
  const result = await request(
    `${DM_URL}/spls.json?rxcui=${encodeURIComponent(rxcui)}&pagesize=20&page=1`
  );

  return result?.data || [];
}

async function getDailyMedCandidates(ids) {
  const groups = await Promise.all(
    ids.slice(0, 8).map(dailyMedByRxcui)
  );

  const seen = new Set();

  return groups.flat().filter(item => {
    const id = item.setid || item.set_id;

    if (!id || seen.has(id)) return false;

    seen.add(id);
    return true;
  });
}

function isCombination(text) {
  const value = norm(text);

  return (
    value.includes(" / ") ||
    /\bwith\b/.test(value) ||
    /\band\b/.test(value) ||
    /\+\s*\d/.test(text || "") ||
    /\d+\s*\/\s*\d+/.test(text || "")
  );
}

function labelScore(label, query) {
  const title = clean(label.title || label.name);
  const titleNorm = norm(title);
  const queryNorm = norm(query);

  let score = 0;

  if (titleNorm === queryNorm) score += 100;
  if (titleNorm.startsWith(queryNorm + " ")) score += 80;
  if (titleNorm.includes(queryNorm)) score += 45;

  if (isCombination(title)) score -= 100;

  if (/tablet|capsule|oral|suspension|solution/i.test(title)) {
    score += 5;
  }

  return score;
}

async function loadLabel(label) {
  const setid = label.setid || label.set_id;
  if (!setid) return null;

  const xml = await request(
    `${DM_URL}/spls/${encodeURIComponent(setid)}.xml`,
    "xml",
    18000
  );

  if (!xml) return null;

  return {
    label,
    setid,
    sections: sectionsFromXML(xml)
  };
}

async function fdaSearch(query) {
  const encoded = quoteTerm(query);

  const terms = [
    `openfda.generic_name:"${encoded}"`,
    `openfda.brand_name:"${encoded}"`,
    `active_ingredient:"${encoded}"`
  ];

  const results = await Promise.all(
    terms.map(term =>
      request(
        `${FDA_URL}?search=${encodeURIComponent(term)}&limit=30`
      )
    )
  );

  const records = [];
  const seen = new Set();

  for (const result of results) {
    for (const record of result?.results || []) {
      const id = record.set_id ||
        JSON.stringify(record.openfda || {});

      if (!seen.has(id)) {
        seen.add(id);
        records.push(record);
      }
    }
  }

  const queryNorm = norm(query);

  return records
    .map(record => {
      const source = record.openfda || {};
      const generics = (source.generic_name || []).map(norm);
      const brands = (source.brand_name || []).map(norm);

      let score = 0;

      if (generics.includes(queryNorm)) score += 120;
      if (brands.includes(queryNorm)) score += 100;

      if (generics.some(x => x.startsWith(queryNorm + " "))) {
        score += 50;
      }

      if (brands.some(x => x.startsWith(queryNorm + " "))) {
        score += 35;
      }

      const genericText = generics.join(" ");

      if (isCombination(genericText)) score -= 100;

      return { record, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(item => item.record)
    .slice(0, 5);
}

function quoteTerm(value) {
  return String(value || "")
    .replace(/\\/g, " ")
    .replace(/"/g, " ")
    .trim();
}

async function rxClassSearch(query) {
  const data = await request(
    `${RX_URL}/rxclass/class/byDrugName.json?drugName=${encodeURIComponent(query)}`
  );

  const items =
    data?.rxclassDrugInfoList?.rxclassDrugInfo || [];

  const classes = items
    .map(item => item.rxclassMinConceptItem || {})
    .filter(item => item.className)
    .map(item => ({
      name: item.className,
      type: item.classType || ""
    }));

  return uniq(
    classes
      .filter(item =>
        ["EPC", "CHEM", "ATC1", "ATC2", "ATC3", "ATC4", "VA", "MOA"]
          .includes(item.type)
      )
      .map(item => item.name)
  );
}

function extractForm(text) {
  const value = clean(text).toLowerCase();

  const forms = [
    ["extended-release tablet", /extended.?release.*tablet|tablet.*extended.?release/],
    ["delayed-release tablet", /delayed.?release.*tablet/],
    ["tablet", /\btablet(s)?\b/],
    ["capsule", /\bcapsule(s)?\b/],
    ["oral suspension", /\bsuspension\b/],
    ["oral solution", /\bsolution\b/],
    ["syrup", /\bsyrup\b/],
    ["injection", /\binjection\b|\binjectable\b/],
    ["cream", /\bcream\b/],
    ["ointment", /\bointment\b/],
    ["gel", /\bgel\b/],
    ["eye drops", /ophthalmic.*solution|eye drops/],
    ["ear drops", /otic.*solution|ear drops/],
    ["inhalation", /inhalation|inhaler/],
    ["powder", /\bpowder\b/]
  ];

  const found = forms.find(([, pattern]) => pattern.test(value));
  return found ? found[0] : "";
}

function extractRoute(text) {
  const value = clean(text).toLowerCase();

  if (/\boral\b/.test(value)) return "ORAL";
  if (/intravenous|\biv\b/.test(value)) return "INTRAVENOUS";
  if (/intramuscular|\bim\b/.test(value)) return "INTRAMUSCULAR";
  if (/subcutaneous/.test(value)) return "SUBCUTANEOUS";
  if (/ophthalmic/.test(value)) return "OPHTHALMIC";
  if (/otic/.test(value)) return "OTIC";
  if (/topical/.test(value)) return "TOPICAL";
  if (/inhalation/.test(value)) return "INHALATION";
  if (/rectal/.test(value)) return "RECTAL";
  if (/vaginal/.test(value)) return "VAGINAL";

  return "";
}

function splitPediatricDose(text) {
  if (!text) return "";

  const patterns = [
    /(?:pediatric patients?|children|infants|neonates)[\s\S]{0,4500}/gi,
    /(?:patients aged|patients less than|aged \d+ months)[\s\S]{0,2500}/gi
  ];

  const matches = [];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text))) {
      matches.push(match[0]);
    }
  }

  return uniq(matches).join("\n\n");
}

function mergeSections(primary, secondary) {
  const output = {};

  for (const key of KEYS) {
    output[key] = uniq([
      clean(primary?.[key]),
      clean(secondary?.[key])
    ]).join("\n\n");
  }

  return output;
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );
  res.setHeader(
    "Cache-Control",
    "s-maxage=900, stale-while-revalidate=3600"
  );
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type"
  );

  return res.end(JSON.stringify(body));
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, OPTIONS"
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type"
  );

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  if (req.method !== "GET") {
    return send(res, 405, {
      error: "Only GET is supported."
    });
  }

  const query = clean(
    req.query && (req.query.q || req.query.name)
  );

  if (!query || query.length > 100) {
    return send(res, 400, {
      error: "Enter a medicine name (maximum 100 characters)."
    });
  }

  try {
    const [rx, fdaRecords, drugClasses] = await Promise.all([
      rxNormSearch(query),
      fdaSearch(query),
      rxClassSearch(query)
    ]);

    const dailyMedRecords = await getDailyMedCandidates(rx.ids);

    const loaded = await Promise.all(
      dailyMedRecords.slice(0, 12).map(loadLabel)
    );

    const validLabels = loaded.filter(Boolean);

    validLabels.sort(
      (a, b) =>
        labelScore(b.label, query) -
        labelScore(a.label, query)
    );

    const bestLabel = validLabels[0] || null;

    const fda = fdaRecords
      .map(extractFDA)
      .find(Boolean) || null;

    const sections = mergeSections(
      bestLabel?.sections,
      fda?.sections
    );

    if (!sections.childDose) {
      sections.childDose = splitPediatricDose(
        sections.adultDose
      );
    }

    if (!sections.drugClass && drugClasses.length) {
      sections.drugClass = drugClasses.join("; ");
    }

    const title = clean(
      bestLabel?.label?.title ||
      bestLabel?.label?.name
    );

    const genericName =
      fda?.genericName ||
      rx.properties.find(item =>
        item.name && !/\[[^\]]+\]/.test(item.name)
      )?.name ||
      "";

    const brandName =
      fda?.brandName || "";

    const dosageForm =
      fda?.dosageForm ||
      extractForm(title) ||
      "";

    const route =
      fda?.route ||
      extractRoute(title) ||
      "";

    const labelUrl = bestLabel
      ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${bestLabel.setid}`
      : fda?.setId
        ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${fda.setId}`
        : null;

    const hasInformation = Object.values(sections).some(Boolean);

    if (!hasInformation && !genericName && !rx.properties.length) {
      return send(res, 404, {
        requestedName: query,
        error: `No matching medicine record was found for "${query}". Try its generic name or active ingredient.`,
        sections: {},
        candidates: []
      });
    }

    const sources = [];

    if (bestLabel) {
      sources.push({
        name: "DailyMed / U.S. National Library of Medicine",
        url: labelUrl,
        product: title
      });
    }

    if (fda) {
      sources.push({
        name: "openFDA drug labeling",
        url: "https://open.fda.gov/apis/drug/label/"
      });
    }

    if (drugClasses.length) {
      sources.push({
        name: "RxClass / U.S. National Library of Medicine",
        url: "https://lhncbc.nlm.nih.gov/RxNav/APIs/RxClassAPIs.html"
      });
    }

    sources.push({
      name: "RxNorm / U.S. National Library of Medicine",
      url: "https://rxnav.nlm.nih.gov/"
    });

    const candidates = rx.properties
      .slice(0, 15)
      .map(item => ({
        name: item.name,
        rxcui: item.rxcui,
        termType: item.tty,
        combination: isCombination(item.name)
      }));

    return send(res, 200, {
      requestedName: query,
      genericName,
      brandName,
      dosageForm,
      route,
      manufacturer: fda?.manufacturer || "",
      sections,
      label: labelUrl,
      sources,
      candidates,
      note:
        "Information is retrieved from available U.S. drug-label and RxNorm sources. Coverage is not worldwide or exhaustive. The selected label may differ by manufacturer, strength, formulation and country. Missing clinical information is not guessed. Verify the exact product and current local prescribing guidance before clinical use."
    });
  } catch (error) {
    return send(res, 500, {
      error: "Medicine search is temporarily unavailable. Please try again."
    });
  }
};
