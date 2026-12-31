import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Command } from '../src/plugin.js';

/* The documentation (docs/content) names real commands and settings, and leaves no core command out. */

process.env.BARISTA_PLUGINS_DIR = await mkdtemp(join(tmpdir(), 'barista-guide-'));
process.env.BARISTA_CONFIG_DIR = `${process.env.BARISTA_PLUGINS_DIR}/config`;
await import('../src/commands.js');
const { modules } = await import('../src/registry.js');
const { definitionsOf } = await import('../src/settings.js');

const dir = join(import.meta.dirname, '../docs/content');
const names = (await readdir(dir, { recursive: true })).filter((name) => name.endsWith('.md'));
const pages = await Promise.all(names.map(async (name) => ({ name, text: await readFile(join(dir, name), 'utf8') })));

const top = modules.flatMap((m) => m.commands);
const named = (list: Command[], word = '') => list.find((c) => c.name === word || c.aliases?.includes(word));
const leaves = (c: Command, path = ''): string[] => [
  ...(c.run ? [`${path}${c.name}`] : []),
  ...(c.subcommands ?? []).flatMap((s) => leaves(s, `${path}${c.name} `)),
];

/** The core commands in a page, as typed: whole lines of code blocks, and code in the text. */
const typed = (text: string) =>
  [...text.matchAll(/^!(.+)$|`!([^`]+)`/gm)].map((m) => (m[1] ?? m[2])!.split(/\s+/)).filter(([first]) => named(top, first));

/** The command those words name, or the word that isn't one. */
function follow([first, ...words]: string[]): { path: string } | { wrong: string } {
  let command = named(top, first)!;
  let path = command.name;
  for (const word of words) {
    const next = named(command.subcommands ?? [], word);
    if (!next) return command.options || command.usage ? { path } : { wrong: word };
    command = next;
    path += ` ${next.name}`;
  }
  return { path };
}

test('every core command in the guide exists', () => {
  const wrong = pages.flatMap(({ name, text }) =>
    typed(text).flatMap((words) => {
      const found = follow(words);
      return 'wrong' in found ? [`${name}: !${words.join(' ')} (${found.wrong})`] : [];
    }),
  );
  assert.deepEqual(wrong, []);
});

test('every core command is in the guide', () => {
  const there = new Set(
    pages.flatMap(({ text }) =>
      typed(text).flatMap((words) => {
        const found = follow(words);
        return 'path' in found ? [found.path] : [];
      }),
    ),
  );
  const all = top.flatMap((c) => leaves(c));
  assert.ok(all.length > 30);
  assert.deepEqual(
    all.filter((path) => !there.has(path)),
    [],
  );
});

test('every core setting is in the guide', () => {
  const operating = pages.find((p) => p.name === 'docs/operating.md')!.text;
  assert.deepEqual(
    Object.keys(definitionsOf('core')).filter((key) => !operating.includes(`\`${key}\``)),
    [],
  );
});
