/** The Controller tab of a project, a chunk of its own (VM-3085). */
import { type ControllerPendingList, type Project, type Run } from '@vibem/shared';
import { api } from '../../lib/api.js';
import { ControllerChats } from '../chats/ChatsPage.js';
import { ControllerChat, controllerModel, hasControllerSession, refreshAfter } from './ControllerChat.js';
import { useProjectConfig } from '../settings/projectConfig.js';
import { ExpertOnly } from '../../ui/simple.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';

/**
 * The Controller tab (VM-1444): the controller chat and the project's manual chats in one list (`?chat=<id>` opens a
 * chat; the old `?view=chats` and `/chats/<id>` links land here).
 */
export function ControllerTab({ project }: { project: Project }) {
  const [params] = useLiveSearchParams();
  return (
    <ControllerChats
      project={project}
      chatId={params.get('chat') || undefined}
      controller={<ProjectControllerChat project={project} />}
    />
  );
}

/** The project's pinned controller chat (tasks 76, 406) with its context limit (task 78). */
export function ProjectControllerChat({ project }: { project: Project }) {
  const config = useProjectConfig(project.id);
  return (
    <ControllerChat
      draftKey={`controller:${project.id}`}
      queryKey={['projects', project.id, 'controller']}
      load={async () => {
        // A project without a controller session is the normal empty state: ask the run list first, so the browser
        // does not log a failed 404 request for it (task 526).
        if (!(await hasControllerSession(project.id))) return null;
        return (await api.ops.getProjectController({ params: { id: project.id } })) as Run;
      }}
      send={async (text, attachments) =>
        (await api.ops.sayProjectController({
          params: { id: project.id },
          body: { text, ...(attachments.length ? { attachments } : {}) },
        })) as Run
      }
      loadPending={async () =>
        (await api.ops.getProjectControllerPending({ params: { id: project.id } })) as ControllerPendingList
      }
      refresh={async () => (await api.ops.refreshProjectController({ params: { id: project.id } })) as Run}
      compact={async (instructions) =>
        (await api.ops.compactProjectController({
          params: { id: project.id },
          body: instructions ? { instructions } : {},
        })) as Run
      }
      refreshConfig={refreshAfter(config.data)}
      nextModel={controllerModel(config.data)}
      scope={`controller:${project.slug}`}
      confirmActor={`controller:${project.id}`}
      history
      projectId={project.id}
      placeholder="Message the controller"
      intro={
        <>
          <p className="font-[650] text-tx">Project controller</p>
          {/* Wraps anywhere: a long name or slug ran past the card on phones (VM-1028). */}
          <p className="mt-1 max-w-[72ch] [overflow-wrap:anywhere]">
            It plans milestones and tasks, keeps the backlog healthy, answers inbox items with you and changes the
            project&apos;s settings — ask it anything about {project.name}.
            <ExpertOnly>
              {' '}
              From a terminal:{' '}
              <code className="font-mono text-[12px] text-tx">vibem controller say &quot;…&quot; -p</code>{' '}
              {/* The slug may wrap (VM-2104): a long one ran past the panel at 390 px. */}
              <code data-wrap className="font-mono text-[12px] text-tx">
                {project.slug}
              </code>
              .
            </ExpertOnly>
          </p>
        </>
      }
    />
  );
}
