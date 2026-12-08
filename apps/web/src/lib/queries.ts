"use client";
import { useQuery } from "@tanstack/react-query";
import { api, MOCK } from "./api";

export const qk = {
  me: ["me"] as const,
  dashboard: ["dashboard"] as const,
  catalog: (q?: string, c?: string) => ["catalog", q ?? "", c ?? ""] as const,
  agent: (id: string) => ["catalog", "agent", id] as const,
  divisionTemplates: ["catalog", "divisions"] as const,
  hires: ["hires"] as const,
  hire: (id: string) => ["hires", id] as const,
  divisions: ["divisions"] as const,
  division: (id: string) => ["divisions", id] as const,
  tasks: (f: object) => ["tasks", f] as const,
  runs: (f: object) => ["runs", f] as const,
  run: (id: string) => ["runs", "detail", id] as const,
  approvals: (s?: string) => ["approvals", s ?? "all"] as const,
  workflows: ["workflows"] as const,
  workflow: (id: string) => ["workflows", id] as const,
  connectors: ["connectors"] as const,
  credentials: ["credentials"] as const,
  billing: (from?: string, to?: string) => ["billing", from ?? "", to ?? ""] as const,
  invoices: ["invoices"] as const,
  members: ["members"] as const,
  audit: (f: object) => ["audit", f] as const,
  memory: (f: object) => ["memory", f] as const,
  memoryHealth: ["memory", "health"] as const,
  memoryPolicy: ["memory", "policy"] as const,
  hireRequests: (f: object = {}) => ["hire-requests", f] as const,
  authProviders: ["auth", "providers"] as const,
  ssoConfig: ["auth", "sso-config"] as const,
  devices: ["devices"] as const,
  alertPrefs: ["notifications", "prefs"] as const,
  device: (id: string) => ["devices", id] as const,
  devicePrompts: ["devices", "prompts"] as const,
  deviceProposals: ["devices", "proposals"] as const,
  deviceNotes: ["devices", "notifications"] as const,
  deviceAdmin: ["devices", "admin"] as const,
  harnesses: ["harnesses"] as const,
};

/** Live-ish polling interval: tight in mock (simulated ticker), relaxed against the real api (SSE covers runs). */
export const LIVE_MS = MOCK ? 3000 : 8000;

export const useMeQuery = () => useQuery({ queryKey: qk.me, queryFn: api.auth.me, staleTime: 60_000 });
export const useConnectors = () => useQuery({ queryKey: qk.connectors, queryFn: api.connectors.list, staleTime: 5 * 60_000 });
export const useHarnesses = () => useQuery({ queryKey: qk.harnesses, queryFn: api.harnesses.list, staleTime: 60_000 });
export const useHires = () => useQuery({ queryKey: qk.hires, queryFn: api.hires.list });
export const useCatalog = () => useQuery({ queryKey: qk.catalog(), queryFn: () => api.catalog.agents() , staleTime: 5 * 60_000 });
export const useCredentials = () => useQuery({ queryKey: qk.credentials, queryFn: api.credentials.list });
export const usePendingApprovals = () => useQuery({ queryKey: qk.approvals("pending"), queryFn: () => api.approvals.list("pending"), refetchInterval: LIVE_MS * 3 });
/** Pending hire requests (admins: all; others: their own). */
export const usePendingHireRequests = (enabled = true) => useQuery({ queryKey: qk.hireRequests({ status: "pending" }), queryFn: () => api.hireRequests.list({ status: "pending" }), refetchInterval: LIVE_MS * 3, enabled });

// --- Desktop Link ---
export const useDevices = () => useQuery({ queryKey: qk.devices, queryFn: api.devices.list, refetchInterval: LIVE_MS * 2 });
export const useDevice = (id: string | null) => useQuery({ queryKey: qk.device(id ?? ""), queryFn: () => api.devices.get(id!), enabled: !!id, refetchInterval: LIVE_MS * 2 });
export const useDevicePrompts = () => useQuery({ queryKey: qk.devicePrompts, queryFn: api.devices.prompts, refetchInterval: LIVE_MS });
export const useProposals = () => useQuery({ queryKey: qk.deviceProposals, queryFn: () => api.devices.proposals(), refetchInterval: LIVE_MS * 2 });
export const useDeviceNotes = () => useQuery({ queryKey: qk.deviceNotes, queryFn: api.devices.notifications, refetchInterval: LIVE_MS * 3 });
export const useDeviceAdmin = (enabled: boolean) => useQuery({ queryKey: qk.deviceAdmin, queryFn: api.devices.admin, enabled });
export const useAlertPrefs = () => useQuery({ queryKey: qk.alertPrefs, queryFn: api.notifications.prefs });
