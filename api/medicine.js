// PHARMA AI — MEDICINE API
// Sources: DailyMed (NLM) and openFDA
// No external npm packages required.

const DAILYMED = "https://dailymed.nlm.nih.gov/dailymed/services/v2";
const FDA = "https://api.fda.gov/drug/label.json";

function clean(value) {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(clean).filter(Boolean).join("\n\n");
  return String(value).replace(/\s+/g, " ").trim();
}

async function getJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json();
}

async function getText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.text();
}

function decodeXml(s) {
  return String(s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function readSplSections(xml) {
  const tokens = String(xml || "").match(/<[^>]+>|[^<]+/g) || [];
  const stack = [];
  const found = [];
  let inTitle = false;

  for (const token of tokens) {
    if (/^<\s*section\b/i.test(token)) {
      stack.push({ title: "", text: "" });
      inTitle = false;
      continue;
    }

    if (/^<\s*\/\s*section\s*>/i.test(token)) {
      const item = stack.pop();
      if (item) {
        const title = clean(item.title);
        const text = clean(item.text);
        if (title || text) found.push({ title, text });
      }
      inTitle = false;
      continue;
    }

    if (/^<\s*title\b/i.test(token)) {
      inTitle = true;
      continue;
    }

    if (/^<\s*\/\s*title\s*>/i.test(token)) {
      inTitle = false;
      continue;
    }

    if (token.startsWith("<")) continue;

    const current = stack[stack.length - 1];
    if (!current) continue;

    const value = decodeXml(token);
    if (inTitle) current.title += " " + value;
    else current.text += " " + value;
  }

  return found;
}

function findSection(sections, pattern) {
  const item = sections.find(s => pattern.test(s.title));
  return item ? item.text : "";
}

function mapDailyMed(sections) {
  return {
    indications: findSection(sections, /indications.*usage/i),
    contraindications: findSection(sections, /contraindications/i),
    adultDose: findSection(sections, /dosage.*administration/i),
    childDose: findSection(sections, /pediatric/i),
    sideEffects: findSection(sections, /adverse reactions/i),
    mechanismOfAction: findSection(sections, /mechanism of action/i),
    drugClass: findSection(sections, /pharmacologic class/i),
    warnings: findSection(sections, /warnings|precautions/i),
    interactions: findSection(sections, /drug interactions/i)
  };
}

async function searchDailyMed(query) {
  const url =
    DAILYMED +
    "/spls.json?drug_name=" +
    encodeURIComponent(query) +
    "&name_type=both&pagesize=50&page=1";

  const data = await getJson(url);
  const rows = Array.isArray(data.data) ? data.data : [];

  for (const row of rows.slice(0, 8)) {
    const id = row.setid;
    if (!id) continue;

    try {
      const xml = await getText(DAILYMED + "/spls/" + id + ".xml");
      const sections = readSplSections(xml);
      const mapped = mapDailyMed(sections);

      if (Object.values(mapped).some(Boolean)) {
        return {
          mapped,
          title: clean(row.title),
          setid: id,
          url: "https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=" + id
        };
      }
    } catch (_) {}
  }

  return null;
}

function mapFDA(record) {
  const get = (...keys) => {
    for (const key of keys) {
      const value = record[key];
      if (value && clean(value)) return clean(value);
    }
    return "";
  };

  const of = record.openfda || {};
  const classes = [
    ...(of.pharm_class_epc || []),
    ...(of.pharm_class_moa || []),
    ...(of.pharm_class_cs || [])
  ];

  return {
    indications: get("indications_and_usage"),
    contraindications: get("contraindications"),
    adultDose: get("dosage_and_administration"),
    childDose: get("pediatric_use"),
    sideEffects: get("adverse_reactions"),
    mechanismOfAction: get("mechanism_of_action"),
    drugClass: [...new Set(classes)].join("; "),
    warnings: get("warnings_and_cautions", "warnings", "precautions"),
    interactions: get("drug_interactions")
  };
}async function searchFDA(query) {
  const fields = ["brand_name", "generic_name", "substance_name"];

  for (const field of fields) {
    const term = field + ':"' + query.replace(/["\\]/g, "") + '"';
    const url = FDA + "?search=" + encodeURIComponent(term) + "&limit=100";

    try {
      const data = await getJson(url);
      if (data.results && data.results.length) {
        return data.results[0];
      }
    } catch (_) {}
  }

  return null;
}

function mergeSections(primary, fallback) {
  const keys = [
    "indications",
    "contraindications",
    "adultDose",
    "childDose",
    "sideEffects",
    "mechanismOfAction",
    "drugClass",
    "warnings",
    "interactions"
  ];

  const result = {};

  for (const key of keys) {
    result[key] =
      clean(primary && primary[key]) ||
      clean(fallback && fallback[key]) ||
      "";
  }

  return result;
}

function show(value, section) {
  return value ||
    "No verified " + section + " information was found in the retrieved label.";
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Method not allowed. Use GET."
    });
  }

  const query = clean(req.query && (req.query.q || req.query.name));

  if (!query) {
    return res.status(400).json({
      error: "Enter a medicine name."
    });
  }

  if (query.length > 100) {
    return res.status(400).json({
      error: "Medicine name is too long."
    });
  }

  const results = await Promise.allSettled([
    searchDailyMed(query),
    searchFDA(query)
  ]);

  const daily =
    results[0].status === "fulfilled" ? results[0].value : null;

  const fdaRecord =
    results[1].status === "fulfilled" ? results[1].value : null;

  if (!daily && !fdaRecord) {
    return res.status(404).json({
      requestedName: query,
      error: 'No matching medicine label was found for "' + query + '". Try its generic or exact brand name.',
      sections: {}
    });
  }

  const fda = fdaRecord ? mapFDA(fdaRecord) : {};
  const dailySections = daily ? daily.mapped : {};
  const sections = mergeSections(dailySections, fda);

  const openfda =
    fdaRecord && fdaRecord.openfda ? fdaRecord.openfda : {};

  const genericName =
    clean((openfda.generic_name || [])[0]);

  const brandName =
    clean((openfda.brand_name || [])[0]) ||
    (daily ? daily.title : "");

  return res.status(200).json({
    requestedName: query,
    genericName,
    brandName,

    sections: {
      indications: show(sections.indications, "indications"),
      contraindications: show(sections.contraindications, "contraindications"),
      adultDose: show(sections.adultDose, "adult dosage"),
      childDose: show(sections.childDose, "pediatric dosage"),
      sideEffects: show(sections.sideEffects, "side effects"),
      mechanismOfAction: show(sections.mechanismOfAction, "mechanism of action"),
      drugClass: show(sections.drugClass, "drug classification"),
      warnings: show(sections.warnings, "warnings"),
      interactions: show(sections.interactions, "drug interactions")
    },

    label: daily ? {
      title: daily.title,
      url: daily.url
    } : null,

    sources: [
      ...(daily ? [{
        name: "DailyMed / NLM",
        url: daily.url
      }] : []),

      ...(fdaRecord ? [{
        name: "openFDA Drug Labels",
        url: "https://open.fda.gov/apis/drug/label/"
      }] : [])
    ],

    note: "Dosage depends on the exact medicine, strength, formulation, indication and patient. Always verify against the product label and appropriate clinical guidance."
  });
};async function searchFDA(query) {
  const fields = ["brand_name", "generic_name", "substance_name"];

  for (const field of fields) {
    const term = field + ':"' + query.replace(/["\\]/g, "") + '"';
    const url = FDA + "?search=" + encodeURIComponent(term) + "&limit=100";

    try {
      const data = await getJson(url);
      if (data.results && data.results.length) {
        return data.results[0];
      }
    } catch (_) {}
  }

  return null;
}

function mergeSections(primary, fallback) {
  const keys = [
    "indications",
    "contraindications",
    "adultDose",
    "childDose",
    "sideEffects",
    "mechanismOfAction",
    "drugClass",
    "warnings",
    "interactions"
  ];

  const result = {};

  for (const key of keys) {
    result[key] =
      clean(primary && primary[key]) ||
      clean(fallback && fallback[key]) ||
      "";
  }

  return result;
}

function show(value, section) {
  return value ||
    "No verified " + section + " information was found in the retrieved label.";
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=600");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Method not allowed. Use GET."
    });
  }

  const query = clean(req.query && (req.query.q || req.query.name));

  if (!query) {
    return res.status(400).json({
      error: "Enter a medicine name."
    });
  }

  if (query.length > 100) {
    return res.status(400).json({
      error: "Medicine name is too long."
    });
  }

  const results = await Promise.allSettled([
    searchDailyMed(query),
    searchFDA(query)
  ]);

  const daily =
    results[0].status === "fulfilled" ? results[0].value : null;

  const fdaRecord =
    results[1].status === "fulfilled" ? results[1].value : null;

  if (!daily && !fdaRecord) {
    return res.status(404).json({
      requestedName: query,
      error: 'No matching medicine label was found for "' + query + '". Try its generic or exact brand name.',
      sections: {}
    });
  }

  const fda = fdaRecord ? mapFDA(fdaRecord) : {};
  const dailySections = daily ? daily.mapped : {};
  const sections = mergeSections(dailySections, fda);

  const openfda =
    fdaRecord && fdaRecord.openfda ? fdaRecord.openfda : {};

  const genericName =
    clean((openfda.generic_name || [])[0]);

  const brandName =
    clean((openfda.brand_name || [])[0]) ||
    (daily ? daily.title : "");

  return res.status(200).json({
    requestedName: query,
    genericName,
    brandName,

    sections: {
      indications: show(sections.indications, "indications"),
      contraindications: show(sections.contraindications, "contraindications"),
      adultDose: show(sections.adultDose, "adult dosage"),
      childDose: show(sections.childDose, "pediatric dosage"),
      sideEffects: show(sections.sideEffects, "side effects"),
      mechanismOfAction: show(sections.mechanismOfAction, "mechanism of action"),
      drugClass: show(sections.drugClass, "drug classification"),
      warnings: show(sections.warnings, "warnings"),
      interactions: show(sections.interactions, "drug interactions")
    },

    label: daily ? {
      title: daily.title,
      url: daily.url
    } : null,

    sources: [
      ...(daily ? [{
        name: "DailyMed / NLM",
        url: daily.url
      }] : []),

      ...(fdaRecord ? [{
        name: "openFDA Drug Labels",
        url: "https://open.fda.gov/apis/drug/label/"
      }] : [])
    ],

    note: "Dosage depends on the exact medicine, strength, formulation, indication and patient. Always verify against the product label and appropriate clinical guidance."
  });
};