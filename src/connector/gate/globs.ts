/**
 * Never-share path globs for the privacy gate (book section 7.1b). A reference whose path
 * matches any of these is blocked before the message leaves the machine.
 */
export const DEFAULT_NEVER_SHARE_GLOBS: readonly string[] = [
  ".env*",
  "**/*.pem",
  "**/*key*",
  "**/secrets/**",
];

/** Translate one glob to an anchored RegExp. Supports `**`, `*` and `?`. */
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches any number of path segments (including none); bare `**` matches all.
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*"; // single-segment wildcard
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

const COMPILED = new WeakMap<readonly string[], RegExp[]>();

function compile(globs: readonly string[]): RegExp[] {
  let res = COMPILED.get(globs);
  if (!res) {
    res = globs.map(globToRegExp);
    COMPILED.set(globs, res);
  }
  return res;
}

/** True if `path` (repo-relative, forward slashes) matches any never-share glob. */
export function matchesNeverShare(
  path: string,
  globs: readonly string[] = DEFAULT_NEVER_SHARE_GLOBS,
): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = normalized.split("/").pop() ?? normalized;
  return compile(globs).some((re) => re.test(normalized) || re.test(base));
}
