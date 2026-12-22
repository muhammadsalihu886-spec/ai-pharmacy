
const FDA_LABEL_URL = "https://api.fda.gov/drug/label.json";
const FDA_NDC_URL = "https://api.fda.gov/drug/ndc.json";
const RXCLASS_URL = "https://rxnav.nlm.nih.gov/REST/rxclass/class/byDrugName.json";

const SOURCES = [
  "FDA Drug Labels — https://open.fda.gov/apis/drug/label/",
  "FDA National Drug Code — https://open.fda.gov/apis/drug/ndc/",
  "DailyMed — https://dailymed.nlm.nih.gov/"
];

function clean(value) {
  if (!value) return "";
  if (Array.isArray(value)) value = value.join(" ");
  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function first(value) {
  return Array.isArray(value) ? clean(value[0]) : clean(value);
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function getOpenFDA(label) {
  return label?.openfda || {};
}

function getGeneric(label) {
  const fda = getOpenFDA(label);
  return first(fda.generic_name) ||
    first(fda.substance_name) ||
    first(label?.generic_name);
}

function getBrand(label) {
  return first(getOpenFDA(label).brand_name) ||
    first(label?.brand_name);
}

function getIngredients(label) {
  const fda = getOpenFDA(label);
  return unique([
    ...(fda.substance_name || []),
    ...(fda.generic_name || [])
  ].map(clean));
}

function getSection(label, keys) {
  for (const key of keys) {
    const value = label?.[key];
    if (value) return first(value);
  }
  return "";
}

function extractSubsection(text, headingPattern, nextPattern) {
  if (!text) return "";

  const heading = text.search(headingPattern);
  if (heading < 0) return "";

  const remaining = text.slice(heading);
  const next = remaining.slice(1).search(nextPattern);

  return clean(next < 0
    ? remaining
    : remaining.slice(0, next + 1));
}

function getDoseSections(text) {
  const adult = extractSubsection(
    text,
    /\b2\.\d+\s+(?:recommended\s+)?dosage.{0,100}\badults?\b/i,
    /\b2\.\d+\s+[A-Z]/i
  );

  const child = extractSubsection(
    text,
    /\b2\.\d+\s+(?:recommended\s+)?dosage.{0,100}\b(?:pediatric|children|child)\b/i,
    /\b2\.\d+\s+[A-Z]/i
  );

  return { adult, child };
}

function getAdultDose(label) {
  const text = getSection(label, ["dosage_and_administration"]);
  if (!text) return "Not specified in the selected label.";

  const sections = getDoseSections(text);

  if (sections.adult) return sections.adult;

  const combined = text.match(
    /\b2\.\d+\s+[^.]{0,180}\b(?:adults?|pediatric|children)\b/i
  );

  if (combined) {
    const start = combined.index;
    const next = text.slice(start + 1).search(/\b2\.\d+\s+[A-Z]/i);
    return clean(next < 0 ? text.slice(start) : text.slice(start, start + next + 1));
  }

  return "See the selected label for dosage instructions.";
}

function getChildDose(label) {
  const text = getSection(label, ["dosage_and_administration"]);
  if (!text) return "Not specified in the selected label.";

  const sections = getDoseSections(text);

  if (sections.child) return sections.child;

  const combined = text.match(
    /\b2\.\d+\s+[^.]{0,180}\b(?:pediatric|children|child)\b/i
  );

  if (combined) {
    const start = combined.index;
    const next = text.slice(start + 1).search(/\b2\.\d+\s+[A-Z]/i);
    return clean(next < 0 ? text.slice(start) : text.slice(start, start + next + 1));
  }

  const pediatric = getSection(label, ["pediatric_use"]);
  if (pediatric) return pediatric;

  return "Not specified in the selected label.";
}

function getMechanism(label) {
  const direct = getSection(label, ["mechanism_of_action"]);
  if (direct) return direct;

  const clinical = getSection(label, ["clinical_pharmacology"]);
  const mechanism = extractSubsection(
    clinical,
    /\b12\.1\s+Mechanism of Action\b/i,
    /\b12\.\d+\s+[A-Z]/
  );

  return mechanism || "Not specified in the selected label.";
}

function getStrength(label) {
  const text = getSection(label, ["dosage_forms_and_strengths"]);
  if (!text) return "";

  const matches = text.match(
    /\b\d+(?:\.\d+)?\s*(?:mg|mcg|micrograms?|g|gram|mEq|units?)(?:\s*\/\s*\d+(?:\.\d+)?\s*(?:mL|ml|L))?\b/gi
  ) || [];

  return unique(matches.map(x => clean(x))).join("; ");
}

function getDosageForm(label) {
  const fda = getOpenFDA(label);
  return first(fda.dosage_form) ||
    first(label?.dosage_forms_and_strengths)
      .replace(/^\d+\s+DOSAGE FORMS AND STRENGTHS\s*/i, "")
      .split(/[.;]/)[0];
}

function getRoute(label) {
  return first(getOpenFDA(label).route);
}

function getManufacturer(label) {
  return first(getOpenFDA(label).manufacturer_name);
}

function getLabelTitle(label) {
  return first(label?.openfda?.brand_name) ||
    first(label?.openfda?.generic_name) ||
    "Medicine label";
}

function getDailyMedUrl(label) {
  const setId = first(label?.openfda?.spl_set_id);
  return setId
    ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${encodeURIComponent(setId)}`
    : "https://dailymed.nlm.nih.gov/";
}

function getDrugClass(name) {
  return fetch(
    `${RXCLASS_URL}?drugName=${encodeURIComponent(name)}`
  )
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      const items = data?.rxclassDrugInfoList?.rxclassDrugInfo || [];
      const classes = unique(items.map(
        x => clean(x?.rxclassMinConceptItem?.className)
      ));
      return classes.slice(0, 4).join("; ");
    })
    .catch(() => "");
}

function getProducts(label) {
  const fda = getOpenFDA(label);
  const ingredients = getIngredients(label);

  return {
    ingredients,
    isCombination: ingredients.length > 1,
    products: []
  };
}

function shortText(text, max = 1800) {
  const value = clean(text);
  if (!value) return "Not specified in the selected label.";
  return value.length > max
    ? value.slice(0, max).trim() + "..."
    : value;
}

async function searchFDA(query) {
  const terms = [
    `openfda.generic_name:"${query}"`,
    `openfda.brand_name:"${query}"`,
    `openfda.substance_name:"${query}"`
  ];

  for (const term of terms) {
    const url = new URL(FDA_LABEL_URL);
    url.searchParams.set("search", term);
    url.searchParams.set("limit", "10");

    try {
      const response = await fetch(url.toString());
      const data = await response.json();

      if (response.ok && data?.results?.length) {
        return data.results;
      }
    } catch (_) {}
  }

  return [];
}

async function searchNDC(query) {
  const url = new URL(FDA_NDC_URL);
  url.searchParams.set(
    "search",
    `brand_name:"${query}" OR generic_name:"${query}"`
  );
  url.searchParams.set("limit", "15");

  try {
    const response = await fetch(url.toString());
    const data = await response.json();
    return response.ok ? data.results || [] : [];
  } catch (_) {
    return [];
  }
}

function makeResponse(query, label, drugClass, ndcProducts) {
  const fda = getOpenFDA(label);
  const productInfo = getProducts(label);

  const indications = getSection(label, ["indications_and_usage"]);
  const contraindications = getSection(label, ["contraindications"]);
  const sideEffects = getSection(label, ["adverse_reactions"]);
  const warnings = getSection(label, [
    "warnings_and_cautions",
    "warnings"
  ]);
  const interactions = getSection(label, ["drug_interactions"]);

  const strength = getStrength(label);
  const dosageForm = getDosageForm(label);

  const products = ndcProducts.slice(0, 10).map(item => ({
    brandName: clean(item.brand_name),
    genericName: clean(item.generic_name),
    strength: unique(
      (item.active_ingredients || []).map(x => clean(x.strength))
    ).join("; "),
    dosageForm: clean(item.dosage_form),
    route: clean(item.route),
    manufacturer: clean(item.labeler_name)
  }));

  return {
    requestedName: query,
    genericName: getGeneric(label),
    brandName: getBrand(label),
    ingredients: productInfo.ingredients,
    isCombination: productInfo.isCombination,

    strength: strength || "Not specified in the selected label.",
    dosageForm: dosageForm || "Not specified in the selected label.",
    route: getRoute(label),
    manufacturer: getManufacturer(label),

    sections: {
      indications: shortText(indications),
      contraindications: shortText(contraindications),
      adultDose: getAdultDose(label),
      childDose: getChildDose(label),
      sideEffects: shortText(sideEffects),
      mechanismOfAction: shortText(getMechanism(label)),
      drugClass: drugClass || "Not identified in the selected sources.",
      warnings: shortText(warnings),
      interactions: shortText(interactions),
      strength: strength || "Not specified in the selected label.",
      dosageForm: dosageForm || "Not specified in the selected label."
    },

    label: {
      title: getLabelTitle(label),
      url: getDailyMedUrl(label),
      setId: first(fda.spl_set_id)
    },

    products,
    sources: [
      ...SOURCES,
      `Selected DailyMed label — ${getDailyMedUrl(label)}`
    ],

    dataNotice:
      "Information is based on available US FDA and DailyMed records. Product availability and approved doses may differ by country. Verify the exact product label before clinical use."
  };
}

export default async function handler(req, res) {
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

  const query = clean(req.query?.q);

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

  try {
    const labels = await searchFDA(query);

    if (!labels.length) {
      return res.status(404).json({
        error: `No matching FDA medicine label found for "${query}".`,
        requestedName: query,
        sources: SOURCES,
        dataNotice:
          "This database mainly covers US FDA records. A medicine may exist in other countries without appearing here."
      });
    }

    const label = labels[0];

    const [drugClass, ndcProducts] = await Promise.all([
      getDrugClass(getGeneric(label) || query),
      searchNDC(query)
    ]);

    return res.status(200).json(
      makeResponse(query, label, drugClass, ndcProducts)
    );

  } catch (error) {
    return res.status(500).json({
      error: "Medicine search failed.",
      details: clean(error?.message || "Unknown server error.")
    });
  }
}
