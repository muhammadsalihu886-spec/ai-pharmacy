
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const name = String(req.query.name || "").trim();

  if (!name) {
    return res.status(400).json({ error: "Enter a medicine name" });
  }

  const searchName = name.toLowerCase() === "paracetamol"
    ? "acetaminophen"
    : name;

  try {
    const rxUrl =
      "https://rxnav.nlm.nih.gov/REST/rxclass/class/byDrugName.json?" +
      new URLSearchParams({ drugName: searchName });

    const fdaUrl =
      "https://api.fda.gov/drug/label.json?" +
      new URLSearchParams({
        search: `openfda.generic_name:"${searchName}"`,
        limit: "1"
      });

    const [rxResponse, fdaResponse] = await Promise.all([
      fetch(rxUrl),
      fetch(fdaUrl)
    ]);

    const rxData = rxResponse.ok ? await rxResponse.json() : {};
    const fdaData = fdaResponse.ok ? await fdaResponse.json() : {};

    const rxItems =
      rxData.rxclassdata?.rxclassDrugInfoList?.rxclassDrugInfo || [];

    const items = Array.isArray(rxItems) ? rxItems : [rxItems];

    const classes = items
      .map(item => item.rxclassMinConceptItem)
      .filter(Boolean);

    const drugClasses = [
      ...new Set(
        classes
          .filter(item => item.classType === "EPC")
          .map(item => item.className)
      )
    ];

    const moaClasses = [
      ...new Set(
        classes
          .filter(item => item.classType === "MOA")
          .map(item => item.className)
      )
    ];

    const label = fdaData.results?.[0] || {};

    const pick = value => value || [];

    return res.status(200).json({
      medicine: name,
      drugClass: [
        ...new Set([
          ...drugClasses,
          ...(label.pharm_class_epc || [])
        ])
      ],
      mechanismOfAction: pick(label.mechanism_of_action),
      mechanismClassifications: moaClasses,
      indications: pick(label.indications_and_usage),
      contraindications: pick(label.contraindications),
      adultDose: pick(label.dosage_and_administration),
      childDose: pick(label.pediatric_use),
      sideEffects: pick(label.adverse_reactions),
      sources: ["NLM RxClass", "US FDA Drug Labels"]
    });

  } catch (error) {
    return res.status(500).json({
      error: "Unable to retrieve medicine information"
    });
  }
}
