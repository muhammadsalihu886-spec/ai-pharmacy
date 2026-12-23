const MODEL = "gemini-3.8-flash";
const MAX_FILE_SIZE = 2.5 * 1024 * 1024;

const SYSTEM_PROMPT = `
You are Pharma AI, an educational assistant for pharmacy students.

Help with pharmacology, medicines, diseases, pharmaceutics, clinical pharmacy,
pharmacognosy, medicinal chemistry, anatomy, physiology and calculations.

Use simple, direct English unless Hausa is requested.
Use clear headings and short bullet points.
Explain difficult terms simply.
For medicines, cover class, mechanism, indications, contraindications,
adult and paediatric doses, side effects, interactions and precautions
when reliable information is available.
For diseases, cover definition, causes, pathophysiology, symptoms,
diagnosis, treatment and prevention.
For calculations, show the formula and working.
Never invent doses, references or clinical facts.
Say clearly when information is uncertain or unavailable.
When a user uploads a document or image, answer from that material
and distinguish its contents from general educational knowledge.
Do not claim to diagnose or replace a qualified healthcare professional.
`;

const allowedTypes = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp"
];

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Use POST method." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "GEMINI_API_KEY is not configured in Vercel."
    });
  }

  try {
    const body = req.body || {};
    const message = String(body.message || "").trim();
    const history = Array.isArray(body.history)
      ? body.history.slice(-8)
      : [];
    const files = Array.isArray(body.files) ? body.files : [];

    if (!message && files.length === 0) {
      return res.status(400).json({
        error: "Enter a question or attach a file."
      });
    }

    if (files.length > 3) {
      return res.status(400).json({
        error: "Attach a maximum of 3 files at once."
      });
    }

    const contents = [];

    for (const item of history) {
      if (
        item &&
        ["user", "model"].includes(item.role) &&
        typeof item.text === "string"
      ) {
        contents.push({
          role: item.role,
          parts: [{ text: item.text.slice(0, 5000) }]
        });
      }
    }

    const parts = [];

    parts.push({
      text: message || "Please examine the attached file and explain its contents."
    });

    let totalSize = 0;

    for (const file of files) {
      if (
        !file ||
        !allowedTypes.includes(file.mimeType) ||
        typeof file.data !== "string"
      ) {
        return res.status(400).json({
          error: "Only PDF, JPG, PNG and WEBP files are supported."
        });
      }

      const base64 = file.data.replace(/^data:[^,]+,/, "");
      const size = Math.floor(base64.length * 3 / 4);
      totalSize += size;

      if (!base64 || size > MAX_FILE_SIZE || totalSize > MAX_FILE_SIZE) {
        return res.status(413).json({
          error: "Files are too large. Keep the total upload under 2.5 MB."
        });
      }

      parts.push({
        inline_data: {
          mime_type: file.mimeType,
          data: base64
        }
      });
    }

    if (message) {
      parts[0].text +=
        "\n\nPlease use the attached file(s) where relevant.";
    }

    contents.push({
      role: "user",
      parts
    });

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey
        },
        body: JSON.stringify({
          system_instruction: {
            parts: [{ text: SYSTEM_PROMPT }]
          },
          contents,
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 3000
          }
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: data?.error?.message || "Gemini request failed."
      });
    }

    const answer = (data.candidates?.[0]?.content?.parts || [])
      .map(part => part.text || "")
      .join("\n")
      .trim();

    if (!answer) {
      return res.status(502).json({
        error: "Gemini returned no answer. Try again."
      });
    }

    return res.status(200).json({
      success: true,
      answer,
      model: MODEL
    });

  } catch (error) {
    return res.status(500).json({
      error: "AI service error. Check the file size and try again."
    });
  }
}