import { defaultArchitectureLabel } from '@codeatlas/shared';
import { Link } from 'react-router';
import { architecturePath, type DiagramView } from './labels';

const LINK_CLASS =
  'text-sky-400 underline-offset-4 hover:text-sky-300 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';
const SECTION_HEADING_CLASS = 'text-lg font-medium';
const CELL_CLASS = 'px-3 py-2 align-top';
const NUMBER_CELL_CLASS = `${CELL_CLASS} text-right tabular-nums`;

interface DiagramDetailsProps {
  repositoryId: string;
  view: DiagramView;
}

/**
 * What a diagram shows, as text: the model's account of the architecture, its groups, the
 * directories with their numbers (each a way into that directory's own diagram), and the
 * outside packages. Names, descriptions and the account were written by a model and are
 * shown as plain text.
 */
export function DiagramDetails({ repositoryId, view }: DiagramDetailsProps) {
  const paragraphs = (view.narrative ?? '')
    .split(/\n+/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '');
  const byPath = new Map(view.nodes.map((node) => [node.path, node]));

  return (
    <div className="space-y-8">
      {paragraphs.length > 0 ? (
        <section aria-labelledby="narrative-heading" className="max-w-3xl space-y-2">
          <h2 id="narrative-heading" className={SECTION_HEADING_CLASS}>
            How the parts fit together
          </h2>
          {paragraphs.map((paragraph, index) => (
            // Paragraphs of one text, never reordered, so the position is a stable key.
            <p key={index} className="text-sm leading-6 text-slate-300">
              {paragraph}
            </p>
          ))}
          <p className="text-xs text-slate-500">
            Written by an AI model from directory names, import counts and package names. It has not
            read the code, so check it against the diagram.
          </p>
        </section>
      ) : null}

      {view.groups.length > 0 ? (
        <section aria-labelledby="groups-heading" className="space-y-3">
          <h2 id="groups-heading" className={SECTION_HEADING_CLASS}>
            Groups
          </h2>
          <ul aria-labelledby="groups-heading" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {view.groups.map((group) => (
              <li
                key={group.key}
                className="rounded-lg border border-slate-800 bg-slate-900/50 p-4"
              >
                <h3 className="font-medium text-slate-100">{group.name}</h3>
                {group.description ? (
                  <p className="mt-1 text-sm text-slate-400">{group.description}</p>
                ) : null}
                <ul className="mt-2 space-y-0.5 font-mono text-xs text-slate-300">
                  {group.nodes.map((path) => (
                    <li key={path}>
                      {byPath.get(path)?.label ?? defaultArchitectureLabel(path, view.pathPrefix)}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="directories-heading" className="space-y-3">
        <h2 id="directories-heading" className={SECTION_HEADING_CLASS}>
          Directories
        </h2>
        <div className="overflow-x-auto rounded-lg border border-slate-800">
          <table aria-labelledby="directories-heading" className="w-full text-left text-sm">
            <thead className="bg-slate-900 text-xs text-slate-400">
              <tr>
                <th scope="col" className={CELL_CLASS}>
                  Directory
                </th>
                <th scope="col" className={NUMBER_CELL_CLASS}>
                  Files
                </th>
                <th scope="col" className={NUMBER_CELL_CLASS}>
                  Imports in
                </th>
                <th scope="col" className={NUMBER_CELL_CLASS}>
                  Imports out
                </th>
                <th scope="col" className={CELL_CLASS}>
                  <span className="sr-only">Diagram</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {view.nodes.map((node) => (
                <tr key={node.path}>
                  <th scope="row" className={`${CELL_CLASS} font-normal`}>
                    {node.name !== null ? (
                      <span className="block font-medium text-slate-100">{node.name}</span>
                    ) : null}
                    <span className="block font-mono text-xs text-slate-300">
                      {defaultArchitectureLabel(node.path, view.pathPrefix)}
                    </span>
                    {node.description ? (
                      <span className="mt-1 block text-xs text-slate-400">{node.description}</span>
                    ) : null}
                  </th>
                  <td className={NUMBER_CELL_CLASS}>{node.fileCount.toLocaleString()}</td>
                  <td className={NUMBER_CELL_CLASS}>{node.incoming.toLocaleString()}</td>
                  <td className={NUMBER_CELL_CLASS}>{node.outgoing.toLocaleString()}</td>
                  <td className={CELL_CLASS}>
                    {/* The files directly in this directory have no diagram of their own. */}
                    {node.path !== view.pathPrefix ? (
                      <Link
                        to={architecturePath(repositoryId, node.path)}
                        aria-label={`Open the diagram of ${node.path}`}
                        className={LINK_CLASS}
                      >
                        Open
                      </Link>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-slate-500">
          Imports are counted between the directories of this diagram only.
          {view.truncated
            ? ' There are more directories or imports than a readable diagram holds; the least connected were left out.'
            : ''}
        </p>
      </section>

      {view.externalPackages !== null && view.externalPackages.length > 0 ? (
        <section aria-labelledby="packages-heading" className="space-y-3">
          <h2 id="packages-heading" className={SECTION_HEADING_CLASS}>
            Outside packages used most
          </h2>
          <ul aria-labelledby="packages-heading" className="flex flex-wrap gap-2">
            {view.externalPackages.map((entry) => (
              <li
                key={entry.name}
                className="rounded-full border border-slate-700 px-3 py-1 text-xs text-slate-300"
              >
                <span className="font-mono text-slate-100">{entry.name}</span>
                {` · ${entry.files.toLocaleString()} ${entry.files === 1 ? 'file' : 'files'}`}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
