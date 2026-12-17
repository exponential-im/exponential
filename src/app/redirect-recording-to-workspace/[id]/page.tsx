import { redirect, notFound } from "next/navigation";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { resolveMeetingRedirectPath } from "~/server/services/meetings/meetingRedirectPath";

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function RedirectRecordingPage({ params }: PageProps) {
  const { id } = await params;
  const session = await auth();

  // Signed out, no such meeting, or a meeting the viewer cannot see: all three
  // are "not found", so the id never reveals a workspace or project slug.
  const path = await resolveMeetingRedirectPath(db, session?.user?.id, id);
  if (!path) {
    notFound();
  }

  redirect(path);
}
