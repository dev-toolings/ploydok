// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiArrowUpLine } from "@remixicon/react"
import { Button } from "@workspace/ui/components/button"
import { useTranslation } from "react-i18next"

const THRESHOLD = 400

function findScrollParent(node: HTMLElement): HTMLElement {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el
  }
  return document.documentElement
}

/** Floating button that brings the surrounding scroll container back to top. */
export function ScrollToTop(): React.JSX.Element {
  const { t } = useTranslation("common")
  const ref = React.useRef<HTMLButtonElement | null>(null)
  const [visible, setVisible] = React.useState(false)

  React.useEffect(() => {
    if (!ref.current) return
    const container = findScrollParent(ref.current)
    // The document element does not emit its own scroll events.
    const target = container === document.documentElement ? window : container
    const update = () => setVisible(container.scrollTop > THRESHOLD)
    update()
    target.addEventListener("scroll", update, { passive: true })
    return () => target.removeEventListener("scroll", update)
  }, [])

  function scrollUp(): void {
    if (!ref.current) return
    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches
    findScrollParent(ref.current).scrollTo({
      top: 0,
      behavior: reduced ? "auto" : "smooth",
    })
  }

  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      size="icon"
      onClick={scrollUp}
      aria-label={t("scrollToTop")}
      title={t("scrollToTop")}
      className={`fixed right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-40 rounded-full shadow-md md:right-8 ${visible ? "" : "invisible"}`}
    >
      <RiArrowUpLine aria-hidden="true" />
    </Button>
  )
}
