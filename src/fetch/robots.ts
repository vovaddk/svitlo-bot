/**
 * Minimal robots.txt support following RFC 9309: product-token group matching,
 * Allow/Disallow with `*` and `$`, longest match wins, Allow wins ties.
 */
export interface RobotsRules {
  /** `allow-all` when there is no usable robots.txt, `disallow-all` when the server errored. */
  mode: "rules" | "allow-all" | "disallow-all";
  rules: { allow: boolean; pattern: string }[];
  note?: string;
}

export function parseRobots(text: string, productToken: string): RobotsRules {
  const token = productToken.toLowerCase();
  type Group = { agents: string[]; rules: { allow: boolean; pattern: string }[] };
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      if (value !== "") current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === "allow" || field === "disallow") {
      if (value === "") continue; // "Disallow:" with no path allows everything
      current.rules.push({ allow: field === "allow", pattern: value });
    }
  }

  const specific = groups.filter((g) => g.agents.some((a) => a !== "*" && token.includes(a)));
  const chosen = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes("*"));
  return { mode: "rules", rules: chosen.flatMap((g) => g.rules) };
}

export function isAllowed(rules: RobotsRules, path: string): boolean {
  if (rules.mode === "allow-all") return true;
  if (rules.mode === "disallow-all") return false;
  let best: { allow: boolean; length: number } | null = null;
  for (const r of rules.rules) {
    if (!patternMatches(r.pattern, path)) continue;
    const length = r.pattern.length;
    if (!best || length > best.length || (length === best.length && r.allow)) best = { allow: r.allow, length };
  }
  return best ? best.allow : true;
}

function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${regex}${anchored ? "$" : ""}`).test(path);
}

/**
 * Interprets the HTTP outcome of fetching /robots.txt (RFC 9309 §2.3.1):
 * - 2xx text/plain: parse it;
 * - 2xx with another content type (soft-404 HTML pages, bot-protection
 *   interstitials): there is no robots file to obey, treat like 404;
 * - 4xx: no restrictions;
 * - 5xx / network error: assume complete disallow until it can be fetched.
 */
export function rulesFromResponse(
  status: number | "network-error",
  contentType: string | null,
  body: string,
  productToken: string,
): RobotsRules {
  if (status === "network-error" || status >= 500) {
    return { mode: "disallow-all", rules: [], note: `robots.txt unreachable (${status})` };
  }
  if (status >= 400) return { mode: "allow-all", rules: [], note: `robots.txt ${status}` };
  if (status >= 200 && status < 300) {
    if (contentType && !/text\/plain/i.test(contentType)) {
      return { mode: "allow-all", rules: [], note: `robots.txt served as ${contentType}, not a robots file` };
    }
    return parseRobots(body, productToken);
  }
  return { mode: "allow-all", rules: [], note: `robots.txt status ${status}` };
}
