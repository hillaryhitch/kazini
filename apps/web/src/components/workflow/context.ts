"use client";
import { createContext, useContext } from "react";
import type { Connector, Credential, Division, Hire } from "@/lib/types";

export interface StudioData { connectors: Connector[]; hires: Hire[]; divisions: Division[]; credentials: Credential[]; webhookUrl: string | null; /** hire id -> unmet connections (agents that need setup before they can run) */ agentSetup: Record<string, string[]> }
export const StudioContext = createContext<StudioData>({ connectors: [], hires: [], divisions: [], credentials: [], webhookUrl: null, agentSetup: {} });
export const useStudio = () => useContext(StudioContext);
