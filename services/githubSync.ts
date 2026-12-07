// GitHub 同步引擎：把笔记同步到用户的 GitHub 仓库（默认 owen590/my-notes）。
//
// 文件格式与「我的笔记」空间完全一致，可共用同一个仓库：
// - 每个笔记对应仓库根目录一个 .md 文件，文件名 = 标题 + .md
// - 文件正文就是笔记 content 本身，第一行即标题（zenote 里 title 由 content 首行派生）
// - README.md 只属于仓库，不作为笔记同步（空间用它记「最后同步」日期）
// - 标签 / 笔记本只存在本地，不写入仓库文件
// - 冲突规则与空间同步任务一致：新的胜出，输掉的一方全文另存到 冲突备份/<标题>-YYYYMMDD-HHmmss.md
// - 本地删除的笔记（删除记录里）只在「同步删除」开启时从仓库删除
// - 演示笔记（首次打开自带的 Welcome / Project Ideas，id 为 '1' / '2'）永远不上传；
//   仓库已有笔记时首次同步会自动把它俩从本地去掉，避免污染仓库。
// - Token 只存在浏览器 localStorage，请求只发往 api.github.com。

import type { Note } from '../types';

export interface GitHubConfig {
  token: string;
  owner: string;
  repo: string;
  branch: string;
}

export interface GitHubSyncState {
  version: 1;
  files: Record<string, { noteId: string; blobSha: string; localHash: string }>;
}

export interface RemoteFile {
  path: string;
  name: string;
  sha: string;
}

export interface SyncSummary {
  imported: number;
  updated: number;
  uploaded: number;
  deleted: number;
  conflicts: number;
  backedUp: number;
  skippedDeleted: number;
}

export interface ReconcileResult {
  notes: Note[];
  state: GitHubSyncState;
  deletedNoteIds: Set<string>;
  summary: SyncSummary;
}

export type SyncMode = 'bidirectional' | 'pull' | 'push';

export const GITHUB_STATE_KEY = 'zenote_github_state';
export const README_FILE = 'README.md';
export const CONFLICT_DIR = '冲突备份';

const EMPTY_SUMMARY: SyncSummary = {
  imported: 0,
  updated: 0,
  uploaded: 0,
  deleted: 0,
  conflicts: 0,
  backedUp: 0,
  skippedDeleted: 0,
};

// 与 NoteEditor 派生标题、空间「首行即标题」同一规则：首个非空行，去行首 # 与空格，
// 去 * _ ` 修饰，最多 100 字。空内容返回 'Untitled Note'。
// 另外处理从聊天 AI 粘贴来的转义 Markdown（如行首 \#）：转义符只是显示噪音，先去掉。
export function deriveTitle(content: string): string {
  const lines = content.split('\n');
  for (const line of lines) {
    if (line.trim() === '') continue;
    const clean = line
      .replace(/^\\([#*`_])/, '$1')
      .replace(/^[#\s]+/, '')
      .replace(/[*_`]/g, '')
      .replace(/\\([#*`_\\])/g, '$1')
      .trim();
    return clean.substring(0, 100) || 'Untitled Note';
  }
  return 'Untitled Note';
}

export function parseRepoFile(text: string): { title: string; content: string } {
  return { title: deriveTitle(text), content: text };
}

// 仓库文件名：标题原文 + .md，只去掉各系统都不允许的字符（/ \ : * ? " < > | 与控制字符），
// 其余中文标点（《》：，。等）原样保留，与仓库现有文件一致。
export function filenameForTitle(title: string): string {
  const clean = (title || '')
    .trim()
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  const base = clean.substring(0, 100) || '无标题';
  return `${base}.md`;
}

// 首次打开自带的演示笔记，id 固定为 '1' / '2'，真实笔记不会用到这两个 id。
export function isDemoNote(note: Note): boolean {
  return note.id === '1' || note.id === '2';
}

// 笔记列表指纹：用于判断本地是否有未同步的改动（自动同步防抖用）。
export function notesFingerprint(notes: Note[]): string {
  return notes.map((n) => `${n.id}:${n.updatedAt}:${n.content.length}`).join('|');
}

export async function sha256Hex(text: string): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {
    // 非安全上下文拿不到 crypto.subtle，走下面的备用 hash
  }
  // FNV-1a 备用（确定性，跨运行一致）
  let h = 0x811c9dc5;
  const bytes = new TextEncoder().encode(text);
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `fnv1a-${h.toString(16)}`;
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

function apiUrl(config: GitHubConfig, path: string): string {
  return `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(
    config.repo,
  )}${path}`;
}

async function githubFetch(
  config: GitHubConfig,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const res = await fetch(apiUrl(config, path), {
    ...init,
    headers: {
      Authorization: `Bearer ${config.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = body?.message ? `：${body.message}` : '';
    } catch {
      // 忽略解析错误
    }
    if (res.status === 401) throw new Error(`GitHub Token 无效或已过期${detail}`);
    if (res.status === 403) throw new Error(`GitHub 拒绝访问（可能是 Token 权限不足或触发限流）${detail}`);
    if (res.status === 404) throw new Error(`仓库不存在或 Token 无权访问 ${config.owner}/${config.repo}${detail}`);
    throw new Error(`GitHub 请求失败（${res.status}）${detail}`);
  }
  return res;
}

// 连通性检查：只读仓库信息，不读写任何文件。
export async function testGitHubConnection(
  config: GitHubConfig,
): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await githubFetch(config, '');
    const repo = await res.json();
    return { ok: true, message: `已连接 ${repo.full_name}（默认分支 ${repo.default_branch}）` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '连接失败' };
  }
}

async function listRemoteFiles(config: GitHubConfig): Promise<RemoteFile[]> {
  const res = await githubFetch(config, '/contents');
  const items = await res.json();
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (item) =>
        item.type === 'file' &&
        typeof item.name === 'string' &&
        item.name.endsWith('.md') &&
        item.name !== README_FILE &&
        !item.name.startsWith('.'),
    )
    .map((item) => ({ path: item.path as string, name: item.name as string, sha: item.sha as string }));
}

async function getRemoteContent(config: GitHubConfig, path: string): Promise<string> {
  const res = await githubFetch(config, `/contents/${encodeURIComponent(path)}`, {
    headers: { Accept: 'application/vnd.github.raw' },
  });
  return res.text();
}

async function putRemoteFile(
  config: GitHubConfig,
  path: string,
  content: string,
  message: string,
  sha?: string,
): Promise<string> {
  const body: Record<string, string> = {
    message,
    content: toBase64(content),
    branch: config.branch,
  };
  if (sha) body.sha = sha;
  const res = await githubFetch(config, `/contents/${encodeURIComponent(path)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return data?.content?.sha as string;
}

async function deleteRemoteFile(
  config: GitHubConfig,
  path: string,
  sha: string,
  message: string,
): Promise<void> {
  await githubFetch(config, `/contents/${encodeURIComponent(path)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha, branch: config.branch }),
  });
}

// 仅在冲突时调用：取某文件最近一次提交时间，用于判断哪边更新。
async function getRemoteLastCommitDate(config: GitHubConfig, path: string): Promise<number> {
  try {
    const res = await githubFetch(
      config,
      `/commits?path=${encodeURIComponent(path)}&per_page=1`,
    );
    const commits = await res.json();
    const date = commits?.[0]?.commit?.author?.date;
    return date ? Date.parse(date) : 0;
  } catch {
    return 0;
  }
}

function stamp(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(
    date.getHours(),
  )}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function newNoteId(): string {
  return `gh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function emptyState(): GitHubSyncState {
  return { version: 1, files: {} };
}

export async function reconcileGitHub(
  config: GitHubConfig,
  notes: Note[],
  deletedNoteIds: Set<string>,
  prevState: GitHubSyncState | null,
  opts: { mode: SyncMode; syncDeletion: boolean },
): Promise<ReconcileResult> {
  if (!config.token.trim()) throw new Error('请先配置 GitHub Token');
  const { mode, syncDeletion } = opts;
  const summary: SyncSummary = { ...EMPTY_SUMMARY };
  const state: GitHubSyncState = prevState?.version === 1 ? prevState : emptyState();
  const nextFiles: Record<string, { noteId: string; blobSha: string; localHash: string }> = {
    ...state.files,
  };
  const nextDeleted = new Set(deletedNoteIds);

  const remoteFiles = await listRemoteFiles(config);
  const remoteByPath = new Map(remoteFiles.map((f) => [f.path, f]));
  const localById = new Map(notes.map((n) => [n.id, n]));
  // 本地 hash：只对真实笔记算，演示笔记不参与同步
  const localHashById = new Map<string, string>();
  for (const note of notes) {
    if (isDemoNote(note)) continue;
    localHashById.set(note.id, await sha256Hex(note.content));
  }

  const merged: Note[] = [...notes];
  const mergedById = new Map(merged.map((n) => [n.id, n]));
  const usedPaths = new Set<string>(remoteFiles.map((f) => f.path));

  const replaceLocalNote = (id: string, parsed: { title: string; content: string }, updatedAt: number) => {
    const idx = merged.findIndex((n) => n.id === id);
    if (idx < 0) return;
    merged[idx] = { ...merged[idx], title: parsed.title, content: parsed.content, updatedAt };
    mergedById.set(id, merged[idx]);
  };

  const recordSynced = (path: string, noteId: string, blobSha: string, localHash: string) => {
    nextFiles[path] = { noteId, blobSha, localHash };
  };

  // 1) 逐个处理仓库里的文件
  for (const remote of remoteFiles) {
    const entry = nextFiles[remote.path];
    const localNote = entry ? mergedById.get(entry.noteId) : undefined;
    const repoChanged = !entry || entry.blobSha !== remote.sha;
    const localHash = localNote ? localHashById.get(localNote.id) : undefined;
    const localChanged = !!entry && !!localNote && localHash !== undefined && localHash !== entry.localHash;

    if (!entry) {
      // 仓库里新出现的文件：先看本地有没有同名（同标题）的新笔记，有则按新旧合并，否则直接导入
      const sameNameLocal = merged.find(
        (n) => !isDemoNote(n) && !Object.values(nextFiles).some((e) => e.noteId === n.id) &&
          filenameForTitle(n.title) === remote.path,
      );
      if (sameNameLocal) {
        const text = await getRemoteContent(config, remote.path);
        const parsed = parseRepoFile(text);
        const remoteMs = await getRemoteLastCommitDate(config, remote.path);
        if (mode === 'pull' || remoteMs > sameNameLocal.updatedAt) {
          replaceLocalNote(sameNameLocal.id, parsed, remoteMs || Date.now());
          recordSynced(remote.path, sameNameLocal.id, remote.sha, await sha256Hex(parsed.content));
          summary.updated++;
        } else {
          // 本地更新：先把仓库版备份，再上传本地版
          await putRemoteFile(
            config,
            `${CONFLICT_DIR}/${parsed.title}-${stamp()}.md`,
            text,
            `同步笔记：冲突备份 ${parsed.title}`,
          );
          summary.backedUp++;
          const newSha = await putRemoteFile(
            config,
            remote.path,
            sameNameLocal.content,
            `同步笔记：更新 ${sameNameLocal.title}`,
            remote.sha,
          );
          recordSynced(remote.path, sameNameLocal.id, newSha, localHashById.get(sameNameLocal.id) || '');
          summary.uploaded++;
        }
        summary.conflicts++;
        continue;
      }
      // 全新文件：导入为新笔记（pull / bidirectional；push 模式不导入）
      if (mode === 'push') continue;
      const text = await getRemoteContent(config, remote.path);
      const parsed = parseRepoFile(text);
      const note: Note = {
        id: newNoteId(),
        title: parsed.title,
        content: parsed.content,
        notebookId: 'default',
        tags: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      merged.push(note);
      mergedById.set(note.id, note);
      recordSynced(remote.path, note.id, remote.sha, await sha256Hex(note.content));
      summary.imported++;
      continue;
    }

    if (!localNote) {
      // 本地没了这条笔记
      if (nextDeleted.has(entry.noteId)) {
        if (mode !== 'pull' && syncDeletion) {
          await deleteRemoteFile(config, remote.path, remote.sha, `同步笔记：删除 ${remote.name}`);
          delete nextFiles[remote.path];
          nextDeleted.delete(entry.noteId);
          summary.deleted++;
        } else {
          // 仅下载模式：不删仓库文件，也不重新导入
          summary.skippedDeleted++;
        }
      } else {
        // 本地丢数据（无删除记录）：从仓库恢复回本地
        if (mode !== 'push') {
          const text = await getRemoteContent(config, remote.path);
          const parsed = parseRepoFile(text);
          const note: Note = {
            id: entry.noteId,
            title: parsed.title,
            content: parsed.content,
            notebookId: 'default',
            tags: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          merged.push(note);
          mergedById.set(note.id, note);
          recordSynced(remote.path, note.id, remote.sha, await sha256Hex(note.content));
          summary.imported++;
        }
      }
      continue;
    }

    if (isDemoNote(localNote)) {
      // 演示笔记不参与同步：仓库文件若映射到它，断开映射（文件本身不动）
      delete nextFiles[remote.path];
      continue;
    }

    if (repoChanged && localChanged) {
      // 两边都变了：新的胜出，输掉的一方进冲突备份
      const remoteMs = await getRemoteLastCommitDate(config, remote.path);
      if (mode === 'pull' || remoteMs > localNote.updatedAt) {
        const text = await getRemoteContent(config, remote.path);
        const parsed = parseRepoFile(text);
        replaceLocalNote(localNote.id, parsed, remoteMs || Date.now());
        recordSynced(remote.path, localNote.id, remote.sha, await sha256Hex(parsed.content));
        summary.updated++;
      } else {
        const text = await getRemoteContent(config, remote.path);
        const parsed = parseRepoFile(text);
        await putRemoteFile(
          config,
          `${CONFLICT_DIR}/${parsed.title}-${stamp()}.md`,
          text,
          `同步笔记：冲突备份 ${parsed.title}`,
        );
        summary.backedUp++;
        const newSha = await putRemoteFile(
          config,
          remote.path,
          localNote.content,
          `同步笔记：更新 ${localNote.title}`,
          remote.sha,
        );
        recordSynced(remote.path, localNote.id, newSha, localHash || '');
        summary.uploaded++;
      }
      summary.conflicts++;
    } else if (repoChanged) {
      const text = await getRemoteContent(config, remote.path);
      const parsed = parseRepoFile(text);
      const remoteMs = await getRemoteLastCommitDate(config, remote.path);
      replaceLocalNote(localNote.id, parsed, remoteMs || Date.now());
      recordSynced(remote.path, localNote.id, remote.sha, await sha256Hex(parsed.content));
      summary.updated++;
    } else if (localChanged) {
      if (mode !== 'pull') {
        const newSha = await putRemoteFile(
          config,
          remote.path,
          localNote.content,
          `同步笔记：更新 ${localNote.title}`,
          remote.sha,
        );
        recordSynced(remote.path, localNote.id, newSha, localHash || '');
        summary.uploaded++;
      }
    }
    // 两边都没变：什么都不做
  }

  // 2) 本地新笔记（不在同步状态里）：创建到仓库（push / bidirectional；pull 模式不上传）
  if (mode !== 'pull') {
    for (const note of merged) {
      if (isDemoNote(note)) continue;
      if (!note.content.trim()) continue; // 空笔记不同步，等用户写了内容再说
      const alreadyMapped = Object.values(nextFiles).some((e) => e.noteId === note.id);
      if (alreadyMapped) continue;
      let path = filenameForTitle(note.title);
      if (usedPaths.has(path)) {
        // 同名文件已被别的笔记占用，加后缀区分
        const base = path.replace(/\.md$/, '');
        path = `${base}-${note.id.slice(-6)}.md`;
      }
      usedPaths.add(path);
      const newSha = await putRemoteFile(
        config,
        path,
        note.content,
        `同步笔记：新建 ${note.title || '无标题'}`,
      );
      recordSynced(path, note.id, newSha, localHashById.get(note.id) || (await sha256Hex(note.content)));
      summary.uploaded++;
    }
  }

  // 3) 仓库里删了的文件：本地没动则从本地去掉；本地改过则重新上传恢复
  if (mode !== 'pull') {
    for (const [path, entry] of Object.entries({ ...nextFiles })) {
      if (remoteByPath.has(path)) continue;
      const localNote = mergedById.get(entry.noteId);
      if (!localNote) {
        delete nextFiles[path];
        continue;
      }
      if (isDemoNote(localNote)) {
        delete nextFiles[path];
        continue;
      }
      const hash = localHashById.get(localNote.id);
      if (hash !== undefined && hash === entry.localHash) {
        // 仓库删了、本地没动：从本地去掉
        const idx = merged.findIndex((n) => n.id === localNote.id);
        if (idx >= 0) merged.splice(idx, 1);
        mergedById.delete(localNote.id);
        delete nextFiles[path];
        summary.deleted++;
      } else {
        // 本地改过：重新上传恢复
        if (!localNote.content.trim()) {
          delete nextFiles[path];
          continue;
        }
        const newSha = await putRemoteFile(
          config,
          path,
          localNote.content,
          `同步笔记：恢复 ${localNote.title}`,
        );
        recordSynced(path, localNote.id, newSha, hash || '');
        summary.uploaded++;
      }
    }
  }

  // 4) 演示笔记：仓库已有真实笔记时，首次同步把它俩从本地去掉，避免污染仓库
  const hasRealRemote = remoteFiles.length > 0;
  let finalNotes = merged;
  if (hasRealRemote) {
    const kept = merged.filter((n) => !isDemoNote(n));
    if (kept.length !== merged.length) finalNotes = kept;
  }

  // 清理：同步状态里指向已不存在笔记的条目
  const liveIds = new Set(finalNotes.map((n) => n.id));
  for (const [path, entry] of Object.entries(nextFiles)) {
    if (!liveIds.has(entry.noteId)) delete nextFiles[path];
  }

  const changed = summary.imported > 0 || summary.updated > 0 || summary.uploaded > 0 ||
    summary.deleted > 0 || summary.conflicts > 0 || finalNotes.length !== notes.length;
  return {
    notes: changed ? finalNotes : notes,
    state: { version: 1, files: nextFiles },
    deletedNoteIds: nextDeleted,
    summary,
  };
}
