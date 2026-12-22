
const FDA_URL = "https://api.fda.gov/drug/label.json";
const RX_URL = "https://rxnav.nlm.nih.gov/REST";
const DM_URL = "https://dailymed.nlm.nih.gov/dailymed/services/v2";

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

const clean = v =>
  Array.isArray(v)
    ? v.map(clean).filter(Boolean).join("\n\n")
    : v == null
      ? ""
      : String(v).replace(/\s+/g, " ").trim();

const norm = v =>
  clean(v).toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const uniq = a => [...new Set(a.filter(Boolean))];

async function getJSON(url, ms = 12000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);

  try {
    const r = await fetch(url, {
      signal: c.signal,
      headers: { Accept: "application/json" }
    });

    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function getText(url, ms = 16000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);

  try {
    const r = await fetch(url, {
      signal: c.signal,
      headers: { Accept: "application/xml,text/xml" }
    });

    if (!r.ok) return "";
    return await r.text();
  } catch (_) {
    return "";
  } finally {
    clearTimeout(t);
  }
}

function decode(s) {
  return String(s || "")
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

function xmlToText(s) {
  return decode(
    String(s || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|paragraph|item|list|title|td|th)>/gi, "\n")
      .replace(/<[^>]*>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

// Reads parent and nested SPL sections.
function parseSections(xml) {
  const out = [];
  const re = /<section\b[^>]*>|<\/section\s*>/gi;
  const stack = [];
  let m;

  while ((m = re.exec(xml || ""))) {
    if (/^<section\b/i.test(m[0])) {
      stack.push(m.index);
    } else if (stack.length) {
      const start = stack.pop();
      const block = xml.slice(start, re.lastIndex);

      const tm = block.match(
        /<title\b[^>]*>([\s\S]*?)<\/title>/i
      );

      const heading = tm ? xmlToText(tm[1]) : "";
      const body = xmlToText(
        block.replace(
          /<title\b[^>]*>[\s\S]*?<\/title>/i,
          " "
        )
      );

      if (heading || body) {
        out.push({
          heading: norm(heading),
          text: body
        });
      }
    }
  }

  return out;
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
  const result = {};

  for (const [key, patterns] of Object.entries(SECTION_PATTERNS)) {
    const matches = blocks.filter(b =>
      patterns.some(p => p.test(b.heading))
    );

    result[key] = uniq(
      matches.map(b => b.text).filter(Boolean)
    ).join("\n\n");
  }

  return result;
}

function extractFDA(record) {
  if (!record) return null;

  const of = record.openfda || {};
  const sections = {};

  for (const [key, fields] of Object.entries(FIELD_MAP)) {
    sections[key] = uniq(
      fields.flatMap(f =>
        Array.isArray(record[f])
          ? record[f]
          : record[f]
            ? [record[f]]
            : []
      ).map(clean)
    ).join("\n\n");
  }

  const classes = uniq([
    ...(of.pharm_class_epc || []),
    ...(of.pharm_class_cs || []),
    ...(of.pharm_class_pe || [])
  ]);

  sections.drugClass = classes.join("; ");

  if (
    !sections.mechanismOfAction &&
    of.pharm_class_moa &&
    of.pharm_class_moa.length
  ) {
    sections.mechanismOfAction =
      "FDA pharmacologic mechanism class: " +
      of.pharm_class_moa.join("; ") +
      ". This is a class descriptor, not necessarily a complete molecular mechanism.";
  }

  return {
    sections,
    genericName: clean(of.generic_name),
    brandName: clean(of.brand_name),
    dosageForm: clean(of.dosage_form),
    route: clean(of.route),
    manufacturer: clean(of.manufacturer_name),
    rxcui: clean(of.rxcui),
    effectiveDate: clean(record.effective_time),
    setId: clean(record.set_id)
  };
}

// Search ingredient names, brands and combination medicines.
async function rxNormSearch(name) {
  const encoded = encodeURIComponent(name);

  const [direct, approx] = await Promise.all([
    getJSON(`${RX_URL}/drugs.json?name=${encoded}&expand=psn`),
    getJSON(
      `${RX_URL}/approximateTerm.json?term=${encoded}&maxEntries=12`
    )
  ]);

  const props = [];
  const groups =
    direct &&
    direct.drugGroup &&
    direct.drugGroup.conceptGroup || [];

  for (const g of groups) {
    for (const p of g.conceptProperties || []) {
      props.push(p);
    }
  }

  const approxItems =
    approx &&
    approx.approximateGroup &&
    approx.approximateGroup.candidate || [];

  const rxcuis = uniq([
    ...props.map(p => p.rxcui),
    ...approxItems.map(x => x.rxcui)
  ]).slice(0, 12);

  return { props, rxcuis };
}

// Find product labels through their RxNorm identifiers.
async function dailyMedByRxcui(rxcui) {
  const data = await getJSON(
    `${DM_URL}/spls.json?rxcui=${encodeURIComponent(rxcui)}&pagesize=20&page=1`
  );

  return (data && data.data) || [];
}

async function dailyMedCandidates(rxcuis) {
  const all = await Promise.all(
    rxcuis.slice(0, 8).map(dailyMedByRxcui)
  );

  const seen = new Set();

  return all.flat().filter(x => {
    const id = x.setid || x.set_id;

    if (!id || seen.has(id)) return false;

    seen.add(id);
    return true;
  }).slice(0, 12);
}

function quoteTerm(s) {
  return String(s)
    .replace(/\\/g, " ")
    .replace(/"/g, " ")
    .trim();
}

async function fdaSearch(query, rxcuis) {
  const terms = [];

  for (const id of rxcuis.slice(0, 4)) {
    terms.push(`openfda.rxcui:"${quoteTerm(id)}"`);
  }

  const q = quoteTerm(query);

  terms.push(
    `openfda.generic_name:"${q}"`,
    `openfda.brand_name:"${q}"`,
    `active_ingredient:"${q}"`
  );

  const results = await Promise.all(
    terms.map(term =>
      getJSON(
        `${FDA_URL}?search=${encodeURIComponent(term)}&limit=20`
      )
    )
  );

  const records = [];
  const seen = new Set();

  for (const result of results) {
    for (const r of (result && result.results) || []) {
      const id = r.set_id ||
        JSON.stringify(r.openfda || {});

      if (!seen.has(id)) {
        seen.add(id);
        records.push(r);
      }
    }
  }

  const qn = norm(query);

  const score = r => {
    const of = r.openfda || {};
    const generics = (of.generic_name || []).map(norm);
    const brands = (of.brand_name || []).map(norm);
    const rx = (of.rxcui || []).map(String);

    let n = 0;

    if (generics.includes(qn)) n += 100;
    if (brands.includes(qn)) n += 95;

    if (generics.some(x => x.includes(qn))) n += 35;
    if (brands.some(x => x.includes(qn))) n += 30;

    if (rxcuis.some(x => rx.includes(String(x)))) {
      n += 80;
    }

    return n;
  };

  return records
    .map(r => ({ r, s: score(r) }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map(x => x.r)
    .slice(0, 5);
}

function merge(a, b) {
  const out = {};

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

  for (const k of keys) {
    out[k] = uniq([
      clean(a && a[k]),
      clean(b && b[k])
    ]).join("\n\n");
  }

  return out;
}

function splitPediatricDose(adultDose) {
  if (!adultDose) return "";

  const matches = [];
  const re =
    /(?:pediatric(?: patients| use| dosage| dosing)?|children(?: and infants)?|infants|patients under \d+ years)[\s\S]{0,5000}/gi;

  let m;

  while ((m = re.exec(adultDose))) {
    matches.push(m[0]);
  }

  return uniq(matches).join("\n\n");
}

function send(res, status, body) {
  res.statusCode = status;

  res.setHeader(
    "Content-Type",
    "application/json; charset=utf-8"
  );

  res.setHeader(
    "Cache-Control",
    "s-maxage=1800, stale-while-revalidate=86400"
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
    const rx = await rxNormSearch(query);

    const [labels, fdaRecords] = await Promise.all([
      dailyMedCandidates(rx.rxcuis),
      fdaSearch(query, rx.rxcuis)
    ]);

    const labelResults = await Promise.all(
      labels.slice(0, 5).map(async label => {
        const setid = label.setid || label.set_id;

        const xml = await getText(
          `${DM_URL}/spls/${encodeURIComponent(setid)}.xml`
        );

        if (!xml) return null;

        return {
          label,
          sections: sectionsFromXML(xml),
          setid
        };
      })
    );

    const validLabels = labelResults.filter(Boolean);

    const bestLabel =
      validLabels.find(x =>
        Object.values(x.sections).some(Boolean)
      ) ||
      validLabels[0] ||
      null;

    const fda = fdaRecords
      .map(extractFDA)
      .find(Boolean) || null;

    const sections = merge(
      bestLabel && bestLabel.sections,
      fda && fda.sections
    );

    if (!sections.childDose) {
      sections.childDose = splitPediatricDose(
        sections.adultDose
      );
    }

    const rxNames = rx.props
      .map(p => p.name)
      .filter(Boolean);

    const selectedTitle =
      bestLabel &&
      (bestLabel.label.title || bestLabel.label.name) || "";

    const genericName =
      (fda && fda.genericName) ||
      rxNames.find(n => !/\[[^\]]+\]/.test(n)) ||
      "";

    const brandName =
      (fda && fda.brandName) ||
      selectedTitle ||
      "";

    const labelUrl = bestLabel
      ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${bestLabel.setid}`
      : (fda && fda.setId)
        ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${fda.setId}`
        : null;

    const hasInfo = Object.values(sections).some(Boolean);

    if (!hasInfo && !rxNames.length) {
      return send(res, 404, {
        requestedName: query,
        error:
          `No matching medicine record was found for "${query}". Try the generic name, brand name, or active ingredient.`,
        sections: {},
        candidates: []
      });
    }

    const sources = [];

    if (bestLabel) {
      sources.push({
        name: "DailyMed / U.S. National Library of Medicine",
        url: labelUrl,
        product: selectedTitle
      });
    }

    if (fda) {
      sources.push({
        name: "openFDA drug labeling",
        url: "https://open.fda.gov/apis/drug/label/"
      });
    }

    if (rxNames.length) {
      sources.push({
        name: "RxNorm / U.S. National Library of Medicine",
        url: "https://rxnav.nlm.nih.gov/"
      });
    }

    const candidates = rx.props
      .slice(0, 15)
      .map(p => ({
        name: p.name,
        rxcui: p.rxcui,
        termType: p.tty
      }));

    return send(res, 200, {
      requestedName: query,
      genericName,
      brandName,
      dosageForm: (fda && fda.dosageForm) || "",
      route: (fda && fda.route) || "",
      manufacturer: (fda && fda.manufacturer) || "",
      sections,
      label: labelUrl,
      sources,
      candidates,
      note:
        "Search is expanded through RxNorm, DailyMed and openFDA. Coverage is not worldwide or exhaustive. Labels may be country-, manufacturer-, strength- and formulation-specific. Missing clinical information is not guessed. Verify the exact local product label and current clinical guidance before use."
    });
  } catch (e) {
    return send(res, 500, {
      error:
        "Medicine search is temporarily unavailable. Please try again."
    });
  }
};
