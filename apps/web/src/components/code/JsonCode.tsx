// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { cn } from "@workspace/ui/lib/utils"
import { CodeTokens } from "./CodeTokens"
import type { Token } from "./CodeTokens"

const PART =
  /("(?:[^"\\]|\\.)*")(?=\s*:)|("(?:[^"\\]|\\.)*")|(true|false|null|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)|([{}[\],:])/g

function jsonTokens(source: string): Array<Token> {
  const tokens: Array<Token> = []
  let position = 0
  for (const match of source.matchAll(PART)) {
    if (match.index > position)
      tokens.push({ text: source.slice(position, match.index) })
    tokens.push({
      text: match[0],
      kind: match[1]
        ? "key"
        : match[2]
          ? "string"
          : match[3]
            ? "literal"
            : "punctuation",
    })
    position = match.index + match[0].length
  }
  tokens.push({ text: source.slice(position) })
  return tokens
}

/** Read-only, syntax colored JSON on the gray surface of a dialog. */
export function JsonCode({
  value,
  label,
  className,
}: {
  value: unknown
  label: string
  className?: string
}): React.JSX.Element {
  const tokens = React.useMemo(
    () => jsonTokens(JSON.stringify(value, null, 2)),
    [value]
  )
  return (
    <pre
      tabIndex={0}
      aria-label={label}
      className={cn(
        "scrollbar-thin overflow-auto rounded-xl bg-panel p-4 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
    >
      <CodeTokens tokens={tokens} />
    </pre>
  )
}
