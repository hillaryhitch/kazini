import { redirect } from "next/navigation";

/** The api hands out `/accept-invitation?token=…`; the web route is `/invite/:token`. */
export default async function AcceptInvitationRedirect({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  redirect(token ? `/invite/${encodeURIComponent(token)}` : "/login");
}
