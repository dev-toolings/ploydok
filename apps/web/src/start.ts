// SPDX-License-Identifier: AGPL-3.0-only
import { createSerializationAdapter } from "@tanstack/react-router"
import {
  createIsomorphicFn,
  createMiddleware,
  createStart,
} from "@tanstack/react-start"
import {
  getResponseStatus,
  setResponseStatus,
} from "@tanstack/react-start/server"
import { ApiError } from "./lib/api/errors"

// TanStack assigns 500 to every thrown loader error. Keep the upstream
// status on the current request, including for errors on nested routes.
const rememberStatus = createIsomorphicFn()
  .client((_status: number) => {})
  .server((status: number) => {
    if (Number.isInteger(status) && status >= 400 && status <= 599)
      setResponseStatus(status)
  })

const routeStatus = createMiddleware().server(async ({ next, handlerType }) => {
  const result = await next()
  if (handlerType !== "router" || result.response.status !== 500) return result
  const status = getResponseStatus()
  if (status < 400 || status > 599 || status === 500) return result
  return new Response(result.response.body, {
    status,
    headers: result.response.headers,
  })
})

// Route errors are embedded in the hydration script, even when their message
// is hidden by the page. Only send fields needed for recovery and support.
const apiErrorAdapter = createSerializationAdapter({
  key: "ploydok-api-error",
  test: (value): value is ApiError => value instanceof ApiError,
  toSerializable: (error) => {
    rememberStatus(error.status)
    const id = error.request?.requestId
    return {
      status: error.status,
      code: [
        "SECOND_FACTOR_REQUIRED",
        "BACKEND_UNAVAILABLE",
        "SESSION_EXPIRED",
      ].includes(error.code)
        ? error.code
        : "HTTP_ERROR",
      requestId: id && /^[A-Za-z0-9_-]{12}$/.test(id) ? id : null,
    }
  },
  fromSerializable: (value) =>
    new ApiError(
      value.status,
      value.code,
      value.code,
      undefined,
      value.requestId
        ? { method: "", url: "", requestId: value.requestId }
        : undefined
    ),
})

export const startInstance = createStart(() => ({
  requestMiddleware: [routeStatus],
  serializationAdapters: [apiErrorAdapter],
}))
