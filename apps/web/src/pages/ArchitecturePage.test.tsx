import type { ArchitectureShape, Repository } from '@codeatlas/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import mermaid from 'mermaid';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchLatestArchitectureRun,
  fetchLiveShape,
  fetchStoredDiagram,
  startArchitectureRun,
  type StoredDiagram,
} from '../lib/api/architecture';
import { ApiClientError } from '../lib/api/client';
import { fetchRepository, updateRepository } from '../lib/api/repositories';
import {
  ARCHITECTURE_ARTIFACT,
  ARCHITECTURE_DATA,
  ARCHITECTURE_RUN_COMPLETED,
  ARCHITECTURE_RUN_FAILED,
  ARCHITECTURE_RUN_QUEUED,
  ARCHITECTURE_RUN_RUNNING,
  COMPLETED_RUN,
  REPOSITORY,
} from '../test/fixtures';
import { renderRoutes } from '../test/render';
import { ArchitecturePage } from './ArchitecturePage';

vi.mock('../lib/api/repositories', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/repositories')>()),
  fetchRepository: vi.fn(),
  updateRepository: vi.fn(),
}));
vi.mock('../lib/api/architecture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api/architecture')>()),
  fetchStoredDiagram: vi.fn(),
  fetchLiveShape: vi.fn(),
  fetchLatestArchitectureRun: vi.fn(),
  startArchitectureRun: vi.fn(),
}));
// jsdom cannot lay a diagram out; the picture is replaced by one that carries the text.
vi.mock('mermaid', () => ({
  default: { initialize: vi.fn(), render: vi.fn() },
}));

const fetchRepositoryMock = vi.mocked(fetchRepository);
const updateMock = vi.mocked(updateRepository);
const storedMock = vi.mocked(fetchStoredDiagram);
const liveMock = vi.mocked(fetchLiveShape);
const latestRunMock = vi.mocked(fetchLatestArchitectureRun);
const startMock = vi.mocked(startArchitectureRun);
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

const STORED: StoredDiagram = { artifact: ARCHITECTURE_ARTIFACT, data: ARCHITECTURE_DATA };

/** `apps/api` as the dependency graph shows it. */
const API_SHAPE: ArchitectureShape = {
  depth: 1,
  nodes: [
    { path: 'apps/api', fileCount: 3, incoming: 0, outgoing: 0 },
    { path: 'apps/api/src', fileCount: 37, incoming: 4, outgoing: 1 },
    { path: 'apps/api/test', fileCount: 5, incoming: 1, outgoing: 4 },
  ],
  edges: [
    { source: 'apps/api/src', target: 'apps/api/test', weight: 1 },
    { source: 'apps/api/test', target: 'apps/api/src', weight: 4 },
  ],
  truncated: false,
};

const PAGE = `/repos/${REPOSITORY.id}/architecture`;

beforeEach(() => {
  for (const mock of [
    fetchRepositoryMock,
    updateMock,
    storedMock,
    liveMock,
    latestRunMock,
    startMock,
    renderMock,
  ]) {
    mock.mockReset();
  }
  fetchRepositoryMock.mockResolvedValue(READY);
  storedMock.mockImplementation((_id, pathPrefix) =>
    Promise.resolve(pathPrefix === '' ? STORED : null),
  );
  liveMock.mockResolvedValue(API_SHAPE);
  latestRunMock.mockResolvedValue(null);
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
      { path: '/repos/:repositoryId/architecture', element: <ArchitecturePage /> },
      { path: '/repos/:repositoryId', element: <p>The repository page</p> },
      { path: '/repos', element: <p>The list of repositories</p> },
    ],
    `${PAGE}${search}`,
  );
}

/** The text Mermaid was last asked to draw. */
function drawnText(): string | undefined {
  return renderMock.mock.calls.at(-1)?.[1];
}

describe('ArchitecturePage', () => {
  it('shows the stored diagram of the whole repository with what the model wrote about it', async () => {
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Architecture' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← octocat/Hello-World' })).toHaveAttribute(
      'href',
      `/repos/${REPOSITORY.id}`,
    );

    const picture = await screen.findByRole('img', {
      name: 'Diagram of the whole repository: 4 directories and 19 imports between them',
    });
    expect(picture.querySelector('svg')).not.toBeNull();
    // The stored text is drawn as it is.
    expect(drawnText()).toBe(ARCHITECTURE_ARTIFACT.content);
    expect(screen.getByText(/Drawn at commit 7fd1a60\./)).toBeInTheDocument();
    expect(screen.getByText(/Names by gemini-3\.5-flash-lite\./)).toBeInTheDocument();

    const narrative = within(screen.getByRole('region', { name: 'How the parts fit together' }));
    expect(
      narrative.getByText('Both applications depend on the shared types.'),
    ).toBeInTheDocument();
    expect(narrative.getByText('The API appears to serve the web app.')).toBeInTheDocument();
    expect(narrative.getByText(/Written by an AI model/)).toBeInTheDocument();

    const groups = within(screen.getByRole('list', { name: 'Groups' }));
    expect(groups.getByRole('heading', { name: 'Applications' })).toBeInTheDocument();
    expect(groups.getByText('What runs.')).toBeInTheDocument();
    expect(groups.getByText('HTTP API (apps/api)')).toBeInTheDocument();

    const rows = within(screen.getByRole('table', { name: 'Directories' })).getAllByRole('row');
    // Header, then one row per directory in the diagram's order.
    expect(rows).toHaveLength(5);
    const api = within(rows[2] as HTMLElement);
    expect(api.getByRole('rowheader')).toHaveTextContent('HTTP API');
    expect(api.getByRole('rowheader')).toHaveTextContent('apps/api');
    expect(api.getByRole('rowheader')).toHaveTextContent('Serves the REST endpoints.');
    expect(api.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      '40',
      '0',
      '12',
      'Open',
    ]);

    const packages = within(screen.getByRole('list', { name: 'Outside packages used most' }));
    expect(packages.getByText('zod')).toBeInTheDocument();
    expect(packages.getByText(/· 22 files/)).toBeInTheDocument();
    expect(packages.getByText(/· 1 file$/)).toBeInTheDocument();

    // Nothing was drawn from the graph, and nothing offers to draw: the diagram is current.
    expect(liveMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Draw again' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generate labels' })).not.toBeInTheDocument();
    expect(screen.getByText('Whole repository')).toHaveAttribute('aria-current', 'page');
  });

  it('opens a directory from the list: drawn at once from the graph, by path only', async () => {
    const { location } = renderPage();

    fireEvent.click(await screen.findByRole('link', { name: 'Open the diagram of apps/api' }));

    expect(location()).toBe(`${PAGE}?path=apps%2Fapi`);
    await screen.findByRole('img', {
      name: 'Diagram of apps/api: 3 directories and 5 imports between them',
    });
    expect(storedMock).toHaveBeenLastCalledWith(REPOSITORY.id, 'apps/api', expect.anything());
    expect(liveMock).toHaveBeenCalledWith(REPOSITORY.id, 'apps/api', expect.anything());
    expect(drawnText()).toBe(
      [
        'flowchart LR',
        '  n0["(files in apps/api)"]',
        '  n1["src"]',
        '  n2["test"]',
        '  n1 --> n2',
        '  n2 -->|4| n1',
        '',
      ].join('\n'),
    );

    expect(screen.getByText(/Drawn from the dependency graph, by path only\./)).toBeInTheDocument();
    expect(screen.getByText(/never code/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate labels' })).toBeEnabled();
    expect(screen.queryByRole('region', { name: 'How the parts fit together' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Outside packages used most' })).toBeNull();

    // The way back up, and no diagram of its own for the directory's own files.
    const crumbs = within(screen.getByRole('navigation', { name: 'Directory' }));
    expect(crumbs.getByRole('link', { name: 'Whole repository' })).toHaveAttribute('href', PAGE);
    expect(crumbs.getByRole('link', { name: 'apps' })).toHaveAttribute('href', `${PAGE}?path=apps`);
    expect(crumbs.getByText('api')).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: 'Open the diagram of apps/api' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open the diagram of apps/api/src' })).toHaveAttribute(
      'href',
      `${PAGE}?path=apps%2Fapi%2Fsrc`,
    );
  });

  it('has labels generated for a directory and shows the stored diagram when it is done', async () => {
    startMock.mockResolvedValue({
      ...ARCHITECTURE_RUN_QUEUED,
      scope: { pathPrefix: 'apps/api' },
    });
    renderPage('?path=apps%2Fapi');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate labels' }));

    expect(await screen.findByText('Waiting to be drawn…')).toBeInTheDocument();
    expect(startMock).toHaveBeenCalledWith(REPOSITORY.id, 'apps/api');
    expect(screen.getByRole('button', { name: 'Generate labels' })).toBeDisabled();

    // The worker finishes; the next look at the run sees it, and the diagram is asked for again.
    const labelled: StoredDiagram = {
      artifact: { ...ARCHITECTURE_ARTIFACT, scopeKey: 'apps/api' },
      data: { ...ARCHITECTURE_DATA, pathPrefix: 'apps/api' },
    };
    storedMock.mockResolvedValue(labelled);
    latestRunMock.mockResolvedValue({
      ...ARCHITECTURE_RUN_COMPLETED,
      scope: { pathPrefix: 'apps/api' },
    });

    expect(
      await screen.findByRole('region', { name: 'How the parts fit together' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Waiting to be drawn…')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Generate labels' })).not.toBeInTheDocument();
    expect(drawnText()).toBe(ARCHITECTURE_ARTIFACT.content);
  }, 10_000);

  it('shows the progress of a diagram that is being drawn when the page opens', async () => {
    latestRunMock.mockResolvedValue(ARCHITECTURE_RUN_RUNNING);
    renderPage();

    expect(await screen.findByText('Drawing the diagram… step 2 of 3')).toBeInTheDocument();
    await screen.findByRole('img');
  });

  it('says which diagram is being drawn when it is another one, and does not offer a second', async () => {
    latestRunMock.mockResolvedValue(ARCHITECTURE_RUN_RUNNING);
    renderPage('?path=apps%2Fapi');

    const button = await screen.findByRole('button', { name: 'Generate labels' });
    await waitFor(() => {
      expect(button).toBeDisabled();
    });
    expect(
      screen.getByText(/is being drawn\. One diagram is drawn at a time\./),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'the whole repository' })).toHaveAttribute(
      'href',
      PAGE,
    );
  });

  it('shows the refusal when the API will not start a diagram', async () => {
    startMock.mockRejectedValue(
      new ApiClientError('RATE_LIMITED', 'Too many requests. Try again in 12 minutes.', {
        status: 429,
        requestId: 'req-42',
      }),
    );
    renderPage('?path=apps%2Fapi');

    fireEvent.click(await screen.findByRole('button', { name: 'Generate labels' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not start drawing the diagram');
    expect(alert).toHaveTextContent('Too many requests. Try again in 12 minutes.');
    expect(screen.getByRole('button', { name: 'Generate labels' })).toBeEnabled();
  });

  it('marks a diagram of an older commit as stale and draws it again on request', async () => {
    storedMock.mockResolvedValue({
      artifact: { ...ARCHITECTURE_ARTIFACT, stale: true },
      data: ARCHITECTURE_DATA,
    });
    startMock.mockResolvedValue(ARCHITECTURE_RUN_QUEUED);
    renderPage();

    const notice = (await screen.findByText(/the repository has been indexed again since/)).closest(
      '[role="note"]',
    ) as HTMLElement;
    expect(notice).toHaveTextContent('This diagram was drawn at commit 7fd1a60');
    // The old diagram stays on screen meanwhile.
    await screen.findByRole('img');

    fireEvent.click(within(notice).getByRole('button', { name: 'Draw again' }));

    expect(await screen.findByText('Waiting to be drawn…')).toBeInTheDocument();
    expect(startMock).toHaveBeenCalledWith(REPOSITORY.id, '');
    expect(within(notice).getByRole('button', { name: 'Draw again' })).toBeDisabled();
  });

  it('says why a stored diagram has no names, and offers another try', async () => {
    const unlabelled = {
      ...ARCHITECTURE_DATA,
      labelling: 'quota_exhausted' as const,
      narrative: null,
      groups: [],
      nodes: ARCHITECTURE_DATA.nodes.map((node) => ({
        ...node,
        name: null,
        description: null,
        label: node.path === '' ? '(files in the root)' : node.path,
      })),
    };
    storedMock.mockResolvedValue({
      artifact: { ...ARCHITECTURE_ARTIFACT, model: null },
      data: unlabelled,
    });
    startMock.mockResolvedValue(ARCHITECTURE_RUN_QUEUED);
    renderPage();

    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('Today’s AI quota was used up when this diagram was drawn');
    expect(screen.queryByRole('region', { name: 'How the parts fit together' })).toBeNull();
    expect(screen.queryByText(/Names by/)).toBeNull();

    fireEvent.click(within(note).getByRole('button', { name: 'Draw again' }));
    await waitFor(() => {
      expect(startMock).toHaveBeenCalledWith(REPOSITORY.id, '');
    });
  });

  it('asks for the agreement before naming the parts of a private repository', async () => {
    const privateRepository = { ...READY, isPrivate: true, aiProcessingAcknowledged: false };
    fetchRepositoryMock.mockResolvedValue(privateRepository);
    updateMock.mockResolvedValue({ ...privateRepository, aiProcessingAcknowledged: true });
    renderPage('?path=apps%2Fapi');

    expect(
      await screen.findByText(/This repository is private, so that happens only after you agree/),
    ).toBeInTheDocument();
    // The diagram itself needs no agreement: nothing is sent to draw it.
    await screen.findByRole('img');
    expect(screen.queryByRole('button', { name: 'Generate labels' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Review AI processing…' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('checkbox'));
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('button', { name: 'Generate labels' })).toBeEnabled();
    expect(updateMock).toHaveBeenCalledWith(REPOSITORY.id, { aiProcessingAcknowledged: true });
    expect(startMock).not.toHaveBeenCalled();
  });

  it('offers the agreement on a diagram stored without names for want of it', async () => {
    const privateRepository = { ...READY, isPrivate: true, aiProcessingAcknowledged: false };
    fetchRepositoryMock.mockResolvedValue(privateRepository);
    storedMock.mockResolvedValue({
      artifact: { ...ARCHITECTURE_ARTIFACT, model: null },
      data: { ...ARCHITECTURE_DATA, labelling: 'no_consent', narrative: null, groups: [] },
    });
    renderPage();

    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent('Nothing about it was sent to the AI service.');
    expect(within(note).getByRole('button', { name: 'Review AI processing…' })).toBeInTheDocument();
    // Drawing again before agreeing would change nothing.
    expect(within(note).queryByRole('button', { name: 'Draw again' })).toBeNull();
  });

  it('reports a failed attempt at this diagram, and not one older than the diagram shown', async () => {
    latestRunMock.mockResolvedValue({
      ...ARCHITECTURE_RUN_FAILED,
      scope: { pathPrefix: 'apps/api' },
    });
    const view = renderPage('?path=apps%2Fapi');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The last attempt to draw this diagram failed: An unexpected error occurred during the analysis.',
    );
    expect(await screen.findByRole('button', { name: 'Generate labels' })).toBeEnabled();

    // The whole repository has a diagram, and the failure was for another directory.
    await view.router.navigate(PAGE);
    await screen.findByRole('region', { name: 'How the parts fit together' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so when a directory has nothing to draw', async () => {
    liveMock.mockResolvedValue({ depth: 1, nodes: [], edges: [], truncated: false });
    renderPage('?path=docs');

    expect(
      await screen.findByText('Nothing to draw: no indexed files were found in docs.'),
    ).toBeInTheDocument();
    expect(renderMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Generate labels' })).toBeNull();
  });

  it('offers no labels for a directory that is a single box', async () => {
    liveMock.mockResolvedValue({
      depth: 1,
      nodes: [{ path: 'data', fileCount: 2, incoming: 0, outgoing: 0 }],
      edges: [],
      truncated: false,
    });
    renderPage('?path=data');

    expect(
      await screen.findByText(/All indexed files of data are in one directory/),
    ).toBeInTheDocument();
    await screen.findByRole('img', {
      name: 'Diagram of data: 1 directory and 0 imports between them',
    });
    expect(screen.queryByRole('button', { name: 'Generate labels' })).toBeNull();
    expect(screen.queryByText(/Drawn from the dependency graph/)).toBeNull();
    // The directory's own files have no diagram of their own to open.
    expect(screen.queryByRole('link', { name: /Open the diagram of/ })).toBeNull();
  });

  it('notes when directories were left out of the diagram', async () => {
    liveMock.mockResolvedValue({ ...API_SHAPE, truncated: true });
    renderPage('?path=apps%2Fapi');

    expect(await screen.findByText(/the least connected were left out/)).toBeInTheDocument();
  });

  it('shows the Mermaid text of the diagram on request', async () => {
    renderPage();
    await screen.findByRole('img');

    const source = screen.getByText('Mermaid text of this diagram').closest('details');
    expect(source).not.toBeNull();
    expect(source?.querySelector('pre')?.textContent).toBe(ARCHITECTURE_ARTIFACT.content);
  });

  it('refuses an address that is not a directory of the repository, without asking the API', async () => {
    renderPage('?path=..%2F..%2Fetc');

    expect(
      await screen.findByText('This address does not name a directory of the repository.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Show the whole repository' })).toHaveAttribute(
      'href',
      PAGE,
    );
    expect(storedMock).not.toHaveBeenCalled();
    expect(liveMock).not.toHaveBeenCalled();
    expect(latestRunMock).not.toHaveBeenCalled();
  });

  it('draws nothing for a repository that is not indexed or can no longer be read', async () => {
    fetchRepositoryMock.mockResolvedValue({ ...REPOSITORY, status: 'pending' });
    const first = renderPage();
    expect(
      await screen.findByText(/This repository has not been indexed yet\./),
    ).toBeInTheDocument();
    first.queryClient.clear();

    fetchRepositoryMock.mockResolvedValue({ ...READY, status: 'access_revoked' });
    renderPage();
    expect(
      await screen.findByText(/GitHub no longer lets CodeAtlas read this repository/),
    ).toBeInTheDocument();
    expect(storedMock).not.toHaveBeenCalled();
  });

  it('says so when the repository is not the user’s', async () => {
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
  });

  it('shows an error with a way to try again when the diagram cannot be loaded', async () => {
    storedMock.mockRejectedValueOnce(
      new ApiClientError('NETWORK_ERROR', 'Cannot reach the CodeAtlas API.'),
    );
    renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load the diagram');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));

    await screen.findByRole('img');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
