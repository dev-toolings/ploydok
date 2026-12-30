// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "@workspace/ui/lib/utils"
import { CodeTokens } from "../code/CodeTokens"
import { TILE } from "../monitoring/surface"
import type { Token } from "../code/CodeTokens"

const KEY =
  /^(\s*)((?:- +)*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#"'[\]{},&*!|>][^#]*?)(\s*:)(?=\s|$)/
const LITERAL = /^(?:true|false|yes|no|on|off|null|~|[-+]?\d+(?:\.\d+)?)$/i
const PART =
  /(\$\{[^}]*\}|\$[A-Za-z_]\w*|\[REDACTED\])|((?:^|\s)#.*$)|((?:^|\s)[&*!][\w!./-]+|^\s*[|>][-+\d]*(?=\s|$)|[[\]{}](?=[\s,[\]{}]|$)|,(?=\s))/g

function valueTokens(value: string): Array<Token> {
  if (LITERAL.test(value.trim())) return [{ text: value, kind: "literal" }]
  const tokens: Array<Token> = []
  let position = 0
  for (const match of value.matchAll(PART)) {
    if (match.index > position)
      tokens.push({ text: value.slice(position, match.index), kind: "string" })
    tokens.push({
      text: match[0],
      kind: match[1] ? "variable" : match[2] ? "comment" : "punctuation",
    })
    position = match.index + match[0].length
  }
  if (position < value.length)
    tokens.push({ text: value.slice(position), kind: "string" })
  return tokens
}

/** Colors only: the joined tokens are always the source, character for character. */
function yamlTokens(source: string): Array<Token> {
  const tokens: Array<Token> = []
  // Indentation of the key that opened a `|` or `>` block of plain text.
  let block: number | null = null
  source.split("\n").forEach((line, index) => {
    if (index) tokens.push({ text: "\n" })
    const indent = line.search(/\S/)
    if (block !== null) {
      if (indent === -1 || indent > block) {
        tokens.push({ text: line, kind: "string" })
        return
      }
      block = null
    }
    const key = KEY.exec(line)
    const dashes = key ? null : /^(\s*)((?:- +)*-(?: +|$))/.exec(line)
    const head = key ?? dashes
    if (head) {
      tokens.push({ text: head[1] }, { text: head[2], kind: "punctuation" })
      if (key)
        tokens.push(
          { text: key[3], kind: "key" },
          { text: key[4], kind: "punctuation" }
        )
    }
    const value = line.slice(head?.[0].length ?? 0)
    tokens.push(...valueTokens(value))
    if (/^\s*[|>][-+\d]*\s*(?:#.*)?$/.test(value)) block = indent
  })
  return tokens
}

export function ComposeCode({
  source,
  label,
  className,
}: {
  source: string
  label: string
  className?: string
}): React.JSX.Element {
  const tokens = React.useMemo(() => yamlTokens(source), [source])
  return (
    <pre
      tabIndex={0}
      aria-label={label}
      className={cn(
        TILE,
        "block overflow-auto font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
    >
      <CodeTokens tokens={tokens} />
    </pre>
  )
}
