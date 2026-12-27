// The notes of a release: what's new, from the "Release notes" section of
// each pull request merged since the previous release (its title when it has
// none), then the pull requests and the full changelog.
//
//   GH_TOKEN=… REPO=owner/name PREV=v0.2.2 TAG=v0.2.3 SHA=<commit> HERDR_CORE=0.1.23 node scripts/release-notes.mjs > notes.md
//
// The release workflow runs it; the pure parts are tested in test/release-notes.test.js.

/** A pull request description's "## Release notes" section, or null. */
export function releaseSection(body) {
  const text = String(body ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/\r\n/g, "\n");
  const m = /^#{2,3}\s*release notes\s*:?\s*$/im.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(/^#{1,3}\s/m);
  const section = (end < 0 ? rest : rest.slice(0, end)).trim();
  return section || null;
}

/** A section as bullet points: its own, or its first paragraph as one. */
export function bullets(section) {
  const lines = section.split("\n");
  const items = lines.filter((l) => /^\s*[-*]\s+\S/.test(l));
  if (items.length) {
    // Keep each item with its own nested lines.
    const out = [];
    for (const l of lines) {
      if (/^[-*]\s+\S/.test(l)) out.push(`- ${l.replace(/^[-*]\s+/, "")}`);
      else if (out.length && /^\s+\S/.test(l)) out[out.length - 1] += `\n${l}`;
    }
    return out;
  }
  const para = section.split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, " ").trim();
  return para ? [`- ${para}`] : [];
}

/** The line saying which herdr-core release this Sheepy brings its computers up to. */
export function herdrCoreLine(version) {
  return `- Brings herdr-core up to ${version} on your computer and the machines Sheepy reaches, keeping every session running.`;
}

/**
 * The notes, from the merged pull requests ({ number, title, body }), oldest
 * first, and the herdr-core release it carries (`herdrCore`), when that's a
 * release. No @mentions: nobody is notified by a release.
 */
export function composeNotes(prs, { repo, prev, tag, herdrCore = "" }) {
  const news = [];
  for (const pr of prs) {
    const section = releaseSection(pr.body);
    news.push(...(section ? bullets(section) : [`- ${pr.title}`]));
  }
  if (/^\d+\.\d+\.\d+$/.test(herdrCore)) news.push(herdrCoreLine(herdrCore));
  const out = ["## What's new", "", ...(news.length ? news : ["- Small fixes and improvements."]), ""];
  if (prs.length) out.push(`**Pull requests**: ${prs.map((p) => `#${p.number}`).join(", ")}`, "");
  if (prev) out.push(`**Full changelog**: https://github.com/${repo}/compare/${prev}...${tag}`);
  return out.join("\n").replace(/@(?=\w)/g, "@​").trim() + "\n";
}

/**
 * The pull requests without the ones another covers: a branch's pull request
 * into another branch (stacked on one that merged first, so it never reached
 * the main branch) when a pull request of the same branch went into `main`,
 * which brought the same change and notes.
 */
export function withoutRepeats(prs, main = "main") {
  const intoMain = new Set(prs.filter((p) => p.base?.ref === main && p.head?.ref).map((p) => p.head.ref));
  return prs.filter((p) => p.base?.ref === main || !p.head?.ref || !intoMain.has(p.head.ref));
}

async function api(path) {
  const res = await fetch(`https://api.github.com/${path}`, {
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "sheepy-release" },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

// The pull requests merged between the previous release and this commit.
async function mergedSince(repo, prev, sha) {
  const commits = prev ? (await api(`repos/${repo}/compare/${prev}...${sha}?per_page=250`)).commits ?? [] : [];
  const seen = new Map();
  for (const c of commits) {
    for (const pr of await api(`repos/${repo}/commits/${c.sha}/pulls`)) {
      if (pr.merged_at && !seen.has(pr.number)) seen.set(pr.number, pr);
    }
  }
  const main = (await api(`repos/${repo}`)).default_branch ?? "main";
  return withoutRepeats([...seen.values()].sort((a, b) => a.merged_at.localeCompare(b.merged_at)), main);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { REPO: repo, PREV: prev = "", TAG: tag, SHA: sha, HERDR_CORE: herdrCore = "" } = process.env;
  const prs = await mergedSince(repo, prev, sha);
  process.stdout.write(composeNotes(prs, { repo, prev, tag, herdrCore }));
}
