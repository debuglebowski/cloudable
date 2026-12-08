import type {
  CreateEnrollTokenResponse,
  DeviceCredentialView,
  DeviceEnrollmentResponse,
  EnrollTokenView,
} from "@cloudable/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ApiError, apiGet, apiPost, refusalReason } from "@/lib/api-client";

/**
 * A device's enroll tokens and credentials (decision D8). Wired to
 * `apps/control-plane/src/http/routes/enrollment.ts`. The owner or an admin. No secret is
 * ever listed; the plain token comes back once, from `useCreateEnrollToken`.
 */
export const enrollmentKeys = {
  device: (deviceId: string) => ["devices", deviceId, "enrollment"] as const,
};

/** The control plane's own sentence for a refusal, without the method and path. */
export function enrollmentErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.body && typeof error.body === "object") {
    const inner = (error.body as { error?: { message?: unknown } }).error;
    if (inner && typeof inner.message === "string") return inner.message;
  }
  if (error instanceof Error) return refusalReason(error) ?? error.message;
  return String(error);
}

export function useDeviceEnrollment(deviceId: string, enabled: boolean) {
  return useQuery({
    queryKey: enrollmentKeys.device(deviceId),
    queryFn: () => apiGet<DeviceEnrollmentResponse>(`/api/v1/devices/${deviceId}/enrollment`),
    enabled,
  });
}

function useInvalidate(deviceId: string) {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: enrollmentKeys.device(deviceId) });
  };
}

export function useCreateEnrollToken(deviceId: string) {
  const invalidate = useInvalidate(deviceId);
  return useMutation({
    mutationFn: () =>
      apiPost<CreateEnrollTokenResponse>(`/api/v1/devices/${deviceId}/enroll-tokens`, {}),
    onSuccess: invalidate,
  });
}

export function useRevokeEnrollToken(deviceId: string) {
  const invalidate = useInvalidate(deviceId);
  return useMutation({
    mutationFn: (tokenId: string) =>
      apiPost<EnrollTokenView>(`/api/v1/devices/${deviceId}/enroll-tokens/${tokenId}/revoke`, {}),
    onSuccess: invalidate,
  });
}

export function useRevokeDeviceCredential(deviceId: string) {
  const invalidate = useInvalidate(deviceId);
  return useMutation({
    mutationFn: (credentialId: string) =>
      apiPost<DeviceCredentialView>(
        `/api/v1/devices/${deviceId}/credentials/${credentialId}/revoke`,
        {},
      ),
    onSuccess: invalidate,
  });
}
