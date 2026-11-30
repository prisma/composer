import { describe, expect, test } from 'bun:test';
import type { ConvergeFailureReason } from '../converge-in-process.ts';
import {
  failureMessageWithin,
  failureReasonsIn,
  failureReasonsText,
  failureReasonsTextWithin,
  mapFailureReasonText,
  readFailureReason,
} from '../failure-reasons.ts';

const ormError: ConvergeFailureReason = {
  tag: 'MIGRATION.POLICY_MISMATCH',
  message: 'The database policies differ from the ref.',
  code: 'MIGRATION.POLICY_MISMATCH',
  summary: 'The database policies differ from the ref.',
  why: 'The ref prod declares change: migrate.\nThe database has change: none.',
  nextActions: [
    {
      kind: 'run-command',
      label: 'Apply the policies',
      command: 'prisma db migrate --to prod --permit-policy-change',
    },
  ],
  docsUrl: 'https://docs.example/errors#MIGRATION.POLICY_MISMATCH',
};

const composerLine: ConvergeFailureReason = {
  tag: 'Error',
  message: 'shop.db: Composer ran prisma db migrate --to prod on this database.',
  cause: ormError,
};

describe('failureReasonsText', () => {
  test('a plain reason is its tag and message, without a tag the message already starts with', () => {
    expect(
      failureReasonsText([
        { tag: 'PrismaApiError', message: '409 Conflict' },
        { tag: 'Error', message: 'boom' },
        { tag: 'Unknown', message: 'plain' },
        { tag: 'Refused', message: 'Refused: quota' },
      ]),
    ).toBe('PrismaApiError: 409 Conflict\nboom\nplain\nRefused: quota');
  });

  test('a structured reason prints code and summary, why, one arrow line per fix and next action, and its docs link', () => {
    expect(
      failureReasonsText([
        {
          tag: 'DEPLOY.X',
          message: 'Summary.',
          code: 'DEPLOY.X',
          summary: 'Summary.',
          why: 'Because.',
          fix: 'Do this.',
          nextActions: [
            { kind: 'run-command', label: 'Then this', command: 'prisma a' },
            { kind: 'user-choice', label: 'And this' },
            { kind: 'open-url', label: 'Read this', url: 'https://docs.example/read' },
            { kind: 'run-command', label: 'prisma b', command: 'prisma b' },
          ],
          docsUrl: 'https://docs.example/x',
        },
      ]),
    ).toBe(
      [
        '[DEPLOY.X] Summary.',
        '  why: Because.',
        '→ Do this.',
        '→ Then this: prisma a',
        '→ And this',
        '→ Read this: https://docs.example/read',
        '→ prisma b',
        '  docs: https://docs.example/x',
      ].join('\n'),
    );
  });

  test('a cause prints under its parent, indented, and a multi-line why keeps its lines aligned', () => {
    expect(failureReasonsText([composerLine])).toBe(
      [
        'shop.db: Composer ran prisma db migrate --to prod on this database.',
        '  [MIGRATION.POLICY_MISMATCH] The database policies differ from the ref.',
        '    why: The ref prod declares change: migrate.',
        '         The database has change: none.',
        '  → Apply the policies: prisma db migrate --to prod --permit-policy-change',
        '    docs: https://docs.example/errors#MIGRATION.POLICY_MISMATCH',
      ].join('\n'),
    );
  });

  test('a long reason is printed whole', () => {
    const why = 'w'.repeat(4000);
    expect(failureReasonsText([{ ...ormError, why }])).toContain(why);
  });
});

describe('mapFailureReasonText', () => {
  test('edits every string in the reason and in its causes', () => {
    const edited = mapFailureReasonText(composerLine, (text) =>
      text.replaceAll('prod', '[redacted]'),
    );

    expect(JSON.stringify(edited)).not.toContain('prod');
    expect(edited.cause?.why).toBe(
      'The ref [redacted] declares change: migrate.\nThe database has change: none.',
    );
    expect(edited.cause?.nextActions).toEqual([
      {
        kind: 'run-command',
        label: 'Apply the policies',
        command: 'prisma db migrate --to [redacted] --permit-policy-change',
      },
    ]);
  });
});

describe('readFailureReason', () => {
  test('reads a reason with structured fields and a cause back unchanged', () => {
    expect(readFailureReason(composerLine)).toEqual(composerLine);
  });

  test('a reason with no string tag and message is not a reason', () => {
    expect(readFailureReason({ tag: 'X' })).toBeUndefined();
    expect(readFailureReason('X')).toBeUndefined();
  });

  test('reads what a newer writer may add leniently: an unknown kind is advice, malformed fields and causes are left out', () => {
    expect(
      readFailureReason({
        tag: 'X.Y',
        message: 'm',
        why: 1,
        nextActions: [
          { kind: 'a-kind-from-a-newer-engine', label: 'Do the new thing', command: 'prisma new' },
          {},
          'prose',
          { kind: 'run-command', label: 'l', commands: [1] },
        ],
        cause: { tag: 'X' },
      }),
    ).toEqual({
      tag: 'X.Y',
      message: 'm',
      nextActions: [
        { kind: 'user-choice', label: 'Do the new thing', command: 'prisma new' },
        { kind: 'user-choice', label: 'prose' },
        { kind: 'run-command', label: 'l' },
      ],
    });
  });

  test('failureReasonsIn reads the reasons a failure carries, and nothing from a meta without them', () => {
    expect(failureReasonsIn({ reasons: [composerLine] })).toEqual([composerLine]);
    expect(failureReasonsIn({ reasons: [{ tag: 1 }, composerLine] })).toEqual([composerLine]);
    expect(failureReasonsIn(undefined)).toEqual([]);
  });
});

describe('failureReasonsTextWithin', () => {
  test('text that fits is unchanged', () => {
    expect(failureReasonsTextWithin([composerLine], 5000)).toBe(failureReasonsText([composerLine]));
  });

  test('cuts the middle of the longest why, so the next actions and docs link survive', () => {
    const longWhy = `START${'w'.repeat(6000)}END`;
    const reasons: ConvergeFailureReason[] = [
      { ...composerLine, cause: { ...ormError, why: longWhy } },
      { tag: 'Other', message: 'second', code: 'X.Y', why: 'a short why' },
    ];

    const text = failureReasonsTextWithin(reasons, 1000);

    expect(text.length).toBe(1000);
    expect(text).toContain('    why: START');
    expect(text).toContain('w…w');
    expect(text).toContain('wEND');
    expect(text).toContain(
      '  → Apply the policies: prisma db migrate --to prod --permit-policy-change',
    );
    expect(text).toContain('    docs: https://docs.example/errors#MIGRATION.POLICY_MISMATCH');
    expect(text).toContain('  why: a short why');
  });

  test('when one why is not enough, the next longest is cut too', () => {
    const reasons: ConvergeFailureReason[] = [
      {
        tag: 'A.ONE',
        message: 'one',
        code: 'A.ONE',
        why: 'a'.repeat(300),
        nextActions: [{ kind: 'user-choice', label: 'keep 1' }],
      },
      {
        tag: 'A.TWO',
        message: 'two',
        code: 'A.TWO',
        why: 'b'.repeat(280),
        nextActions: [{ kind: 'user-choice', label: 'keep 2' }],
      },
    ];

    const text = failureReasonsTextWithin(reasons, 200);

    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).toContain('→ keep 1');
    expect(text).toContain('→ keep 2');
  });

  test('with no why left to cut, the text is cut at its end', () => {
    const text = failureReasonsTextWithin([{ tag: 'Error', message: 'm'.repeat(300) }], 100);

    expect(text).toBe(`${'m'.repeat(99)}…`);
  });
});

describe('failureMessageWithin', () => {
  test('keeps the head of a message that ends with its reasons, and shortens only the reasons', () => {
    const reasons: ConvergeFailureReason[] = [
      { ...composerLine, cause: { ...ormError, why: 'w'.repeat(6000) } },
    ];
    const message = `Alchemy could not deploy the app.\n${failureReasonsText(reasons)}`;

    const shortened = failureMessageWithin(message, reasons, 5000);

    expect(shortened.length).toBe(5000);
    expect(shortened.startsWith('Alchemy could not deploy the app.\nshop.db: Composer ran')).toBe(
      true,
    );
    expect(
      shortened.endsWith('    docs: https://docs.example/errors#MIGRATION.POLICY_MISMATCH'),
    ).toBe(true);
  });

  test('a message that does not end with its reasons is cut at its end', () => {
    expect(failureMessageWithin('x'.repeat(20), [composerLine], 10)).toBe(`${'x'.repeat(9)}…`);
    expect(failureMessageWithin('short', [], 10)).toBe('short');
  });
});
