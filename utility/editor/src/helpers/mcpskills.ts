/**
 * Project skills of the editor MCP bridge: Markdown files of instructions for agents, kept with the
 * project in /skills (outside /assets, so that they are neither shown as assets nor built into the
 * game). The MCP server lists them next to the skills it ships with.
 */
import { ProjectService } from '../core/services/project';

const SKILLS_DIR = '/skills';
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

function skillPath(name: unknown): { path: string | null; err: string | null } {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!SKILL_NAME.test(value)) {
    return {
      path: null,
      err: 'A skill name is 1-64 lowercase letters, digits and hyphens, starting with a letter or digit'
    };
  }
  return { path: `${SKILLS_DIR}/${value}.md`, err: null };
}

async function requireProject() {
  return (await ProjectService.getCurrentProjectInfo())
    ? null
    : 'No project is currently opened; project skills live in the project';
}

/** The skill files of the open project, as { name, content } */
export async function readProjectSkills() {
  const err = await requireProject();
  if (err) {
    return { skills: null, err };
  }
  const vfs = ProjectService.VFS;
  if (!(await vfs.exists(SKILLS_DIR))) {
    return { skills: [], err: null };
  }
  const skills: { name: string; content: string }[] = [];
  const entries = await vfs.readDirectory(SKILLS_DIR, { recursive: false });
  for (const entry of entries) {
    if (entry.type !== 'file' || !entry.name.toLowerCase().endsWith('.md')) {
      continue;
    }
    const content = (await vfs.readFile(entry.path, { encoding: 'utf8' })) as string;
    skills.push({ name: entry.name.slice(0, -3), content });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { skills, err: null };
}

/** Creates or replaces a skill file of the open project */
export async function writeProjectSkill(params: any) {
  const err = await requireProject();
  if (err) {
    return { path: null, created: false, err };
  }
  const resolved = skillPath(params?.name);
  if (resolved.err) {
    return { path: null, created: false, err: resolved.err };
  }
  if (typeof params?.content !== 'string' || !params.content.trim()) {
    return { path: null, created: false, err: 'A skill needs content' };
  }
  const vfs = ProjectService.VFS;
  if (vfs.readOnly) {
    return { path: null, created: false, err: 'The project is read-only' };
  }
  const created = !(await vfs.exists(resolved.path!));
  if (!(await vfs.exists(SKILLS_DIR))) {
    await vfs.makeDirectory(SKILLS_DIR, true);
  }
  // eslint-disable-next-line no-restricted-syntax -- not an asset
  await vfs.writeFile(resolved.path!, params.content, { encoding: 'utf8', create: true });
  return { path: resolved.path, created, err: null };
}

/** Deletes a skill file of the open project */
export async function deleteProjectSkill(params: any) {
  const err = await requireProject();
  if (err) {
    return { deleted: false, err };
  }
  const resolved = skillPath(params?.name);
  if (resolved.err) {
    return { deleted: false, err: resolved.err };
  }
  const vfs = ProjectService.VFS;
  if (!(await vfs.exists(resolved.path!))) {
    return { deleted: false, err: `The project has no skill named ${params.name}` };
  }
  if (vfs.readOnly) {
    return { deleted: false, err: 'The project is read-only' };
  }
  // eslint-disable-next-line no-restricted-syntax -- not an asset
  await vfs.deleteFile(resolved.path!);
  return { deleted: true, err: null };
}
