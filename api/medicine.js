
const FDA_URL = "https://api.fda.gov/drug/label.json";

const FIELDS = {
  indications: "indications_and_usage",
  contraindications: "contraindications",
  adultDose: "dosage_and_administration",
  sideEffects: "adverse_reactions",
  mechanismOfAction: "mechanism_of_action",
  warnings: "warnings_and_cautions",
  interactions: "drug_interactions",
  pediatricUse: "pediatric_use"
};

function text(value) {
  if (!value) return "";
  if (Array.isArray(value)) return value.join("\n\n");
  return String(value);
}

function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function getOpenFDA(record) {
  return record.openfda || {};
}

function getIngredients(record) {
  const fda = getOpenFDA(record);
  return unique((fda.substance_name || []).map(x => String(x).trim()));
}

function getActiveIngredients(record) {
  return unique((record.active_ingredient || []).map(x => String(x).trim()));
}

function isBrandMatch(record, query) {
  const brands = getOpenFDA(record).brand_name || [];
  const q = normalize(query);

  return brands.some(name => {
    const n = normalize(name);
    return n === q || n.startsWith(q + " ");
  });
}

function isSingleIngredientMatch(record, query) {
  const ingredients = getIngredients(record);
  const q = normalize(query);

  if (ingredients.length === 1) {
    return normalize(ingredients[0]).includes(q);
  }

  if (ingredients.length > 1) return false;

  // Conservative fallback when structured ingredient data is absent.
  const active = getActiveIngredients(record);

  if (active.length !== 1) return false;

  const activeText = normalize(active[0]);
  return activeText.includes(q);
}

function isCombination(record) {
  const ingredients = getIngredients(record);

  if (ingredients.length > 1) return true;

  const active = getActiveIngredients(record);
  if (active.length > 1) return true;

  const fda = getOpenFDA(record);
  const generic = (fda.generic_name || []).join(" ");

  return /\band\b|\bwith\b|\bplus\b|\//i.test(generic);
}

function getStrength(record) {
  const active = getActiveIngredients(record);
  if (active.length) return active.join("; ");

  const fda = getOpenFDA(record);
  return (fda.generic_name || []).join("; ");
}

function getForm(record) {
  return unique(getOpenFDA(record).dosage_form || []).join(", ");
}

function getRoute(record) {
  return unique(getOpenFDA(record).route || []).join(", ");
}

function getManufacturer(record) {
  return unique(getOpenFDA(record).manufacturer_name || []).join(", ");
}

function getClass(record) {
  const fda = getOpenFDA(record);

  return unique([
    ...(fda.pharm_class_epc || []),
    ...(fda.pharm_class_cs || [])
  ]).join("\n");
}

function getBrand(record) {
  return unique(getOpenFDA(record).brand_name || []).join(", ");
}

function getGeneric(record) {
  return unique(getOpenFDA(record).generic_name || []).join(", ");
}

function getLabelTitle(record) {
  return (
    text(record.openfda?.brand_name?.[0]) ||
    text(record.openfda?.generic_name?.[0]) ||
    "Medicine label"
  );
}

function getLabelURL(record) {
  const setId = record.openfda?.spl_set_id?.[0];

  if (!setId) return "";

  return "https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=" +
    encodeURIComponent(setId);
}

function extractPediatricDose(record) {
  const dosage = text(record.dosage_and_administration);
  const pediatric = text(record.pediatric_use);

  const paragraphs = dosage
    .split(/\n+|(?<=\.)\s+(?=[A-Z])/)
    .map(x => x.trim())
    .filter(x =>
      /\b(pediatric|paediatric|children|child|infant|neonate|years of age|mg\/kg|mcg\/kg)\b/i.test(x)
    );

  const result = unique([
    ...paragraphs,
    pediatric
  ]);

  return result.join("\n\n");
}

function productSummary(record) {
  return {
    brandName: getBrand(record),
    genericName: getGeneric(record),
    strength: getStrength(record),
    dosageForm: getForm(record),
    route: getRoute(record),
    manufacturer: getManufacturer(record),
    combination: isCombination(record),
    labelTitle: getLabelTitle(record),
    labelURL: getLabelURL(record),
    setId: record.openfda?.spl_set_id?.[0] || ""
  };
}

async function searchFDA(query) {
  const searches = [
    `active_ingredient:"${query}"`,
    `openfda.substance_name:"${query}"`,
    `openfda.generic_name:"${query}"`,
    `openfda.brand_name:"${query}"`
  ];

  const results = await Promise.all(
    searches.map(async search => {
      try {
        const url = new URL(FDA_URL);
        url.searchParams.set("search", search);
        url.searchParams.set("limit", "30");

        const response = await fetch(url.toString());

        if (!response.ok) return [];

        const data = await response.json();
        return data.results || [];
      } catch {
        return [];
      }
    })
  );

  const seen = new Set();
  const records = [];

  for (const record of results.flat()) {
    const id =
      record.openfda?.spl_set_id?.[0] ||
      record.id ||
      JSON.stringify(record.openfda || {});

    if (!seen.has(id)) {
      seen.add(id);
      records.push(record);
    }
  }

  return records;
}

function selectProducts(records, query) {
  const brandMatches = records.filter(record =>
    isBrandMatch(record, query)
  );

  // A specifically requested brand may legitimately be a combination drug.
  if (brandMatches.length) return brandMatches;

  // A generic ingredient search must not return combination products.
  return records.filter(record =>
    !isCombination(record) &&
    isSingleIngredientMatch(record, query)
  );
}

function makeResponse(query, record, products) {
  const sections = {};

  for (const [key, field] of Object.entries(FIELDS)) {
    sections[key] = text(record[field]);
  }

  sections.childDose = extractPediatricDose(record);
  sections.mechanism = sections.mechanismOfAction;

  sections.drugClass = getClass(record);
  sections.strength = getStrength(record);
  sections.dosageForm = getForm(record);

  const labelURL = getLabelURL(record);
  const setId = record.openfda?.spl_set_id?.[0] || "";

  return {
    requestedName: query,
    genericName: getGeneric(record),
    brandName: getBrand(record),
    strength: getStrength(record),
    dosageForm: getForm(record),
    route: getRoute(record),
    manufacturer: getManufacturer(record),

    sections,

    label: {
      title: getLabelTitle(record),
      url: labelURL,
      setId
    },

    sources: [
      {
        name: "openFDA Drug Label",
        url: "https://open.fda.gov/apis/drug/label/",
        type: "official drug labeling"
      },
      ...(labelURL ? [{
        name: "DailyMed",
        url: labelURL,
        type: "product label"
      }] : [])
    ],

    products: products.slice(0, 20).map(productSummary),

    candidates: products.slice(0, 20).map(productSummary),

    note:
      "Information is taken from the selected product label. " +
      "Different strengths and dosage forms must be checked separately. " +
      "This information is not a substitute for professional clinical judgment."
  };
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const query = String(req.query.q || "").trim();

  if (!query) {
    return res.status(400).json({
      error: "Please enter a medicine name."
    });
  }

  if (query.length > 100) {
    return res.status(400).json({
      error: "Medicine name is too long."
    });
  }

  try {
    const records = await searchFDA(query);

    if (!records.length) {
      return res.status(404).json({
        error: "No matching medicine label was found.",
        requestedName: query
      });
    }

    const products = selectProducts(records, query);

    if (!products.length) {
      return res.status(404).json({
        error: "No verified single-ingredient product match was found. Try the exact brand name or another medicine name.",
        requestedName: query
      });
    }

    const requestedSetId = String(req.query.setid || "");

    const selected = requestedSetId
      ? products.find(p =>
          p.openfda?.spl_set_id?.includes(requestedSetId)
        )
      : products[0];

    if (!selected) {
      return res.status(404).json({
        error: "The selected product label was not found.",
        requestedName: query
      });
    }

    return res.status(200).json(
      makeResponse(query, selected, products)
    );

  } catch (error) {
    console.error("Medicine API error:", error);

    return res.status(500).json({
      error: "Medicine service temporarily unavailable.",
      detail: "Please try again later."
    });
  }
};
