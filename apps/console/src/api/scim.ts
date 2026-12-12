import type {
  CreateScimTokenResponse,
  ListScimTokensResponse,
  ScimToken,
} from "@cloudable/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { apiGet, apiPost } from "@/lib/api-client";

/**
 * SCIM tokens: what Microsoft Entra ID presents to `/scim/v2` to provision people. Wired to
 * `apps/control-plane/src/http/routes/scim-tokens.ts`. Admins only. The plain token comes back
 * once, from `useCreateScimToken`; listing never shows it.
 */
export const scimKeys = {
  tokens: ["scim", "tokens"] as const,
};

export function useScimTokens() {
  return useQuery({
    queryKey: scimKeys.tokens,
    queryFn: () => apiGet<ListScimTokensResponse>("/api/v1/scim/tokens"),
    staleTime: 0,
  });
}

export function useCreateScimToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<CreateScimTokenResponse>("/api/v1/scim/tokens", {}),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: scimKeys.tokens }),
  });
}

export function useRevokeScimToken() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) =>
      apiPost<ScimToken>(`/api/v1/scim/tokens/${tokenId}/revoke`, {}),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: scimKeys.tokens }),
  });
}

/** The last time Entra called with a token that still works. Null if it never has. */
export function lastSync(tokens: ReadonlyArray<ScimToken>): string | null {
  const used = tokens
    .filter((t) => t.revokedAt === null && t.lastUsedAt !== null)
    .map((t) => t.lastUsedAt as string)
    .sort();
  return used.at(-1) ?? null;
}
