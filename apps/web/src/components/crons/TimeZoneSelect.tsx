// SPDX-License-Identifier: AGPL-3.0-only
import * as React from "react"
import { RiArrowDownSLine } from "@remixicon/react"
import { useTranslation } from "react-i18next"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@workspace/ui/components/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { TIME_ZONES } from "../../lib/time-zone"

function regionOf(zone: string): string {
  return zone.split("/")[0]
}

/** "America/Argentina/Buenos_Aires" reads "Argentina / Buenos Aires". */
function cityOf(zone: string): string {
  const [region, ...city] = zone.replaceAll("_", " ").split("/")
  return city.join(" / ") || region
}

const REGIONS = [...new Set(TIME_ZONES.map(regionOf))].map((region) => ({
  region,
  zones: TIME_ZONES.filter((zone) => regionOf(zone) === region),
}))

function matches(zone: string, search: string): number {
  const text = zone.replaceAll("_", " ").toLowerCase()
  return text.includes(search.trim().replaceAll("_", " ").toLowerCase()) ? 1 : 0
}

/** A searchable select: the Select primitive is slow with 400 options. */
export function TimeZoneSelect({
  id,
  value,
  onChange,
}: {
  id: string
  value: string
  onChange: (zone: string) => void
}): React.JSX.Element {
  const { t } = useTranslation("crons")
  const [open, setOpen] = React.useState(false)

  const option = (zone: string, label: string): React.JSX.Element => (
    <CommandItem
      key={zone}
      value={zone}
      data-checked={zone === value}
      className="min-h-10 sm:min-h-8"
      onSelect={() => {
        onChange(zone)
        setOpen(false)
      }}
    >
      {label}
    </CommandItem>
  )

  return (
    // Modal: otherwise the dialog around it blocks scrolling in the list.
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-haspopup="listbox"
          className="flex h-8 w-full items-center justify-between gap-2 rounded-[10px] border border-input bg-background px-3 py-2 text-sm whitespace-nowrap text-foreground transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
        >
          <span className="truncate">{value.replaceAll("_", " ")}</span>
          <RiArrowDownSLine className="size-4 shrink-0" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        className="w-(--radix-popover-trigger-width) overflow-hidden p-0"
      >
        <Command defaultValue={value} filter={matches}>
          <CommandInput
            placeholder={t("form.timezoneSearch")}
            aria-label={t("form.timezoneSearch")}
          />
          <CommandList className="max-h-60">
            <CommandEmpty>{t("form.timezoneEmpty")}</CommandEmpty>
            {/* A saved cron can use an alias the runtime does not list. */}
            {TIME_ZONES.includes(value) ? null : option(value, value)}
            {REGIONS.map(({ region, zones }) => (
              <CommandGroup
                key={region}
                heading={region === "UTC" ? undefined : region}
              >
                {zones.map((zone) => option(zone, cityOf(zone)))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
