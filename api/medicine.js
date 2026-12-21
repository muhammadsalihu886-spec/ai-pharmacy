
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (req.method === "OPTIONS") return res.status(200).end();

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const name = String(req.query.name || "").trim();

  if (!name) {
    return res.status(400).json({ error: "Enter medicine name" });
  }

  try {
    const queryName = name.toLowerCase() === "paracetamol"
      ? "acetaminophen"
      : name;

    const url = "https://api.fda.gov/drug/label.json?" +
      new URLSearchParams({
        search: `openfda.generic_name:"${queryName}"`,
        limit: "5"
      });

    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || !data.results?.length) {
      return res.status(404).json({
        error: "No FDA label found for this medicine"
      });
    }

    const labels = data.results;

    function getField(key) {
      for (const label of labels) {
        if (label[key]?.length) return label[key];
      }
      return [];
    }

    const drugClasses = [];
    const moa = [];

    for (const label of labels) {
      drugClasses.push(...(label.openfda?.pharm_class_epc || []));
      drugClasses.push(...(label.openfda?.pharm_class_cs || []));
      drugClasses.push(...(label.openfda?.pharm_class_moa || []));
      moa.push(...(label.mechanism_of_action || []));
    }

    return res.status(200).json({
      medicine: name,

      drugClass: [...new Set(drugClasses)],
      mechanismOfAction: [...new Set(moa)],

      indications: getField("indications_and_usage"),
      contraindications: getField("contraindications"),

      adultDose: getField("dosage_and_administration"),
      childDose: getField("pediatric_use"),

      sideEffects: getField("adverse_reactions"),

      dosageNote:
        "Dosage instructions are shown from official labels. Check the exact formulation, indication, age, weight and maximum daily dose before prescribing.",

      sources: ["US FDA Drug Labels"]
    });

  } catch (error) {
    return res.status(500).json({
      error: "Unable to retrieve medicine information"
    });
  }
}
