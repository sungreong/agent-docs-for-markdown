function stripFrontmatter(source = '') {
  return String(source).replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '');
}

export function analyzeMarkdown(source = '') {
  const body = stripFrontmatter(source).replace(/\r\n?/g, '\n');
  const lines = body.split('\n');
  const headings = [];
  const paragraphs = [];
  let paragraph = [];
  let fence = '';
  let codeBlocks = 0;
  let tableRows = 0;

  const flushParagraph = () => {
    const text = paragraph.join(' ').trim();
    if (text) paragraphs.push(text);
    paragraph = [];
  };

  for (const line of lines) {
    const fenceMatch = line.trim().match(/^(```+|~~~+)/);
    if (fenceMatch) {
      flushParagraph();
      if (!fence) {
        fence = fenceMatch[1];
        codeBlocks += 1;
      } else if (fenceMatch[1] === fence) {
        fence = '';
      }
      continue;
    }
    if (fence) continue;

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (heading) {
      flushParagraph();
      headings.push({ depth: heading[1].length, title: heading[2].replace(/\s*\{[^{}]+\}\s*$/, '') });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushParagraph();
      tableRows += 1;
      continue;
    }
    if (!line.trim() || /^\s*(?:[-*+] |\d+\. |>)/.test(line)) {
      flushParagraph();
      continue;
    }
    paragraph.push(line.trim());
  }
  flushParagraph();

  const maxHeadingDepth = headings.reduce((maximum, heading) => Math.max(maximum, heading.depth), 0);
  const longParagraphs = paragraphs.filter((text) => text.length >= 180).length;
  return {
    headingCount: headings.length,
    maxHeadingDepth,
    longParagraphs,
    paragraphCount: paragraphs.length,
    codeBlocks,
    tableRows,
    denseOutline: headings.length > 12,
    sustainedReading: longParagraphs >= 2 || paragraphs.reduce((total, text) => total + text.length, 0) >= 1200,
    mixedEvidence: codeBlocks > 0 || tableRows >= 3,
  };
}

export function resolveProfile(profile, { language = 'en', source = '', explicit = {} } = {}) {
  const frontmatter = { styleProfile: profile.id, ...profile.frontmatter };
  const font = frontmatter.appearanceFont;
  frontmatter.appearanceFont = typeof font === 'object'
    ? font[language] || font.en || Object.values(font)[0]
    : font;

  const analysis = analyzeMarkdown(source);
  const adaptations = [];
  const hasExplicit = (key) => Object.prototype.hasOwnProperty.call(explicit, key);

  if (analysis.denseOutline) {
    if (!hasExplicit('toc') && frontmatter.toc !== true) {
      frontmatter.toc = true;
      adaptations.push('Enabled the table of contents because the document has more than 12 headings.');
    }
    const usefulDepth = Math.min(3, Math.max(2, analysis.maxHeadingDepth || 2));
    if (!hasExplicit('tocDepth') && Number(frontmatter.tocDepth || 0) < usefulDepth) {
      frontmatter.tocDepth = usefulDepth;
      adaptations.push(`Raised tocDepth to ${usefulDepth} so the dense outline remains navigable.`);
    }
    if (!hasExplicit('tocStyle') && frontmatter.tocStyle !== 'flat') {
      frontmatter.tocStyle = 'flat';
      adaptations.push('Selected a flat table of contents for a dense outline.');
    }
  }

  Object.assign(frontmatter, explicit);
  return {
    profileId: profile.id,
    frontmatter,
    analysis,
    adaptations,
    signature: profile.signature || null,
  };
}
