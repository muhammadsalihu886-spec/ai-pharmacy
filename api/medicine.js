function extractSections(xml) {
  const sections = [];
  const tokens = /<section\b[^>]*>|<\/section>/gi;
  const stack = [];
  let match;

  while ((match = tokens.exec(xml)) !== null) {
    if (match[0].startsWith("</")) {
      const start = stack.pop();

      if (start !== undefined) {
        const block = xml.slice(start, tokens.lastIndex);

        const opening = block.match(/^<section\b[^>]*>/i)?.[0] || "";

        const code = block.match(
          /<code\b[^>]*displayName=["']([^"']+)["']/i
        );

        const title = block.match(
          /<title[^>]*>([\s\S]*?)<\/title>/i
        );

        const name = clean(code?.[1] || title?.[1] || "");

        if (name) {
          sections.push({
            name,
            text: clean(block)
          });
        }
      }
    } else {
      stack.push(match.index);
    }
  }

  return sections;
}