import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveProfile } from '../ai_skills/shared/skills/markdown-writer/scripts/profile-resolver.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const sampleDir = path.join(rootDir, 'docs', 'samples', 'adaptive-styles');
const generatedDir = path.join(sampleDir, 'generated');
const bodyPath = path.join(sampleDir, 'shared-body.md');
const presetsPath = path.join(rootDir, 'ai_skills', 'shared', 'skills', 'markdown-writer', 'assets', 'style-presets.json');
const rendererPath = path.join(rootDir, 'scripts', 'md-to-html.mjs');

const body = (await readFile(bodyPath, 'utf8')).replace(/^\uFEFF/, '').trimEnd() + '\n';
const presets = JSON.parse(await readFile(presetsPath, 'utf8'));
const bodyHash = createHash('sha256').update(body).digest('hex');

await rm(generatedDir, { recursive: true, force: true });
await mkdir(generatedDir, { recursive: true });

function yamlValue(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return String(value);
}

function frontmatterFor(profile, values) {
  const entries = [
    ['title', `동일 Markdown 비교 — ${profile.label}`],
    ...Object.entries(values),
  ];
  return `---\n${entries.map(([key, value]) => `${key}: ${yamlValue(value)}`).join('\n')}\n---\n\n`;
}

const manifest = {
  generatedAt: new Date().toISOString(),
  bodySha256: bodyHash,
  bodySource: path.relative(rootDir, bodyPath).replaceAll('\\', '/'),
  profiles: [],
};

for (const profile of presets.profiles) {
  const markdownPath = path.join(generatedDir, `${profile.id}.md`);
  const htmlPath = path.join(generatedDir, `${profile.id}.html`);
  const resolved = resolveProfile(profile, { language: 'ko', source: body });
  await writeFile(markdownPath, `${frontmatterFor(profile, resolved.frontmatter)}${body}`, 'utf8');

  const render = spawnSync(process.execPath, [rendererPath, markdownPath, '--out', htmlPath, '--standalone'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (render.status !== 0) {
    throw new Error(`Render failed for ${profile.id}:\n${render.stdout}\n${render.stderr}`);
  }

  manifest.profiles.push({
    id: profile.id,
    label: profile.label,
    useWhen: profile.useWhen,
    markdown: `generated/${profile.id}.md`,
    html: `generated/${profile.id}.html`,
    bodySha256: bodyHash,
    baseFrontmatter: profile.frontmatter,
    frontmatter: resolved.frontmatter,
    analysis: resolved.analysis,
    adaptations: resolved.adaptations,
    signature: resolved.signature,
  });
}

await writeFile(path.join(generatedDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

const cards = manifest.profiles.map((profile) => `
  <article class="preview-card" data-profile="${profile.id}">
    <header>
      <div><strong>${profile.label}</strong><code>${profile.id}</code></div>
      <nav><a href="${profile.html}" target="_blank">전체 화면</a><a href="${profile.markdown}" target="_blank">Markdown</a></nav>
    </header>
    <p>${profile.useWhen}<span class="signature">${profile.signature.label} · ${profile.signature.cue}</span>${profile.adaptations.length ? `<span class="adaptation">자동 보정: ${profile.adaptations.join(' ')}</span>` : ''}</p>
    <iframe src="${profile.html}" title="${profile.label} 렌더링 미리보기" loading="lazy"></iframe>
  </article>`).join('\n');

const gallery = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>동일 Markdown — 12개 스타일 비교</title>
  <style>
    :root { color-scheme: light; font-family: "Segoe UI", "Noto Sans KR", sans-serif; background: #eef1f5; color: #172033; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 32px; }
    main { max-width: 1680px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: clamp(28px, 3vw, 44px); }
    .intro { margin: 0 0 28px; color: #526071; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px; }
    .preview-card { min-width: 0; overflow: hidden; background: white; border: 1px solid #d7dde5; border-radius: 14px; box-shadow: 0 8px 24px rgb(28 39 56 / 8%); }
    .preview-card > header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 18px 8px; }
    .preview-card strong { display: block; font-size: 18px; }
    .preview-card code { color: #697789; font-size: 12px; }
    .preview-card nav { display: flex; gap: 10px; font-size: 13px; }
    .preview-card a { color: #2457bd; }
    .preview-card > p { min-height: 38px; margin: 0; padding: 0 18px 14px; color: #5a6879; font-size: 14px; }
    .preview-card .signature, .preview-card .adaptation { display: block; margin-top: 6px; font-size: 12px; }
    .preview-card .signature { color: #3d526d; font-weight: 650; }
    .preview-card .adaptation { color: #6c4ea0; }
    iframe { display: block; width: 100%; height: 760px; border: 0; border-top: 1px solid #d7dde5; background: white; }
    @media (max-width: 980px) { body { padding: 16px; } .grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <main>
    <h1>동일 Markdown, 12개 스타일 프로필</h1>
    <p class="intro">본문 SHA-256: <code>${bodyHash}</code> · 차이는 frontmatter와 CSS뿐입니다.</p>
    <section class="grid">${cards}
    </section>
  </main>
</body>
</html>`;

await writeFile(path.join(sampleDir, 'gallery.html'), gallery, 'utf8');
console.log(`Generated ${manifest.profiles.length} Markdown/HTML pairs.`);
console.log(`Body SHA-256: ${bodyHash}`);
console.log(`Gallery: ${path.join(sampleDir, 'gallery.html')}`);
