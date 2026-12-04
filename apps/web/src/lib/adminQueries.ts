'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AdminFplLadCaptainSchema } from '@fant/shared';
import type {
  AdminFplLadCaptain,
  AdminFplLadCaptainAskBody,
  AdminFplLadCaptainUpdateBody,
  AdminNewsBody,
  AdminPushBody,
  AdminSettings,
  AdminUser,
  BroadcastBody,
  ChangePasswordBody,
  HiddenNewsList,
  IntegrationId,
  IntegrationList,
  IntegrationStatus,
  IntegrationUpdateBody,
  NewsItemId,
  ReportGroup,
  UserId,
} from '@fant/shared';
import { api, request } from './api';
import type { CreateAdminBody, ResolveAction } from './api';
import { patchPost, qk } from './queries';

/**
 * The admin console's queries and mutations. Out of lib/queries.ts so that only the admin chunks carry them — the
 * fan tabs' first load never downloads admin code (scripts/perf-budget.mjs).
 */

function replaceIntegration(list: IntegrationList | undefined, next: IntegrationStatus) {
  if (!list) return list;
  return { integrations: list.integrations.map((i) => (i.id === next.id ? next : i)) };
}

export function useAdminSettings(enabled: boolean) {
  return useQuery({
    queryKey: qk.adminSettings,
    queryFn: ({ signal }) => api.admin.settings({ signal }),
    enabled,
  });
}

export function useSaveAdminSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminSettings) => api.admin.saveSettings(body),
    onSuccess: (s) => {
      qc.setQueryData(qk.adminSettings, s);
      void qc.invalidateQueries({ queryKey: qk.config });
      void qc.invalidateQueries({ queryKey: ['league'] });
    },
  });
}

export function useAdmins(enabled: boolean) {
  return useQuery({ queryKey: qk.admins, queryFn: ({ signal }) => api.admin.admins({ signal }), enabled });
}

export function useCreateAdmin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateAdminBody) => api.admin.createAdmin(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.admins }),
  });
}

export function usePostNews() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminNewsBody) => api.admin.postNews(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['news'] }),
  });
}

export function useAdminPush() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminPushBody) => api.admin.push(body),
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.pushHealth }),
  });
}

export function useIntegrations(enabled: boolean) {
  return useQuery({
    queryKey: qk.integrations,
    queryFn: ({ signal }) => api.admin.integrations({ signal }),
    enabled,
    staleTime: 15_000,
  });
}

export function useUpdateIntegration(id: IntegrationId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: IntegrationUpdateBody) => api.admin.updateIntegration(id, body),
    onSuccess: (s) => qc.setQueryData<IntegrationList>(qk.integrations, (l) => replaceIntegration(l, s)),
  });
}

export function useSyncIntegration(id: IntegrationId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.admin.syncIntegration(id),
    onSuccess: (s) => {
      qc.setQueryData<IntegrationList>(qk.integrations, (l) => replaceIntegration(l, s));
      void qc.invalidateQueries({ queryKey: ['news'] });
    },
  });
}

export function useDisconnectInstagram() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.admin.disconnectInstagram(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.integrations }),
  });
}

export function useAdminReports(enabled: boolean) {
  return useQuery({
    queryKey: qk.adminReports,
    queryFn: ({ signal }) => api.admin.reports({ signal }),
    enabled,
    staleTime: 15_000,
  });
}

export function useResolveReport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ group, action }: { group: ReportGroup; action: ResolveAction }) =>
      api.admin.resolveReport(group.targetId, action),
    onSuccess: (_v, { group, action }) => {
      qc.setQueryData<ReportGroup[]>(qk.adminReports, (list) =>
        list?.filter((g) => g.targetId !== group.targetId),
      );
      if (action === 'remove') {
        if (group.target.kind === 'post') {
          patchPost(qc, group.target.post.id, () => null);
          qc.removeQueries({ queryKey: qk.post(group.target.post.id) });
        } else {
          void qc.invalidateQueries({ queryKey: qk.comments(group.target.comment.postId) });
          void qc.invalidateQueries({ queryKey: qk.post(group.target.comment.postId) });
        }
        void qc.invalidateQueries({ queryKey: qk.community });
      }
    },
  });
}

export function useAdminUsers(query: string, enabled: boolean) {
  return useQuery({
    queryKey: qk.adminUsers(query),
    queryFn: ({ signal }) => api.admin.users(query, { signal }),
    enabled,
    staleTime: 15_000,
    placeholderData: keepPreviousData,
  });
}

export function useSetUserEmail() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, email }: { id: UserId; email: string | null }) =>
      api.admin.setUserEmail(id, { email }),
    onSuccess: (_v, { id, email }) => {
      qc.setQueriesData<AdminUser[]>({ queryKey: ['admin', 'users'] }, (list) =>
        list?.map((u) => (u.id === id ? { ...u, email } : u)),
      );
      void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
  });
}

export function useBanUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: UserId; reason: string | null }) =>
      reason === null ? api.admin.unban(id) : api.admin.ban(id, reason),
    onSuccess: (_v, { id, reason }) => {
      qc.setQueriesData<AdminUser[]>({ queryKey: ['admin', 'users'] }, (list) =>
        list?.map((u) =>
          u.id === id
            ? { ...u, bannedAt: reason === null ? null : new Date().toISOString(), banReason: reason }
            : u,
        ),
      );
      void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
    },
  });
}

export function useHiddenNews(enabled: boolean) {
  return useQuery({
    queryKey: qk.hiddenNews,
    queryFn: ({ signal }) => api.admin.hiddenNews({ signal }),
    enabled,
    staleTime: 15_000,
  });
}

export function useRestoreNews() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: NewsItemId) => api.admin.restoreNews(id),
    onSuccess: (_v, id) => {
      qc.setQueryData<HiddenNewsList>(qk.hiddenNews, (l) =>
        l ? { items: l.items.filter((h) => h.item.id !== id) } : l,
      );
      void qc.invalidateQueries({ queryKey: ['news'] });
    },
  });
}

export function useBroadcastTargets(enabled: boolean) {
  return useQuery({
    queryKey: qk.broadcastTargets,
    queryFn: ({ signal }) => api.admin.broadcastTargets({ signal }),
    enabled,
    // Availability changes rarely (keys set, first subscriber) — refresh when the admin comes back to the tab.
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
}

export function useBroadcastHistory(enabled: boolean) {
  return useQuery({
    queryKey: qk.broadcasts,
    queryFn: ({ signal }) => api.admin.broadcasts({ signal }),
    enabled,
  });
}

export function useSendBroadcast() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BroadcastBody) => api.admin.broadcast(body),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.broadcasts });
      void qc.invalidateQueries({ queryKey: ['news'] });
    },
  });
}

export function useChangePassword() {
  return useMutation({ mutationFn: (body: ChangePasswordBody) => api.admin.changePassword(body) });
}

export function useAdminInvites(enabled: boolean) {
  return useQuery({ queryKey: qk.invites, queryFn: ({ signal }) => api.admin.invites({ signal }), enabled });
}

export function useCreateInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (label: string) => api.admin.createInvite({ label }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.invites }),
  });
}

export function useRevokeInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.admin.revokeInvite(id),
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.invites }),
  });
}

/** Admin: push delivery health (subscribed devices by service + the latest batches). */
export function useAdminPushHealth(enabled: boolean) {
  return useQuery({
    queryKey: qk.pushHealth,
    queryFn: ({ signal }) => api.admin.pushHealth({ signal }),
    enabled,
    staleTime: 30_000,
  });
}

/** Admin → Settings → Ask Alfie → "Alfie's captain pick (automatic)". Key kept here (not in qk): admin chunk only. */
const FPL_LAD_CAPTAIN_KEY = ['admin', 'fpl-lad-captain'] as const;
const FPL_LAD_CAPTAIN_PATH = '/v1/admin/fpl-lad-captain';

export function useFplLadCaptain(enabled: boolean) {
  return useQuery({
    queryKey: FPL_LAD_CAPTAIN_KEY,
    queryFn: ({ signal }) => request('GET', FPL_LAD_CAPTAIN_PATH, AdminFplLadCaptainSchema, { signal }),
    enabled,
    // The job may pick between visits: refresh when the admin comes back to the tab.
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}

export function useSaveFplLadCaptain() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminFplLadCaptainUpdateBody) =>
      request('PUT', FPL_LAD_CAPTAIN_PATH, AdminFplLadCaptainSchema, { body }),
    onSuccess: (d) => qc.setQueryData<AdminFplLadCaptain>(FPL_LAD_CAPTAIN_KEY, d),
  });
}

/** "Ask now" (one FPL Lad credit; can take ~5–20 s). 409 = no gameweek ahead. */
export function useAskFplLadCaptain() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AdminFplLadCaptainAskBody) =>
      request('POST', `${FPL_LAD_CAPTAIN_PATH}/ask`, AdminFplLadCaptainSchema, { body }),
    onSuccess: (d) => {
      qc.setQueryData<AdminFplLadCaptain>(FPL_LAD_CAPTAIN_KEY, d);
      // A pick changes the battle's FPL Lad row.
      void qc.invalidateQueries({ queryKey: qk.adminCaptainBattle });
      void qc.invalidateQueries({ queryKey: qk.captainBattle });
    },
  });
}
