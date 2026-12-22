
const FDA_LABEL_URL = "https://api.fda.gov/drug/label.json";
const FDA_NDC_URL = "https://api.fda.gov/drug/ndc.json";

const LIMIT = 30;

function clean(value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    return value.map(clean).filter(Boolean).join("\n");
  }
  if (typeof value === "object") return "";
  return String(value).replace(/\s+/g, " ").trim();
}

function norm(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function unique(values) {
  return [...new Set(values.map(clean).filter(Boolean))];
}

function field(record, name) {
  return clean(record?.[name]);
}

function openFDA(record) {
  return record?.openfda || {};
}

function getIngredients(record) {
  const fda = openFDA(record);

  const values = [
    ...(Array.isArray(fda.substance_name) ? fda.substance_name : []),
    ...(Array.isArray(record?.active_ingredient)
      ? record.active_ingredient
      : []),
    ...(Array.isArray(record?.active_ingredient_table)
      ? record.active_ingredient_table
      : [])
  ];

  return unique(values);
}

function getNDCIngredients(product) {
  return unique(
    (product?.active_ingredients || []).map(item => item?.name)
  );
}

function isCombination(record) {
  return getIngredients(record).length > 1;
}

function containsTerm(value, term) {
  const a = norm(value);
  const b = norm(term);

  return !!a && !!b && (
    a === b ||
    a.startsWith(b + " ") ||
    a.includes(" " + b + " ")
  );
}

function matchesIngredient(record, query) {
  const fda = openFDA(record);

  const names = [
    ...(fda.generic_name || []),
    ...(fda.substance_name || []),
    ...(record?.active_ingredient || []),
    ...(record?.active_ingredient_table || [])
  ];

  return names.some(name => containsTerm(name, query));
}

function matchesBrand(record, query) {
  const brands = [
    ...(openFDA(record).brand_name || []),
    ...(record?.brand_name ? [record.brand_name] : [])
  ];

  return brands.some(name => norm(name) === norm(query));
}

function getGeneric(record) {
  const fda = openFDA(record);

  return clean(
    fda.generic_name?.[0] ||
    record?.generic_name ||
    record?.active_ingredient?.[0] ||
    record?.active_ingredient_table?.[0]
  );
}

function getBrand(record) {
  const fda = openFDA(record);

  return clean(
    fda.brand_name?.[0] ||
    record?.brand_name
  );
}

function getLabelTitle(record) {
  return clean(
    record?.openfda?.brand_name?.[0] ||
    record?.openfda?.generic_name?.[0] ||
    record?.brand_name ||
    record?.generic_name ||
    record?.set_id ||
    "Medicine label"
  );
}

function getLabelURL(record) {
  const setId = clean(record?.set_id);
  if (!setId) return "";

  return `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${encodeURIComponent(setId)}`;
}

function getText(record, names) {
  for (const name of names) {
    const value = clean(record?.[name]);
    if (value) return value;
  }
  return "";
}

function extractSection(text, startPattern, stopPattern) {
  if (!text) return "";

  const start = text.search(startPattern);
  if (start < 0) return "";

  const remaining = text.slice(start);
  const stop = remaining.slice(1).search(stopPattern);

  return (stop >= 0
    ? remaining.slice(0, stop + 1)
    : remaining
  ).trim();
}

function getAdultDose(record) {
  const text = field(record, "dosage_and_administration");
  if (!text) return "";

  const adult = extractSection(
    text,
    /(?:^|\n)\s*2\.1\b[^\n]*/i,
    /(?:^|\n)\s*2\.(?:2|3|4|5|6)\b/i
  );

  if (adult) return adult;

  if (/pediatric|children|child dosage/i.test(text)) {
    return "The label contains dosage information, but a separate adult dosage subsection could not be reliably identified. Review the full source label.";
  }

  return text;
}

function getChildDose(record) {
  const text = field(record, "dosage_and_administration");

  const pediatric = extractSection(
    text,
    /(?:^|\n)\s*2\.(?:2|3)\b[^\n]*(?:pediatric|children|child)/i,
    /(?:^|\n)\s*2\.(?:3|4|5|6)\b/i
  );

  if (pediatric) return pediatric;

  const pediatricUse = field(record, "pediatric_use");

  if (pediatricUse) {
    return "Pediatric-use information is available, but a separate pediatric dosage was not reliably identified in the dosage section. " +
      pediatricUse;
  }

  return "Pediatric dosage is not specified in this label.";
}

function getStrengthText(record) {
  return getText(record, [
    "dosage_forms_and_strengths",
    "dosage_forms_and_strengths_table"
  ]);
}

function getDosageForm(record) {
  const fda = openFDA(record);

  const official = clean(fda.dosage_form?.[0]);
  if (official) return official;

  const text = getStrengthText(record);

  if (text) {
    const forms = [
      "extended-release tablets",
      "extended release tablets",
      "delayed-release tablets",
      "oral suspension",
      "oral solution",
      "injection",
      "injectable",
      "capsules",
      "tablets",
      "cream",
      "ointment",
      "syrup",
      "suspension",
      "solution",
      "powder",
      "gel",
      "drops"
    ];

    const found = forms.find(form =>
      new RegExp("\\b" + form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i")
        .test(text)
    );

    if (found) return found;
  }

  return "";
}

function getClass(record) {
  const fda = openFDA(record);

  const official = unique([
    ...(fda.pharm_class_epc || []),
    ...(fda.pharm_class_cs || []),
    ...(fda.pharm_class_moa || []),
    ...(fda.pharm_class_pe || [])
  ]);

  if (official.length) return official.join("; ");

  const evidence = [
    field(record, "description"),
    field(record, "indications_and_usage"),
    field(record, "clinical_pharmacology"),
    field(record, "mechanism_of_action")
  ].join(" ");

  const knownClasses = [
    ["biguanide", /\bbiguanide\b/i],
    ["penicillin antibacterial", /\bpenicillin(?:s)?\b/i],
    ["cephalosporin antibacterial", /\bcephalosporin(?:s)?\b/i],
    ["macrolide antibacterial", /\bmacrolide(?:s)?\b/i],
    ["nonsteroidal anti-inflammatory drug (NSAID)", /\bnonsteroidal anti[\s-]inflammatory\b|\bNSAID\b/i],
    ["selective serotonin reuptake inhibitor (SSRI)", /\bselective serotonin reuptake inhibitor\b|\bSSRI\b/i],
    ["angiotensin-converting enzyme inhibitor (ACE inhibitor)", /\bangiotensin converting enzyme inhibitor\b|\bACE inhibitor\b/i],
    ["beta-adrenergic blocker", /\bbeta[\s-]adrenergic blocking\b|\bbeta blocker\b/i],
    ["statin", /\bHMG-CoA reductase inhibitor\b|\bstatin\b/i]
  ];

  const found = knownClasses
    .filter(([, pattern]) => pattern.test(evidence))
    .map(([name]) => name);

  return unique(found).join("; ");
}

function getRoute(record) {
  const fda = openFDA(record);

  return clean(
    fda.route?.join(", ") ||
    record?.route
  );
}

function getManufacturer(record) {
  const fda = openFDA(record);

  return clean(
    fda.manufacturer_name?.[0] ||
    record?.labeler_name
  );
}

function makeLabelProductMatch(record, ndcProducts) {
  const ndcCodes = openFDA(record).product_ndc || [];

  return ndcProducts.find(product => {
    const code = clean(product?.product_ndc);
    return code && ndcCodes.some(ndc =>
      code === ndc || code.startsWith(ndc + "-") || ndc.startsWith(code + "-")
    );
  });
}

function getNDCStrength(product) {
  if (!product) return "";

  return unique(
    (product.active_ingredients || []).map(item => item?.strength)
  ).join(", ");
}

function getNDCForm(product) {
  return clean(product?.dosage_form);
}

function getNDCProductName(product) {
  return clean(
    product?.brand_name ||
    product?.generic_name
  );
}

function getNDCRoute(product) {
  return clean(
    Array.isArray(product?.route)
      ? product.route.join(", ")
      : product?.route
  );
}

function productSummary(product) {
  const ingredients = getNDCIngredients(product);

  return {
    name: getNDCProductName(product),
    genericName: clean(product?.generic_name),
    brandName: clean(product?.brand_name),
    strength: getNDCStrength(product),
    dosageForm: getNDCForm(product),
    route: getNDCRoute(product),
    productNDC: clean(product?.product_ndc),
    ingredients,
    isCombination: ingredients.length > 1,
    source: "FDA National Drug Code Directory"
  };
}

async function fetchFDA(url) {
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" }
    });

    if (!response.ok) return [];

    const data = await response.json();
    return Array.isArray(data.results) ? data.results : [];
  } catch {
    return [];
  }
}

function makeSearchURL(base, query) {
  return base + "?search=" + encodeURIComponent(query) +
    "&limit=" + LIMIT;
}

async function searchLabels(query) {
  const q = query.replace(/"/g, '\\"');

  const searches = [
    `openfda.generic_name:"${q}"`,
    `openfda.brand_name:"${q}"`,
    `openfda.substance_name:"${q}"`,
    `active_ingredient:"${q}"`
  ];

  const results = await Promise.all(
    searches.map(search =>
      fetchFDA(makeSearchURL(FDA_LABEL_URL, search))
    )
  );

  const all = results.flat();
  const seen = new Set();

  return all.filter(record => {
    const id = clean(record?.set_id) ||
      getLabelTitle(record) + getGeneric(record);

    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function searchNDC(query) {
  const q = query.replace(/"/g, '\\"');

  const searches = [
    `generic_name:"${q}"`,
    `brand_name:"${q}"`,
    `active_ingredients.name:"${q}"`
  ];

  const results = await Promise.all(
    searches.map(search =>
      fetchFDA(makeSearchURL(FDA_NDC_URL, search))
    )
  );

  const all = results.flat();
  const seen = new Set();

  return all.filter(record => {
    const id = clean(record?.product_ndc) +
      clean(record?.brand_name) +
      clean(record?.generic_name);

    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function chooseLabel(records, query) {
  if (!records.length) return null;

  const exactBrands = records.filter(record =>
    matchesBrand(record, query)
  );

  if (exactBrands.length) {
    return exactBrands[0];
  }

  const ingredientMatches = records.filter(record =>
    matchesIngredient(record, query)
  );

  const singleIngredient = ingredientMatches.filter(record =>
    !isCombination(record)
  );

  if (singleIngredient.length) {
    return singleIngredient[0];
  }

  return ingredientMatches[0] || records[0];
}

function chooseNDCProducts(records, query, label) {
  const exactBrand = records.filter(product =>
    norm(product?.brand_name) === norm(query)
  );

  if (exactBrand.length) return exactBrand;

  const ingredientMatches = records.filter(product => {
    const ingredients = getNDCIngredients(product);
    return ingredients.some(name => containsTerm(name, query));
  });

  const labelIngredients = getIngredients(label);
  const singleIngredient = ingredientMatches.filter(product =>
    getNDCIngredients(product).length === 1
  );

  if (labelIngredients.length === 1 && singleIngredient.length) {
    return singleIngredient;
  }

  return ingredientMatches;
}

function makeResponse(query, label, ndcProducts) {
  const fda = openFDA(label);

  const matchedProduct = makeLabelProductMatch(label, ndcProducts);

  const genericName = getGeneric(label);
  const brandName = getBrand(label);
  const ingredients = getIngredients(label);

  const strengthFromNDC = getNDCStrength(matchedProduct);
  const strengthFromLabel = getStrengthText(label);

  const formFromNDC = getNDCForm(matchedProduct);
  const formFromLabel = getDosageForm(label);

  const sections = {
    indications: field(label, "indications_and_usage"),
    contraindications: field(label, "contraindications"),
    adultDose: getAdultDose(label),
    childDose: getChildDose(label),
    sideEffects: getText(label, [
      "adverse_reactions",
      "adverse_reactions_table"
    ]),
    mechanismOfAction: getText(label, [
      "mechanism_of_action"
    ]),
    drugClass: getClass(label),
    warnings: getText(label, [
      "warnings_and_cautions",
      "warnings"
    ]),
    interactions: field(label, "drug_interactions"),
    strength: strengthFromNDC || strengthFromLabel,
    dosageForm: formFromNDC || formFromLabel
  };

  const products = ndcProducts.map(productSummary);

  return {
    requestedName: query,
    genericName,
    brandName,
    ingredients,
    isCombination: ingredients.length > 1,
    strength: sections.strength,
    dosageForm: sections.dosageForm,
    route: getNDCRoute(matchedProduct) || getRoute(label),
    manufacturer: getManufacturer(label),

    sections,

    label: {
      title: getLabelTitle(label),
      url: getLabelURL(label),
      setId: clean(label?.set_id)
    },

    selectedProduct: matchedProduct
      ? productSummary(matchedProduct)
      : null,

    products,
    candidates: products,

    sources: [
      {
        name: "FDA Drug Label",
        url: "https://open.fda.gov/apis/drug/label/"
      },
      {
        name: "FDA National Drug Code Directory",
        url: "https://open.fda.gov/apis/drug/ndc/"
      },
      {
        name: "DailyMed",
        url: getLabelURL(label)
      }
    ],

    dataNotice:
      "Information is extracted from US FDA drug labels and NDC records. Product availability, approved indications and labeling may differ by country. Always verify the exact product and current local prescribing information."
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "Method not allowed. Use GET."
    });
  }

  const query = clean(req.query?.q || req.query?.name);

  if (!query) {
    return res.status(400).json({
      error: "Enter a medicine name.",
      example: "/api/medicine?q=Metformin"
    });
  }

  if (query.length > 100) {
    return res.status(400).json({
      error: "Medicine name is too long."
    });
  }

  try {
    const [labels, ndcRecords] = await Promise.all([
      searchLabels(query),
      searchNDC(query)
    ]);

    const label = chooseLabel(labels, query);

    if (!label) {
      return res.status(404).json({
        requestedName: query,
        error: "No matching FDA drug label was found.",
        suggestions:
          "Try the generic name, exact brand name, or active ingredient.",
        sources: [
          "https://open.fda.gov/apis/drug/label/",
          "https://open.fda.gov/apis/drug/ndc/"
        ]
      });
    }

    const selectedNDC = chooseNDCProducts(
      ndcRecords,
      query,
      label
    );

    const response = makeResponse(
      query,
      label,
      selectedNDC
    );

    return res.status(200).json(response);

  } catch (error) {
    return res.status(500).json({
      error: "Medicine search failed.",
      message: clean(error?.message) || "Unexpected server error."
    });
  }
};
