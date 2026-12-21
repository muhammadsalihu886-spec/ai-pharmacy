
const FDA_URL = "https://api.fda.gov/drug/label.json";
const DAILYMED_URL = "https://dailymed.nlm.nih.gov/dailymed/services/v2";
const RXCLASS_URL = "https://rxnav.nlm.nih.gov/REST/rxclass/class/byDrugName.json";

function clean(value) {
  if (!value) return "";
  if (Array.isArray(value)) value = value.join("\n");
  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function firstValue(...values) {
  for (const value of values) {
    const result = clean(value);
    if (result) return result;
  }
  return "";
}

async function getJSON(url) {
  const response = await fetch(url);
  if (!response.ok) return null;
  return response.json();
}

async function getText(url) {
  const response = await fetch(url);
  if (!response.ok) return "";
  return response.text();
}

// Extract sections from DailyMed's official XML label.
function extractSections(xml) {
  const sections = [];
  const tokens = /<section\b[^>]*>|<\/section>/gi;
  const stack = [];
  let match;

  while ((match = tokens.exec(xml)) !== null) {
    if (match[0].startsWith("</")) {
      const start = stack.pop();

      if (start !== undefined && stack.length === 0) {
        const block = xml.slice(start, tokens.lastIndex);
        const opening = block.match(/^<section\b[^>]*>/i)?.[0] || "";
        const code = block.match(/<code\b[^>]*displayName=["']([^"']+)["']/i);
        const title = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

        sections.push({
          name: clean(code?.[1] || title?.[1] || ""),
          text: clean(block)
        });
      }
    } else {
      stack.push(match.index);
    }
  }

  return sections;
}

function findSection(sections, words) {
  for (const section of sections) {
    const name = section.name.toLowerCase();
    if (words.some(word => name.includes(word))) {
      return section.text;
    }
  }
  return "";
}

function pediatricFromDosage(text) {
  if (!text) return "";

  const parts = text.split(/(?<=[.!?])\s+/);
  const matches = parts.filter(part =>
    /\b(pediatric|paediatric|children|child|infant|neonat|adolescent|mg\/kg)\b/i.test(part)
  );

  return matches.join(" ").trim();
}

function adultFromDosage(text) {
  if (!text) return "";

  const parts = text.split(/(?<=[.!?])\s+/);
  const matches = parts.filter(part =>
    /\b(adult|adults|usual dose|recommended dose|initial dose|maximum dose)\b/i.test(part)
  );

  return matches.join(" ").trim();
}

async function getDailyMed(name) {
  try {
    const url =
      `${DAILYMED_URL}/spls.json?drug_name=${encodeURIComponent(name)}` +
      `&name_type=generic&pagesize=10`;

    const result = await getJSON(url);
    const labels = result?.data || [];

    if (!labels.length) return {};

    // Try labels until a useful one is found.
    for (const label of labels.slice(0, 5)) {
      if (!label.setid) continue;

      const xml = await getText(
        `${DAILYMED_URL}/spls/${encodeURIComponent(label.setid)}.xml`
      );

      if (!xml) continue;

      const sections = extractSections(xml);
      if (!sections.length) continue;

      const dosage = findSection(sections, [
        "dosage and administration",
        "dosage"
      ]);

      const pediatric = findSection(sections, [
        "pediatric use",
        "paediatric use"
      ]);

      const contraindications = findSection(sections, [
        "contraindications"
      ]);

      const indications = findSection(sections, [
        "indications and usage",
        "indications"
      ]);

      const adverse = findSection(sections, [
        "adverse reactions",
        "side effects"
      ]);

      const clinical = findSection(sections, [
        "clinical pharmacology",
        "mechanism of action"
      ]);

      return {
        indications,
        contraindications,
        dosage: dosage,
        adultDose: adultFromDosage(dosage),
        childDose: firstValue(
          pediatricFromDosage(dosage),
          pediatric
        ),
        sideEffects: adverse,
        clinical
      };
    }
  } catch (error) {
    console.error("DailyMed error:", error.message);
  }

  return {};
}

async function getFDA(name) {
  try {
    const query = `openfda.generic_name:"${name}"`;
    const url =
      `${FDA_URL}?search=${encodeURIComponent(query)}&limit=10`;

    const result = await getJSON(url);
    return result?.results || [];
  } catch (error) {
    console.error("FDA error:", error.message);
    return [];
  }
}

async function getDrugClass(name) {
  try {
    const url = `${RXCLASS_URL}?drugName=${encodeURIComponent(name)}`;
    const result = await getJSON(url);

    const items = result?.rxclassDrugInfoList?.rxclassDrugInfo || [];

    const classes = items
      .map(item => item?.rxclassMinConceptItem?.className)
      .filter(Boolean);

    const unique = [...new Set(classes)];

    return {
      drugClass: unique.join(", "),
      mechanismClassifications: unique.join(", ")
    };
  } catch (error) {
    console.error("RxClass error:", error.message);
    return {};
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const name = String(req.query.name || "").trim();

  if (!name) {
    return res.status(400).json({
      error: "Please enter a medicine name."
    });
  }

  try {
    const [fdaRecords, daily, classes] = await Promise.all([
      getFDA(name),
      getDailyMed(name),
      getDrugClass(name)
    ]);

    const fda = fdaRecords[0] || {};

    const fdaClass = fda.openfda || {};

    const drugClass = firstValue(
      classes.drugClass,
      fdaClass.pharm_class_epc,
      fdaClass.pharm_class_cs
    );

    const mechanism = firstValue(
      fda.mechanism_of_action,
      daily.clinical
    );

    const indications = firstValue(
      fda.indications_and_usage,
      daily.indications
    );

    const contraindications = firstValue(
      fda.contraindications,
      daily.contraindications
    );

    const adultDose = firstValue(
      daily.adultDose,
      daily.dosage,
      fda.dosage_and_administration
    );

    const childDose = firstValue(
      daily.childDose,
      fda.pediatric_use
    );

    const sideEffects = firstValue(
      fda.adverse_reactions,
      daily.sideEffects
    );

    const data = {
      medicine: name,
      drugClass,
      mechanismClassifications: firstValue(
        classes.mechanismClassifications,
        fdaClass.pharm_class_moa
      ),
      mechanismOfAction: mechanism,
      indications,
      contraindications,
      adultDose,
      childDose,
      sideEffects,
      sources: [
        "DailyMed",
        "openFDA",
        "RxClass"
      ]
    };

    const found = Object.values(data).some(
      value => typeof value === "string" && value.length > 0
    );

    if (!found) {
      return res.status(404).json({
        error: "No reliable medicine information was found for this name."
      });
    }

    return res.status(200).json(data);

  } catch (error) {
    console.error("Medicine API error:", error);

    return res.status(500).json({
      error: "Unable to retrieve medicine information. Please try again."
    });
  }
}
