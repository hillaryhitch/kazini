"use client";
import { useCatalog } from "@/lib/queries";
import type { ActivityItem, AgentCategoryT } from "@/lib/types";
import { AgentPortrait, UserAvatar } from "./portrait";
import { LogoMark } from "@/components/shell/logo";

/** Resolves a template's category from the cached catalogue for portraits of agents referenced by id. */
export function useCategoryOf() {
  const { data } = useCatalog();
  return (templateId?: string | null): AgentCategoryT => data?.find((t) => t.id === templateId)?.category ?? "research";
}

export function ActorAvatar({ actor, size = 24 }: { actor: ActivityItem["actor"]; size?: number }) {
  const categoryOf = useCategoryOf();
  if (actor.kind === "hire" && actor.id) return <AgentPortrait seed={actor.id} category={categoryOf(actor.templateId)} size={size} name={actor.name} />;
  if (actor.kind === "system") return <LogoMark size={size} />;
  return <UserAvatar name={actor.name} size={size} />;
}
