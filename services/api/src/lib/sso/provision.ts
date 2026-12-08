/**
 * Turn a verified external identity into a Kazini user + membership (ARCHITECTURE §16.4):
 * identity linking by (provider, subject), invitation redemption, just-in-time provisioning into
 * the provider's org, and role sync from IdP groups. Every change is audited.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Role } from "@kazini/shared";
import type { Database } from "../../db/client.js";
import { invitations, memberships, userIdentities, users } from "../../db/schema.js";
import { writeAudit } from "../audit.js";
import { membershipRole, userOrgs } from "../auth.js";
import type { Provider } from "./config.js";
import { SsoRejected } from "./oidc.js";
import { mapGroupsToRole, resolveRole } from "./roles.js";

export interface ExternalIdentity { subject: string; email: string; name: string | null; groups: string[] }
export interface ProvisionResult { userId: string; orgId: string | null; created: boolean; roleChanged: { from: Role | null; to: Role } | null }

export async function orgIdBySlug(database: Database, slug: string): Promise<string | null> {
  const [o] = await database.db.execute<{ id: string }>(sql`select id from kz_org_by_slug(${slug})`);
  return o?.id ?? null;
}

export async function provisionExternalUser(database: Database, p: Provider, ident: ExternalIdentity, ctx: { ip?: string }): Promise<ProvisionResult> {
  const email = ident.email.toLowerCase();
  const provider = p.id;
  // 1. Returning user by stable subject, else by email.
  const [link] = await database.db.select().from(userIdentities)
    .where(and(eq(userIdentities.provider, provider), eq(userIdentities.subject, ident.subject))).limit(1);
  let [u] = link
    ? await database.db.select().from(users).where(eq(users.id, link.userId)).limit(1)
    : await database.db.select().from(users).where(sql`lower(${users.email}) = ${email}`).limit(1);

  const pending = await database.db.execute<{ id: string; org_id: string; role: Role }>(sql`select * from kz_pending_invitations_for_email(${email})`);
  const targetOrg = p.org ? await orgIdBySlug(database, p.org) : null;
  let created = false;
  if (!u) {
    if (pending.length === 0 && !(p.jitEnabled && targetOrg)) throw new SsoRejected("not_invited");
    [u] = await database.db.insert(users).values({ email, name: ident.name ?? email.split("@")[0]! }).returning();
    created = true;
  }
  if (u!.disabled) throw new SsoRejected("disabled");
  const userId = u!.id;

  await database.db.insert(userIdentities).values({ userId, provider, subject: ident.subject, email })
    .onConflictDoUpdate({ target: [userIdentities.provider, userIdentities.subject], set: { email, lastLoginAt: new Date() } });

  for (const inv of pending) {
    await database.withOrg(inv.org_id, async (tx) => {
      await tx.insert(memberships).values({ orgId: inv.org_id, userId, role: inv.role }).onConflictDoNothing();
      await tx.update(invitations).set({ acceptedAt: new Date() }).where(and(eq(invitations.orgId, inv.org_id), eq(invitations.id, inv.id)));
    });
  }

  // 2. JIT membership + role sync in the provider's org.
  let roleChanged: ProvisionResult["roleChanged"] = null;
  if (targetOrg) {
    const existing = await membershipRole(database, targetOrg, userId);
    const { role, source } = resolveRole(p, ident.groups, existing);
    const matched = mapGroupsToRole(ident.groups, p.roleMapping) !== null;
    await database.withOrg(targetOrg, async (tx) => {
      if (existing === null) {
        if (!p.jitEnabled) return;
        await tx.insert(memberships).values({ orgId: targetOrg, userId, role }).onConflictDoNothing();
        await writeAudit(tx, {
          orgId: targetOrg, actorUserId: userId, action: "auth.user_provisioned", targetType: "user", targetId: userId, ip: ctx.ip,
          data: { provider, role, roleSource: source, newUser: created },
        });
        roleChanged = { from: null, to: role };
        return;
      }
      if (role === existing || source === "existing") return;
      if (existing === "owner") {
        const [c] = await tx.execute<{ n: number }>(sql`select kz_owner_count(${targetOrg}::uuid) as n`);
        if (Number(c?.n ?? 0) <= 1) {
          await writeAudit(tx, { orgId: targetOrg, actorUserId: userId, action: "auth.role_sync_skipped", targetType: "user", targetId: userId, ip: ctx.ip, data: { provider, reason: "last_owner", wanted: role } });
          return;
        }
      }
      await tx.update(memberships).set({ role }).where(and(eq(memberships.orgId, targetOrg), eq(memberships.userId, userId)));
      await writeAudit(tx, {
        orgId: targetOrg, actorUserId: userId, action: "auth.role_changed", targetType: "user", targetId: userId, ip: ctx.ip,
        data: { provider, from: existing, to: role, roleSource: source, groupMatched: matched },
      });
      roleChanged = { from: existing, to: role };
    });
  }
  if ((await userOrgs(database, userId)).length === 0) throw new SsoRejected("no_membership");
  return { userId, orgId: targetOrg ?? pending[0]?.org_id ?? null, created, roleChanged };
}
