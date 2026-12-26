/** `--fresh`'s removal of the dev state directory keeps what other apps run from the directory still use. */
import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEV_ENVIRONMENT_NAME_FILE } from '@internal/core/config';
import { EMULATOR_INSTANCES_FILE } from '../emulator-instances.ts';
import { removeAlchemyStage, removeAppDevState } from '../teardown.ts';

function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

/** Files of the environment itself, of the apps `shop` and `other`, and of earlier releases, whose owner nothing says. */
const SHARED = [DEV_ENVIRONMENT_NAME_FILE, EMULATOR_INSTANCES_FILE];
const filesOf = (app: string) => [
  path.join('apps', app, 'env.json'),
  path.join('apps', app, 'fingerprint.key'),
  path.join('apps', app, 'artifacts', 'abc123', 'bootstrap.js'),
  path.join('buckets', app, 'uploads', 'object.txt'),
];
const EARLIER_RELEASES = [
  'env.json',
  'fingerprint.key',
  'alchemy.run.ts',
  'something-else.json',
  path.join('artifacts', 'abc123', 'bootstrap.js'),
];

/** An environment's folder that holds `files`, and a record of `apps`. */
function environmentFolder(files: readonly string[], apps: readonly string[]): string {
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-target-teardown-'));
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(devDir, file)), { recursive: true });
    fs.writeFileSync(path.join(devDir, file), 'x');
  }
  fs.writeFileSync(
    path.join(devDir, EMULATOR_INSTANCES_FILE),
    JSON.stringify({
      formatVersion: 3,
      apps: Object.fromEntries(apps.map((app) => [app, { nodes: {} }])),
    }),
  );
  return devDir;
}

test("removes only the app's own files while another app is recorded", async () => {
  const devDir = environmentFolder(
    [...SHARED, ...filesOf('shop'), ...filesOf('other'), ...EARLIER_RELEASES],
    ['shop', 'other'],
  );

  await removeAppDevState({ devDir, app: 'shop' });

  expect(filesUnder(devDir)).toEqual([...SHARED, ...filesOf('other'), ...EARLIER_RELEASES].sort());
});

// A failed delete of an instance leaves the app's own entry in the record.
for (const recorded of [['shop'], []]) {
  test(`also removes the files of earlier releases when the record holds ${recorded.length === 0 ? 'no app' : 'only the app'}, and keeps those of an app it does not hold`, async () => {
    const devDir = environmentFolder(
      [...SHARED, ...filesOf('shop'), ...filesOf('other'), ...EARLIER_RELEASES],
      recorded,
    );

    await removeAppDevState({ devDir, app: 'shop' });

    expect(filesUnder(devDir)).toEqual([...SHARED, ...filesOf('other')].sort());
  });
}

test('an app named like an entry of the folder removes nothing of the others', async () => {
  const devDir = environmentFolder(
    [...SHARED, ...filesOf('buckets'), ...filesOf('apps'), ...filesOf('other')],
    ['buckets', 'apps', 'other'],
  );

  await removeAppDevState({ devDir, app: 'buckets' });
  await removeAppDevState({ devDir, app: 'apps' });

  expect(filesUnder(devDir)).toEqual([...SHARED, ...filesOf('other')].sort());
});

test('a dev state directory that does not exist is nothing to remove', async () => {
  await removeAppDevState({
    devDir: path.join(os.tmpdir(), 'never-created-dev-dir'),
    app: 'shop',
  });
});

test('removing the Alchemy stage feature keeps the state of the stage feature/x nested in its folder', () => {
  const appState = fs.mkdtempSync(path.join(os.tmpdir(), 'local-target-alchemy-state-'));
  const files = [
    path.join('feature', 'shop__api.json'),
    path.join('feature', '__stack_output__.json'),
    path.join('feature', 'x', 'shop__api.json'),
    path.join('feature', 'x', '__stack_output__.json'),
  ];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(appState, file)), { recursive: true });
    fs.writeFileSync(path.join(appState, file), '{}');
  }

  removeAlchemyStage(path.join(appState, 'feature'));

  expect(filesUnder(appState)).toEqual(
    [
      path.join('feature', 'x', '__stack_output__.json'),
      path.join('feature', 'x', 'shop__api.json'),
    ].sort(),
  );
});

test('removing an Alchemy stage with no nested stage removes its folder', () => {
  const appState = fs.mkdtempSync(path.join(os.tmpdir(), 'local-target-alchemy-state-'));
  fs.mkdirSync(path.join(appState, 'dev'));
  fs.writeFileSync(path.join(appState, 'dev', 'shop__api.json'), '{}');

  removeAlchemyStage(path.join(appState, 'dev'));

  expect(fs.readdirSync(appState)).toEqual([]);
});

test('an Alchemy stage that does not exist is nothing to remove', () => {
  expect(() => removeAlchemyStage(path.join(os.tmpdir(), 'never-created-stage'))).not.toThrow();
});
