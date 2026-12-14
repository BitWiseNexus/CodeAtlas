import type { Repository } from '@codeatlas/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../lib/api/client';
import {
  fetchFile,
  fetchFileContent,
  fetchFileDependencies,
  fetchFileDependents,
  fetchFileTree,
  fetchSymbol,
  searchSymbols,
} from '../lib/api/code';
import { fetchRepository } from '../lib/api/repositories';
import {
  COMPLETED_RUN,
  ENV_DETAIL,
  ENV_ENTRY,
  FILE_CONTENT,
  FILE_DEPENDENCIES,
  FILE_DEPENDENTS,
  FILE_DETAIL,
  GREET_DETAIL,
  GREET_MATCH,
  GREET_SYMBOL,
  GREETER_DETAIL,
  GREETER_MATCH,
  GREETER_SYMBOL,
  HELPER_FILE,
  HELPER_SYMBOL,
  MAIN_FILE,
  MAKE_SYMBOL,
  REPOSITORY,
  ROOT_TREE,
  SRC_TREE,
} from '../test/fixtures';
import { renderRoutes } from '../test/render';
import { FilesPage } from './FilesPage';

vi.mock('../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/repositories')>()),
  fetchRepository: vi.fn(),
}));
vi.mock('../lib/api/code', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/code')>()),
  fetchFileTree: vi.fn(),
  fetchFile: vi.fn(),
  fetchFileContent: vi.fn(),
  fetchFileDependencies: vi.fn(),
  fetchFileDependents: vi.fn(),
  searchSymbols: vi.fn(),
  fetchSymbol: vi.fn(),
}));

const fetchRepositoryMock = vi.mocked(fetchRepository);
const fetchTreeMock = vi.mocked(fetchFileTree);
const fetchFileMock = vi.mocked(fetchFile);
const fetchContentMock = vi.mocked(fetchFileContent);
const searchMock = vi.mocked(searchSymbols);
const fetchSymbolMock = vi.mocked(fetchSymbol);
const fetchDependenciesMock = vi.mocked(fetchFileDependencies);
const fetchDependentsMock = vi.mocked(fetchFileDependents);

const READY: Repository = {
  ...REPOSITORY,
  status: 'ready',
  indexedCommitSha: COMPLETED_RUN.headCommitSha,
  lastIndexedAt: COMPLETED_RUN.finishedAt,
  fileCount: 3,
  symbolCount: 3,
  chunkCount: 1234,
  latestRun: COMPLETED_RUN,
};

const FILES_PATH = `/repos/${REPOSITORY.id}/files`;

beforeEach(() => {
  for (const mock of [
    fetchRepositoryMock,
    fetchTreeMock,
    fetchFileMock,
    fetchContentMock,
    searchMock,
    fetchSymbolMock,
    fetchDependenciesMock,
    fetchDependentsMock,
  ]) {
    mock.mockReset();
  }
  fetchRepositoryMock.mockResolvedValue(READY);
  fetchTreeMock.mockImplementation((_repositoryId, path) =>
    path === '' ? Promise.resolve(ROOT_TREE) : Promise.resolve(SRC_TREE),
  );
  fetchFileMock.mockImplementation((_repositoryId, fileId) =>
    Promise.resolve(fileId === ENV_ENTRY.id ? ENV_DETAIL : FILE_DETAIL),
  );
  fetchContentMock.mockResolvedValue(FILE_CONTENT);
  fetchSymbolMock.mockImplementation((_repositoryId, symbolId) =>
    Promise.resolve(symbolId === GREET_SYMBOL.id ? GREET_DETAIL : GREETER_DETAIL),
  );
  searchMock.mockResolvedValue([GREETER_MATCH, GREET_MATCH]);
  fetchDependenciesMock.mockResolvedValue(FILE_DEPENDENCIES);
  fetchDependentsMock.mockResolvedValue(FILE_DEPENDENTS);
});

function renderPage(search = '') {
  return renderRoutes(
    [
      { path: '/repos/:repositoryId/files', element: <FilesPage /> },
      { path: '/repos/:repositoryId', element: <p>The repository page</p> },
      { path: '/repos', element: <p>The list of repositories</p> },
    ],
    `${FILES_PATH}${search}`,
  );
}

function tree() {
  return within(screen.getByRole('navigation', { name: 'Files' }));
}

/** The tree once the page has loaded far enough to show it. */
async function loadedTree() {
  return within(await screen.findByRole('navigation', { name: 'Files' }));
}

function lineTexts(): string[] {
  return [...document.querySelectorAll('[data-line]')].map((row) => row.textContent);
}

function highlightedLines(): string[] {
  return [...document.querySelectorAll('[data-highlighted="true"]')].map(
    (row) => row.getAttribute('data-line') ?? '',
  );
}

describe('FilesPage', () => {
  it('shows the top of the tree and what the index holds', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Files' })).toBeInTheDocument();
    expect(screen.getByText('3 files · 3 symbols · 1,234 chunks')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← octocat/Hello-World' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}`,
    );

    expect(await (await loadedTree()).findByRole('button', { name: /^src/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    expect(tree().getByRole('button', { name: 'README.md' })).toBeInTheDocument();
    expect(tree().getByRole('button', { name: /^.env/ })).toHaveAttribute(
      'title',
      'Not indexed: May contain secrets',
    );
    expect(screen.getByText('Select a file to see its content.')).toBeInTheDocument();

    // Only the root was asked for; nothing about any file.
    expect(fetchTreeMock.mock.calls.map((call) => call[1])).toEqual(['']);
    expect(fetchFileMock).not.toHaveBeenCalled();
    expect(fetchContentMock).not.toHaveBeenCalled();
  });

  it('loads a folder when it is opened, and closes it again', async () => {
    renderPage();
    const folder = await (await loadedTree()).findByRole('button', { name: /^src/ });

    fireEvent.click(folder);

    expect(
      await (await loadedTree()).findByRole('button', { name: 'service.ts' }),
    ).toBeInTheDocument();
    expect(folder).toHaveAttribute('aria-expanded', 'true');
    expect(fetchTreeMock.mock.calls.map((call) => call[1])).toEqual(['', 'src']);

    fireEvent.click(folder);
    expect(tree().queryByRole('button', { name: 'service.ts' })).not.toBeInTheDocument();
  });

  it('shows a selected file: what it is, its text with line numbers, and its outline', async () => {
    const { location } = renderPage();
    fireEvent.click(await (await loadedTree()).findByRole('button', { name: /^src/ }));
    fireEvent.click(await (await loadedTree()).findByRole('button', { name: 'service.ts' }));

    expect(await screen.findByRole('heading', { name: 'src/service.ts' })).toBeInTheDocument();
    expect(location()).toBe(`${FILES_PATH}?file=${FILE_DETAIL.id}`);
    expect(screen.getByText('TypeScript · 12 lines · Parsed · 3 chunks')).toBeInTheDocument();
    expect(tree().getByRole('button', { name: 'service.ts' })).toHaveAttribute(
      'aria-current',
      'true',
    );

    const code = await screen.findByRole('region', { name: 'File content' });
    expect(lineTexts()).toHaveLength(12);
    expect(lineTexts()[0]).toBe("1import { helper } from './helper';");
    expect(lineTexts()[3]).toBe('4export class Greeter {');
    // Repository content is text, never markup.
    expect(within(code).getByText("return helper('<b>you</b>');")).toBeInTheDocument();
    expect(code.querySelector('b')).toBeNull();

    const outline = within(screen.getByRole('list', { name: 'Symbols in this file' }));
    expect(outline.getByRole('button', { name: /Greeter\s*class/ })).toHaveAttribute(
      'title',
      'class Greeter',
    );
    expect(
      within(outline.getByRole('list', { name: 'Members of Greeter' })).getByRole('button', {
        name: /greet\s*method/,
      }),
    ).toBeInTheDocument();
    expect(outline.getByRole('button', { name: /make\s*function/ })).toBeInTheDocument();
    expect(highlightedLines()).toEqual([]);
  });

  it('marks where chunks begin when asked to', async () => {
    renderPage(`?file=${FILE_DETAIL.id}`);
    await screen.findByRole('region', { name: 'File content' });
    expect(screen.queryByText(/Imports and setup/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show chunk boundaries' }));

    expect(screen.getByText('Imports and setup · lines 1–2 · about 9 tokens')).toBeInTheDocument();
    expect(screen.getByText('Class · lines 3–9 · about 31 tokens')).toBeInTheDocument();
    expect(screen.getByText('Function · lines 10–12 · about 1,234 tokens')).toBeInTheDocument();
    // The text itself is unchanged.
    expect(lineTexts()).toHaveLength(12);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show chunk boundaries' }));
    expect(screen.queryByText(/Imports and setup/)).not.toBeInTheDocument();
  });

  it('sets a symbol apart in the code and says what is known about it', async () => {
    const { location } = renderPage(`?file=${FILE_DETAIL.id}`);
    const outline = within(await screen.findByRole('list', { name: 'Symbols in this file' }));
    await screen.findByRole('region', { name: 'File content' });

    fireEvent.click(outline.getByRole('button', { name: /Greeter\s*class/ }));

    expect(location()).toBe(`${FILES_PATH}?file=${FILE_DETAIL.id}&symbol=${GREETER_SYMBOL.id}`);
    expect(highlightedLines()).toEqual(['4', '5', '6', '7', '8']);
    const card = within(await screen.findByRole('region', { name: 'Symbol Greeter' }));
    expect(card.getByText('Exported class · lines 4–8')).toBeInTheDocument();
    expect(card.getByText('class Greeter')).toBeInTheDocument();
    expect(card.getByText('Greets people.')).toBeInTheDocument();
    expect(fetchSymbolMock.mock.calls[0]?.slice(0, 2)).toEqual([REPOSITORY.id, GREETER_SYMBOL.id]);

    fireEvent.click(outline.getByRole('button', { name: /greet\s*method/ }));
    expect(highlightedLines()).toEqual(['5', '6', '7']);
    expect(await screen.findByRole('region', { name: 'Symbol Greeter.greet' })).toBeInTheDocument();
  });

  it('shows what the file imports and what imports it', async () => {
    renderPage(`?file=${FILE_DETAIL.id}`);

    const imported = within(await screen.findByRole('list', { name: 'Imported files' }));
    expect(imported.getByRole('button')).toHaveTextContent('src/helper.tshelper, format as fmt');
    // The package says what is taken from it when pointed at.
    expect(
      within(screen.getByRole('list', { name: 'Packages' })).getByText('react'),
    ).toHaveAttribute('title', 'default as React');
    expect(
      within(screen.getByRole('list', { name: 'Not found in this repository' })).getByRole(
        'listitem',
      ),
    ).toHaveTextContent('./missing · line 3');

    const importers = within(
      await screen.findByRole('list', { name: 'Files that import this file' }),
    );
    expect(importers.getByRole('button', { name: 'src/main.ts' })).toBeInTheDocument();
    expect(screen.queryByText(/Only the first/)).not.toBeInTheDocument();
    expect(
      screen.getByRole('link', {
        name: 'Everything that may be affected by a change to this file',
      }),
    ).toHaveAttribute('href', `/repos/${REPOSITORY.id}/impact?path=src%2Fservice.ts`);

    expect(fetchDependenciesMock.mock.calls[0]?.slice(0, 2)).toEqual([
      REPOSITORY.id,
      FILE_DETAIL.id,
    ]);
    expect(fetchDependentsMock.mock.calls[0]?.slice(0, 2)).toEqual([REPOSITORY.id, FILE_DETAIL.id]);
  });

  it('opens an imported file, and a file that imports this one', async () => {
    const { location } = renderPage(`?file=${FILE_DETAIL.id}`);

    fireEvent.click(
      within(await screen.findByRole('list', { name: 'Imported files' })).getByRole('button'),
    );
    expect(location()).toBe(`${FILES_PATH}?file=${HELPER_FILE.id}`);

    fireEvent.click(
      within(await screen.findByRole('list', { name: 'Files that import this file' })).getByRole(
        'button',
      ),
    );
    expect(location()).toBe(`${FILES_PATH}?file=${MAIN_FILE.id}`);
  });

  it('says so when a file imports nothing and nothing imports it', async () => {
    fetchDependenciesMock.mockResolvedValue({
      ...FILE_DEPENDENCIES,
      files: [],
      packages: [],
      unresolved: [],
    });
    fetchDependentsMock.mockResolvedValue({ ...FILE_DEPENDENTS, files: [] });
    renderPage(`?file=${FILE_DETAIL.id}`);

    expect(await screen.findByText('This file imports nothing.')).toBeInTheDocument();
    expect(await screen.findByText('No file in this repository imports it.')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Packages' })).not.toBeInTheDocument();
  });

  it('says when the list of importers was cut', async () => {
    fetchDependentsMock.mockResolvedValue({ ...FILE_DEPENDENTS, truncated: true });
    renderPage(`?file=${FILE_DETAIL.id}`);

    expect(await screen.findByText('Only the first 500 are shown.')).toBeInTheDocument();
  });

  it('offers to try again when the imports cannot be loaded', async () => {
    fetchDependenciesMock.mockRejectedValueOnce(
      new ApiClientError('INTERNAL_ERROR', 'Something went wrong on our side.', { status: 500 }),
    );
    renderPage(`?file=${FILE_DETAIL.id}`);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Could not load the imports')).toBeInTheDocument();
    // The rest of the page is unaffected.
    expect(await screen.findByRole('region', { name: 'File content' })).toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('list', { name: 'Imported files' })).toBeInTheDocument();
  });

  it('lists what uses a symbol, how, and how surely, and opens a use', async () => {
    const { location } = renderPage(`?file=${FILE_DETAIL.id}&symbol=${GREETER_SYMBOL.id}`);

    const card = within(await screen.findByRole('region', { name: 'Symbol Greeter' }));
    expect(card.getByRole('heading', { name: 'Used by (2)' })).toBeInTheDocument();
    const uses = within(card.getByRole('list', { name: 'Used by' })).getAllByRole('listitem');
    expect(uses.map((item) => item.textContent)).toEqual([
      'makenewsrc/service.ts:11',
      // Outside any symbol, and a guess.
      'top of the filetypesrc/main.ts:3Matched by name only',
    ]);
    expect(uses[0]).toHaveAttribute('title', 'Defined in the same file');
    expect(uses[1]).toHaveAttribute(
      'title',
      'Matched by name only: the one exported symbol with this name',
    );
    // Nothing the class itself uses was found.
    expect(card.queryByRole('list', { name: 'Uses' })).not.toBeInTheDocument();

    fireEvent.click(within(uses[0] as HTMLElement).getByRole('button'));
    expect(location()).toBe(`${FILES_PATH}?file=${FILE_DETAIL.id}&symbol=${MAKE_SYMBOL.id}`);
  });

  it('lists what a symbol uses, and opens it where it is defined', async () => {
    const { location } = renderPage(`?file=${FILE_DETAIL.id}&symbol=${GREET_SYMBOL.id}`);

    const card = within(await screen.findByRole('region', { name: 'Symbol Greeter.greet' }));
    expect(card.getByRole('heading', { name: 'Uses (2)' })).toBeInTheDocument();
    const uses = within(card.getByRole('list', { name: 'Uses' })).getAllByRole('listitem');
    expect(uses.map((item) => item.textContent)).toEqual([
      'helpercallsrc/helper.ts:6',
      'console.logcall',
    ]);
    expect(uses[0]).toHaveAttribute('title', 'Found by following the imports');
    // A name that leads to nothing in the repository is not a link.
    expect(uses[1]).toHaveAttribute('title', 'Not found in this repository');
    expect(within(uses[1] as HTMLElement).queryByRole('button')).not.toBeInTheDocument();
    expect(card.queryByRole('list', { name: 'Used by' })).not.toBeInTheDocument();

    fireEvent.click(within(uses[0] as HTMLElement).getByRole('button'));
    expect(location()).toBe(`${FILES_PATH}?file=${HELPER_FILE.id}&symbol=${HELPER_SYMBOL.id}`);
  });

  it('says when a symbol has more uses than are listed, and when it has none', async () => {
    fetchSymbolMock.mockImplementation((_repositoryId, symbolId) =>
      Promise.resolve(
        symbolId === GREET_SYMBOL.id
          ? { ...GREET_DETAIL, callees: [], calleeCount: 0 }
          : { ...GREETER_DETAIL, callerCount: 240 },
      ),
    );
    renderPage(`?file=${FILE_DETAIL.id}&symbol=${GREETER_SYMBOL.id}`);

    const card = within(await screen.findByRole('region', { name: 'Symbol Greeter' }));
    expect(card.getByRole('heading', { name: 'Used by (240)' })).toBeInTheDocument();
    expect(card.getByText('Only the first 2 are shown.')).toBeInTheDocument();

    fireEvent.click(
      within(screen.getByRole('list', { name: 'Symbols in this file' })).getByRole('button', {
        name: /greet\s*method/,
      }),
    );
    expect(
      within(await screen.findByRole('region', { name: 'Symbol Greeter.greet' })).getByText(
        'No uses of it, or by it, were found.',
      ),
    ).toBeInTheDocument();
  });

  it('explains a file that was left out and asks for none of its content', async () => {
    renderPage();
    fireEvent.click(await (await loadedTree()).findByRole('button', { name: /^.env/ }));

    expect(await screen.findByRole('heading', { name: '.env' })).toBeInTheDocument();
    expect(screen.getByText('1 line · Not indexed: May contain secrets')).toBeInTheDocument();
    expect(
      screen.getByText(
        'This file is listed but was left out of the index, so its content is not stored.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: 'Show chunk boundaries' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Outline' })).not.toBeInTheDocument();
    expect(fetchContentMock).not.toHaveBeenCalled();
    // Nothing was read from it, so it has no imports; it can still be imported.
    expect(screen.queryByRole('heading', { name: 'Imports' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Imported by' })).toBeInTheDocument();
    expect(
      await screen.findByRole('list', { name: 'Files that import this file' }),
    ).toBeInTheDocument();
    expect(fetchDependenciesMock).not.toHaveBeenCalled();
  });

  it('finds a symbol by name and opens it where it is defined', async () => {
    const { location } = renderPage();
    await (await loadedTree()).findByRole('button', { name: /^src/ });

    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a symbol' }), {
      target: { value: 'greet' },
    });

    const matches = within(await screen.findByRole('list', { name: 'Matching symbols' }));
    expect(searchMock.mock.calls[0]?.slice(0, 2)).toEqual([REPOSITORY.id, 'greet']);
    expect(
      matches.getAllByRole('button').map((button) => button.textContent.replace(/\s+/g, ' ')),
    ).toEqual(['Greeterclasssrc/service.ts:4', 'Greeter.greetmethodsrc/service.ts:5']);

    fireEvent.click(matches.getByRole('button', { name: /Greeter\.greet/ }));

    expect(location()).toBe(`${FILES_PATH}?file=${FILE_DETAIL.id}&symbol=${GREET_SYMBOL.id}`);
    expect(await screen.findByRole('heading', { name: 'src/service.ts' })).toBeInTheDocument();
    await screen.findByRole('region', { name: 'File content' });
    expect(highlightedLines()).toEqual(['5', '6', '7']);
    // The folders above the file were opened, so it can be seen in the tree.
    expect(await (await loadedTree()).findByRole('button', { name: 'service.ts' })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  it('waits for two characters before searching, and says when nothing matches', async () => {
    searchMock.mockResolvedValue([]);
    renderPage();
    await (await loadedTree()).findByRole('button', { name: /^src/ });
    const box = screen.getByRole('searchbox', { name: 'Find a symbol' });

    fireEvent.change(box, { target: { value: 'g' } });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(searchMock).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: 'gz' } });
    expect(await screen.findByText('No symbol matches “gz”.')).toBeInTheDocument();
    expect(searchMock).toHaveBeenCalledTimes(1);

    fireEvent.change(box, { target: { value: '' } });
    expect(screen.queryByText(/No symbol matches/)).not.toBeInTheDocument();
  });

  it('opens straight at a file and symbol named in the address', async () => {
    renderPage(`?file=${FILE_DETAIL.id}&symbol=${GREETER_SYMBOL.id}`);

    expect(await screen.findByRole('heading', { name: 'src/service.ts' })).toBeInTheDocument();
    await screen.findByRole('region', { name: 'File content' });
    expect(highlightedLines()).toEqual(['4', '5', '6', '7', '8']);
    expect(await (await loadedTree()).findByRole('button', { name: /^src/ })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(
      await (await loadedTree()).findByRole('button', { name: 'service.ts' }),
    ).toBeInTheDocument();

    // The folder can still be closed by hand.
    fireEvent.click(tree().getByRole('button', { name: /^src/ }));
    expect(tree().queryByRole('button', { name: 'service.ts' })).not.toBeInTheDocument();
  });

  it('sets apart the lines named in the address, as a chat citation links them', async () => {
    renderPage(`?file=${FILE_DETAIL.id}&lines=2-4`);

    await screen.findByRole('region', { name: 'File content' });
    expect(highlightedLines()).toEqual(['2', '3', '4']);
  });

  it('says so when the file in the address is not in the index', async () => {
    fetchFileMock.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'File not found', { status: 404 }),
    );
    renderPage(`?file=${FILE_DETAIL.id}`);

    expect(
      await screen.findByText(
        'This file is not in the index. It may have been removed since the last run.',
      ),
    ).toBeInTheDocument();
    expect(fetchContentMock).not.toHaveBeenCalled();
    // The tree is still there to pick another file from.
    expect(
      await (await loadedTree()).findByRole('button', { name: 'README.md' }),
    ).toBeInTheDocument();
  });

  it('offers to try again when a file or its content cannot be loaded', async () => {
    fetchContentMock.mockRejectedValueOnce(
      new ApiClientError('INTERNAL_ERROR', 'Something went wrong on our side.', { status: 500 }),
    );
    renderPage(`?file=${FILE_DETAIL.id}`);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Could not load the content')).toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('region', { name: 'File content' })).toBeInTheDocument();
  });

  it('offers to try again when a folder cannot be loaded', async () => {
    fetchTreeMock.mockRejectedValueOnce(
      new ApiClientError('NETWORK_ERROR', 'Cannot reach the CodeAtlas API.'),
    );
    renderPage();

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Could not load this folder')).toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    expect(
      await (await loadedTree()).findByRole('button', { name: 'README.md' }),
    ).toBeInTheDocument();
  });

  it('says that there is nothing yet for a repository without files', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, latestRun: null });
    fetchTreeMock.mockResolvedValue({ path: '', entries: [] });
    renderPage();

    expect(
      await screen.findByText('No files yet. Index the repository to see them here.'),
    ).toBeInTheDocument();
    expect(screen.getByText('0 files · 0 symbols · 0 chunks')).toBeInTheDocument();
  });

  it('shows no files of a repository GitHub no longer lets CodeAtlas read', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    renderPage(`?file=${FILE_DETAIL.id}`);

    expect(
      await screen.findByText(
        'GitHub no longer lets CodeAtlas read this repository, so its files cannot be shown.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchRepositoryMock).toHaveBeenCalled();
    });
    expect(fetchTreeMock).not.toHaveBeenCalled();
    expect(fetchFileMock).not.toHaveBeenCalled();
  });

  it('says so when the repository does not exist or is someone else’s', async () => {
    fetchRepositoryMock.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'Repository not found', { status: 404 }),
    );
    renderPage();

    expect(
      await screen.findByRole('heading', { name: 'Repository not found' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← All repositories' })).toHaveAttribute(
      'href',
      '/repos',
    );
    expect(fetchTreeMock).not.toHaveBeenCalled();
  });
});
