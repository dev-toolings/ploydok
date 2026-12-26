// SPDX-License-Identifier: AGPL-3.0-only
import { useQuery } from "@tanstack/react-query";
import {
  ALL_PROBE_KEYS,
  ENV_FILE_PROBE_KEYS,
  MANIFEST_FILE_PROBE_KEYS,
  classifyStackWithManifests,
  parseEnvFile,
} from "@ploydok/shared";
import { ApiError, apiFetch } from "./api";
import type {
  ManifestContents,
  ManifestProbeKey,
  ParsedEnvVar,
  ProbeResults,
  RepositoryTarget,
  StackClassification,
} from "@ploydok/shared";

type Source = "github" | "gitlab";

interface FileExistsBatchResponse {
  files: Record<string, boolean>;
}
interface ManifestFileResponse {
  path: string;
  content: string;
}

function normalizedRoot(rootDir?: string): string {
  const root = rootDir?.trim().replace(/^\/+|\/+$/g, "");
  return root && root !== "." ? root : "";
}

function pathWithinRoot(path: string, rootDir?: string): string {
  const root = normalizedRoot(rootDir);
  return root ? `${root}/${path}` : path;
}

function buildFilesExistUrl(
  source: Source,
  fullName: string,
  paths: ReadonlyArray<string>,
  ref: string,
  organizationId?: string,
): string {
  const params = new URLSearchParams();
  for (const path of paths) params.append("path", path);
  params.set("ref", ref);

  if (source === "github") {
    const [owner, repo] = fullName.split("/");
    if (organizationId) params.set("organizationId", organizationId);
    return `/github/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(
      repo ?? "",
    )}/files-exist?${params.toString()}`;
  }

  return `/gitlab/repos/${encodeURIComponent(fullName)}/files-exist?${params.toString()}`;
}

function buildManifestFileUrl(
  source: Source,
  fullName: string,
  path: string,
  ref: string,
  organizationId?: string,
): string {
  const params = new URLSearchParams({ path, ref });

  if (source === "github") {
    const [owner, repo] = fullName.split("/");
    if (organizationId) params.set("organizationId", organizationId);
    return `/github/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(
      repo ?? "",
    )}/manifest-file?${params.toString()}`;
  }

  return `/gitlab/repos/${encodeURIComponent(fullName)}/manifest-file?${params.toString()}`;
}

async function runProbes(
  source: Source,
  fullName: string,
  ref: string,
  rootDir?: string,
  organizationId?: string,
): Promise<{ probes: ProbeResults; files: Record<string, boolean> }> {
  const paths = Array.from(
    new Set([...ALL_PROBE_KEYS, ...MANIFEST_FILE_PROBE_KEYS])
  )
  const repoPaths = paths.map((path) => pathWithinRoot(path, rootDir))
  const res = await apiFetch<FileExistsBatchResponse>(
    buildFilesExistUrl(source, fullName, repoPaths, ref, organizationId)
  )
  const out: ProbeResults = {}
  for (const key of ALL_PROBE_KEYS) {
    if (res.files[pathWithinRoot(key, rootDir)] === true) out[key] = true
  }
  const files = Object.fromEntries(
    paths.map((path) => [
      path,
      res.files[pathWithinRoot(path, rootDir)] === true,
    ])
  )
  return { probes: out, files }
}

export async function runStackClassificationProbes(
  source: Source,
  fullName: string,
  ref: string,
  rootDir?: string,
  organizationId?: string,
): Promise<{ probes: ProbeResults; classification: StackClassification }> {
  const { probes, files } = await runProbes(
    source,
    fullName,
    ref,
    rootDir,
    organizationId,
  )
  const manifestEntries = await Promise.all(
    MANIFEST_FILE_PROBE_KEYS.map(async (path) => {
      if (files[path] !== true) return null
      try {
        const response = await apiFetch<ManifestFileResponse>(
          buildManifestFileUrl(
            source,
            fullName,
            pathWithinRoot(path, rootDir),
            ref,
            organizationId,
          )
        )
        return [path, response.content] as const
      } catch (error) {
        if (
          error instanceof ApiError &&
          (error.status === 413 ||
            error.code === "MANIFEST_TOO_LARGE" ||
            error.code === "manifest_too_large")
        ) {
          return null
        }
        throw error
      }
    })
  )
  const manifests: ManifestContents = Object.fromEntries(
    manifestEntries.filter((entry): entry is [ManifestProbeKey, string] =>
      Boolean(entry)
    )
  )
  const classification = classifyStackWithManifests(probes, manifests)
  return { probes, classification }
}

export function detectedEnvFiles(
  probes: ProbeResults | undefined,
): Array<string> {
  if (!probes) return [];
  return ENV_FILE_PROBE_KEYS.filter((path) => probes[path] === true);
}

interface EnvFileResponse {
  path: string;
  content: string;
}

function buildEnvFileUrl(
  source: Source,
  fullName: string,
  path: string,
  ref: string,
  organizationId?: string,
): string {
  const params = new URLSearchParams({ path, ref });

  if (source === "github") {
    const [owner, repo] = fullName.split("/");
    if (organizationId) params.set("organizationId", organizationId);
    return `/github/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(
      repo ?? "",
    )}/env-file?${params.toString()}`;
  }

  return `/gitlab/repos/${encodeURIComponent(fullName)}/env-file?${params.toString()}`;
}

export async function importEnvFileVars(params: {
  source: Source;
  fullName: string;
  path: string;
  ref: string;
  rootDir?: string;
  organizationId?: string;
}): Promise<Array<ParsedEnvVar>> {
  const response = await apiFetch<EnvFileResponse>(
    buildEnvFileUrl(
      params.source,
      params.fullName,
      pathWithinRoot(params.path, params.rootDir),
      params.ref,
      params.organizationId,
    ),
  );
  return parseEnvFile(response.content);
}

export interface UseStackClassificationResult {
  data: StackClassification | undefined;
  probes: ProbeResults | undefined;
  isLoading: boolean;
  isFetching: boolean;
  error: ApiError | null;
}

/**
 * Runs the full probe set in parallel against the given repo + ref and
 * returns a deterministic StackClassification. Enabled only when both
 * fullName and ref are provided.
 */
export function useStackClassification(
  source: Source | undefined,
  fullName: string | undefined,
  ref: string | undefined,
  rootDir?: string,
  organizationId?: string,
): UseStackClassificationResult {
  const enabled = Boolean(source && fullName && ref);
  const query = useQuery<
    { probes: ProbeResults; classification: StackClassification },
    ApiError
  >({
    queryKey: [
      "stack-classifier",
      source ?? "",
      fullName ?? "",
      ref ?? "",
      normalizedRoot(rootDir),
      organizationId ?? "",
    ],
    queryFn: async () => {
      return runStackClassificationProbes(
        source as Source,
        fullName as string,
        ref as string,
        rootDir,
        organizationId,
      );
    },
    enabled: enabled && (source !== "github" || Boolean(organizationId)),
    staleTime: 5 * 60_000,
  });

  return {
    data: query.data?.classification,
    probes: query.data?.probes,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
  };
}

/** Discover real repository paths independently of the currently selected root. */
export function useRepositoryTargets(
  source: Source | undefined,
  fullName: string | undefined,
  ref: string | undefined,
  organizationId?: string,
) {
  return useQuery<
    { targets: Array<RepositoryTarget> },
    ApiError
  >({
    queryKey: ["repository-targets", source, fullName, ref, organizationId],
    enabled: Boolean(
      source &&
        fullName &&
        ref &&
        (source !== "github" || organizationId)
    ),
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams({ ref: ref! })
      if (source === "github" && organizationId) {
        params.set("organizationId", organizationId)
      }
      const repoPath =
        source === "github"
          ? fullName!.split("/").map(encodeURIComponent).join("/")
          : encodeURIComponent(fullName!)
      return apiFetch(
        `/${source}/repos/${repoPath}/deployment-targets?${params}`
      )
    },
  })
}
