import { BookOpen, Building2, Network, Bot, User, Workflow, Heart, ScrollText, Lightbulb, type LucideIcon } from "lucide-react";
import type { MemoryScopeT, MemoryStrategyT } from "@/lib/types";

export const STRATEGY_META: Record<MemoryStrategyT, { label: string; description: string; icon: LucideIcon }> = {
  semantic: { label: "Fact", description: "Durable facts learned at work", icon: BookOpen },
  preference: { label: "Preference", description: "How a person likes work done", icon: Heart },
  summary: { label: "Summary", description: "What happened in a past run", icon: ScrollText },
  episodic: { label: "Lesson", description: "Lessons and reflections from experience", icon: Lightbulb },
};
export const SCOPE_META: Record<MemoryScopeT, { label: string; plural: string; icon: LucideIcon; description: string }> = {
  org: { label: "Organisation", plural: "Organisation", icon: Building2, description: "Company facts every agent can use" },
  division: { label: "Division", plural: "Divisions", icon: Network, description: "Shared blackboard for a team" },
  hire: { label: "Agent", plural: "Agents", icon: Bot, description: "An agent's own experience" },
  user: { label: "My preferences", plural: "My preferences", icon: User, description: "How you like work done; private to you and admins" },
  workflow: { label: "Workflow", plural: "Workflows", icon: Workflow, description: "Lessons from workflow runs" },
};
