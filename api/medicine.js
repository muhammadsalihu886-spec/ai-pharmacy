const FDA_URL = "https://api.fda.gov/drug/label.json";
const DAILYMED_URL = "https://dailymed.nlm.nih.gov/dailymed/services/v2";

const SECTION_FIELDS = {
  indications: ["indications_and_usage", "purpose", "uses"],
  contraindications: ["contraindications"],
  adultDose: ["dosage_and_administration"],
  childDose: ["pediatric_use"],
  sideEffects: ["adverse_reactions"],
  mechanismOfAction: ["mechanism_of_action", "clinical_pharmacology"],
  warnings: ["warnings_and_cautions", "warnings", "boxed_warning"],
  interactions: ["drug_interactions"],
};

const clean = (value) => {
  if (Array.isArray(value)) value = value.join("\n\n");
  if (value == null) return "";
  return String(value).replace(/\s+/g, " ").trim();
};

function decodeXml(value) {
  return String(value || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) =>
      String.fromCodePoint(Number(n))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16))
    );
}

function xmlText(xml) {
  return decodeXml(
    String(xml || "")
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|paragraph|item|tr|td|th|list|title)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function getSectionBlocks(xml) {
  const source = String(xml || "");
  const blocks = [];
  const tag = /<section\b[^>]*>|<\/section\s*>/gi;
  let match;
  const stack = [];

  while ((match = tag.exec(source))) {
    if (/^<section\b/i.test(match[0])) {
      stack.push({ start: match.index });
    } else if (stack.length) {
      const opened = stack.pop();

      if (stack.length === 0) {
        const block = source.slice(opened.start, tag.lastIndex);
        const titleMatch = block.match(
          /<title\b[^>]*>([\s\S]*?)<\/title>/i
        );

        const title = titleMatch
          ? xmlText(titleMatch[1])
          : "";

        const text = xmlText(
          block.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, " ")
        );

        if (title || text) blocks.push({ title, text });
      }
    }
  }

  return blocks;
}

function findSectionText(blocks, patterns) {
  const found = [];

  for (const block of blocks) {
    const heading = block.title.toLowerCase();

    if (patterns.some((pattern) => pattern.test(heading))) {
      const value = clean(block.text);
      if (value && !found.includes(value)) found.push(value);
    }
  }

  return found.join("\n\n");
}

function extractDailyMedSections(xml) {
  const blocks = getSectionBlocks(xml);

  const patterns = {
    indications: [
      /indications? and usage/,
      /^uses?$/,
      /^purpose$/,
    ],
    contraindications: [/contraindications?/],
    adultDose: [
      /dosage and administration/,
      /administration and dosage/,
    ],
    childDose: [/pediatric use/],
    sideEffects: [
      /adverse reactions?/,
      /side effects?/,
    ],
    mechanismOfAction: [/mechanism of action/],
    warnings: [
      /warnings? and precautions?/,
      /^warnings?$/,
      /boxed warning/,
    ],
    interactions: [/drug interactions?/],
  };

  const result = {};

  for (const [key, regexes] of Object.entries(patterns)) {
    result[key] = findSectionText(blocks, regexes);
  }

  if (!result.mechanismOfAction) {
    const clinical = findSectionText(
      blocks,
      [/clinical pharmacology/]
    );

    const match = clinical.match(
      /(?:mechanism of action|mechanism)[:.\s]+([\s\S]{0,5000})/i
    );

    if (match) {
      result.mechanismOfAction = clean(match[1]);
    }
  }

  return result;
}

async function fetchJson(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/json, application/xml, text/xml",
      },
    });

    if (!response.ok) return null;

    return await response.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  );

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/xml, text/xml",
      },
    });

    if (!response.ok) return "";

    return await response.text();
  } catch (_) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

function normalizeName(value) {
  return clean(value)
    .toLowerCase()
    .replace(
      /\b(tablets?|capsules?|oral suspension|suspension|solution|injection|cream|ointment|for oral use)\b/g,
      " "
    )
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function hasCombinationIntent(query) {
  return /\b(and|with|clavulanate|clavulanic|sulfamethoxazole|trimethoprim|piperacillin|tazobactam|levodopa|carbidopa)\b|[+/]/i.test(
    query
  );
}

function ingredientNames(record) {
  const ofda = record.openfda || {};

  return [
    ...(record.active_ingredient || []),
    ...(ofda.generic_name || []),
    ...(ofda.substance_name || []),
  ]
    .join(" ; ")
    .toLowerCase();
}

function isCombinationRecord(record) {
  const ingredients = ingredientNames(record);

  if (!ingredients) return false;

  if (/\b(and|plus)\b|;|\//i.test(ingredients)) {
    return true;
  }

  const distinct = ingredients
    .split(/[;,/]|\band\b|\bplus\b/i)
    .map(normalizeName)
    .filter(Boolean);

  return new Set(distinct).size > 1;
}

function recordScore(record, query, queryIsCombination) {
  const q = normalizeName(query);
  const ofda = record.openfda || {};

  const generics = (ofda.generic_name || []).map(normalizeName);
  const brands = (ofda.brand_name || []).map(normalizeName);
  const title = normalizeName(record.title || "");

  const combo = isCombinationRecord(record);

  if (!q) return -100;

  if (!queryIsCombination && combo) {
    return -100;
  }

  let score = 0;

  if (generics.includes(q)) score += 100;
  if (brands.includes(q)) score += 95;
  if (title === q) score += 80;

  if (generics.some((name) => name.includes(q))) {
    score += 45;
  }

  if (brands.some((name) => name.includes(q))) {
    score += 40;
  }

  if (title.includes(q)) score += 20;

  if (record.effective_time) score += 1;

  return score;
}

async function searchFDA(query) {
  const safe = query.replace(/["\\]/g, " ").trim();

  const searches = [
    `openfda.generic_name:"${safe}"`,
    `openfda.brand_name:"${safe}"`,
    `active_ingredient:"${safe}"`,
  ];

  const responses = await Promise.all(
    searches.map((search) =>
      fetchJson(
        `${FDA_URL}?search=${encodeURIComponent(search)}&limit=30`
      )
    )
  );

  const all = [];

  for (const response of responses) {
    for (const record of (response && response.results) || []) {
      if (
        !all.some(
          (item) =>
            item.set_id &&
            item.set_id === record.set_id
        )
      ) {
        all.push(record);
      }
    }
  }

  const combinationIntent = hasCombinationIntent(query);

  return all
    .map((record) => ({
      record,
      score: recordScore(
        record,
        query,
        combinationIntent
      ),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.record)[0] || null;
}

async function searchDailyMed(query) {
  const combinationIntent = hasCombinationIntent(query);

  const params = new URLSearchParams({
    drug_name: query,
    pagesize: "30",
    page: "1",
  });

  const response = await fetchJson(
    `${DAILYMED_URL}/spls.json?${params.toString()}`
  );

  const labels = (response && response.data) || [];
  const q = normalizeName(query);

  const ranked = labels
    .map((label) => {
      const title = normalizeName(label.title || "");

      let score =
        title === q
          ? 100
          : title.startsWith(q)
          ? 70
          : title.includes(q)
          ? 40
          : 0;

      const titleHasMultipleIngredients =
        /\b(and|with)\b|[+/]/i.test(label.title || "");

      if (!combinationIntent && titleHasMultipleIngredients) {
        score -= 100;
      }

      return { label, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  for (const item of ranked.slice(0, 8)) {
    const xml = await fetchText(
      `${DAILYMED_URL}/spls/${encodeURIComponent(
        item.label.setid
      )}.xml`
    );

    if (!xml) continue;

    const sections = extractDailyMedSections(xml);

    const useful = Object.values(sections).some(Boolean);

    if (useful) {
      return {
        label: item.label,
        sections,
      };
    }
  }

  return null;
}

function pick(record, fields) {
  for (const field of fields) {
    const value = clean(record[field]);

    if (value) return value;
  }

  return "";
}

function mapFDA(record) {
  if (!record) return null;

  const ofda = record.openfda || {};
  const sections = {};

  for (const [key, fields] of Object.entries(SECTION_FIELDS)) {
    sections[key] = pick(record, fields);
  }

  const genericName =
    clean(ofda.generic_name) ||
    clean(record.active_ingredient);

  const brandName =
    clean(ofda.brand_name) ||
    clean(record.title);

  const classParts = [
    ...(ofda.pharm_class_epc || []),
    ...(ofda.pharm_class_cs || []),
  ];

  const mechanism = pick(record, ["mechanism_of_action"]);

  if (mechanism) {
    sections.mechanismOfAction = mechanism;
  } else if (
    ofda.pharm_class_moa &&
    ofda.pharm_class_moa.length
  ) {
    sections.mechanismOfAction =
      "The label provides a pharmacologic mechanism class, " +
      "but not a full drug-specific mechanism description: " +
      ofda.pharm_class_moa.join("; ");
  }

  sections.drugClass = classParts.join("; ");

  return {
    genericName,
    brandName,
    sections,
    label: record.set_id
      ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${record.set_id}`
      : "",
    effectiveDate: record.effective_time || "",
    manufacturer: clean(ofda.manufacturer_name),
    dosageForm: clean(ofda.dosage_form),
    route: clean(ofda.route),
  };
}

function mergeSections(primary, secondary) {
  const merged = {};

  const keys = [
    "indications",
    "contraindications",
    "adultDose",
    "childDose",
    "sideEffects",
    "mechanismOfAction",
    "drugClass",
    "warnings",
    "interactions",
  ];

  for (const key of keys) {
    const a = clean(primary && primary[key]);
    const b = clean(secondary && secondary[key]);

    merged[key] = a || b;
  }

  if (merged.adultDose && !merged.childDose) {
    const pediatric = merged.adultDose.match(
      /(?:pediatric|children|child|infant)[\s\S]{0,3500}/i
    );

    if (pediatric) {
      merged.childDose = pediatric[0];
    }
  }

  return merged;
}

function responseHandler(res, status, body) {
  res.status(status);
  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );
  res.setHeader(
    "Cache-Control",
    "s-maxage=3600, stale-while-revalidate=86400"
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

  return res.send(JSON.stringify(body));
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
    return res.status(204).end();
  }

  if (req.method !== "GET") {
    return responseHandler(res, 405, {
      error: "Only GET requests are supported.",
    });
  }

  const query = clean(
    req.query && (req.query.q || req.query.name)
  );

  if (!query) {
    return responseHandler(res, 400, {
      error: "Enter a medicine name to search.",
    });
  }

  if (query.length > 100) {
    return responseHandler(res, 400, {
      error: "Medicine name is too long.",
    });
  }

  try {
    const [fdaRecord, dailyMed] = await Promise.all([
      searchFDA(query),
      searchDailyMed(query),
    ]);

    const fda = mapFDA(fdaRecord);

    const dailymedSections = dailyMed
      ? dailyMed.sections
      : {};

    const sections = mergeSections(
      dailymedSections,
      fda && fda.sections
    );

    const labelTitle =
      dailyMed &&
      dailyMed.label &&
      dailyMed.label.title;

    const genericName =
      (fda && fda.genericName) || "";

    const brandName =
      (fda && fda.brandName) ||
      labelTitle ||
      "";

    const labelUrl = dailyMed
      ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${dailyMed.label.setid}`
      : (fda && fda.label) || "";

    const hasData = Object.values(sections).some(
      (value) => clean(value)
    );

    if (!hasData) {
      return responseHandler(res, 404, {
        requestedName: query,
        error:
          `No reliable drug label was found for "${query}". ` +
          "Try the generic name, brand name, or exact combination name.",
        sections: {},
        sources: [],
      });
    }

    const sources = [];

    if (dailyMed) {
      sources.push({
        name: "DailyMed (U.S. National Library of Medicine)",
        url: labelUrl,
        product: labelTitle || "Selected product label",
      });
    }

    if (fda) {
      sources.push({
        name: "openFDA drug product labeling",
        url: "https://open.fda.gov/apis/drug/label/",
        effectiveDate: fda.effectiveDate || "",
      });
    }

    return responseHandler(res, 200, {
      requestedName: query,
      genericName,
      brandName,
      dosageForm: (fda && fda.dosageForm) || "",
      route: (fda && fda.route) || "",
      manufacturer: (fda && fda.manufacturer) || "",
      sections,
      label: labelUrl || null,
      sources,
      note:
        "Information is taken from the selected U.S. product " +
        "label(s), where available. Labels differ by country, " +
        "manufacturer, strength, and dosage form. Confirm the " +
        "exact product label and local prescribing guidance " +
        "before clinical use. Missing information is not inferred.",
    });
  } catch (error) {
    return responseHandler(res, 500, {
      error:
        "The medicine information service is temporarily unavailable. Please try again.",
      detail:
        process.env.NODE_ENV === "development"
          ? String(error)
          : undefined,
    });
  }
};