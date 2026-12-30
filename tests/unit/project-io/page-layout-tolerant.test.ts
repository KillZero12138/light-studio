import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  ProjectFileError,
  pagesDirPath,
  readPageDocuments,
  readPageDocumentsTolerant,
  writeFrontMatter,
} from '../../../packages/project-io/src/index.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await removeTempDir(dir);
  }
});

const VALID_ID = '01J9Z6Q8V3XK2M4N5P7R9T1W4A';
const BAD_SCHEMA_ID = '01J9Z6Q8V3XK2M4N5P7R9T1W4B';
const BAD_YAML_ID = '01J9Z6Q8V3XK2M4N5P7R9T1W4C';

describe('PT-06 readPageDocumentsTolerant', () => {
  it('returns empty arrays when content/pages does not exist', async () => {
    const root = await makeTempDir('page-layout-tolerant-missing', dirs);
    const result = await readPageDocumentsTolerant(root);
    expect(result).toEqual({ pages: [], problems: [] });
  });

  it('skips corrupt YAML, invalid schema, and non-ULID files while strict readPageDocuments still throws', async () => {
    const root = await makeTempDir('page-layout-tolerant', dirs);
    const pagesDir = pagesDirPath(root);
    await mkdir(pagesDir, { recursive: true });

    await writeFile(
      join(pagesDir, `${VALID_ID}.md`),
      writeFrontMatter(
        {
          id: VALID_ID,
          kind: 'home',
          parentId: null,
          title: '首页',
          intro: {},
          inNavigation: true,
          order: 0,
          withdrawn: false,
          layout: {
            mode: 'blocks',
            pageHeading: 'show',
            blocks: [],
            chrome: { navigation: 'neutral', footer: 'neutral' },
          },
        },
        'hello',
      ),
      'utf8',
    );
    await writeFile(
      join(pagesDir, `${BAD_SCHEMA_ID}.md`),
      writeFrontMatter({ id: BAD_SCHEMA_ID, kind: 'unknown-kind', layout: {} }, ''),
      'utf8',
    );
    await writeFile(join(pagesDir, `${BAD_YAML_ID}.md`), '---\nid: [unclosed\n---\n', 'utf8');
    await writeFile(join(pagesDir, 'not-a-ulid.md'), '---\nid: bad\n---\n', 'utf8');

    const tolerant = await readPageDocumentsTolerant(root);
    expect(tolerant.pages.map((p) => p.value.id)).toEqual([VALID_ID]);
    expect(tolerant.problems).toHaveLength(3);
    for (const problem of tolerant.problems) {
      expect(problem.error).toBeInstanceOf(ProjectFileError);
      expect(problem.expected.length).toBeGreaterThan(0);
    }
    expect(tolerant.problems.map((p) => p.path).sort()).toEqual(
      [
        join(pagesDir, `${BAD_SCHEMA_ID}.md`),
        join(pagesDir, `${BAD_YAML_ID}.md`),
        join(pagesDir, 'not-a-ulid.md'),
      ].sort(),
    );

    await expect(readPageDocuments(root)).rejects.toBeInstanceOf(ProjectFileError);
  });
});
