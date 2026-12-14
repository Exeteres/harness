import { rowText, type DiffRow } from "./diff.ts"

const extensions: Record<string, string> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  tf: "hcl", tfvars: "hcl", hcl: "hcl", nix: "nix", yaml: "yaml", yml: "yaml",
  json: "json", jsonc: "jsonc", py: "python", go: "go", sh: "shellscript",
  bash: "shellscript", zsh: "shellscript", java: "java", kt: "kotlin", kts: "kotlin",
  rs: "rust", sql: "sql", html: "html", htm: "html", xml: "xml", svg: "xml",
  css: "css", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", md: "markdown", mdx: "markdown",
  markdown: "markdown", dockerfile: "dockerfile", containerfile: "dockerfile",
  toml: "toml", ini: "ini", conf: "ini", properties: "ini", mk: "make", cmake: "cmake",
  diff: "diff", patch: "diff", proto: "protobuf", graphql: "graphql", gql: "graphql",
  rb: "ruby", rake: "ruby", php: "php", lua: "lua", swift: "swift", scss: "scss",
  vue: "vue", svelte: "svelte", bashrc: "shellscript", zshrc: "shellscript",
}

export function languageFor(path: string): string {
  const name = path.split("/").at(-1)!.toLowerCase()
  if (/^(dockerfile|containerfile)(\.|$)/.test(name)) return "dockerfile"
  if (/^(makefile|gnumakefile)$/.test(name)) return "make"
  if (name === "cmakelists.txt") return "cmake"
  if (/^(gemfile|rakefile)$/.test(name)) return "ruby"
  if (/^\.(bashrc|zshrc|bash_profile)$/.test(name)) return "shellscript"
  const extension = name.split(".").at(-1)!
  return Object.hasOwn(extensions, extension) ? extensions[extension] : "text"
}

export interface Token { content: string; color?: string }
export type Tokenize = (code: string, language: string) => Token[][]

// lightweight fallback for hosts without a grammar engine
function tokenize(code: string, language: string): Token[][] {
  const hash = /^(python|ruby|shellscript|make|dockerfile|yaml|toml|hcl|nix|graphql|cmake|ini)$/.test(language)
  const dash = language === "sql" || language === "lua"
  const words = /\/\*|\/\/|--|#|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:true|false|null|undefined|\d+(?:\.\d+)?)\b|\b(?:class|const|let|var|function|fn|func|def|async|await|if|else|for|while|return|throw|try|catch|new|import|from|export|type|interface|public|private|static|in|of|as|match|case|switch|break|continue|package|struct|enum|impl|use|pub)\b/g
  let block = false
  return code.split("\n").map(line => {
    const tokens: Token[] = []
    let start = 0
    while (start < line.length) {
      words.lastIndex = start
      const match = block ? null : words.exec(line)
      const offset = match?.index ?? (block ? start : line.length)
      if (offset > start) tokens.push({ content: line.slice(start, offset) })
      if (!block && !match) break
      const word = match?.[0] ?? ""
      let end = offset + word.length, kind = ""
      if (block || (word === "/*" && !hash)) {
        const close = line.indexOf("*/", end)
        block = close < 0
        end = block ? line.length : close + 2
        kind = "comment"
      } else if (word === (hash ? "#" : dash ? "--" : "//")) {
        end = line.length
        kind = "comment"
      } else if (/^["'`]/.test(word)) kind = "string"
      else if (/^(?:true|false|null|undefined|\d)/.test(word)) kind = "constant"
      else if (/^[a-z]/.test(word)) kind = "keyword"
      tokens.push({ content: line.slice(offset, end), ...(kind && { color: `var(--syntax-${kind})` }) })
      start = end
    }
    return tokens
  })
}

// tokenize the two versions independently, preferring new-side tokens for context
export function highlightDiff(rows: readonly DiffRow[], path: string, limit = 1200, scan: Tokenize = tokenize) {
  const language = languageFor(path), result: Record<number, Token[]> = {}
  if (language === "text") return result
  let budget = 180000
  const old: number[] = [], next: number[] = []
  function flush() {
    for (const group of [old, next]) {
      if (!group.length) continue
      const source = group.map(index => rowText(rows[index]))
      const length = source.reduce((sum, line) => sum + line.length + 1, -1)
      if (length <= budget && source.every(line => line.length <= 16000)) {
        const code = source.join("\n")
        budget -= length
        const tokens = scan(code, language)
        group.forEach((index, i) => {
          if (tokens[i]?.map(token => token.content).join("") === source[i]) result[index] = tokens[i]
        })
      }
      group.length = 0
    }
  }
  rows.slice(0, limit).forEach((row, i) => {
    if (!row.side) return flush()
    if (row.kind !== "add") old.push(i)
    if (row.kind !== "delete") next.push(i)
  })
  flush()
  return result
}
