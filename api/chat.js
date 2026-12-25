const MODEL = "gemini-3.8-flash";
const MAX_FILE_SIZE = 2.5 * 1024 * 1024;
const RETRY_DELAYS = [1500, 3000]; // ms: sake gwadawa idan Gemini ya cika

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

const allowedTypes = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
const wait = ms => new Promise(r => setTimeout(r, ms));
const fail = (res, status, error) => res.status(status).json({ error });

async function askGemini(apiKey, payload) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(payload)
      }
    );
    const busy = [429, 500, 503].includes(response.status);
    if (!busy || attempt >= RETRY_DELAYS.length) return response;
    await wait(RETRY_DELAYS[attempt]);
  }
}

export default async function handler(req, res) {
  // Babu CORS header: shafin app ɗinka kawai ne browser zai bari ya kira wannan API
  if (req.method !== "POST") return fail(res, 405, "Use POST method.");

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return fail(res, 500, "GEMINI_API_KEY is not configured in Vercel.");

  try {
    const body = req.body || {};
    const message = String(body.message || "").trim();
    const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
    const files = Array.isArray(body.files) ? body.files : [];

    if (!message && files.length === 0) return fail(res, 400, "Enter a question or attach a file.");
    if (files.length > 3) return fail(res, 400, "Attach a maximum of 3 files at once.");

    const contents = history
      .filter(i => i && ["user", "model"].includes(i.role) && typeof i.text === "string")
      .map(i => ({ role: i.role, parts: [{ text: i.text.slice(0, 5000) }] }));

    let text = message || "Please examine the attached file and explain its contents.";
    if (files.length) {
      text += body.reused
        ? "\n\n(The attached file(s) were uploaded earlier in this chat. Use them if the question refers to them.)"
        : "\n\nPlease use the attached file(s) where relevant.";
    }
    const parts = [{ text }];

    let totalSize = 0;
    for (const file of files) {
      if (!file || !allowedTypes.includes(file.mimeType) || typeof file.data !== "string") {
        return fail(res, 400, "Only PDF, JPG, PNG and WEBP files are supported.");
      }
      const base64 = file.data.replace(/^data:[^,]*,/, "");
      totalSize += Math.floor(base64.length * 3 / 4);
      if (!base64) return fail(res, 400, "The file is empty or could not be read.");
      if (totalSize > MAX_FILE_SIZE) return fail(res, 413, "Keep the total upload under 2.5 MB.");
      parts.push({ inline_data: { mime_type: file.mimeType, data: base64 } });
    }

    contents.push({ role: "user", parts });

    const response = await askGemini(apiKey, {
      system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents,
      generationConfig: { temperature: 0.3, maxOutputTokens: 8000 }
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const error = [429, 503].includes(response.status)
        ? "The AI is busy or the free limit is reached. Wait a minute and try again."
        : data?.error?.message || "Gemini request failed.";
      return fail(res, response.status, error);
    }

    const candidate = data.candidates?.[0];
    let answer = (candidate?.content?.parts || []).map(p => p.text || "").join("\n").trim();
    if (!answer) return fail(res, 502, "Gemini returned no answer. Try again.");
    if (candidate.finishReason === "MAX_TOKENS") {
      answer += "\n\n[Answer was cut off. Ask me to continue.]";
    }

    return res.status(200).json({ success: true, answer, model: MODEL });
  } catch (error) {
    console.error("chat error:", error.message);
    return fail(res, 500, "AI service error. Please try again.");
  }
}
