"use client";

import {
  Alert,
  Avatar,
  Badge,
  Button,
  Container,
  Group,
  Skeleton,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import {
  IconAlertCircle,
  IconCheck,
  IconClock,
  IconMail,
  IconX,
} from "@tabler/icons-react";
import { useParams, useRouter } from "next/navigation";
import { signOut } from "next-auth/react";
import { useEffect, type ReactNode } from "react";
import { api } from "~/trpc/react";
import { Panel } from "~/app/_components/ui";

/**
 * Landing page for a project invitation (a guest invited to one project).
 * Public: signed-out visitors are sent to sign in or sign up as the invited
 * address. Sign-up auto-accepts the invitation, so the usual path back here
 * finds the viewer already a member and forwards them to the project.
 */
export default function ProjectInviteAcceptPage() {
  const params = useParams();
  const router = useRouter();
  const token = params.token as string;
  const signInUrl = `/signin?callbackUrl=${encodeURIComponent(`/project-invite/${token}`)}`;

  const {
    data: invitation,
    isLoading,
    error,
  } = api.projectInvitation.getByToken.useQuery(
    { token },
    // A bad link is a NOT_FOUND, not a blip: show it at once, don't retry.
    { enabled: !!token, retry: false },
  );

  const acceptMutation = api.projectInvitation.accept.useMutation({
    onSuccess: (data) => {
      window.location.href = data.projectPath ?? "/";
    },
  });
  const utils = api.useUtils();
  const declineMutation = api.projectInvitation.decline.useMutation({
    onSuccess: () => void utils.projectInvitation.getByToken.invalidate({ token }),
  });

  // Already in (auto-accepted at sign-up, or accepted earlier): go straight there.
  const memberPath = invitation?.isMember ? invitation.projectPath : null;
  useEffect(() => {
    if (memberPath) window.location.href = memberPath;
  }, [memberPath]);

  if (isLoading || memberPath) {
    return (
      <Shell>
        <Stack gap="md" align="center">
          <Skeleton height={60} width={60} circle />
          <Skeleton height={24} width={200} />
          <Skeleton height={16} width={300} />
          <Skeleton height={40} width={150} />
        </Stack>
      </Shell>
    );
  }

  if (error ?? !invitation) {
    return (
      <Notice
        icon={<IconAlertCircle size={48} className="text-error-text" />}
        title="Invalid invitation"
        body="This invitation link is invalid or has been cancelled."
        action={<Button variant="light" onClick={() => router.push("/")}>Go to Home</Button>}
      />
    );
  }

  if (invitation.status === "pending" && invitation.isExpired) {
    return (
      <Notice
        icon={<IconClock size={48} className="text-warning-text" />}
        title="Invitation expired"
        body="This invitation has expired. Ask the person who invited you to resend it."
        action={<Button variant="light" onClick={() => router.push("/")}>Go to Home</Button>}
      />
    );
  }

  if (invitation.status === "declined") {
    return (
      <Notice
        icon={<IconX size={48} className="text-text-muted" />}
        title="Invitation declined"
        body="You declined this invitation. Ask the person who invited you if you change your mind."
        action={<Button variant="light" onClick={() => router.push("/")}>Go to Home</Button>}
      />
    );
  }

  const roleBadge = (
    <Badge color={invitation.role === "viewer" ? "gray" : "green"} component="span">
      {invitation.role}
    </Badge>
  );

  if (!invitation.isLoggedIn) {
    return (
      <Shell>
        <Stack gap="lg" className="py-4">
          <InviteHeading
            projectName={invitation.projectName}
            subtitle={
              <>
                {invitation.inviterName ?? "Someone"} invited you as {roleBadge}
              </>
            }
          />
          <Alert color="blue" icon={<IconMail size={16} />}>
            <Text size="sm" className="text-text-primary">
              Sign in or create an account with <strong>{invitation.email}</strong> to
              accept. You&apos;ll see this project only.
            </Text>
          </Alert>
          <Group justify="center">
            <Button onClick={() => router.push(signInUrl)} leftSection={<IconCheck size={16} />}>
              Sign in to accept
            </Button>
          </Group>
        </Stack>
      </Shell>
    );
  }

  if (!invitation.isForCurrentUser) {
    return (
      <Notice
        icon={<IconMail size={48} className="text-text-muted" />}
        title="Wrong account"
        body={
          <>
            This invitation was sent to <strong>{invitation.email}</strong>. Sign in
            with that address to accept it.
          </>
        }
        action={
          // /signin sends a signed-in visitor to /home, so sign out first and
          // come back through sign-in to this invitation.
          <Button variant="light" onClick={() => void signOut({ callbackUrl: signInUrl })}>
            Sign in with a different account
          </Button>
        }
      />
    );
  }

  if (invitation.status !== "pending") {
    // Accepted, but the viewer is no longer a member (removed since).
    return (
      <Notice
        icon={<IconCheck size={48} className="text-text-muted" />}
        title="Invitation already used"
        body="This invitation has already been accepted. Ask the person who invited you if you need access again."
        action={<Button variant="light" onClick={() => router.push("/")}>Go to Home</Button>}
      />
    );
  }

  return (
    <Shell>
      <Stack gap="lg" className="py-4">
        <InviteHeading
          projectName={invitation.projectName}
          subtitle="You've been invited to this project"
        />

        <Panel variant="default" radius="md" padding="md">
          <Stack gap="sm">
            <Row label="Project">{invitation.projectName}</Row>
            {invitation.workspaceName && (
              <Row label="Workspace">{invitation.workspaceName}</Row>
            )}
            <Row label="Your role">{roleBadge}</Row>
            <Row label="Invited by">{invitation.inviterName ?? "—"}</Row>
          </Stack>
        </Panel>

        <Text size="sm" className="text-center text-text-secondary">
          You&apos;ll see this project only, not the rest of the workspace.
        </Text>

        {(acceptMutation.error ?? declineMutation.error) && (
          <Alert color="red" icon={<IconAlertCircle size={16} />}>
            {(acceptMutation.error ?? declineMutation.error)?.message}
          </Alert>
        )}

        <Group justify="center" gap="md">
          <Button
            variant="subtle"
            onClick={() => declineMutation.mutate({ token })}
            loading={declineMutation.isPending}
            disabled={acceptMutation.isPending}
            className="text-text-secondary"
          >
            Decline
          </Button>
          <Button
            onClick={() => acceptMutation.mutate({ token })}
            loading={acceptMutation.isPending}
            disabled={declineMutation.isPending}
            leftSection={<IconCheck size={16} />}
          >
            Accept invitation
          </Button>
        </Group>
      </Stack>
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <Container size="sm" className="py-16">
      <Panel variant="default" radius="lg" padding="lg">
        {children}
      </Panel>
    </Container>
  );
}

function Notice({
  icon,
  title,
  body,
  action,
}: {
  icon: ReactNode;
  title: string;
  body: ReactNode;
  action: ReactNode;
}) {
  return (
    <Shell>
      <Stack gap="md" align="center" className="py-8">
        {icon}
        <Title order={2} className="text-text-primary">
          {title}
        </Title>
        <Text className="text-center text-text-secondary">{body}</Text>
        {action}
      </Stack>
    </Shell>
  );
}

function InviteHeading({ projectName, subtitle }: { projectName: string; subtitle: ReactNode }) {
  return (
    <Stack gap="md" align="center">
      <Avatar size="xl" color="brand" radius="xl">
        {projectName.charAt(0).toUpperCase()}
      </Avatar>
      <div className="text-center">
        <Title order={2} className="text-text-primary">
          Join {projectName}
        </Title>
        <Text component="div" className="mt-1 text-text-secondary">
          {subtitle}
        </Text>
      </div>
    </Stack>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Group justify="space-between">
      <Text size="sm" className="text-text-muted">
        {label}
      </Text>
      <Text size="sm" component="div" className="font-medium text-text-primary">
        {children}
      </Text>
    </Group>
  );
}
