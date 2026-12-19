// The folder file index behind the New run form's file pickers (PLAN.md,
// Page → New run form). The page may never take a path as free text, so it
// needs the folder's files; core lists them only for a request with a folder
// scope (`peckboard_list_project_files` resolves the caller's folder). A page
// opened from the folder's Folders-page item carries that scope
// (`x-peckboard-folder-id`), so `GET files` lists live there and keeps the
// result in `files/<folder>`; the global sidebar page, which has no scope,
// reads that kept index and says how to refresh it when there is none.

import { listProjectFiles, requireFolder, type ProjectFile } from "./host";
import { DOC_BUDGET_BYTES, docBytes, getDoc, nowIso, putDoc } from "./store";
import { folderLibraries } from "./library";

export const FILES = "files";

/// Directories nobody keeps a manuscript or a storyboard in: hidden ones and
/// build output. Skipped so the index stays small.
const SKIP = /(^|\/)(\.[^/]*|node_modules|target|dist|build|out|__pycache__|venv|tmp-sb-[^/]*)(\/|$)/;
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const PDF = /\.pdf$/i;
const TEXT = /\.(md|markdown|txt|fountain|fdx|rtf|docx?|odt|html?)$/i;
const LIBRARY_FILE = /^\.storyboards\/library\/[^/]+\/library\.json$/;

/// At most this many files go into one index.
export const MAX_INDEXED = 4000;

export type FileKind = "text" | "image" | "pdf";

export interface IndexedFile {
  path: string;
  size: number;
  kind: FileKind;
}

export interface IndexedDir {
  path: string;
  /// Image files directly inside it: a storyboard source candidate.
  images: number;
}

export interface FileIndex {
  folder_id: string;
  files: IndexedFile[];
  dirs: IndexedDir[];
  truncated: boolean;
  indexed_at: string;
  /// Reference library files (`.storyboards/library/<name>/library.json`),
  /// listed although `.storyboards` is a hidden directory (library.ts).
  libraries?: string[];
}

function kindOf(path: string): FileKind | null {
  if (IMAGE.test(path)) return "image";
  if (PDF.test(path)) return "pdf";
  if (TEXT.test(path)) return "text";
  return null;
}

/// Build the index from core's listing. Pure.
export function buildIndex(folderId: string, listing: { files: ProjectFile[]; truncated: boolean }, at: string): FileIndex {
  let truncated = listing.truncated;
  const files: IndexedFile[] = [];
  const libraries: string[] = [];
  const dirs = new Map<string, number>();
  for (const f of listing.files) {
    const path = typeof f?.path === "string" ? f.path.replace(/\\/g, "/") : "";
    if (LIBRARY_FILE.test(path)) {
      if (libraries.length < 200) libraries.push(path);
      continue;
    }
    if (!path || SKIP.test(path)) continue;
    const kind = kindOf(path);
    if (!kind) continue;
    if (files.length >= MAX_INDEXED) {
      truncated = true;
      break;
    }
    files.push({ path, size: typeof f.size === "number" ? f.size : 0, kind });
    if (kind === "image") {
      const slash = path.lastIndexOf("/");
      const dir = slash > 0 ? path.slice(0, slash) : ".";
      dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const index: FileIndex = {
    folder_id: folderId,
    files,
    dirs: [...dirs.entries()].map(([path, images]) => ({ path, images })).sort((a, b) => a.path.localeCompare(b.path)),
    truncated,
    indexed_at: at,
    libraries: libraries.sort(),
  };
  // Keep the document under the store budget: drop images first (a source is
  // picked by its directory, references are usually few), then anything.
  while (docBytes(index) > DOC_BUDGET_BYTES - 2000 && index.files.length) {
    const img = index.files.findIndex((f) => f.kind === "image");
    index.files.splice(img >= 0 ? img : index.files.length - 1, 1);
    index.truncated = true;
  }
  return index;
}

/// The folder a page request is scoped to (the Folders-page item's header).
export function scopeFolder(payload: any): string | null {
  const h = payload?.headers ?? {};
  const v = h["x-peckboard-folder-id"];
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

export interface FolderFiles extends Partial<FileIndex> {
  folder_id: string;
  /// A file list exists (live or kept).
  available: boolean;
  /// It was listed just now (the page has this folder's scope).
  live: boolean;
  /// What to do when there is no list.
  hint: string;
  /// The reference libraries a new run may inherit (exported here, or found
  /// in the listing): the New run form's Inherit dropdown.
  library_options?: { name: string; path: string; kept: boolean }[];
}

/// `GET files?folder=`.
export function folderFiles(folderId: unknown, payload: any): FolderFiles {
  const folder = requireFolder(folderId);
  if (scopeFolder(payload) === folder.id) {
    const index = buildIndex(folder.id, listProjectFiles(), nowIso());
    putDoc(FILES, folder.id, index);
    return { ...index, available: true, live: true, hint: "", library_options: folderLibraries(folder.id, index.libraries) };
  }
  const kept = getDoc(FILES, folder.id) as FileIndex | null;
  const hint =
    `Open Storyboards from Folders → ${folder.name} to list its files ` +
    "(a page opened there may read the folder; the sidebar page may not).";
  if (kept && Array.isArray(kept.files)) {
    return { ...kept, available: true, live: false, hint, library_options: folderLibraries(folder.id, kept.libraries ?? []) };
  }
  return { folder_id: folder.id, available: false, live: false, hint, library_options: folderLibraries(folder.id) };
}
