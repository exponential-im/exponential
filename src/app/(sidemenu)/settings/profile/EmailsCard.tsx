'use client';

import { Suspense, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ActionIcon, Badge, Button, Group, Paper, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconMail, IconTrash } from '@tabler/icons-react';
import { api } from '~/trpc/react';

/**
 * Opens the `?verify_email=<token>` link from the verification email: verifies
 * the address, says so, and strips the token from the URL. Its own component
 * so `useSearchParams` sits inside a Suspense boundary.
 */
function VerifyFromLink() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const utils = api.useUtils();
  const token = searchParams.get('verify_email');
  const started = useRef(false);

  const verify = api.userEmail.verify.useMutation({
    onSuccess: async (res) => {
      await utils.userEmail.list.invalidate();
      notifications.show({
        title: 'Address verified',
        message: `Email forwarded from ${res.email} now files as you.`,
        color: 'green',
      });
    },
    onError: (error) => {
      notifications.show({ title: 'Address not verified', message: error.message, color: 'red' });
    },
  });

  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    verify.mutate({ token });
    const params = new URLSearchParams(searchParams.toString());
    params.delete('verify_email');
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  }, [token, searchParams, router, pathname, verify]);

  return null;
}

/**
 * Settings → Profile card for extra email addresses (ticket loud.shore).
 * A verified address counts as you for Email-in: mail forwarded from it is
 * filed as you, as if it came from your account email.
 */
export function EmailsCard() {
  const utils = api.useUtils();
  const { data: emails, isLoading } = api.userEmail.list.useQuery();
  const [draft, setDraft] = useState('');

  const onError = (error: { message: string }) => {
    notifications.show({ title: 'Error', message: error.message, color: 'red' });
  };

  const add = api.userEmail.add.useMutation({
    onSuccess: async (row) => {
      await utils.userEmail.list.invalidate();
      setDraft('');
      notifications.show({
        title: 'Check your inbox',
        message: `We sent a verification link to ${row.email}.`,
        color: 'blue',
      });
    },
    onError,
  });

  const resend = api.userEmail.resend.useMutation({
    onSuccess: () => {
      notifications.show({ title: 'Link sent', message: 'We sent a new verification link.', color: 'blue' });
    },
    onError,
  });

  const remove = api.userEmail.remove.useMutation({
    onSuccess: async () => {
      await utils.userEmail.list.invalidate();
    },
    onError,
  });

  const submit = () => {
    const email = draft.trim();
    if (email) add.mutate({ email });
  };

  return (
    <Paper p="lg" withBorder className="bg-surface-secondary">
      <Suspense fallback={null}>
        <VerifyFromLink />
      </Suspense>

      <Group gap="sm" mb="md">
        <IconMail size={20} className="text-text-muted" />
        <div>
          <Text fw={500} className="text-text-primary">
            Other email addresses
          </Text>
          <Text size="xs" c="dimmed">
            Addresses you send from besides your sign-in email. Once verified, email you forward from
            them to an Email-in address is filed as you.
          </Text>
        </div>
      </Group>

      <Stack gap="xs" mb="md">
        {isLoading && (
          <Text size="sm" c="dimmed">
            Loading…
          </Text>
        )}
        {emails?.length === 0 && (
          <Text size="sm" c="dimmed">
            No other addresses yet.
          </Text>
        )}
        {emails?.map((row) => (
          <Group key={row.id} justify="space-between" wrap="nowrap">
            <Group gap="sm" wrap="nowrap" className="min-w-0">
              <Text size="sm" className="truncate text-text-primary">
                {row.email}
              </Text>
              {row.verified ? (
                <Badge variant="light" color="green" size="sm">
                  Verified
                </Badge>
              ) : (
                <Badge variant="light" color="yellow" size="sm">
                  Unverified
                </Badge>
              )}
            </Group>
            <Group gap="xs" wrap="nowrap">
              {!row.verified && (
                <Button
                  variant="subtle"
                  size="xs"
                  onClick={() => resend.mutate({ id: row.id })}
                  loading={resend.isPending && resend.variables?.id === row.id}
                >
                  Resend link
                </Button>
              )}
              <Tooltip label="Remove">
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  aria-label={`Remove ${row.email}`}
                  onClick={() => remove.mutate({ id: row.id })}
                  loading={remove.isPending && remove.variables?.id === row.id}
                >
                  <IconTrash size={16} />
                </ActionIcon>
              </Tooltip>
            </Group>
          </Group>
        ))}
      </Stack>

      <Group align="flex-end" gap="sm">
        <TextInput
          type="email"
          placeholder="you@work.com"
          aria-label="Email address to add"
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit();
          }}
          className="flex-1"
        />
        <Button onClick={submit} disabled={!draft.trim()} loading={add.isPending}>
          Add
        </Button>
      </Group>
    </Paper>
  );
}
