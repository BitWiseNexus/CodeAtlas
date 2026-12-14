import type { Impact, Repository } from '@codeatlas/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import mermaid from 'mermaid';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../lib/api/client';
import { fetchFileTree } from '../lib/api/code';
import { fetchImpact } from '../lib/api/impact';
import { fetchRepository, updateRepository } from '../lib/api/repositories';
import {
  COMPLETED_RUN,
  HELPER_FILE,
  IMPACT,
  IMPACT_EXPLAINED,
  MAIN_FILE,
  REPOSITORY,
  ROOT_TREE,
  SERVICE_ENTRY,
  SRC_TREE,
} from '../test/fixtures';
import { renderRoutes } from '../test/render';
import { ImpactPage } from './ImpactPage';

vi.mock('../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/repositories')>()),
  fetchRepository: vi.fn(),
  updateRepository: vi.fn(),
}));
vi.mock('../lib/api/code', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/code')>()),
  fetchFileTree: vi.fn(),
}));
vi.mock('../lib/api/impact', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/impact')>()),
  fetchImpact: vi.fn(),
}));
// jsdom cannot lay a diagram out; the picture is replaced by one that carries the text.
vi.mock('mermaid', () => ({
  default: { initialize: vi.fn(), render: vi.fn() },
}));

const fetchRepositoryMock = vi.mocked(fetchRepository);
const updateMock = vi.mocked(updateRepository);
const fetchTreeMock = vi.mocked(fetchFileTree);
const impactMock = vi.mocked(fetchImpact);
const renderMock = vi.mocked(mermaid.render);

const READY: Repository = {
  ...REPOSITORY,
  status: 'ready',
  indexedCommitSha: COMPLETED_RUN.headCommitSha,
  lastIndexedAt: COMPLETED_RUN.finishedAt,
  fileCount: 81,
  symbolCount: 300,
  chunkCount: 1234,
  latestRun: COMPLETED_RUN,
};

const PAGE = `/repos/${REPOSITORY.id}/impact`;
const HELPER = '?path=src%2Fhelper.ts';

beforeEach(() => {
  for (const mock of [fetchRepositoryMock, updateMock, fetchTreeMock, impactMock, renderMock]) {
    mock.mockReset();
  }
  fetchRepositoryMock.mockResolvedValue(READY);
  fetchTreeMock.mockImplementation((_id, path) =>
    Promise.resolve(path === 'src' ? SRC_TREE : ROOT_TREE),
  );
  impactMock.mockImplementation((_id, _selection, options) =>
    Promise.resolve(options?.explain ? IMPACT_EXPLAINED : IMPACT),
  );
  renderMock.mockImplementation((_id, text) =>
    Promise.resolve({
      svg: `<svg data-lines="${text.trimEnd().split('\n').length}"></svg>`,
      diagramType: 'flowchart-v2',
    }),
  );
});

function renderPage(search = '') {
  return renderRoutes(
    [
      { path: '/repos/:repositoryId/impact', element: <ImpactPage /> },
      { path: '/repos/:repositoryId/files', element: <p>The file explorer</p> },
      { path: '/repos/:repositoryId', element: <p>The repository page</p> },
      { path: '/repos', element: <p>The list of repositories</p> },
    ],
    `${PAGE}${search}`,
  );
}

/** What the API was last asked: the selection and whether an explanation was wanted. */
function lastRequest() {
  const call = impactMock.mock.calls.at(-1);
  return call === undefined
    ? undefined
    : { selection: call[1], explain: call[2]?.explain ?? false };
}

async function tree() {
  return within(await screen.findByRole('navigation', { name: 'Files' }));
}

describe('ImpactPage', () => {
  it('asks for files to be chosen, and asks the API nothing before that', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Impact' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← octocat/Hello-World' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}`,
    );
    expect(screen.getByText(/Choose one or more files from the tree/)).toBeInTheDocument();
    expect(await (await tree()).findByRole('button', { name: /^src/ })).toBeInTheDocument();
    expect(impactMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('follows a file chosen from the tree, and keeps it in the address', async () => {
    const { location } = renderPage();

    fireEvent.click(await (await tree()).findByRole('button', { name: /^src/ }));
    fireEvent.click(await (await tree()).findByRole('button', { name: 'service.ts' }));

    expect(location()).toBe(`${PAGE}?path=src%2Fservice.ts`);
    expect(await screen.findByText(/^3 files may be affected/)).toBeInTheDocument();
    expect(lastRequest()).toEqual({
      selection: { paths: [SERVICE_ENTRY.path], maxDepth: 3 },
      explain: false,
    });
    expect(screen.getByText('Added src/service.ts.')).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Changed files' })).getByText('src/service.ts'),
    ).toBeInTheDocument();
  });

  it('lists the affected files by distance and directory, each with the import that brings it in', async () => {
    renderPage(HELPER);

    expect(
      await screen.findByText('3 files may be affected, in 2 directories, up to 3 imports away.'),
    ).toBeInTheDocument();
    expect(lastRequest()?.selection).toEqual({ paths: ['src/helper.ts'], maxDepth: 3 });

    const direct = within(
      screen.getByRole('region', { name: 'Import a changed file directly (1)' }),
    );
    const service = within(
      direct.getByRole('list', { name: 'Import a changed file directly, in src' }),
    );
    expect(service.getByRole('link', { name: 'src/service.ts' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/files?file=${IMPACT.affected[0]?.file.id ?? ''}`,
    );
    expect(service.getByRole('link', { name: 'Line 1' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}/files?file=${IMPACT.affected[0]?.file.id ?? ''}&lines=1-1`,
    );
    expect(service.getByText('imports helper from ./helper')).toBeInTheDocument();
    expect(service.getByText('Uses helper (call)')).toBeInTheDocument();

    const second = within(screen.getByRole('region', { name: '2 imports away (1)' }));
    expect(second.getByText('src/main.ts → src/service.ts → src/helper.ts')).toBeInTheDocument();
    expect(second.getByText(/1 other route is as short/)).toBeInTheDocument();
    expect(
      second.getByText('Uses Greeter (instantiate), Greeter.greet (call) and 2 more'),
    ).toBeInTheDocument();

    const third = within(screen.getByRole('region', { name: '3 imports away (1)' }));
    expect(
      third.getByRole('list', { name: '3 imports away, in (repository root)' }),
    ).toBeInTheDocument();
    expect(
      third.getByText('index.ts → src/main.ts → src/service.ts → src/helper.ts'),
    ).toBeInTheDocument();

    expect(screen.getByText(/index at commit/)).toHaveTextContent('7fd1a60');
    expect(screen.getByText(/A listed file may turn out not to be affected/)).toBeInTheDocument();
  });

  it('draws the changed and the affected files, and shows the Mermaid text on request', async () => {
    renderPage(HELPER);

    const picture = await screen.findByRole('img', {
      name: 'Diagram of the changed files and 3 affected files',
    });
    expect(picture.querySelector('svg')).not.toBeNull();
    const text = renderMock.mock.calls.at(-1)?.[1] ?? '';
    expect(text).toContain('subgraph g0["Changed"]\n    n0["src/helper.ts"]');
    expect(text).toContain('n1 --> n0');
    expect(
      screen.getByText(/An arrow points from a file to the file it imports/),
    ).toBeInTheDocument();

    const details = screen.getByText('Mermaid text of this diagram').closest('details');
    expect(details?.querySelector('pre')).toHaveTextContent('flowchart LR');
  });

  it('reads the files and the depth from a bookmarked address, and asks again when the depth changes', async () => {
    const { location } = renderPage('?path=src%2Fhelper.ts&path=src%2Fmain.ts&depth=2');

    await screen.findByText(/^3 files may be affected/);
    expect(lastRequest()?.selection).toEqual({
      paths: ['src/helper.ts', 'src/main.ts'],
      maxDepth: 2,
    });
    const depth = screen.getByRole('combobox', { name: /Follow imports up to/ });
    expect(depth).toHaveValue('2');

    fireEvent.change(depth, { target: { value: '5' } });

    await waitFor(() => {
      expect(lastRequest()?.selection.maxDepth).toBe(5);
    });
    expect(location()).toBe(`${PAGE}?path=src%2Fhelper.ts&path=src%2Fmain.ts&depth=5`);
  });

  it('removes a chosen file, and says so when a file is chosen twice', async () => {
    const { location } = renderPage('?path=src%2Fservice.ts&path=src%2Fmain.ts');
    await screen.findByText(/^3 files may be affected/);

    fireEvent.click(await (await tree()).findByRole('button', { name: /^src/ }));
    fireEvent.click(await (await tree()).findByRole('button', { name: 'service.ts' }));
    expect(screen.getByText('src/service.ts is already chosen.')).toBeInTheDocument();
    expect(impactMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Remove src/service.ts' }));

    expect(location()).toBe(`${PAGE}?path=src%2Fmain.ts`);
    await waitFor(() => {
      expect(lastRequest()?.selection.paths).toEqual(['src/main.ts']);
    });
  });

  it('names the paths the index does not have', async () => {
    impactMock.mockResolvedValue({ ...IMPACT, unknownPaths: ['src/new.ts', 'docs'] });
    renderPage('?path=src%2Fhelper.ts&path=src%2Fnew.ts&path=docs');

    const note = await screen.findByText(/Not files of the index/);
    expect(note).toHaveTextContent('src/new.ts, docs');
    expect(note).toHaveTextContent(
      'A file added or renamed since the last index is not known yet.',
    );
  });

  it('says so when more files are affected than are listed', async () => {
    impactMock.mockResolvedValue({
      ...IMPACT,
      affectedCount: 1234,
      distances: [
        { distance: 1, files: 1 },
        { distance: 2, files: 1 },
        { distance: 3, files: 1232 },
      ],
      truncated: true,
    });
    renderPage(HELPER);

    expect(
      await screen.findByText('1,234 files are affected; the 500 nearest are listed.'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: '3 imports away (1 of 1,232 shown)' }),
    ).toBeInTheDocument();
  });

  it('says so when nothing imports the file, and offers neither a diagram nor an explanation', async () => {
    const nothing: Impact = {
      ...IMPACT,
      affected: [],
      affectedCount: 0,
      distances: [],
      modules: [],
    };
    impactMock.mockResolvedValue(nothing);
    renderPage(HELPER);

    expect(
      await screen.findByText('No other file imports this file, as far as the index can tell.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Explain with AI' })).not.toBeInTheDocument();
    expect(renderMock).not.toHaveBeenCalled();
  });

  it('asks an AI model for an account only when the button is pressed, and shows it as the model’s', async () => {
    renderPage(HELPER);

    const button = await screen.findByRole('button', { name: 'Explain with AI' });
    expect(screen.getByText(/never code/)).toBeInTheDocument();
    expect(impactMock).toHaveBeenCalledTimes(1);
    expect(lastRequest()?.explain).toBe(false);

    fireEvent.click(button);

    const account = within(await screen.findByRole('region', { name: 'What this means' }));
    expect(lastRequest()).toEqual({
      selection: { paths: ['src/helper.ts'], maxDepth: 3 },
      explain: true,
    });
    expect(
      account.getByText('The service and the entry point may be affected through src/service.ts.'),
    ).toBeInTheDocument();
    expect(
      account.getByText(/Written by an AI model \(gemini-3\.5-flash-lite\)/),
    ).toBeInTheDocument();
    // The note on the changed file is with the account; the one on an affected file with that file.
    const changed = within(account.getByRole('list', { name: 'Notes on the changed files' }));
    expect(changed.getByText(HELPER_FILE.path)).toBeInTheDocument();
    expect(
      changed.getByText(/Every listed file reaches the change through it\./),
    ).toBeInTheDocument();
    const second = within(screen.getByRole('region', { name: '2 imports away (1)' }));
    expect(second.getByText('It appears to be the entry point.')).toBeInTheDocument();
    expect(second.getByText('AI note:')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Explain with AI' })).not.toBeInTheDocument();
    expect(MAIN_FILE.id).toBe(IMPACT.affected[1]?.file.id);
  });

  it('says why there is no account, and offers another try where one can help', async () => {
    impactMock.mockImplementation((_id, _selection, options) =>
      Promise.resolve(
        options?.explain
          ? {
              ...IMPACT,
              explanation: { status: 'unavailable', summary: null, notes: [], model: null },
            }
          : IMPACT,
      ),
    );
    renderPage(HELPER);
    fireEvent.click(await screen.findByRole('button', { name: 'Explain with AI' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The AI service could not be reached. You can try again.',
    );
    // The list is still there: it does not depend on the AI.
    expect(screen.getByRole('region', { name: '2 imports away (1)' })).toBeInTheDocument();

    impactMock.mockImplementation(() => Promise.resolve(IMPACT_EXPLAINED));
    fireEvent.click(screen.getByRole('button', { name: 'Ask again' }));
    expect(await screen.findByRole('region', { name: 'What this means' })).toBeInTheDocument();
  });

  it('offers no further try on a server without an AI key', async () => {
    impactMock.mockImplementation((_id, _selection, options) =>
      Promise.resolve(
        options?.explain
          ? { ...IMPACT, explanation: { status: 'no_ai', summary: null, notes: [], model: null } }
          : IMPACT,
      ),
    );
    renderPage(HELPER);
    fireEvent.click(await screen.findByRole('button', { name: 'Explain with AI' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/This server has no AI key/);
    expect(
      screen.queryByRole('button', { name: /Explain with AI|Ask again/ }),
    ).not.toBeInTheDocument();
  });

  it('shows the refusal when the request for an account fails', async () => {
    impactMock.mockImplementation((_id, _selection, options) =>
      options?.explain
        ? Promise.reject(
            new ApiClientError('RATE_LIMITED', 'Too many requests. Try again in a minute.', {
              status: 429,
            }),
          )
        : Promise.resolve(IMPACT),
    );
    renderPage(HELPER);
    fireEvent.click(await screen.findByRole('button', { name: 'Explain with AI' }));

    expect(await screen.findByText('Could not ask for an explanation')).toBeInTheDocument();
    expect(screen.getByText('Too many requests. Try again in a minute.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Explain with AI' })).toBeEnabled();
  });

  it('keeps an account with the selection it was asked for', async () => {
    renderPage(HELPER);
    fireEvent.click(await screen.findByRole('button', { name: 'Explain with AI' }));
    await screen.findByRole('region', { name: 'What this means' });

    fireEvent.change(screen.getByRole('combobox', { name: /Follow imports up to/ }), {
      target: { value: '2' },
    });

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'What this means' })).not.toBeInTheDocument();
    });
    expect(await screen.findByRole('button', { name: 'Explain with AI' })).toBeInTheDocument();
    expect(screen.queryByText('AI note:')).not.toBeInTheDocument();
  });

  it('asks for the agreement before anything about a private repository is sent', async () => {
    fetchRepositoryMock.mockResolvedValue({
      ...READY,
      isPrivate: true,
      aiProcessingAcknowledged: false,
    });
    renderPage(HELPER);

    await screen.findByText(/^3 files may be affected/);
    expect(screen.getByText(/only after you agree to AI processing/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Explain with AI' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Review AI processing…' }));

    expect(
      await screen.findByRole('dialog', { name: 'AI processing for octocat/Hello-World' }),
    ).toBeInTheDocument();
    expect(impactMock.mock.calls.every((call) => call[2]?.explain !== true)).toBe(true);
  });

  it('shows an error with a way to try again when the impact cannot be worked out', async () => {
    impactMock.mockRejectedValueOnce(
      new ApiClientError('NETWORK_ERROR', 'The CodeAtlas API could not be reached.'),
    );
    renderPage(HELPER);

    expect(await screen.findByText('Could not work out the impact')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText(/^3 files may be affected/)).toBeInTheDocument();
  });

  it('follows nothing for a repository that is not indexed or can no longer be read', async () => {
    fetchRepositoryMock.mockResolvedValue(REPOSITORY);
    const first = renderPage(HELPER);
    expect(await screen.findByText(/has not been indexed yet/)).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Files' })).not.toBeInTheDocument();
    first.router.dispose();

    document.body.innerHTML = '';
    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    renderPage(HELPER);
    expect(await screen.findByText(/GitHub no longer lets CodeAtlas read/)).toBeInTheDocument();
    expect(impactMock).not.toHaveBeenCalled();
  });

  it('says so when the repository is not the user’s', async () => {
    fetchRepositoryMock.mockRejectedValue(
      new ApiClientError('NOT_FOUND', 'Repository not found', { status: 404 }),
    );
    renderPage(HELPER);

    expect(
      await screen.findByRole('heading', { name: 'Repository not found' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← All repositories' })).toHaveAttribute(
      'href',
      '/repos',
    );
    expect(impactMock).not.toHaveBeenCalled();
  });
});
