'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Button, TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconSteeringWheel } from '@tabler/icons-react';
import { api } from '~/trpc/react';
import { compactAge } from '~/app/_components/product/overview/overviewShared';

interface DriverQuestion {
  number: number;
  label: string;
  text: string;
  recommendation: string;
  parkProposed: boolean;
  askedAt: Date;
  projectName: string;
  path: string | null;
}

/**
 * One project driver question under Waiting on me (feature "Project driver"),
 * with an answer box. The answer is applied at once: the Assistant starts a
 * check on the project.
 */
export function DriverQuestionRow({ question }: { question: DriverQuestion }) {
  const [answer, setAnswer] = useState('');
  const utils = api.useUtils();
  const answerQuestion = api.projectDriver.answerQuestion.useMutation({
    onSuccess: async (result) => {
      setAnswer('');
      notifications.show({
        message:
          result.status === 'PARKED'
            ? `${question.label} is parked.`
            : result.checkStarted
              ? `Answer to ${question.label} sent. Your Assistant applies it now.`
              : `Answer to ${question.label} saved. Your Assistant applies it at its next check.`,
      });
      await utils.inbox.waitingOnMe.invalidate();
    },
    onError: (error) => notifications.show({ color: 'red', message: error.message }),
  });

  const submit = (value: string) => {
    if (!value.trim()) return;
    answerQuestion.mutate({ number: question.number, answer: value.trim() });
  };

  return (
    <div className="wsa-item">
      <span className="wsa-item__icon">
        <IconSteeringWheel size={14} stroke={1.75} />
      </span>
      <span className="wsa-item__label">
        {question.label}: {question.text}
        <span className="wsa-item__sub">
          {question.path ? <Link href={question.path}>{question.projectName}</Link> : question.projectName}
          {' · '}I suggest: {question.recommendation}
          {question.parkProposed && ' · Not answered after three reminders. Park it?'}
        </span>
        <form
          className="mt-1 flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit(answer);
          }}
        >
          <TextInput
            size="xs"
            className="flex-1"
            placeholder="Your answer"
            aria-label={`Answer to ${question.label}`}
            value={answer}
            onChange={(event) => setAnswer(event.currentTarget.value)}
          />
          <Button size="xs" type="submit" loading={answerQuestion.isPending} disabled={!answer.trim()}>
            Answer
          </Button>
          {question.parkProposed && (
            <Button size="xs" variant="subtle" type="button" onClick={() => submit('park')} disabled={answerQuestion.isPending}>
              Park
            </Button>
          )}
        </form>
      </span>
      <span className="wsa-item__meta">{compactAge(question.askedAt)}</span>
    </div>
  );
}
