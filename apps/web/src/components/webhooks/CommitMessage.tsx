// SPDX-License-Identifier: AGPL-3.0-only
import type * as React from "react"

const BULLET = /^\s*[-*]\s+/
const TRAILER = /^[A-Z][\w-]*: \S/

interface Block {
  bullet: boolean
  text: string
}

/** Commit bodies are wrapped by hand: joins each paragraph and list item. */
function toBlocks(body: string): Array<Block> {
  const blocks: Array<Block> = []
  for (const paragraph of body.split(/\n\s*\n/)) {
    let current: Block | null = null
    for (const line of paragraph.split("\n")) {
      if (!line.trim()) continue
      const bullet = BULLET.test(line)
      if (current === null || bullet) {
        current = { bullet, text: line.replace(BULLET, "").trim() }
        blocks.push(current)
      } else {
        current.text += ` ${line.trim()}`
      }
    }
  }
  return blocks
}

export function CommitMessage({
  message,
}: {
  message: string
}): React.JSX.Element {
  const [subject = "", ...rest] = message.trim().split("\n")
  const paragraphs = rest
    .join("\n")
    .trim()
    .split(/\n\s*\n/)
  const last = paragraphs.at(-1)?.split("\n") ?? []
  // Closing "Co-Authored-By: ..." lines are metadata, not prose.
  const trailers = last.every((line) => TRAILER.test(line)) ? last : []
  const blocks = toBlocks(
    (trailers.length ? paragraphs.slice(0, -1) : paragraphs).join("\n\n")
  )

  return (
    <div className="min-w-0 space-y-2 break-words">
      <p className="font-medium text-foreground">{subject}</p>
      {blocks.map((block, index) =>
        block.bullet ? (
          <div
            key={index}
            className="flex gap-2 text-[13px] leading-5 text-muted-foreground"
          >
            <span aria-hidden="true">•</span>
            <span className="min-w-0">{block.text}</span>
          </div>
        ) : (
          <p
            key={index}
            className="text-[13px] leading-5 text-muted-foreground"
          >
            {block.text}
          </p>
        )
      )}
      {trailers.length > 0 ? (
        <div className="border-t border-[#ebebeb] pt-2 text-xs leading-5 text-muted-foreground dark:border-neutral-800">
          {trailers.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}
    </div>
  )
}
