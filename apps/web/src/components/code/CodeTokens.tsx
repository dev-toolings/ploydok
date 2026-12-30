// SPDX-License-Identifier: AGPL-3.0-only
import type * as React from "react"

const COLORS = {
  key: "text-blue-700 dark:text-sky-300",
  string: "text-emerald-700 dark:text-emerald-300",
  literal: "text-orange-700 dark:text-orange-300",
  variable: "text-purple-700 dark:text-purple-300",
  punctuation: "text-neutral-500 dark:text-neutral-400",
  comment: "text-neutral-500 italic dark:text-neutral-400",
}

export type Token = { text: string; kind?: keyof typeof COLORS }

/** Colored source; the joined tokens are always the source itself. */
export function CodeTokens({
  tokens,
}: {
  tokens: Array<Token>
}): React.JSX.Element {
  return (
    <code>
      {tokens.map(({ text, kind }, index) =>
        kind && text ? (
          <span key={index} className={COLORS[kind]}>
            {text}
          </span>
        ) : (
          text
        )
      )}
    </code>
  )
}
