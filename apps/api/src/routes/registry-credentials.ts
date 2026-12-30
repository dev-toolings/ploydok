// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { createDb } from "@ploydok/db";
import {
  deleteRegistryCredential,
  insertRegistryCredential,
  listRegistryCredentials,
  updateRegistryCredential,
} from "@ploydok/db/queries";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { AuthUser } from "../auth/middleware";
import { requireScope } from "../auth/require-scope";
import { decryptField, encryptField } from "../github/app-credentials";
import { childLogger } from "../logger";
import { env } from "../env";
import { normalizeRegistryHost, verifyRegistryLogin } from "../services/registry-login";

const log = childLogger("registry.routes");

type Env = { Variables: { user?: AuthUser } };
export const registryCredentialsRouter = new Hono<Env>();

const db = createDb(env.DATABASE_URL);

const CreateBody = z.object({
  label: z.string().min(1).max(64),
  registryHost: z.string().min(1).max(256),
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(512),
});
const UpdateBody = CreateBody.partial();

const HOST_INVALID = {
  error: { code: "REGISTRY_HOST_INVALID", message: "Invalid registry host" },
};
const LOGIN_REJECTED = {
  error: {
    code: "REGISTRY_LOGIN_REJECTED",
    message: "The registry rejected this username or token",
  },
};
const NOT_FOUND = {
  error: { code: "NOT_FOUND", message: "Registry credential not found" },
};

registryCredentialsRouter.get("/", requireScope("secrets:read"), async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "unauthenticated" }, 401);

  const rows = await listRegistryCredentials(db, user.id);
  return c.json({
    credentials: rows.map((r) => ({
      id: r.id,
      label: r.label,
      registryHost: r.registry_host,
      username: r.username,
      createdAt: r.created_at?.toISOString(),
    })),
  });
});

registryCredentialsRouter.post("/", requireScope("secrets:write"), async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "unauthenticated" }, 401);

  const body = await c.req.json().catch(() => null);
  const parsed = CreateBody.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }
  const input = parsed.data;
  const registryHost = normalizeRegistryHost(input.registryHost);
  if (!registryHost) {
    return c.json(HOST_INVALID, 400);
  }

  const login = await verifyRegistryLogin({ ...input, registryHost });
  if (login === "rejected") {
    return c.json(LOGIN_REJECTED, 400);
  }
  // Saved anyway: the registry may live on a network only the agent reaches.
  // The response says so, and the UI warns the user.
  if (login !== "accepted") {
    log.warn({ host: registryHost, login }, "registry login not verified");
  }

  const enc = await encryptField(input.password);
  const id = nanoid();
  await insertRegistryCredential(db, {
    id,
    user_id: user.id,
    label: input.label,
    registry_host: registryHost,
    username: input.username,
    password_enc: enc.enc,
    password_nonce: enc.nonce,
  });

  return c.json(
    {
      id,
      label: input.label,
      registryHost,
      username: input.username,
      verified: login === "accepted",
    },
    201,
  );
});

registryCredentialsRouter.patch("/:id", requireScope("secrets:write"), async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "unauthenticated" }, 401);

  const parsed = UpdateBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json(
      { error: { code: "VALIDATION_ERROR", message: parsed.error.message } },
      400,
    );
  }
  const input = parsed.data;
  const id = c.req.param("id");
  const current = await getRegistryAuthForCredential(db, user.id, id);
  if (!current) return c.json(NOT_FOUND, 404);

  const currentHost = normalizeRegistryHost(current.host) ?? current.host;
  const registryHost =
    input.registryHost === undefined
      ? currentHost
      : normalizeRegistryHost(input.registryHost);
  if (!registryHost) return c.json(HOST_INVALID, 400);
  // The stored token was given for one registry: never send it to another.
  if (registryHost !== currentHost && !input.password) {
    return c.json(
      {
        error: {
          code: "REGISTRY_PASSWORD_REQUIRED",
          message: "Enter the password again to change the registry host",
        },
      },
      400,
    );
  }

  const username = input.username ?? current.username;
  // A rename must work even when the stored token has expired.
  const loginChanged =
    registryHost !== currentHost ||
    username !== current.username ||
    input.password !== undefined;
  const login = loginChanged
    ? await verifyRegistryLogin({
        registryHost,
        username,
        password: input.password ?? current.password,
      })
    : null;
  if (login === "rejected") return c.json(LOGIN_REJECTED, 400);

  const enc = input.password ? await encryptField(input.password) : null;
  const ok = await updateRegistryCredential(db, user.id, id, {
    registry_host: registryHost,
    username,
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(enc ? { password_enc: enc.enc, password_nonce: enc.nonce } : {}),
  });
  if (!ok) return c.json(NOT_FOUND, 404);
  return c.json({ id, verified: login === null ? null : login === "accepted" });
});

registryCredentialsRouter.post("/:id/test", requireScope("secrets:write"), async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "unauthenticated" }, 401);

  const current = await getRegistryAuthForCredential(db, user.id, c.req.param("id"));
  if (!current) return c.json(NOT_FOUND, 404);
  const registryHost = normalizeRegistryHost(current.host);
  if (!registryHost) return c.json(HOST_INVALID, 400);
  return c.json({
    result: await verifyRegistryLogin({
      registryHost,
      username: current.username,
      password: current.password,
    }),
  });
});

registryCredentialsRouter.delete("/:id", requireScope("secrets:write"), async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "unauthenticated" }, 401);
  const ok = await deleteRegistryCredential(db, user.id, c.req.param("id"));
  if (!ok) return c.json({ error: "not_found" }, 404);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Internal helper — decrypts a credential for the worker / image-pull.
// Not exposed as a route.
// ---------------------------------------------------------------------------

export async function getRegistryAuthForCredential(
  db_: ReturnType<typeof createDb>,
  userId: string,
  credentialId: string,
): Promise<{ username: string; password: string; host: string } | null> {
  const { getRegistryCredential } = await import("@ploydok/db/queries");
  const row = await getRegistryCredential(db_, userId, credentialId);
  if (!row) return null;
  const password = await decryptField(
    row.password_enc as Buffer,
    row.password_nonce as Buffer,
  );
  return { username: row.username, password, host: row.registry_host };
}
