
export default async function handler(req, res) {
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

  const medicine = String(req.query.name || "").trim();

  if (!medicine) {
    return res.status(400).json({
      error: "Please enter a medicine name"
    });
  }

  try {
    const url =
      "https://api.fda.gov/drug/label.json?" +
      new URLSearchParams({
        search: `openfda.generic_name:"${medicine}"`,
        limit: "1"
      });

    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || !data.results?.length) {
      return res.status(404).json({
        error: "Medicine label not found"
      });
    }

    const label = data.results[0];

    return res.status(200).json({
      medicine,
      drugClass: label.pharm_class_epc || [],
      mechanismOfAction: label.mechanism_of_action || [],
      indications: label.indications_and_usage || [],
      contraindications: label.contraindications || [],
      adultDose: label.dosage_and_administration || [],
      childDose: label.pediatric_use || [],
      sideEffects: label.adverse_reactions || [],
      source: "US FDA Drug Labels"
    });

  } catch (error) {
    return res.status(500).json({
      error: "Unable to retrieve medicine information"
    });
  }
}
