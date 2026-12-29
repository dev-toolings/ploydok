// SPDX-License-Identifier: AGPL-3.0-only

import { createIsomorphicFn } from "@tanstack/react-start"
import { getRequest } from "@tanstack/react-start/server"
import i18n from "i18next"
import { initReactI18next } from "react-i18next"

import { detectClientLocale } from "./detect"
import { loadResources } from "./load-resources"
import { DEFAULT_LOCALE, LOCALES } from "./locales"

/**
 * Base i18next instance. Every namespace is one `locales/<lng>/<ns>.json`,
 * so the file tree is the registry, globbed (Vite) or read from disk (bun tests)
 * rather than listed by hand.
 */

const resources = loadResources()
const namespaces = Object.keys(resources.en ?? {}).sort()

let initialized = false

export function setupI18n(): typeof i18n {
  if (!initialized) {
    i18n.use(initReactI18next).init({
      resources,
      lng: detectClientLocale(),
      fallbackLng: DEFAULT_LOCALE,
      supportedLngs: [...LOCALES],
      load: "languageOnly",
      defaultNS: "common",
      ns: namespaces,
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    })
    initialized = true
  }
  return i18n
}

setupI18n()

// Share the loaded catalogs, but never the mutable language between SSR requests.
const requestInstances = new WeakMap<Request, typeof i18n>()

export const getRequestI18n = createIsomorphicFn()
  .client(() => i18n)
  .server(() => {
    let request: Request
    try {
      request = getRequest()
    } catch {
      // Module initialization and standalone scripts have no request context.
      return i18n
    }
    let instance = requestInstances.get(request)
    if (!instance) {
      instance = i18n.cloneInstance()
      requestInstances.set(request, instance)
    }
    return instance
  })

// Helpers outside React import the default instance and bypass I18nextProvider.
export default typeof window === "undefined"
  ? new Proxy(i18n, {
      get: (_, property) => Reflect.get(getRequestI18n(), property),
    })
  : i18n
