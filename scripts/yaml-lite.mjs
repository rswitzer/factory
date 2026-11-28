// A small YAML reader for the factory's own config files (block maps, block lists, flow lists of
// scalars, comments). Enough to test dependabot.yml without a dependency; not a general parser.
export function parseYaml(text) {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/\s+#.*$/, "").replace(/^\s*#.*$/, ""))
    .filter((l) => l.trim())
    .map((l) => ({ indent: l.length - l.trimStart().length, text: l.trim() }));
  let i = 0;
  const scalar = (s) => {
    s = s.trim();
    if (/^\[.*\]$/.test(s)) return s.slice(1, -1).split(",").map((x) => scalar(x)).filter((x) => x !== "");
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (s === "true" || s === "false") return s === "true";
    return s.replace(/^["']|["']$/g, "");
  };
  function block(indent) {
    if (lines[i].text.startsWith("- ")) {
      const list = [];
      while (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith("- ")) {
        const rest = lines[i].text.slice(2);
        if (/^[\w-]+:/.test(rest)) {
          // A map item: rewrite the line as a key at the item's indent + 2 and read the map.
          lines[i] = { indent: indent + 2, text: rest };
          list.push(block(indent + 2));
        } else {
          list.push(scalar(rest));
          i++;
        }
      }
      return list;
    }
    const map = {};
    while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith("- ")) {
      const m = /^([\w.-]+):\s*(.*)$/.exec(lines[i].text);
      if (!m) throw new Error(`yaml-lite: can't read "${lines[i].text}"`);
      i++;
      if (m[2] !== "") map[m[1]] = scalar(m[2]);
      else map[m[1]] = i < lines.length && lines[i].indent > indent ? block(lines[i].indent) : null;
    }
    return map;
  }
  return lines.length ? block(lines[0].indent) : {};
}
